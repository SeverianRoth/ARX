import { describe, expect, it } from 'vitest'

import {
  createMoneroWalletRpcLaunchConfiguration,
  formatMoneroDaemonAddress,
  formatMoneroDaemonProxy,
  generatedMoneroRestoreHeight,
  moneroDaemonTlsArgs,
  moneroWalletNeedsSync,
  shouldRepairGeneratedMoneroCache
} from '../src/main/chains/monero/walletRpcHost'

describe('Monero native proxy argument', () => {
  it('passes the official RPC_LOGIN credential outside process argv', () => {
    const username = 'arx-test-user'
    const password = 'local_rpc_secret_value_1234567890'
    const launch = createMoneroWalletRpcLaunchConfiguration({
      walletDirectory: 'D:\\wallet-cache',
      port: 41_337,
      username,
      password,
      daemonAddress: 'https://xmr-node.cakewallet.com:18081',
      proxyEndpoint: {
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 10_83
      },
      caBundle: 'D:\\native\\cacert.pem',
      inheritedEnvironment: { SystemRoot: 'C:\\Windows' }
    })

    expect(launch.args).not.toContain('--rpc-login')
    expect(launch.args.join('\0')).not.toContain(username)
    expect(launch.args.join('\0')).not.toContain(password)
    expect(launch.env).toEqual({
      SystemRoot: 'C:\\Windows',
      RPC_LOGIN: `${username}:${password}`
    })
  })

  it('pins SOCKS5 because unqualified host:port means SOCKS4a upstream', () => {
    expect(
      formatMoneroDaemonProxy({
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 1083
      })
    ).toBe('socks5://127.0.0.1:1083')
    expect(
      formatMoneroDaemonProxy({
        protocol: 'socks5',
        host: '::1',
        port: 9050
      })
    ).toBe('socks5://[::1]:9050')
  })

  it('preserves the daemon URL scheme required by upstream parse_url', () => {
    expect(
      formatMoneroDaemonAddress(
        'https://xmr-node.cakewallet.com:18081'
      )
    ).toBe('https://xmr-node.cakewallet.com:18081')
    expect(formatMoneroDaemonAddress('https://example.com')).toBe(
      'https://example.com'
    )
  })

  it('treats the bundled PEM as a CA chain for HTTPS daemons', () => {
    expect(
      moneroDaemonTlsArgs('https://xmr-node.cakewallet.com:18081', 'cacert.pem')
    ).toEqual([
      '--daemon-ssl-ca-certificates',
      'cacert.pem',
      '--daemon-ssl',
      'enabled',
      '--daemon-ssl-allow-chained'
    ])
    expect(moneroDaemonTlsArgs('http://127.0.0.1:18081', 'cacert.pem')).toEqual([
      '--daemon-ssl-ca-certificates',
      'cacert.pem',
      '--daemon-ssl',
      'disabled'
    ])
  })
})

describe('Monero generated-wallet scan birthday', () => {
  it('keeps a fourteen-day safety margin behind the authenticated birthday', () => {
    const now = Date.parse('2030-01-15T00:00:00.000Z')
    expect(
      generatedMoneroRestoreHeight(
        4_000_000,
        '2030-01-15T00:00:00.000Z',
        now
      )
    ).toBe(3_989_920)
  })

  it('extends the scan window when an old generated wallet loses its cache', () => {
    const now = Date.parse('2030-02-15T00:00:00.000Z')
    expect(
      generatedMoneroRestoreHeight(
        4_000_000,
        '2030-01-15T00:00:00.000Z',
        now
      )
    ).toBe(3_967_600)
  })

  it('never underflows past the genesis block', () => {
    expect(
      generatedMoneroRestoreHeight(
        5_000,
        '2029-01-01T00:00:00.000Z',
        Date.parse('2030-01-01T00:00:00.000Z')
      )
    ).toBe(1)
  })
})

describe('Monero native wallet background sync gate', () => {
  it('reports a lagging cache without blocking balance reads on a full refresh', () => {
    expect(
      moneroWalletNeedsSync({
        walletHeight: 3_720_000,
        targetHeight: 3_733_698
      })
    ).toBe(true)
    expect(
      moneroWalletNeedsSync({
        walletHeight: 3_733_697,
        targetHeight: 3_733_698
      })
    ).toBe(true)
  })

  it('does not report an equal-height or temporarily unknown target as lagging', () => {
    expect(
      moneroWalletNeedsSync({
        walletHeight: 3_733_698,
        targetHeight: 3_733_698
      })
    ).toBe(false)
    expect(moneroWalletNeedsSync({ walletHeight: 3_733_698 })).toBe(false)
  })
})

describe('Monero generated-wallet cache repair gate', () => {
  const emptyLaggingWallet = {
    walletHeight: 3_700_000,
    restoreHeight: 3_720_000,
    balanceAtomic: '0',
    unlockedAtomic: '0',
    subaddresses: [{ used: false }, { used: false }],
    transferCounts: [0, 0, 0, 0, 0]
  } as const

  it('repairs only an empty generated cache that predates the safe birthday', () => {
    expect(shouldRepairGeneratedMoneroCache(emptyLaggingWallet)).toBe(true)
  })

  it('repairs an empty lagging cache when unsynced wallet history is unavailable', () => {
    const { transferCounts: _unavailable, ...withoutHistory } = emptyLaggingWallet
    expect(shouldRepairGeneratedMoneroCache(withoutHistory)).toBe(true)
  })

  it.each([
    { balanceAtomic: '1' },
    { unlockedAtomic: '1' },
    { subaddresses: [{ used: false }, { used: true }] },
    { transferCounts: [0, 1, 0, 0, 0] },
    { walletHeight: 3_719_950 }
  ])('preserves a cache with wallet state or no material height defect', (change) => {
    expect(
      shouldRepairGeneratedMoneroCache({
        ...emptyLaggingWallet,
        ...change
      })
    ).toBe(false)
  })
})
