const BASIS_POINTS_DENOMINATOR = 10_000n

export const SWAP_RECOMMENDATION_VALUE_TOLERANCE_BASIS_POINTS = 50n
export const SWAP_RECOMMENDATION_SIMILAR_DURATION_SECONDS = 120
export const SWAP_RECOMMENDATION_SIMILAR_DURATION_RATIO_PERCENT = 125

function absolute(value: bigint): bigint {
  return value < 0n ? -value : value
}

/**
 * Routes are genuinely similar in time when their conservative ETAs are no
 * more than two minutes apart or no more than 25% apart. This prevents the
 * former one-hour bucket from treating a seconds-scale route and an
 * eleven-minute route as equivalent.
 */
export function swapRecommendationDurationsAreSimilar(
  leftMaximumSeconds: number,
  rightMaximumSeconds: number
): boolean {
  if (
    !Number.isFinite(leftMaximumSeconds) ||
    !Number.isFinite(rightMaximumSeconds)
  ) {
    return false
  }
  const shorter = Math.max(
    0,
    Math.min(leftMaximumSeconds, rightMaximumSeconds)
  )
  const longer = Math.max(
    0,
    Math.max(leftMaximumSeconds, rightMaximumSeconds)
  )
  if (longer - shorter <= SWAP_RECOMMENDATION_SIMILAR_DURATION_SECONDS) {
    return true
  }
  return (
    shorter > 0 &&
    longer * 100 <=
      shorter * SWAP_RECOMMENDATION_SIMILAR_DURATION_RATIO_PERCENT
  )
}

/**
 * Returns true only when the value difference exceeds 0.5% of the larger
 * value. Fiat callers additionally cap that tolerance at one fiat unit.
 */
export function swapRecommendationValueDifferenceIsMaterial(
  left: bigint,
  right: bigint,
  absoluteToleranceCap?: bigint
): boolean {
  const difference = absolute(left - right)
  const magnitude = [absolute(left), absolute(right)].reduce((maximum, value) =>
    value > maximum ? value : maximum
  )
  const relativeTolerance =
    (magnitude * SWAP_RECOMMENDATION_VALUE_TOLERANCE_BASIS_POINTS) /
    BASIS_POINTS_DENOMINATOR
  const tolerance =
    absoluteToleranceCap !== undefined &&
    relativeTolerance > absoluteToleranceCap
      ? absoluteToleranceCap
      : relativeTolerance
  return difference > tolerance
}
