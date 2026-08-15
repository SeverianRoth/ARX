import { createHash } from 'node:crypto'

import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import {
  PublicKey,
  SystemProgram,
  TransactionMessage,
  type AddressLookupTableAccount,
  type Connection,
  type TransactionInstruction,
  type VersionedTransaction
} from '@solana/web3.js'
import {
  deserializeLayout,
  toChainId
} from '@wormhole-foundation/sdk-base'
import {
  relayInstructionsLayout,
  signedQuoteLayout,
  toUniversal
} from '@wormhole-foundation/sdk-definitions'

import {
  circleV2Contracts,
  circleV2Domains,
  circleV2SvmLut,
  solanaExecutorId
} from './cctpExecutorUpstream'
import type { CctpProtocolQuote } from './circleCctpEvmRouteAdapter'
import type { WormholeAutomaticAsset } from './wormholeAutomaticConfig'

const CCTP_DEPOSIT_DISCRIMINATOR = Buffer.from(
  [215, 60, 61, 46, 114, 55, 128, 176]
)
const EXECUTOR_REQUEST_DISCRIMINATOR = Buffer.from(
  '6d6b572597c07773',
  'hex'
)
const CCTP_V2_REQUEST_BYTES = Buffer.from('4552433201', 'hex')
const MAX_EXECUTOR_LAMPORTS = 100_000_000n
const MAX_DESTINATION_GAS_LIMIT = 2_000_000n
const MAX_VECTOR_BYTES = 262_144

export interface ValidatedCctpSolanaTransaction {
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
    throw new Error(`CCTP Solana account ${index} does not match its pinned role`)
  }
}

function readVector(
  data: Buffer,
  state: { offset: number },
  label: string
): Buffer {
  if (state.offset + 4 > data.length) {
    throw new Error(`CCTP Executor truncated ${label}`)
  }
  const length = data.readUInt32LE(state.offset)
  state.offset += 4
  if (length > MAX_VECTOR_BYTES || state.offset + length > data.length) {
    throw new Error(`CCTP Executor returned an invalid ${label}`)
  }
  const value = data.subarray(state.offset, state.offset + length)
  state.offset += length
  return value
}

function decodeExecutorRequest(data: Buffer): {
  readonly amount: bigint
  readonly destinationChain: number
  readonly destinationAddress: Buffer
  readonly refundAddress: PublicKey
  readonly signedQuote: Buffer
  readonly requestBytes: Buffer
  readonly relayInstructions: Buffer
} {
  if (
    data.length < 8 + 8 + 2 + 32 + 32 + 12 ||
    !data.subarray(0, 8).equals(EXECUTOR_REQUEST_DISCRIMINATOR)
  ) {
    throw new Error('CCTP Executor instruction is not recognized')
  }
  const state = { offset: 8 }
  const amount = data.readBigUInt64LE(state.offset)
  state.offset += 8
  const destinationChain = data.readUInt16LE(state.offset)
  state.offset += 2
  const destinationAddress = data.subarray(state.offset, state.offset + 32)
  state.offset += 32
  const refundAddress = new PublicKey(
    data.subarray(state.offset, state.offset + 32)
  )
  state.offset += 32
  const signedQuote = readVector(data, state, 'signed quote')
  const requestBytes = readVector(data, state, 'request prefix')
  const relayInstructions = readVector(data, state, 'relay instructions')
  if (state.offset !== data.length) {
    throw new Error('CCTP Executor instruction contains trailing data')
  }
  return {
    amount,
    destinationChain,
    destinationAddress,
    refundAddress,
    signedQuote,
    requestBytes,
    relayInstructions
  }
}

async function lookupTables(
  connection: Connection,
  transaction: VersionedTransaction
): Promise<readonly AddressLookupTableAccount[]> {
  if (transaction.version !== 0) {
    throw new Error('CCTP Solana source must use a v0 transaction')
  }
  const lookups = transaction.message.addressTableLookups
  const pinnedAddress = circleV2SvmLut.Mainnet?.Solana
  if (!pinnedAddress) throw new Error('CCTP Solana lookup table is unpinned')
  const pinned = new PublicKey(pinnedAddress)
  if (
    lookups.length > 1 ||
    lookups.some((lookup) => !lookup.accountKey.equals(pinned))
  ) {
    throw new Error('CCTP Solana source names an unpinned lookup table')
  }
  const resolved: AddressLookupTableAccount[] = []
  for (const lookup of lookups) {
    const account = (await connection.getAddressLookupTable(lookup.accountKey))
      .value
    if (!account || !account.key.equals(pinned)) {
      throw new Error('CCTP Solana lookup table is unavailable')
    }
    resolved.push(account)
  }
  return resolved
}

function validateRelayInstructions(
  bytes: Buffer,
  destinationAsset: WormholeAutomaticAsset
): void {
  const decoded = deserializeLayout(relayInstructionsLayout, bytes)
  if (decoded.requests.length !== 1) {
    throw new Error('CCTP Solana relay instructions have an unexpected shape')
  }
  const request = decoded.requests[0].request
  if (
    request.type !== 'GasInstruction' ||
    request.gasLimit <= 0n ||
    request.gasLimit > MAX_DESTINATION_GAS_LIMIT ||
    request.msgValue !== 0n ||
    destinationAsset.networkId === 'solana'
  ) {
    throw new Error('CCTP Solana relay request exceeds ARX policy')
  }
}

export async function validateCctpSolanaTransaction(input: {
  readonly connection: Connection
  readonly transaction: VersionedTransaction
  readonly auxiliarySigners: readonly PublicKey[]
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly quoteDeadline: string
  readonly protocolQuote?: CctpProtocolQuote
}): Promise<ValidatedCctpSolanaTransaction> {
  if (
    input.sourceAsset.networkId !== 'solana' ||
    input.sourceAsset.optionId !== 'usdc-solana' ||
    input.sourceAsset.canonicality !== 'issuer-native' ||
    input.destinationAsset.networkId === 'solana' ||
    input.destinationAsset.symbol !== 'USDC' ||
    input.destinationAsset.canonicality !== 'issuer-native' ||
    input.auxiliarySigners.length !== 1
  ) {
    throw new Error('CCTP Solana validator received an unsupported route')
  }
  const deadline = new Date(input.quoteDeadline)
  if (!Number.isFinite(deadline.getTime())) {
    throw new Error('CCTP Solana quote has an invalid deadline')
  }
  const details = input.protocolQuote?.details
  if (input.protocolQuote) {
    if (
      !details ||
      details.transferTokenFee !== 0n ||
      details.nativeTokenFee !== 0n ||
      details.referrer !== undefined ||
      details.remainingAmount !== input.amountInAtomic ||
      details.fastTransferMaxFee !== 0n ||
      details.expiryTime.getTime() !== deadline.getTime() ||
      details.estimatedCost < 0n ||
      details.estimatedCost > MAX_EXECUTOR_LAMPORTS
    ) {
      throw new Error('CCTP Solana quote falls outside ARX policy')
    }
  }
  const tables = await lookupTables(input.connection, input.transaction)
  const message = TransactionMessage.decompile(input.transaction.message, {
    addressLookupTableAccounts: [...tables]
  })
  if (message.payerKey.toBase58() !== input.sourceAddress) {
    throw new Error('CCTP Solana transaction has the wrong payer')
  }
  const required = input.transaction.message.header.numRequiredSignatures
  const requiredKeys = input.transaction.message.staticAccountKeys.slice(0, required)
  const expectedSigners = new Set([
    input.sourceAddress,
    input.auxiliarySigners[0].toBase58()
  ])
  if (
    requiredKeys.length !== expectedSigners.size ||
    requiredKeys.some((key) => !expectedSigners.has(key.toBase58()))
  ) {
    throw new Error('CCTP Solana transaction has unexpected required signers')
  }
  if (message.instructions.length !== 2) {
    throw new Error('CCTP Solana transaction has an unexpected instruction count')
  }
  const solanaContracts = circleV2Contracts.Mainnet?.Solana
  const executorProgram = solanaExecutorId.Mainnet
  if (!solanaContracts || !executorProgram) {
    throw new Error('CCTP Solana deployments are unpinned')
  }
  const tokenMessenger = new PublicKey(solanaContracts.tokenMessengerV2)
  const messageTransmitter = new PublicKey(
    solanaContracts.messageTransmitterV2
  )
  const source = new PublicKey(input.sourceAddress)
  const usdc = new PublicKey(input.sourceAsset.token)
  const sourceAta = getAssociatedTokenAddressSync(usdc, source, true)
  const domain = (
    circleV2Domains.Mainnet as Partial<Record<string, number>>
  )[input.destinationAsset.chain]
  if (domain === undefined) {
    throw new Error('CCTP destination has no Circle domain')
  }
  const deposit = message.instructions.find((instruction) =>
    instruction.programId.equals(tokenMessenger)
  )
  const executor = message.instructions.find((instruction) =>
    instruction.programId.equals(new PublicKey(executorProgram))
  )
  if (!deposit || !executor || deposit === executor) {
    throw new Error('CCTP Solana transaction names an unpinned program')
  }
  if (
    deposit.data.length !== 96 ||
    !Buffer.from(deposit.data.subarray(0, 8)).equals(
      CCTP_DEPOSIT_DISCRIMINATOR
    ) ||
    deposit.data.readBigUInt64LE(8) !== input.amountInAtomic ||
    deposit.data.readUInt32LE(16) !== domain ||
    !Buffer.from(deposit.data.subarray(20, 52)).equals(
      Buffer.from(
        toUniversal(
          input.destinationAsset.chain,
          input.destinationAddress
        ).toUint8Array()
      )
    ) ||
    !Buffer.from(deposit.data.subarray(52, 84)).equals(Buffer.alloc(32)) ||
    deposit.data.readBigUInt64LE(84) !== 0n ||
    deposit.data.readUInt32LE(92) !== 0
  ) {
    throw new Error('CCTP Solana burn intent does not match the reviewed route')
  }
  const remoteDomainSeed = Buffer.from(domain.toString())
  const expectedDepositKeys: readonly [PublicKey, boolean, boolean][] = [
    // v0 compilation promotes a duplicated account to its transaction-wide
    // writable role; source is writable in this same instruction at index 1.
    [source, true, true],
    [source, true, true],
    [pda(tokenMessenger, 'sender_authority'), false, false],
    [sourceAta, false, true],
    [pda(tokenMessenger, 'denylist_account', [source.toBuffer()]), false, false],
    [pda(messageTransmitter, 'message_transmitter'), false, true],
    [pda(tokenMessenger, 'token_messenger'), false, false],
    [
      pda(tokenMessenger, 'remote_token_messenger', [remoteDomainSeed]),
      false,
      false
    ],
    [pda(tokenMessenger, 'token_minter'), false, false],
    [pda(tokenMessenger, 'local_token', [usdc.toBuffer()]), false, true],
    [usdc, false, true],
    [input.auxiliarySigners[0], true, true],
    [messageTransmitter, false, false],
    [tokenMessenger, false, false],
    [TOKEN_PROGRAM_ID, false, false],
    [SystemProgram.programId, false, false],
    [pda(tokenMessenger, '__event_authority'), false, false],
    [tokenMessenger, false, false]
  ]
  if (deposit.keys.length !== expectedDepositKeys.length) {
    throw new Error('CCTP Solana burn has an unexpected account list')
  }
  expectedDepositKeys.forEach(([key, signer, writable], index) =>
    assertKey(deposit, index, key, signer, writable)
  )

  const decodedRequest = decodeExecutorRequest(Buffer.from(executor.data))
  const signedQuote = deserializeLayout(
    signedQuoteLayout,
    decodedRequest.signedQuote
  )
  if (
    decodedRequest.amount < 0n ||
    decodedRequest.amount > MAX_EXECUTOR_LAMPORTS ||
    decodedRequest.destinationChain !== toChainId(input.destinationAsset.chain) ||
    !decodedRequest.destinationAddress.equals(
      Buffer.from(
        toUniversal(
          input.destinationAsset.chain,
          input.destinationAddress
        ).toUint8Array()
      )
    ) ||
    !decodedRequest.refundAddress.equals(source) ||
    !decodedRequest.requestBytes.equals(CCTP_V2_REQUEST_BYTES) ||
    signedQuote.quote.srcChain !== toChainId(input.sourceAsset.chain) ||
    signedQuote.quote.dstChain !== toChainId(input.destinationAsset.chain) ||
    signedQuote.quote.expiryTime.getTime() !== deadline.getTime()
  ) {
    throw new Error('CCTP Solana Executor request does not match its signed quote')
  }
  if (
    details &&
    (decodedRequest.amount !== details.estimatedCost ||
      !decodedRequest.signedQuote.equals(Buffer.from(details.signedQuote)) ||
      !decodedRequest.relayInstructions.equals(
        Buffer.from(details.relayInstructions)
      ))
  ) {
    throw new Error('CCTP Solana source does not match its provider quote')
  }
  validateRelayInstructions(
    decodedRequest.relayInstructions,
    input.destinationAsset
  )
  const payee = new PublicKey(signedQuote.quote.payeeAddress)
  if (executor.keys.length !== 3) {
    throw new Error('CCTP Solana Executor has an unexpected account list')
  }
  assertKey(executor, 0, source, true, true)
  assertKey(executor, 1, payee, false, true)
  assertKey(executor, 2, SystemProgram.programId, false, false)
  return {
    lookupTables: tables,
    sourceTokenAccount: sourceAta,
    auxiliarySigner: input.auxiliarySigners[0],
    providerQuoteId: `0x${createHash('sha256')
      .update(decodedRequest.signedQuote)
      .digest('hex')}`,
    protocolFeeLamports: decodedRequest.amount
  }
}
