import { describe, expect, it } from 'vitest'

import type { PreparedTransactionPreview } from '../src/main/chains/foundation/preparedTransaction'
import {
  TRON_ASSET_TRX,
  TRON_ASSET_USDT
} from '../src/main/chains/tron/types'
import { existingChainIdForNetwork } from '../src/main/wallet/chainAdapterSupport'
import {
  walletAdapterAssetId,
  walletBalanceAssetIds
} from '../src/main/wallet/portfolio'
import { toTronWalletTransactionPreview } from '../src/main/wallet/transactions'
import { walletAssets } from '../src/renderer/src/features/wallet/assets'
import walletReducer, {
  applyPortfolioSnapshot,
  upsertLocalPendingTransaction
} from '../src/renderer/src/features/wallet/walletSlice'

describe('TRON wallet product mapping', () => {
  it('exposes native TRX beside the existing TRON USDT networks', () => {
    expect(walletAssets.map((asset) => asset.symbol)).toEqual([
      'BTC',
      'ETH',
      'USDT',
      'USDC',
      'DAI',
      'SOL',
      'BNB',
      'POL',
      'AVAX',
      'HYPE',
      'XPL',
      'MON',
      'TRX',
      'GRAM',
      'XRP',
      'SUI',
      'XLM',
      'APT',
      'RUNE',
      'CACAO',
      'DOGE',
      'LTC',
      'BCH',
      'XMR',
      'ZEC',
      'ZEC'
    ])
    expect(
      walletAssets
        .find((asset) => asset.id === 'usdt')
        ?.networks.map((network) => network.id)
    ).toEqual([
      'ethereum',
      'tron-mainnet',
      'solana',
      'bsc',
      'base',
      'arbitrum',
      'polygon',
      'avalanche',
      'optimism',
      'plasma'
    ])
    expect(
      walletAssets
        .find((asset) => asset.id === 'trx')
        ?.networks.map((network) => network.id)
    ).toEqual(['tron-mainnet'])
  })

  it('maps public USDT and TRX IDs to their exact TRON adapter assets', () => {
    for (const networkId of ['tron-mainnet'] as const) {
      expect(walletAdapterAssetId('usdt', networkId)).toBe(TRON_ASSET_USDT)
      expect(walletBalanceAssetIds('usdt', networkId)).toEqual([
        TRON_ASSET_USDT,
        TRON_ASSET_TRX
      ])
      expect(walletAdapterAssetId('trx', networkId)).toBe(TRON_ASSET_TRX)
      expect(walletBalanceAssetIds('trx', networkId)).toEqual([
        TRON_ASSET_TRX
      ])
      expect(() => walletAdapterAssetId('usdc', networkId)).toThrow(
        /not configured on TRON/u
      )
      expect(() => existingChainIdForNetwork(networkId)).toThrow(
        /Wallet Core/u
      )
    }
  })

  it('converts atomic TRC-20 and TRX values without exposing adapter metadata', () => {
    const preview: PreparedTransactionPreview = {
      id: '00000000-0000-4000-8000-000000000001',
      commitment: `sha256:${'a'.repeat(64)}`,
      chainId: 'tron',
      networkId: 'tron-mainnet',
      operation: 'send',
      expiresAt: '2030-01-01T00:00:00.000Z',
      intent: {
        from: 'TSource',
        to: 'TDestination',
        assetId: TRON_ASSET_USDT,
        amountAtomic: '1234500',
        fee: {
          assetId: TRON_ASSET_TRX,
          amountAtomic: '6000000',
          maximum: true
        },
        warnings: ['Maximum fee only']
      }
    }

    const result = toTronWalletTransactionPreview(preview, {
      assetId: 'usdt',
      networkId: 'tron-mainnet'
    })

    expect(result).toEqual({
      id: preview.id,
      operation: 'send',
      assetId: 'usdt',
      networkId: 'tron-mainnet',
      from: 'TSource',
      to: 'TDestination',
      amount: '1.2345',
      feeAmount: '6',
      feeSymbol: 'TRX',
      expiresAt: preview.expiresAt,
      warnings: ['Maximum fee only']
    })
    expect(result).not.toHaveProperty('commitment')
    expect(result).not.toHaveProperty('intent')
    expect(result).not.toHaveProperty('derivationPath')

    expect(
      toTronWalletTransactionPreview(
        {
          ...preview,
          intent: {
            ...preview.intent,
            assetId: TRON_ASSET_TRX,
            amountAtomic: '2500000'
          }
        },
        {
          assetId: 'trx',
          networkId: 'tron-mainnet'
        }
      )
    ).toMatchObject({
      assetId: 'trx',
      networkId: 'tron-mainnet',
      amount: '2.5',
      feeSymbol: 'TRX'
    })
  })

  it('stores the TRX fee balance separately from the displayed USDT balance', () => {
    const initial = walletReducer(undefined, { type: '@@init' })
    const next = walletReducer(
      initial,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'usdt',
            networkId: 'tron-mainnet',
            balance: '250.75',
            feeBalance: { symbol: 'TRX', balance: '18.5' },
            activity: [],
            activityComplete: false,
            updatedAt: '2030-01-01T00:00:00.000Z'
          }
        ]
      })
    )
    const tron = next.assets
      .find((asset) => asset.id === 'usdt')
      ?.networks.find((network) => network.id === 'tron-mainnet')

    expect(tron).toMatchObject({
      balance: 250.75,
      feeBalance: { symbol: 'TRX', balance: 18.5 }
    })
  })

  it('shows the accepted TRON txid as pending immediately and deduplicates confirmation', () => {
    const txid = 'ab'.repeat(32)
    const timestamp = '2030-01-01T00:00:00.000Z'
    const pending = walletReducer(
      undefined,
      upsertLocalPendingTransaction({
        assetId: 'trx',
        networkId: 'tron-mainnet',
        txid,
        amount: 2,
        counterparty: 'TDestination',
        timestamp
      })
    )
    expect(
      pending.assets
        .find((asset) => asset.id === 'trx')
        ?.networks.find((network) => network.id === 'tron-mainnet')?.transactions
    ).toEqual([
      expect.objectContaining({ txid, status: 'pending', amount: 2 })
    ])

    const confirmed = walletReducer(
      pending,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:06.000Z',
        market: [],
        networks: [
          {
            assetId: 'trx',
            networkId: 'tron-mainnet',
            balance: '8',
            activity: [
              {
                id: txid,
                txid,
                direction: 'sent',
                amount: '2',
                counterparty: 'TDestination',
                timestamp,
                status: 'confirmed'
              }
            ],
            activityComplete: false,
            updatedAt: '2030-01-01T00:00:06.000Z'
          }
        ]
      })
    )
    const transactions = confirmed.assets
      .find((asset) => asset.id === 'trx')
      ?.networks.find((network) => network.id === 'tron-mainnet')?.transactions
    expect(transactions).toHaveLength(1)
    expect(transactions?.[0]).toMatchObject({ txid, status: 'confirmed' })
  })
})
