import { describe, expect, it } from 'vitest'
import {
  findSwapHistoryTransaction,
  newlyTerminalSwapHistory,
  resolveSwapBalanceTargets,
  snapshotSwapHistoryStatuses
} from '../src/renderer/src/features/swap/swapBalanceRefresh'
import {
  swapAssets,
  walletSwapAssets
} from '../src/renderer/src/features/swap/swapData'
import {
  customAssetToWalletAsset,
  walletAssets
} from '../src/renderer/src/features/wallet/assets'

describe('post-swap balance refresh targeting', () => {
  it('refreshes only the exact source and destination network legs', () => {
    expect(
      resolveSwapBalanceTargets(
        swapAssets,
        'usdt-polygon',
        'eth-ethereum'
      )
    ).toEqual([
      { assetId: 'usdt', networkId: 'polygon' },
      { assetId: 'eth', networkId: 'ethereum' }
    ])
  })

  it('deduplicates a same-network same-asset route', () => {
    expect(
      resolveSwapBalanceTargets(
        swapAssets,
        'usdt-polygon',
        'usdt-polygon'
      )
    ).toEqual([{ assetId: 'usdt', networkId: 'polygon' }])
  })

  it('retains a user-added token as a refresh target', () => {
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
      createdAt: '2030-01-01T00:00:00.000Z',
      metadata: {}
    })
    const assets = walletSwapAssets([...walletAssets, custom])

    expect(
      resolveSwapBalanceTargets(
        assets,
        'custom-0123456789abcdef01234567',
        'usdt-ethereum'
      )
    ).toEqual([
      {
        assetId: 'custom-0123456789abcdef01234567',
        networkId: 'ethereum'
      },
      { assetId: 'usdt', networkId: 'ethereum' }
    ])
  })

  it('matches a submitted transaction case-insensitively', () => {
    const item = {
      id: 'settled',
      providerId: 'mayan-swift' as const,
      networkId: 'polygon' as const,
      destinationNetworkId: 'ethereum' as const,
      fromAssetOptionId: 'usdt-polygon' as const,
      toAssetOptionId: 'eth-ethereum' as const,
      amountIn: '16',
      amountOut: '0.0079',
      txHash: `0x${'a'.repeat(64)}`,
      status: 'confirmed' as const,
      timestamp: '2030-01-01T00:00:00.000Z',
      explorerUrl: `https://example.com/0x${'a'.repeat(64)}`
    }

    expect(
      findSwapHistoryTransaction([item], `0x${'A'.repeat(64)}`)
    ).toBe(item)
  })

  it('detects durable swap transitions into a terminal status', () => {
    const pending = {
      id: 'settling',
      providerId: 'mayan-swift' as const,
      networkId: 'polygon' as const,
      destinationNetworkId: 'bsc' as const,
      fromAssetOptionId: 'usdt-polygon' as const,
      toAssetOptionId: 'usdt-bsc' as const,
      amountIn: '20',
      amountOut: '19.9',
      txHash: `0x${'b'.repeat(64)}`,
      status: 'pending' as const,
      timestamp: '2030-01-01T00:00:00.000Z',
      explorerUrl: `https://example.com/0x${'b'.repeat(64)}`
    }

    expect(newlyTerminalSwapHistory([pending], null)).toEqual([])
    const previous = snapshotSwapHistoryStatuses([pending])
    const confirmed = { ...pending, status: 'confirmed' as const }
    expect(newlyTerminalSwapHistory([confirmed], previous)).toEqual([
      confirmed
    ])
    expect(
      newlyTerminalSwapHistory(
        [confirmed],
        snapshotSwapHistoryStatuses([confirmed])
      )
    ).toEqual([])

    const newlyRecovered = {
      ...confirmed,
      id: 'recovered-terminal',
      txHash: `0x${'c'.repeat(64)}`
    }
    expect(
      newlyTerminalSwapHistory([confirmed, newlyRecovered], previous)
    ).toEqual([confirmed, newlyRecovered])
  })
})
