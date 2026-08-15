import { describe, expect, it } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import {
  customAssetMarketKey,
  fetchCustomAssetMarket,
  fetchWalletMarket
} from '../src/main/wallet/portfolio'
import type { CustomAssetDefinition } from '../src/shared/assets'

function marketTransport(
  fetch: NetworkTransport['fetch']
): NetworkTransport {
  return {
    fetch,
    getEthersUrl: async () => {
      throw new Error('Unexpected Ethers transport request')
    },
    connectTls: async () => {
      throw new Error('Unexpected TLS transport request')
    }
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('wallet fiat market feed', () => {
  it('loads current prices and uses the current Polygon ecosystem token id', async () => {
    const urls: string[] = []
    const transport = marketTransport(async (input) => {
      urls.push(input)
      return jsonResponse({
        ethereum: { usd: 1_900, usd_24h_change: 2.5 },
        'polygon-ecosystem-token': { usd: 0.08, usd_24h_change: -1.25 }
      })
    })

    await expect(fetchWalletMarket(transport, ['eth', 'pol'])).resolves.toEqual([
      { assetId: 'eth', priceUsd: 1_900, dayChangePercent: 2.5 },
      { assetId: 'pol', priceUsd: 0.08, dayChangePercent: -1.25 }
    ])
    expect(urls).toHaveLength(1)
    expect(decodeURIComponent(urls[0])).toContain(
      'ids=ethereum,polygon-ecosystem-token'
    )
  })

  it('falls back through the same injected transport when CoinGecko is unavailable', async () => {
    const urls: string[] = []
    const transport = marketTransport(async (input) => {
      urls.push(input)
      if (input.startsWith('https://api.coingecko.com/')) {
        return jsonResponse({ status: 'rate limited' }, 429)
      }
      if (input.startsWith('https://coins.llama.fi/')) {
        return jsonResponse({
          coins: {
            'coingecko:ethereum': { price: 1_875.5 },
            'coingecko:tether': { price: 0.9997 }
          }
        })
      }
      throw new Error(`Unexpected market URL: ${input}`)
    })

    await expect(fetchWalletMarket(transport, ['eth', 'usdt'])).resolves.toEqual([
      { assetId: 'eth', priceUsd: 1_875.5 },
      { assetId: 'usdt', priceUsd: 0.9997 }
    ])
    expect(urls).toHaveLength(2)
    expect(decodeURIComponent(urls[1])).toContain(
      '/coingecko:ethereum,coingecko:tether'
    )
  })

  it('keeps valid primary prices while filling only missing assets from fallback', async () => {
    const transport = marketTransport(async (input) => {
      if (input.startsWith('https://api.coingecko.com/')) {
        return jsonResponse({ ethereum: { usd: 1_850, usd_24h_change: 1 } })
      }
      return jsonResponse({
        coins: {
          'coingecko:usd-coin': { price: 0.9999 }
        }
      })
    })

    await expect(fetchWalletMarket(transport, ['eth', 'usdc'])).resolves.toEqual([
      { assetId: 'eth', priceUsd: 1_850, dayChangePercent: 1 },
      { assetId: 'usdc', priceUsd: 0.9999 }
    ])
  })

  it('prices a user-added ERC-20 by authenticated network and contract identity', async () => {
    const usde: CustomAssetDefinition = {
      id: 'custom-0123456789abcdef01234567',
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
    const urls: string[] = []
    const transport = marketTransport(async (input) => {
      urls.push(input)
      return jsonResponse({
        coins: {
          'ethereum:0x4c9edd5852cd905f086c759e8383e09bff1e68b3': {
            price: 0.9994
          }
        }
      })
    })

    expect(customAssetMarketKey(usde)).toBe(
      'ethereum:0x4C9EDD5852cd905f086C759E8383e09bff1E68B3'
    )
    await expect(fetchCustomAssetMarket(transport, usde)).resolves.toEqual({
      priceUsd: 0.9994
    })
    expect(decodeURIComponent(urls[0])).toContain(
      '/ethereum:0x4C9EDD5852cd905f086C759E8383e09bff1E68B3'
    )
  })

  it('does not guess a custom-network price by token symbol', async () => {
    const asset: CustomAssetDefinition = {
      id: 'custom-1123456789abcdef01234567',
      protocol: 'evm-erc20',
      networkId: 'custom-evm-1123456789abcdef01234567',
      networkName: 'Private EVM',
      environment: 'custom',
      adapterAssetId:
        'evm:erc20:0x000000000000000000000000000000000000dEaD',
      name: 'USD Coin',
      symbol: 'USDC',
      decimals: 6,
      accent: '#ededed',
      createdAt: '2030-01-01T00:00:00.000Z',
      metadata: {
        contractAddress: '0x000000000000000000000000000000000000dEaD'
      }
    }
    let requested = false
    const transport = marketTransport(async () => {
      requested = true
      return jsonResponse({})
    })

    await expect(fetchCustomAssetMarket(transport, asset)).resolves.toBeUndefined()
    expect(requested).toBe(false)
  })
})
