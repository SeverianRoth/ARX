import { describe, expect, it } from 'vitest'

import {
  applySlippage,
  calculateUniswapRouteFeeBasisPoints,
  encodeUniswapV3Path,
  formatSwapRate,
  suggestAutoSlippageBasisPoints
} from '../src/main/swap/uniswapV3Math'

describe('Uniswap V3 exact-input math', () => {
  it('encodes the official address + uint24 fee path layout', () => {
    expect(
      encodeUniswapV3Path(
        [
          '0x0000000000000000000000000000000000000001',
          '0x0000000000000000000000000000000000000002'
        ],
        [500]
      )
    ).toBe(
      '0x00000000000000000000000000000000000000010001f40000000000000000000000000000000000000002'
    )
  })

  it('floors the minimum output in integer units', () => {
    expect(applySlippage(9_497_404n, 50)).toBe(9_449_916n)
  })

  it('normalizes rates across token decimal layouts', () => {
    expect(
      formatSwapRate(10n * 10n ** 6n, 6, 9_497_404n, 6)
    ).toBe('0.9497404')
    expect(
      formatSwapRate(1n * 10n ** 18n, 18, 2_000n * 10n ** 6n, 6)
    ).toBe('2000.0')
  })

  it('lets the selected route provide OneKey-style automatic slippage', () => {
    expect(
      suggestAutoSlippageBasisPoints({
        fromSymbol: 'USDT',
        toSymbol: 'USDC',
        hopCount: 1
      })
    ).toBe(10)
    expect(
      suggestAutoSlippageBasisPoints({
        fromSymbol: 'ETH',
        toSymbol: 'USDC',
        hopCount: 1
      })
    ).toBe(50)
    expect(
      suggestAutoSlippageBasisPoints({
        fromSymbol: 'ETH',
        toSymbol: 'USDT',
        hopCount: 2
      })
    ).toBe(100)
  })

  it('reports the liquidity-provider fee embedded in the selected route', () => {
    expect(calculateUniswapRouteFeeBasisPoints([500])).toBeCloseTo(5)
    expect(calculateUniswapRouteFeeBasisPoints([500, 3_000])).toBeCloseTo(34.985)
  })

  it('rejects malformed paths and invalid slippage', () => {
    expect(() =>
      encodeUniswapV3Path(
        [
          '0x0000000000000000000000000000000000000001',
          '0x0000000000000000000000000000000000000002'
        ],
        []
      )
    ).toThrow(/one fee/u)
    expect(() => applySlippage(1n, 10_001)).toThrow(/outside/u)
  })
})
