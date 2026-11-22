import { describe, expect, it } from 'vitest'
import type { SwapQuote } from '../src/shared/wallet'

import {
  compareAvailableSwapRecommendations,
  compareSwapRecommendations,
  destinationAssetFormLabel,
  expectedNetFiatScore,
  includedProtocolFeesLabel,
  longSwapRouteWarningLabel,
  maximumSwapInputAmount,
  roundedSwapFractionAmount,
  routeAccountRentLabel,
  swapDurationLabel,
  swapErrorMessage,
  swapNativeFeeAsset
} from '../src/renderer/src/features/swap/swapPresentation'

describe('swap disclosure presentation', () => {
  it('never renders raw RPC transaction payloads as provider errors', () => {
    expect(
      swapErrorMessage(
        new Error(
          'Error invoking remote method \'wallet:get-swap-quote\': Error: insufficient funds (transaction={"data":"0x1234"}, code=INSUFFICIENT_FUNDS)'
        ),
        'Provider quote failed'
      )
    ).toBe('Source wallet balance is too low to execute this swap.')
    expect(
      swapErrorMessage(
        'execution reverted (transaction={"data":"0x1234"})',
        'Provider quote failed'
      )
    ).toBe('execution reverted')
    expect(
      swapErrorMessage(
        new Error(
          '429: {"jsonrpc":"2.0","error":{"code":429,"message":"Too many requests for a specific RPC call"}}'
        ),
        'Provider quote failed'
      )
    ).toBe(
      'The network data service is rate-limited. Please retry in a few seconds.'
    )
  })

  it('rounds percentage shortcuts down to readable protocol-valid amounts', () => {
    const balance = 0.00419826468088245
    expect(
      roundedSwapFractionAmount({ balance, fraction: 0.25, assetDecimals: 18 })
    ).toBe('0.001')
    expect(
      roundedSwapFractionAmount({ balance, fraction: 0.5, assetDecimals: 18 })
    ).toBe('0.002')
    expect(
      roundedSwapFractionAmount({ balance, fraction: 1, assetDecimals: 18 })
    ).toBe('0.00419826')
    expect(
      roundedSwapFractionAmount({
        balance: 123.456789,
        fraction: 0.5,
        assetDecimals: 6
      })
    ).toBe('61.72')
  })

  it('reserves ZEC network fees from Max and honors the native note-selection limit', () => {
    const quote = {
      fromAssetOptionId: 'zec-zcash',
      gas: { nativeSymbol: 'ZEC', totalFeeNative: '0.00025' }
    } as SwapQuote
    const input = {
      balance: 0.01062433, assetDecimals: 8, assetId: 'zec', optionId: 'zec-zcash', quote
    }
    expect(maximumSwapInputAmount(input)).toBe('0.01037433')
    quote.maximumAmountIn = '0.00937433'
    expect(maximumSwapInputAmount(input)).toBe('0.00937433')
    quote.maximumAmountIn = '1'
    expect(maximumSwapInputAmount(input)).toBe('0.01062433')
    delete quote.maximumAmountIn
    expect(maximumSwapInputAmount({ ...input, balance: 0.0001 })).toBe('0')
    expect(maximumSwapInputAmount({ ...input, quote: null })).toBe('0.01062433')
  })

  it('does not deduct ETH gas from a token balance or use another source quote for Max', () => {
    const quote = {
      fromAssetOptionId: 'usdt-ethereum',
      gas: { nativeSymbol: 'ETH', totalFeeNative: '0.01' }
    } as SwapQuote
    const input = { balance: 10, assetDecimals: 6, assetId: 'usdt', optionId: 'usdt-ethereum', quote }
    expect(maximumSwapInputAmount(input)).toBe('10')
    quote.maximumAmountIn = '1'
    expect(maximumSwapInputAmount({ ...input, optionId: 'usdc-ethereum' })).toBe('10')
  })

  it('maps every supported fee currency to its wallet price and atomic precision', () => {
    expect(swapNativeFeeAsset('ZEC', 'zec-unshielded-zcash')).toEqual({ assetId: 'zec-unshielded', decimals: 8 })
    expect(swapNativeFeeAsset('ZEC', 'zec-zcash')).toEqual({ assetId: 'zec', decimals: 8 })
    expect(swapNativeFeeAsset('BTC')).toEqual({ assetId: 'btc', decimals: 8 })
    expect(swapNativeFeeAsset('BCH')).toEqual({ assetId: 'bch', decimals: 8 })
    expect(swapNativeFeeAsset('DOGE')).toEqual({ assetId: 'doge', decimals: 8 })
    expect(swapNativeFeeAsset('LTC')).toEqual({ assetId: 'ltc', decimals: 8 })
    expect(swapNativeFeeAsset('SOL')).toEqual({ assetId: 'sol', decimals: 9 })
    expect(swapNativeFeeAsset('SUI')).toEqual({ assetId: 'sui', decimals: 9 })
    expect(swapNativeFeeAsset('TRX')).toEqual({ assetId: 'trx', decimals: 6 })
    expect(swapNativeFeeAsset('XRP')).toEqual({ assetId: 'xrp', decimals: 6 })
    expect(swapNativeFeeAsset('ETH')).toEqual({ assetId: 'eth', decimals: 18 })
    expect(swapNativeFeeAsset('BNB')).toEqual({ assetId: 'bnb', decimals: 18 })
    expect(swapNativeFeeAsset('POL')).toEqual({ assetId: 'pol', decimals: 18 })
    expect(swapNativeFeeAsset('AVAX')).toEqual({ assetId: 'avax', decimals: 18 })
    expect(swapNativeFeeAsset('HYPE')).toEqual({ assetId: 'hype', decimals: 18 })
    expect(swapNativeFeeAsset('XPL')).toEqual({ assetId: 'xpl', decimals: 18 })
    expect(swapNativeFeeAsset('MON')).toEqual({ assetId: 'mon', decimals: 18 })
  })

  it('compares output and source fees on one fiat scale across token precisions', () => {
    expect(
      expectedNetFiatScore({
        amountOut: '100',
        outputPrice: 1,
        outputDecimals: 6,
        networkFeeNative: '0.001',
        nativePrice: 3_000,
        nativeDecimals: 18
      })
    ).toBe(97n * 10n ** 24n)
    expect(
      expectedNetFiatScore({
        amountOut: '1',
        outputPrice: 1,
        outputDecimals: 6,
        networkFeeNative: '0.00001',
        nativePrice: 100_000,
        nativeDecimals: 8
      })
    ).toBe(0n)
    expect(
      expectedNetFiatScore({
        amountOut: '1',
        outputPrice: 1,
        outputDecimals: 6,
        networkFeeNative: '0.005',
        nativePrice: 200,
        nativeDecimals: 9
      })
    ).toBe(0n)
  })

  it('recommends expected net proceeds instead of a stale conservative minimum', () => {
    const uniswap = expectedNetFiatScore({
      amountOut: '50.03',
      outputPrice: 1,
      outputDecimals: 6,
      networkFeeNative: '0.1253',
      nativePrice: 1,
      nativeDecimals: 6
    })
    const curve = expectedNetFiatScore({
      amountOut: '50.04',
      outputPrice: 1,
      outputDecimals: 6,
      networkFeeNative: '0.18583',
      nativePrice: 1,
      nativeDecimals: 6
    })
    expect(uniswap).not.toBeNull()
    expect(curve).not.toBeNull()
    expect(uniswap!).toBeGreaterThan(curve!)
  })

  it('does not mislabel issuer or protocol representations as Wormhole wrapped', () => {
    expect(destinationAssetFormLabel('native')).toBe(
      'native destination token'
    )
    expect(destinationAssetFormLabel('issuer-native')).toBe(
      'issuer-native destination token'
    )
    expect(destinationAssetFormLabel('wormhole-wrapped')).toBe(
      'Wormhole-wrapped destination token'
    )
    expect(destinationAssetFormLabel('protocol-wrapped')).toBe(
      'protocol-wrapped destination token'
    )
  })

  it('uses readable units for short and minute-scale routes', () => {
    expect(swapDurationLabel({ minimum: 15, maximum: 60 })).toBe(
      '~15\u201360 sec'
    )
    expect(swapDurationLabel({ minimum: 756, maximum: 1_008 })).toBe(
      '~13\u201317 min'
    )
  })

  it('warns conservatively in hours or days for routes above one hour', () => {
    expect(longSwapRouteWarningLabel({ maximum: 3_601 })).toBe('2 hours')
    expect(longSwapRouteWarningLabel({ maximum: 3 * 24 * 60 * 60 })).toBe(
      '3 days'
    )
  })

  it('categorically recommends a sub-hour route before a richer long route', () => {
    const fast = {
      estimatedDurationSeconds: { maximum: 3_600 },
      netFiatScore: 98n
    }
    const long = {
      estimatedDurationSeconds: { maximum: 3_601 },
      netFiatScore: 100n
    }
    expect(compareSwapRecommendations(fast, long)).toBeLessThan(0)
    expect(compareSwapRecommendations(long, fast)).toBeGreaterThan(0)
  })

  it('still compares proceeds when every available route is long', () => {
    expect(
      compareSwapRecommendations(
        {
          estimatedDurationSeconds: { maximum: 7_200 },
          netFiatScore: 100n
        },
        {
          estimatedDurationSeconds: { maximum: 10_800 },
          netFiatScore: 99n
        }
      )
    ).toBeLessThan(0)
  })

  it('does not recommend an eleven-minute route for one cent over a seconds-scale route', () => {
    const stargate = expectedNetFiatScore({
      amountOut: '4.98',
      outputPrice: 1,
      outputDecimals: 6,
      networkFeeNative: '0.01609',
      nativePrice: 1,
      nativeDecimals: 6
    })!
    const mayanSwift = expectedNetFiatScore({
      amountOut: '4.97',
      outputPrice: 1,
      outputDecimals: 6,
      networkFeeNative: '0.01908',
      nativePrice: 1,
      nativeDecimals: 6
    })!
    const slow = {
      estimatedDurationSeconds: { maximum: 11 * 60 },
      netFiatScore: stargate
    }
    const fast = {
      estimatedDurationSeconds: { maximum: 9 },
      netFiatScore: mayanSwift
    }
    expect(compareSwapRecommendations(fast, slow)).toBeLessThan(0)
    expect(compareSwapRecommendations(slow, fast)).toBeGreaterThan(0)
  })

  it('still recommends a materially richer route across different timeframes', () => {
    const slowerButRicher = expectedNetFiatScore({
      amountOut: '14.97',
      outputPrice: 1,
      outputDecimals: 6,
      networkFeeNative: '0.02',
      nativePrice: 1,
      nativeDecimals: 6
    })!
    const faster = expectedNetFiatScore({
      amountOut: '4.97',
      outputPrice: 1,
      outputDecimals: 6,
      networkFeeNative: '0.02',
      nativePrice: 1,
      nativeDecimals: 6
    })!
    expect(
      compareSwapRecommendations(
        {
          estimatedDurationSeconds: { maximum: 11 * 60 },
          netFiatScore: slowerButRicher
        },
        {
          estimatedDurationSeconds: { maximum: 9 },
          netFiatScore: faster
        }
      )
    ).toBeLessThan(0)
  })

  it('uses net proceeds directly when conservative ETAs are genuinely similar', () => {
    expect(
      compareSwapRecommendations(
        {
          estimatedDurationSeconds: { maximum: 12 * 60 },
          netFiatScore: 5_001n * 10n ** 21n
        },
        {
          estimatedDurationSeconds: { maximum: 10 * 60 },
          netFiatScore: 5_000n * 10n ** 21n
        }
      )
    ).toBeLessThan(0)
  })

  it('uses quoted received amount when one gas estimate is incomplete', () => {
    expect(
      compareSwapRecommendations(
        {
          estimatedDurationSeconds: { maximum: 1_200 },
          netFiatScore: null,
          receivedAtomic: 101n
        },
        {
          estimatedDurationSeconds: { maximum: 1_100 },
          netFiatScore: null,
          receivedAtomic: 100n
        }
      )
    ).toBeLessThan(0)
    expect(
      compareSwapRecommendations(
        {
          estimatedDurationSeconds: { maximum: 1_200 },
          netFiatScore: null,
          receivedAtomic: 101n
        },
        {
          estimatedDurationSeconds: { maximum: 1_100 },
          netFiatScore: 100n,
          receivedAtomic: 100n
        }
      )
    ).toBeLessThan(0)
  })

  it('keeps multiple unquoted providers stable while a changed pair loads', () => {
    expect(compareAvailableSwapRecommendations(null, null)).toBe(0)
    expect(
      compareAvailableSwapRecommendations(
        {
          estimatedDurationSeconds: { maximum: 60 },
          netFiatScore: null
        },
        null
      )
    ).toBeLessThan(0)
    expect(
      compareAvailableSwapRecommendations(
        null,
        {
          estimatedDurationSeconds: { maximum: 60 },
          netFiatScore: null
        }
      )
    ).toBeGreaterThan(0)
  })

  it('names provider-specific Solana rent without inventing Mayan ownership', () => {
    expect(routeAccountRentLabel(undefined)).toBe('Token-account rent deposit')
    expect(routeAccountRentLabel('mayan-swift-v2')).toBe(
      'Mayan state-account rent'
    )
    expect(routeAccountRentLabel('wormhole-wtt-executor')).toBe(
      'Route account rent'
    )
  })

  it('discloses output-deducted protocol fees with their exact asset and chain', () => {
    expect(
      includedProtocolFeesLabel([
        {
          label: 'Network fee',
          amount: '0.15',
          assetSymbol: 'USDC',
          networkName: 'Ethereum'
        },
        {
          label: 'Egress fee',
          amount: '0.00012',
          assetSymbol: 'BTC',
          networkName: 'Bitcoin'
        }
      ])
    ).toBe(
      'Network fee: 0.15 USDC on Ethereum \u00b7 Egress fee: 0.00012 BTC on Bitcoin'
    )
  })
})
