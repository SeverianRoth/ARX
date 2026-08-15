import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { MoneroWalletRpcHost } from '../src/main/chains/monero/walletRpcHost'

function liveProxyEndpoint(): { host: string; port: number } {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/u.exec(
    process.env.ARX_LIVE_SOCKS_PROXY ?? ''
  )
  if (!match) throw new Error('ARX_LIVE_SOCKS_PROXY must be IPv4:port')
  return { host: match[1], port: Number(match[2]) }
}

describe.skipIf(process.env.ARX_MONERO_MAINNET_LIVE !== '1')(
  'Monero packaged-native proxy read conformance',
  () => {
    it('opens and refreshes an isolated empty wallet through the configured SOCKS proxy', async () => {
      const root = await mkdtemp(join(tmpdir(), 'arx-monero-live-'))
      const seed = randomBytes(64)
      const endpoint = liveProxyEndpoint()
      const liveHeight = Number(process.env.ARX_MONERO_MAINNET_HEIGHT)
      if (!Number.isSafeInteger(liveHeight) || liveHeight < 1) {
        throw new Error('ARX_MONERO_MAINNET_HEIGHT must be a current live height')
      }
      const host = new MoneroWalletRpcHost({
        manifestPath: join(
          process.cwd(),
          'resources',
          'native',
          'monero',
          'manifest.json'
        ),
        runtimeDirectory: join(
          process.cwd(),
          '.tmp',
          'native-stage',
          'monero'
        ),
        walletDirectory: root,
        getProxyStatus: () => ({
          mode: 'proxy',
          configured: true,
          ready: true,
          endpoint: { protocol: 'socks5', ...endpoint },
          verifiedAt: new Date().toISOString()
        }),
        // The command running this opt-in test obtains this height through the
        // same SOCKS proxy immediately beforehand. The native sidecar must then
        // independently reach and scan the real daemon through --proxy.
        fetch: async () =>
          Response.json({ height: liveHeight, status: 'OK' })
      })
      let sessionId: string | undefined
      try {
        await host.handshake()
        const session = await host.openSession({
          leaseId: 'live-monero-proxy-read',
          chainId: 'monero',
          networkId: 'monero-mainnet',
          profileId: 'live-monero-proxy-read',
          accountIndex: 0,
          scanPolicy: {
            kind: 'generated',
            birthday: new Date().toISOString()
          },
          seed
        })
        sessionId = session.sessionId
        const balance = await host.refreshBalance(session.sessionId)
        const history = await host.refreshHistory(session.sessionId, { limit: 5 })

        expect(BigInt(balance.blockReference ?? '0')).toBeGreaterThan(0n)
        expect(balance.amountAtomic).toBe('0')
        expect(balance.unlockedAtomic).toBe('0')
        expect(history.complete).toBe(true)
        expect(history.items).toEqual([])
      } finally {
        if (sessionId) await host.closeSession(sessionId).catch(() => undefined)
        await host.dispose().catch(() => undefined)
        seed.fill(0)
        await rm(root, { recursive: true, force: true })
      }
    }, 20 * 60_000)
  }
)
