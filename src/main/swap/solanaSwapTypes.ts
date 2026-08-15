import type { Signer, Connection, Transaction } from '@solana/web3.js'

import type {
  SwapProviderId,
  SwapRouteHop
} from '../../shared/wallet'
import type { SolanaSwapAsset } from './solanaSwapConfig'

export type SolanaSwapProviderId = Extract<
  SwapProviderId,
  'raydium' | 'orca'
>

export interface SolanaVenueRoute {
  readonly kind: 'raydium-route' | 'orca-whirlpool'
  readonly poolAddresses: readonly string[]
  readonly programIds: readonly string[]
  /** Orca pool direction committed by the quote; absent for Raydium routes. */
  readonly aToB?: boolean
  /** Exact first/second Whirlpool direction for an atomic Orca two-hop route. */
  readonly aToBByHop?: readonly boolean[]
  /** Exact intermediate mint for an atomic Orca two-hop route. */
  readonly intermediateMint?: string
  /** Official quote-derived tick arrays, including supplemental arrays. */
  readonly tickArrayAddressesByHop?: readonly (readonly string[])[]
  /** Canonical Whirlpool oracle PDAs in hop order. */
  readonly oracleAddresses?: readonly string[]
  /** Input/intermediate/intermediate/output pool vaults in hop order. */
  readonly poolVaultAddresses?: readonly string[]
  /** Exact official quote sqrt-price limits in hop order. */
  readonly sqrtPriceLimits?: readonly string[]
  /** Canonical owner ATAs the prepared transaction may create and retain. */
  readonly associatedTokenAccountMints: readonly string[]
  readonly temporaryWrappedSol: boolean
  readonly publicRoute: readonly SwapRouteHop[]
}

export interface SolanaVenueQuote {
  readonly providerId: SolanaSwapProviderId
  readonly deploymentId: string
  readonly fromAsset: SolanaSwapAsset
  readonly toAsset: SolanaSwapAsset
  readonly amountIn: bigint
  readonly amountOut: bigint
  readonly route: SolanaVenueRoute
  readonly protocolFeeBasisPoints: number
  readonly priceImpactBasisPoints: number
  readonly computeUnitEstimate: number
  readonly quoteSlot: number
}

export interface PreparedSolanaVenueSwap {
  readonly providerId: SolanaSwapProviderId
  readonly deploymentId: string
  readonly owner: string
  readonly fromAsset: SolanaSwapAsset
  readonly toAsset: SolanaSwapAsset
  readonly amountIn: bigint
  readonly amountOutQuoted: bigint
  readonly amountOutMinimum: bigint
  readonly arxFee?: SolanaArxFeePlan
  readonly route: SolanaVenueRoute
  readonly computeUnitEstimate: number
  readonly transaction: Transaction
  readonly auxiliarySigners: readonly Signer[]
  readonly blockhash: string
  readonly lastValidBlockHeight: number
}

export interface SolanaArxFeePlan {
  readonly basisPoints: number
  readonly grossAmountIn: bigint
  readonly feeAmount: bigint
  readonly treasuryAddress: string
  /** One-time lamports needed to make a previously unfunded native treasury rent-exempt. */
  readonly treasuryRentTopUpLamports?: bigint
  readonly treasuryTokenAccount?: string
  readonly createTreasuryTokenAccount: boolean
}

export interface PrepareSolanaVenueSwapRequest {
  readonly connection: Connection
  readonly owner: string
  readonly quote: SolanaVenueQuote
  readonly amountOutMinimum: bigint
  readonly slippageBasisPoints: number
  readonly priorityFeeLamports: number
}

export interface SolanaSwapVenueAdapter {
  readonly id: SolanaSwapProviderId
  supports(fromAsset: SolanaSwapAsset, toAsset: SolanaSwapAsset): boolean
  quoteExactInput(
    connection: Connection,
    owner: string,
    fromAsset: SolanaSwapAsset,
    toAsset: SolanaSwapAsset,
    amountIn: bigint
  ): Promise<SolanaVenueQuote>
  prepare(
    request: PrepareSolanaVenueSwapRequest
  ): Promise<PreparedSolanaVenueSwap>
}
