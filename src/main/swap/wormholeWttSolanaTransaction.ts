import { createHash } from 'node:crypto'

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID
} from '@solana/spl-token'
import {
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionMessage,
  type AddressLookupTableAccount,
  type Connection,
  type TransactionInstruction,
  type VersionedTransaction
} from '@solana/web3.js'
import {
  contracts,
  deserializeLayout,
  getExecutorTokenBridgeDestinationAddresses,
  serializeLayout,
  toChainId
} from '@wormhole-foundation/sdk-base'
import {
  relayInstructionsLayout,
  signedQuoteLayout,
  toUniversal
} from '@wormhole-foundation/sdk-definitions'
import { utils as wormholeCoreUtils } from '@wormhole-foundation/sdk-solana-core'
import type { SolanaExecutorTokenBridge } from '@wormhole-foundation/sdk-solana-tokenbridge'

import type { WttProtocolQuote } from './wormholeWttEvmRouteAdapter'
import type { WormholeAutomaticAsset } from './wormholeAutomaticConfig'

const MAX_EXECUTOR_LAMPORTS = 100_000_000n
const MAX_DESTINATION_GAS_LIMIT = 2_000_000n

interface DecodedNativeTransfer {
  readonly amount: unknown
  readonly recipientChain: number
  readonly recipientAddress: readonly number[]
  readonly nonce: number
  readonly wrapNative: boolean
  readonly dstTransferRecipient: readonly number[]
  readonly dstExecutionAddress: readonly number[]
  readonly execAmount: unknown
  readonly signedQuoteBytes: Buffer
  readonly relayInstructions: Buffer
}

export interface ValidatedWttSolanaTransaction {
  readonly lookupTables: readonly AddressLookupTableAccount[]
  readonly sourceTokenAccount: PublicKey
  readonly auxiliarySigner: PublicKey
  readonly providerQuoteId: string
  readonly protocolFeeLamports: bigint
}

function pda(
  program: PublicKey,
  label: string,
  extra: readonly Buffer[] = []
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(label), ...extra],
    program
  )[0]
}

function exactBigInt(value: unknown, label: string): bigint {
  if (
    value === null ||
    value === undefined ||
    typeof (value as { toString?: unknown }).toString !== 'function'
  ) {
    throw new Error(`WTT Solana returned an invalid ${label}`)
  }
  const rendered = String((value as { toString(): string }).toString())
  if (!/^\d+$/u.test(rendered)) {
    throw new Error(`WTT Solana returned an invalid ${label}`)
  }
  return BigInt(rendered)
}

function exactBytes(value: readonly number[] | Buffer): Buffer {
  const bytes = Buffer.from(value)
  if (bytes.length !== 32) {
    throw new Error('WTT Solana returned an invalid universal address')
  }
  return bytes
}

function assertKey(
  instruction: TransactionInstruction,
  index: number,
  expected: PublicKey,
  signer: boolean,
  writable: boolean
): void {
  const actual = instruction.keys[index]
  if (
    !actual ||
    !actual.pubkey.equals(expected) ||
    actual.isSigner !== signer ||
    actual.isWritable !== writable
  ) {
    throw new Error(`WTT Solana account ${index} does not match its pinned role`)
  }
}

async function resolveLookupTables(
  connection: Connection,
  transaction: VersionedTransaction,
  protocol: SolanaExecutorTokenBridge<'Mainnet', 'Solana'>
): Promise<readonly AddressLookupTableAccount[]> {
  if (transaction.version !== 0) {
    throw new Error('WTT Solana source must use a v0 transaction')
  }
  const official = await protocol.getAddressLookupTable()
  const lookups = transaction.message.addressTableLookups
  if (
    lookups.length > (official ? 1 : 0) ||
    lookups.some(
      (lookup) => !official || !lookup.accountKey.equals(official.key)
    )
  ) {
    throw new Error('WTT Solana source names an unpinned lookup table')
  }
  if (lookups.length === 0) return []
  const resolved = (
    await connection.getAddressLookupTable(lookups[0].accountKey)
  ).value
  if (!resolved || !official || !resolved.key.equals(official.key)) {
    throw new Error('WTT Solana lookup table is unavailable')
  }
  return [resolved]
}

function validateRelayInstructions(bytes: Buffer): void {
  const decoded = deserializeLayout(relayInstructionsLayout, bytes)
  if (decoded.requests.length !== 1) {
    throw new Error('WTT Solana relay instructions have an unexpected shape')
  }
  const request = decoded.requests[0].request
  if (
    request.type !== 'GasInstruction' ||
    request.gasLimit <= 0n ||
    request.gasLimit > MAX_DESTINATION_GAS_LIMIT ||
    request.msgValue !== 0n
  ) {
    throw new Error('WTT Solana relay request exceeds ARX policy')
  }
}

export async function validateWttSolanaTransaction(input: {
  readonly connection: Connection
  readonly transaction: VersionedTransaction
  readonly auxiliarySigners: readonly PublicKey[]
  readonly protocol: SolanaExecutorTokenBridge<'Mainnet', 'Solana'>
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly quoteDeadline: string
  readonly protocolQuote?: WttProtocolQuote
}): Promise<ValidatedWttSolanaTransaction> {
  if (
    input.sourceAsset.networkId !== 'solana' ||
    input.destinationAsset.networkId === 'solana' ||
    input.auxiliarySigners.length !== 1
  ) {
    throw new Error('WTT Solana validator received an unsupported route')
  }
  const sourceDeployment = contracts.executorTokenBridge.get(
    'Mainnet',
    'Solana'
  )
  const destinationDeployment = contracts.executorTokenBridge.get(
    'Mainnet',
    input.destinationAsset.chain
  )
  if (
    !sourceDeployment?.relayer ||
    !destinationDeployment?.relayer ||
    input.protocol.relayerProgramId.toBase58() !== sourceDeployment.relayer ||
    input.protocol.contracts.executor !==
      contracts.executor.get('Mainnet', 'Solana')
  ) {
    throw new Error('WTT Solana deployment differs from the official registry')
  }
  const deadline = new Date(input.quoteDeadline)
  if (!Number.isFinite(deadline.getTime())) {
    throw new Error('WTT Solana quote has an invalid deadline')
  }
  const details = input.protocolQuote?.details?.executorQuote
  if (input.protocolQuote) {
    if (
      !details ||
      input.protocolQuote.details?.referrerFee !== undefined ||
      details.estimatedCost < 0n ||
      details.estimatedCost > MAX_EXECUTOR_LAMPORTS ||
      input.protocolQuote.expires?.getTime() !== deadline.getTime()
    ) {
      throw new Error('WTT Solana quote falls outside ARX policy')
    }
  }

  const tables = await resolveLookupTables(
    input.connection,
    input.transaction,
    input.protocol
  )
  const message = TransactionMessage.decompile(input.transaction.message, {
    addressLookupTableAccounts: [...tables]
  })
  if (
    message.payerKey.toBase58() !== input.sourceAddress ||
    message.instructions.length !== 1
  ) {
    throw new Error('WTT Solana source has an unexpected payer or instruction set')
  }
  const instruction = message.instructions[0]
  if (!instruction.programId.equals(input.protocol.relayerProgramId)) {
    throw new Error('WTT Solana source targets an unpinned relayer')
  }
  const instructionCoder = input.protocol.relayerProgram.coder
    .instruction as unknown as {
      decode(data: Buffer):
        | {
            readonly name: string
            readonly data: { readonly args: DecodedNativeTransfer }
          }
        | null
    }
  const decoded = instructionCoder.decode(Buffer.from(instruction.data)) as
    | { readonly name: string; readonly data: { readonly args: DecodedNativeTransfer } }
    | null
  if (!decoded || decoded.name !== 'transferNativeTokensWithRelay') {
    throw new Error('WTT Solana source uses an unreviewed transfer method')
  }
  const args = decoded.data.args
  const signedQuoteBytes = Buffer.from(args.signedQuoteBytes)
  const relayInstructions = Buffer.from(args.relayInstructions)
  const signedQuote = deserializeLayout(signedQuoteLayout, signedQuoteBytes)
  const amount = exactBigInt(args.amount, 'source amount')
  const executionAmount = exactBigInt(args.execAmount, 'execution amount')
  const expectedRecipient = Buffer.from(
    toUniversal(
      input.destinationAsset.chain,
      input.destinationAddress
    ).toUint8Array()
  )
  const destinationAddresses = getExecutorTokenBridgeDestinationAddresses(
    'Mainnet',
    input.destinationAsset.chain,
    destinationDeployment.relayer
  )
  if (
    amount !== input.amountInAtomic ||
    args.recipientChain !== toChainId(input.destinationAsset.chain) ||
    !exactBytes(args.recipientAddress).equals(expectedRecipient) ||
    args.nonce !== 0 ||
    args.wrapNative !== input.sourceAsset.native ||
    !exactBytes(args.dstTransferRecipient).equals(
      Buffer.from(
        toUniversal(
          input.destinationAsset.chain,
          destinationAddresses.dstTransferRecipient
        ).toUint8Array()
      )
    ) ||
    !exactBytes(args.dstExecutionAddress).equals(
      Buffer.from(
        toUniversal(
          input.destinationAsset.chain,
          destinationAddresses.dstExecutionAddress
        ).toUint8Array()
      )
    ) ||
    signedQuote.quote.srcChain !== toChainId('Solana') ||
    signedQuote.quote.dstChain !== toChainId(input.destinationAsset.chain) ||
    signedQuote.quote.expiryTime.getTime() !== deadline.getTime()
  ) {
    throw new Error('WTT Solana source intent does not match the reviewed route')
  }
  validateRelayInstructions(relayInstructions)
  if (
    details &&
    (executionAmount !== details.estimatedCost ||
      !signedQuoteBytes.equals(
        Buffer.from(serializeLayout(signedQuoteLayout, details.signedQuote))
      ) ||
      !relayInstructions.equals(
        Buffer.from(
          serializeLayout(relayInstructionsLayout, details.relayInstructions)
        )
      ))
  ) {
    throw new Error('WTT Solana source does not match its signed executor quote')
  }

  const source = new PublicKey(input.sourceAddress)
  const mint = input.sourceAsset.native
    ? NATIVE_MINT
    : new PublicKey(input.sourceAsset.token)
  const mintAccount = await input.connection.getAccountInfo(mint, 'confirmed')
  const tokenProgram = input.sourceAsset.native
    ? TOKEN_PROGRAM_ID
    : mintAccount?.owner
  if (
    !tokenProgram ||
    (!tokenProgram.equals(TOKEN_PROGRAM_ID) &&
      !tokenProgram.equals(TOKEN_2022_PROGRAM_ID))
  ) {
    throw new Error('WTT Solana source token uses an unreviewed token program')
  }
  const sourceTokenAccount = getAssociatedTokenAddressSync(
    mint,
    source,
    false,
    tokenProgram
  )
  const tokenBridge = input.protocol.tokenBridgeProgramId
  const wormhole = input.protocol.wormholeProgramId
  const derived = wormholeCoreUtils.getWormholeDerivedAccounts(
    tokenBridge,
    wormhole
  )
  const auxiliarySigner = input.auxiliarySigners[0]
  const payee = new PublicKey(signedQuote.quote.payeeAddress)
  const expected: readonly [PublicKey, boolean, boolean][] = [
    [source, true, true],
    [pda(input.protocol.relayerProgramId, 'sender'), false, false],
    [mint, false, true],
    [sourceTokenAccount, false, true],
    [pda(input.protocol.relayerProgramId, 'tmp', [mint.toBuffer()]), false, true],
    [pda(tokenBridge, 'config'), false, false],
    [
      PublicKey.findProgramAddressSync([mint.toBuffer()], tokenBridge)[0],
      false,
      true
    ],
    [pda(tokenBridge, 'authority_signer'), false, false],
    [pda(tokenBridge, 'custody_signer'), false, false],
    [derived.wormholeBridge, false, true],
    [auxiliarySigner, true, true],
    [derived.wormholeEmitter, false, false],
    [derived.wormholeSequence, false, true],
    [derived.wormholeFeeCollector, false, true],
    [payee, false, true],
    [SystemProgram.programId, false, false],
    [tokenProgram, false, false],
    [wormhole, false, false],
    [tokenBridge, false, false],
    [ASSOCIATED_TOKEN_PROGRAM_ID, false, false],
    [input.protocol.executorProgramId, false, false],
    [SYSVAR_CLOCK_PUBKEY, false, false],
    [SYSVAR_RENT_PUBKEY, false, false]
  ]
  if (instruction.keys.length !== expected.length) {
    throw new Error('WTT Solana source has an unexpected account list')
  }
  expected.forEach(([key, signer, writable], index) =>
    assertKey(instruction, index, key, signer, writable)
  )
  const requiredSigners = input.transaction.message.staticAccountKeys.slice(
    0,
    input.transaction.message.header.numRequiredSignatures
  )
  if (
    requiredSigners.length !== 2 ||
    !requiredSigners[0].equals(source) ||
    !requiredSigners[1].equals(auxiliarySigner)
  ) {
    throw new Error('WTT Solana source has an unexpected signer set')
  }
  return {
    lookupTables: tables,
    sourceTokenAccount,
    auxiliarySigner,
    providerQuoteId: `0x${createHash('sha256')
      .update(signedQuoteBytes)
      .digest('hex')}`,
    protocolFeeLamports: executionAmount
  }
}
