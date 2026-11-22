import { formatUnits } from 'ethers'

import type { ThorchainAsset } from './thorchainConfig'

const MINIMUM_DISCOVERY_MULTIPLIER = 8n
const MINIMUM_DISCOVERY_ATTEMPTS = 5
export const THRESHOLD_MINIMUM_CACHE_MS = 15_000

interface ThresholdQuoteMinimumFields {
  readonly recommended_min_amount_in?: unknown
  readonly dust_threshold?: unknown
}

export interface ThresholdMinimumCacheEntry {
  readonly amount: bigint
  readonly expiresAt: number
}

function exactOptionalAtomic(value: unknown): bigint | undefined {
  if (value === undefined || value === null || value === '') return 0n
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(value)
    ? BigInt(value)
    : undefined
}

export function thresholdMinimumFromQuotes(
  quotes: readonly ThresholdQuoteMinimumFields[]
): bigint | undefined {
  if (quotes.length === 0) return undefined
  let minimum = 0n
  for (const quote of quotes) {
    const recommended = exactOptionalAtomic(
      quote.recommended_min_amount_in
    )
    const dust = exactOptionalAtomic(quote.dust_threshold)
    if (recommended === undefined || dust === undefined) return undefined
    const candidate = recommended > dust ? recommended : dust
    if (candidate > minimum) minimum = candidate
  }
  return minimum > 0n ? minimum : undefined
}

export function explicitThresholdMinimum(error: unknown): bigint | undefined {
  const message = error instanceof Error ? error.message : String(error)
  const match = /recommended_min_amount_in\s*:\s*([1-9][0-9]*)/iu.exec(
    message
  )
  return match ? BigInt(match[1]) : undefined
}

export function isThresholdMinimumFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    /amount (?:is )?less than (?:the )?(?:min(?:imum)? swap amount|dust threshold)/iu.test(
      message
    ) || /not enough asset to pay for fees/iu.test(message)
  )
}

/** Only amount admission and the protocol's memo limit can waive ARX's fee. */
export function isOptionalAffiliateFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    isThresholdMinimumFailure(error) ||
    /input is below the safe refundable minimum/iu.test(message) ||
    /generated memo too long for source chain/iu.test(message) ||
    message === 'ARX affiliate fee cannot be collected at this amount'
  )
}

export function assertAffiliateAmountAdmission(
  amount: bigint,
  quotes: readonly (ThresholdQuoteMinimumFields & {
    readonly fees: { readonly affiliate?: string }
  })[]
): void {
  if (
    quotes.some((quote) => quote.fees.affiliate === '0') ||
    (thresholdMinimumFromQuotes(quotes) ?? 0n) > amount
  ) {
    throw new Error('ARX affiliate fee cannot be collected at this amount')
  }
}

function quoteAtomicDecimals(asset: ThorchainAsset): number {
  return asset.protocolSettlement ? asset.decimals : 8
}

export function thresholdMinimumError(
  label: 'THORChain' | 'MayaChain',
  sourceAsset: ThorchainAsset,
  minimum: bigint,
  cause?: unknown
): Error {
  return new Error(
    `${label} input is below the safe refundable minimum of ${formatUnits(
      minimum,
      quoteAtomicDecimals(sourceAsset)
    )} ${sourceAsset.symbol}`,
    { cause }
  )
}

export function thresholdMinimumCacheKey(input: {
  readonly sourceAsset: ThorchainAsset
  readonly destinationAsset: ThorchainAsset
}): string {
  return `${input.sourceAsset.poolAsset.toUpperCase()}->${input.destinationAsset.poolAsset.toUpperCase()}`
}

export async function discoverThresholdMinimum<
  T extends ThresholdQuoteMinimumFields
>(
  input: {
    readonly sourceAsset: ThorchainAsset
    readonly requestedAmount: bigint
    readonly quote: (amount: bigint) => Promise<readonly T[]>
  }
): Promise<bigint | undefined> {
  const oneUnit = 10n ** BigInt(quoteAtomicDecimals(input.sourceAsset))
  let probe = input.requestedAmount * MINIMUM_DISCOVERY_MULTIPLIER
  if (probe < oneUnit) probe = oneUnit

  for (let attempt = 0; attempt < MINIMUM_DISCOVERY_ATTEMPTS; attempt += 1) {
    if (probe > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    try {
      const minimum = thresholdMinimumFromQuotes(await input.quote(probe))
      if (minimum !== undefined) return minimum
    } catch {
      // A larger read-only quote may be needed before the protocol can expose
      // its current refundable minimum. Execution is never attempted here.
    }
    probe *= MINIMUM_DISCOVERY_MULTIPLIER
  }
  return undefined
}
