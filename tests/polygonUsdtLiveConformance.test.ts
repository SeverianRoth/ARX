import { describe, expect, it } from 'vitest'

import {
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { PortfolioService } from '../src/main/wallet/portfolio'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe.skipIf(process.env.ARX_POLYGON_USDT_LIVE !== '1')(
  'Polygon USDT wallet read-only conformance',
  () => {
    it('refreshes the exact USDT/Polygon selection through the proxy', async () => {
      const seed = mnemonicToSeed(STANDARD_MNEMONIC)
      const profile = derivePublicProfile(seed)
      seed.fill(0)
      const portfolio = new PortfolioService(createLiveProxyTransport())
      try {
        const snapshot = await portfolio.refresh(profile, {
          assetIds: ['usdt'],
          networkIds: ['polygon'],
          includeHistory: false,
          includeMarket: false
        })
        expect(snapshot.networks).toEqual([
          expect.objectContaining({
            assetId: 'usdt',
            networkId: 'polygon'
          })
        ])
        expect(snapshot.networks[0]).not.toHaveProperty('error')
        expect(Number(snapshot.networks[0].balance)).toBeGreaterThanOrEqual(0)
      } finally {
        portfolio.dispose()
      }
    }, 30_000)
  }
)
