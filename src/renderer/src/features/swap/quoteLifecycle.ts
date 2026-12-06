export const QUOTE_REFRESH_LEAD_MS = 2_000
export const MIN_QUOTE_REFRESH_DELAY_MS = 5_000

export function getQuoteRefreshDelay(
  expiresAt: string,
  currentTime = Date.now()
): number {
  const expiresAtMs = Date.parse(expiresAt)
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(currentTime)) return 0
  return Math.max(0, expiresAtMs - currentTime - QUOTE_REFRESH_LEAD_MS)
}

export function quoteNeedsRefresh(
  expiresAt: string,
  currentTime = Date.now()
): boolean {
  return getQuoteRefreshDelay(expiresAt, currentTime) === 0
}

export function isExpiredQuoteError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /quote[^\n]*expired|expired[^\n]*quote/iu.test(message)
}
