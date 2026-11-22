import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WalletPublicProfile, WalletTransactionPreview, UnifiedCrossChainSwapOperation } from '../src/shared/wallet'
import type { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import type { SwapWalletAccess } from '../src/main/swap/swapWalletAccess'
import type { ThorchainNodeSnapshot, ThorchainRuntime } from '../src/main/swap/thorchainRuntime'
import { ThorchainProductRouteAdapter } from '../src/main/swap/thorchainProductRouteAdapter'
import { ThorchainSettlementTracker } from '../src/main/swap/thorchainSettlementTracker'

const OWNER = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs'
const VAULT = 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh'
const DESTINATION = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
const MEMO = `=:b:${DESTINATION}:27969/1/0`
const TXID = 'ab'.repeat(32)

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

afterEach(() => vi.restoreAllMocks())

describe('THORChain transparent Zcash source integration', () => {
  it('prices zatoshis correctly, spends only the transparent asset, and persists before relay', async () => {
    const events: string[] = []
    const snapshots = [fixture('https://one.example'), fixture('https://two.example')] as const
    const runtime = {
      quote: vi.fn(async () => snapshots),
      inboundAddresses: vi.fn(async () => snapshots.map((snapshot) => snapshot.inboundAddresses))
    } as unknown as ThorchainRuntime
    const operations: UnifiedCrossChainSwapOperation[] = []
    const store = {
      getCrossChainOperations: vi.fn(async () => []),
      upsertCrossChainOperation: vi.fn(async (operation: UnifiedCrossChainSwapOperation) => {
        operations.push(operation)
        events.push(operation.status)
      }),
      appendSwapHistory: vi.fn()
    } as unknown as PublicStateStore
    vi.spyOn(ThorchainSettlementTracker.prototype, 'track').mockImplementation(async (operation) => operation)
    const preview = {
      from: OWNER, amount: '0.005', feeAmount: '0.00025'
    } as WalletTransactionPreview
    const broadcastNativeTransfer = vi.fn(async (input) => {
      expect(input.assetId).toBe('zec-unshielded')
      expect(input.to).toBe(VAULT)
      expect(input.memo).toBe(MEMO)
      await input.validatePreview(preview)
      await input.beforeBroadcast({ transactionId: TXID, signedFormat: 'zcash-reference', signedTransactionBase64: 'dGVzdA==' })
      events.push('relay')
      return { txid: TXID, feeAmount: '0.00025', feeSymbol: 'ZEC' }
    })
    const access = {
      available: true,
      thorchainAddress: vi.fn(async (_profile, networkId) => networkId === 'zcash-mainnet' ? OWNER : DESTINATION),
      broadcastNativeTransfer
    } as unknown as SwapWalletAccess
    const profile = { id: 'a'.repeat(24), accountIndex: 0 } as WalletPublicProfile
    const adapter = new ThorchainProductRouteAdapter(BLOCKED_NETWORK_TRANSPORT, store, runtime, access)
    const quote = await adapter.quote(profile, {
      fromAssetOptionId: 'zec-unshielded-zcash', toAssetOptionId: 'btc-bitcoin', amount: '0.005',
      slippage: { mode: 'auto', basisPoints: 50 }
    }, { seed: Buffer.alloc(64, 1), entropy: Buffer.alloc(32, 2) })
    expect(quote.gas.networkFeeNative).toBe('0.00025')
    expect(quote.gas.nativeSymbol).toBe('ZEC')
    expect(quote.arxFee).toBeUndefined()
    expect(runtime.quote).toHaveBeenCalledWith(expect.objectContaining({ refundAddress: undefined, amountThorAtomic: 500_000n }))
    await expect(adapter.execute(profile, Buffer.alloc(64, 1), quote.id, Buffer.alloc(32, 2))).resolves.toMatchObject({ txHash: TXID })
    expect(events.indexOf('source-signed')).toBeLessThan(events.indexOf('relay'))
    expect(operations[0]).toMatchObject({ fromAssetOptionId: 'zec-unshielded-zcash', sourceAddress: OWNER, refundAddress: OWNER })
    adapter.dispose()
  })
})
