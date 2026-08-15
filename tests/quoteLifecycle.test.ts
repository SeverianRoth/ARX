import { describe, expect, it } from 'vitest'

import {
  getQuoteRefreshDelay,
  isExpiredQuoteError,
  quoteNeedsRefresh
} from '../src/renderer/src/features/swap/quoteLifecycle'

describe('swap quote lifecycle', () => {
  const now = Date.parse('2026-07-30T00:00:00.000Z')

  it('refreshes two seconds before the quote deadline', () => {
    expect(
      getQuoteRefreshDelay('2026-07-30T00:01:30.000Z', now)
    ).toBe(88_000)
    expect(
      quoteNeedsRefresh('2026-07-30T00:00:02.000Z', now)
    ).toBe(true)
  })

  it('treats expired and malformed deadlines as immediately refreshable', () => {
    expect(
      getQuoteRefreshDelay('2026-07-29T23:59:59.000Z', now)
    ).toBe(0)
    expect(quoteNeedsRefresh('invalid', now)).toBe(true)
  })

  it('recognizes an expired quote through an IPC error wrapper', () => {
    expect(
      isExpiredQuoteError(
        new Error(
          "Error invoking remote method 'wallet:swap:execute': The quote expired; request a fresh quote"
        )
      )
    ).toBe(true)
    expect(isExpiredQuoteError(new Error('Insufficient ETH for gas'))).toBe(
      false
    )
  })
})
