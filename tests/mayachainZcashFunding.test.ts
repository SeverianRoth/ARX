import { describe, expect, it, vi } from 'vitest'

import type { WalletPublicProfile } from '../src/shared/wallet'
import type { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import type { SwapWalletAccess } from '../src/main/swap/swapWalletAccess'
import type { ThorchainNodeSnapshot } from '../src/main/swap/thorchainRuntime'
import type { MayachainRuntime } from '../src/main/swap/mayachainRuntime'
import { MayachainZcashRouteAdapter } from '../src/main/swap/mayachainZcashRouteAdapter'
import { maximumSwapInputAmount } from '../src/renderer/src/features/swap/swapPresentation'

const OWNER = 'u1' + 'q'.repeat(90)
const REFUND = 'zs1mrhc9y7jdh5r9ece8u5khgvj9kg0zgkxzdduyv0whkg7lkcrkx5xqem3e48avjq9wn2rukydkwn'
const VAULT = 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh'
const DESTINATION = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
const MEMO_ADDRESS = 'u1' + 'p'.repeat(90)
const MEMO = '=:b:' + DESTINATION + '/' + REFUND + ':27969/1/0'

function fixture(endpoint: string): ThorchainNodeSnapshot {
  return {
    endpoint, affiliateBasisPoints: 0, useProtocolMinimum: true,
    quote: {
      inbound_address: VAULT, expiry: Math.floor(Date.now() / 1000) + 600,
      memo: MEMO, expected_amount_out: '28261', dust_threshold: '1000',
      recommended_min_amount_in: '1530000', recommended_gas_rate: '1',
      fees: { asset: 'BTC.BTC', affiliate: '0', total: '1051', outbound: '993', liquidity: '58', slippage_bps: 19 }
    },
    inboundAddresses: [{ chain: 'ZEC', address: VAULT, gas_rate: '1', halted: false }],
    sourcePool: { asset: 'ZEC.ZEC', status: 'Available', balance_asset: '100000000000', balance_rune: '200000000000' },
    destinationPool: { asset: 'BTC.BTC', status: 'Available', balance_asset: '10000000000', balance_rune: '200000000000', short_code: 'b' },
    queue: { swap: 0, outbound: 0, internal: 0, scheduled_outbound_value: '0', scheduled_outbound_clout: '0' },
    lastBlocks: [{ chain: 'ZEC', last_observed_in: 100, last_signed_out: 99, thorchain: 27000000 }],
    mimir: {}
  }
}

describe('Maya shielded Zcash funding', () => {
  it('uses the native fee and funded Max while keeping the zero-affiliate protocol quote', async () => {
    const estimateZcashSend = vi.fn(async () => ({ feeAtomic: '25000', maximumAmountAtomic: '1037433' }))
    const broadcastNativeTransfer = vi.fn()
    const access = {
      available: true,
      address: vi.fn(async (_profile, networkId) => networkId === 'zcash-mainnet' ? OWNER : DESTINATION),
      zcashShieldedSwapAddress: vi.fn(async () => REFUND),
      estimateZcashSend, broadcastNativeTransfer
    } as unknown as SwapWalletAccess
    const runtime = {
      availablePoolAssets: vi.fn(async () => new Set(['ZEC.ZEC', 'BTC.BTC'])),
      zcashDepositConfiguration: vi.fn(async () => ({ vaultAddress: VAULT, memoAddress: MEMO_ADDRESS })),
      quote: vi.fn(async () => [fixture('https://one.example'), fixture('https://two.example')])
    } as unknown as MayachainRuntime
    const adapter = new MayachainZcashRouteAdapter(BLOCKED_NETWORK_TRANSPORT, {} as PublicStateStore, runtime, access)
    const quote = await adapter.quote({ id: 'a'.repeat(24) } as WalletPublicProfile, {
      fromAssetOptionId: 'zec-zcash', toAssetOptionId: 'btc-bitcoin', amount: '0.01062433',
      slippage: { mode: 'auto', basisPoints: 50 }
    }, { seed: Buffer.alloc(64, 1), entropy: Buffer.alloc(32, 2) })
    expect(estimateZcashSend).toHaveBeenCalledWith(expect.objectContaining({
      amount: '0.01062433', to: VAULT, memo: MEMO, memoRecipient: MEMO_ADDRESS
    }))
    expect(quote.gas).toMatchObject({ networkFeeNative: '0.00025', totalFeeNative: '0.00025', feeEstimateComplete: true })
    expect(quote.maximumAmountIn).toBe('0.01037433')
    expect(quote.arxFee).toBeUndefined()
    expect(maximumSwapInputAmount({
      balance: 0.01062433, assetDecimals: 8, assetId: 'zec', optionId: 'zec-zcash', quote
    })).toBe('0.01037433')
    expect(broadcastNativeTransfer).not.toHaveBeenCalled()
    adapter.dispose()
  })
})
