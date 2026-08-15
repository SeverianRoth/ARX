import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ENABLED_SWAP_PROVIDER_IDS,
  SWAP_ASSET_OPTION_IDS
} from '../src/shared/wallet'
import {
  DEFAULT_SWAP_AMOUNT,
  filterSwapAssets,
  hydrateSwapAssetSelection,
  recentSwapAssetOptionIds,
  refreshSwapAssetSelection,
  swapAssets,
  swapProviders,
  terminalSwapPresentation,
  walletSwapAssets
} from '../src/renderer/src/features/swap/swapData'
import {
  customAssetToWalletAsset,
  walletAssets
} from '../src/renderer/src/features/wallet/assets'

describe('swap asset picker', () => {
  it('starts with no swap amount instead of triggering a default quote', () => {
    expect(DEFAULT_SWAP_AMOUNT).toBe('')
  })

  it('keeps chain-specific assets in the default picker order', () => {
    expect(swapAssets.map((asset) => asset.id)).toEqual(SWAP_ASSET_OPTION_IDS)
  })

  it('finds every USDT network from one symbol search', () => {
    expect(filterSwapAssets(swapAssets, 'usdt').map((asset) => asset.id)).toEqual([
      'usdt-ethereum',
      'usdt-tron',
      'usdt-solana',
      'usdt-arbitrum',
      'usdt-polygon',
      'usdt-base',
      'usdt-optimism',
      'usdt-bsc',
      'usdt-avalanche',
      'usdt-plasma'
    ])
  })

  it('also searches by network name or ticker', () => {
    const solanaResults = filterSwapAssets(swapAssets, 'solana')
    expect(solanaResults.some((asset) => asset.id === 'usdt-solana')).toBe(true)
    expect(solanaResults.some((asset) => asset.id === 'usdc-solana')).toBe(true)
    expect(solanaResults.some((asset) => asset.id === 'sol-solana')).toBe(true)
  })

  it('contains no demo balances or market prices', () => {
    expect(swapAssets.every((asset) => asset.balance === 0)).toBe(true)
    expect(swapAssets.every((asset) => asset.price === 0)).toBe(true)
  })

  it('keeps chain-specific input precision in the local asset catalog', () => {
    expect(
      swapAssets.find((asset) => asset.id === 'btc-bitcoin')?.decimals
    ).toBe(8)
    expect(
      swapAssets.find((asset) => asset.id === 'sol-solana')?.decimals
    ).toBe(9)
    expect(
      swapAssets.find((asset) => asset.id === 'usdt-bsc')?.decimals
    ).toBe(18)
    expect(
      swapAssets.find((asset) => asset.id === 'rune-thorchain')?.decimals
    ).toBe(8)
    expect(
      swapAssets.find((asset) => asset.id === 'cacao-mayachain')?.decimals
    ).toBe(10)
  })

  it('includes every wallet-native coin and a user-added token', () => {
    const custom = customAssetToWalletAsset({
      id: 'custom-0123456789abcdef01234567',
      protocol: 'evm-erc20',
      networkId: 'ethereum',
      networkName: 'Ethereum',
      environment: 'mainnet',
      adapterAssetId: '0x000000000000000000000000000000000000dEaD',
      name: 'Ethena USDe',
      symbol: 'USDe',
      decimals: 18,
      accent: '#8c8cdb',
      logoDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      createdAt: '2030-01-01T00:00:00.000Z',
      metadata: {}
    })
    custom.networks[0].balance = 12.5
    const options = walletSwapAssets([...walletAssets, custom])
    expect(options.map((asset) => asset.id)).toEqual(
      expect.arrayContaining([
        'trx-tron',
        'ton-ton',
        'xrp-xrp',
        'sui-sui',
        'xlm-stellar',
        'apt-aptos',
        'rune-thorchain',
        'cacao-mayachain',
        'doge-dogecoin',
        'ltc-litecoin',
        'bch-bitcoin-cash',
        'xmr-monero',
        'zec-zcash',
        'custom-0123456789abcdef01234567'
      ])
    )
    expect(
      options.find(
        (asset) => asset.id === 'custom-0123456789abcdef01234567'
      )
    ).toMatchObject({
      symbol: 'USDe',
      networkId: 'ethereum',
      balance: 12.5,
      logoDataUrl: 'data:image/png;base64,iVBORw0KGgo='
    })
  })

  it('binds the Maya ZEC option only to the shielded Wallet pool', () => {
    const assets = walletAssets.map((asset) => ({
      ...asset,
      networks: asset.networks.map((network) => ({
        ...network,
        balance:
          asset.id === 'zec'
            ? 1.25
            : asset.id === 'zec-unshielded'
              ? 9.5
              : network.balance
      }))
    }))
    const zcashOptions = walletSwapAssets(assets).filter(
      (asset) => asset.networkId === 'zcash-mainnet'
    )

    expect(zcashOptions).toEqual([
      expect.objectContaining({
        id: 'zec-zcash',
        assetId: 'zec',
        name: 'Zcash Shielded',
        networkName: 'Zcash Shielded',
        balance: 1.25
      })
    ])
    expect(zcashOptions).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assetId: 'zec-unshielded' })
      ])
    )
  })

  it('places the newest successfully submitted assets ahead of defaults', () => {
    expect(
      recentSwapAssetOptionIds([
        {
          id: 'failed',
          providerId: 'uniswap',
          networkId: 'ethereum',
          fromAssetOptionId: 'dai-ethereum',
          toAssetOptionId: 'eth-ethereum',
          amountIn: '1',
          txHash: `0x${'1'.repeat(64)}`,
          status: 'failed',
          timestamp: '2030-01-01T00:03:00.000Z',
          explorerUrl: `https://example.com/0x${'1'.repeat(64)}`
        },
        {
          id: 'newest',
          providerId: 'pancakeswap',
          networkId: 'bsc',
          fromAssetOptionId: 'usdt-bsc',
          toAssetOptionId: 'bnb-bsc',
          amountIn: '10',
          txHash: `0x${'2'.repeat(64)}`,
          status: 'pending',
          timestamp: '2030-01-01T00:02:00.000Z',
          explorerUrl: `https://example.com/0x${'2'.repeat(64)}`
        },
        {
          id: 'older',
          providerId: 'uniswap',
          networkId: 'ethereum',
          fromAssetOptionId: 'eth-ethereum',
          toAssetOptionId: 'usdt-bsc',
          amountIn: '1',
          txHash: `0x${'3'.repeat(64)}`,
          status: 'confirmed',
          timestamp: '2030-01-01T00:01:00.000Z',
          explorerUrl: `https://example.com/0x${'3'.repeat(64)}`
        }
      ])
    ).toEqual([
      'usdt-bsc',
      'bnb-bsc',
      'eth-ethereum'
    ])
  })

  it('never replays an already-restored pair over a later user selection', () => {
    const hydrated = hydrateSwapAssetSelection(
      swapAssets,
      'usdt-ethereum',
      0
    )
    expect(hydrated.pendingPersistedId).toBeNull()

    const refreshed = refreshSwapAssetSelection(
      swapAssets.map((asset) =>
        asset.id === 'usdc-ethereum' ? { ...asset, price: 0.9998 } : asset
      ),
      'usdc-ethereum',
      hydrated.pendingPersistedId,
      0
    )
    expect(refreshed.asset.id).toBe('usdc-ethereum')
    expect(refreshed.asset.price).toBe(0.9998)
  })

  it('waits only for a persisted custom asset that is genuinely not loaded yet', () => {
    const customId = 'custom-0123456789abcdef01234567' as const
    const hydrated = hydrateSwapAssetSelection(swapAssets, customId, 1)
    expect(hydrated.asset).toBe(swapAssets[1])
    expect(hydrated.pendingPersistedId).toBe(customId)

    const restored = refreshSwapAssetSelection(
      [
        ...swapAssets,
        {
          ...swapAssets[0],
          id: customId,
          assetId: customId,
          symbol: 'USDe',
          name: 'Ethena USDe',
          price: 1
        }
      ],
      hydrated.asset.id,
      hydrated.pendingPersistedId,
      1
    )
    expect(restored.asset.id).toBe(customId)
    expect(restored.pendingPersistedId).toBeNull()
  })
})

describe('swap provider catalog', () => {
  it('contains identities only, never fabricated quote metrics', () => {
    const providerIds = swapProviders.map((provider) => provider.id)
    expect(providerIds).toEqual(
      expect.arrayContaining([...DEFAULT_ENABLED_SWAP_PROVIDER_IDS])
    )
    expect(providerIds).not.toEqual(
      expect.arrayContaining([
        'mayan-wormhole',
        'circle-cctp',
        'wormhole-eth-bridge',
        'wormhole-usdt-bridge',
        'chainlink-ccip',
        'wormhole',
        'curve',
        'aerodrome',
        'chainflip'
      ])
    )
    expect(
      swapProviders.find((provider) => provider.id === 'pancakeswap')?.name
    ).toBe('PancakeSwap V3')
    expect(
      swapProviders.every(
        (provider) =>
          !('gasFee' in provider) &&
          !('efficiency' in provider) &&
          !('durationSeconds' in provider)
      )
    ).toBe(true)
  })
})

describe('swap terminal presentation', () => {
  it('turns a verified cross-chain settlement into an explicit success', () => {
    expect(
      terminalSwapPresentation([
        {
          id: 'settled',
          providerId: 'wormhole',
          networkId: 'solana',
          destinationNetworkId: 'bsc',
          fromAssetOptionId: 'usdt-solana',
          toAssetOptionId: 'usdt-bsc',
          amountIn: '47.257371',
          amountOut: '47.21856215',
          txHash: 'source',
          status: 'confirmed',
          timestamp: '2026-08-03T16:20:52.022Z',
          explorerUrl: 'https://solscan.io/tx/source'
        }
      ])
    ).toEqual({
      message:
        'Swap completed: 47.21856215 USDT received on BNB Smart Chain.',
      error: null
    })
  })

  it('keeps a failed terminal state visibly erroneous', () => {
    expect(
      terminalSwapPresentation([
        {
          id: 'failed',
          providerId: 'wormhole',
          networkId: 'solana',
          destinationNetworkId: 'bsc',
          fromAssetOptionId: 'usdt-solana',
          toAssetOptionId: 'usdt-bsc',
          amountIn: '1',
          txHash: 'source',
          status: 'failed',
          statusMessage: 'Settlement failed',
          timestamp: '2026-08-03T16:20:52.022Z',
          explorerUrl: 'https://solscan.io/tx/source'
        }
      ])
    ).toEqual({ message: null, error: 'Settlement failed' })
  })
})
