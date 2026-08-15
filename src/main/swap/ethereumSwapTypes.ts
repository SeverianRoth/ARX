import type {
  JsonRpcProvider,
  TransactionRequest,
  Wallet
} from 'ethers'

import type {
  SwapQuote,
  SwapProviderId,
  SwapRouteHop
} from '../../shared/wallet'
import type { EthereumSwapAsset } from './ethereumSwapConfig'

export type EthereumSwapProviderId = Extract<
  SwapProviderId,
  'uniswap' | 'pancakeswap'
>

export interface EthereumPinnedCodeAttestation {
  readonly blockNumber: number
  readonly commitment: string
}

export interface PancakeV3Route {
  readonly kind: 'pancake-v3'
  readonly assets: readonly EthereumSwapAsset[]
  readonly pools: readonly string[]
  readonly fees: readonly number[]
  readonly path: string
}

export interface UniswapV2Route {
  readonly kind: 'uniswap-v2'
  readonly assets: readonly EthereumSwapAsset[]
  readonly pairs: readonly string[]
}

export interface UniswapV3Route {
  readonly kind: 'uniswap-v3'
  readonly assets: readonly EthereumSwapAsset[]
  readonly pools: readonly string[]
  readonly fees: readonly number[]
  readonly path: string
}

export interface UniswapV4PoolKey {
  readonly currency0: string
  readonly currency1: string
  readonly fee: number
  readonly tickSpacing: number
  readonly hooks: string
}

export interface UniswapV4Route {
  readonly kind: 'uniswap-v4'
  readonly assets: readonly EthereumSwapAsset[]
  readonly poolKeys: readonly UniswapV4PoolKey[]
}

export type EthereumVenueRoute =
  | UniswapV2Route
  | UniswapV3Route
  | UniswapV4Route
  | PancakeV3Route

export interface EthereumVenueQuote {
  readonly providerId: EthereumSwapProviderId
  readonly deploymentId: string
  readonly protocolVersion: 'v2' | 'v3' | 'v4'
  readonly fromAsset: EthereumSwapAsset
  readonly toAsset: EthereumSwapAsset
  readonly amountIn: bigint
  readonly amountOut: bigint
  readonly route: EthereumVenueRoute
  readonly publicRoute: readonly SwapRouteHop[]
  readonly protocolFeeBasisPoints: number
  readonly priceImpactBasisPoints: number
  readonly swapGasEstimate: bigint
  readonly approvalSpender?: string
  readonly quoteBlock: number
  readonly codeAttestation?: EthereumPinnedCodeAttestation
}

export interface EthereumVenueRouteIdentity {
  readonly providerId: EthereumSwapProviderId
  readonly protocolVersion: EthereumVenueQuote['protocolVersion']
  readonly publicRoute: readonly SwapRouteHop[]
  readonly protocolFeeBasisPoints: number
}

export type EthereumVenueRouteSelector = (
  identity: EthereumVenueRouteIdentity
) => boolean

export type DirectEvmRouteCommitmentInput = Pick<
  SwapQuote,
  | 'providerId'
  | 'chainId'
  | 'fromAssetOptionId'
  | 'toAssetOptionId'
  | 'protocolVersion'
  | 'providerFeeBasisPoints'
  | 'effectiveSlippageBasisPoints'
  | 'executionProtection'
  | 'freshnessProtection'
> & {
  readonly route: readonly SwapRouteHop[]
  readonly arxFee?: Pick<
    NonNullable<SwapQuote['arxFee']>,
    'basisPoints' | 'chargedOn' | 'treasuryAddress'
  >
}

export interface PreparedEthereumSwap {
  readonly providerId: EthereumSwapProviderId
  readonly deploymentId: string
  readonly owner: string
  readonly fromAsset: EthereumSwapAsset
  readonly toAsset: EthereumSwapAsset
  readonly amountIn: bigint
  readonly amountOutQuoted: bigint
  readonly amountOutMinimum: bigint
  readonly route: EthereumVenueRoute
  readonly publicRoute: readonly SwapRouteHop[]
  readonly protocolVersion: EthereumVenueQuote['protocolVersion']
  readonly protocolFeeBasisPoints: number
  readonly approvalSpender?: string
  readonly quoteBlock: number
  readonly codeAttestation?: EthereumPinnedCodeAttestation
  readonly deadline: number
  readonly expiresAt: string
  readonly transaction: Required<
    Pick<TransactionRequest, 'to' | 'data' | 'value'>
  >
}

export interface PrepareEthereumSwapRequest {
  readonly provider: JsonRpcProvider
  readonly signer: Wallet
  readonly owner: string
  readonly quote: EthereumVenueQuote
  readonly amountOutMinimum: bigint
  readonly deadline: number
  readonly expiresAt: string
}

export interface EthereumSwapFeeTransaction {
  readonly to: string
  readonly data: string
  readonly value: bigint
}

export interface PrepareEthereumSwapFeeRequest {
  readonly provider: JsonRpcProvider
  readonly owner: string
  readonly quote: EthereumVenueQuote
  readonly amountOutMinimum: bigint
  readonly deadline: number
}

export interface EthereumSwapVenueAdapter {
  readonly id: EthereumSwapProviderId
  supports(fromAsset: EthereumSwapAsset, toAsset: EthereumSwapAsset): boolean
  quoteExactInput(
    provider: JsonRpcProvider,
    fromAsset: EthereumSwapAsset,
    toAsset: EthereumSwapAsset,
    amountIn: bigint,
    routeSelector?: EthereumVenueRouteSelector
  ): Promise<EthereumVenueQuote>
  prepare(request: PrepareEthereumSwapRequest): Promise<PreparedEthereumSwap>
  buildFeeEstimateTransaction(
    request: PrepareEthereumSwapFeeRequest
  ): Promise<EthereumSwapFeeTransaction>
  validatePrepared(
    provider: JsonRpcProvider,
    prepared: PreparedEthereumSwap
  ): Promise<void>
}
