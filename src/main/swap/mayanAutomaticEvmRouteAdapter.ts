import { createHash, randomBytes, randomUUID } from 'node:crypto'

import {
  addresses as mayanAddresses,
  checkSdkVersionSupport,
  createSwiftOrderHash,
  createSwiftRandomKey,
  generateFetchQuoteUrlAndBody,
  getAmountOfFractionalAmount,
  getEvmSwiftParams,
  getFastMctpFromEvmTxPayload,
  getGasDecimal,
  getMctpFromEvmTxPayload,
  getNormalizeFactor,
  getQuoteSuitableReferrerAddress,
  getSwapFromEvmTxPayload,
  getWormholeChainIdByName,
  ZeroPermit,
  type Quote,
  type QuoteOptions,
  type QuoteType,
  type ReferrerAddresses
} from '@mayanfinance/swap-sdk'
import {
  formatUnits,
  getAddress,
  Interface,
  Transaction,
  Wallet,
  ZeroAddress,
  type JsonRpcProvider,
  type TransactionRequest
} from 'ethers'
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  unpackAccount
} from '@solana/spl-token'
import {
  PublicKey,
  type Connection,
  type TransactionInstruction
} from '@solana/web3.js'
import { z } from 'zod'

import type {
  CrossChainSwapProtocolId,
  CrossChainSwapProviderId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import {
  ARX_MAYAN_REFERRER_ADDRESSES,
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../../shared/arxFees'
import type { NetworkTransport } from '../network/transport'
import { normalizeCoinType } from '../chains/sui/validation'
import { parseDecimalUnits } from '../wallet/amounts'
import { deriveEvmPrivateKey } from '../wallet/derivation'
import { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import { withEvmProvider } from '../wallet/evmRpc'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import type { TransactionService } from '../wallet/transactions'
import {
  assertPersistedEvmCrossChainBatch,
  planExactErc20Authorization,
  readExactAllowance,
  shortDeadlineEvmPriorityFeePerGas,
  signEvmCrossChainBatch,
  submitSignedEvmCrossChainOperation,
  type EvmAuthorizationPlan
} from './crossChainEvmTransactions'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { getDirectEvmSwapRuntime } from './directEvmSwapServices'
import { getEvmSwapAsset } from './evmSwapConfig'
import type { DirectEvmSwapRuntime } from './ethereumSwapService'
import {
  getMayanAutomaticAsset,
  isMayanAutomaticEvmNetworkId,
  MAYAN_AUTOMATIC_ASSETS,
  mayanAddressForProfile,
  mayanCrossChainPairs,
  mayanNetworkSet,
  type MayanAutomaticAsset
} from './mayanAutomaticConfig'
import {
  MAYAN_FORWARDER_ADDRESS,
  MAYAN_EVM_GAS_ESTIMATE_API,
  MAYAN_PRICE_API,
  MAYAN_SWAP_SDK_WIRE_VERSION
} from './mayanSwiftConfig'
import {
  MayanSettlementTracker,
  mayanTransactionExplorerUrl
} from './mayanSettlementTracker'
import {
  SwapWalletAccess,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'

const QUOTE_TTL_MS = 90_000
const DEADLINE_SAFETY_MS = 30_000
const MAX_PROTOCOL_DEADLINE_MS = 3 * 60 * 60_000
const REQUEST_TIMEOUT_MS = 15_000
const MAX_PROTOCOL_BPS = 100
const SOURCE_GAS_FALLBACK = 850_000n
const MAX_MAYAN_SOURCE_GAS = 20_000_000n
const MAX_MAYAN_GAS_PRICE_WEI = 1_000_000_000_000_000n

interface ReviewedMayanSwiftMiddleAsset {
  readonly networkId: MayanAutomaticAsset['networkId']
  readonly symbol: string
  readonly canonicalToken: string
  readonly decimals: number
}

// Swift may swap a wallet-visible source asset into USDT0 before locking it.
// Keep these transient protocol inputs out of the wallet asset registry while
// pinning them to Tether's current official deployment list.
// https://docs.usdt0.to/technical-documentation/deployments
const REVIEWED_MAYAN_SWIFT_TRANSIENT_MIDDLE_ASSETS: readonly ReviewedMayanSwiftMiddleAsset[] =
  Object.freeze([
    Object.freeze({
      networkId: 'optimism' as const,
      symbol: 'USDT0',
      canonicalToken: getAddress(
        '0x01bFF41798a0BcF287b996046Ca68b395DbC1071'
      ),
      decimals: 6
    }),
    Object.freeze({
      networkId: 'hyperevm' as const,
      symbol: 'USDT0',
      canonicalToken: getAddress(
        '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'
      ),
      decimals: 6
    }),
    Object.freeze({
      networkId: 'monad' as const,
      symbol: 'USDT0',
      canonicalToken: getAddress(
        '0xe7cd86e13AC4309349F30B3435a9d337750fC82D'
      ),
      decimals: 6
    })
  ])

const MAYAN_FORWARDER = new Interface([
  'function forwardEth(address mayanProtocol,bytes protocolData) payable',
  'function forwardERC20(address tokenIn,uint256 amountIn,(uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s) permitParams,address mayanProtocol,bytes protocolData) payable',
  'function swapAndForwardEth(uint256 amountIn,address swapProtocol,bytes swapData,address middleToken,uint256 minMiddleAmount,address mayanProtocol,bytes mayanData) payable',
  'function swapAndForwardERC20(address tokenIn,uint256 amountIn,(uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s) permitParams,address swapProtocol,bytes swapData,address middleToken,uint256 minMiddleAmount,address mayanProtocol,bytes mayanData) payable',
  'function mayanProtocols(address) view returns (bool)',
  'function swapProtocols(address) view returns (bool)'
])

// Mayan's indirect EVM routes currently reuse the maintained 0x AllowanceHolder
// and Settler calldata model. The bridge quote deadline and the source-side 0x
// swap deadline are independent: the latter can expire much earlier. Decode
// only the official ABI boundary so ARX never presents an expired source swap
// as an indefinitely pending bridge operation.
const ZERO_EX_ALLOWANCE_HOLDER_ADDRESS = getAddress(
  '0x0000000000001fF3684f28c67538d4D072C22734'
)
const ZERO_EX_ALLOWANCE_HOLDER = new Interface([
  'function exec(address operator,address token,uint256 amount,address target,bytes data) payable'
])
const ZERO_EX_SETTLER = new Interface([
  'function execute((address recipient,address buyToken,uint256 minAmountOut) slippage,bytes[] actions,bytes32 zid) payable returns (bool)'
])
const ZERO_EX_ACTIONS = new Interface([
  'function NATIVE_CHECK(uint256 deadline,uint256 msgValue)'
])
const ZERO_EX_NATIVE_CHECK_SELECTOR = ZERO_EX_ACTIONS.getFunction(
  'NATIVE_CHECK'
)!.selector.toLowerCase()

function mayanDeadlineMilliseconds(seconds: bigint): number {
  const milliseconds = Number(seconds * 1_000n)
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw new Error('Mayan returned an invalid source-swap deadline')
  }
  return milliseconds
}

/**
 * Returns the earliest source-side deadline encoded by a reviewed indirect
 * EVM route. Undefined means the route has no recognized source-swap deadline,
 * so the provider's bridge deadline remains the recovery boundary.
 */
export function mayanEvmSourceTransactionDeadlineMs(
  transaction: TransactionRequest | Transaction
): number | undefined {
  if (
    typeof transaction.data !== 'string' ||
    (transaction.to &&
      getAddress(String(transaction.to)) !== getAddress(MAYAN_FORWARDER_ADDRESS))
  ) {
    return undefined
  }
  const forwarder = MAYAN_FORWARDER.parseTransaction({
    data: transaction.data,
    value: transaction.value ?? undefined
  })
  if (
    !forwarder ||
    (forwarder.name !== 'swapAndForwardEth' &&
      forwarder.name !== 'swapAndForwardERC20')
  ) {
    return undefined
  }
  const routerIndex = forwarder.name === 'swapAndForwardEth' ? 1 : 3
  const swapDataIndex = forwarder.name === 'swapAndForwardEth' ? 2 : 4
  if (
    getAddress(String(forwarder.args[routerIndex])) !==
    ZERO_EX_ALLOWANCE_HOLDER_ADDRESS
  ) {
    return undefined
  }
  const swapData = forwarder.args[swapDataIndex]
  if (typeof swapData !== 'string') {
    throw new Error('Mayan 0x source-swap calldata is invalid')
  }
  const allowanceHolder = ZERO_EX_ALLOWANCE_HOLDER.parseTransaction({
    data: swapData
  })
  if (!allowanceHolder || allowanceHolder.name !== 'exec') {
    throw new Error('Mayan 0x source-swap calldata is unrecognized')
  }
  const settlerData = allowanceHolder.args[4]
  if (typeof settlerData !== 'string') {
    throw new Error('Mayan 0x Settler calldata is invalid')
  }
  const settler = ZERO_EX_SETTLER.parseTransaction({ data: settlerData })
  if (!settler || settler.name !== 'execute') {
    throw new Error('Mayan 0x Settler calldata is unrecognized')
  }
  const deadlines: number[] = []
  for (const action of settler.args[1] as readonly unknown[]) {
    if (
      typeof action !== 'string' ||
      action.slice(0, 10).toLowerCase() !== ZERO_EX_NATIVE_CHECK_SELECTOR
    ) {
      continue
    }
    const nativeCheck = ZERO_EX_ACTIONS.parseTransaction({ data: action })
    if (!nativeCheck || nativeCheck.name !== 'NATIVE_CHECK') {
      throw new Error('Mayan 0x source-swap deadline action is invalid')
    }
    deadlines.push(mayanDeadlineMilliseconds(BigInt(nativeCheck.args[0])))
  }
  return deadlines.length > 0 ? Math.min(...deadlines) : undefined
}

export function mayanEffectiveEvmSourceDeadlineMs(
  quote: ValidatedMayanQuote,
  transaction: TransactionRequest | Transaction
): number {
  return Math.min(
    mayanQuoteDeadlineMs(quote),
    mayanEvmSourceTransactionDeadlineMs(transaction) ?? Number.POSITIVE_INFINITY
  )
}

export function normalizeMayanEvmSourceExpiry(
  operation: UnifiedCrossChainSwapOperation
): UnifiedCrossChainSwapOperation {
  if (operation.sourceTransaction.format !== 'evm-raw-hex') return operation
  const embeddedDeadline = mayanEvmSourceTransactionDeadlineMs(
    Transaction.from(operation.sourceTransaction.rawTransaction)
  )
  if (embeddedDeadline === undefined) return operation
  const persistedExpiry = operation.sourceTransaction.expiresAt
    ? Date.parse(operation.sourceTransaction.expiresAt)
    : Number.POSITIVE_INFINITY
  if (
    !Number.isFinite(persistedExpiry) &&
    operation.sourceTransaction.expiresAt
  ) {
    throw new Error('Persisted Mayan source expiry is invalid')
  }
  if (persistedExpiry <= embeddedDeadline) return operation
  return {
    ...operation,
    sourceTransaction: {
      ...operation.sourceTransaction,
      expiresAt: new Date(embeddedDeadline).toISOString()
    }
  }
}

const MAYAN_SWIFT_V2 = new Interface([
  'function createOrderWithToken(address tokenIn,uint256 amountIn,(uint8 payloadType,bytes32 trader,bytes32 destAddr,uint16 destChainId,bytes32 referrerAddr,bytes32 tokenOut,uint64 minAmountOut,uint64 gasDrop,uint64 cancelFee,uint64 refundFee,uint64 deadline,uint8 referrerBps,uint8 auctionMode,bytes32 random) params,bytes customPayload) returns (bytes32 orderHash)'
])

const mayanGasEstimateInteger = z
  .union([
    z.string().regex(/^[1-9]\d*$/u),
    z.number().int().positive().safe()
  ])
  .transform((value) => BigInt(value))

const mayanGasEstimateSchema = z
  .object({
    estimatedGas: mayanGasEstimateInteger,
    gasPrice: mayanGasEstimateInteger
  })
  .passthrough()

interface MayanOfficialGasFallback {
  readonly transport: Pick<NetworkTransport, 'fetch'>
  readonly chainId: number
  readonly tokenIn: string
}

export async function estimateMayanEvmSourceGas(
  provider: Pick<JsonRpcProvider, 'estimateGas'>,
  sourceAddress: string,
  transaction: TransactionRequest,
  officialFallback?: MayanOfficialGasFallback
): Promise<{
  readonly gas: bigint
  readonly fallback: boolean
  readonly gasPrice?: bigint
}> {
  try {
    return {
      gas: await provider.estimateGas({
        from: getAddress(sourceAddress),
        ...transaction
      }),
      fallback: false
    }
  } catch {
    // Mayan's maintained SDK uses this service for an approximate estimate
    // when an unfunded wallet or missing allowance makes eth_estimateGas fail.
    // Reproduce that exact request through ARX's injected proxy transport
    // instead of allowing the SDK's ambient cross-fetch network path.
    if (
      officialFallback &&
      Number.isSafeInteger(officialFallback.chainId) &&
      officialFallback.chainId > 0 &&
      typeof transaction.to === 'string' &&
      typeof transaction.data === 'string'
    ) {
      try {
        const response = await officialFallback.transport.fetch(
          MAYAN_EVM_GAS_ESTIMATE_API,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              from: getAddress(sourceAddress),
              chainId: officialFallback.chainId,
              tokenIn: getAddress(officialFallback.tokenIn),
              value: `0x${BigInt(transaction.value ?? 0).toString(16)}`,
              data: transaction.data,
              to: getAddress(transaction.to),
              sdkVersion: MAYAN_SWAP_SDK_WIRE_VERSION
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          }
        )
        if (!response.ok) {
          throw new Error('Mayan gas-estimate service rejected the request')
        }
        const estimate = mayanGasEstimateSchema.parse(await response.json())
        if (
          estimate.estimatedGas > MAX_MAYAN_SOURCE_GAS ||
          estimate.gasPrice > MAX_MAYAN_GAS_PRICE_WEI
        ) {
          throw new Error('Mayan gas estimate exceeds the reviewed bounds')
        }
        return {
          gas: estimate.estimatedGas,
          gasPrice: estimate.gasPrice,
          fallback: false
        }
      } catch {
        // The static cap keeps quote construction independent of balance and
        // allowance. Exact execution still re-simulates whenever possible.
      }
    }
    return { gas: SOURCE_GAS_FALLBACK, fallback: true }
  }
}

export function mayanExpectedGasPrice(input: {
  readonly officialGasPrice?: bigint
  readonly gasPrice?: bigint | null
  readonly maxFeePerGas?: bigint | null
  readonly maxPriorityFeePerGas?: bigint | null
  readonly minimumPriorityFeePerGas?: bigint
}): bigint | undefined {
  // maxFeePerGas is a user's hard ceiling, not the amount normally paid.
  // Prefer Mayan's current estimate or eth_gasPrice for UI cost estimates.
  const current =
    input.officialGasPrice ??
    input.gasPrice ??
    input.maxFeePerGas ??
    undefined
  if (
    current === undefined ||
    input.minimumPriorityFeePerGas === undefined ||
    input.maxPriorityFeePerGas === undefined ||
    input.maxPriorityFeePerGas === null ||
    input.minimumPriorityFeePerGas <= input.maxPriorityFeePerGas
  ) {
    return current
  }
  const adjusted =
    current +
    (input.minimumPriorityFeePerGas - input.maxPriorityFeePerGas)
  return input.maxFeePerGas !== undefined &&
    input.maxFeePerGas !== null &&
    adjusted > input.maxFeePerGas
    ? input.maxFeePerGas
    : adjusted
}
const mayanTokenSchema = z
  .object({
    symbol: z.string().min(1).max(40),
    // Mayan represents native EVM assets (currently including Monad MON) with
    // an empty mint and the zero-address contract. EVM identity is validated
    // against `contract`; Solana identity is separately validated via `mint`.
    mint: z.string().max(160),
    contract: z.string().min(1).max(160),
    chainId: z.number().int().nonnegative(),
    wChainId: z.number().int().positive(),
    decimals: z.number().int().min(0).max(30),
    verified: z.literal(true),
    standard: z.enum(['native', 'erc20', 'spl', 'spl2022', 'suicoin'])
  })
  .passthrough()

const mayanQuoteSchema = z
  .object({
    type: z.enum(['WH', 'SWIFT', 'MCTP', 'FAST_MCTP']),
    quoteId: z.string().min(1).max(256).optional(),
    memoHex: z.string().regex(/^0x[a-fA-F0-9]{32}$/u).optional(),
    fromChain: z.string().min(1).max(40),
    toChain: z.string().min(1).max(40),
    fromToken: mayanTokenSchema,
    toToken: mayanTokenSchema,
    effectiveAmountIn64: z.string().regex(/^[1-9]\d*$/u),
    expectedAmountOutBaseUnits: z.string().regex(/^[1-9]\d*$/u),
    minReceivedBaseUnits: z.string().regex(/^[1-9]\d*$/u),
    expectedAmountOut: z.number().finite().positive(),
    minAmountOut: z.number().finite().positive(),
    minReceived: z.number().finite().positive(),
    slippageBps: z.number().int().min(0).max(5_000),
    gasDrop: z.literal(0),
    gasless: z.literal(false),
    deadline64: z.string().regex(/^[1-9]\d*$/u),
    referrerBps: z.union([
      z.literal(0),
      z.literal(ARX_SWAP_FEE_BASIS_POINTS)
    ]),
    protocolBps: z.number().int().min(0).max(MAX_PROTOCOL_BPS).optional(),
    priceImpact: z.number().finite().nullable().optional(),
    etaSeconds: z.number().int().positive().max(7_200),
    bridgeFee: z.number().finite().nonnegative(),
    whMayanContract: z.string().max(160).optional(),
    swiftMayanContract: z.string().max(160).optional(),
    swiftInputContract: z.string().max(160).optional(),
    swiftInputDecimals: z.number().int().min(0).max(30).optional(),
    minMiddleAmount: z.number().finite().positive().optional(),
    evmSwapRouterAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/u)
      .optional(),
    evmSwapRouterCalldata: z
      .string()
      .regex(/^0x(?:[a-fA-F0-9]{2})+$/u)
      .max(262_144)
      .optional(),
    swiftVersion: z.enum(['V1', 'V2']).optional(),
    mctpMayanContract: z.string().max(160).optional(),
    mctpInputContract: z.string().max(160).optional(),
    hasAuction: z.boolean().optional(),
    fastMctpMayanContract: z.string().max(160).optional(),
    fastMctpInputContract: z.string().max(160).optional(),
    swiftWrapAndLock: z.boolean().optional(),
    cheaperChain: z.string().max(40).optional(),
    protocolFeeUsd: z.number().finite().nonnegative().optional()
  })
  .passthrough()

const mayanQuoteEnvelopeSchema = z
  .object({
    minimumSdkVersion: z.tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
      z.number().int().nonnegative()
    ]),
    quotes: z.array(z.unknown()).max(40)
  })
  .passthrough()

export function parseMayanAutomaticQuoteEnvelope(input: unknown): unknown[] {
  const envelope = mayanQuoteEnvelopeSchema.parse(input)
  if (!checkSdkVersionSupport(envelope.minimumSdkVersion)) {
    throw new Error('The installed Mayan SDK is older than this route requires')
  }
  return envelope.quotes
}

const mayanQuoteErrorSchema = z
  .object({
    code: z.union([z.string(), z.number()]).optional(),
    msg: z.string().max(240).optional(),
    message: z.string().max(240).optional(),
    data: z
      .object({ minAmountIn: z.union([z.string(), z.number()]).optional() })
      .passthrough()
      .optional()
  })
  .passthrough()

export type ValidatedMayanQuote = Quote & {
  protocolFeeUsd?: number
}

interface ValidatedEvmPayload {
  readonly transaction: TransactionRequest
  readonly protocolTarget: string
  readonly approvalSpender?: string
}

type MayanSdkEvmPayload = TransactionRequest & {
  readonly _forwarder: {
    readonly method: string
    readonly params: readonly unknown[]
  }
}

interface InternalMayanEvmQuote {
  readonly publicQuote: SwapQuote
  readonly protocolQuote: ValidatedMayanQuote
  readonly sourceAsset: MayanAutomaticAsset
  readonly destinationAsset: MayanAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly sourceTransaction: TransactionRequest
  readonly protocolTarget: string
  readonly minimumPriorityFeePerGas?: bigint
  readonly orderHash?: string
}

export interface MayanAutomaticRoutePolicy {
  readonly providerId: Extract<
    CrossChainSwapProviderId,
    'mayan-swift' | 'mayan-mctp' | 'mayan-wormhole'
  >
  readonly quoteTypes: readonly QuoteType[]
  readonly sourceAsset: (asset: MayanAutomaticAsset) => boolean
}

const POLICIES: readonly MayanAutomaticRoutePolicy[] = Object.freeze([
  Object.freeze({
    providerId: 'mayan-swift' as const,
    quoteTypes: ['SWIFT'] as const,
    sourceAsset: (asset: MayanAutomaticAsset) =>
      isMayanAutomaticEvmNetworkId(asset.networkId)
  }),
  Object.freeze({
    providerId: 'mayan-mctp' as const,
    quoteTypes: ['MCTP', 'FAST_MCTP'] as const,
    sourceAsset: (asset: MayanAutomaticAsset) =>
      isMayanAutomaticEvmNetworkId(asset.networkId)
  })
])

export function mayanProtocolFor(
  quote: ValidatedMayanQuote
): CrossChainSwapProtocolId {
  if (quote.type === 'SWIFT') return 'mayan-swift-v2'
  if (quote.type === 'MCTP') return 'mayan-mctp'
  if (quote.type === 'FAST_MCTP') return 'mayan-fast-mctp'
  return 'mayan-wormhole'
}

export function mayanProtocolLabel(quote: ValidatedMayanQuote): string {
  if (quote.type === 'SWIFT') return 'Mayan Swift v2'
  if (quote.type === 'MCTP') return 'Mayan MCTP Standard'
  if (quote.type === 'FAST_MCTP') return 'Mayan MCTP Fast'
  return 'Mayan Wormhole Swap'
}

export function mayanTrustModel(
  quote: ValidatedMayanQuote
): NonNullable<SwapQuote['crossChainRoute']>['trustModel'] {
  return quote.type === 'MCTP' || quote.type === 'FAST_MCTP'
    ? 'issuer-attested'
    : quote.type === 'WH'
      ? 'guardian-attested'
      : 'solver-and-guardian'
}

function normalizeProviderToken(value: string): string {
  return /^0x[a-fA-F0-9]{40}$/u.test(value)
    ? value.toLowerCase()
    : value
}

function normalizeProviderTokenForAsset(
  value: string,
  asset: MayanAutomaticAsset
): string {
  return asset.networkId === 'sui-mainnet'
    ? normalizeCoinType(value)
    : normalizeProviderToken(value)
}

function expectedReturnedToken(asset: MayanAutomaticAsset): string {
  return asset.networkId === 'solana'
    ? asset.canonicalToken
    : asset.quoteToken
}

function returnedToken(
  token: z.infer<typeof mayanTokenSchema>,
  asset: MayanAutomaticAsset
): string {
  return asset.networkId === 'solana' ? token.mint : token.contract
}

function isMayanSwiftDirect(quote: ValidatedMayanQuote): boolean {
  return (
    quote.type === 'SWIFT' &&
    normalizeProviderToken(quote.fromToken.contract) ===
      normalizeProviderToken(quote.swiftInputContract ?? '')
  )
}

function configuredSwiftMiddleAsset(
  sourceAsset: MayanAutomaticAsset,
  quote: {
    readonly swiftInputContract?: string
    readonly swiftInputDecimals?: number
    readonly swiftWrapAndLock?: boolean
  }
): MayanAutomaticAsset | ReviewedMayanSwiftMiddleAsset | undefined {
  if (
    !quote.swiftInputContract ||
    quote.swiftInputDecimals === undefined
  ) {
    return undefined
  }
  const networkNativeAsset = MAYAN_AUTOMATIC_ASSETS.find(
    (asset) => asset.networkId === sourceAsset.networkId && asset.native
  )
  const wrappedNative = networkNativeAsset
    ? getEvmSwapAsset(networkNativeAsset.optionId)
    : undefined
  if (
    quote.swiftWrapAndLock === true &&
    networkNativeAsset &&
    wrappedNative &&
    normalizeProviderToken(wrappedNative.address) ===
      normalizeProviderToken(quote.swiftInputContract) &&
    wrappedNative.decimals === quote.swiftInputDecimals
  ) {
    return networkNativeAsset
  }
  const walletAsset = MAYAN_AUTOMATIC_ASSETS.find(
    (asset) =>
      asset.networkId === sourceAsset.networkId &&
      !asset.native &&
      normalizeProviderToken(asset.canonicalToken) ===
        normalizeProviderToken(quote.swiftInputContract!) &&
      asset.decimals === quote.swiftInputDecimals
  )
  if (walletAsset) return walletAsset
  if (quote.swiftWrapAndLock !== false) return undefined
  return REVIEWED_MAYAN_SWIFT_TRANSIENT_MIDDLE_ASSETS.find(
    (asset) =>
      asset.networkId === sourceAsset.networkId &&
      normalizeProviderToken(asset.canonicalToken) ===
        normalizeProviderToken(quote.swiftInputContract!) &&
      asset.decimals === quote.swiftInputDecimals
  )
}

function isReviewedSolanaSwiftMiddleMint(value: string): boolean {
  try {
    return !new PublicKey(value).equals(PublicKey.default)
  } catch {
    return false
  }
}

function mayanInputContract(quote: ValidatedMayanQuote): string | undefined {
  if (quote.type === 'SWIFT') return quote.swiftInputContract
  if (quote.type === 'MCTP') return quote.mctpInputContract
  if (quote.type === 'FAST_MCTP') return quote.fastMctpInputContract
  return undefined
}

function mayanInputDecimals(quote: ValidatedMayanQuote): number | undefined {
  return quote.type === 'SWIFT' ? quote.swiftInputDecimals : 6
}

function isMayanDirect(quote: ValidatedMayanQuote): boolean {
  const inputContract = mayanInputContract(quote)
  return Boolean(
    inputContract &&
      normalizeProviderToken(quote.fromToken.contract) ===
        normalizeProviderToken(inputContract)
  )
}

function configuredEvmMiddleAsset(
  sourceAsset: MayanAutomaticAsset,
  quote: ValidatedMayanQuote
): MayanAutomaticAsset | undefined {
  const inputContract = mayanInputContract(quote)
  const decimals = mayanInputDecimals(quote)
  if (!inputContract || decimals === undefined) return undefined
  return MAYAN_AUTOMATIC_ASSETS.find(
    (asset) =>
      asset.networkId === sourceAsset.networkId &&
      !asset.native &&
      normalizeProviderToken(asset.canonicalToken) ===
        normalizeProviderToken(inputContract) &&
      asset.decimals === decimals
  )
}

export function mayanQuoteDeadlineMs(quote: ValidatedMayanQuote): number {
  const milliseconds = Number(BigInt(quote.deadline64) * 1_000n)
  if (!Number.isSafeInteger(milliseconds)) {
    throw new Error('Mayan returned an invalid route deadline')
  }
  return milliseconds
}

export function mayanEnforceableMinimumAtomic(
  quote: ValidatedMayanQuote
): bigint {
  const normalizedDecimals = Math.min(
    quote.toToken.decimals,
    getNormalizeFactor(quote.toChain, quote.type)
  )
  const derived =
    getAmountOfFractionalAmount(quote.minAmountOut, normalizedDecimals) *
    10n ** BigInt(quote.toToken.decimals - normalizedDecimals)
  // Mayan's display-oriented minReceivedBaseUnits occasionally differs by a
  // final atomic unit because the API serializes minAmountOut as a number. The
  // maintained SDK encodes `derived` into the protocol order, so that exact
  // integer—not the approximate display field—is ARX's enforceable minimum.
  return derived
}

export function validateMayanAutomaticQuote(
  input: unknown,
  policy: MayanAutomaticRoutePolicy,
  sourceAsset: MayanAutomaticAsset,
  destinationAsset: MayanAutomaticAsset,
  amountInAtomic: bigint,
  memoHex?: string,
  expectedReferrerBasisPoints: 0 | typeof ARX_SWAP_FEE_BASIS_POINTS =
    ARX_SWAP_FEE_BASIS_POINTS
): ValidatedMayanQuote {
  const parsed = mayanQuoteSchema.parse(input)
  if (!policy.quoteTypes.includes(parsed.type)) {
    throw new Error('Mayan returned the wrong protocol for this provider')
  }
  if (parsed.type === 'SWIFT' && parsed.swiftVersion !== 'V2') {
    throw new Error('ARX admits only Mayan Swift v2')
  }
  if (
    parsed.type === 'MCTP' &&
    parsed.referrerBps > 0 &&
    parsed.hasAuction !== true
  ) {
    throw new Error(
      'Mayan Standard MCTP cannot collect the ARX fee without a destination swap'
    )
  }
  const fromToken = returnedToken(parsed.fromToken, sourceAsset)
  const toToken = returnedToken(parsed.toToken, destinationAsset)
  const expectedFrom = expectedReturnedToken(sourceAsset)
  const expectedTo = expectedReturnedToken(destinationAsset)
  const deadlineMs = Number(BigInt(parsed.deadline64) * 1_000n)
  const sourceWormholeId = getWormholeChainIdByName(sourceAsset.chainName)
  const destinationWormholeId = getWormholeChainIdByName(
    destinationAsset.chainName
  )
  if (
    parsed.fromChain !== sourceAsset.chainName ||
    parsed.toChain !== destinationAsset.chainName ||
    normalizeProviderTokenForAsset(fromToken, sourceAsset) !==
      normalizeProviderTokenForAsset(expectedFrom, sourceAsset) ||
    normalizeProviderTokenForAsset(toToken, destinationAsset) !==
      normalizeProviderTokenForAsset(expectedTo, destinationAsset) ||
    parsed.fromToken.wChainId !== sourceWormholeId ||
    parsed.toToken.wChainId !== destinationWormholeId ||
    parsed.fromToken.decimals !== sourceAsset.decimals ||
    parsed.toToken.decimals !== destinationAsset.decimals ||
    parsed.effectiveAmountIn64 !== amountInAtomic.toString() ||
    parsed.referrerBps !== expectedReferrerBasisPoints ||
    (memoHex !== undefined
      ? parsed.memoHex?.toLowerCase() !== memoHex.toLowerCase()
      : parsed.memoHex !== undefined) ||
    BigInt(parsed.minReceivedBaseUnits) >
      BigInt(parsed.expectedAmountOutBaseUnits) ||
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs <= Date.now() + DEADLINE_SAFETY_MS ||
    deadlineMs > Date.now() + MAX_PROTOCOL_DEADLINE_MS
  ) {
    throw new Error('Mayan returned a route outside the reviewed ARX intent')
  }
  if (parsed.type === 'SWIFT') {
    const direct =
      normalizeProviderToken(parsed.swiftInputContract ?? '') ===
      normalizeProviderToken(parsed.fromToken.contract)
    const middleAsset =
      sourceAsset.networkId === 'solana'
        ? isReviewedSolanaSwiftMiddleMint(parsed.swiftInputContract ?? '')
        : Boolean(configuredSwiftMiddleAsset(sourceAsset, parsed))
    const needsEvmSourceRouter = isMayanAutomaticEvmNetworkId(
      sourceAsset.networkId
    )
    if (
      !direct &&
      (!middleAsset ||
        parsed.minMiddleAmount === undefined ||
        (needsEvmSourceRouter &&
          (!parsed.evmSwapRouterAddress || !parsed.evmSwapRouterCalldata)))
    ) {
      throw new Error('Mayan Swift requested an unreviewed source-side route')
    }
  }
  if (parsed.type === 'MCTP' || parsed.type === 'FAST_MCTP') {
    const inputContract =
      parsed.type === 'MCTP'
        ? parsed.mctpInputContract
        : parsed.fastMctpInputContract
    const direct =
      normalizeProviderToken(inputContract ?? '') ===
      normalizeProviderToken(parsed.fromToken.contract)
    if (!inputContract) {
      throw new Error('Mayan MCTP quote omitted its bridge input token')
    }
    if (
      !direct &&
      (parsed.minMiddleAmount === undefined ||
        (isMayanAutomaticEvmNetworkId(sourceAsset.networkId) &&
          (!configuredEvmMiddleAsset(
            sourceAsset,
            parsed as unknown as ValidatedMayanQuote
          ) ||
            !parsed.evmSwapRouterAddress ||
            !parsed.evmSwapRouterCalldata)))
    ) {
      throw new Error('Mayan MCTP requested an unreviewed source-side route')
    }
  }
  const normalized = {
    ...parsed,
    // The live MCTP/Fast-MCTP API currently omits quoteId. ARX needs an
    // immutable local identity for prepared commitments and recovery records,
    // not a server-side lookup key, so bind it to the exact validated quote.
    quoteId:
      parsed.quoteId ??
      `arx-mayan-${createHash('sha256')
        .update(JSON.stringify(parsed))
        .digest('hex')}`
  } as unknown as ValidatedMayanQuote
  mayanEnforceableMinimumAtomic(normalized)
  return normalized
}

export function mayanQuoteOptions(
  policy: MayanAutomaticRoutePolicy
): QuoteOptions {
  return {
    wormhole: policy.quoteTypes.includes('WH'),
    swift: policy.quoteTypes.includes('SWIFT'),
    mctp: policy.quoteTypes.includes('MCTP'),
    fastMctp: policy.quoteTypes.includes('FAST_MCTP'),
    shuttle: false,
    gasless: false,
    onlyDirect: false,
    fullList: true,
    guaranteedOutput: true,
    monoChain: false
  }
}

export function mayanArxReferrerAddress(quote: Quote): string {
  const address = getQuoteSuitableReferrerAddress(
    quote,
    ARX_MAYAN_REFERRER_ADDRESSES as ReferrerAddresses
  )
  if (!address) {
    throw new Error('Mayan route cannot bind the configured ARX referrer')
  }
  return address
}

function mayanReferrerAddressForQuote(quote: ValidatedMayanQuote): string | null {
  return quote.referrerBps === 0 ? null : mayanArxReferrerAddress(quote)
}

function mayanReferrerAddressesForQuote(
  quote: ValidatedMayanQuote
): ReferrerAddresses | null {
  return quote.referrerBps === 0
    ? null
    : (ARX_MAYAN_REFERRER_ADDRESSES as ReferrerAddresses)
}

const MAYAN_SOLANA_WETH_MINT =
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'

function mayanSwiftLockedAssetSymbol(
  quote: ValidatedMayanQuote,
  sourceAsset: MayanAutomaticAsset
): string {
  const inputContract = quote.swiftInputContract ?? ''
  const sourceContract =
    sourceAsset.networkId === 'solana'
      ? quote.fromToken.mint
      : quote.fromToken.contract
  if (
    normalizeProviderToken(inputContract) ===
    normalizeProviderToken(sourceContract)
  ) {
    return sourceAsset.symbol
  }
  const configured = configuredSwiftMiddleAsset(sourceAsset, quote)
  if (configured) return configured.symbol
  if (inputContract === MAYAN_SOLANA_WETH_MINT) return 'WETH'
  if (sourceAsset.native && quote.swiftWrapAndLock) return sourceAsset.symbol
  return 'locked asset'
}

/**
 * Describe the fee Mayan settles after completion. Mayan does not expose a
 * trustworthy final atomic referral amount in its quote, so ARX discloses the
 * exact rate and collection asset instead of estimating from destination
 * output (which is incorrect for Swift and MCTP).
 */
export function mayanArxFeeDisclosure(
  quote: ValidatedMayanQuote,
  sourceAsset: MayanAutomaticAsset
): NonNullable<SwapQuote['arxFee']> {
  const treasuryAddress = mayanArxReferrerAddress(quote)
  if (quote.type === 'SWIFT') {
    const assetSymbol = mayanSwiftLockedAssetSymbol(quote, sourceAsset)
    return {
      basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
      assetSymbol,
      chargedOn: 'input',
      settlementLabel:
        isMayanAutomaticEvmNetworkId(sourceAsset.networkId)
          ? assetSymbol === 'locked asset'
            ? 'locked source asset in Mayan fee manager after source unlock; separate withdrawal required'
            : `locked source ${assetSymbol} in Mayan fee manager after source unlock; separate withdrawal required`
          : assetSymbol === 'locked asset'
            ? 'locked source asset after completion'
            : `locked source ${assetSymbol} after completion`,
      treasuryAddress
    }
  }
  if (quote.type === 'MCTP' || quote.type === 'FAST_MCTP') {
    return {
      basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
      assetSymbol: 'USDC',
      chargedOn: 'output',
      settlementLabel: 'destination USDC after completion',
      treasuryAddress
    }
  }
  throw new Error('Mayan route does not support the configured ARX fee')
}

function mayanSolanaReferralMint(
  quote: ValidatedMayanQuote
): PublicKey | undefined {
  if (quote.type === 'SWIFT' && quote.fromChain === 'solana') {
    if (!quote.swiftInputContract) {
      throw new Error('Mayan Swift omitted its Solana referral-fee asset')
    }
    return new PublicKey(quote.swiftInputContract)
  }
  if (
    (quote.type === 'MCTP' || quote.type === 'FAST_MCTP') &&
    quote.toChain === 'solana'
  ) {
    const usdc = getMayanAutomaticAsset('usdc-solana')
    if (!usdc) throw new Error('ARX Solana USDC is not configured')
    return new PublicKey(usdc.canonicalToken)
  }
  return undefined
}

async function inspectMayanSolanaReferrerMintAccount(
  mint: PublicKey,
  connection: Pick<Connection, 'getAccountInfo'>
): Promise<
  {
    readonly mint: PublicKey
    readonly treasury: PublicKey
    readonly tokenProgram: PublicKey
    readonly tokenAccountAddress: PublicKey
    readonly ready: boolean
  }
> {
  const treasury = new PublicKey(ARX_PUBLIC_TREASURY_ADDRESSES.solana)
  const mintAccount = await connection.getAccountInfo(mint, 'confirmed')
  if (!mintAccount) {
    throw new Error('Mayan Solana referral-fee mint is unavailable')
  }
  const tokenProgram = mintAccount.owner.equals(TOKEN_PROGRAM_ID)
    ? TOKEN_PROGRAM_ID
    : mintAccount.owner.equals(TOKEN_2022_PROGRAM_ID)
      ? TOKEN_2022_PROGRAM_ID
      : undefined
  if (!tokenProgram) {
    throw new Error('Mayan Solana referral-fee mint has the wrong owner')
  }
  const tokenAccountAddress = getAssociatedTokenAddressSync(
    mint,
    treasury,
    false,
    tokenProgram
  )
  const tokenAccount = await connection.getAccountInfo(
    tokenAccountAddress,
    'confirmed'
  )
  let decoded
  try {
    decoded = tokenAccount
      ? unpackAccount(tokenAccountAddress, tokenAccount, tokenProgram)
      : undefined
  } catch {
    decoded = undefined
  }
  return {
    mint,
    treasury,
    tokenProgram,
    tokenAccountAddress,
    ready: Boolean(
      decoded &&
        decoded.mint.equals(mint) &&
        decoded.owner.equals(treasury)
    )
  }
}

async function inspectMayanSolanaReferrerAccount(
  quote: ValidatedMayanQuote,
  connection: Pick<Connection, 'getAccountInfo'>
): Promise<
  | Awaited<ReturnType<typeof inspectMayanSolanaReferrerMintAccount>>
  | undefined
> {
  const mint = mayanSolanaReferralMint(quote)
  if (!mint) return undefined
  if (
    mayanArxReferrerAddress(quote) !==
    ARX_PUBLIC_TREASURY_ADDRESSES.solana
  ) {
    throw new Error('Mayan selected the wrong Solana ARX fee treasury')
  }
  return inspectMayanSolanaReferrerMintAccount(mint, connection)
}

/**
 * A non-Solana source cannot initialize the destination referral ATA in its
 * source transaction. Keep MCTP usable by requesting a strictly fee-free
 * quote until the fixed USDC treasury ATA exists; the exact 20-bps policy
 * automatically resumes once the one-time account has been provisioned.
 */
export async function mayanEvmReferrerBasisPoints(
  policy: MayanAutomaticRoutePolicy,
  destinationAsset: MayanAutomaticAsset,
  connection: Pick<Connection, 'getAccountInfo'>
): Promise<0 | typeof ARX_SWAP_FEE_BASIS_POINTS> {
  if (
    policy.providerId !== 'mayan-mctp' ||
    destinationAsset.networkId !== 'solana'
  ) {
    return ARX_SWAP_FEE_BASIS_POINTS
  }
  const usdc = getMayanAutomaticAsset('usdc-solana')
  if (!usdc) throw new Error('ARX Solana USDC is not configured')
  const account = await inspectMayanSolanaReferrerMintAccount(
    new PublicKey(usdc.canonicalToken),
    connection
  )
  return account.ready ? ARX_SWAP_FEE_BASIS_POINTS : 0
}

/**
 * Mayan automatically transfers Solana referral proceeds only to an existing
 * associated token account. Reject the route when ARX's public treasury is not
 * provisioned instead of submitting a swap whose advertised fee can be lost.
 */
export async function assertMayanSolanaReferrerReady(
  quote: ValidatedMayanQuote,
  sourceAsset: MayanAutomaticAsset,
  connection: Pick<Connection, 'getAccountInfo'>
): Promise<void> {
  if (quote.referrerBps === 0) return
  const account = await inspectMayanSolanaReferrerAccount(quote, connection)
  if (account && !account.ready) {
    const symbol =
      quote.type === 'SWIFT'
        ? mayanSwiftLockedAssetSymbol(quote, sourceAsset)
        : 'USDC'
    throw new Error(
      `Mayan ARX fee treasury needs its Solana ${symbol} token account initialized`
    )
  }
}

/**
 * A Solana-source swap can safely create the fixed treasury's exact referral
 * ATA in the same user-reviewed transaction. The idempotent instruction makes
 * concurrent initialization harmless and avoids a manual developer step.
 */
export async function mayanSolanaReferrerInitializationInstruction(
  quote: ValidatedMayanQuote,
  sourceAddress: string,
  connection: Pick<Connection, 'getAccountInfo'>
): Promise<TransactionInstruction | undefined> {
  if (quote.referrerBps === 0) return undefined
  const account = await inspectMayanSolanaReferrerAccount(quote, connection)
  if (!account || account.ready) return undefined
  return createAssociatedTokenAccountIdempotentInstruction(
    new PublicKey(sourceAddress),
    account.tokenAccountAddress,
    account.treasury,
    account.mint,
    account.tokenProgram
  )
}

export function mayanQuoteWireIsExact(
  body: string,
  policy: MayanAutomaticRoutePolicy,
  expectedReferrerBasisPoints: 0 | typeof ARX_SWAP_FEE_BASIS_POINTS =
    ARX_SWAP_FEE_BASIS_POINTS
): boolean {
  try {
    const wire = JSON.parse(body) as Record<string, unknown>
    const options = mayanQuoteOptions(policy)
    return (
      wire.forwarderAddress === MAYAN_FORWARDER_ADDRESS &&
      wire.sdkVersion === MAYAN_SWAP_SDK_WIRE_VERSION &&
      wire.gasDrop === 0 &&
      wire.referrerBps === expectedReferrerBasisPoints &&
      wire.gasless === false &&
      wire.onlyDirect === options.onlyDirect &&
      wire.fullList === true &&
      wire.guaranteedOutput === true &&
      wire.wormhole === options.wormhole &&
      wire.swift === options.swift &&
      wire.mctp === options.mctp &&
      wire.fastMctp === options.fastMctp &&
      wire.shuttle === false &&
      wire.monoChain === false &&
      wire.payload === undefined &&
      wire.referrers === undefined
    )
  } catch {
    return false
  }
}

export function mayanExecutionSourceGasLimit(
  quote: Pick<SwapQuote, 'gas'>,
  authorization: Pick<EvmAuthorizationPlan, 'intents'>
): bigint | undefined {
  if (authorization.intents.length === 0) return undefined
  const encoded = quote.gas.swapGasLimit
  if (!encoded || !/^[1-9]\d*$/u.test(encoded)) {
    throw new Error(
      'Mayan quote has no valid source gas limit for approval-first execution'
    )
  }
  return BigInt(encoded)
}

function permitIsZero(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false
  const values = Array.isArray(input)
    ? input
    : Object.values(input as Record<string, unknown>)
  if (values.length < 5) return false
  try {
    return (
      BigInt(values[0] as string | number | bigint) === 0n &&
      BigInt(values[1] as string | number | bigint) === 0n &&
      BigInt(values[2] as string | number | bigint) === 0n &&
      String(values[3]).toLowerCase() === `0x${'00'.repeat(32)}` &&
      String(values[4]).toLowerCase() === `0x${'00'.repeat(32)}`
    )
  } catch {
    return false
  }
}

function expectedProtocolTarget(quote: ValidatedMayanQuote): string {
  const value =
    quote.type === 'SWIFT'
      ? quote.swiftMayanContract
      : quote.type === 'MCTP'
        ? quote.mctpMayanContract
        : quote.type === 'FAST_MCTP'
          ? quote.fastMctpMayanContract
          : quote.whMayanContract
  if (!value || !/^0x[a-fA-F0-9]{40}$/u.test(value)) {
    throw new Error('Mayan quote has no valid protocol deployment')
  }
  return getAddress(value)
}

async function assertForwarderProtocol(
  provider: JsonRpcProvider,
  target: string
): Promise<void> {
  const [result, code] = await Promise.all([
    provider.call({
      to: MAYAN_FORWARDER_ADDRESS,
      data: MAYAN_FORWARDER.encodeFunctionData('mayanProtocols', [target])
    }),
    provider.getCode(target)
  ])
  const admitted = MAYAN_FORWARDER.decodeFunctionResult(
    'mayanProtocols',
    result
  )[0]
  if (admitted !== true || code === '0x') {
    throw new Error('Mayan forwarder does not admit the quoted protocol contract')
  }
}

async function assertForwarderSwapProtocol(
  provider: JsonRpcProvider,
  target: string
): Promise<void> {
  const [result, code] = await Promise.all([
    provider.call({
      to: MAYAN_FORWARDER_ADDRESS,
      data: MAYAN_FORWARDER.encodeFunctionData('swapProtocols', [target])
    }),
    provider.getCode(target)
  ])
  const admitted = MAYAN_FORWARDER.decodeFunctionResult(
    'swapProtocols',
    result
  )[0]
  if (admitted !== true || code === '0x') {
    throw new Error('Mayan forwarder does not admit the quoted swap router')
  }
}

function mayanIndirectMiddleMinimum(quote: ValidatedMayanQuote): bigint {
  const decimals = mayanInputDecimals(quote)
  if (quote.minMiddleAmount === undefined || decimals === undefined) {
    throw new Error('Mayan quote has no enforceable middle-token minimum')
  }
  return getAmountOfFractionalAmount(quote.minMiddleAmount, decimals)
}

function mayanMctpProtocolNativeFee(quote: ValidatedMayanQuote): bigint {
  if (
    quote.type !== 'MCTP' ||
    quote.cheaperChain === quote.fromChain
  ) {
    return 0n
  }
  return getAmountOfFractionalAmount(
    quote.bridgeFee,
    getGasDecimal(quote.fromChain)
  )
}

async function buildMayanMctpProtocolPayload(
  quote: ValidatedMayanQuote,
  destinationAddress: string,
  sourceChainId: number
): Promise<MayanSdkEvmPayload> {
  const inputContract = mayanInputContract(quote)
  if (!inputContract || (quote.type !== 'MCTP' && quote.type !== 'FAST_MCTP')) {
    throw new Error('Mayan MCTP quote omitted its protocol input token')
  }
  // The direct branch is fully local in the official SDK. Substituting only
  // the source token identity selects that branch while preserving the exact
  // quoted order fields; ARX then wraps this protocol calldata with the
  // already-signed source-router calldata returned in the same quote.
  const protocolQuote = {
    ...quote,
    fromToken: {
      ...quote.fromToken,
      contract: inputContract,
      mint: inputContract,
      decimals: 6
    }
  } as ValidatedMayanQuote
  return (quote.type === 'MCTP'
    ? await getMctpFromEvmTxPayload(
        protocolQuote,
        destinationAddress,
        mayanReferrerAddressForQuote(protocolQuote),
        sourceChainId,
        null,
        null
      )
    : await getFastMctpFromEvmTxPayload(
        protocolQuote,
        destinationAddress,
        mayanReferrerAddressForQuote(protocolQuote),
        sourceChainId,
        null,
        null
      )) as MayanSdkEvmPayload
}

/**
 * Mayan SDK 15.2.0 builds direct routes locally. Its indirect Swift helper
 * re-fetches /get-swap/evm through cross-fetch, bypassing ARX's transport even
 * though the signed quote already contains the same router and calldata.
 * Reuse the official getEvmSwiftParams order builder and the exact upstream
 * Forwarder composition, but consume the already validated quote fields.
 */
export async function buildMayanEvmSourcePayload(
  quote: ValidatedMayanQuote,
  sourceAsset: MayanAutomaticAsset,
  sourceAddress: string,
  destinationAddress: string
): Promise<MayanSdkEvmPayload> {
  if (quote.type === 'MCTP' || quote.type === 'FAST_MCTP') {
    if (isMayanDirect(quote)) {
      return (await getSwapFromEvmTxPayload(
        quote,
        sourceAddress,
        destinationAddress,
        mayanReferrerAddressesForQuote(quote),
        sourceAddress,
        sourceAsset.chainId,
        null,
        null,
        { swiftRefundAddress: sourceAddress }
      )) as MayanSdkEvmPayload
    }
    if (
      !quote.evmSwapRouterAddress ||
      !quote.evmSwapRouterCalldata ||
      !mayanInputContract(quote)
    ) {
      throw new Error('Mayan MCTP quote omitted its source swap route')
    }
    const protocol = await buildMayanMctpProtocolPayload(
      quote,
      destinationAddress,
      sourceAsset.chainId
    )
    const direct = protocol._forwarder
    if (
      direct.method !== 'forwardERC20' ||
      direct.params.length !== 5
    ) {
      throw new Error('Mayan SDK returned an invalid MCTP protocol payload')
    }
    const sourceAmount = BigInt(quote.effectiveAmountIn64)
    const protocolNativeFee = BigInt(protocol.value ?? 0)
    const swapAmount = sourceAsset.native
      ? sourceAmount - protocolNativeFee
      : sourceAmount
    if (swapAmount <= 0n) {
      throw new Error('Mayan MCTP source amount does not cover its protocol fee')
    }
    const forwarderMethod = sourceAsset.native
      ? 'swapAndForwardEth'
      : 'swapAndForwardERC20'
    const forwarderParams: readonly unknown[] = sourceAsset.native
      ? [
          swapAmount,
          getAddress(quote.evmSwapRouterAddress),
          quote.evmSwapRouterCalldata,
          getAddress(mayanInputContract(quote)!),
          mayanIndirectMiddleMinimum(quote),
          getAddress(String(direct.params[3])),
          direct.params[4]
        ]
      : [
          getAddress(sourceAsset.canonicalToken),
          sourceAmount,
          ZeroPermit,
          getAddress(quote.evmSwapRouterAddress),
          quote.evmSwapRouterCalldata,
          getAddress(mayanInputContract(quote)!),
          mayanIndirectMiddleMinimum(quote),
          getAddress(String(direct.params[3])),
          direct.params[4]
        ]
    return {
      to: getAddress(MAYAN_FORWARDER_ADDRESS),
      data: MAYAN_FORWARDER.encodeFunctionData(
        forwarderMethod,
        forwarderParams
      ),
      value: sourceAsset.native ? sourceAmount : protocolNativeFee,
      chainId: sourceAsset.chainId,
      _forwarder: { method: forwarderMethod, params: forwarderParams }
    }
  }
  if (quote.type !== 'SWIFT' || isMayanSwiftDirect(quote)) {
    return (await getSwapFromEvmTxPayload(
      quote,
      sourceAddress,
      destinationAddress,
      mayanReferrerAddressesForQuote(quote),
      sourceAddress,
      sourceAsset.chainId,
      null,
      null,
      { swiftRefundAddress: sourceAddress }
    )) as MayanSdkEvmPayload
  }
  if (
    !quote.evmSwapRouterAddress ||
    !quote.evmSwapRouterCalldata ||
    !quote.swiftInputContract
  ) {
    throw new Error('Mayan Swift quote omitted its source swap route')
  }
  const swift = getEvmSwiftParams(
    quote,
    sourceAddress,
    destinationAddress,
    mayanReferrerAddressForQuote(quote),
    sourceAsset.chainId,
    null,
    sourceAddress
  )
  const swiftCallData = MAYAN_SWIFT_V2.encodeFunctionData(
    'createOrderWithToken',
    [swift.tokenIn, swift.amountIn, swift.order, swift.customPayload]
  )
  const swapRouter = getAddress(quote.evmSwapRouterAddress)
  const middleToken = getAddress(quote.swiftInputContract)
  const minMiddleAmount = mayanIndirectMiddleMinimum(quote)
  const forwarderMethod = sourceAsset.native
    ? 'swapAndForwardEth'
    : 'swapAndForwardERC20'
  const forwarderParams: readonly unknown[] = sourceAsset.native
    ? [
        swift.amountIn,
        swapRouter,
        quote.evmSwapRouterCalldata,
        middleToken,
        minMiddleAmount,
        getAddress(swift.contractAddress),
        swiftCallData
      ]
    : [
        getAddress(sourceAsset.canonicalToken),
        swift.amountIn,
        ZeroPermit,
        swapRouter,
        quote.evmSwapRouterCalldata,
        middleToken,
        minMiddleAmount,
        getAddress(swift.contractAddress),
        swiftCallData
      ]
  return {
    to: getAddress(MAYAN_FORWARDER_ADDRESS),
    data: MAYAN_FORWARDER.encodeFunctionData(
      forwarderMethod,
      forwarderParams
    ),
    value: sourceAsset.native ? swift.amountIn : 0n,
    chainId: sourceAsset.chainId,
    _forwarder: {
      method: forwarderMethod,
      params: forwarderParams
    }
  }
}

async function validateEvmPayload(
  provider: JsonRpcProvider,
  quote: ValidatedMayanQuote,
  sourceAsset: MayanAutomaticAsset,
  transaction: MayanSdkEvmPayload
): Promise<ValidatedEvmPayload> {
  if (
    getAddress(String(transaction.to)) !== getAddress(MAYAN_FORWARDER_ADDRESS) ||
    BigInt(transaction.chainId ?? 0) !== BigInt(sourceAsset.chainId) ||
    typeof transaction.data !== 'string'
  ) {
    throw new Error('Mayan SDK built a transaction outside the pinned forwarder')
  }
  const forwarder = transaction._forwarder
  if (
    ![
      'forwardERC20',
      'forwardEth',
      'swapAndForwardERC20',
      'swapAndForwardEth'
    ].includes(forwarder.method)
  ) {
    throw new Error('Mayan requested an unreviewed source-side swap method')
  }
  const encoded = MAYAN_FORWARDER.encodeFunctionData(
    forwarder.method,
    forwarder.params
  )
  if (encoded.toLowerCase() !== transaction.data.toLowerCase()) {
    throw new Error('Mayan forwarder metadata does not match its calldata')
  }
  const target = expectedProtocolTarget(quote)
  const indirect = forwarder.method.startsWith('swapAndForward')
  let approvalSpender: string | undefined
  let swapRouter: string | undefined
  if (!indirect && sourceAsset.native) {
    if (
      forwarder.method !== 'forwardEth' ||
      getAddress(String(forwarder.params[0])) !== target ||
      BigInt(transaction.value ?? 0) < BigInt(quote.effectiveAmountIn64)
    ) {
      throw new Error('Mayan native-source transaction does not match the quote')
    }
  } else if (!indirect) {
    if (
      forwarder.method !== 'forwardERC20' ||
      getAddress(String(forwarder.params[0])) !==
        getAddress(sourceAsset.canonicalToken) ||
      BigInt(String(forwarder.params[1])) !==
        BigInt(quote.effectiveAmountIn64) ||
      !permitIsZero(forwarder.params[2]) ||
      getAddress(String(forwarder.params[3])) !== target
    ) {
      throw new Error('Mayan token-source transaction does not match the quote')
    }
    approvalSpender = getAddress(MAYAN_FORWARDER_ADDRESS)
  } else {
    if (isMayanDirect(quote)) {
      throw new Error('Mayan built an unexpected source-side swap')
    }
    const inputContract = mayanInputContract(quote)
    if (!inputContract) {
      throw new Error('Mayan source-side swap omitted its bridge input token')
    }
    const routerIndex = sourceAsset.native ? 1 : 3
    const swapDataIndex = sourceAsset.native ? 2 : 4
    const middleTokenIndex = sourceAsset.native ? 3 : 5
    const minimumIndex = sourceAsset.native ? 4 : 6
    const protocolIndex = sourceAsset.native ? 5 : 7
    if (
      forwarder.method !==
        (sourceAsset.native
          ? 'swapAndForwardEth'
          : 'swapAndForwardERC20') ||
      (!sourceAsset.native &&
        (getAddress(String(forwarder.params[0])) !==
          getAddress(sourceAsset.canonicalToken) ||
          BigInt(forwarder.params[1] as bigint) !==
            BigInt(quote.effectiveAmountIn64) ||
          !permitIsZero(forwarder.params[2]))) ||
      getAddress(String(forwarder.params[routerIndex])) !==
        getAddress(String(quote.evmSwapRouterAddress)) ||
      String(forwarder.params[swapDataIndex]).toLowerCase() !==
        quote.evmSwapRouterCalldata?.toLowerCase() ||
      getAddress(String(forwarder.params[middleTokenIndex])) !==
        getAddress(inputContract) ||
      BigInt(forwarder.params[minimumIndex] as bigint) !==
        mayanIndirectMiddleMinimum(quote) ||
      getAddress(String(forwarder.params[protocolIndex])) !== target ||
      BigInt(forwarder.params[sourceAsset.native ? 0 : 1] as bigint) !==
        (sourceAsset.native && quote.type === 'MCTP'
          ? BigInt(quote.effectiveAmountIn64) -
            mayanMctpProtocolNativeFee(quote)
          : BigInt(quote.effectiveAmountIn64)) ||
      BigInt(transaction.value ?? 0) !==
        (sourceAsset.native
          ? BigInt(quote.effectiveAmountIn64)
          : mayanMctpProtocolNativeFee(quote))
    ) {
      throw new Error('Mayan source-side swap does not match the signed quote')
    }
    swapRouter = getAddress(String(forwarder.params[routerIndex]))
    if (!sourceAsset.native) {
      approvalSpender = getAddress(MAYAN_FORWARDER_ADDRESS)
    }
  }
  const protocolData = forwarder.params[
    forwarder.method === 'forwardEth'
      ? 1
      : forwarder.method === 'forwardERC20'
        ? 4
        : forwarder.method === 'swapAndForwardEth'
          ? 6
          : 8
  ]
  if (typeof protocolData !== 'string' || !/^0x[a-fA-F0-9]{8,}$/u.test(protocolData)) {
    throw new Error('Mayan protocol calldata is missing')
  }
  await assertForwarderProtocol(provider, target)
  if (swapRouter) await assertForwarderSwapProtocol(provider, swapRouter)
  return {
    transaction: {
      to: getAddress(MAYAN_FORWARDER_ADDRESS),
      data: transaction.data,
      value: BigInt(transaction.value ?? 0),
      chainId: sourceAsset.chainId
    },
    protocolTarget: target,
    ...(approvalSpender ? { approvalSpender } : {})
  }
}

function transactionIntent(transaction: TransactionRequest | Transaction): {
  readonly to: string
  readonly data: string
  readonly value: string
} {
  if (!transaction.to) throw new Error('Mayan transaction has no target')
  return {
    to: getAddress(String(transaction.to)).toLowerCase(),
    data: String(transaction.data ?? '0x').toLowerCase(),
    value: BigInt(transaction.value ?? 0).toString()
  }
}

export function calculateMayanEvmPreparedCommitment(input: {
  readonly providerId: CrossChainSwapProviderId
  readonly protocol: CrossChainSwapProtocolId
  readonly sourceNetworkId: string
  readonly destinationNetworkId: string
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly fromAssetOptionId: string
  readonly toAssetOptionId: string
  readonly amountInAtomic: string
  readonly amountOutMinimumAtomic: string
  readonly quoteDeadline: string
  readonly protocolTarget: string
  readonly transaction: TransactionRequest | Transaction
}): string {
  const canonical = JSON.stringify({
    providerId: input.providerId,
    protocol: input.protocol,
    sourceNetworkId: input.sourceNetworkId,
    destinationNetworkId: input.destinationNetworkId,
    sourceAddress: input.sourceAddress.toLowerCase(),
    destinationAddress: input.destinationAddress.toLowerCase(),
    fromAssetOptionId: input.fromAssetOptionId,
    toAssetOptionId: input.toAssetOptionId,
    amountInAtomic: input.amountInAtomic,
    amountOutMinimumAtomic: input.amountOutMinimumAtomic,
    quoteDeadline: input.quoteDeadline,
    protocolTarget: getAddress(input.protocolTarget).toLowerCase(),
    transaction: transactionIntent(input.transaction)
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

export function mayanFormattedRate(
  input: bigint,
  inputDecimals: number,
  output: bigint,
  outputDecimals: number
): string {
  const left = Number(formatUnits(input, inputDecimals))
  const right = Number(formatUnits(output, outputDecimals))
  if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0) {
    throw new Error('Mayan quote amount is outside the supported range')
  }
  return (right / left).toFixed(12).replace(/\.?0+$/u, '')
}

export function mayanProviderFeeBps(
  quote: ValidatedMayanQuote,
  _amountInAtomic: bigint,
  _decimals: number
): number {
  // protocolFeeUsd is denominated in fiat while amountInAtomic is denominated
  // in the source token. Dividing the two made a small USD fee look like 18%
  // for a 10 BNB quote. Mayan already returns the exact protocol basis points.
  return quote.protocolBps ?? 0
}

export function mayanOrderHashFor(
  quote: ValidatedMayanQuote,
  sourceAddress: string,
  destinationAddress: string
): string | undefined {
  if (quote.type !== 'SWIFT') return undefined
  const random = createSwiftRandomKey(quote)
  return `0x${createSwiftOrderHash(
    quote,
    sourceAddress,
    destinationAddress,
    mayanReferrerAddressForQuote(quote),
    random.toString('hex'),
    null
  ).toString('hex')}`
}

export function mayanFailureMessage(
  input: unknown,
  symbol: string
): string | undefined {
  const result = mayanQuoteErrorSchema.safeParse(input)
  if (!result.success) return undefined
  const minimum = result.data.data?.minAmountIn
  if (minimum !== undefined) return `Minimum for this route is ${minimum} ${symbol}`
  const message = result.data.msg ?? result.data.message
  if (message?.trim().toLowerCase() === 'route not found') {
    return 'Mayan has no route for this pair and amount right now'
  }
  return message
}

export class MayanAutomaticEvmRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId: MayanAutomaticRoutePolicy['providerId']
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds
  readonly #policy: MayanAutomaticRoutePolicy
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #evmTransactions: EvmTransactionCoordinator
  readonly #walletAccess: SwapWalletAccess
  readonly #settlementTracker: MayanSettlementTracker
  readonly #quotes = new Map<string, InternalMayanEvmQuote>()

  constructor(
    policy: MayanAutomaticRoutePolicy,
    transport: NetworkTransport,
    store: PublicStateStore,
    evmTransactions: EvmTransactionCoordinator,
    transactionService?: TransactionService
  ) {
    this.#policy = policy
    this.providerId = policy.providerId
    // The official quote API is the pair-level authority. MCTP is advertised
    // structurally and then admitted only when the API returns a validated
    // MCTP/FAST_MCTP route. Legacy WH remains dormant because representative
    // routes still return ROUTE_NOT_FOUND.
    this.supportedPairs =
      policy.providerId !== 'mayan-wormhole'
        ? mayanCrossChainPairs({ source: policy.sourceAsset })
        : new Set<string>()
    this.supportedNetworkIds = mayanNetworkSet(this.supportedPairs)
    this.#transport = transport
    this.#store = store
    this.#evmTransactions = evmTransactions
    this.#walletAccess = new SwapWalletAccess(transactionService)
    this.#settlementTracker = new MayanSettlementTracker(transport, store)
    if (
      getAddress(mayanAddresses.MAYAN_FORWARDER_CONTRACT) !==
        getAddress(MAYAN_FORWARDER_ADDRESS) ||
      MAYAN_PRICE_API !== 'https://price-api.mayan.finance/v3/quote'
    ) {
      throw new Error('Pinned Mayan deployment constants do not match the SDK')
    }
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const sourceAsset = getMayanAutomaticAsset(request.fromAssetOptionId)
    const destinationAsset = getMayanAutomaticAsset(request.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      !isMayanAutomaticEvmNetworkId(sourceAsset.networkId) ||
      sourceAsset.networkId === destinationAsset.networkId ||
      !this.#policy.sourceAsset(sourceAsset) ||
      !this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      ) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error(`${this.providerId} does not support this route`)
    }
    if (
      !Number.isInteger(request.slippage.basisPoints) ||
      request.slippage.basisPoints < 1 ||
      request.slippage.basisPoints > 5_000
    ) {
      throw new Error('Slippage must be between 0.01% and 50%')
    }
    const amountInAtomic = parseDecimalUnits(request.amount, sourceAsset.decimals)
    const sourceAddress = mayanAddressForProfile(profile, sourceAsset.networkId)
    const destinationAddress =
      destinationAsset.networkId === 'sui-mainnet'
        ? keyMaterial
          ? await this.#walletAccess.address(
              profile,
              destinationAsset.networkId,
              keyMaterial
            )
          : (() => {
              throw new Error('Unlock ARX to quote a Sui destination route')
            })()
        : mayanAddressForProfile(profile, destinationAsset.networkId)
    // Mayan's memo is a Swift order identity. Supplying it to MCTP makes the
    // official API return ROUTE_NOT_FOUND even for otherwise live MCTP lanes.
    const memoHex =
      this.providerId === 'mayan-swift'
        ? `0x${randomBytes(16).toString('hex')}`
        : undefined
    const options = mayanQuoteOptions(this.#policy)
    const referrerBasisPoints = await mayanEvmReferrerBasisPoints(
      this.#policy,
      destinationAsset,
      createSolanaConnection(this.#transport, 'solana')
    )
    const { url, body } = generateFetchQuoteUrlAndBody(
      {
        amountIn64: amountInAtomic.toString(),
        fromToken: sourceAsset.quoteToken,
        fromChain: sourceAsset.chainName,
        toToken: destinationAsset.quoteToken,
        toChain: destinationAsset.chainName,
        slippageBps:
          request.slippage.mode === 'auto'
            ? 'auto'
            : request.slippage.basisPoints,
        gasDrop: 0,
        referrerBps: referrerBasisPoints,
        destinationAddress
      },
      { ...options, ...(memoHex ? { memoHex } : {}) }
    )
    if (
      url !== MAYAN_PRICE_API ||
      !mayanQuoteWireIsExact(body, this.#policy, referrerBasisPoints)
    ) {
      throw new Error('Pinned Mayan quote transport does not match the SDK')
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
      throw new Error(
        mayanFailureMessage(responseBody, sourceAsset.symbol) ??
          'Mayan could not quote this route'
      )
    }
    const candidates = parseMayanAutomaticQuoteEnvelope(responseBody).flatMap(
      (candidate) => {
        try {
          return [
            validateMayanAutomaticQuote(
              candidate,
              this.#policy,
              sourceAsset,
              destinationAsset,
              amountInAtomic,
              memoHex,
              referrerBasisPoints
            )
          ]
        } catch {
          return []
        }
      }
    )
    if (candidates.length === 0) {
      throw new Error(
        `${this.providerId} returned no automatic route for this pair and amount`
      )
    }
    candidates.sort((left, right) => {
      const output = BigInt(right.expectedAmountOutBaseUnits) -
        BigInt(left.expectedAmountOutBaseUnits)
      return output === 0n
        ? left.etaSeconds - right.etaSeconds
        : output > 0n
          ? 1
          : -1
    })
    const protocolQuote = candidates[0]
    await assertMayanSolanaReferrerReady(
      protocolQuote,
      sourceAsset,
      createSolanaConnection(this.#transport, 'solana')
    )
    const runtime = getDirectEvmSwapRuntime(sourceAsset.networkId)
    return withEvmProvider(runtime.network, this.#transport, async (provider) => {
      const builtBySdk = await buildMayanEvmSourcePayload(
        protocolQuote,
        sourceAsset,
        sourceAddress,
        destinationAddress
      )
      const payload = await validateEvmPayload(
        provider,
        protocolQuote,
        sourceAsset,
        builtBySdk
      )
      const authorization = payload.approvalSpender
        ? await planExactErc20Authorization(provider, {
            tokenAddress: sourceAsset.canonicalToken,
            owner: sourceAddress,
            spender: payload.approvalSpender,
            desiredAllowance: amountInAtomic
          })
        : ({
            approvalRequired: false,
            resetRequired: false,
            currentAllowance: amountInAtomic,
            intents: [],
            totalGasLimit: 0n
          } satisfies EvmAuthorizationPlan)
      const [sourceGas, feeData, blockNumber, minimumPriorityFeePerGas] =
        await Promise.all([
          estimateMayanEvmSourceGas(
            provider,
            sourceAddress,
            payload.transaction,
            {
              transport: this.#transport,
              chainId: runtime.chainId,
              tokenIn: sourceAsset.canonicalToken
            }
          ),
          provider.getFeeData(),
          provider.getBlockNumber(),
          runtime.networkId === 'ethereum'
            ? shortDeadlineEvmPriorityFeePerGas(provider)
            : Promise.resolve(undefined)
        ])
      const gasPrice = mayanExpectedGasPrice({
        officialGasPrice: sourceGas.gasPrice,
        gasPrice: feeData.gasPrice,
        maxFeePerGas: feeData.maxFeePerGas,
        maxPriorityFeePerGas: feeData.maxPriorityFeePerGas,
        minimumPriorityFeePerGas
      })
      const totalGas = sourceGas.gas + authorization.totalGasLimit
      const bridgeDeadlineMs = mayanQuoteDeadlineMs(protocolQuote)
      const sourceDeadlineMs = mayanEffectiveEvmSourceDeadlineMs(
        protocolQuote,
        payload.transaction
      )
      const deadline = new Date(bridgeDeadlineMs).toISOString()
      const amountOut = BigInt(protocolQuote.expectedAmountOutBaseUnits)
      const amountOutMinimum = mayanEnforceableMinimumAtomic(protocolQuote)
      const protocol = mayanProtocolFor(protocolQuote)
      const commitment = calculateMayanEvmPreparedCommitment({
        providerId: this.providerId,
        protocol,
        sourceNetworkId: sourceAsset.networkId,
        destinationNetworkId: destinationAsset.networkId,
        sourceAddress,
        destinationAddress,
        fromAssetOptionId: sourceAsset.optionId,
        toAssetOptionId: destinationAsset.optionId,
        amountInAtomic: amountInAtomic.toString(),
        amountOutMinimumAtomic: amountOutMinimum.toString(),
        quoteDeadline: deadline,
        protocolTarget: payload.protocolTarget,
        transaction: payload.transaction
      })
      const expiresAtMs = Math.min(
        Date.now() + QUOTE_TTL_MS,
        sourceDeadlineMs - DEADLINE_SAFETY_MS
      )
      if (expiresAtMs <= Date.now()) {
        throw new Error('Mayan route expired while ARX was verifying it')
      }
      const quoteId = randomUUID()
      const isTokenSource = !sourceAsset.native
      const protocolNativeFee = isTokenSource
        ? BigInt(payload.transaction.value ?? 0)
        : 0n
      const publicQuote: SwapQuote = {
        id: quoteId,
        providerId: this.providerId,
        networkId: sourceAsset.networkId,
        destinationNetworkId: destinationAsset.networkId,
        executionKind: 'cross-chain',
        crossChainRoute: {
          protocol,
          label: mayanProtocolLabel(protocolQuote),
          destinationAssetForm:
            destinationAsset.canonicality === 'issuer-native'
              ? 'issuer-native'
              : 'native',
          automaticCompletion: true,
          trustModel: mayanTrustModel(protocolQuote)
        },
        chainId: sourceAsset.chainId,
        fromAssetOptionId: sourceAsset.optionId,
        toAssetOptionId: destinationAsset.optionId,
        amountIn: formatUnits(amountInAtomic, sourceAsset.decimals),
        amountOut: formatUnits(amountOut, destinationAsset.decimals),
        amountOutMinimum: formatUnits(
          amountOutMinimum,
          destinationAsset.decimals
        ),
        rate: mayanFormattedRate(
          amountInAtomic,
          sourceAsset.decimals,
          amountOut,
          destinationAsset.decimals
        ),
        route: [],
        effectiveSlippageBasisPoints: protocolQuote.slippageBps,
        autoSuggestedSlippageBasisPoints: protocolQuote.slippageBps,
        providerFeeBasisPoints: mayanProviderFeeBps(
          protocolQuote,
          amountInAtomic,
          sourceAsset.decimals
        ),
        ...(protocolQuote.referrerBps === ARX_SWAP_FEE_BASIS_POINTS
          ? { arxFee: mayanArxFeeDisclosure(protocolQuote, sourceAsset) }
          : {}),
        ...(protocolQuote.priceImpact !== null &&
        protocolQuote.priceImpact !== undefined
          ? {
              priceImpactBasisPoints: Math.max(
                0,
                Math.round(Math.abs(protocolQuote.priceImpact) * 100)
              )
            }
          : {}),
        preparedCommitment: commitment,
        executionProtection: runtime.executionProtection,
        freshnessProtection: {
          mode: 'onchain-deadline',
          label: 'Signed on-chain route deadline and minimum output',
          onchainDeadline: true
        },
        gas: {
          approvalRequired: authorization.approvalRequired,
          resetRequired: authorization.resetRequired,
          currentAllowance: formatUnits(
            authorization.currentAllowance,
            sourceAsset.decimals
          ),
          swapGasLimit: sourceGas.gas.toString(),
          swapFeeNative: gasPrice
            ? formatUnits(sourceGas.gas * gasPrice, 18)
            : undefined,
          networkFeeNative: gasPrice
            ? formatUnits(totalGas * gasPrice, 18)
            : undefined,
          ...(protocolNativeFee > 0n
            ? { protocolFeeNative: formatUnits(protocolNativeFee, 18) }
            : {}),
          totalGasLimit: totalGas.toString(),
          totalFeeNative: gasPrice
            ? formatUnits(totalGas * gasPrice + protocolNativeFee, 18)
            : undefined,
          feeEstimateComplete:
            !sourceGas.fallback &&
            runtime.network.fees.previewCoverage === 'maximum-total',
          ...(sourceGas.fallback
            ? {
                feeWarning:
                  'Gas cost uses a conservative fallback because exact estimation is unavailable'
              }
            : {}),
          nativeSymbol: runtime.nativeSymbol
        },
        estimatedDurationSeconds: {
          minimum: Math.max(1, Math.floor(protocolQuote.etaSeconds / 2)),
          maximum: Math.max(3, protocolQuote.etaSeconds * 3)
        },
        blockNumber,
        expiresAt: new Date(expiresAtMs).toISOString()
      }
      const orderHash = mayanOrderHashFor(
        protocolQuote,
        sourceAddress,
        destinationAddress
      )
      this.#quotes.set(quoteId, {
        publicQuote,
        protocolQuote,
        sourceAsset,
        destinationAsset,
        sourceAddress,
        destinationAddress,
        sourceTransaction: payload.transaction,
        protocolTarget: payload.protocolTarget,
        ...(minimumPriorityFeePerGas !== undefined
          ? { minimumPriorityFeePerGas }
          : {}),
        ...(orderHash ? { orderHash } : {})
      })
      return structuredClone(publicQuote)
    })
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult> {
    try {
      this.#pruneQuotes()
      const internal = this.#quotes.get(quoteId)
      this.#quotes.delete(quoteId)
      if (!internal || Date.parse(internal.publicQuote.expiresAt) <= Date.now()) {
        throw new Error('The quote expired; request a fresh quote')
      }
      const expectedDestinationAddress =
        internal.destinationAsset.networkId === 'sui-mainnet'
          ? entropy
            ? await this.#walletAccess.address(
                profile,
                internal.destinationAsset.networkId,
                { seed, entropy }
              )
            : (() => {
                throw new Error('Unlock ARX to verify the Sui destination')
              })()
          : mayanAddressForProfile(
              profile,
              internal.destinationAsset.networkId
            )
      if (
        mayanAddressForProfile(profile, internal.sourceAsset.networkId).toLowerCase() !==
          internal.sourceAddress.toLowerCase() ||
        expectedDestinationAddress.toLowerCase() !==
          internal.destinationAddress.toLowerCase()
      ) {
        throw new Error('The Mayan quote belongs to a different wallet')
      }
      const privateKey = deriveEvmPrivateKey(seed)
      let signer: Wallet
      try {
        signer = new Wallet(`0x${privateKey.toString('hex')}`)
      } finally {
        privateKey.fill(0)
      }
      if (signer.address.toLowerCase() !== internal.sourceAddress.toLowerCase()) {
        throw new Error('The unlocked seed does not match this Mayan route')
      }
      if (!isMayanAutomaticEvmNetworkId(internal.sourceAsset.networkId)) {
        throw new Error('Mayan EVM adapter received a non-EVM source')
      }
      const runtime = getDirectEvmSwapRuntime(internal.sourceAsset.networkId)
      return await this.#evmTransactions.runExclusive(
        runtime.networkId,
        signer.address,
        async () => {
          let durable = false
          return withEvmProvider(
            runtime.network,
            this.#transport,
            (publicProvider) =>
              runtime.withPrivateProvider(
                this.#transport,
                async (privateProvider) => {
                  const rebuilt = await buildMayanEvmSourcePayload(
                    internal.protocolQuote,
                    internal.sourceAsset,
                    internal.sourceAddress,
                    internal.destinationAddress
                  )
                  const payload = await validateEvmPayload(
                    publicProvider,
                    internal.protocolQuote,
                    internal.sourceAsset,
                    rebuilt
                  )
                  const protocol = mayanProtocolFor(internal.protocolQuote)
                  const deadline = new Date(
                    mayanQuoteDeadlineMs(internal.protocolQuote)
                  ).toISOString()
                  const sourceExpiresAt = new Date(
                    mayanEffectiveEvmSourceDeadlineMs(
                      internal.protocolQuote,
                      payload.transaction
                    )
                  ).toISOString()
                  const commitment = calculateMayanEvmPreparedCommitment({
                    providerId: this.providerId,
                    protocol,
                    sourceNetworkId: internal.sourceAsset.networkId,
                    destinationNetworkId: internal.destinationAsset.networkId,
                    sourceAddress: internal.sourceAddress,
                    destinationAddress: internal.destinationAddress,
                    fromAssetOptionId: internal.sourceAsset.optionId,
                    toAssetOptionId: internal.destinationAsset.optionId,
                    amountInAtomic: internal.protocolQuote.effectiveAmountIn64,
                    amountOutMinimumAtomic: parseDecimalUnits(
                      internal.publicQuote.amountOutMinimum,
                      internal.destinationAsset.decimals
                    ).toString(),
                    quoteDeadline: deadline,
                    protocolTarget: payload.protocolTarget,
                    transaction: payload.transaction
                  })
                  if (commitment !== internal.publicQuote.preparedCommitment) {
                    throw new Error('The Mayan route changed after review; quote again')
                  }
                  const authorization = payload.approvalSpender
                    ? await planExactErc20Authorization(publicProvider, {
                        tokenAddress: internal.sourceAsset.canonicalToken,
                        owner: internal.sourceAddress,
                        spender: payload.approvalSpender,
                        desiredAllowance: BigInt(
                          internal.protocolQuote.effectiveAmountIn64
                        )
                      })
                    : ({ intents: [] } as Pick<EvmAuthorizationPlan, 'intents'>)
                  const sourceGasLimit = mayanExecutionSourceGasLimit(
                    internal.publicQuote,
                    authorization
                  )
                  const signed = await signEvmCrossChainBatch({
                    runtime,
                    publicProvider,
                    privateProvider,
                    signer,
                    authorizations: authorization.intents,
                    sourceTransaction: payload.transaction,
                    sourceExpiresAt,
                    ...(internal.minimumPriorityFeePerGas !== undefined
                      ? {
                          minimumPriorityFeePerGas:
                            internal.minimumPriorityFeePerGas
                        }
                      : {}),
                    ...(sourceGasLimit !== undefined ? { sourceGasLimit } : {})
                  })
                  const now = new Date().toISOString()
                  const operation: UnifiedCrossChainSwapOperation = {
                    version: 2,
                    id: quoteId,
                    profileId: profile.id,
                    providerId: this.providerId,
                    protocol,
                    status: 'source-signed',
                    sourceNetworkId: internal.sourceAsset.networkId,
                    destinationNetworkId: internal.destinationAsset.networkId,
                    sourceAddress: internal.sourceAddress,
                    destinationAddress: internal.destinationAddress,
                    refundAddress: internal.sourceAddress,
                    fromAssetOptionId: internal.sourceAsset.optionId,
                    toAssetOptionId: internal.destinationAsset.optionId,
                    amountIn: internal.publicQuote.amountIn,
                    amountInAtomic: internal.protocolQuote.effectiveAmountIn64,
                    amountOutQuoted: internal.publicQuote.amountOut,
                    amountOutMinimum: internal.publicQuote.amountOutMinimum,
                    amountOutMinimumAtomic: parseDecimalUnits(
                      internal.publicQuote.amountOutMinimum,
                      internal.destinationAsset.decimals
                    ).toString(),
                    providerQuoteId: internal.protocolQuote.quoteId,
                    quoteDeadline: deadline,
                    preparedCommitment: commitment,
                    authorizationTransactions: signed.authorizationTransactions,
                    ...(signed.approvalCleanupTransactions.length > 0
                      ? {
                          approvalCleanupTransactions:
                            signed.approvalCleanupTransactions
                        }
                      : {}),
                    sourceTransaction: signed.sourceTransaction,
                    recovery: {
                      kind: 'mayan-explorer',
                      primaryId: signed.sourceTransaction.txHash,
                      ...(internal.orderHash
                        ? { secondaryId: internal.orderHash }
                        : {})
                    },
                    createdAt: now,
                    updatedAt: now
                  }
                  await this.#persistOperation(operation)
                  durable = true
                  const submitted = await submitSignedEvmCrossChainOperation({
                    operation,
                    runtime,
                    publicProvider,
                    privateProvider,
                    persist: (next) => this.#persistOperation(next),
                    validateSource: (transaction) =>
                      this.#validatePersistedSource(transaction, operation)
                  })
                  return {
                    txHash: submitted.sourceTransaction.txHash,
                    status:
                      submitted.status === 'source-confirmed'
                        ? ('confirmed' as const)
                        : ('submitted' as const),
                    explorerUrl: mayanTransactionExplorerUrl(
                      internal.sourceAsset.networkId,
                      submitted.sourceTransaction.txHash
                    ),
                    ...(submitted.sourceBlockNumber !== undefined
                      ? { blockNumber: submitted.sourceBlockNumber }
                      : {}),
                    ...(submitted.authorizationTransactions.find(
                      (entry) => entry.kind === 'reset'
                    )
                      ? {
                          resetTxHash: submitted.authorizationTransactions.find(
                            (entry) => entry.kind === 'reset'
                          )!.txHash
                        }
                      : {}),
                    ...(submitted.authorizationTransactions.find(
                      (entry) => entry.kind === 'approval'
                    )
                      ? {
                          approvalTxHash: submitted.authorizationTransactions.find(
                            (entry) => entry.kind === 'approval'
                          )!.txHash
                        }
                      : {})
                  }
                },
                { shouldRetryOperation: () => !durable }
              ),
            { shouldRetryOperation: () => !durable }
          )
        }
      )
    } finally {
      seed.fill(0)
      entropy?.fill(0)
    }
  }

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlementTracker.history(profile, this.providerId)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  #validatePersistedSource(
    transaction: Transaction,
    operation: UnifiedCrossChainSwapOperation
  ): void {
    const parsed = MAYAN_FORWARDER.parseTransaction({
      data: transaction.data,
      value: transaction.value
    })
    if (
      !parsed ||
      ![
        'forwardERC20',
        'forwardEth',
        'swapAndForwardERC20',
        'swapAndForwardEth'
      ].includes(parsed.name)
    ) {
      throw new Error('Persisted Mayan source calls an unexpected contract method')
    }
    const protocolIndex =
      parsed.name === 'forwardEth'
        ? 0
        : parsed.name === 'forwardERC20'
          ? 3
          : parsed.name === 'swapAndForwardEth'
            ? 5
            : 7
    const target = getAddress(String(parsed.args[protocolIndex]))
    const commitment = calculateMayanEvmPreparedCommitment({
      providerId: operation.providerId,
      protocol: operation.protocol,
      sourceNetworkId: operation.sourceNetworkId,
      destinationNetworkId: operation.destinationNetworkId,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      fromAssetOptionId: operation.fromAssetOptionId,
      toAssetOptionId: operation.toAssetOptionId,
      amountInAtomic: operation.amountInAtomic,
      amountOutMinimumAtomic: operation.amountOutMinimumAtomic,
      quoteDeadline: operation.quoteDeadline,
      protocolTarget: target,
      transaction
    })
    if (commitment !== operation.preparedCommitment) {
      throw new Error('Persisted Mayan transaction does not match its commitment')
    }
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (await this.#store.getCrossChainOperations(profile.id)).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 && operation.providerId === this.providerId
    )
    for (const operation of operations) {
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
        // Recovery is intentionally opportunistic. The signed bytes and route
        // identity remain durable for the next poll when an RPC is unavailable.
      }
    }
  }

  async #recoverOperation(
    initial: UnifiedCrossChainSwapOperation
  ): Promise<void> {
    if (!isMayanAutomaticEvmNetworkId(initial.sourceNetworkId)) return
    let operation = normalizeMayanEvmSourceExpiry(initial)
    if (operation !== initial) {
      operation = { ...operation, updatedAt: new Date().toISOString() }
      await this.#persistOperation(operation)
    }
    const runtime = getDirectEvmSwapRuntime(initial.sourceNetworkId)
    let current = await withEvmProvider(
      runtime.network,
      this.#transport,
      (publicProvider) =>
        runtime.withPrivateProvider(this.#transport, async (privateProvider) => {
          const target = this.#protocolTargetFromPersistedSource(operation)
          await assertForwarderProtocol(publicProvider, target)
          const reconciled = await submitSignedEvmCrossChainOperation({
            operation,
            runtime,
            publicProvider,
            privateProvider,
            persist: (next) => this.#persistOperation(next),
            validateSource: (transaction) =>
              this.#validatePersistedSource(transaction, operation)
          })
          if (reconciled.status === 'source-submitted') {
            const receipt = await publicProvider
              .getTransactionReceipt(reconciled.sourceTransaction.txHash)
              .catch(() => null)
            if (receipt) {
              const next: UnifiedCrossChainSwapOperation = {
                ...reconciled,
                status: receipt.status === 1 ? 'settling' : 'failed',
                sourceBlockNumber: receipt.blockNumber,
                statusMessage:
                  receipt.status === 1
                    ? 'Source confirmed; Mayan settlement is in progress'
                    : 'The Mayan source transaction reverted',
                updatedAt: new Date().toISOString()
              }
              await this.#persistOperation(next)
              return next
            }
          }
          if (reconciled.status === 'source-confirmed') {
            const next: UnifiedCrossChainSwapOperation = {
              ...reconciled,
              status: 'settling',
              statusMessage: 'Source confirmed; Mayan settlement is in progress',
              updatedAt: new Date().toISOString()
            }
            await this.#persistOperation(next)
            return next
          }
          return reconciled
        })
    )
    if (
      current.status !== 'settling' &&
      current.status !== 'refund-pending'
    ) {
      return
    }
    await this.#settlementTracker.track(current, {
      sourceProtocolTarget: this.#protocolTargetFromPersistedSource(current)
    })
  }

  #protocolTargetFromPersistedSource(
    operation: UnifiedCrossChainSwapOperation
  ): string {
    const source = Transaction.from(operation.sourceTransaction.rawTransaction)
    const parsed = MAYAN_FORWARDER.parseTransaction({
      data: source.data,
      value: source.value
    })
    if (
      !parsed ||
      ![
        'forwardERC20',
        'forwardEth',
        'swapAndForwardERC20',
        'swapAndForwardEth'
      ].includes(parsed.name)
    ) {
      throw new Error('Persisted Mayan source method is invalid')
    }
    const protocolIndex =
      parsed.name === 'forwardEth'
        ? 0
        : parsed.name === 'forwardERC20'
          ? 3
          : parsed.name === 'swapAndForwardEth'
            ? 5
            : 7
    return getAddress(String(parsed.args[protocolIndex]))
  }

  async #persistOperation(
    operation: UnifiedCrossChainSwapOperation
  ): Promise<void> {
    await this.#settlementTracker.persist(operation)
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

export function createMayanAutomaticEvmRouteAdapters(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator,
  transactionService?: TransactionService
): readonly MayanAutomaticEvmRouteAdapter[] {
  return POLICIES.map(
    (policy) =>
      new MayanAutomaticEvmRouteAdapter(
        policy,
        transport,
        store,
        evmTransactions,
        transactionService
      )
  )
}
