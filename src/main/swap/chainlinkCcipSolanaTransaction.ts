import { createHash } from 'node:crypto'

import { SolanaChain } from '@chainlink/ccip-sdk/dist/solana/index.js'
import type { UnsignedSolanaTx } from '@chainlink/ccip-sdk/dist/solana/types.js'
import {
  createApproveInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID
} from '@solana/spl-token'
import {
  PublicKey,
  SystemProgram,
  TransactionMessage,
  type AddressLookupTableAccount,
  type Connection,
  type TransactionInstruction,
  type VersionedTransaction
} from '@solana/web3.js'
import { getAddress, getBytes, zeroPadValue } from 'ethers'

import type { WormholeAutomaticAsset } from './wormholeAutomaticConfig'
import {
  getChainlinkCcipNetwork,
  type ChainlinkCcipNetworkId
} from './chainlinkCcipConfig'
import type { ChainlinkCcipTopology } from './chainlinkCcipValidation'

const CCIP_SEND_DISCRIMINATOR = createHash('sha256')
  .update('global:ccip_send')
  .digest()
  .subarray(0, 8)

const MAX_CCIP_INSTRUCTION_BYTES = 4_096
const CCIP_STATIC_ACCOUNT_COUNT = 18

interface Cursor {
  offset: number
}

export interface DecodedChainlinkCcipSolanaSend {
  readonly destinationChainSelector: bigint
  readonly receiver: Buffer
  readonly data: Buffer
  readonly tokenAmounts: readonly {
    readonly token: PublicKey
    readonly amount: bigint
  }[]
  readonly feeToken: PublicKey
  readonly extraArgs: Buffer
  readonly tokenIndexes: Buffer
}

export interface PreparedChainlinkCcipSolanaInstructions {
  readonly instructions: readonly TransactionInstruction[]
  readonly lookupTables: readonly AddressLookupTableAccount[]
  readonly sourceTokenAccount: PublicKey
  readonly routerDelegate: PublicKey
}

export interface ValidatedChainlinkCcipSolanaTransaction {
  readonly lookupTables: readonly AddressLookupTableAccount[]
  readonly sourceTokenAccount: PublicKey
  readonly routerDelegate: PublicKey
  readonly providerQuoteId: string
}

function requireBytes(data: Buffer, cursor: Cursor, length: number): Buffer {
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    cursor.offset + length > data.length
  ) {
    throw new Error('CCIP Solana instruction is truncated')
  }
  const value = data.subarray(cursor.offset, cursor.offset + length)
  cursor.offset += length
  return value
}

function u32(data: Buffer, cursor: Cursor): number {
  return requireBytes(data, cursor, 4).readUInt32LE(0)
}

function u64(data: Buffer, cursor: Cursor): bigint {
  return requireBytes(data, cursor, 8).readBigUInt64LE(0)
}

function bytes(data: Buffer, cursor: Cursor): Buffer {
  return requireBytes(data, cursor, u32(data, cursor))
}

export function decodeChainlinkCcipSolanaSendInstruction(
  value: Uint8Array
): DecodedChainlinkCcipSolanaSend {
  const data = Buffer.from(value)
  if (
    data.length > MAX_CCIP_INSTRUCTION_BYTES ||
    !data.subarray(0, 8).equals(CCIP_SEND_DISCRIMINATOR)
  ) {
    throw new Error('CCIP Solana instruction has an unknown discriminator')
  }
  const cursor = { offset: 8 }
  const destinationChainSelector = u64(data, cursor)
  const receiver = bytes(data, cursor)
  const messageData = bytes(data, cursor)
  const tokenCount = u32(data, cursor)
  if (tokenCount > 8) {
    throw new Error('CCIP Solana instruction contains too many token transfers')
  }
  const tokenAmounts = []
  for (let index = 0; index < tokenCount; index += 1) {
    tokenAmounts.push({
      token: new PublicKey(requireBytes(data, cursor, 32)),
      amount: u64(data, cursor)
    })
  }
  const feeToken = new PublicKey(requireBytes(data, cursor, 32))
  const extraArgs = bytes(data, cursor)
  const tokenIndexes = bytes(data, cursor)
  if (cursor.offset !== data.length) {
    throw new Error('CCIP Solana instruction has trailing bytes')
  }
  return {
    destinationChainSelector,
    receiver,
    data: messageData,
    tokenAmounts,
    feeToken,
    extraArgs,
    tokenIndexes
  }
}

function routerDelegate(router: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('fee_billing_signer')],
    router
  )[0]
}

function isApproveInstruction(instruction: TransactionInstruction): boolean {
  const data = Buffer.from(instruction.data)
  return (
    instruction.programId.equals(TOKEN_PROGRAM_ID) &&
    data.length >= 1 &&
    (data[0] === 4 || data[0] === 13)
  )
}

/**
 * The official SDK may omit approval when an old Router delegation is already
 * large enough. ARX replaces any SDK approval with one exact delegation in the
 * same atomic transaction, so stale or unlimited delegated amounts are never
 * reused.
 */
export function prepareExactChainlinkCcipSolanaInstructions(input: {
  readonly unsigned: UnsignedSolanaTx
  readonly sourceAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly amountInAtomic: bigint
}): PreparedChainlinkCcipSolanaInstructions {
  const source = new PublicKey(input.sourceAddress)
  const router = new PublicKey(getChainlinkCcipNetwork('solana')!.router)
  const sourceMint = new PublicKey(input.sourceAsset.token)
  const sourceTokenAccount = getAssociatedTokenAddressSync(
    sourceMint,
    source,
    true,
    TOKEN_PROGRAM_ID
  )
  const delegate = routerDelegate(router)
  const mainIndex = input.unsigned.mainIndex
  if (
    input.unsigned.family !== 'SVM' ||
    mainIndex === undefined ||
    mainIndex < 0 ||
    mainIndex >= input.unsigned.instructions.length
  ) {
    throw new Error('CCIP SDK returned an invalid Solana instruction bundle')
  }
  const send = input.unsigned.instructions[mainIndex]
  if (!send.programId.equals(router)) {
    throw new Error('CCIP SDK targeted an unpinned Solana Router')
  }
  for (const [index, instruction] of input.unsigned.instructions.entries()) {
    if (index !== mainIndex && !isApproveInstruction(instruction)) {
      throw new Error('CCIP SDK returned an unreviewed Solana instruction')
    }
  }
  const approval = createApproveInstruction(
    sourceTokenAccount,
    delegate,
    source,
    input.amountInAtomic,
    [],
    TOKEN_PROGRAM_ID
  )
  return {
    instructions: Object.freeze([approval, send]),
    lookupTables: Object.freeze([...(input.unsigned.lookupTables ?? [])]),
    sourceTokenAccount,
    routerDelegate: delegate
  }
}

function assertMeta(
  instruction: TransactionInstruction,
  index: number,
  input: {
    readonly address?: PublicKey
    readonly signer: boolean
    readonly writable: boolean
  }
): void {
  const meta = instruction.keys[index]
  if (
    !meta ||
    (input.address && !meta.pubkey.equals(input.address)) ||
    meta.isSigner !== input.signer ||
    meta.isWritable !== input.writable
  ) {
    throw new Error(`CCIP Solana account ${index} differs from its reviewed role`)
  }
}

async function resolvePinnedLookupTables(input: {
  readonly connection: Connection
  readonly transaction: VersionedTransaction
  readonly sourceMint: PublicKey
  readonly topology: ChainlinkCcipTopology
}): Promise<readonly AddressLookupTableAccount[]> {
  if (input.transaction.version !== 0) {
    throw new Error('CCIP Solana source must use a v0 transaction')
  }
  const router = new PublicKey(getChainlinkCcipNetwork('solana')!.router)
  const tokenRegistry = PublicKey.findProgramAddressSync(
    [Buffer.from('token_admin_registry'), input.sourceMint.toBuffer()],
    router
  )[0]
  const registration = await input.connection.getAccountInfo(
    tokenRegistry,
    'confirmed'
  )
  if (!registration || registration.owner.toBase58() !== router.toBase58()) {
    throw new Error('CCIP Solana token registration is unavailable')
  }
  if (registration.data.length < 105) {
    throw new Error('CCIP Solana token registration is truncated')
  }
  const pinnedAddress = new PublicKey(registration.data.subarray(73, 105))
  const lookups = input.transaction.message.addressTableLookups
  if (
    lookups.length !== 1 ||
    !lookups[0].accountKey.equals(pinnedAddress)
  ) {
    throw new Error('CCIP Solana source names an unpinned lookup table')
  }
  const resolved = (
    await input.connection.getAddressLookupTable(pinnedAddress)
  ).value
  if (
    !resolved ||
    resolved.state.deactivationSlot !== 0xffff_ffff_ffff_ffffn ||
    !resolved.state.addresses[3]?.equals(
      new PublicKey(input.topology.sourcePool)
    )
  ) {
    throw new Error('CCIP Solana token-pool lookup table is invalid')
  }
  return Object.freeze([resolved])
}

function expectedReceiver(address: string): Buffer {
  return Buffer.from(getBytes(zeroPadValue(getAddress(address), 32)))
}

function validateApproval(input: {
  readonly instruction: TransactionInstruction
  readonly source: PublicKey
  readonly sourceTokenAccount: PublicKey
  readonly delegate: PublicKey
  readonly amountInAtomic: bigint
}): void {
  const data = Buffer.from(input.instruction.data)
  if (
    !input.instruction.programId.equals(TOKEN_PROGRAM_ID) ||
    data.length !== 9 ||
    data[0] !== 4 ||
    data.readBigUInt64LE(1) !== input.amountInAtomic ||
    input.instruction.keys.length !== 3
  ) {
    throw new Error('CCIP Solana approval is not exact')
  }
  assertMeta(input.instruction, 0, {
    address: input.sourceTokenAccount,
    signer: false,
    writable: true
  })
  assertMeta(input.instruction, 1, {
    address: input.delegate,
    signer: false,
    writable: false
  })
  assertMeta(input.instruction, 2, {
    address: input.source,
    signer: true,
    writable: true
  })
}

export async function validateChainlinkCcipSolanaTransaction(input: {
  readonly connection: Connection
  readonly transaction: VersionedTransaction
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly topology: ChainlinkCcipTopology
}): Promise<ValidatedChainlinkCcipSolanaTransaction> {
  const sourceNetwork = getChainlinkCcipNetwork(input.sourceAsset.networkId)
  const destinationNetwork = getChainlinkCcipNetwork(
    input.destinationAsset.networkId
  )
  if (
    !sourceNetwork ||
    sourceNetwork.family !== 'solana' ||
    !destinationNetwork ||
    destinationNetwork.family !== 'evm' ||
    input.sourceAsset.optionId !== 'usdc-solana' ||
    input.sourceAsset.canonicality !== 'issuer-native' ||
    input.destinationAsset.symbol !== 'USDC' ||
    input.destinationAsset.canonicality !== 'issuer-native'
  ) {
    throw new Error('CCIP Solana validator received an unsupported route')
  }
  const source = new PublicKey(input.sourceAddress)
  const sourceMint = new PublicKey(input.sourceAsset.token)
  const mint = await input.connection.getAccountInfo(sourceMint, 'confirmed')
  if (!mint || !mint.owner.equals(TOKEN_PROGRAM_ID)) {
    throw new Error('CCIP Solana source token uses an unreviewed token program')
  }
  const sourceTokenAccount = getAssociatedTokenAddressSync(
    sourceMint,
    source,
    true,
    TOKEN_PROGRAM_ID
  )
  const router = new PublicKey(sourceNetwork.router)
  const delegate = routerDelegate(router)
  const lookupTables = await resolvePinnedLookupTables({
    connection: input.connection,
    transaction: input.transaction,
    sourceMint,
    topology: input.topology
  })
  const message = TransactionMessage.decompile(input.transaction.message, {
    addressLookupTableAccounts: [...lookupTables]
  })
  const required = input.transaction.message.header.numRequiredSignatures
  if (
    message.payerKey.toBase58() !== input.sourceAddress ||
    required !== 1 ||
    !input.transaction.message.staticAccountKeys[0]?.equals(source) ||
    message.instructions.length !== 2
  ) {
    throw new Error('CCIP Solana source has an unexpected payer or signer set')
  }
  validateApproval({
    instruction: message.instructions[0],
    source,
    sourceTokenAccount,
    delegate,
    amountInAtomic: input.amountInAtomic
  })
  const send = message.instructions[1]
  if (
    !send.programId.equals(router) ||
    send.keys.length <= CCIP_STATIC_ACCOUNT_COUNT
  ) {
    throw new Error('CCIP Solana source targets an invalid Router instruction')
  }
  const selector = Buffer.alloc(8)
  selector.writeBigUInt64LE(destinationNetwork.chainSelector)
  assertMeta(send, 0, {
    address: PublicKey.findProgramAddressSync([Buffer.from('config')], router)[0],
    signer: false,
    writable: false
  })
  assertMeta(send, 1, {
    address: PublicKey.findProgramAddressSync(
      [Buffer.from('dest_chain_state'), selector],
      router
    )[0],
    signer: false,
    writable: true
  })
  assertMeta(send, 3, { address: source, signer: true, writable: true })
  assertMeta(send, 4, {
    address: SystemProgram.programId,
    signer: false,
    writable: false
  })
  assertMeta(send, 9, { address: delegate, signer: false, writable: false })
  for (const index of [2, 7, 8]) {
    assertMeta(send, index, { signer: false, writable: true })
  }
  for (const index of [5, 6, 10, 11, 12, 13, 14, 15, 16, 17]) {
    assertMeta(send, index, { signer: false, writable: false })
  }

  const decoded = decodeChainlinkCcipSolanaSendInstruction(send.data)
  const extraArgs = SolanaChain.decodeExtraArgs(decoded.extraArgs)
  if (
    decoded.destinationChainSelector !== destinationNetwork.chainSelector ||
    !decoded.receiver.equals(expectedReceiver(input.destinationAddress)) ||
    decoded.data.length !== 0 ||
    decoded.tokenAmounts.length !== 1 ||
    !decoded.tokenAmounts[0].token.equals(sourceMint) ||
    decoded.tokenAmounts[0].amount !== input.amountInAtomic ||
    !decoded.feeToken.equals(PublicKey.default) ||
    decoded.tokenIndexes.length !== 1 ||
    decoded.tokenIndexes[0] !== 0 ||
    !extraArgs ||
    extraArgs._tag !== 'EVMExtraArgsV2' ||
    extraArgs.gasLimit !== 0n ||
    extraArgs.allowOutOfOrderExecution !== true
  ) {
    throw new Error('CCIP Solana ccipSend differs from the reviewed intent')
  }

  const remaining = send.keys.slice(CCIP_STATIC_ACCOUNT_COUNT)
  const remainingKeys = new Set(remaining.map((meta) => meta.pubkey.toBase58()))
  const sourcePool = new PublicKey(input.topology.sourcePool)
  const sourcePoolState = await input.connection.getAccountInfo(
    sourcePool,
    'confirmed'
  )
  if (
    !sourcePoolState ||
    !remainingKeys.has(sourceTokenAccount.toBase58()) ||
    !remainingKeys.has(sourceMint.toBase58()) ||
    !remainingKeys.has(sourcePool.toBase58()) ||
    !remainingKeys.has(sourcePoolState.owner.toBase58())
  ) {
    throw new Error('CCIP Solana token-pool account set is incomplete')
  }

  return {
    lookupTables,
    sourceTokenAccount,
    routerDelegate: delegate,
    providerQuoteId: `0x${createHash('sha256')
      .update(Buffer.from(send.data))
      .update(input.topology.sourcePool)
      .update(input.topology.destinationPool)
      .digest('hex')}`
  }
}
