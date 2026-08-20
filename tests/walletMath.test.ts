import { describe, expect, it } from 'vitest'
import type { WalletPortfolioSnapshot } from '../src/shared/wallet'
import { walletAssets } from '../src/renderer/src/features/wallet/assets'
import type { WalletAsset } from '../src/renderer/src/features/wallet/types'
import walletReducer, {
  applyAssetCatalog,
  applyLocalEvmBroadcastSpend,
  applyPortfolioSnapshot,
  selectAsset,
  selectNetwork
} from '../src/renderer/src/features/wallet/walletSlice'
import {
  getAggregateBalance,
  getAssetFiatBalance,
  getNetworkFiatBalance,
  getPortfolioFiatBalance,
  resolvePreferredNetwork
} from '../src/renderer/src/features/wallet/walletMath'
import { shouldShowImmediatePending } from '../src/renderer/src/features/wallet/transactionPolicy'
import { formatTokenAmount } from '../src/renderer/src/features/wallet/format'
import { createCustomEvmNativeAsset } from '../src/main/wallet/customAssets'
import type { CustomEvmNetworkDefinition } from '../src/shared/assets'

describe('wallet network selection', () => {
  it('prefers the latest-used network even when another network has more balance', () => {
    const source = walletAssets.find((asset) => asset.id === 'usdt')!
    const usdt: WalletAsset = {
      ...source,
      lastUsedNetwork: 'solana',
      networks: source.networks.map((network) => ({
        ...network,
        balance: network.id === 'ethereum' ? 100 : network.id === 'solana' ? 1 : 0
      }))
    }

    expect(usdt).toBeDefined()
    expect(resolvePreferredNetwork(usdt)).toBe('solana')
  })

  it('uses the network with the largest balance when there is no usage history', () => {
    const dai = walletAssets.find((asset) => asset.id === 'dai')

    expect(dai).toBeDefined()
    expect(resolvePreferredNetwork(dai!)).toBe('ethereum')
  })

  it('falls back to the configured default when all network balances are zero', () => {
    const source = walletAssets.find((asset) => asset.id === 'dai')!
    const emptyAsset: WalletAsset = {
      ...source,
      networks: source.networks.map((network) => ({
        ...network,
        balance: 0
      }))
    }

    expect(resolvePreferredNetwork(emptyAsset)).toBe('ethereum')
  })

  it('does not ship fake mainnet usage history', () => {
    expect(walletAssets.every((asset) => asset.lastUsedNetwork === undefined)).toBe(
      true
    )
  })

  it('re-evaluates an unchosen asset after funded balances arrive', () => {
    let state = walletReducer(undefined, { type: '@@init' })
    state = walletReducer(state, selectAsset('usdt'))

    expect(state.selectedNetworks.usdt).toBeUndefined()

    const snapshot: WalletPortfolioSnapshot = {
      updatedAt: '2030-01-01T00:00:00.000Z',
      market: [],
      networks: [
        {
          assetId: 'usdt',
          networkId: 'ethereum',
          balance: '0',
          activity: [],
          activityComplete: true,
          updatedAt: '2030-01-01T00:00:00.000Z'
        },
        {
          assetId: 'usdt',
          networkId: 'bsc',
          balance: '1.967615057',
          activity: [],
          activityComplete: true,
          updatedAt: '2030-01-01T00:00:00.000Z'
        }
      ]
    }
    state = walletReducer(state, applyPortfolioSnapshot(snapshot))

    const usdt = state.assets.find((asset) => asset.id === 'usdt')
    expect(usdt).toBeDefined()
    expect(state.selectedNetworks.usdt).toBe('bsc')
    expect(resolvePreferredNetwork(usdt!)).toBe('bsc')
  })

  it('keeps an explicit network choice as real usage history', () => {
    let state = walletReducer(undefined, { type: '@@init' })
    state = walletReducer(
      state,
      selectNetwork({ assetId: 'ton', networkId: 'ton-mainnet' })
    )

    expect(state.selectedNetworks.ton).toBe('ton-mainnet')
    expect(
      state.assets.find((asset) => asset.id === 'ton')?.lastUsedNetwork
    ).toBe('ton-mainnet')
  })
})

describe('wallet balance aggregation', () => {
  it('immediately applies an accepted EVM token send and its native gas reservation', () => {
    let state = walletReducer(
      undefined,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'eth',
            networkId: 'ethereum',
            balance: '0.001',
            activity: [],
            activityComplete: false,
            updatedAt: '2030-01-01T00:00:00.000Z'
          },
          {
            assetId: 'usdt',
            networkId: 'ethereum',
            balance: '10',
            activity: [],
            activityComplete: false,
            updatedAt: '2030-01-01T00:00:00.000Z'
          }
        ]
      })
    )

    state = walletReducer(
      state,
      applyLocalEvmBroadcastSpend({
        assetId: 'usdt',
        networkId: 'ethereum',
        amount: '1',
        feeAmount: '0.000013325',
        nativeAssetId: 'eth'
      })
    )

    expect(
      state.assets
        .find((asset) => asset.id === 'usdt')
        ?.networks.find((network) => network.id === 'ethereum')?.balance
    ).toBe(9)
    expect(
      state.assets
        .find((asset) => asset.id === 'eth')
        ?.networks.find((network) => network.id === 'ethereum')?.balance
    ).toBeCloseTo(0.000986675, 12)
  })

  it('does not round a real small Monero or Bitcoin balance down to zero', () => {
    expect(formatTokenAmount(0.003456789012, 'XMR')).toBe('0.00346')
    expect(formatTokenAmount(0.00000001, 'BTC')).toBe('0.00000001')
    expect(formatTokenAmount(0, 'XMR')).toBe('0')
  })

  it('applies a contract-resolved price to a custom token balance', () => {
    const customId = 'custom-0123456789abcdef01234567' as const
    let state = walletReducer(
      undefined,
      applyAssetCatalog({
        version: 1,
        profileId: 'a'.repeat(24),
        hiddenAssetIds: [],
        customEvmNetworks: [],
        customAssets: [
          {
            id: customId,
            protocol: 'evm-erc20',
            networkId: 'ethereum',
            networkName: 'Ethereum',
            environment: 'mainnet',
            adapterAssetId:
              'evm:erc20:0x4c9edd5852cd905f086c759e8383e09bff1e68b3',
            name: 'Ethena USDe',
            symbol: 'USDe',
            decimals: 18,
            accent: '#ededed',
            createdAt: '2030-01-01T00:00:00.000Z',
            metadata: {
              contractAddress: '0x4C9EDD5852cd905f086C759E8383e09bff1E68B3'
            }
          }
        ]
      })
    )
    state = walletReducer(
      state,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:01.000Z',
        market: [],
        networks: [
          {
            assetId: customId,
            networkId: 'ethereum',
            balance: '99.89',
            priceUsd: 0.9995,
            activity: [],
            activityComplete: false,
            updatedAt: '2030-01-01T00:00:01.000Z'
          }
        ]
      })
    )

    const custom = state.assets.find((asset) => asset.id === customId)
    expect(custom?.price).toBe(0.9995)
    expect(getAssetFiatBalance(custom!)).toBeCloseTo(99.840055)
  })

  it('merges an ETH-native custom chain into ETH and routes its custom balance updates', () => {
    const network: CustomEvmNetworkDefinition = {
      id: 'custom-evm-111111111111111111111111',
      name: 'Custom Rollup',
      rpcUrl: 'https://rpc.example.com',
      chainId: 1_337,
      nativeSymbol: 'ETH',
      explorerUrl: 'https://explorer.example.com',
      supportsEip1559: true,
      createdAt: '2030-01-01T00:00:00.000Z'
    }
    const native = createCustomEvmNativeAsset(network)
    let state = walletReducer(
      undefined,
      applyAssetCatalog({
        version: 1,
        profileId: 'a'.repeat(24),
        hiddenAssetIds: [],
        customAssets: [native],
        customEvmNetworks: [network]
      })
    )
    const eth = state.assets.find((asset) => asset.id === 'eth')!
    expect(state.assets.some((asset) => asset.id === native.id)).toBe(false)
    expect(
      eth.networks.find((candidate) => candidate.id === network.id)
    ).toMatchObject({
      name: network.name,
      customAsset: { id: native.id, protocol: 'evm-native' }
    })
    expect(state.customEvmNetworks).toEqual([network])

    state = walletReducer(
      state,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:01.000Z',
        market: [],
        networks: [
          {
            assetId: native.id,
            networkId: network.id,
            balance: '0.5',
            activity: [],
            activityComplete: false,
            updatedAt: '2030-01-01T00:00:01.000Z'
          }
        ]
      })
    )
    expect(
      state.assets
        .find((asset) => asset.id === 'eth')
        ?.networks.find((candidate) => candidate.id === network.id)?.balance
    ).toBe(0.5)

    state = walletReducer(
      state,
      applyLocalEvmBroadcastSpend({
        assetId: native.id,
        networkId: network.id,
        amount: '0.1',
        feeAmount: '0.001',
        nativeAssetId: native.id
      })
    )
    expect(
      state.assets
        .find((asset) => asset.id === 'eth')
        ?.networks.find((candidate) => candidate.id === network.id)?.balance
    ).toBeCloseTo(0.399, 12)
  })

  it('shows a multichain asset total in the asset list model', () => {
    const source = walletAssets.find((asset) => asset.id === 'usdt')!
    const usdt: WalletAsset = {
      ...source,
      networks: source.networks.map((network) => ({
        ...network,
        balance:
          network.id === 'ethereum'
            ? 6_420.75
            : network.id === 'bsc'
              ? 2_180.4
              : network.id === 'solana'
                ? 990.1
                : 0
      }))
    }

    expect(getAggregateBalance(usdt)).toBeCloseTo(9_591.25)
    expect(getAssetFiatBalance({ ...usdt, price: 1 })).toBeCloseTo(9_591.25)
  })

  it('values every shipped network as mainnet funds', () => {
    expect(getNetworkFiatBalance('tron-mainnet', 1_000, 1)).toBe(1_000)

    const source = walletAssets.find((asset) => asset.id === 'usdt')!
    const mainnetAsset: WalletAsset = {
      ...source,
      price: 1,
      networks: source.networks.map((network) => ({
        ...network,
        balance:
          network.id === 'ethereum'
            ? 4_443.618631
            : network.id === 'tron-mainnet'
              ? 998.928773
              : 0
      }))
    }

    expect(getAggregateBalance(mainnetAsset)).toBeCloseTo(5_442.547404)
    expect(getAssetFiatBalance(mainnetAsset)).toBeCloseTo(5_442.547404)
    expect(getPortfolioFiatBalance([mainnetAsset])).toBeCloseTo(5_442.547404)
  })

  it('keeps the requested default asset order', () => {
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
    expect(walletAssets.find((asset) => asset.id === 'ton')).toMatchObject({
      name: 'Gram',
      symbol: 'GRAM',
      defaultNetwork: 'ton-mainnet'
    })
  })

  it('starts with a finite zero balance instead of demo funds', () => {
    expect(getPortfolioFiatBalance(walletAssets)).toBe(0)
    expect(Number.isFinite(getPortfolioFiatBalance(walletAssets))).toBe(true)
  })
})

describe('wallet activity snapshot coverage', () => {
  it('shows accepted EVM sends immediately, including custom EVM networks', () => {
    expect(shouldShowImmediatePending('ethereum')).toBe(true)
    expect(shouldShowImmediatePending('bsc')).toBe(true)
    expect(
      shouldShowImmediatePending('custom-evm-0123456789abcdef01234567')
    ).toBe(true)
  })

  it('keeps balances and merges durable pending activity during an RPC error', () => {
    let state = walletReducer(
      undefined,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'eth',
            networkId: 'ethereum',
            balance: '2',
            feeBalance: { symbol: 'ETH', balance: '2' },
            activity: [],
            activityComplete: true,
            updatedAt: '2030-01-01T00:00:00.000Z'
          }
        ]
      })
    )
    const txid = `0x${'7'.repeat(64)}`
    state = walletReducer(
      state,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:01:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'eth',
            networkId: 'ethereum',
            balance: '0',
            activity: [
              {
                id: txid,
                txid,
                direction: 'sent',
                amount: '0.1',
                counterparty: `0x${'8'.repeat(40)}`,
                timestamp: '2030-01-01T00:00:30.000Z',
                status: 'pending',
                replaceable: true
              }
            ],
            activityComplete: false,
            updatedAt: '2030-01-01T00:01:00.000Z',
            error: 'RPC unavailable'
          }
        ]
      })
    )

    const network = state.assets
      .find((asset) => asset.id === 'eth')
      ?.networks.find((candidate) => candidate.id === 'ethereum')
    expect(network).toMatchObject({
      balance: 2,
      feeBalance: { symbol: 'ETH', balance: 2 }
    })
    expect(network?.transactions).toEqual([
      expect.objectContaining({ txid, status: 'pending', replaceable: true })
    ])
  })

  it('preserves known history while an incomplete refresh adds a pending send', () => {
    let state = walletReducer(undefined, { type: '@@init' })
    state = walletReducer(
      state,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'eth',
            networkId: 'ethereum',
            balance: '1',
            activityComplete: true,
            updatedAt: '2030-01-01T00:00:00.000Z',
            activity: [
              {
                id: 'confirmed',
                txid: `0x${'1'.repeat(64)}`,
                direction: 'received',
                amount: '1',
                counterparty: `0x${'2'.repeat(40)}`,
                timestamp: '2029-12-31T23:00:00.000Z',
                status: 'confirmed'
              }
            ]
          }
        ]
      })
    )
    state = walletReducer(
      state,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:01:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'eth',
            networkId: 'ethereum',
            balance: '0.9',
            activityComplete: false,
            updatedAt: '2030-01-01T00:01:00.000Z',
            activity: [
              {
                id: 'pending',
                txid: `0x${'3'.repeat(64)}`,
                direction: 'sent',
                amount: '0.1',
                counterparty: `0x${'4'.repeat(40)}`,
                timestamp: '2029-12-31T22:00:00.000Z',
                status: 'pending'
              }
            ]
          }
        ]
      })
    )

    const transactions = state.assets
      .find((asset) => asset.id === 'eth')
      ?.networks.find((network) => network.id === 'ethereum')?.transactions
    expect(transactions?.map((transaction) => transaction.id)).toEqual([
      'pending',
      'confirmed'
    ])
  })

  it('replaces preserved rows once complete indexer coverage returns', () => {
    let state = walletReducer(undefined, { type: '@@init' })
    const incomplete: WalletPortfolioSnapshot = {
      updatedAt: '2030-01-01T00:00:00.000Z',
      market: [],
      networks: [
        {
          assetId: 'eth',
          networkId: 'ethereum',
          balance: '1',
          activityComplete: false,
          updatedAt: '2030-01-01T00:00:00.000Z',
          activity: [
            {
              id: 'pending',
              txid: `0x${'5'.repeat(64)}`,
              direction: 'sent',
              amount: '0.1',
              counterparty: `0x${'6'.repeat(40)}`,
              timestamp: '2030-01-01T00:00:00.000Z',
              status: 'pending'
            }
          ]
        }
      ]
    }
    state = walletReducer(state, applyPortfolioSnapshot(incomplete))
    state = walletReducer(
      state,
      applyPortfolioSnapshot({
        ...incomplete,
        updatedAt: '2030-01-01T00:02:00.000Z',
        networks: [
          {
            ...incomplete.networks[0],
            activityComplete: true,
            activity: []
          }
        ]
      })
    )

    expect(
      state.assets
        .find((asset) => asset.id === 'eth')
        ?.networks.find((network) => network.id === 'ethereum')?.transactions
    ).toEqual([])
  })

  it('preserves complete chain-authoritative activity order over block timestamps', () => {
    const state = walletReducer(
      undefined,
      applyPortfolioSnapshot({
        updatedAt: '2030-01-01T00:00:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'btc',
            networkId: 'bitcoin-taproot',
            balance: '0.0001',
            activityComplete: true,
            updatedAt: '2030-01-01T00:00:00.000Z',
            activity: [
              {
                id: 'latest-height',
                txid: 'latest-height',
                direction: 'sent',
                amount: '0.00001',
                counterparty: 'external',
                timestamp: '2029-12-31T20:00:00.000Z',
                status: 'confirmed'
              },
              {
                id: 'older-height',
                txid: 'older-height',
                direction: 'received',
                amount: '0.00002',
                counterparty: 'external',
                timestamp: '2030-01-01T01:00:00.000Z',
                status: 'confirmed'
              }
            ]
          }
        ]
      })
    )

    expect(
      state.assets
        .find((asset) => asset.id === 'btc')
        ?.networks.find((network) => network.id === 'bitcoin-taproot')
        ?.transactions.map((transaction) => transaction.id)
    ).toEqual(['latest-height', 'older-height'])
  })
})
