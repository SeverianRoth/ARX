import type { InboundAddress, QuoteSwapResponse } from '@xchainjs/xchain-thornode'

import { formatUnits } from 'ethers'

import type { SwapQuote } from '../../shared/wallet'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS,
  arxThorMayaAffiliateBasisPoints
} from '../../shared/arxFees'
import { parseDecimalUnits } from '../wallet/amounts'
import {
  THORCHAIN_DECIMALS,
  THORCHAIN_MAX_NODE_HEIGHT_DRIFT,
  THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS,
  THORCHAIN_QUOTE_TTL_SAFETY_SECONDS,
  sameThorchainAddress,
  type ThorchainAsset,
  type ThorchainChain
} from './thorchainConfig'
import type {
  ThresholdPoolSnapshot,
  ThorchainNodeSnapshot,
  ThorchainQuoteSources
} from './thorchainRuntime'

const BPS = 10_000n

/**
 * THORNode's recommended_gas_rate is denominated by the source chain (for
 * example sat/vbyte-like units for Bitcoin products, sun for Tron, and drops
 * for XRP). A single cross-chain numeric ceiling is therefore invalid. These
 * are deliberately loose corruption bounds; the native transaction adapter
 * still recomputes and validates the exact fee immediately before signing.
 */
const MAX_RECOMMENDED_GAS_RATE_BY_CHAIN = Object.freeze({
  ARB: 10_000_000,
  AVAX: 10_000_000,
  BASE: 10_000_000,
  BCH: 1_000_000,
  BSC: 10_000_000,
  BTC: 1_000_000,
  DOGE: 100_000_000,
  ETH: 10_000_000,
  LTC: 1_000_000,
  MAYA: 100_000_000_000,
  SOL: 1_000_000_000,
  THOR: 100_000_000_000,
  TRON: 1_000_000_000,
  XRP: 10_000_000,
  ZEC: 1_000_000
} as const satisfies Partial<Record<ThorchainChain, number>>)

export interface ThorchainParsedMemo {
  readonly targetAsset: string
  readonly destinationAddress: string
  readonly refundAddress: string
  readonly limitThorAtomic: bigint
  readonly streamingInterval: 1
  readonly streamingQuantity: 0
  readonly affiliateAddress?: string
  readonly affiliateBasisPoints: number
}

export interface ReconciledThorchainQuote {
  readonly selected: ThorchainNodeSnapshot
  readonly expectedOutThorAtomic: bigint
  readonly minimumOutThorAtomic: bigint
  readonly expectedOutAtomic: bigint
  readonly minimumOutAtomic: bigint
  readonly providerFeeThorAtomic: bigint
  readonly providerFeeBasisPoints: number
  readonly affiliateFeeThorAtomic: bigint
  readonly arxFee?: NonNullable<SwapQuote['arxFee']>
  readonly thorHeight: number
  readonly durationSeconds: number
  readonly expirySeconds: number
  readonly inboundAddress: string
  readonly router?: string
  readonly memo: string
  readonly recommendedGasRate: number
}

const TRANSIENT_THRESHOLD_IDENTITY_SNAPSHOT_ERRORS = new Set([
  'Independent THORChain quote verification disagreed',
  'THORChain quote and inbound registry disagree on the vault',
  'THORChain quote and inbound registry disagree on the router',
  'MayaChain quote and inbound registry disagree on the vault',
  'MayaChain quote and inbound registry disagree on the router'
])

/**
 * A vault rotation or live quote update can land between the independent reads
 * that make up one snapshot. Discard that entire mixed snapshot and read one
 * fresh snapshot before failing. The second result is still reconciled from
 * scratch; an identity mismatch is never accepted or patched over locally.
 */
export async function reconcileFreshThresholdQuote<TResult>(input: {
  readonly readSnapshots: () => Promise<ThorchainQuoteSources>
  readonly reconcile: (snapshots: ThorchainQuoteSources) => TResult
}): Promise<TResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const snapshots = await input.readSnapshots()
      return input.reconcile(snapshots)
    } catch (error) {
      if (
        attempt === 0 &&
        error instanceof Error &&
        TRANSIENT_THRESHOLD_IDENTITY_SNAPSHOT_ERRORS.has(error.message)
      ) {
        continue
      }
      throw error
    }
  }
  throw new Error('Threshold quote reconciliation retry did not complete')
}

function exactUnsigned(value: string | undefined, label: string): bigint {
  if (!value || !/^(?:0|[1-9][0-9]*)$/u.test(value)) {
    throw new Error(`THORChain ${label} is not an exact unsigned integer`)
  }
  return BigInt(value)
}

function safeInteger(value: number | undefined, label: string): number {
  if (!Number.isSafeInteger(value) || (value ?? -1) < 0) {
    throw new Error(`THORChain ${label} is not a safe nonnegative integer`)
  }
  return value!
}

/**
 * THORNode reports protocol-added delay, not a guaranteed end-to-end wall
 * clock duration. Fast quotes can therefore legitimately report zero or only
 * a few seconds. Preserve that signal while applying a chain-specific UI floor
 * without ever producing an impossible minimum greater than the maximum.
 */
export function thorchainDurationEstimate(
  protocolSeconds: number,
  minimumSeconds: number
): { readonly minimum: number; readonly maximum: number } {
  const duration = safeInteger(protocolSeconds, 'swap duration')
  if (!Number.isSafeInteger(minimumSeconds) || minimumSeconds <= 0) {
    throw new Error('THORChain duration floor is not a safe positive integer')
  }
  const maximum = Math.max(minimumSeconds, duration)
  return {
    minimum: Math.min(
      maximum,
      Math.max(minimumSeconds, Math.floor(duration * 0.75))
    ),
    maximum
  }
}

export function parseThorchainInputAmount(
  amount: string,
  sourceDecimals: number
): { readonly sourceAtomic: bigint; readonly thorAtomic: bigint } {
  const sourceAtomic = parseDecimalUnits(amount, sourceDecimals)
  const thorAtomic = parseDecimalUnits(amount, THORCHAIN_DECIMALS)
  if (sourceAtomic <= 0n || thorAtomic <= 0n) {
    throw new Error('THORChain swap amount must be positive')
  }
  return { sourceAtomic, thorAtomic }
}

export function thorAtomicToAssetAtomic(
  amount: bigint,
  assetDecimals: number
): bigint {
  return protocolAtomicToAssetAtomic(
    amount,
    THORCHAIN_DECIMALS,
    assetDecimals
  )
}

/**
 * Converts an exact protocol-quote amount into the destination asset's native
 * atomic precision. THORNode quotes are normally 1e8; MAYANode preserves the
 * native 1e10 precision when the destination is MAYA.CACAO.
 */
export function protocolAtomicToAssetAtomic(
  amount: bigint,
  protocolDecimals: number,
  assetDecimals: number
): bigint {
  if (amount < 0n) throw new Error('THORChain amount cannot be negative')
  if (!Number.isSafeInteger(protocolDecimals) || protocolDecimals < 0) {
    throw new Error('Protocol amount precision is invalid')
  }
  if (assetDecimals === protocolDecimals) return amount
  if (assetDecimals > protocolDecimals) {
    return amount * 10n ** BigInt(assetDecimals - protocolDecimals)
  }
  const divisor = 10n ** BigInt(protocolDecimals - assetDecimals)
  // THORChain quotes use its fixed 1e8 accounting precision. Chains such as
  // Tron and XRP settle at 1e6 precision, so the protocol necessarily drops
  // sub-unit remainders. Mirror that quantization instead of rejecting an
  // otherwise executable quote.
  return amount / divisor
}

export function formatThorchainOutput(
  amount: bigint,
  asset: ThorchainAsset
): string {
  return formatUnits(thorAtomicToAssetAtomic(amount, asset.decimals), asset.decimals)
}

export function parseThorchainMemo(input: {
  readonly memo: string
  readonly destinationAsset: ThorchainAsset
  readonly destinationShortCode?: string
  readonly destinationAddress: string
  readonly refundAddress: string
  readonly refundChain?: ThorchainChain
  readonly allowImplicitRefund?: boolean
  readonly affiliateAddress?: string
  readonly affiliateBasisPoints: number
}): ThorchainParsedMemo {
  const fields = input.memo.split(':')
  const affiliateEnabled = input.affiliateBasisPoints > 0
  if (
    fields.length !== (affiliateEnabled ? 6 : 4) ||
    !['=', 'SWAP'].includes(fields[0].toUpperCase())
  ) {
    throw new Error('THORChain quote returned an unexpected swap memo shape')
  }
  const destination = fields[2].split('/')
  const streaming = fields[3].split('/')
  if (
    (destination.length !== 2 &&
      !(input.allowImplicitRefund && destination.length === 1)) ||
    streaming.length !== 3
  ) {
    throw new Error('THORChain quote memo omitted refund or streaming controls')
  }
  const acceptedTarget = new Set([
    input.destinationAsset.poolAsset.toUpperCase(),
    `${input.destinationAsset.chain}.${input.destinationAsset.symbol}`.toUpperCase(),
    ...(input.destinationShortCode
      ? [input.destinationShortCode.toUpperCase()]
      : [])
  ])
  if (!acceptedTarget.has(fields[1].toUpperCase())) {
    throw new Error('THORChain quote memo names the wrong destination asset')
  }
  if (
    !sameThorchainAddress(
      input.destinationAsset.chain,
      destination[0],
      input.destinationAddress
    ) ||
    (destination[1] !== undefined &&
      !sameThorchainAddress(
        input.refundChain ?? input.destinationAsset.chain,
        destination[1],
        input.refundAddress
      ))
  ) {
    throw new Error('THORChain quote memo changed the destination or refund address')
  }
  const limitThorAtomic = exactUnsigned(streaming[0], 'memo price limit')
  const affiliateBasisPoints = affiliateEnabled
    ? Number(exactUnsigned(fields[5], 'memo affiliate basis points'))
    : 0
  if (
    limitThorAtomic <= 0n ||
    streaming[1] !== '1' ||
    streaming[2] !== '0' ||
    (affiliateEnabled &&
      (!input.affiliateAddress ||
        fields[4].toLowerCase() !== input.affiliateAddress.toLowerCase())) ||
    affiliateBasisPoints !== input.affiliateBasisPoints
  ) {
    throw new Error('THORChain quote memo is not a bounded automatic streaming swap')
  }
  return {
    targetAsset: fields[1],
    destinationAddress: destination[0],
    refundAddress: destination[1] ?? input.refundAddress,
    limitThorAtomic,
    streamingInterval: 1,
    streamingQuantity: 0,
    ...(affiliateEnabled ? { affiliateAddress: fields[4] } : {}),
    affiliateBasisPoints
  }
}

function thorHeight(snapshot: ThorchainNodeSnapshot): number {
  if (snapshot.lastBlocks.length === 0) {
    throw new Error(`${snapshot.endpoint} omitted THORChain height`)
  }
  const heights = snapshot.lastBlocks.map((block) =>
    safeInteger(block.thorchain, 'height')
  )
  if (Math.max(...heights) !== Math.min(...heights)) {
    throw new Error(`${snapshot.endpoint} returned internally inconsistent heights`)
  }
  return heights[0]
}

function inboundFor(
  snapshot: ThorchainNodeSnapshot,
  chain: ThorchainChain
): InboundAddress {
  const matches = snapshot.inboundAddresses.filter(
    (inbound) => inbound.chain?.toUpperCase() === chain
  )
  if (matches.length !== 1) {
    throw new Error(`${snapshot.endpoint} omitted a unique ${chain} inbound vault`)
  }
  const inbound = matches[0]
  if (
    !inbound.address ||
    inbound.halted ||
    inbound.global_trading_paused ||
    inbound.chain_trading_paused
  ) {
    throw new Error(`THORChain ${chain} trading is currently halted`)
  }
  return inbound
}

function validatePool(
  pool: ThresholdPoolSnapshot | undefined,
  asset: ThorchainAsset
): void {
  if (asset.protocolSettlement) {
    if (pool !== undefined) {
      throw new Error(`THORChain ${asset.poolAsset} must not use a synthetic pool`)
    }
    return
  }
  if (
    !pool ||
    pool.asset.toUpperCase() !== asset.poolAsset.toUpperCase() ||
    pool.status.toLowerCase() !== 'available' ||
    pool.trading_halted === true
  ) {
    throw new Error(`THORChain ${asset.poolAsset} pool is unavailable`)
  }
  const assetDepth = exactUnsigned(
    pool.balance_asset,
    `${asset.poolAsset} asset depth`
  )
  const settlementDepth = exactUnsigned(
    pool.balance_rune,
    `${asset.poolAsset} settlement depth`
  )
  if (assetDepth === 0n || settlementDepth === 0n) {
    throw new Error(`THORChain ${asset.poolAsset} pool has no usable depth`)
  }
}

function mimirValue(
  mimir: Readonly<Record<string, string | number>>,
  key: string
): bigint {
  const raw = mimir[key]
  if (raw === undefined) return 0n
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`THORChain Mimir ${key} is not an exact unsigned integer`)
    }
    return BigInt(raw)
  }
  return exactUnsigned(raw, `Mimir ${key}`)
}

function assertNotHalted(
  snapshot: ThorchainNodeSnapshot,
  source: ThorchainAsset,
  destination: ThorchainAsset
): void {
  const haltKeys = [
    'HALTCHAINGLOBAL',
    'HALTTRADING',
    'HALTSIGNING',
    `HALT${source.chain}TRADING`,
    `HALT${destination.chain}TRADING`,
    `HALT${source.chain}CHAIN`,
    `HALT${destination.chain}CHAIN`,
    `HALTSIGNING${source.chain}`,
    `HALTSIGNING${destination.chain}`,
    `SOLVENCYHALT${source.chain}`,
    `SOLVENCYHALT${destination.chain}`,
    // Retain the older/alternate spelling as a conservative compatibility
    // check, but the official current key is SOLVENCYHALT<CHAIN>.
    `SOLVENCYHALT${source.chain}CHAIN`,
    `SOLVENCYHALT${destination.chain}CHAIN`
  ]
  for (const key of haltKeys) {
    if (mimirValue(snapshot.mimir, key) !== 0n) {
      throw new Error(`THORChain route is disabled by ${key}`)
    }
  }
}

function validateQueue(snapshot: ThorchainNodeSnapshot): void {
  // Queue depth affects the protocol-provided duration estimate; it is not a
  // safety boundary and must never turn an otherwise valid refundable swap
  // into a fake "no route" result. Keep strict shape validation so corrupt
  // node data still fails closed, then let the UI de-prioritise and warn about
  // long routes using the quote's signed timing components.
  safeInteger(snapshot.queue.swap, 'swap queue')
  safeInteger(snapshot.queue.outbound, 'outbound queue')
}

function validateOne(input: {
  readonly snapshot: ThorchainNodeSnapshot
  readonly sourceAsset: ThorchainAsset
  readonly destinationAsset: ThorchainAsset
  readonly amountThorAtomic: bigint
  readonly destinationAddress: string
  readonly refundAddress: string
  readonly nowMs: number
  readonly affiliateAddress?: string
  readonly affiliateBasisPoints: number
}): {
  readonly expected: bigint
  readonly minimum: bigint
  readonly fee: bigint
  readonly affiliateFee: bigint
  readonly height: number
  readonly duration: number
  readonly inbound?: InboundAddress
  readonly recommendedGasRate: number
} {
  const { snapshot, sourceAsset, destinationAsset } = input
  validatePool(snapshot.sourcePool, sourceAsset)
  validatePool(snapshot.destinationPool, destinationAsset)
  assertNotHalted(snapshot, sourceAsset, destinationAsset)
  validateQueue(snapshot)
  const inbound = sourceAsset.protocolSettlement
    ? undefined
    : inboundFor(snapshot, sourceAsset.chain)
  if (sourceAsset.protocolSettlement) {
    if (snapshot.quote.inbound_address || snapshot.quote.router) {
      throw new Error('THORChain native MsgDeposit quote unexpectedly named a vault')
    }
  } else if (
    !snapshot.quote.inbound_address ||
    !sameThorchainAddress(
      sourceAsset.chain,
      snapshot.quote.inbound_address,
      inbound!.address!
    )
  ) {
    throw new Error('THORChain quote and inbound registry disagree on the vault')
  }
  if (sourceAsset.sourceKind === 'evm') {
    if (
      !snapshot.quote.router ||
      !inbound?.router ||
      snapshot.quote.router.toLowerCase() !== inbound.router.toLowerCase()
    ) {
      throw new Error('THORChain quote and inbound registry disagree on the router')
    }
  }
  const expected = exactUnsigned(
    snapshot.quote.expected_amount_out,
    'expected output'
  )
  const fee = exactUnsigned(snapshot.quote.fees.total, 'total fee')
  const affiliateFee = exactUnsigned(
    snapshot.quote.fees.affiliate,
    'affiliate fee'
  )
  if (
    expected <= 0n ||
    snapshot.quote.fees.asset.toUpperCase() !==
      destinationAsset.poolAsset.toUpperCase() ||
    (input.affiliateBasisPoints === 0
      ? affiliateFee !== 0n
      : affiliateFee <= 0n || affiliateFee > fee)
  ) {
    throw new Error('THORChain quote returned an invalid output or affiliate fee')
  }
  const memo = parseThorchainMemo({
    memo: snapshot.quote.memo ?? '',
    destinationAsset,
    destinationShortCode:
      snapshot.destinationPool?.short_code ?? destinationAsset.memoShortCode,
    destinationAddress: input.destinationAddress,
    refundAddress: input.refundAddress,
    refundChain: sourceAsset.chain,
    allowImplicitRefund:
      sourceAsset.sourceKind === 'bitcoin' ||
      sourceAsset.sourceKind === 'utxo-product' ||
      sourceAsset.optionId === 'zec-unshielded-zcash',
    affiliateAddress: input.affiliateAddress,
    affiliateBasisPoints: input.affiliateBasisPoints
  })
  if (sourceAsset.optionId === 'zec-unshielded-zcash' &&
    Buffer.byteLength(snapshot.quote.memo ?? '', 'utf8') > 80) {
    throw new Error('THORChain Zcash memo exceeds the protocol OP_RETURN limit')
  }
  if (memo.limitThorAtomic > expected) {
    throw new Error('THORChain memo minimum exceeds its quoted output')
  }
  const expiry = safeInteger(snapshot.quote.expiry, 'quote expiry')
  if (
    expiry * 1_000 <=
      input.nowMs + THORCHAIN_QUOTE_TTL_SAFETY_SECONDS * 1_000 ||
    expiry * 1_000 > input.nowMs + 20 * 60_000
  ) {
    throw new Error('THORChain returned an invalid quote expiry')
  }
  // All THORNode duration fields are optional in the maintained client model.
  // Some valid, immediately executable quotes omit them or report zero. Parse
  // every supplied component strictly, then keep the most conservative total.
  const componentDuration = safeInteger(
    safeInteger(
      snapshot.quote.inbound_confirmation_seconds ?? 0,
      'inbound confirmation duration'
    ) +
      safeInteger(
        snapshot.quote.streaming_swap_seconds ?? 0,
        'streaming swap duration'
      ) +
      safeInteger(
        snapshot.quote.outbound_delay_seconds ?? 0,
        'outbound delay duration'
      ),
    'component swap duration'
  )
  const duration = Math.max(
    componentDuration,
    safeInteger(snapshot.quote.total_swap_seconds ?? 0, 'total swap duration')
  )
  const dust = snapshot.quote.dust_threshold
    ? exactUnsigned(snapshot.quote.dust_threshold, 'dust threshold')
    : 0n
  const recommended = snapshot.quote.recommended_min_amount_in
    ? exactUnsigned(
        snapshot.quote.recommended_min_amount_in,
        'recommended minimum input'
      )
    : 0n
  if (dust > 0n && input.amountThorAtomic <= dust) {
    throw new Error('THORChain input must exceed the protocol dust threshold')
  }
  const safeRefundableMinimum = snapshot.useProtocolMinimum
    ? dust
    : dust > recommended ? dust : recommended
  if (input.amountThorAtomic < safeRefundableMinimum) {
    const quoteInputDecimals = sourceAsset.protocolSettlement
      ? sourceAsset.decimals
      : THORCHAIN_DECIMALS
    throw new Error(
      `THORChain input is below the safe refundable minimum of ${formatUnits(
        safeRefundableMinimum,
        quoteInputDecimals
      )} ${sourceAsset.symbol}`
    )
  }
  const recommendedGasRate = Number(snapshot.quote.recommended_gas_rate ?? '0')
  const maximumRecommendedGasRate =
    MAX_RECOMMENDED_GAS_RATE_BY_CHAIN[
      sourceAsset.chain as keyof typeof MAX_RECOMMENDED_GAS_RATE_BY_CHAIN
    ]
  if (
    maximumRecommendedGasRate === undefined ||
    !Number.isFinite(recommendedGasRate) ||
    recommendedGasRate < 0 ||
    recommendedGasRate > maximumRecommendedGasRate
  ) {
    throw new Error('THORChain quote returned an invalid source gas rate')
  }
  return {
    expected,
    minimum: memo.limitThorAtomic,
    fee,
    affiliateFee,
    height: thorHeight(snapshot),
    duration,
    inbound,
    recommendedGasRate
  }
}

export function reconcileThorchainQuotes(input: {
  readonly snapshots: ThorchainQuoteSources
  readonly sourceAsset: ThorchainAsset
  readonly destinationAsset: ThorchainAsset
  readonly amountThorAtomic: bigint
  readonly destinationAddress: string
  readonly refundAddress: string
  readonly nowMs?: number
  readonly affiliateAddress?: string
  /** Fixed native payout address when the memo uses an affiliate identifier. */
  readonly affiliateTreasuryAddress?: string
  readonly affiliateBasisPoints?: number
  readonly affiliateAssetSymbol?: string
  readonly affiliateSettlementLabel?: string
  /** Atomic precision used by the selected node's output amount. */
  readonly quoteOutputDecimals?: number
}): ReconciledThorchainQuote {
  const nowMs = input.nowMs ?? Date.now()
  const policySnapshots: readonly ThorchainNodeSnapshot[] = Array.isArray(input.snapshots)
    ? input.snapshots as readonly ThorchainNodeSnapshot[]
    : [(input.snapshots as { primary: ThorchainNodeSnapshot }).primary]
  const requestedAffiliate = policySnapshots[0]?.affiliateBasisPoints
  const affiliateBasisPoints =
    requestedAffiliate ?? input.affiliateBasisPoints ?? ARX_SWAP_FEE_BASIS_POINTS
  if (policySnapshots.some((snapshot) =>
    snapshot.affiliateBasisPoints !== requestedAffiliate ||
    snapshot.useProtocolMinimum !== policySnapshots[0].useProtocolMinimum ||
    (snapshot.useProtocolMinimum && snapshot.affiliateBasisPoints !== 0)
  ) || (requestedAffiliate !== undefined &&
    requestedAffiliate !== 0 &&
    requestedAffiliate !== arxThorMayaAffiliateBasisPoints(input.sourceAsset.sourceKind))) {
    throw new Error('THORChain quotes disagree with the requested affiliate policy')
  }
  if (
    !Number.isInteger(affiliateBasisPoints) ||
    affiliateBasisPoints < 0 ||
    affiliateBasisPoints >= Number(BPS)
  ) {
    throw new Error('THORChain affiliate basis points are invalid')
  }
  const affiliateAddress =
    affiliateBasisPoints === 0
      ? undefined
      : input.affiliateAddress ?? ARX_PUBLIC_TREASURY_ADDRESSES.thorchain
  const affiliateAssetSymbol = input.affiliateAssetSymbol ?? 'RUNE'
  const affiliateSettlementLabel =
    input.affiliateSettlementLabel ?? 'RUNE affiliate payout on THORChain'
  let selectedSnapshot: ThorchainNodeSnapshot
  let selected: ReturnType<typeof validateOne>
  let height: number
  let duration: number
  let recommendedGasRate: number
  if (Array.isArray(input.snapshots)) {
    const snapshots = input.snapshots as readonly [
      ThorchainNodeSnapshot,
      ThorchainNodeSnapshot
    ]
    const validated = snapshots.map((snapshot) =>
      validateOne({
        ...input,
        snapshot,
        nowMs,
        affiliateAddress,
        affiliateBasisPoints
      })
    ) as [ReturnType<typeof validateOne>, ReturnType<typeof validateOne>]
    if (
      Math.abs(validated[0].height - validated[1].height) >
      THORCHAIN_MAX_NODE_HEIGHT_DRIFT
    ) {
      throw new Error('THORChain nodes disagree on the current height')
    }
    const lowerExpected =
      validated[0].expected <= validated[1].expected ? 0 : 1
    const higherExpected = lowerExpected === 0 ? 1 : 0
    const divergence =
      ((validated[higherExpected].expected - validated[lowerExpected].expected) *
        BPS) /
      validated[higherExpected].expected
    if (divergence > BigInt(THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS)) {
      throw new Error('THORChain nodes returned materially different outputs')
    }
    const higherAffiliate =
      validated[0].affiliateFee >= validated[1].affiliateFee ? 0 : 1
    const lowerAffiliate = higherAffiliate === 0 ? 1 : 0
    const affiliateDifference =
      validated[higherAffiliate].affiliateFee -
      validated[lowerAffiliate].affiliateFee
    const affiliateDivergence =
      validated[higherAffiliate].affiliateFee === 0n
        ? 0n
        : (affiliateDifference * BPS) /
          validated[higherAffiliate].affiliateFee
    if (
      affiliateDifference > 1n &&
      affiliateDivergence > BigInt(THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS)
    ) {
      throw new Error('THORChain nodes returned materially different affiliate fees')
    }
    const firstInbound = validated[0].inbound
    const secondInbound = validated[1].inbound
    if (
      (!input.sourceAsset.protocolSettlement &&
        (!firstInbound?.address ||
          !secondInbound?.address ||
          !sameThorchainAddress(
            input.sourceAsset.chain,
            firstInbound.address,
            secondInbound.address
          ))) ||
      (input.sourceAsset.sourceKind === 'evm' &&
        firstInbound?.router?.toLowerCase() !==
          secondInbound?.router?.toLowerCase()) ||
      snapshots[0].sourcePool?.short_code !==
        snapshots[1].sourcePool?.short_code ||
      snapshots[0].destinationPool?.short_code !==
        snapshots[1].destinationPool?.short_code
    ) {
      throw new Error('THORChain nodes disagree on vault or pool identity')
    }
    if (Math.abs(snapshots[0].quote.expiry - snapshots[1].quote.expiry) > 15) {
      throw new Error('THORChain nodes returned incompatible expiries')
    }
    selectedSnapshot = snapshots[lowerExpected]
    selected = validated[lowerExpected]
    height = Math.min(validated[0].height, validated[1].height)
    duration = Math.max(validated[0].duration, validated[1].duration)
    recommendedGasRate = Math.max(
      validated[0].recommendedGasRate,
      validated[1].recommendedGasRate
    )
  } else {
    const evidence = input.snapshots as Exclude<
      ThorchainQuoteSources,
      readonly [ThorchainNodeSnapshot, ThorchainNodeSnapshot]
    >
    selectedSnapshot = evidence.primary
    selected = validateOne({
      ...input,
      snapshot: selectedSnapshot,
      nowMs,
      affiliateAddress,
      affiliateBasisPoints
    })
    if (
      evidence.independentQuote.verifiedUntil <= nowMs ||
      evidence.independentQuote.chain !== input.sourceAsset.chain ||
      (input.sourceAsset.protocolSettlement
        ? evidence.independentQuote.inboundAddress !== undefined ||
          selected.inbound !== undefined
        : !evidence.independentQuote.inboundAddress ||
          !selected.inbound?.address ||
          !sameThorchainAddress(
            input.sourceAsset.chain,
            evidence.independentQuote.inboundAddress,
            selected.inbound.address
          )) ||
      (input.sourceAsset.sourceKind === 'evm' &&
        evidence.independentQuote.router?.toLowerCase() !==
          selected.inbound?.router?.toLowerCase())
    ) {
      throw new Error('Independent THORChain quote identity expired or changed')
    }
    height = selected.height
    duration = selected.duration
    recommendedGasRate = selected.recommendedGasRate
  }
  const providerFee = selected.fee - selected.affiliateFee
  const denominator = selected.expected + selected.fee
  const providerFeeBasisPoints = denominator > 0n
    ? Number((providerFee * BPS + denominator - 1n) / denominator)
    : 10_000
  const quoteOutputDecimals =
    input.quoteOutputDecimals ?? THORCHAIN_DECIMALS
  const expectedOutAtomic = protocolAtomicToAssetAtomic(
    selected.expected,
    quoteOutputDecimals,
    input.destinationAsset.decimals
  )
  const minimumOutAtomic = protocolAtomicToAssetAtomic(
    selected.minimum,
    quoteOutputDecimals,
    input.destinationAsset.decimals
  )
  if (expectedOutAtomic <= 0n || minimumOutAtomic <= 0n) {
    throw new Error('THORChain destination output is below one native unit')
  }
  return {
    selected: selectedSnapshot,
    expectedOutThorAtomic: selected.expected,
    minimumOutThorAtomic: selected.minimum,
    expectedOutAtomic,
    minimumOutAtomic,
    providerFeeThorAtomic: providerFee,
    providerFeeBasisPoints: Math.min(10_000, providerFeeBasisPoints),
    affiliateFeeThorAtomic: selected.affiliateFee,
    ...(affiliateBasisPoints > 0
      ? {
          arxFee: {
            basisPoints: affiliateBasisPoints,
            assetSymbol: affiliateAssetSymbol,
            chargedOn: 'output' as const,
            settlementLabel: affiliateSettlementLabel,
            treasuryAddress:
              input.affiliateTreasuryAddress ?? affiliateAddress!
          }
        }
      : {}),
    thorHeight: height,
    durationSeconds: duration,
    expirySeconds: selectedSnapshot.quote.expiry,
    inboundAddress: selected.inbound?.address ?? input.refundAddress,
    ...(selected.inbound?.router ? { router: selected.inbound.router } : {}),
    memo: selectedSnapshot.quote.memo!,
    recommendedGasRate
  }
}
