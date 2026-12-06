import { randomUUID } from 'node:crypto'

import {
  formatUnits,
  getAddress,
  Interface,
  isError,
  Transaction,
  Wallet,
  type JsonRpcProvider,
  type TransactionReceipt,
  type TransactionRequest
} from 'ethers'

import type {
  EvmWalletNetworkId,
  EthereumSwapExecutionCheckpoint,
  SwapCapabilities,
  SwapExecutionTransactionKind,
  SwapHistoryItem,
  SwapProviderId,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  SwapAssetOptionId,
  WalletPublicProfile
} from '../../shared/wallet'
import type { DirectEvmSwapRecovery } from './swapService'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { deriveEvmPrivateKey } from '../wallet/derivation'
import { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import {
  isRetryableEvmProviderError,
  withEvmProvider,
  type EvmRpcOperationOptions
} from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type {
  EvmNativeSymbol,
  EvmNetworkConfig
} from '../wallet/evmNetworks'
import { getEvmFeePreviewWarning } from '../wallet/evmNetworks'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { resolveEvmSwapAsset } from './evmSwapConfig'
import {
  ETHEREUM_SWAP_DEPLOYMENT,
  getEthereumSwapAsset,
  type EthereumSwapAsset
} from './ethereumSwapConfig'
import type {
  EthereumSwapProviderId,
  EthereumSwapVenueAdapter,
  EthereumVenueQuote,
  PreparedEthereumSwap
} from './ethereumSwapTypes'
import {
  calculateDirectEvmRouteCommitment,
  calculatePreparedSwapCommitment
} from './ethereumSwapUtils'
import {
  estimateRollupAdditionalFees,
  isRollupFeeNetwork,
  type RollupAdditionalFeeEstimate,
  type RollupFeeTransaction
} from './rollupFeeEstimator'
import { EthereumUniswapAdapter } from './ethereumUniswapAdapter'
import {
  expectedEvmGasPrice,
  maximumEvmGasPrice
} from './evmGasPricing'
import {
  cancelProtectedTransaction,
  getProtectedTransaction,
  getProtectedPendingNonce,
  MEV_BLOCKER_FULL_PRIVACY_ENDPOINT,
  submitProtectedRawTransaction,
  withMevBlockerProvider
} from './mevBlocker'
import {
  approvalSimulationSucceeded,
  shouldResetExactApproval
} from './uniswapApproval'
import {
  applySlippage,
  formatSwapRate,
  suggestAutoSlippageBasisPoints
} from './uniswapV3Math'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS,
  splitProportionalFeeAtomic
} from '../../shared/arxFees'

const TRANSACTION_TIMEOUT_MS = 180_000
const RESET_APPROVAL_GAS_FALLBACK = 55_000n
const EXACT_APPROVAL_GAS_FALLBACK = 65_000n
const UNFUNDED_NATIVE_SWAP_GAS_FALLBACK = 850_000n
const SWAP_GAS_MARGIN_NUMERATOR = 125n
const SWAP_GAS_MARGIN_DENOMINATOR = 100n
const CANCELLATION_FEE_NUMERATOR = 1_125n
const CANCELLATION_FEE_DENOMINATOR = 1_000n

const ERC20_INTERFACE = new Interface([
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])
const WRAPPED_NATIVE_INTERFACE = new Interface([
  'event Withdrawal(address indexed src,uint256 wad)'
])
const UNISWAP_V4_POOL_MANAGER_INTERFACE = new Interface([
  'event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)'
])

interface InternalEthereumQuote {
  readonly publicQuote: SwapQuote
  readonly owner: string
  readonly venueQuote: EthereumVenueQuote
  readonly amountOutMinimum: bigint
}

interface ConfirmedTransaction {
  readonly hash: string
  readonly receipt: TransactionReceipt
}

export interface ReviewedSwapTransactionLimit {
  readonly gasLimit: bigint
  readonly maximumFeeWei: bigint
}

interface CancellationResolution {
  readonly checkpoint: EthereumSwapExecutionCheckpoint
  readonly originalReceipt?: TransactionReceipt
  readonly cancellationReceipt?: TransactionReceipt
  readonly pending: boolean
}

export interface EthereumSwapProviderAccess {
  withPublic<T>(
    operation: (provider: JsonRpcProvider) => Promise<T>,
    options?: EvmRpcOperationOptions
  ): Promise<T>
  withPrivate<T>(
    operation: (provider: JsonRpcProvider) => Promise<T>,
    options?: EvmRpcOperationOptions
  ): Promise<T>
}

export interface DirectEvmSwapRuntime {
  readonly networkId: EvmWalletNetworkId
  readonly chainId: number
  readonly network: EvmNetworkConfig
  readonly nativeSymbol: EvmNativeSymbol
  readonly displayName: string
  readonly defaultProviderId: EthereumSwapProviderId
  readonly quoteTtlMs: number
  readonly transactionDeadlineSeconds: number
  readonly getAsset: (
    optionId: SwapAssetOptionId
  ) => EthereumSwapAsset | undefined
  readonly executionProtection: NonNullable<SwapQuote['executionProtection']>
  readonly durationFallback: { readonly minimum: number; readonly maximum: number }
  readonly minimumBlockSeconds: number
  readonly maximumBlockSeconds: number
  readonly transactionEnvelope: 'auto' | 'legacy'
  readonly withPrivateProvider: <T>(
    transport: NetworkTransport,
    operation: (provider: JsonRpcProvider) => Promise<T>,
    options?: EvmRpcOperationOptions
  ) => Promise<T>
  readonly getPendingNonce: (
    provider: JsonRpcProvider,
    owner: string
  ) => Promise<number>
  readonly submitRawTransaction: (
    provider: JsonRpcProvider,
    rawTransaction: string
  ) => Promise<string>
  readonly isTransactionKnown: (
    provider: JsonRpcProvider,
    signed: Transaction
  ) => Promise<boolean>
  readonly cancelRelayTransaction?: (
    provider: JsonRpcProvider,
    transactionHash: string
  ) => Promise<void>
}

export const ETHEREUM_DIRECT_SWAP_RUNTIME: DirectEvmSwapRuntime =
  Object.freeze({
    networkId: 'ethereum',
    chainId: ETHEREUM_SWAP_DEPLOYMENT.chainId,
    network: EVM_NETWORKS.ethereum,
    nativeSymbol: 'ETH',
    displayName: 'Ethereum',
    defaultProviderId: 'uniswap',
    quoteTtlMs: ETHEREUM_SWAP_DEPLOYMENT.quoteTtlMs,
    transactionDeadlineSeconds:
      ETHEREUM_SWAP_DEPLOYMENT.transactionDeadlineSeconds,
    getAsset: getEthereumSwapAsset,
    executionProtection: Object.freeze({
      mode: 'mev-blocker-fullprivacy',
      label: 'MEV Blocker full privacy',
      failClosed: true
    }),
    durationFallback: { minimum: 12, maximum: 30 },
    minimumBlockSeconds: 8,
    maximumBlockSeconds: 30,
    transactionEnvelope: 'auto',
    withPrivateProvider: withMevBlockerProvider,
    getPendingNonce: getProtectedPendingNonce,
    submitRawTransaction: submitProtectedRawTransaction,
    isTransactionKnown: getProtectedTransaction,
    cancelRelayTransaction: cancelProtectedTransaction
  })

function maximum(...values: readonly (bigint | null)[]): bigint {
  return values.reduce<bigint>(
    (current, value) =>
      value !== null && value > current ? value : current,
    0n
  )
}

function bumpedCancellationFee(value: bigint): bigint {
  const bumped =
    (value * CANCELLATION_FEE_NUMERATOR + CANCELLATION_FEE_DENOMINATOR - 1n) /
    CANCELLATION_FEE_DENOMINATOR
  return bumped > value ? bumped : value + 1n
}

function applySwapReviewMargin(value: bigint): bigint {
  return (
    (value * SWAP_GAS_MARGIN_NUMERATOR +
      SWAP_GAS_MARGIN_DENOMINATOR - 1n) /
    SWAP_GAS_MARGIN_DENOMINATOR
  )
}

const TOKEN_INPUT_SWAP_GAS_OVERHEAD: Readonly<
  Record<EthereumSwapProviderId, bigint>
> = Object.freeze({
  // The venue quote covers pool execution. Token-input Universal Router
  // execution additionally carries Permit2 authorization plus ARX's output
  // fee payout. The measured BSC USDT -> BUSD envelope adds 87,670 gas.
  uniswap: 125_000n,
  // PancakeSwap's QuoterV2 estimate omits the router multicall and
  // sweepTokenWithFee/unwrap payout. The measured BSC envelope adds 24,932.
  pancakeswap: 75_000n
})

export function reviewedQuotedSwapGasLimit(
  quotedGasEstimate: bigint,
  inputIsNative: boolean,
  providerId: EthereumSwapProviderId
): bigint {
  return reviewedSwapGasLimit(
    preparedQuotedSwapGasEstimate(
      quotedGasEstimate,
      inputIsNative,
      providerId
    ),
    1n
  )
}

function preparedQuotedSwapGasEstimate(
  quotedGasEstimate: bigint,
  inputIsNative: boolean,
  providerId: EthereumSwapProviderId
): bigint {
  return (
    quotedGasEstimate +
    (inputIsNative ? 0n : TOKEN_INPUT_SWAP_GAS_OVERHEAD[providerId])
  )
}

export function reviewedSwapFeePerGas(feePerGas: bigint): bigint {
  if (feePerGas <= 0n) {
    throw new Error('The swap fee estimate is invalid')
  }
  return applySwapReviewMargin(feePerGas)
}

export function reviewedSwapGasLimit(
  estimatedGas: bigint,
  feePerGas: bigint,
  reviewedLimit?: ReviewedSwapTransactionLimit
): bigint {
  if (estimatedGas <= 0n || feePerGas <= 0n) {
    throw new Error('The swap gas estimate or fee is invalid')
  }
  const gasLimit = applySwapReviewMargin(estimatedGas)
  if (
    reviewedLimit &&
    (gasLimit > reviewedLimit.gasLimit ||
      gasLimit * feePerGas > reviewedLimit.maximumFeeWei)
  ) {
    throw new Error('The transaction exceeds the reviewed swap gas or fee limit')
  }
  return gasLimit
}

function isInsufficientFundsEstimateError(error: unknown): boolean {
  const pending: unknown[] = [error]
  const seen = new Set<unknown>()
  const messagePattern =
    /(?:insufficient (?:funds|balance)|funds for gas \* price \+ value|exceeds account balance)/iu

  for (let inspected = 0; pending.length > 0 && inspected < 16; inspected += 1) {
    const current = pending.shift()
    if (typeof current === 'string') {
      if (messagePattern.test(current)) return true
      continue
    }
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    if (Reflect.get(current, 'code') === 'INSUFFICIENT_FUNDS') return true
    for (const field of ['message', 'shortMessage', 'reason'] as const) {
      const message = Reflect.get(current, field)
      if (typeof message === 'string' && messagePattern.test(message)) {
        return true
      }
    }
    for (const field of ['cause', 'error', 'info', 'payload'] as const) {
      const nested = Reflect.get(current, field)
      if (nested !== undefined) pending.push(nested)
    }
  }
  return false
}

async function estimateNativeSwapGas(
  provider: Pick<JsonRpcProvider, 'estimateGas' | 'getBalance'>,
  owner: string,
  transaction: {
    readonly to: string
    readonly data: string
    readonly value: bigint
  },
  quotedGasEstimate: bigint
): Promise<{ readonly gas: bigint; readonly fallback: boolean }> {
  try {
    return {
      gas: await provider.estimateGas({
        from: owner,
        to: transaction.to,
        data: transaction.data,
        value: transaction.value
      }),
      fallback: false
    }
  } catch (error) {
    if (!isInsufficientFundsEstimateError(error)) {
      // Several public EVM RPCs collapse an unfunded eth_estimateGas failure
      // into CALL_EXCEPTION / "missing revert data". Confirm the wallet is in
      // fact unable to fund the native value before using the quote-only gas
      // fallback; a funded-wallet router revert must still fail closed.
      const balance = await provider.getBalance(owner).catch(() => undefined)
      if (balance === undefined || balance > transaction.value) throw error
    }
    // Quote and calldata construction must not depend on the wallet already
    // holding the requested native input. Execution independently re-estimates
    // the exact transaction and checks funds before signing.
    return {
      gas:
        quotedGasEstimate > UNFUNDED_NATIVE_SWAP_GAS_FALLBACK
          ? quotedGasEstimate
          : UNFUNDED_NATIVE_SWAP_GAS_FALLBACK,
      fallback: true
    }
  }
}

export async function shouldRetryUncommittedSwapProvider(
  error: unknown,
  canRetry: () => boolean | Promise<boolean>
): Promise<boolean> {
  if (!isRetryableEvmProviderError(error)) return false
  return canRetry()
}

function freshnessProtectionForProvider(
  _providerId: EthereumSwapProviderId
): NonNullable<SwapQuote['freshnessProtection']> {
  return {
    mode: 'onchain-deadline',
    label: 'Hard on-chain deadline',
    onchainDeadline: true
  }
}

function assertReceiptHash(
  receipt: TransactionReceipt,
  expectedHash: string
): void {
  if (receipt.hash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error('Submission RPC returned a receipt for the wrong transaction')
  }
}

function scaleDuration(
  duration: { minimum: number; maximum: number },
  transactionCount: number
): { minimum: number; maximum: number } {
  return {
    minimum: duration.minimum * transactionCount,
    maximum: duration.maximum * transactionCount
  }
}

function swapFeeCoverage(
  runtime: DirectEvmSwapRuntime,
  rollupFees?: RollupAdditionalFeeEstimate,
  unfundedNativeSwapGasFallback = false
): {
  readonly complete: boolean
  readonly warning?: string
} {
  let coverage: { readonly complete: boolean; readonly warning?: string }
  if (
    runtime.network.fees.accounting === 'arbitrum-provider-composite' ||
    runtime.network.fees.accounting === 'op-stack-l1-data'
  ) {
    coverage = rollupFees
      ? { complete: true }
      : {
          complete: false,
          warning:
            'This estimate excludes the rollup parent-chain fee; the final charged network fee can be higher.'
        }
  } else {
    const warning = getEvmFeePreviewWarning(runtime.network)
    coverage = {
      complete:
        runtime.network.fees.previewCoverage === 'maximum-total',
      ...(warning ? { warning } : {})
    }
  }

  if (!unfundedNativeSwapGasFallback) return coverage
  const unfundedWarning =
    'The source wallet is not funded for this amount, so swap gas uses a conservative preview and will be re-estimated before signing.'
  return {
    complete: false,
    warning: coverage.warning
      ? `${unfundedWarning} ${coverage.warning}`
      : unfundedWarning
  }
}

function adapterForProvider(
  adapters: ReadonlyMap<EthereumSwapProviderId, EthereumSwapVenueAdapter>,
  providerId: SwapProviderId | undefined,
  runtime: DirectEvmSwapRuntime
): EthereumSwapVenueAdapter {
  const admitted = providerId ?? runtime.defaultProviderId
  const adapter = adapters.get(admitted as EthereumSwapProviderId)
  if (!adapter) {
    throw new Error(
      `The selected ${runtime.displayName} swap adapter is unavailable`
    )
  }
  return adapter
}

function assertSlippage(request: SwapQuoteRequest): void {
  if (
    !['auto', 'custom'].includes(request.slippage.mode) ||
    !Number.isInteger(request.slippage.basisPoints) ||
    request.slippage.basisPoints < 1 ||
    request.slippage.basisPoints > 5_000
  ) {
    throw new Error('Slippage must be between 0.01% and 50%')
  }
}

async function readUint(
  provider: JsonRpcProvider,
  to: string,
  functionName: string,
  args: readonly unknown[]
): Promise<bigint> {
  const data = ERC20_INTERFACE.encodeFunctionData(functionName, args)
  const response = await provider.call({ to, data })
  return ERC20_INTERFACE.decodeFunctionResult(functionName, response)[0] as bigint
}

export function assertEthereumCheckpointTransactionIntent(
  checkpoint: EthereumSwapExecutionCheckpoint,
  kind: SwapExecutionTransactionKind,
  signed: Transaction
): void {
  return assertDirectEvmCheckpointTransactionIntent(
    checkpoint,
    kind,
    signed,
    ETHEREUM_DIRECT_SWAP_RUNTIME
  )
}

export function assertDirectEvmCheckpointTransactionIntent(
  checkpoint: EthereumSwapExecutionCheckpoint,
  kind: SwapExecutionTransactionKind,
  signed: Transaction,
  runtime: DirectEvmSwapRuntime
): void {
  if (
    !signed.hash ||
    signed.from?.toLowerCase() !== checkpoint.owner.toLowerCase() ||
    signed.chainId !== BigInt(runtime.chainId) ||
    checkpoint.networkId !== runtime.networkId
  ) {
    throw new Error('A persisted swap transaction has the wrong signer or chain')
  }
  const input = runtime.getAsset(checkpoint.fromAssetOptionId)
  const output = runtime.getAsset(checkpoint.toAssetOptionId)
  if (!input || !output) {
    throw new Error(
      `A persisted ${runtime.displayName} swap references unsupported assets`
    )
  }
  const amountIn = parseDecimalUnits(checkpoint.amountIn, input.decimals)
  const minimumOut = parseDecimalUnits(
    checkpoint.amountOutMinimum,
    output.decimals
  )
  const expectedCommitment = calculatePreparedSwapCommitment({
    chainId: runtime.chainId,
    providerId: checkpoint.providerId,
    deploymentId: checkpoint.prepared.deploymentId,
    owner: checkpoint.owner,
    inputToken: checkpoint.prepared.inputToken,
    outputToken: checkpoint.prepared.outputToken,
    amountIn,
    amountOutMinimum: minimumOut,
    transactionTo: checkpoint.prepared.transactionTo,
    transactionData: checkpoint.prepared.transactionData,
    transactionValue: BigInt(checkpoint.prepared.transactionValue),
    quoteBlock: checkpoint.prepared.quoteBlock,
    ...(checkpoint.prepared.codeAttestation
      ? { codeAttestation: checkpoint.prepared.codeAttestation }
      : {}),
    deadline: checkpoint.prepared.deadline,
    expiresAt: checkpoint.prepared.expiresAt
  })
  if (expectedCommitment.toLowerCase() !== checkpoint.prepared.commitment.toLowerCase()) {
    throw new Error(
      `A persisted ${runtime.displayName} prepared-swap commitment is invalid`
    )
  }

  if (kind === 'reset' || kind === 'revoke' || kind === 'approval') {
    if (input.native || !checkpoint.prepared.approvalSpender) {
      throw new Error('A native swap cannot contain an ERC-20 approval')
    }
    const expectedData = ERC20_INTERFACE.encodeFunctionData('approve', [
      checkpoint.prepared.approvalSpender,
      kind === 'approval' ? amountIn : 0n
    ])
    if (
      signed.to?.toLowerCase() !== input.address.toLowerCase() ||
      signed.value !== 0n ||
      signed.data.toLowerCase() !== expectedData.toLowerCase()
    ) {
      throw new Error('A persisted exact approval does not match its checkpoint')
    }
    return
  }

  if (kind === 'cancel') {
    const swapCheckpoint = checkpoint.transactions.swap
    if (!swapCheckpoint) {
      throw new Error('A swap cancellation has no original transaction')
    }
    const original = Transaction.from(swapCheckpoint.rawTransaction)
    const legacyFeeRaised =
      original.gasPrice !== null &&
      signed.gasPrice !== null &&
      signed.gasPrice > original.gasPrice
    const dynamicFeeRaised =
      original.maxFeePerGas !== null &&
      original.maxPriorityFeePerGas !== null &&
      signed.maxFeePerGas !== null &&
      signed.maxPriorityFeePerGas !== null &&
      signed.maxFeePerGas > original.maxFeePerGas &&
      signed.maxPriorityFeePerGas > original.maxPriorityFeePerGas
    if (
      signed.nonce !== original.nonce ||
      signed.to?.toLowerCase() !== checkpoint.owner.toLowerCase() ||
      signed.value !== 0n ||
      signed.data !== '0x' ||
      signed.gasLimit !== 21_000n ||
      (!legacyFeeRaised && !dynamicFeeRaised)
    ) {
      throw new Error('A persisted cancellation is not a safe same-nonce replacement')
    }
    return
  }

  if (
    signed.to?.toLowerCase() !== checkpoint.prepared.transactionTo.toLowerCase() ||
    signed.value !== BigInt(checkpoint.prepared.transactionValue) ||
    signed.data.toLowerCase() !== checkpoint.prepared.transactionData.toLowerCase()
  ) {
    throw new Error('A persisted swap does not match its commitment')
  }
}

export class EthereumSwapService {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #adapters: ReadonlyMap<
    EthereumSwapProviderId,
    EthereumSwapVenueAdapter
  >
  readonly #quotes = new Map<string, InternalEthereumQuote>()
  readonly #evmTransactions: EvmTransactionCoordinator
  readonly #providers: EthereumSwapProviderAccess
  readonly #runtime: DirectEvmSwapRuntime
  readonly #dynamicAssets = new Map<SwapAssetOptionId, EthereumSwapAsset>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    adapters: readonly EthereumSwapVenueAdapter[] = [
      new EthereumUniswapAdapter()
    ],
    evmTransactions = new EvmTransactionCoordinator(),
    providers?: EthereumSwapProviderAccess,
    runtime: DirectEvmSwapRuntime = ETHEREUM_DIRECT_SWAP_RUNTIME
  ) {
    this.#transport = transport
    this.#store = store
    this.#adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]))
    this.#evmTransactions = evmTransactions
    const staticRuntime = runtime
    this.#runtime = Object.freeze({
      ...staticRuntime,
      getAsset: (optionId: SwapAssetOptionId) =>
        this.#dynamicAssets.get(optionId) ?? staticRuntime.getAsset(optionId)
    })
    this.#providers =
      providers ??
      {
        withPublic: (operation, options) =>
          withEvmProvider(runtime.network, transport, operation, options),
        withPrivate: (operation, options) =>
          runtime.withPrivateProvider(transport, operation, options)
      }
  }

  getCapabilities(): SwapCapabilities {
    return {
      localSettingsConnected: true,
      quoteRoutingConnected: true,
      supportedNetworkIds: [this.#runtime.networkId],
      supportedProviderIds: [...this.#adapters.keys()],
      providersByNetwork: {
        [this.#runtime.networkId]: [...this.#adapters.keys()]
      }
    }
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    assertSlippage(request)
    await this.#hydrateCustomAssets(profile)
    const fromAsset = this.#runtime.getAsset(request.fromAssetOptionId)
    const toAsset = this.#runtime.getAsset(request.toAssetOptionId)
    if (!fromAsset || !toAsset) {
      throw new Error(
        `Select two ${this.#runtime.displayName} assets for this provider`
      )
    }
    const adapter = adapterForProvider(
      this.#adapters,
      request.providerId,
      this.#runtime
    )
    if (!adapter.supports(fromAsset, toAsset)) {
      const providerName =
        adapter.id === 'pancakeswap' ? 'PancakeSwap V3' : 'Uniswap'
      throw new Error(`${providerName} does not support this pair`)
    }
    const requiredRouteCommitment = request.routeCommitment?.toLowerCase()
    if (
      requiredRouteCommitment !== undefined &&
      !/^0x[a-f0-9]{64}$/u.test(requiredRouteCommitment)
    ) {
      throw new Error('The reviewed direct route commitment is invalid')
    }
    if (requiredRouteCommitment && adapter.id !== 'uniswap') {
      throw new Error('Reviewed route selection is available for Uniswap only')
    }
    const amountIn = parseDecimalUnits(request.amount, fromAsset.decimals)

    return this.#providers.withPublic(async (provider) => {
      const venueQuote = requiredRouteCommitment
        ? await adapter.quoteExactInput(
            provider,
            fromAsset,
            toAsset,
            amountIn,
            (identity) => {
              const effectiveSlippageBasisPoints =
                request.slippage.mode === 'auto'
                  ? suggestAutoSlippageBasisPoints({
                      fromSymbol: fromAsset.symbol,
                      toSymbol: toAsset.symbol,
                      hopCount: identity.publicRoute.length
                    })
                  : request.slippage.basisPoints
              return (
                calculateDirectEvmRouteCommitment({
                  providerId: identity.providerId,
                  chainId: this.#runtime.chainId,
                  fromAssetOptionId: fromAsset.optionId,
                  toAssetOptionId: toAsset.optionId,
                  protocolVersion: identity.protocolVersion,
                  route: identity.publicRoute,
                  providerFeeBasisPoints:
                    identity.protocolFeeBasisPoints,
                  arxFee: {
                    basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
                    chargedOn: 'output',
                    treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
                  },
                  effectiveSlippageBasisPoints,
                  executionProtection: this.#runtime.executionProtection,
                  freshnessProtection: freshnessProtectionForProvider(
                    identity.providerId
                  )
                }) === requiredRouteCommitment
              )
            }
          )
        : await adapter.quoteExactInput(
            provider,
            fromAsset,
            toAsset,
            amountIn
          )
      const autoSuggestedSlippageBasisPoints = suggestAutoSlippageBasisPoints({
        fromSymbol: fromAsset.symbol,
        toSymbol: toAsset.symbol,
        hopCount: venueQuote.publicRoute.length
      })
      const effectiveSlippageBasisPoints =
        request.slippage.mode === 'auto'
          ? autoSuggestedSlippageBasisPoints
          : request.slippage.basisPoints
      const amountOutMinimum = applySlippage(
        venueQuote.amountOut,
        effectiveSlippageBasisPoints
      )
      if (amountOutMinimum <= 0n) {
        throw new Error('The amount is too small after slippage protection')
      }
      const quotedOutput = splitProportionalFeeAtomic(
        venueQuote.amountOut,
        ARX_SWAP_FEE_BASIS_POINTS
      )
      const minimumOutput = splitProportionalFeeAtomic(
        amountOutMinimum,
        ARX_SWAP_FEE_BASIS_POINTS
      )

      const owner = getAddress(profile.evmAddress)
      const allowance = venueQuote.approvalSpender
        ? await this.#getAllowance(
            provider,
            fromAsset.address,
            owner,
            venueQuote.approvalSpender
          )
        : amountIn
      const approvalRequired = !fromAsset.native && allowance !== amountIn
      let resetRequired = false
      let resetGasEstimate: bigint | undefined
      let approvalGasEstimate: bigint | undefined
      let resetGas: bigint | undefined
      let approvalGas: bigint | undefined
      if (approvalRequired && venueQuote.approvalSpender) {
        const directApprovalSupported =
          allowance === 0n ||
          (await this.#supportsDirectExactApproval(
            provider,
            fromAsset.address,
            owner,
            venueQuote.approvalSpender,
            amountIn
          ))
        resetRequired = shouldResetExactApproval({
          currentAllowance: allowance,
          desiredAllowance: amountIn,
          directApprovalSupported
        })
        if (resetRequired) {
          resetGasEstimate = await this.#estimateApprovalGas(
            provider,
            fromAsset.address,
            owner,
            venueQuote.approvalSpender,
            0n,
            RESET_APPROVAL_GAS_FALLBACK
          )
          resetGas = reviewedSwapGasLimit(resetGasEstimate, 1n)
          approvalGasEstimate = EXACT_APPROVAL_GAS_FALLBACK
          approvalGas = reviewedSwapGasLimit(approvalGasEstimate, 1n)
        } else {
          approvalGasEstimate = await this.#estimateApprovalGas(
            provider,
            fromAsset.address,
            owner,
            venueQuote.approvalSpender,
            amountIn,
            EXACT_APPROVAL_GAS_FALLBACK
          )
          approvalGas = reviewedSwapGasLimit(approvalGasEstimate, 1n)
        }
      }

      const feeDeadline =
        Math.floor(Date.now() / 1_000) +
        this.#runtime.transactionDeadlineSeconds
      const rollupNetwork = isRollupFeeNetwork(this.#runtime.networkId)
      const feeEstimateTransaction =
        fromAsset.native || rollupNetwork
          ? await adapter.buildFeeEstimateTransaction({
              provider,
              owner,
              quote: venueQuote,
              amountOutMinimum,
              deadline: feeDeadline
            })
          : undefined
      const [feeData, baseDuration, nativeSwapGas] = await Promise.all([
        provider.getFeeData(),
        this.#estimateDuration(provider),
        fromAsset.native && feeEstimateTransaction
          ? estimateNativeSwapGas(
              provider,
              owner,
              feeEstimateTransaction,
              venueQuote.swapGasEstimate
            )
          : Promise.resolve(undefined)
      ])
      const expectedGasPrice = expectedEvmGasPrice(
        feeData,
        this.#runtime.transactionEnvelope
      )
      const maximumGasPrice = maximumEvmGasPrice(feeData)
      const gasPrice = maximumGasPrice
        ? reviewedSwapFeePerGas(maximumGasPrice)
        : undefined
      const swapGasEstimate = nativeSwapGas
        ? nativeSwapGas.gas
        : preparedQuotedSwapGasEstimate(
            venueQuote.swapGasEstimate,
            fromAsset.native,
            venueQuote.providerId
          )
      const swapGas = nativeSwapGas
        ? reviewedSwapGasLimit(nativeSwapGas.gas, 1n)
        : reviewedQuotedSwapGasLimit(
            venueQuote.swapGasEstimate,
            fromAsset.native,
            venueQuote.providerId
          )
      const totalGas = (resetGas ?? 0n) + (approvalGas ?? 0n) + swapGas
      const expectedTotalGas =
        (resetGasEstimate ?? 0n) +
        (approvalGasEstimate ?? 0n) +
        swapGasEstimate
      const conditionalRecoveryGas =
        !fromAsset.native && venueQuote.approvalSpender
          ? reviewedSwapGasLimit(RESET_APPROVAL_GAS_FALLBACK, 1n)
          : 0n
      const maximumRequiredGas = totalGas + conditionalRecoveryGas
      const transactionCount =
        1 + (resetRequired ? 1 : 0) + (approvalRequired ? 1 : 0)
      let rollupFees: RollupAdditionalFeeEstimate | undefined
      if (rollupNetwork && feeEstimateTransaction) {
        const rollupTransactions: RollupFeeTransaction[] = []
        if (venueQuote.approvalSpender && resetGas) {
          rollupTransactions.push({
            to: fromAsset.address,
            data: ERC20_INTERFACE.encodeFunctionData('approve', [
              venueQuote.approvalSpender,
              0n
            ]),
            value: 0n,
            gasLimit: resetGas
          })
        }
        if (venueQuote.approvalSpender && approvalGas) {
          rollupTransactions.push({
            to: fromAsset.address,
            data: ERC20_INTERFACE.encodeFunctionData('approve', [
              venueQuote.approvalSpender,
              amountIn
            ]),
            value: 0n,
            gasLimit: approvalGas
          })
        }
        rollupTransactions.push({
          to: String(feeEstimateTransaction.to),
          data: String(feeEstimateTransaction.data),
          value: feeEstimateTransaction.value,
          gasLimit: swapGas
        })
        rollupFees = await estimateRollupAdditionalFees({
          provider,
          networkId: this.#runtime.networkId,
          chainId: this.#runtime.chainId,
          owner,
          transactions: rollupTransactions,
          feeData
        })
      }
      const feeCoverage = swapFeeCoverage(
        this.#runtime,
        rollupFees,
        nativeSwapGas?.fallback ?? false
      )
      const expectedExecutionFeeWei =
        expectedGasPrice && !nativeSwapGas?.fallback
          ? expectedTotalGas * expectedGasPrice
          : undefined
      const executionFeeWei = gasPrice ? totalGas * gasPrice : undefined
      const networkFeeWei =
        expectedExecutionFeeWei === undefined
          ? undefined
          : expectedExecutionFeeWei +
            (rollupFees?.totalAdditionalFeeWei ?? 0n)
      const totalFeeWei =
        executionFeeWei === undefined
          ? undefined
          : maximumRequiredGas * gasPrice! +
            (rollupFees?.totalAdditionalFeeWei ?? 0n)
      const quoteId = randomUUID()
      const expiresAt = new Date(
        Date.now() + this.#runtime.quoteTtlMs
      ).toISOString()
      const publicQuote: SwapQuote = {
        id: quoteId,
        providerId: venueQuote.providerId,
        networkId: this.#runtime.networkId,
        chainId: this.#runtime.chainId,
        fromAssetOptionId: fromAsset.optionId,
        toAssetOptionId: toAsset.optionId,
        amountIn: formatUnits(amountIn, fromAsset.decimals),
        amountOut: formatUnits(quotedOutput.netAmount, toAsset.decimals),
        amountOutMinimum: formatUnits(
          minimumOutput.netAmount,
          toAsset.decimals
        ),
        rate: formatSwapRate(
          amountIn,
          fromAsset.decimals,
          quotedOutput.netAmount,
          toAsset.decimals
        ),
        route: [...venueQuote.publicRoute],
        effectiveSlippageBasisPoints,
        autoSuggestedSlippageBasisPoints,
        providerFeeBasisPoints: venueQuote.protocolFeeBasisPoints,
        arxFee: {
          basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
          amount: formatUnits(quotedOutput.feeAmount, toAsset.decimals),
          assetSymbol: toAsset.symbol,
          chargedOn: 'output',
          treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
        },
        priceImpactBasisPoints: venueQuote.priceImpactBasisPoints,
        protocolVersion: venueQuote.protocolVersion,
        executionProtection: this.#runtime.executionProtection,
        freshnessProtection: freshnessProtectionForProvider(
          venueQuote.providerId
        ),
        gas: {
          approvalRequired,
          resetRequired,
          currentAllowance: formatUnits(allowance, fromAsset.decimals),
          resetGasLimit: resetGas?.toString(),
          resetFeeNative:
            resetGas && gasPrice
              ? formatUnits(resetGas * gasPrice, 18)
              : undefined,
          approvalGasLimit: approvalGas?.toString(),
          approvalFeeNative:
            approvalGas && gasPrice
              ? formatUnits(approvalGas * gasPrice, 18)
              : undefined,
          swapGasLimit: swapGas.toString(),
          swapFeeNative: gasPrice
            ? formatUnits(swapGas * gasPrice, 18)
            : undefined,
          parentChainFeeNative: rollupFees
            ? formatUnits(rollupFees.parentChainFeeWei, 18)
            : undefined,
          operatorFeeNative:
            rollupFees && rollupFees.operatorFeeWei > 0n
              ? formatUnits(rollupFees.operatorFeeWei, 18)
              : undefined,
          networkFeeNative:
            networkFeeWei !== undefined
              ? formatUnits(networkFeeWei, 18)
              : undefined,
          totalGasLimit: maximumRequiredGas.toString(),
          totalFeeNative: totalFeeWei !== undefined
            ? formatUnits(totalFeeWei, 18)
            : undefined,
          feeEstimateComplete: feeCoverage.complete,
          ...(feeCoverage.warning
            ? { feeWarning: feeCoverage.warning }
            : {}),
          nativeSymbol: this.#runtime.nativeSymbol
        },
        estimatedDurationSeconds: scaleDuration(
          baseDuration,
          transactionCount
        ),
        blockNumber: venueQuote.quoteBlock,
        expiresAt
      }
      this.#quotes.set(quoteId, {
        publicQuote,
        owner,
        venueQuote,
        amountOutMinimum
      })
      return structuredClone(publicQuote)
    })
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string
  ): Promise<SwapTransactionResult> {
    try {
      await this.#hydrateCustomAssets(profile)
      const signer = this.#getSigner(seed, profile)
      return await this.#evmTransactions.runExclusive(
        this.#runtime.networkId,
        signer.address,
        async () => {
          await this.#recoverExecutions(profile, signer)
          const unresolved = (await this.#store.getSwapExecutions()).find(
            (checkpoint) =>
              checkpoint.version === 2 &&
              checkpoint.networkId === this.#runtime.networkId &&
              checkpoint.owner.toLowerCase() === profile.evmAddress.toLowerCase()
          )
          if (unresolved) {
            throw new Error(
              `A previous ${this.#runtime.displayName} swap transaction is unresolved; ARX will not reuse its nonce or submit another swap`
            )
          }
          const internal = this.#consumeQuote(quoteId, profile)
          const adapter = adapterForProvider(
            this.#adapters,
            internal.venueQuote.providerId,
            this.#runtime
          )
          const network = this.#runtime.network

          return await this.#providers.withPublic(
            async (publicProvider) =>
              this.#providers.withPrivate(async (privateProvider) => {
            const deadline =
              Math.floor(Date.now() / 1_000) +
              this.#runtime.transactionDeadlineSeconds
            const preparedExpiresAt = new Date(deadline * 1_000).toISOString()
            const prepared = await adapter.prepare({
              provider: publicProvider,
              signer,
              owner: internal.owner,
              quote: internal.venueQuote,
              amountOutMinimum: internal.amountOutMinimum,
              deadline,
              expiresAt: preparedExpiresAt
            })
            const commitment = calculatePreparedSwapCommitment({
              chainId: this.#runtime.chainId,
              providerId: prepared.providerId,
              deploymentId: prepared.deploymentId,
              owner: prepared.owner,
              inputToken: prepared.fromAsset.address,
              outputToken: prepared.toAsset.address,
              amountIn: prepared.amountIn,
              amountOutMinimum: prepared.amountOutMinimum,
              transactionTo: String(prepared.transaction.to),
              transactionData: String(prepared.transaction.data),
              transactionValue: BigInt(prepared.transaction.value ?? 0),
              quoteBlock: prepared.quoteBlock,
              ...(prepared.codeAttestation
                ? { codeAttestation: prepared.codeAttestation }
                : {}),
              deadline: prepared.deadline,
              expiresAt: prepared.expiresAt
            })
            await this.#assertExecutionBalance(
              publicProvider,
              prepared,
              internal.publicQuote
            )
            let pendingAuthorization:
              | { readonly resetRequired: boolean }
              | undefined
            if (prepared.approvalSpender) {
              const allowance = await this.#getAllowance(
                publicProvider,
                prepared.fromAsset.address,
                prepared.owner,
                prepared.approvalSpender
              )
              if (allowance !== prepared.amountIn) {
                if (!internal.publicQuote.gas.approvalRequired) {
                  throw new Error(
                    'Token allowance changed after review; request a fresh quote'
                  )
                }
                const directApprovalSupported =
                  allowance === 0n ||
                  (await this.#supportsDirectExactApproval(
                    publicProvider,
                    prepared.fromAsset.address,
                    prepared.owner,
                    prepared.approvalSpender,
                    prepared.amountIn
                  ))
                const resetRequired = shouldResetExactApproval({
                  currentAllowance: allowance,
                  desiredAllowance: prepared.amountIn,
                  directApprovalSupported
                })
                if (resetRequired && !internal.publicQuote.gas.resetRequired) {
                  throw new Error(
                    'Token allowance changed after review and now requires an approval reset; request a fresh quote'
                  )
                }
                pendingAuthorization = { resetRequired }
              }
            }
            const createdAt = new Date().toISOString()
            const checkpoint: EthereumSwapExecutionCheckpoint = {
              version: 2,
              id: quoteId,
              providerId: prepared.providerId,
              networkId: this.#runtime.networkId,
              owner: prepared.owner,
              fromAssetOptionId: prepared.fromAsset.optionId,
              toAssetOptionId: prepared.toAsset.optionId,
              amountIn: formatUnits(prepared.amountIn, prepared.fromAsset.decimals),
              amountOutQuoted: formatUnits(
                prepared.amountOutQuoted,
                prepared.toAsset.decimals
              ),
              amountOutMinimum: formatUnits(
                prepared.amountOutMinimum,
                prepared.toAsset.decimals
              ),
              createdAt,
              updatedAt: createdAt,
              prepared: {
                commitment,
                deploymentId: prepared.deploymentId,
                inputToken: prepared.fromAsset.address,
                outputToken: prepared.toAsset.address,
                ...(prepared.approvalSpender
                  ? { approvalSpender: prepared.approvalSpender }
                  : {}),
                transactionTo: String(prepared.transaction.to),
                transactionData: String(prepared.transaction.data),
                transactionValue: BigInt(
                  prepared.transaction.value ?? 0
                ).toString(),
                quoteBlock: prepared.quoteBlock,
                ...(prepared.codeAttestation
                  ? { codeAttestation: prepared.codeAttestation }
                  : {}),
                deadline: prepared.deadline,
                expiresAt: prepared.expiresAt,
                mevEndpointMode:
                  this.#runtime.executionProtection.mode === 'public-mempool'
                    ? 'public-mempool'
                    : 'fullprivacy'
              },
              transactions: {}
            }
            await this.#store.upsertSwapExecution(checkpoint)

            let resetTxHash: string | undefined
            let approvalTxHash: string | undefined
            if (prepared.approvalSpender && pendingAuthorization) {
              if (pendingAuthorization.resetRequired) {
                const reset = await this.#sendAndConfirm(
                  publicProvider,
                  privateProvider,
                  signer,
                  {
                    to: prepared.fromAsset.address,
                    data: ERC20_INTERFACE.encodeFunctionData('approve', [
                      prepared.approvalSpender,
                      0n
                    ]),
                    value: 0n
                  },
                  quoteId,
                  'reset',
                  this.#reviewedTransactionLimit(
                    internal.publicQuote,
                    'reset'
                  )
                )
                resetTxHash = reset.hash
              }
              const approval = await this.#sendAndConfirm(
                publicProvider,
                privateProvider,
                signer,
                {
                  to: prepared.fromAsset.address,
                  data: ERC20_INTERFACE.encodeFunctionData('approve', [
                    prepared.approvalSpender,
                    prepared.amountIn
                  ]),
                  value: 0n
                },
                quoteId,
                'approval',
                this.#reviewedTransactionLimit(
                  internal.publicQuote,
                  'approval'
                )
              )
              approvalTxHash = approval.hash
              const exactAllowance = await this.#getAllowance(
                publicProvider,
                prepared.fromAsset.address,
                prepared.owner,
                prepared.approvalSpender
              )
              if (exactAllowance !== prepared.amountIn) {
                throw new Error('The token did not accept the exact swap allowance')
              }
            }

            try {
              if (prepared.deadline <= Math.floor(Date.now() / 1_000)) {
                throw new Error('The prepared swap expired during authorization; request a fresh quote')
              }
              await adapter.validatePrepared(publicProvider, prepared)
              const beforeOutput = await this.#getAssetBalance(
                publicProvider,
                prepared.toAsset,
                prepared.owner
              )
              const confirmed = await this.#sendAndConfirm(
                publicProvider,
                privateProvider,
                signer,
                prepared.transaction,
                quoteId,
                'swap',
                this.#reviewedTransactionLimit(
                  internal.publicQuote,
                  'swap'
                )
              )
              let actualOutput = this.#outputFromReceipt(
                prepared.toAsset,
                prepared.owner,
                confirmed.receipt
              )
              try {
                const afterOutput = await this.#getAssetBalance(
                  publicProvider,
                  prepared.toAsset,
                  prepared.owner
                )
                const delta =
                  afterOutput - beforeOutput +
                  (prepared.toAsset.native ? confirmed.receipt.fee : 0n)
                if (delta > 0n) actualOutput = delta
              } catch {
                // The receipt remains durable evidence if a follow-up read fails.
              }
              const history: SwapHistoryItem = {
                id: quoteId,
                providerId: prepared.providerId,
                networkId: this.#runtime.networkId,
                fromAssetOptionId: prepared.fromAsset.optionId,
                toAssetOptionId: prepared.toAsset.optionId,
                amountIn: formatUnits(prepared.amountIn, prepared.fromAsset.decimals),
                ...(actualOutput > 0n
                  ? {
                      amountOut: formatUnits(
                        actualOutput,
                        prepared.toAsset.decimals
                      )
                    }
                  : {}),
                txHash: confirmed.hash,
                status: 'confirmed',
                timestamp: new Date().toISOString(),
                explorerUrl: `${network.explorerUrl}/tx/${confirmed.hash}`
              }
              await this.#store.completeSwapExecution(quoteId, history)
              return {
                txHash: confirmed.hash,
                status: 'confirmed',
                explorerUrl: history.explorerUrl,
                blockNumber: confirmed.receipt.blockNumber,
                ...(resetTxHash ? { resetTxHash } : {}),
                ...(approvalTxHash ? { approvalTxHash } : {})
              }
            } catch (swapError) {
              await this.#revokeStrandedApproval(
                publicProvider,
                privateProvider,
                signer,
                prepared,
                quoteId,
                swapError
              )
              await this.#removeEmptyExecutionCheckpoint(quoteId)
              throw swapError
            }
              }, {
                shouldRetryOperation: (error) =>
                  shouldRetryUncommittedSwapProvider(error, () =>
                    this.#canRetryExecutionWithAnotherProvider(quoteId)
                  )
              }),
            {
              shouldRetryOperation: (error) =>
                shouldRetryUncommittedSwapProvider(error, () =>
                  this.#canRetryExecutionWithAnotherProvider(quoteId)
                )
            }
          )
        }
      )
    } finally {
      seed.fill(0)
    }
  }

  async getHistory(profile?: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    if (profile) {
      await this.#hydrateCustomAssets(profile)
      await this.#evmTransactions.runExclusive(
        this.#runtime.networkId,
        profile.evmAddress,
        async () => this.#recoverExecutions(profile)
      )
    }
    return this.#store.getSwapHistory()
  }

  async reconcileExecution(
    profile: WalletPublicProfile,
    seed: Buffer,
    operationId: string
  ): Promise<DirectEvmSwapRecovery> {
    const signer = this.#getSigner(seed, profile)
    try {
      return await this.#evmTransactions.runExclusive(
        this.#runtime.networkId,
        signer.address,
        async () => {
          await this.#recoverExecutions(profile, signer)
          const history = (await this.#store.getSwapHistory()).find(
            (item) => item.id === operationId
          )
          if (history) {
            return history.status === 'confirmed'
              ? { status: 'confirmed', history }
              : {
                  status: history.status === 'failed' ? 'failed' : 'pending',
                  transactionHash: history.txHash
                }
          }
          const checkpoint = (await this.#store.getSwapExecutions()).find(
            (candidate) =>
              candidate.version === 2 &&
              candidate.networkId === this.#runtime.networkId &&
              candidate.owner.toLowerCase() === profile.evmAddress.toLowerCase() &&
              candidate.id === operationId
          )
          if (!checkpoint) return { status: 'none' }
          const transactions = Object.values(checkpoint.transactions)
          const transactionHash =
            checkpoint.transactions.swap?.txHash ??
            transactions.at(-1)?.txHash
          return transactions.some((transaction) => transaction.status === 'failed')
            ? { status: 'failed', transactionHash }
            : { status: 'pending', transactionHash }
        }
      )
    } finally {
      seed.fill(0)
    }
  }

  dispose(): void {
    this.#quotes.clear()
    this.#dynamicAssets.clear()
  }

  async #hydrateCustomAssets(profile: WalletPublicProfile): Promise<void> {
    const catalog = await this.#store.getAssetCatalog(profile.id)
    if (catalog.profileId && catalog.profileId !== profile.id) {
      throw new Error('The custom-token catalog belongs to another wallet')
    }
    this.#dynamicAssets.clear()
    for (const definition of catalog.customAssets) {
      const asset = resolveEvmSwapAsset(definition.id, catalog)
      if (asset?.networkId === this.#runtime.networkId) {
        this.#dynamicAssets.set(asset.optionId, asset)
      }
    }
  }

  async #canRetryExecutionWithAnotherProvider(
    operationId: string
  ): Promise<boolean> {
    const checkpoint = (await this.#store.getSwapExecutions()).find(
      (candidate) =>
        candidate.version === 2 &&
        candidate.networkId === this.#runtime.networkId &&
        candidate.id === operationId
    )
    return !checkpoint || Object.keys(checkpoint.transactions).length === 0
  }

  async #removeEmptyExecutionCheckpoint(operationId: string): Promise<void> {
    const checkpoint = (await this.#store.getSwapExecutions()).find(
      (candidate) =>
        candidate.version === 2 &&
        candidate.networkId === this.#runtime.networkId &&
        candidate.id === operationId
    )
    if (checkpoint && Object.keys(checkpoint.transactions).length === 0) {
      await this.#store.removeSwapExecution(operationId)
    }
  }

  async #sendAndConfirm(
    publicProvider: JsonRpcProvider,
    privateProvider: JsonRpcProvider,
    signer: Wallet,
    transaction: TransactionRequest,
    operationId: string,
    kind: SwapExecutionTransactionKind,
    reviewedLimit?: ReviewedSwapTransactionLimit
  ): Promise<ConfirmedTransaction> {
    const estimatedGas = await publicProvider.estimateGas({
      ...transaction,
      from: signer.address
    })
    const [nonce, feeData] = await Promise.all([
      this.#runtime.getPendingNonce(privateProvider, signer.address),
      publicProvider.getFeeData()
    ])
    const feeFields =
      this.#runtime.transactionEnvelope !== 'legacy' &&
      feeData.maxFeePerGas !== null &&
      feeData.maxPriorityFeePerGas !== null
        ? {
            type: 2,
            maxFeePerGas: feeData.maxFeePerGas,
            maxPriorityFeePerGas: feeData.maxPriorityFeePerGas
          }
        : feeData.gasPrice !== null
          ? { type: 0, gasPrice: feeData.gasPrice }
          : (() => {
              throw new Error(
                `${this.#runtime.displayName} RPC did not return usable gas pricing`
              )
            })()
    const feePerGas =
      'maxFeePerGas' in feeFields
        ? feeFields.maxFeePerGas
        : feeFields.gasPrice
    if (feePerGas === undefined) {
      throw new Error(
        `${this.#runtime.displayName} RPC did not return usable gas pricing`
      )
    }
    let gasLimit: bigint
    try {
      gasLimit = reviewedSwapGasLimit(
        estimatedGas,
        feePerGas,
        reviewedLimit
      )
    } catch (error) {
      throw new Error(
        `The ${kind} transaction exceeds the reviewed swap gas or fee limit`,
        { cause: error }
      )
    }
    const populated: TransactionRequest = {
      chainId: this.#runtime.chainId,
      nonce,
      to: transaction.to,
      data: transaction.data ?? '0x',
      value: BigInt(transaction.value ?? 0),
      gasLimit,
      ...feeFields
    }
    const rawTransaction = await signer.signTransaction(populated)
    const signed = Transaction.from(rawTransaction)
    const expectedTo = getAddress(String(transaction.to))
    if (
      !signed.hash ||
      signed.from?.toLowerCase() !== signer.address.toLowerCase() ||
      signed.chainId !== BigInt(this.#runtime.chainId) ||
      signed.nonce !== nonce ||
      signed.to?.toLowerCase() !== expectedTo.toLowerCase() ||
      signed.data.toLowerCase() !== String(transaction.data ?? '0x').toLowerCase() ||
      signed.value !== BigInt(transaction.value ?? 0)
    ) {
      throw new Error('The signed swap transaction does not match its intent')
    }
    const checkpoint = (await this.#store.getSwapExecutions()).find(
      (candidate): candidate is EthereumSwapExecutionCheckpoint =>
        candidate.version === 2 &&
        candidate.networkId === this.#runtime.networkId &&
        candidate.id === operationId
    )
    if (!checkpoint) throw new Error('Swap checkpoint is missing')
    assertDirectEvmCheckpointTransactionIntent(
      checkpoint,
      kind,
      signed,
      this.#runtime
    )
    await this.#store.updateSwapExecutionTransaction(operationId, kind, {
      txHash: signed.hash,
      rawTransaction,
      status: 'signed'
    })
    await this.#runtime.submitRawTransaction(privateProvider, rawTransaction)

    let receipt: TransactionReceipt | null = null
    try {
      receipt = await privateProvider.waitForTransaction(
        signed.hash,
        1,
        TRANSACTION_TIMEOUT_MS
      )
    } catch {
      receipt = await privateProvider.getTransactionReceipt(signed.hash)
    }
    if (receipt) {
      // A private-relay runtime reaches this branch only after that relay
      // reports inclusion, so its pending hash is not disclosed to the public
      // read RPC. Public-mempool runtimes simply reconcile the same hash.
      receipt =
        (await publicProvider
          .getTransactionReceipt(signed.hash)
          .catch(() => null)) ?? receipt
    }
    if (!receipt) {
      throw new Error(
        `${this.#runtime.displayName} swap transaction ${signed.hash} is pending; ARX checkpointed the exact bytes and will not submit this quote again`
      )
    }
    assertReceiptHash(receipt, signed.hash)
    const status = receipt.status === 1 ? 'confirmed' : 'failed'
    await this.#store.updateSwapExecutionTransaction(operationId, kind, {
      txHash: signed.hash,
      rawTransaction,
      status,
      blockNumber: receipt.blockNumber
    })
    if (status === 'failed') {
      throw new Error(
        `The ${this.#runtime.displayName} swap transaction reverted`
      )
    }
    return { hash: signed.hash, receipt }
  }

  #reviewedTransactionLimit(
    quote: SwapQuote,
    kind: Extract<SwapExecutionTransactionKind, 'reset' | 'approval' | 'swap'>
  ): ReviewedSwapTransactionLimit | undefined {
    const gasLimitValue =
      kind === 'reset'
        ? quote.gas.resetGasLimit
        : kind === 'approval'
          ? quote.gas.approvalGasLimit
          : quote.gas.swapGasLimit
    const feeValue =
      kind === 'reset'
        ? quote.gas.resetFeeNative
        : kind === 'approval'
          ? quote.gas.approvalFeeNative
          : quote.gas.swapFeeNative
    if (!gasLimitValue || !feeValue) return undefined
    const gasLimit = BigInt(gasLimitValue)
    const maximumFeeWei = parseDecimalUnits(feeValue, 18)
    if (gasLimit <= 0n || maximumFeeWei <= 0n) {
      throw new Error(`The reviewed ${kind} gas or fee limit is invalid`)
    }
    return { gasLimit, maximumFeeWei }
  }

  async #resolveExpiredSwapNonce(
    publicProvider: JsonRpcProvider,
    privateProvider: JsonRpcProvider,
    signer: Wallet,
    checkpoint: EthereumSwapExecutionCheckpoint
  ): Promise<CancellationResolution> {
    const swapCheckpoint = checkpoint.transactions.swap
    if (!swapCheckpoint) {
      throw new Error('Expired swap checkpoint has no signed transaction')
    }
    const original = Transaction.from(swapCheckpoint.rawTransaction)
    if (!original.hash) {
      throw new Error('Expired swap transaction has no hash')
    }
    assertDirectEvmCheckpointTransactionIntent(
      checkpoint,
      'swap',
      original,
      this.#runtime
    )

    const originalReceipt =
      (await privateProvider
        .getTransactionReceipt(original.hash)
        .catch(() => null)) ??
      (await publicProvider
        .getTransactionReceipt(original.hash)
        .catch(() => null))
    if (originalReceipt) {
      assertReceiptHash(originalReceipt, original.hash)
      const current = (await this.#store.updateSwapExecutionTransaction(
        checkpoint.id,
        'swap',
        {
          ...swapCheckpoint,
          status: originalReceipt.status === 1 ? 'confirmed' : 'failed',
          blockNumber: originalReceipt.blockNumber
        }
      )) as EthereumSwapExecutionCheckpoint
      return {
        checkpoint: current,
        originalReceipt,
        pending: false
      }
    }

    // Where a private relay exposes advisory cancellation, it may still have
    // distributed the original bytes. ARX therefore always follows with a real
    // same-nonce self-transfer and keeps the lane blocked until one hash has a
    // canonical receipt. Public-mempool runtimes use only that replacement.
    await this.#runtime
      .cancelRelayTransaction?.(privateProvider, original.hash)
      .catch(() => undefined)

    let cancellationCheckpoint = checkpoint.transactions.cancel
    let cancellation: Transaction
    if (cancellationCheckpoint) {
      cancellation = Transaction.from(cancellationCheckpoint.rawTransaction)
      if (
        !cancellation.hash ||
        cancellation.hash.toLowerCase() !==
          cancellationCheckpoint.txHash.toLowerCase()
      ) {
        throw new Error('Persisted swap cancellation is invalid')
      }
      assertDirectEvmCheckpointTransactionIntent(
        checkpoint,
        'cancel',
        cancellation,
        this.#runtime
      )
    } else {
      const feeData = await publicProvider.getFeeData()
      let fees: TransactionRequest
      if (original.gasPrice !== null) {
        fees = {
          type: 0,
          gasPrice: maximum(
            bumpedCancellationFee(original.gasPrice),
            feeData.gasPrice
          )
        }
      } else {
        if (
          original.maxFeePerGas === null ||
          original.maxPriorityFeePerGas === null
        ) {
          throw new Error('Swap has no usable fee fields for cancellation')
        }
        const maxPriorityFeePerGas = maximum(
          bumpedCancellationFee(original.maxPriorityFeePerGas),
          feeData.maxPriorityFeePerGas
        )
        const maxFeePerGas = maximum(
          bumpedCancellationFee(original.maxFeePerGas),
          feeData.maxFeePerGas,
          maxPriorityFeePerGas
        )
        fees = {
          type: 2,
          maxFeePerGas,
          maxPriorityFeePerGas
        }
      }
      const rawTransaction = await signer.signTransaction({
        chainId: this.#runtime.chainId,
        nonce: original.nonce,
        to: signer.address,
        data: '0x',
        value: 0n,
        gasLimit: 21_000n,
        ...fees
      })
      cancellation = Transaction.from(rawTransaction)
      if (!cancellation.hash) {
        throw new Error('Signed swap cancellation has no hash')
      }
      assertDirectEvmCheckpointTransactionIntent(
        checkpoint,
        'cancel',
        cancellation,
        this.#runtime
      )
      cancellationCheckpoint = {
        txHash: cancellation.hash,
        rawTransaction,
        status: 'signed'
      }
      checkpoint = (await this.#store.updateSwapExecutionTransaction(
        checkpoint.id,
        'cancel',
        cancellationCheckpoint
      )) as EthereumSwapExecutionCheckpoint
    }

    await this.#runtime.submitRawTransaction(
      privateProvider,
      cancellationCheckpoint.rawTransaction
    )

    let cancellationReceipt: TransactionReceipt | null = null
    try {
      cancellationReceipt = await privateProvider.waitForTransaction(
        cancellationCheckpoint.txHash,
        1,
        TRANSACTION_TIMEOUT_MS
      )
    } catch {
      cancellationReceipt = await privateProvider
        .getTransactionReceipt(cancellationCheckpoint.txHash)
        .catch(() => null)
    }
    const originalAfterWait =
      (await privateProvider
        .getTransactionReceipt(original.hash)
        .catch(() => null)) ??
      (await publicProvider
        .getTransactionReceipt(original.hash)
        .catch(() => null))
    if (originalAfterWait) {
      assertReceiptHash(originalAfterWait, original.hash)
      checkpoint = (await this.#store.updateSwapExecutionTransaction(
        checkpoint.id,
        'swap',
        {
          ...swapCheckpoint,
          status: originalAfterWait.status === 1 ? 'confirmed' : 'failed',
          blockNumber: originalAfterWait.blockNumber
        }
      )) as EthereumSwapExecutionCheckpoint
      return {
        checkpoint,
        originalReceipt: originalAfterWait,
        pending: false
      }
    }
    if (cancellationReceipt) {
      cancellationReceipt =
        (await publicProvider
          .getTransactionReceipt(cancellationCheckpoint.txHash)
          .catch(() => null)) ?? cancellationReceipt
      assertReceiptHash(cancellationReceipt, cancellationCheckpoint.txHash)
      checkpoint = (await this.#store.updateSwapExecutionTransaction(
        checkpoint.id,
        'cancel',
        {
          ...cancellationCheckpoint,
          status: cancellationReceipt.status === 1 ? 'confirmed' : 'failed',
          blockNumber: cancellationReceipt.blockNumber
        }
      )) as EthereumSwapExecutionCheckpoint
      checkpoint = (await this.#store.updateSwapExecutionTransaction(
        checkpoint.id,
        'swap',
        {
          ...swapCheckpoint,
          status: 'failed',
          blockNumber: cancellationReceipt.blockNumber
        }
      )) as EthereumSwapExecutionCheckpoint
      return {
        checkpoint,
        cancellationReceipt,
        pending: false
      }
    }

    return { checkpoint, pending: true }
  }

  async #revokeStrandedApproval(
    publicProvider: JsonRpcProvider,
    privateProvider: JsonRpcProvider,
    signer: Wallet,
    prepared: PreparedEthereumSwap,
    operationId: string,
    originalError: unknown
  ): Promise<void> {
    if (!prepared.approvalSpender) return
    const checkpoint = (await this.#store.getSwapExecutions()).find(
      (candidate) =>
        candidate.version === 2 &&
        candidate.networkId === this.#runtime.networkId &&
        candidate.id === operationId
    )
    // A signed swap may still be private and pending. Sending a cleanup with a
    // guessed subsequent nonce could interfere with recovery, so leave the
    // exact bytes checkpointed until inclusion or explicit replacement.
    if (checkpoint?.transactions.swap?.status === 'signed') return

    try {
      const allowance = await this.#getAllowance(
        publicProvider,
        prepared.fromAsset.address,
        prepared.owner,
        prepared.approvalSpender
      )
      if (allowance === 0n) return
      await this.#sendAndConfirm(
        publicProvider,
        privateProvider,
        signer,
        {
          to: prepared.fromAsset.address,
          data: ERC20_INTERFACE.encodeFunctionData('approve', [
            prepared.approvalSpender,
            0n
          ]),
          value: 0n
        },
        operationId,
        'revoke'
      )
    } catch (cleanupError) {
      const originalMessage =
        originalError instanceof Error
          ? originalError.message
          : 'The swap failed'
      const cleanupMessage =
        cleanupError instanceof Error
          ? cleanupError.message
          : 'exact approval cleanup failed'
      throw new Error(
        `${originalMessage}; ARX also could not finish the exact-approval cleanup: ${cleanupMessage}`,
        { cause: originalError }
      )
    }
  }

  async #recoverExecutions(
    profile: WalletPublicProfile,
    signer?: Wallet
  ): Promise<void> {
    if (
      signer &&
      signer.address.toLowerCase() !== profile.evmAddress.toLowerCase()
    ) {
      throw new Error('The recovery signer does not match this wallet')
    }
    const matchingCheckpoints = (await this.#store.getSwapExecutions()).filter(
      (checkpoint): checkpoint is EthereumSwapExecutionCheckpoint =>
        checkpoint.version === 2 &&
        checkpoint.networkId === this.#runtime.networkId &&
        checkpoint.owner.toLowerCase() === profile.evmAddress.toLowerCase()
    )
    const checkpoints: EthereumSwapExecutionCheckpoint[] = []
    for (const checkpoint of matchingCheckpoints) {
      if (Object.keys(checkpoint.transactions).length === 0) {
        await this.#store.removeSwapExecution(checkpoint.id)
      } else {
        checkpoints.push(checkpoint)
      }
    }
    if (checkpoints.length === 0) return

    await this.#providers.withPublic(
      async (publicProvider) =>
        this.#providers.withPrivate(async (privateProvider) => {
          for (const initial of checkpoints) {
            let current = initial
            let pending = false
            let failed = false
            let expiredSwap: Transaction | undefined
            const receipts = new Map<
              SwapExecutionTransactionKind,
              TransactionReceipt
            >()
            for (const kind of [
              'reset',
              'approval',
              'swap',
              'cancel',
              'revoke'
            ] as const) {
              const transaction = current.transactions[kind]
              if (!transaction) continue
              if (transaction.status === 'failed') {
                failed = true
                continue
              }
              let receipt = await privateProvider.getTransactionReceipt(
                transaction.txHash
              )
              if (receipt) {
                receipt =
                  (await publicProvider
                    .getTransactionReceipt(transaction.txHash)
                    .catch(() => null)) ?? receipt
                assertReceiptHash(receipt, transaction.txHash)
              }
              if (!receipt) {
                const signed = Transaction.from(transaction.rawTransaction)
                if (
                  !signed.hash ||
                  signed.hash.toLowerCase() !== transaction.txHash.toLowerCase()
                ) {
                  throw new Error('A persisted swap transaction is invalid')
                }
                assertDirectEvmCheckpointTransactionIntent(
                  current,
                  kind,
                  signed,
                  this.#runtime
                )
                const known = await this.#runtime.isTransactionKnown(
                  privateProvider,
                  signed
                )
                if (
                  kind === 'swap' &&
                  current.prepared.deadline <= Math.floor(Date.now() / 1_000)
                ) {
                  expiredSwap = signed
                  continue
                }
                if (!known) {
                  await this.#runtime.submitRawTransaction(
                    privateProvider,
                    transaction.rawTransaction
                  )
                }
                pending = true
                continue
              }
              receipts.set(kind, receipt)
              const status = receipt.status === 1 ? 'confirmed' : 'failed'
              if (status === 'failed') failed = true
              if (
                transaction.status !== status ||
                transaction.blockNumber !== receipt.blockNumber
              ) {
                current = (await this.#store.updateSwapExecutionTransaction(
                  current.id,
                  kind,
                  {
                    txHash: transaction.txHash,
                    rawTransaction: transaction.rawTransaction,
                    status,
                    blockNumber: receipt.blockNumber
                  }
                )) as EthereumSwapExecutionCheckpoint
              }
            }

            if (
              expiredSwap &&
              current.transactions.swap?.status === 'signed'
            ) {
              const confirmedNonce = await publicProvider.getTransactionCount(
                current.owner,
                'latest'
              )
              if (confirmedNonce > expiredSwap.nonce) {
                current = (await this.#store.updateSwapExecutionTransaction(
                  current.id,
                  'swap',
                  {
                    ...current.transactions.swap,
                    status: 'failed'
                  }
                )) as EthereumSwapExecutionCheckpoint
                failed = true
                pending = false
              } else if (!signer) {
                pending = true
              } else {
                const resolution = await this.#resolveExpiredSwapNonce(
                  publicProvider,
                  privateProvider,
                  signer,
                  current
                )
                current = resolution.checkpoint
                pending = resolution.pending
                if (resolution.originalReceipt) {
                  receipts.set('swap', resolution.originalReceipt)
                  failed = resolution.originalReceipt.status !== 1
                } else if (resolution.cancellationReceipt) {
                  receipts.set('cancel', resolution.cancellationReceipt)
                  failed = true
                }
              }
            }

            const swap = current.transactions.swap
            if (swap?.status === 'confirmed') {
              const receipt =
                receipts.get('swap') ??
                (await publicProvider.getTransactionReceipt(swap.txHash))
              if (!receipt || receipt.status !== 1) {
                pending = true
              } else {
                await this.#store.completeSwapExecution(
                  current.id,
                  await this.#historyFromCheckpoint(
                    current,
                    receipt,
                    publicProvider
                  )
                )
                continue
              }
            }
            if (pending) continue
            if (failed || !swap) {
              const approval = current.transactions.approval
              const mayHaveArxAllowance =
                swap?.status === 'failed' || approval?.status === 'confirmed'
              const input = this.#runtime.getAsset(current.fromAssetOptionId)
              const spender = current.prepared.approvalSpender
              if (mayHaveArxAllowance && input && !input.native && spender) {
                const allowance = await this.#getAllowance(
                  publicProvider,
                  input.address,
                  current.owner,
                  spender
                )
                if (allowance > 0n) {
                  // Read-only history reconciliation leaves the checkpoint in
                  // place. The next explicitly unlocked swap execution can
                  // sign the exact approve(0) cleanup through the same private
                  // broadcaster before ARX admits another swap nonce.
                  if (!signer) continue
                  await this.#sendAndConfirm(
                    publicProvider,
                    privateProvider,
                    signer,
                    {
                      to: input.address,
                      data: ERC20_INTERFACE.encodeFunctionData('approve', [
                        spender,
                        0n
                      ]),
                      value: 0n
                    },
                    current.id,
                    'revoke'
                  )
                }
              }
              await this.#store.removeSwapExecution(current.id)
            }
          }
        })
    )
  }

  async #historyFromCheckpoint(
    checkpoint: EthereumSwapExecutionCheckpoint,
    receipt: TransactionReceipt,
    provider: JsonRpcProvider
  ): Promise<SwapHistoryItem> {
    const outputAsset = this.#runtime.getAsset(checkpoint.toAssetOptionId)
    if (!outputAsset) {
      throw new Error(
        `Recovered ${this.#runtime.displayName} output is unsupported`
      )
    }
    let output = this.#outputFromReceipt(outputAsset, checkpoint.owner, receipt)
    if (output === 0n && outputAsset.native && receipt.blockNumber > 0) {
      try {
        const [before, after] = await Promise.all([
          provider.getBalance(checkpoint.owner, receipt.blockNumber - 1),
          provider.getBalance(checkpoint.owner, receipt.blockNumber)
        ])
        const delta = after - before + receipt.fee
        if (delta > 0n) output = delta
      } catch {
        // Non-archive RPCs may not support historical balance lookups.
      }
    }
    const block = await provider.getBlock(receipt.blockNumber).catch(() => null)
    return {
      id: checkpoint.id,
      providerId: checkpoint.providerId,
      networkId: this.#runtime.networkId,
      fromAssetOptionId: checkpoint.fromAssetOptionId,
      toAssetOptionId: checkpoint.toAssetOptionId,
      amountIn: checkpoint.amountIn,
      ...(output > 0n
        ? { amountOut: formatUnits(output, outputAsset.decimals) }
        : {}),
      txHash: receipt.hash,
      status: 'confirmed',
      timestamp: block
        ? new Date(block.timestamp * 1_000).toISOString()
        : new Date().toISOString(),
      explorerUrl: `${this.#runtime.network.explorerUrl}/tx/${receipt.hash}`
    }
  }

  async #getAllowance(
    provider: JsonRpcProvider,
    token: string,
    owner: string,
    spender: string
  ): Promise<bigint> {
    return readUint(provider, token, 'allowance', [owner, spender])
  }

  async #supportsDirectExactApproval(
    provider: JsonRpcProvider,
    token: string,
    owner: string,
    spender: string,
    amount: bigint
  ): Promise<boolean> {
    try {
      const result = await provider.call({
        from: owner,
        to: token,
        data: ERC20_INTERFACE.encodeFunctionData('approve', [spender, amount])
      })
      return approvalSimulationSucceeded(result)
    } catch (error) {
      if (isError(error, 'CALL_EXCEPTION')) return false
      throw error
    }
  }

  async #estimateApprovalGas(
    provider: JsonRpcProvider,
    token: string,
    owner: string,
    spender: string,
    amount: bigint,
    fallback: bigint
  ): Promise<bigint> {
    try {
      return await provider.estimateGas({
        from: owner,
        to: token,
        data: ERC20_INTERFACE.encodeFunctionData('approve', [spender, amount])
      })
    } catch {
      return fallback
    }
  }

  async #assertExecutionBalance(
    provider: JsonRpcProvider,
    prepared: PreparedEthereumSwap,
    quote: SwapQuote
  ): Promise<void> {
    if (!prepared.fromAsset.native) {
      const tokenBalance = await this.#getAssetBalance(
        provider,
        prepared.fromAsset,
        prepared.owner
      )
      if (tokenBalance < prepared.amountIn) {
        throw new Error(
          `Insufficient ${prepared.fromAsset.symbol} balance for the swap`
        )
      }
    }
    let maximumNetworkFee: bigint
    if (quote.gas.totalFeeNative) {
      maximumNetworkFee = parseDecimalUnits(quote.gas.totalFeeNative, 18)
    } else {
      const feeData = await provider.getFeeData()
      const gasPrice = maximumEvmGasPrice(feeData)
      if (!gasPrice) {
        throw new Error(
          `${this.#runtime.displayName} RPC did not return usable gas pricing`
        )
      }
      const gasLimit = quote.gas.totalGasLimit
        ? BigInt(quote.gas.totalGasLimit)
        : reviewedSwapGasLimit(
            await provider.estimateGas({
              from: prepared.owner,
              to: prepared.transaction.to,
              data: prepared.transaction.data,
              value: prepared.transaction.value ?? 0n
            }),
            1n
          )
      maximumNetworkFee = gasLimit * reviewedSwapFeePerGas(gasPrice)
    }
    const required =
      BigInt(prepared.transaction.value ?? 0) + maximumNetworkFee
    const balance = await provider.getBalance(prepared.owner)
    if (balance < required) {
      throw new Error(
        `Insufficient ${this.#runtime.nativeSymbol} for the swap amount, maximum gas, and conditional approval cleanup`
      )
    }
  }

  async #getAssetBalance(
    provider: JsonRpcProvider,
    asset: EthereumSwapAsset,
    owner: string
  ): Promise<bigint> {
    if (asset.native) return provider.getBalance(owner)
    return readUint(provider, asset.address, 'balanceOf', [owner])
  }

  #outputFromReceipt(
    asset: EthereumSwapAsset,
    owner: string,
    receipt: TransactionReceipt
  ): bigint {
    let output = 0n
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== asset.address.toLowerCase()) continue
      try {
        const parsed = asset.native
          ? WRAPPED_NATIVE_INTERFACE.parseLog(log)
          : ERC20_INTERFACE.parseLog(log)
        if (!parsed) continue
        if (asset.native && parsed.name === 'Withdrawal') {
          output += parsed.args.wad as bigint
        } else if (
          !asset.native &&
          parsed.name === 'Transfer' &&
          getAddress(parsed.args.to as string) === getAddress(owner)
        ) {
          output += parsed.args.value as bigint
        }
      } catch {
        // Ignore unrelated logs from the same token contract.
      }
    }
    if (asset.native && output === 0n) {
      // Uniswap V4 native ETH pools deliver native ETH directly from
      // PoolManager without wrapping/unwrapping WETH, so no Withdrawal log is
      // emitted. Inspect the final PoolManager Swap log where currency0 is
      // native address(0) (positive amount0 = gross ETH paid to Universal
      // Router) and apply ARX's output fee split.
      for (let index = receipt.logs.length - 1; index >= 0; index -= 1) {
        const log = receipt.logs[index]
        try {
          const parsed = UNISWAP_V4_POOL_MANAGER_INTERFACE.parseLog(log)
          if (!parsed || parsed.name !== 'Swap') continue
          if (
            receipt.to &&
            getAddress(String(parsed.args.sender)) !== getAddress(receipt.to)
          ) {
            continue
          }
          const amount0 = BigInt(parsed.args.amount0)
          if (amount0 > 0n) {
            output =
              ARX_SWAP_FEE_BASIS_POINTS > 0
                ? amount0 -
                  (amount0 * BigInt(ARX_SWAP_FEE_BASIS_POINTS)) / 10_000n
                : amount0
            break
          }
        } catch {
          // Ignore non-PoolManager logs.
        }
      }
    }
    return output
  }

  #getSigner(seed: Buffer, profile: WalletPublicProfile): Wallet {
    const privateKey = deriveEvmPrivateKey(seed)
    try {
      const signer = new Wallet(`0x${privateKey.toString('hex')}`)
      if (signer.address.toLowerCase() !== profile.evmAddress.toLowerCase()) {
        throw new Error('The unlocked signing key does not match this wallet')
      }
      return signer
    } finally {
      privateKey.fill(0)
    }
  }

  async #estimateDuration(provider: JsonRpcProvider): Promise<{
    minimum: number
    maximum: number
  }> {
    try {
      const latestNumber = await provider.getBlockNumber()
      const olderNumber = Math.max(0, latestNumber - 5)
      const [latest, older] = await Promise.all([
        provider.getBlock(latestNumber),
        provider.getBlock(olderNumber)
      ])
      if (!latest || !older || latestNumber === olderNumber) {
        return this.#runtime.durationFallback
      }
      const average = Math.max(
        this.#runtime.minimumBlockSeconds,
        Math.min(
          this.#runtime.maximumBlockSeconds,
          Math.round(
            (latest.timestamp - older.timestamp) /
              (latestNumber - olderNumber)
          )
        )
      )
      return { minimum: average, maximum: average * 3 }
    } catch {
      return this.#runtime.durationFallback
    }
  }

  #consumeQuote(
    quoteId: string,
    profile: WalletPublicProfile
  ): InternalEthereumQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    if (!quote) throw new Error('The quote expired; request a fresh quote')
    if (quote.owner.toLowerCase() !== profile.evmAddress.toLowerCase()) {
      throw new Error('The quote belongs to a different wallet')
    }
    this.#quotes.delete(quoteId)
    return quote
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [id, quote] of this.#quotes) {
      if (Date.parse(quote.publicQuote.expiresAt) <= now) this.#quotes.delete(id)
    }
  }
}

export const ETHEREUM_SWAP_PROTECTION_DISCLOSURE = Object.freeze({
  endpoint: MEV_BLOCKER_FULL_PRIVACY_ENDPOINT,
  relayCanObserveSignedTransaction: true,
  publicFallback: false
})
