import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as verifySignature
} from 'node:crypto'

import {
  checkSdkVersionSupport,
  createSwapFromSolanaInstructions,
  createSwiftOrderHash,
  createSwiftRandomKey,
  generateFetchQuoteUrlAndBody,
  getAnchorInstructionData,
  getAmountOfFractionalAmount,
  getAssociatedTokenAddress,
  getLookupTableAddress,
  getNormalizeFactor,
  getWormholeChainIdByName,
  type Quote
} from '@mayanfinance/swap-sdk'
import {
  ComputeBudgetProgram,
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Connection
} from '@solana/web3.js'
import bs58 from 'bs58'
import { Interface, getAddress } from 'ethers'
import { z } from 'zod'

import type {
  LegacyMayanSwiftCrossChainSwapOperation,
  SwapCapabilities,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { deriveEvmAddress, deriveSolanaKeypair } from '../wallet/derivation'
import { formatDecimalUnits, parseDecimalUnits } from '../wallet/amounts'
import { getEvmNetworkConfig } from '../wallet/evmNetworks'
import { withEvmProvider } from '../wallet/evmRpc'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import {
  BSC_USDT_CONTRACT,
  MAYAN_CPI_PROXY_PROGRAM_ID,
  MAYAN_FEE_MANAGER_PROGRAM_ID,
  MAYAN_EXPLORER_API,
  MAYAN_PRICE_API,
  MAYAN_SOLANA_LOOKUP_TABLE,
  MAYAN_SWAP_SDK_WIRE_VERSION,
  MAYAN_SWIFT_PAIR_KEY,
  MAYAN_SWIFT_SOURCE_PROGRAM_ALLOWLIST,
  MAYAN_SWIFT_V2_EVM_DESTINATION_CONTRACT,
  MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID,
  SOLANA_USDT_MINT
} from './mayanSwiftConfig'
import { unwrapApprovedMayanCpiProxyInstructions } from './mayanSolanaTransaction'

export { unwrapApprovedMayanCpiProxyInstructions } from './mayanSolanaTransaction'

const SOLANA_USDT_DECIMALS = 6
const BSC_USDT_DECIMALS = 18
const QUOTE_TTL_MS = 120_000
const DEADLINE_SAFETY_MS = 30_000
const MAX_PROTOCOL_DEADLINE_MS = 30 * 60_000
const REQUEST_TIMEOUT_MS = 15_000
const BSC_WORMHOLE_CHAIN_ID = 4
const SOLANA_WORMHOLE_CHAIN_ID = 1
const SWIFT_V2_INIT_DATA_SIZE = 198
const ZERO_SIGNATURE = new Uint8Array(64)

const BSC_USDT_TRANSFER = new Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)'
])
const SWIFT_V2_DESTINATION = new Interface([
  'event OrderFulfilled(bytes32 key, uint64 sequence, uint256 netAmount)'
])

const mayanTokenSchema = z
  .object({
    symbol: z.string().min(1).max(32),
    mint: z.string().min(1).max(128),
    contract: z.string().min(1).max(128),
    chainId: z.number().int().nonnegative(),
    wChainId: z.number().int().positive(),
    decimals: z.number().int().min(0).max(30),
    verified: z.literal(true),
    standard: z.enum(['native', 'erc20', 'spl', 'spl2022'])
  })
  .passthrough()

const mayanSwiftQuoteSchema = z
  .object({
    type: z.literal('SWIFT'),
    swiftVersion: z.literal('V2'),
    quoteId: z.string().regex(/^0x[a-fA-F0-9]{32}$/u),
    memoHex: z.string().regex(/^0x[a-fA-F0-9]{32}$/u),
    fromChain: z.literal('solana'),
    toChain: z.literal('bsc'),
    fromToken: mayanTokenSchema,
    toToken: mayanTokenSchema,
    effectiveAmountIn64: z.string().regex(/^[1-9]\d*$/u),
    expectedAmountOut: z.number().finite().positive(),
    expectedAmountOutBaseUnits: z.string().regex(/^[1-9]\d*$/u),
    minAmountOut: z.number().finite().positive(),
    minReceived: z.number().finite().positive(),
    minReceivedBaseUnits: z.string().regex(/^[1-9]\d*$/u),
    slippageBps: z.number().int().min(0).max(5_000),
    gasDrop: z.literal(0),
    deadline64: z.string().regex(/^[1-9]\d*$/u),
    referrerBps: z.literal(0),
    protocolBps: z.number().int().min(0).max(255),
    protocolFeeUsd: z.number().finite().nonnegative().optional(),
    swiftInputContract: z.string().min(1).max(128),
    swiftInputDecimals: z.literal(SOLANA_USDT_DECIMALS),
    swiftInputContractStandard: z.literal('spl'),
    swiftMayanContract: z.string().min(1).max(128),
    swiftAuctionMode: z.literal(3),
    gasless: z.literal(false),
    suggestedPriorityFee: z.number().int().nonnegative().max(1_000_000),
    rentCost: z.string().regex(/^\d+$/u).optional(),
    cancelRelayerFee64: z.string().regex(/^\d+$/u),
    refundRelayerFee64: z.string().regex(/^\d+$/u),
    submitRelayerFee64: z.string().regex(/^\d+$/u),
    etaSeconds: z.number().int().positive().max(3_600),
    onlyBridging: z.boolean()
  })
  .passthrough()

const mayanQuoteEnvelopeSchema = z
  .object({
    minimumSdkVersion: z.tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
      z.number().int().nonnegative()
    ]),
    quotes: z.array(z.unknown()).max(20)
  })
  .passthrough()

const mayanQuoteErrorSchema = z
  .object({
    code: z.string().max(80),
    msg: z.string().max(240),
    data: z
      .object({
        minAmountIn: z.number().finite().positive().optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough()

export function mayanQuoteFailureMessage(input: unknown): string | undefined {
  const parsed = mayanQuoteErrorSchema.safeParse(input)
  if (!parsed.success) return undefined
  if (
    parsed.data.code === 'AMOUNT_TOO_SMALL' &&
    parsed.data.data?.minAmountIn !== undefined
  ) {
    return `Minimum for this Wormhole route is ${parsed.data.data.minAmountIn} USDT`
  }
  return undefined
}

const mayanExplorerTransactionSchema = z
  .object({
    txHash: z.string().min(32).max(160),
    goals: z.array(z.string().max(40)).max(20).optional(),
    scannerUrl: z.string().url().optional()
  })
  .passthrough()

const mayanExplorerSwapSchema = z
  .object({
    trader: z.string().min(1).max(160).nullable().optional(),
    sourceTxHash: z.string().min(32).max(160),
    sourceChain: z.string().min(1).max(40),
    destChain: z.string().min(1).max(40),
    destAddress: z.string().min(1).max(160),
    fromTokenAddress: z.string().min(1).max(160),
    toTokenAddress: z.string().min(1).max(160),
    service: z.string().min(1).max(80),
    clientStatus: z.string().min(1).max(80).optional(),
    status: z.string().min(1).max(120).optional(),
    fulfillTxHash: z.string().min(32).max(160).nullable().optional(),
    refundTxHash: z.string().min(32).max(160).nullable().optional(),
    orderHash: z.string().min(1).max(160).nullable().optional(),
    toAmount: z
      .union([z.string(), z.number(), z.record(z.string(), z.unknown())])
      .nullable()
      .optional(),
    toAmount64: z.string().regex(/^\d+$/u).nullable().optional(),
    txs: z.array(mayanExplorerTransactionSchema).max(50).optional()
  })
  .passthrough()

type ValidatedMayanSwiftQuote = Quote & {
  protocolFeeUsd?: number
  rentCost?: string
}

interface BuiltSwiftTransaction {
  readonly instructions: readonly TransactionInstruction[]
  readonly message: ReturnType<TransactionMessage['compileToV0Message']>
  readonly transaction: VersionedTransaction
  readonly blockhash: string
  readonly lastValidBlockHeight: number
  readonly networkFeeLamports: bigint
  readonly routeAccountRentLamports: bigint
  readonly estimatedFeeLamports: bigint
  readonly unitsConsumed?: number
  readonly preparedCommitment: string
}

interface InternalWormholeQuote {
  readonly publicQuote: SwapQuote
  readonly protocolQuote: ValidatedMayanSwiftQuote
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly orderHash: string
}

function normalizeHexAddress(value: string): string {
  return getAddress(value).toLowerCase()
}

function exactSafeInteger(value: number | null, label: string): bigint {
  if (value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Solana RPC returned an invalid ${label}`)
  }
  return BigInt(value)
}

function quoteDeadlineMs(quote: ValidatedMayanSwiftQuote): number {
  const deadline = Number(BigInt(quote.deadline64) * 1_000n)
  if (!Number.isSafeInteger(deadline)) {
    throw new Error('Wormhole route returned an invalid deadline')
  }
  return deadline
}

function enforceableDestinationMinimumAtomic(
  quote: Pick<
    ValidatedMayanSwiftQuote,
    'minAmountOut' | 'toChain' | 'toToken' | 'type'
  >
): bigint {
  const normalizedDecimals = Math.min(
    quote.toToken.decimals,
    getNormalizeFactor(quote.toChain, quote.type)
  )
  return (
    getAmountOfFractionalAmount(quote.minAmountOut, normalizedDecimals) *
    10n ** BigInt(quote.toToken.decimals - normalizedDecimals)
  )
}

function canonicalInstruction(instruction: TransactionInstruction): unknown {
  return {
    programId: instruction.programId.toBase58(),
    keys: instruction.keys.map((key) => ({
      address: key.pubkey.toBase58(),
      signer: key.isSigner,
      writable: key.isWritable
    })),
    data: Buffer.from(instruction.data).toString('base64')
  }
}

function preparedCommitment(
  quote: ValidatedMayanSwiftQuote,
  sourceAddress: string,
  destinationAddress: string,
  instructions: readonly TransactionInstruction[]
): string {
  const canonical = JSON.stringify({
    provider: 'wormhole',
    protocol: 'mayan-swift-v2',
    quoteId: quote.quoteId.toLowerCase(),
    memoHex: quote.memoHex?.toLowerCase(),
    sourceAddress,
    destinationAddress: destinationAddress.toLowerCase(),
    amountIn: quote.effectiveAmountIn64,
    amountOutMinimum: quote.minReceivedBaseUnits,
    deadline: quote.deadline64,
    instructions: instructions.map(canonicalInstruction),
    addressLookupTablesUsedBySignedMessage: []
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

function readU64Le(data: Buffer, offset: number): bigint {
  return data.readBigUInt64LE(offset)
}

function expectedBytes32EvmAddress(address: string): Buffer {
  return Buffer.concat([
    Buffer.alloc(12),
    Buffer.from(normalizeHexAddress(address).slice(2), 'hex')
  ])
}

interface ExpectedInstructionKey {
  readonly publicKey: PublicKey
  readonly signer: boolean
  readonly writable: boolean
}

function instructionKeysMatch(
  instruction: TransactionInstruction,
  expected: readonly ExpectedInstructionKey[]
): boolean {
  return (
    instruction.keys.length === expected.length &&
    instruction.keys.every((key, index) => {
      const required = expected[index]
      return (
        key.pubkey.equals(required.publicKey) &&
        key.isSigner === required.signer &&
        key.isWritable === required.writable
      )
    })
  )
}

export function validateMayanSwiftInstructions(
  quote: ValidatedMayanSwiftQuote,
  sourceAddress: string,
  destinationAddress: string,
  instructions: readonly TransactionInstruction[],
  lookupTables: readonly AddressLookupTableAccount[],
  signers: readonly { publicKey: PublicKey }[],
  hasSeparateSwapMessage: boolean
): void {
  if (hasSeparateSwapMessage || signers.length !== 0) {
    throw new Error(
      'Wormhole route unexpectedly requires an opaque source swap'
    )
  }
  if (
    lookupTables.length !== 1 ||
    lookupTables[0].key.toBase58() !== MAYAN_SOLANA_LOOKUP_TABLE
  ) {
    throw new Error('Wormhole route returned an unexpected Solana lookup table')
  }

  const allowedPrograms = new Set(MAYAN_SWIFT_SOURCE_PROGRAM_ALLOWLIST)
  const source = new PublicKey(sourceAddress)
  const swiftProgram = new PublicKey(MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID)
  const tokenProgram = new PublicKey(
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
  )
  const associatedTokenProgram = new PublicKey(
    'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
  )
  const mint = new PublicKey(SOLANA_USDT_MINT)
  const randomKey = createSwiftRandomKey(quote)
  const orderHash = createSwiftOrderHash(
    quote,
    sourceAddress,
    destinationAddress,
    null,
    randomKey.toString('hex'),
    null
  )
  const destinationChain = Buffer.alloc(2)
  destinationChain.writeUInt16LE(BSC_WORMHOLE_CHAIN_ID)
  const [state] = PublicKey.findProgramAddressSync(
    [Buffer.from('STATE_SOURCE'), orderHash, destinationChain],
    swiftProgram
  )
  const sourceTokenAccount = getAssociatedTokenAddress(
    mint,
    source,
    false,
    tokenProgram
  )
  const stateTokenAccount = getAssociatedTokenAddress(
    mint,
    state,
    true,
    tokenProgram
  )
  let swiftInstruction: TransactionInstruction | undefined
  let exactTransferCount = 0
  let exactAtaCount = 0
  let exactComputeBudgetCount = 0

  for (const instruction of instructions) {
    const program = instruction.programId.toBase58()
    if (!allowedPrograms.has(program)) {
      throw new Error(
        `Wormhole route requested unapproved Solana program ${program}`
      )
    }
    for (const key of instruction.keys) {
      if (key.isSigner && !key.pubkey.equals(source)) {
        throw new Error('Wormhole route requested an unexpected signer')
      }
    }
    if (program === ComputeBudgetProgram.programId.toBase58()) {
      const data = Buffer.from(instruction.data)
      if (
        quote.suggestedPriorityFee <= 0 ||
        data.length !== 9 ||
        data[0] !== 3 ||
        readU64Le(data, 1) !== BigInt(quote.suggestedPriorityFee) ||
        instruction.keys.length !== 0
      ) {
        throw new Error('Wormhole route requested an unexpected compute budget')
      }
      exactComputeBudgetCount += 1
    }
    if (program === associatedTokenProgram.toBase58()) {
      if (
        !Buffer.from(instruction.data).equals(Buffer.from([1])) ||
        !instructionKeysMatch(instruction, [
          { publicKey: source, signer: true, writable: true },
          { publicKey: stateTokenAccount, signer: false, writable: true },
          { publicKey: state, signer: false, writable: false },
          { publicKey: mint, signer: false, writable: false },
          {
            publicKey: SystemProgram.programId,
            signer: false,
            writable: false
          },
          { publicKey: tokenProgram, signer: false, writable: false },
          { publicKey: SYSVAR_RENT_PUBKEY, signer: false, writable: false }
        ])
      ) {
        throw new Error('Wormhole route requested an unexpected token account')
      }
      exactAtaCount += 1
    }
    if (program === MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID) {
      if (swiftInstruction) {
        throw new Error(
          'Wormhole route contains multiple Swift initializations'
        )
      }
      swiftInstruction = instruction
    }
    if (
      program === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' &&
      instruction.data.length === 9 &&
      instruction.data[0] === 3 &&
      readU64Le(Buffer.from(instruction.data), 1) ===
        BigInt(quote.effectiveAmountIn64)
    ) {
      if (
        !instructionKeysMatch(instruction, [
          { publicKey: sourceTokenAccount, signer: false, writable: true },
          { publicKey: stateTokenAccount, signer: false, writable: true },
          { publicKey: source, signer: true, writable: false }
        ])
      ) {
        throw new Error('Wormhole route token transfer has unexpected accounts')
      }
      exactTransferCount += 1
    }
  }

  const expectedComputeBudgetCount = quote.suggestedPriorityFee > 0 ? 1 : 0
  if (
    !swiftInstruction ||
    exactTransferCount !== 1 ||
    exactAtaCount !== 1 ||
    exactComputeBudgetCount !== expectedComputeBudgetCount ||
    instructions.length !== 3 + expectedComputeBudgetCount
  ) {
    throw new Error('Wormhole route does not contain the exact source sequence')
  }
  if (
    !instructionKeysMatch(swiftInstruction, [
      { publicKey: source, signer: false, writable: false },
      { publicKey: source, signer: true, writable: true },
      { publicKey: state, signer: false, writable: true },
      { publicKey: stateTokenAccount, signer: false, writable: true },
      { publicKey: sourceTokenAccount, signer: false, writable: true },
      { publicKey: swiftProgram, signer: false, writable: false },
      { publicKey: mint, signer: false, writable: false },
      {
        publicKey: new PublicKey(MAYAN_FEE_MANAGER_PROGRAM_ID),
        signer: false,
        writable: false
      },
      { publicKey: tokenProgram, signer: false, writable: false },
      { publicKey: SystemProgram.programId, signer: false, writable: false }
    ])
  ) {
    throw new Error('Wormhole Swift initialization has unexpected accounts')
  }
  const data = Buffer.from(swiftInstruction.data)
  if (data.length !== SWIFT_V2_INIT_DATA_SIZE) {
    throw new Error('Wormhole Swift initialization has an unexpected shape')
  }
  const normalizedOutDecimals = Math.min(
    quote.toToken.decimals,
    getNormalizeFactor(quote.toChain, quote.type)
  )
  const expectedMinimum = getAmountOfFractionalAmount(
    quote.minAmountOut,
    normalizedOutDecimals
  )
  const expectedRandom = randomKey
  const expectedTokenOut = expectedBytes32EvmAddress(BSC_USDT_CONTRACT)

  if (
    !data.subarray(0, 8).equals(getAnchorInstructionData('init_order')) ||
    readU64Le(data, 8) !== BigInt(quote.effectiveAmountIn64) ||
    data[16] !== 0 ||
    readU64Le(data, 17) !== BigInt(quote.submitRelayerFee64!) ||
    !data
      .subarray(25, 57)
      .equals(expectedBytes32EvmAddress(destinationAddress)) ||
    data.readUInt16LE(57) !== BSC_WORMHOLE_CHAIN_ID ||
    !data.subarray(59, 91).equals(expectedTokenOut) ||
    readU64Le(data, 91) !== expectedMinimum ||
    readU64Le(data, 99) !== 0n ||
    readU64Le(data, 107) !== BigInt(quote.cancelRelayerFee64!) ||
    readU64Le(data, 115) !== BigInt(quote.refundRelayerFee64!) ||
    readU64Le(data, 123) !== BigInt(quote.deadline64) ||
    !data.subarray(131, 163).equals(SystemProgram.programId.toBuffer()) ||
    data[163] !== 0 ||
    data[164] !== quote.protocolBps ||
    data[165] !== quote.swiftAuctionMode ||
    !data.subarray(166, 198).equals(expectedRandom)
  ) {
    throw new Error('Wormhole Swift initialization does not match the quote')
  }
}

export function validateMayanSwiftQuote(
  input: unknown,
  amountInAtomic: bigint,
  memoHex: string
): ValidatedMayanSwiftQuote {
  const quote = mayanSwiftQuoteSchema.parse(input)
  const deadlineMs = quoteDeadlineMs(quote as ValidatedMayanSwiftQuote)
  const enforceableMinimum = enforceableDestinationMinimumAtomic(
    quote as ValidatedMayanSwiftQuote
  )
  const apiMinimum = BigInt(quote.minReceivedBaseUnits)
  const destinationNormalizationUnit =
    10n ** BigInt(BSC_USDT_DECIMALS - getNormalizeFactor('bsc', 'SWIFT'))
  const cancelAndRefundFees =
    BigInt(quote.cancelRelayerFee64) + BigInt(quote.refundRelayerFee64)
  const maximumRefundPathFee =
    amountInAtomic / 100n > 100_000n ? amountInAtomic / 100n : 100_000n
  if (
    quote.fromToken.contract !== SOLANA_USDT_MINT ||
    quote.fromToken.mint !== SOLANA_USDT_MINT ||
    quote.fromToken.wChainId !== SOLANA_WORMHOLE_CHAIN_ID ||
    quote.fromToken.decimals !== SOLANA_USDT_DECIMALS ||
    quote.fromToken.standard !== 'spl' ||
    quote.toToken.contract.toLowerCase() !== BSC_USDT_CONTRACT ||
    quote.toToken.wChainId !== BSC_WORMHOLE_CHAIN_ID ||
    quote.toToken.chainId !== 56 ||
    quote.toToken.decimals !== BSC_USDT_DECIMALS ||
    quote.toToken.standard !== 'erc20' ||
    quote.swiftInputContract !== SOLANA_USDT_MINT ||
    quote.swiftMayanContract !== MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID ||
    quote.effectiveAmountIn64 !== amountInAtomic.toString() ||
    quote.memoHex.toLowerCase() !== memoHex.toLowerCase() ||
    apiMinimum > BigInt(quote.expectedAmountOutBaseUnits) ||
    apiMinimum < enforceableMinimum ||
    apiMinimum - enforceableMinimum >= destinationNormalizationUnit ||
    quote.submitRelayerFee64 !== '0' ||
    cancelAndRefundFees >= amountInAtomic ||
    cancelAndRefundFees > maximumRefundPathFee ||
    quote.protocolBps > 100 ||
    deadlineMs <= Date.now() + DEADLINE_SAFETY_MS ||
    deadlineMs > Date.now() + MAX_PROTOCOL_DEADLINE_MS
  ) {
    throw new Error('Wormhole returned a route outside ARX policy')
  }
  return quote as unknown as ValidatedMayanSwiftQuote
}

function solanaExplorerUrl(signature: string): string {
  return `https://solscan.io/tx/${encodeURIComponent(signature)}`
}

function bscExplorerUrl(txHash: string): string {
  return `https://bscscan.com/tx/${encodeURIComponent(txHash)}`
}

function operationHistory(
  operation: LegacyMayanSwiftCrossChainSwapOperation
): SwapHistoryItem {
  const status: SwapHistoryItem['status'] =
    operation.status === 'completed'
      ? 'confirmed'
      : operation.status === 'refunded'
        ? 'refunded'
        : operation.status === 'failed'
          ? 'failed'
          : 'pending'
  return {
    id: operation.id,
    providerId: 'wormhole',
    networkId: 'solana',
    destinationNetworkId: 'bsc',
    fromAssetOptionId: operation.fromAssetOptionId,
    toAssetOptionId: operation.toAssetOptionId,
    amountIn: operation.amountIn,
    ...(operation.amountOutActual
      ? { amountOut: operation.amountOutActual }
      : operation.status === 'completed'
        ? { amountOut: operation.amountOutQuoted }
        : {}),
    txHash: operation.sourceTxHash,
    status,
    timestamp: operation.createdAt,
    explorerUrl: solanaExplorerUrl(operation.sourceTxHash),
    ...(operation.destinationTxHash
      ? {
          destinationTxHash: operation.destinationTxHash,
          destinationExplorerUrl:
            operation.destinationExplorerUrl ??
            bscExplorerUrl(operation.destinationTxHash)
        }
      : {}),
    ...(operation.statusMessage
      ? { statusMessage: operation.statusMessage }
      : {})
  }
}

function assertQuoteRequest(request: SwapQuoteRequest): bigint {
  if (
    request.fromAssetOptionId !== 'usdt-solana' ||
    request.toAssetOptionId !== 'usdt-bsc'
  ) {
    throw new Error('Wormhole does not currently support this ARX route')
  }
  if (request.providerId && request.providerId !== 'wormhole') {
    throw new Error('Select Wormhole for this cross-chain route')
  }
  if (
    request.slippage.mode === 'custom' &&
    (!Number.isInteger(request.slippage.basisPoints) ||
      request.slippage.basisPoints < 1 ||
      request.slippage.basisPoints > 5_000)
  ) {
    throw new Error('Slippage must be between 0.01% and 50%')
  }
  return parseDecimalUnits(request.amount, SOLANA_USDT_DECIMALS)
}

function providerFeeBasisPoints(
  quote: ValidatedMayanSwiftQuote,
  amountInAtomic: bigint
): number {
  const amountIn = Number(amountInAtomic) / 10 ** SOLANA_USDT_DECIMALS
  if (
    quote.protocolFeeUsd !== undefined &&
    Number.isFinite(amountIn) &&
    amountIn > 0
  ) {
    return Math.max(
      0,
      Math.min(10_000, Math.round((quote.protocolFeeUsd / amountIn) * 10_000))
    )
  }
  return quote.protocolBps ?? 0
}

function formattedRate(amountIn: bigint, amountOut: bigint): string {
  const input = Number(amountIn) / 10 ** SOLANA_USDT_DECIMALS
  const output = Number(amountOut) / 10 ** BSC_USDT_DECIMALS
  if (!Number.isFinite(input) || !Number.isFinite(output) || input <= 0) {
    throw new Error('Wormhole quote amount is outside the supported range')
  }
  return (output / input).toFixed(12).replace(/\.?0+$/u, '')
}

function ed25519PublicKey(
  publicKey: Uint8Array
): ReturnType<typeof createPublicKey> {
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex')
  return createPublicKey({
    key: Buffer.concat([spkiPrefix, Buffer.from(publicKey)]),
    format: 'der',
    type: 'spki'
  })
}

function assertSignedVersionedTransaction(
  transaction: VersionedTransaction,
  expectedSigner: PublicKey
): string {
  if (transaction.signatures.length !== 1) {
    throw new Error('Wormhole source transaction has unexpected signatures')
  }
  const signature = transaction.signatures[0]
  if (
    Buffer.from(signature).equals(Buffer.from(ZERO_SIGNATURE)) ||
    !verifySignature(
      null,
      Buffer.from(transaction.message.serialize()),
      ed25519PublicKey(expectedSigner.toBytes()),
      Buffer.from(signature)
    )
  ) {
    throw new Error('Wormhole source transaction signature is invalid')
  }
  return bs58.encode(signature)
}

function explorerChainMatches(
  value: string,
  name: string,
  wormholeId: number
): boolean {
  return value.toLowerCase() === name || value === String(wormholeId)
}

function extractFulfillHash(
  explorer: z.infer<typeof mayanExplorerSwapSchema>
): string | undefined {
  const direct = explorer.fulfillTxHash
  if (direct && /^0x[a-fA-F0-9]{64}$/u.test(direct)) return direct
  return explorer.txs?.find(
    (transaction) =>
      /^0x[a-fA-F0-9]{64}$/u.test(transaction.txHash) &&
      (transaction.goals?.some((goal) =>
        ['FULFILL', 'SETTLE', 'REDEEM', 'CLAIM'].includes(goal.toUpperCase())
      ) ??
        false) &&
      (transaction.scannerUrl?.startsWith('https://bscscan.com/') ?? false)
  )?.txHash
}

function publicKeyText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (
    typeof value === 'object' &&
    value !== null &&
    'toBase58' in value &&
    typeof value.toBase58 === 'function'
  ) {
    return String(value.toBase58())
  }
  return undefined
}

function instructionReferencesSwiftState(
  input: unknown,
  state: PublicKey,
  stateTokenAccount: PublicKey
): boolean {
  if (typeof input !== 'object' || input === null) return false
  const instruction = input as { programId?: unknown; accounts?: unknown }
  if (
    publicKeyText(instruction.programId) !== MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID ||
    !Array.isArray(instruction.accounts)
  ) {
    return false
  }
  const expected = new Set([state.toBase58(), stateTokenAccount.toBase58()])
  return instruction.accounts.some((account) => {
    const address = publicKeyText(account)
    return address !== undefined && expected.has(address)
  })
}

export class WormholeRouteService {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #quotes = new Map<string, InternalWormholeQuote>()

  constructor(transport: NetworkTransport, store: PublicStateStore) {
    this.#transport = transport
    this.#store = store
    if (
      getWormholeChainIdByName('solana') !== SOLANA_WORMHOLE_CHAIN_ID ||
      getWormholeChainIdByName('bsc') !== BSC_WORMHOLE_CHAIN_ID ||
      getLookupTableAddress('solana') !== MAYAN_SOLANA_LOOKUP_TABLE
    ) {
      throw new Error('Pinned Wormhole route constants do not match the SDK')
    }
  }

  getCapabilities(): SwapCapabilities {
    return {
      localSettingsConnected: true,
      quoteRoutingConnected: true,
      supportedNetworkIds: ['solana', 'bsc'],
      supportedProviderIds: ['wormhole'],
      crossChainProvidersByPair: {
        [MAYAN_SWIFT_PAIR_KEY]: ['wormhole']
      }
    }
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const amountInAtomic = assertQuoteRequest(request)
    const memoHex = `0x${randomBytes(16).toString('hex')}`
    const { url, body } = generateFetchQuoteUrlAndBody(
      {
        amountIn64: amountInAtomic.toString(),
        fromToken: SOLANA_USDT_MINT,
        fromChain: 'solana',
        toToken: BSC_USDT_CONTRACT,
        toChain: 'bsc',
        slippageBps:
          request.slippage.mode === 'auto'
            ? 'auto'
            : request.slippage.basisPoints,
        gasDrop: 0,
        referrerBps: 0,
        destinationAddress: profile.evmAddress
      },
      {
        wormhole: false,
        swift: true,
        mctp: false,
        shuttle: false,
        fastMctp: false,
        gasless: false,
        onlyDirect: true,
        fullList: true,
        guaranteedOutput: true,
        monoChain: false,
        memoHex
      }
    )
    if (
      url !== MAYAN_PRICE_API ||
      !body.includes(MAYAN_SWAP_SDK_WIRE_VERSION)
    ) {
      throw new Error('Pinned Wormhole quote transport does not match the SDK')
    }
    const response = await this.#transport.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const responseBody: unknown = await response.json()
    if (!response.ok) {
      const providerMessage = mayanQuoteFailureMessage(responseBody)
      if (providerMessage) throw new Error(providerMessage)
      throw new Error('Wormhole could not quote this route')
    }
    const payload = mayanQuoteEnvelopeSchema.parse(responseBody)
    if (!checkSdkVersionSupport(payload.minimumSdkVersion)) {
      throw new Error('The installed Wormhole route SDK is outdated')
    }
    const candidates = payload.quotes
      .map((candidate) => {
        try {
          return validateMayanSwiftQuote(candidate, amountInAtomic, memoHex)
        } catch {
          return null
        }
      })
      .filter(
        (candidate): candidate is ValidatedMayanSwiftQuote => candidate !== null
      )
    if (candidates.length === 0) {
      throw new Error('Wormhole returned no approved native-USDT route')
    }
    const protocolQuote = candidates.sort((left, right) => {
      const outputDifference =
        enforceableDestinationMinimumAtomic(right) -
        enforceableDestinationMinimumAtomic(left)
      if (outputDifference !== 0n) return outputDifference > 0n ? 1 : -1
      return left.etaSeconds - right.etaSeconds
    })[0]
    const connection = createSolanaConnection(this.#transport, 'solana')
    const built = await this.#buildTransaction(
      connection,
      protocolQuote,
      profile.solanaAddress,
      profile.evmAddress,
      false
    )
    const amountOutAtomic = BigInt(protocolQuote.expectedAmountOutBaseUnits)
    const amountOutMinimumAtomic =
      enforceableDestinationMinimumAtomic(protocolQuote)
    const deadlineMs = quoteDeadlineMs(protocolQuote)
    const expiresAtMs = Math.min(
      Date.now() + QUOTE_TTL_MS,
      deadlineMs - DEADLINE_SAFETY_MS
    )
    if (expiresAtMs <= Date.now()) {
      throw new Error('Wormhole route expired while it was being verified')
    }
    const quoteId = randomUUID()
    const publicQuote: SwapQuote = {
      id: quoteId,
      providerId: 'wormhole',
      networkId: 'solana',
      destinationNetworkId: 'bsc',
      executionKind: 'cross-chain',
      crossChainRoute: {
        protocol: 'mayan-swift-v2',
        label: 'Mayan Swift v2',
        destinationAssetForm: 'native',
        automaticCompletion: true,
        trustModel: 'solver-and-guardian'
      },
      chainId: SOLANA_WORMHOLE_CHAIN_ID,
      fromAssetOptionId: 'usdt-solana',
      toAssetOptionId: 'usdt-bsc',
      amountIn: formatDecimalUnits(amountInAtomic, SOLANA_USDT_DECIMALS),
      amountOut: formatDecimalUnits(amountOutAtomic, BSC_USDT_DECIMALS),
      amountOutMinimum: formatDecimalUnits(
        amountOutMinimumAtomic,
        BSC_USDT_DECIMALS
      ),
      rate: formattedRate(amountInAtomic, amountOutAtomic),
      route: [],
      effectiveSlippageBasisPoints: protocolQuote.slippageBps,
      autoSuggestedSlippageBasisPoints: protocolQuote.slippageBps,
      providerFeeBasisPoints: providerFeeBasisPoints(
        protocolQuote,
        amountInAtomic
      ),
      ...(Number.isFinite(protocolQuote.priceImpact)
        ? {
            priceImpactBasisPoints: Math.max(
              0,
              Math.round(Math.abs(protocolQuote.priceImpact!) * 100)
            )
          }
        : {}),
      preparedCommitment: built.preparedCommitment,
      freshnessProtection: {
        mode: 'minimum-output-and-cancellation',
        label: 'Minimum output plus signed Swift deadline',
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: amountInAtomic.toString(),
        swapGasLimit: built.unitsConsumed?.toString(),
        swapFeeNative: formatDecimalUnits(built.networkFeeLamports, 9),
        networkFeeNative: formatDecimalUnits(built.networkFeeLamports, 9),
        ...(built.routeAccountRentLamports > 0n
          ? {
              routeAccountRentNative: formatDecimalUnits(
                built.routeAccountRentLamports,
                9
              )
            }
          : {}),
        totalGasLimit: built.unitsConsumed?.toString(),
        totalFeeNative: formatDecimalUnits(built.estimatedFeeLamports, 9),
        nativeSymbol: 'SOL'
      },
      estimatedDurationSeconds: {
        minimum: Math.max(1, Math.floor(protocolQuote.etaSeconds / 2)),
        maximum: Math.max(3, protocolQuote.etaSeconds * 3)
      },
      blockNumber: await connection.getSlot('confirmed'),
      expiresAt: new Date(expiresAtMs).toISOString()
    }
    const randomKey = createSwiftRandomKey(protocolQuote)
    const orderHash = `0x${createSwiftOrderHash(
      protocolQuote,
      profile.solanaAddress,
      profile.evmAddress,
      null,
      randomKey.toString('hex'),
      null
    ).toString('hex')}`
    this.#quotes.set(quoteId, {
      publicQuote,
      protocolQuote,
      sourceAddress: profile.solanaAddress,
      destinationAddress: profile.evmAddress,
      orderHash
    })
    return structuredClone(publicQuote)
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string
  ): Promise<SwapTransactionResult> {
    try {
      this.#pruneQuotes()
      const internal = this.#quotes.get(quoteId)
      this.#quotes.delete(quoteId)
      if (
        !internal ||
        Date.parse(internal.publicQuote.expiresAt) <= Date.now()
      ) {
        throw new Error('The quote expired; request a fresh quote')
      }
      if (
        profile.solanaAddress !== internal.sourceAddress ||
        profile.evmAddress.toLowerCase() !==
          internal.destinationAddress.toLowerCase()
      ) {
        throw new Error('The Wormhole quote belongs to a different wallet')
      }
      const signer = deriveSolanaKeypair(seed, profile.accountIndex)
      try {
        if (
          signer.publicKey.toBase58() !== profile.solanaAddress ||
          deriveEvmAddress(seed).toLowerCase() !==
            profile.evmAddress.toLowerCase()
        ) {
          throw new Error('The active seed does not match the Wormhole route')
        }
        const connection = createSolanaConnection(this.#transport, 'solana')
        const built = await this.#buildTransaction(
          connection,
          internal.protocolQuote,
          internal.sourceAddress,
          internal.destinationAddress,
          true
        )
        if (
          built.preparedCommitment !== internal.publicQuote.preparedCommitment
        ) {
          throw new Error(
            'The Wormhole route changed after review; quote again'
          )
        }
        built.transaction.sign([signer])
        const sourceTxHash = assertSignedVersionedTransaction(
          built.transaction,
          signer.publicKey
        )
        const raw = Buffer.from(built.transaction.serialize())
        const now = new Date().toISOString()
        const operation: LegacyMayanSwiftCrossChainSwapOperation = {
          version: 1,
          id: quoteId,
          profileId: profile.id,
          providerId: 'wormhole',
          protocol: 'mayan-swift-v2',
          status: 'source-signed',
          sourceNetworkId: 'solana',
          destinationNetworkId: 'bsc',
          sourceAddress: internal.sourceAddress,
          destinationAddress: internal.destinationAddress,
          fromAssetOptionId: 'usdt-solana',
          toAssetOptionId: 'usdt-bsc',
          amountIn: internal.publicQuote.amountIn,
          amountInAtomic: internal.protocolQuote.effectiveAmountIn64,
          amountOutQuoted: internal.publicQuote.amountOut,
          amountOutMinimum: internal.publicQuote.amountOutMinimum,
          amountOutMinimumAtomic: parseDecimalUnits(
            internal.publicQuote.amountOutMinimum,
            BSC_USDT_DECIMALS
          ).toString(),
          refundMinimumAtomic: (
            BigInt(internal.protocolQuote.effectiveAmountIn64) -
            BigInt(internal.protocolQuote.cancelRelayerFee64!) -
            BigInt(internal.protocolQuote.refundRelayerFee64!)
          ).toString(),
          quoteId: internal.protocolQuote.quoteId,
          orderHash: internal.orderHash,
          quoteDeadline: new Date(
            quoteDeadlineMs(internal.protocolQuote)
          ).toISOString(),
          preparedCommitment: built.preparedCommitment,
          sourceBlockhash: built.blockhash,
          sourceLastValidBlockHeight: built.lastValidBlockHeight,
          sourceTxHash,
          sourceRawTransaction: raw.toString('base64'),
          createdAt: now,
          updatedAt: now
        }
        await this.#store.upsertCrossChainOperation(operation)
        await this.#store.appendSwapHistory(operationHistory(operation))

        const accepted = await connection.sendRawTransaction(raw, {
          preflightCommitment: 'confirmed',
          skipPreflight: false,
          maxRetries: 3
        })
        if (accepted !== sourceTxHash) {
          throw new Error(
            'Solana RPC returned a different transaction signature'
          )
        }
        const submitted: LegacyMayanSwiftCrossChainSwapOperation = {
          ...operation,
          status: 'source-submitted',
          statusMessage: 'Source transaction submitted to Solana',
          updatedAt: new Date().toISOString()
        }
        await this.#store.upsertCrossChainOperation(submitted)
        await this.#store.appendSwapHistory(operationHistory(submitted))
        return {
          txHash: sourceTxHash,
          status: 'submitted',
          explorerUrl: solanaExplorerUrl(sourceTxHash)
        }
      } finally {
        signer.secretKey.fill(0)
      }
    } finally {
      seed.fill(0)
    }
  }

  async getHistory(profile?: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    if (profile) await this.#recoverOperations(profile)
    return this.#store.getSwapHistory()
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #buildTransaction(
    connection: Connection,
    quote: ValidatedMayanSwiftQuote,
    sourceAddress: string,
    destinationAddress: string,
    simulate: boolean
  ): Promise<BuiltSwiftTransaction> {
    const result = await createSwapFromSolanaInstructions(
      quote,
      sourceAddress,
      destinationAddress,
      null,
      connection,
      {
        skipProxyMayanInstructions: true,
        separateSwapTx: false,
        customPayload: null
      }
    )
    const instructions = unwrapApprovedMayanCpiProxyInstructions(
      result.instructions
    )
    validateMayanSwiftInstructions(
      quote,
      sourceAddress,
      destinationAddress,
      instructions,
      result.lookupTables,
      result.signers,
      result.swapMessageV0Params !== null
    )
    const latest = await connection.getLatestBlockhash('confirmed')
    const message = new TransactionMessage({
      payerKey: new PublicKey(sourceAddress),
      recentBlockhash: latest.blockhash,
      instructions
    }).compileToV0Message([])
    const transaction = new VersionedTransaction(message)
    const fee = exactSafeInteger(
      (await connection.getFeeForMessage(message, 'confirmed')).value,
      'transaction fee estimate'
    )
    const rent = BigInt(quote.rentCost ?? '0')
    let unitsConsumed: number | undefined
    if (simulate) {
      const simulation = await connection.simulateTransaction(transaction, {
        commitment: 'confirmed',
        sigVerify: false,
        replaceRecentBlockhash: false
      })
      if (simulation.value.err) {
        const detail = simulation.value.logs?.slice(-2).join(' · ')
        throw new Error(
          `Wormhole source transaction simulation failed${detail ? `: ${detail}` : ''}`
        )
      }
      if (
        simulation.value.unitsConsumed !== undefined &&
        Number.isSafeInteger(simulation.value.unitsConsumed) &&
        simulation.value.unitsConsumed >= 0
      ) {
        unitsConsumed = simulation.value.unitsConsumed
      }
    }
    return {
      instructions,
      message,
      transaction,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
      networkFeeLamports: fee,
      routeAccountRentLamports: rent,
      estimatedFeeLamports: fee + rent,
      ...(unitsConsumed === undefined ? {} : { unitsConsumed }),
      preparedCommitment: preparedCommitment(
        quote,
        sourceAddress,
        destinationAddress,
        instructions
      )
    }
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = await this.#store.getCrossChainOperations(profile.id)
    for (const operation of operations) {
      if (operation.version !== 1) continue
      if (
        operation.status === 'completed' ||
        operation.status === 'refunded' ||
        operation.status === 'failed'
      ) {
        continue
      }
      try {
        await this.#recoverOperation(operation)
      } catch {
        // Recovery is opportunistic. A transient RPC or explorer outage must
        // leave the durable pending operation intact for the next poll.
      }
    }
  }

  async #recoverOperation(
    operation: LegacyMayanSwiftCrossChainSwapOperation
  ): Promise<void> {
    const connection = createSolanaConnection(this.#transport, 'solana')
    let current = operation
    if (current.status === 'source-signed') {
      if (
        (await connection.getBlockHeight('confirmed')) >
        current.sourceLastValidBlockHeight
      ) {
        current = {
          ...current,
          status: 'failed',
          statusMessage:
            'The signed Solana transaction expired before submission',
          updatedAt: new Date().toISOString()
        }
        await this.#persistOperation(current)
        return
      }
      const raw = Buffer.from(current.sourceRawTransaction, 'base64')
      const transaction = VersionedTransaction.deserialize(raw)
      const signature = assertSignedVersionedTransaction(
        transaction,
        new PublicKey(current.sourceAddress)
      )
      if (signature !== current.sourceTxHash) {
        throw new Error('Persisted Wormhole transaction signature changed')
      }
      const accepted = await connection.sendRawTransaction(raw, {
        preflightCommitment: 'confirmed',
        skipPreflight: false,
        maxRetries: 3
      })
      if (accepted !== current.sourceTxHash) {
        throw new Error('Solana RPC returned a different transaction signature')
      }
      current = {
        ...current,
        status: 'source-submitted',
        statusMessage: 'Recovered and submitted the Solana transaction',
        updatedAt: new Date().toISOString()
      }
      await this.#persistOperation(current)
    }

    if (current.status === 'source-submitted') {
      const status = (
        await connection.getSignatureStatuses([current.sourceTxHash], {
          searchTransactionHistory: true
        })
      ).value[0]
      if (status?.err) {
        current = {
          ...current,
          status: 'failed',
          statusMessage: 'Solana rejected the source transaction',
          updatedAt: new Date().toISOString()
        }
        await this.#persistOperation(current)
        return
      }
      if (
        status?.confirmationStatus === 'confirmed' ||
        status?.confirmationStatus === 'finalized'
      ) {
        current = {
          ...current,
          status: 'settling',
          sourceSlot: status.slot,
          statusMessage: 'Source confirmed; Wormhole settlement is in progress',
          updatedAt: new Date().toISOString()
        }
        await this.#persistOperation(current)
      } else if (
        !status &&
        (await connection.getBlockHeight('confirmed')) >
          current.sourceLastValidBlockHeight
      ) {
        current = {
          ...current,
          status: 'failed',
          statusMessage:
            'The Solana source transaction expired before inclusion',
          updatedAt: new Date().toISOString()
        }
        await this.#persistOperation(current)
        return
      } else {
        return
      }
    }

    if (
      current.status !== 'source-confirmed' &&
      current.status !== 'settling' &&
      current.status !== 'refund-pending'
    ) {
      return
    }
    const explorer = await this.#getExplorerSwap(current)
    const clientStatus = explorer.clientStatus?.toUpperCase()
    if (clientStatus === 'COMPLETED') {
      const destinationTxHash = extractFulfillHash(explorer)
      if (!destinationTxHash) return
      const actualAmount = await this.#verifyDestinationSettlement(
        current,
        destinationTxHash
      )
      current = {
        ...current,
        status: 'completed',
        amountOutActual: formatDecimalUnits(actualAmount, BSC_USDT_DECIMALS),
        destinationTxHash,
        destinationExplorerUrl: bscExplorerUrl(destinationTxHash),
        statusMessage: 'Native BSC USDT settlement verified on-chain',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#persistOperation(current)
      return
    }
    if (clientStatus === 'REFUNDED' && explorer.refundTxHash) {
      if (await this.#verifySolanaRefund(current, explorer.refundTxHash)) {
        current = {
          ...current,
          status: 'refunded',
          statusMessage: 'Source USDT refund verified on Solana',
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString()
        }
        await this.#persistOperation(current)
      }
      return
    }
    if (
      clientStatus === 'FAILED' ||
      clientStatus === 'REFUND' ||
      explorer.status?.toUpperCase().includes('REFUND')
    ) {
      current = {
        ...current,
        status: 'refund-pending',
        statusMessage:
          'Settlement failed; waiting for a verifiable source refund',
        updatedAt: new Date().toISOString()
      }
      await this.#persistOperation(current)
    }
  }

  async #getExplorerSwap(
    operation: LegacyMayanSwiftCrossChainSwapOperation
  ): Promise<z.infer<typeof mayanExplorerSwapSchema>> {
    const response = await this.#transport.fetch(
      `${MAYAN_EXPLORER_API}/${encodeURIComponent(operation.sourceTxHash)}`,
      {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      }
    )
    if (response.status === 404) {
      throw new Error('Wormhole settlement is not indexed yet')
    }
    if (!response.ok)
      throw new Error('Wormhole settlement status is unavailable')
    const explorer = mayanExplorerSwapSchema.parse(await response.json())
    if (
      explorer.sourceTxHash !== operation.sourceTxHash ||
      !explorerChainMatches(
        explorer.sourceChain,
        'solana',
        SOLANA_WORMHOLE_CHAIN_ID
      ) ||
      !explorerChainMatches(explorer.destChain, 'bsc', BSC_WORMHOLE_CHAIN_ID) ||
      explorer.destAddress.toLowerCase() !==
        operation.destinationAddress.toLowerCase() ||
      (explorer.trader !== null &&
        explorer.trader !== undefined &&
        explorer.trader !== operation.sourceAddress) ||
      explorer.fromTokenAddress !== SOLANA_USDT_MINT ||
      explorer.toTokenAddress.toLowerCase() !== BSC_USDT_CONTRACT ||
      !explorer.service.toUpperCase().includes('SWIFT') ||
      (explorer.orderHash &&
        explorer.orderHash.toLowerCase() !== operation.orderHash.toLowerCase())
    ) {
      throw new Error(
        'Wormhole explorer status does not match the signed order'
      )
    }
    return explorer
  }

  async #verifyDestinationSettlement(
    operation: LegacyMayanSwiftCrossChainSwapOperation,
    destinationTxHash: string
  ): Promise<bigint> {
    const network = getEvmNetworkConfig('bsc')
    if (!network) throw new Error('BNB Smart Chain is not configured')
    return withEvmProvider(network, this.#transport, async (provider) => {
      const receipt = await provider.getTransactionReceipt(destinationTxHash)
      if (!receipt || receipt.status !== 1) {
        throw new Error('Wormhole destination transaction is not confirmed')
      }
      let fulfilledAmount: bigint | undefined
      const receivedTransfers: bigint[] = []
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() === BSC_USDT_CONTRACT) {
          try {
            const parsed = BSC_USDT_TRANSFER.parseLog(log)
            if (
              parsed &&
              String(parsed.args.to).toLowerCase() ===
                operation.destinationAddress.toLowerCase()
            ) {
              receivedTransfers.push(BigInt(parsed.args.value))
            }
          } catch {
            // Not a Transfer event.
          }
        }
        if (
          log.address.toLowerCase() === MAYAN_SWIFT_V2_EVM_DESTINATION_CONTRACT
        ) {
          try {
            const parsed = SWIFT_V2_DESTINATION.parseLog(log)
            if (
              parsed &&
              String(parsed.args.key).toLowerCase() ===
                operation.orderHash.toLowerCase()
            ) {
              fulfilledAmount = BigInt(parsed.args.netAmount)
            }
          } catch {
            // Not the Swift fulfillment event.
          }
        }
      }
      const minimum = BigInt(operation.amountOutMinimumAtomic)
      const received = receivedTransfers.reduce(
        (total, amount) => total + amount,
        0n
      )
      if (
        fulfilledAmount === undefined ||
        fulfilledAmount < minimum ||
        received < minimum ||
        !receivedTransfers.some((amount) => amount >= fulfilledAmount!)
      ) {
        throw new Error(
          'Wormhole destination receipt does not satisfy the order'
        )
      }
      return received
    })
  }

  async #verifySolanaRefund(
    operation: LegacyMayanSwiftCrossChainSwapOperation,
    refundTxHash: string
  ): Promise<boolean> {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/u.test(refundTxHash)) return false
    const transaction = await createSolanaConnection(
      this.#transport,
      'solana'
    ).getParsedTransaction(refundTxHash, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0
    })
    if (!transaction || transaction.meta?.err) return false
    const destinationChain = Buffer.alloc(2)
    destinationChain.writeUInt16LE(BSC_WORMHOLE_CHAIN_ID)
    const [state] = PublicKey.findProgramAddressSync(
      [
        Buffer.from('STATE_SOURCE'),
        Buffer.from(operation.orderHash.slice(2), 'hex'),
        destinationChain
      ],
      new PublicKey(MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID)
    )
    const stateTokenAccount = getAssociatedTokenAddress(
      new PublicKey(SOLANA_USDT_MINT),
      state,
      true,
      new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
    )
    const instructions: unknown[] = [
      ...transaction.transaction.message.instructions,
      ...(transaction.meta?.innerInstructions ?? []).flatMap(
        (group) => group.instructions
      )
    ]
    if (
      !instructions.some((instruction) =>
        instructionReferencesSwiftState(instruction, state, stateTokenAccount)
      )
    ) {
      return false
    }
    const balance = (side: 'preTokenBalances' | 'postTokenBalances'): bigint =>
      (transaction.meta?.[side] ?? [])
        .filter(
          (entry) =>
            entry.owner === operation.sourceAddress &&
            entry.mint === SOLANA_USDT_MINT
        )
        .reduce(
          (total, entry) => total + BigInt(entry.uiTokenAmount.amount),
          0n
        )
    const refunded = balance('postTokenBalances') - balance('preTokenBalances')
    return refunded >= BigInt(operation.refundMinimumAtomic)
  }

  async #persistOperation(
    operation: LegacyMayanSwiftCrossChainSwapOperation
  ): Promise<void> {
    await this.#store.upsertCrossChainOperation(operation)
    await this.#store.appendSwapHistory(operationHistory(operation))
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [quoteId, quote] of this.#quotes) {
      if (Date.parse(quote.publicQuote.expiresAt) <= now) {
        this.#quotes.delete(quoteId)
      }
    }
  }
}
