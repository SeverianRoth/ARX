import { describe, expect, it } from 'vitest'

import {
  derivePublicProfile,
  generateMnemonic,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { discoverNextBitcoinReceiveIndex } from '../src/main/wallet/bitcoinReceive'
import { PortfolioService } from '../src/main/wallet/portfolio'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'

describe('wallet adapter network boundary', () => {
  const profile = derivePublicProfile(mnemonicToSeed(generateMnemonic()))
  const portfolio = new PortfolioService(BLOCKED_NETWORK_TRANSPORT)

  it(
    'does not fall back to direct EVM, Solana, Bitcoin, or market access',
    async () => {
      const snapshot = await portfolio.refresh(profile, {
        assetIds: ['eth', 'sol', 'btc']
      })

      expect(snapshot.networks.map((network) => network.networkId)).toEqual([
        'bitcoin-taproot',
        'bitcoin-native-segwit',
        'bitcoin-nested-segwit',
        'bitcoin-legacy',
        'ethereum',
        'base',
        'arbitrum',
        'optimism',
        'solana'
      ])
      expect(
        snapshot.networks.every((network) => network.error?.includes('blocked'))
      ).toBe(true)
      expect(snapshot.market).toEqual([])
      await expect(
        discoverNextBitcoinReceiveIndex(profile.bitcoin.taproot)
      ).rejects.toThrow(/blocked/u)
    },
    10_000
  )

  it('limits a portfolio refresh to the explicitly requested network', async () => {
    const snapshot = await portfolio.refresh(profile, {
      assetIds: ['btc'],
      networkIds: ['bitcoin-taproot'],
      includeMarket: false
    })

    expect(snapshot.networks).toEqual([
      expect.objectContaining({
        assetId: 'btc',
        networkId: 'bitcoin-taproot',
        error: expect.stringContaining('blocked')
      })
    ])
    expect(snapshot.market).toEqual([])
  })

  it('exposes every newly integrated EVM native and configured token network', async () => {
    const snapshot = await portfolio.refresh(profile, {
      assetIds: ['eth', 'usdt', 'usdc', 'pol', 'avax', 'hype', 'xpl', 'mon'],
      networkIds: [
        'arbitrum',
        'polygon',
        'avalanche',
        'optimism',
        'hyperevm',
        'plasma',
        'monad'
      ],
      includeMarket: false
    })

    expect(
      snapshot.networks.map(({ assetId, networkId }) => `${assetId}:${networkId}`)
    ).toEqual([
      'eth:arbitrum',
      'eth:optimism',
      'usdt:arbitrum',
      'usdt:polygon',
      'usdt:avalanche',
      'usdt:optimism',
      'usdt:plasma',
      'usdc:arbitrum',
      'usdc:polygon',
      'usdc:avalanche',
      'usdc:optimism',
      'usdc:hyperevm',
      'usdc:monad',
      'pol:polygon',
      'avax:avalanche',
      'hype:hyperevm',
      'xpl:plasma',
      'mon:monad'
    ])
    expect(snapshot.networks.every((network) => network.error?.includes('blocked'))).toBe(
      true
    )
    expect(snapshot.market).toEqual([])
  })

  it('rejects a network filter that does not belong to the selected asset', async () => {
    await expect(
      portfolio.refresh(profile, {
        assetIds: ['eth'],
        networkIds: ['bitcoin-taproot'],
        includeMarket: false
      })
    ).rejects.toThrow(/network does not match the selected assets/u)
  })
})
