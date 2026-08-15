import { describe, expect, it } from 'vitest'

import {
  selectBackgroundHiddenAssetIds,
  selectDeferredVisibleAssetIds,
  shouldRetryMoneroSync
} from '../src/renderer/src/features/wallet/portfolioRefreshPolicy'

describe('portfolio refresh policy', () => {
  it('does not start a hidden Zcash scan during an unrelated wallet session', () => {
    expect(selectBackgroundHiddenAssetIds(['xmr', 'zec', 'eth'])).toEqual([
      'xmr',
      'eth'
    ])
  })

  it('refreshes Zcash when the user explicitly makes it visible', () => {
    expect(selectDeferredVisibleAssetIds(['eth', 'zec'])).toEqual(['zec'])
    expect(selectDeferredVisibleAssetIds(['eth', 'xmr'])).toEqual([])
  })

  it('does not poll any hidden assets in the Simple experience', () => {
    expect(
      selectBackgroundHiddenAssetIds(['xmr', 'zec', 'eth'], 'simple')
    ).toEqual([])
  })

  it('retries Monero sync only while Monero is visible', () => {
    expect(shouldRetryMoneroSync(['btc', 'eth'], true)).toBe(false)
    expect(shouldRetryMoneroSync(['btc', 'xmr'], false)).toBe(false)
    expect(shouldRetryMoneroSync(['btc', 'xmr'], true)).toBe(true)
  })
})
