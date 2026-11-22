import { describe, expect, it, vi } from 'vitest'

import type {
  SwapHistoryItem,
  UnifiedCrossChainSwapOperation
} from '../src/shared/wallet'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'
import { derivePublicProfile } from '../src/main/wallet/derivation'
import type { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { createMayachainBitcoinRouteAdapter } from '../src/main/swap/mayachainBitcoinRouteAdapter'
import { MayachainZcashRouteAdapter } from '../src/main/swap/mayachainZcashRouteAdapter'
import {
  adjustMayachainDestinationQuote,
  postProcessMayachainZcashDestination,
  resolveMayachainDestinationAddress
} from '../src/main/swap/mayachainZcashDestination'
import { resolveMayachainAsset } from '../src/main/swap/mayachainConfig'
import type { MayachainRuntime } from '../src/main/swap/mayachainRuntime'
import type { SwapWalletAccess } from '../src/main/swap/swapWalletAccess'
import type { NetworkTransport } from '../src/main/network/transport'
import type { ThorchainNodeSnapshot } from '../src/main/swap/thorchainRuntime'

const NOW = 1_786_089_600_000
const BTC_SOURCE =
  '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'
const BTC_VAULT = 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'
const ZEC_FALLBACK = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs'
const ZEC_VAULT = 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh'
const ZEC_IRONWOOD =
  'u13j3q8q8f9hx2nx0w9l52dqksy4png7fgm0lqjh8ahn9enyvz5z9xnwzdcdjmpf756s2y88rnyr9px4f4k9w03sl6fr4vwsqcvg8ggfjx'
const ZEC_SAPLING =
  'zs1mrhc9y7jdh5r9ece8u5khgvj9kg0zgkxzdduyv0whkg7lkcrkx5xqem3e48avjq9wn2rukydkwn'
const SOURCE_TXID = '11'.repeat(32)
const DESTINATION_TXID = 'AB'.repeat(32)
const SHIELD_TXID = '33'.repeat(32)

function snapshot(endpoint: string, expected = '1000000'): ThorchainNodeSnapshot {
  return {
    endpoint,
    quote: {
      inbound_address: BTC_VAULT,
      inbound_confirmation_blocks: 2,
      inbound_confirmation_seconds: 600,
      outbound_delay_blocks: 0,
      outbound_delay_seconds: 0,
      fees: {
        asset: 'ZEC.ZEC',
        affiliate: '50',
        outbound: '5000',
        liquidity: '5000',
        total: '10050',
        slippage_bps: 10
      },
      expiry: Math.floor(NOW / 1_000) + 600,
      dust_threshold: '1000',
      recommended_min_amount_in: '100000',
      recommended_gas_rate: '2',
      memo: `=:z:${ZEC_FALLBACK}:990000/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.mayachain}:${ARX_SWAP_FEE_BASIS_POINTS}`,
      expected_amount_out: expected,
      streaming_swap_blocks: 1,
      streaming_swap_seconds: 6,
      total_swap_seconds: 606
    },
    inboundAddresses: [
      {
        chain: 'BTC',
        address: BTC_VAULT,
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false
      }
    ],
    sourcePool: {
      asset: 'BTC.BTC',
      short_code: 'b',
      status: 'Available',
      balance_asset: '100000000000',
      balance_rune: '200000000000',
      trading_halted: false
    },
    destinationPool: {
      asset: 'ZEC.ZEC',
      short_code: 'z',
      status: 'Available',
      balance_asset: '100000000000',
      balance_rune: '200000000000',
      trading_halted: false
    },
    queue: {
      swap: 1,
      outbound: 1,
      internal: 0,
      scheduled_outbound_value: '0',
      scheduled_outbound_clout: '0'
    },
    lastBlocks: [
      {
        chain: 'BTC',
        last_observed_in: 100,
        last_signed_out: 99,
        thorchain: 27_000_000
      }
    ],
    mimir: {}
  } as ThorchainNodeSnapshot
}

function zcashSourceSnapshot(
  endpoint: string,
  expected = '1000000'
): ThorchainNodeSnapshot {
  const base = snapshot(endpoint, expected)
  return {
    ...base,
    quote: {
      ...base.quote,
      inbound_address: ZEC_VAULT,
      fees: {
        ...base.quote.fees,
        asset: 'BTC.BTC'
      },
      memo: `=:b:${BTC_SOURCE}/${ZEC_SAPLING}:990000/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.mayachain}:${ARX_SWAP_FEE_BASIS_POINTS}`
    },
    inboundAddresses: [
      {
        chain: 'ZEC',
        address: ZEC_VAULT,
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false
      }
    ],
    sourcePool: {
      ...base.sourcePool,
      asset: 'ZEC.ZEC',
      short_code: 'z'
    },
    destinationPool: {
      ...base.destinationPool,
      asset: 'BTC.BTC',
      short_code: 'b'
    },
    lastBlocks: [
      {
        chain: 'ZEC',
        last_observed_in: 100,
        last_signed_out: 99,
        thorchain: 27_000_000
      }
    ]
  } as ThorchainNodeSnapshot
}

function completedOperation(profileId: string): UnifiedCrossChainSwapOperation {
  const timestamp = '2026-08-07T02:00:00.000Z'
  return {
    version: 2,
    id: '019fbd96-f620-7ca5-9b14-bb313f576234',
    profileId,
    providerId: 'mayachain',
    protocol: 'mayachain-swap',
    status: 'completed',
    sourceNetworkId: 'bitcoin-taproot',
    destinationNetworkId: 'zcash-mainnet',
    sourceAddress: BTC_SOURCE,
    destinationAddress: ZEC_FALLBACK,
    refundAddress: BTC_SOURCE,
    fromAssetOptionId: 'btc-bitcoin',
    toAssetOptionId: 'zec-zcash',
    amountIn: '0.1',
    amountInAtomic: '10000000',
    amountOutQuoted: '0.01',
    amountOutMinimum: '0.0098',
    amountOutMinimumAtomic: '990000',
    amountOutActual: '0.01',
    providerQuoteId: 'maya-btc-zec-test',
    quoteDeadline: '2026-08-07T02:10:00.000Z',
    preparedCommitment: `0x${'44'.repeat(32)}`,
    authorizationTransactions: [],
    sourceTransaction: {
      format: 'utxo-hex',
      txHash: SOURCE_TXID,
      rawTransaction: '00'
    },
    recovery: {
      kind: 'mayachain-inbound',
      primaryId: SOURCE_TXID
    },
    destinationTxHash: DESTINATION_TXID,
    statusMessage: 'MayaChain swap completed on the destination chain',
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: timestamp
  }
}

describe('MayaChain Zcash destination handling', () => {
  it('uses the wallet Sapling receiver without a local shielding deduction', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 6), {
      createdAt: '2026-08-07T00:00:00.000Z'
    })
    const destinationAsset = resolveMayachainAsset('zec-zcash')!
    const fallback = vi.fn().mockResolvedValue(ZEC_FALLBACK)
    const regularAddress = vi.fn().mockResolvedValue(ZEC_IRONWOOD)
    const walletAccess = {
      available: true,
      address: regularAddress,
      zcashShieldedSwapAddress: vi.fn().mockResolvedValue(ZEC_SAPLING),
      zcashTransparentFallbackAddress: fallback
    } as unknown as SwapWalletAccess

    const destination = await resolveMayachainDestinationAddress({
      walletAccess,
      profile,
      destinationAsset,
      keyMaterial: {
        seed: Buffer.alloc(64, 1),
        entropy: Buffer.alloc(32, 2)
      }
    })
    const adjusted = adjustMayachainDestinationQuote({
      destinationAsset,
      expectedOutAtomic: 1_000_000n,
      minimumOutAtomic: 990_000n
    })

    expect(destination).toBe(ZEC_SAPLING)
    expect(fallback).not.toHaveBeenCalled()
    expect(regularAddress).not.toHaveBeenCalled()
    expect(adjusted).toMatchObject({
      expectedOutAtomic: 1_000_000n,
      minimumOutAtomic: 990_000n
    })
    expect(adjusted).not.toHaveProperty('routeWarning')
  })

  it('refuses a transparent destination instead of silently scheduling a shield', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 6), {
      createdAt: '2026-08-07T00:00:00.000Z'
    })
    await expect(
      resolveMayachainDestinationAddress({
        walletAccess: {
          available: true,
          address: vi.fn().mockResolvedValue(ZEC_IRONWOOD),
          zcashShieldedSwapAddress: vi.fn().mockResolvedValue(ZEC_FALLBACK)
        } as unknown as SwapWalletAccess,
        profile,
        destinationAsset: resolveMayachainAsset('zec-zcash')!,
        keyMaterial: {
          seed: Buffer.alloc(64, 1),
          entropy: Buffer.alloc(32, 2)
        }
      })
    ).rejects.toThrow(/not a native Sapling address/iu)
  })

  it('keeps the wallet source private and gives Maya a native Sapling refund', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    try {
      const profile = derivePublicProfile(Buffer.alloc(64, 5), {
        createdAt: '2026-08-07T00:00:00.000Z'
      })
      const quoteRuntime = vi.fn().mockResolvedValue([
        zcashSourceSnapshot('https://one.example'),
        zcashSourceSnapshot('https://two.example', '999995')
      ])
      const runtime = {
        availablePoolAssets: vi
          .fn()
          .mockResolvedValue(new Set(['ZEC.ZEC', 'BTC.BTC'])),
        zcashDepositConfiguration: vi.fn().mockResolvedValue({
          vaultAddress: ZEC_VAULT,
          memoAddress: 'u1mayaprotocolmemoonly'
        }),
        quote: quoteRuntime
      } as unknown as MayachainRuntime
      const address = vi.fn(
        async (_profile, networkId: string) =>
          networkId === 'zcash-mainnet' ? ZEC_IRONWOOD : BTC_SOURCE
      )
      const fallback = vi.fn().mockResolvedValue(ZEC_FALLBACK)
      const walletAccess = {
        available: true,
        address,
        zcashShieldedSwapAddress: vi.fn().mockResolvedValue(ZEC_SAPLING),
        estimateZcashSend: vi.fn().mockResolvedValue({
          feeAtomic: '25000',
          maximumAmountAtomic: '1000000000'
        }),
        zcashTransparentFallbackAddress: fallback
      } as unknown as SwapWalletAccess
      const adapter = new MayachainZcashRouteAdapter(
        { fetch: vi.fn() } as unknown as NetworkTransport,
        { getAssetCatalog: vi.fn() } as unknown as PublicStateStore,
        runtime,
        walletAccess
      )

      await adapter.quote(
        profile,
        {
          fromAssetOptionId: 'zec-zcash',
          toAssetOptionId: 'btc-bitcoin',
          amount: '10',
          providerId: 'mayachain',
          slippage: { mode: 'auto', basisPoints: 50 }
        },
        { seed: Buffer.alloc(64, 1), entropy: Buffer.alloc(32, 2) }
      )

      expect(address).toHaveBeenCalledWith(
        profile,
        'zcash-mainnet',
        expect.any(Object)
      )
      expect(fallback).not.toHaveBeenCalled()
      expect(quoteRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          destinationAddress: BTC_SOURCE,
          refundAddress: ZEC_SAPLING,
          sourceAddress: ZEC_SAPLING,
          sourceAsset: expect.objectContaining({ poolAsset: 'ZEC.ZEC' })
        })
      )
      expect(quoteRuntime.mock.calls[0][0].refundAddress).toBe(ZEC_SAPLING)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects BTC to shielded ZEC because the destination cannot fit its 80-byte memo', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    try {
      const profile = derivePublicProfile(Buffer.alloc(64, 7), {
        createdAt: '2026-08-07T00:00:00.000Z'
      })
      const quoteRuntime = vi.fn().mockResolvedValue([
        snapshot('https://one.example'),
        snapshot('https://two.example', '999995')
      ])
      const runtime = {
        availablePoolAssets: vi
          .fn()
          .mockResolvedValue(new Set(['BTC.BTC', 'ZEC.ZEC'])),
        quote: quoteRuntime
      } as unknown as MayachainRuntime
      const fallback = vi.fn().mockResolvedValue(ZEC_FALLBACK)
      const walletAccess = {
        available: true,
        address: vi.fn(
          async (_profile, networkId: string) =>
            networkId === 'zcash-mainnet' ? ZEC_IRONWOOD : BTC_SOURCE
        ),
        zcashShieldedSwapAddress: vi.fn().mockResolvedValue(ZEC_SAPLING),
        zcashTransparentFallbackAddress: fallback
      } as unknown as SwapWalletAccess
      const adapter = createMayachainBitcoinRouteAdapter(
        { fetch: vi.fn() } as unknown as NetworkTransport,
        { getAssetCatalog: vi.fn() } as unknown as PublicStateStore,
        runtime,
        walletAccess
      )

      await expect(
        adapter.quote(
          profile,
          {
            fromAssetOptionId: 'btc-bitcoin',
            toAssetOptionId: 'zec-zcash',
            amount: '0.1',
            providerId: 'mayachain',
            slippage: { mode: 'auto', basisPoints: 50 }
          },
          { seed: Buffer.alloc(64, 1), entropy: Buffer.alloc(32, 2) }
        )
      ).rejects.toThrow(/does not support/iu)
      expect(fallback).not.toHaveBeenCalled()
      expect(quoteRuntime).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('settles a direct Sapling ZEC payout without creating a local shield', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 8), {
      createdAt: '2026-08-07T00:00:00.000Z'
    })
    const direct = {
      ...completedOperation(profile.id),
      destinationAddress: ZEC_SAPLING
    }
    const persist = vi.fn()
    const broadcast = vi.fn()
    const seed = Buffer.alloc(64, 9)

    await expect(
      postProcessMayachainZcashDestination({
        settlement: { persist } as never,
        walletAccess: {
          broadcastZcashTransparentShield: broadcast
        } as unknown as SwapWalletAccess,
        profile,
        seed,
        completed: direct
      })
    ).resolves.toEqual(direct)

    expect(persist).not.toHaveBeenCalled()
    expect(broadcast).not.toHaveBeenCalled()
    expect(seed.equals(Buffer.alloc(64))).toBe(true)
  })

  it('resumes a received ZEC payout without replaying Maya settlement and checkpoints before broadcast', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 8), {
      createdAt: '2026-08-07T00:00:00.000Z'
    })
    const operations: UnifiedCrossChainSwapOperation[] = [
      {
        ...completedOperation(profile.id),
        status: 'settling',
        completedAt: undefined,
        zcashDestinationShielding: {
          kind: 'zcash-ironwood-shield',
          transparentAddress: ZEC_FALLBACK,
          status: 'waiting',
          updatedAt: '2026-08-07T02:01:00.000Z'
        }
      }
    ]
    const history: SwapHistoryItem[] = []
    const store = {
      getCrossChainOperations: vi.fn(async () => structuredClone(operations)),
      upsertCrossChainOperation: vi.fn(
        async (operation: UnifiedCrossChainSwapOperation) => {
        operations[0] = structuredClone(operation)
        return structuredClone(operation)
        }
      ),
      appendSwapHistory: vi.fn(async (item: SwapHistoryItem) => {
        history.unshift(structuredClone(item))
        return structuredClone(item)
      }),
      getSwapHistory: vi.fn(async () => structuredClone(history))
    } as unknown as PublicStateStore
    const broadcast = vi.fn(
      async (
        input: Parameters<
          SwapWalletAccess['broadcastZcashTransparentShield']
        >[0]
      ) => {
        await input.beforeBroadcast?.(
          { transactionId: SHIELD_TXID } as never,
          { amount: '0.0099', feeAmount: '0.0001' } as never
        )
        return {
          txid: SHIELD_TXID,
          amountAtomic: '990000',
          feeAtomic: '10000'
        }
      }
    )
    const walletAccess = {
      available: true,
      broadcastZcashTransparentShield: broadcast
    } as unknown as SwapWalletAccess
    const tested = createMayachainBitcoinRouteAdapter(
      { fetch: vi.fn() } as unknown as NetworkTransport,
      store,
      {} as MayachainRuntime,
      walletAccess
    )

    const seed = Buffer.alloc(64, 9)
    await tested.getHistory(profile, seed)

    expect(broadcast).toHaveBeenCalledOnce()
    expect(seed.equals(Buffer.alloc(64))).toBe(true)
    expect(store.upsertCrossChainOperation).toHaveBeenCalledTimes(3)
    expect(operations[0]).toMatchObject({
      status: 'completed',
      completedAt: expect.any(String),
      zcashDestinationShielding: {
        kind: 'zcash-ironwood-shield',
        transparentAddress: ZEC_FALLBACK,
        status: 'submitted',
        transactionId: SHIELD_TXID,
        amountAtomic: '990000',
        feeAtomic: '10000'
      }
    })
    const waitingCheckpoint = vi.mocked(store.upsertCrossChainOperation).mock
      .calls[0][0] as UnifiedCrossChainSwapOperation
    expect(waitingCheckpoint).toMatchObject({
      status: 'completed',
      zcashDestinationShielding: {
        status: 'waiting',
        transparentAddress: ZEC_FALLBACK
      },
      statusMessage:
        'MayaChain swap completed; preparing automatic Ironwood shielding'
    })
    const signedCheckpoint = vi.mocked(store.upsertCrossChainOperation).mock
      .calls[1][0] as UnifiedCrossChainSwapOperation
    expect(signedCheckpoint.zcashDestinationShielding).toMatchObject({
      status: 'signed',
      transactionId: SHIELD_TXID
    })
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ scanTransactionId: DESTINATION_TXID.toLowerCase() })
    )
  })

  it('persists the automatic shielding failure instead of silently remaining in waiting', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 8), {
      createdAt: '2026-08-07T00:00:00.000Z'
    })
    const operation = completedOperation(profile.id)
    const persisted: UnifiedCrossChainSwapOperation[] = []
    const store = {
      getCrossChainOperations: vi.fn(async () => [structuredClone(operation)]),
      upsertCrossChainOperation: vi.fn(
        async (next: UnifiedCrossChainSwapOperation) => {
          persisted.push(structuredClone(next))
          return structuredClone(next)
        }
      ),
      appendSwapHistory: vi.fn(),
      getSwapHistory: vi.fn(async () => [])
    } as unknown as PublicStateStore
    const walletAccess = {
      available: true,
      broadcastZcashTransparentShield: vi
        .fn()
        .mockRejectedValue(
          new Error('No confirmed transparent ZEC is available to shield')
        )
    } as unknown as SwapWalletAccess
    const tested = createMayachainBitcoinRouteAdapter(
      { fetch: vi.fn() } as unknown as NetworkTransport,
      store,
      {} as MayachainRuntime,
      walletAccess
    )

    await tested.getHistory(profile, Buffer.alloc(64, 9))

    expect(persisted.at(-1)).toMatchObject({
      status: 'completed',
      zcashDestinationShielding: { status: 'waiting' },
      statusMessage:
        'MayaChain swap completed; automatic Ironwood shielding will retry: No confirmed transparent ZEC is available to shield'
    })
  })
})
