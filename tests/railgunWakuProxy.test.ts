import { resolve } from 'node:path'
import { PassThrough, type Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'

import { describe, expect, it, vi } from 'vitest'

import {
  configureRailgunWakuProxy,
  RAILGUN_WAKU_ALLOWED_DESTINATIONS,
  RAILGUN_BROADCASTER_SEND_MINIMUM_TTL_MS,
  RAILGUN_WETH_MINIMUM_BROADCASTER_FEE_PER_UNIT_GAS,
  RailgunSocksHttpsAgent,
  safeRailgunWakuDiagnostic,
  selectCompatibleRailgunBroadcasterRefresh,
  selectRailgunBroadcasterForFeeToken,
  waitForRailgunBroadcasterSelection,
  waitForRailgunBroadcasterStatus
} from '../src/main/privacy/railgunWakuProxy'
import {
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  RAILGUN_WAKU_DIRECT_PEERS
} from '../src/main/privacy/railgunProtocol'
import { validateRailgunRuntimeDirectory } from '../src/main/privacy/railgunRuntime'

const PROXY = {
  protocol: 'socks5' as const,
  host: '127.0.0.1',
  port: 9050
}

function broadcasterCandidate(
  tokenAddress: string,
  feePerUnitGas: bigint,
  reliability: number
) {
  return {
    railgunAddress: `0zk${'a'.repeat(150)}`,
    tokenAddress,
    tokenFee: {
      feePerUnitGas: feePerUnitGas.toString(),
      expiration: Date.now() + 300_000,
      feesID: `fees-${feePerUnitGas}`,
      availableWallets: 1,
      relayAdapt: '0x0000000000000000000000000000000000000001',
      reliability
    }
  }
}

function createThroughAgent(
  agent: RailgunSocksHttpsAgent,
  host: string,
  port = 8000
): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    agent.createConnection(
      { hostname: host, servername: host, port },
      (error, socket) => (error ? reject(error) : resolve(socket))
    )
  })
}

describe('RAILGUN Waku SOCKS-only transport', () => {
  it('rejects exact 1:1 WETH broadcasters and selects the cheapest offer with gas-price headroom', () => {
    const underfunded = broadcasterCandidate(
      RAILGUN_ETHEREUM_WETH_ADDRESS,
      807_554_000_000_000_000n,
      1
    )
    const exactOneToOne = broadcasterCandidate(
      RAILGUN_ETHEREUM_WETH_ADDRESS,
      1_000_000_000_000_000_000n,
      1
    )
    const insufficientHeadroom = broadcasterCandidate(
      RAILGUN_ETHEREUM_WETH_ADDRESS,
      1_050_000_000_000_000_000n,
      1
    )
    const expensive = broadcasterCandidate(
      RAILGUN_ETHEREUM_WETH_ADDRESS,
      1_500_000_000_000_000_000n,
      1
    )
    const minimumHeadroom = broadcasterCandidate(
      RAILGUN_ETHEREUM_WETH_ADDRESS,
      RAILGUN_WETH_MINIMUM_BROADCASTER_FEE_PER_UNIT_GAS,
      0.9
    )

    expect(
      selectRailgunBroadcasterForFeeToken(
        [
          underfunded,
          exactOneToOne,
          insufficientHeadroom,
          expensive,
          minimumHeadroom
        ],
        RAILGUN_ETHEREUM_WETH_ADDRESS
      )
    ).toBe(minimumHeadroom)
    expect(
      selectRailgunBroadcasterForFeeToken(
        [underfunded, exactOneToOne, insufficientHeadroom],
        RAILGUN_ETHEREUM_WETH_ADDRESS
      )
    ).toBeUndefined()
  })

  it('retains official non-WETH fee quotes and breaks equal-fee ties by reliability', () => {
    const lessReliable = broadcasterCandidate(
      RAILGUN_ETHEREUM_USDT_ADDRESS,
      75_000_000n,
      0.8
    )
    const reliable = broadcasterCandidate(
      RAILGUN_ETHEREUM_USDT_ADDRESS,
      75_000_000n,
      1
    )

    expect(
      selectRailgunBroadcasterForFeeToken(
        [lessReliable, reliable],
        RAILGUN_ETHEREUM_USDT_ADDRESS
      )
    ).toBe(reliable)
  })

  it('rejects sub-1:1 USDT announcements against the official trusted fee reference', () => {
    const authorizedFee = 100_000_000n
    const belowOneToOne = broadcasterCandidate(
      RAILGUN_ETHEREUM_USDT_ADDRESS,
      90_000_000n,
      1
    )
    const oneToOne = broadcasterCandidate(
      RAILGUN_ETHEREUM_USDT_ADDRESS,
      authorizedFee,
      0.9
    )
    const aboveOneToOne = broadcasterCandidate(
      RAILGUN_ETHEREUM_USDT_ADDRESS,
      110_000_000n,
      1
    )

    expect(
      selectRailgunBroadcasterForFeeToken(
        [belowOneToOne, aboveOneToOne, oneToOne],
        RAILGUN_ETHEREUM_USDT_ADDRESS,
        authorizedFee
      )
    ).toBe(oneToOne)
    expect(
      selectRailgunBroadcasterForFeeToken(
        [belowOneToOne],
        RAILGUN_ETHEREUM_USDT_ADDRESS,
        authorizedFee
      )
    ).toBeUndefined()
  })

  it('refreshes only the same broadcaster at no higher proved fee after a slow proof', () => {
    const now = Date.now()
    const reviewedCandidate = broadcasterCandidate(
      RAILGUN_ETHEREUM_USDT_ADDRESS,
      100_000_000n,
      0.9
    )
    const reviewed = {
      railgunAddress: reviewedCandidate.railgunAddress,
      tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
      feePerUnitGas: reviewedCandidate.tokenFee.feePerUnitGas,
      expiration: now - 1,
      feesId: 'reviewed-fees',
      relayAdapt: reviewedCandidate.tokenFee.relayAdapt,
      reliability: reviewedCandidate.tokenFee.reliability,
      availableWallets: reviewedCandidate.tokenFee.availableWallets,
      useRelayAdapt: false
    }
    const compatible = {
      ...reviewedCandidate,
      tokenFee: {
        ...reviewedCandidate.tokenFee,
        feePerUnitGas: '95000000',
        feesID: 'fresh-compatible',
        expiration: now + RAILGUN_BROADCASTER_SEND_MINIMUM_TTL_MS + 10_000
      }
    }
    const higherFee = {
      ...compatible,
      tokenFee: {
        ...compatible.tokenFee,
        feePerUnitGas: '100000001',
        feesID: 'fresh-higher'
      }
    }
    const otherBroadcaster = {
      ...compatible,
      railgunAddress: `0zk${'b'.repeat(150)}`,
      tokenFee: { ...compatible.tokenFee, feesID: 'other-broadcaster' }
    }

    expect(
      selectCompatibleRailgunBroadcasterRefresh(
        [higherFee, otherBroadcaster, compatible],
        reviewed,
        now
      )
    ).toBe(compatible)
    expect(
      selectCompatibleRailgunBroadcasterRefresh(
        [higherFee, otherBroadcaster],
        reviewed,
        now
      )
    ).toBeUndefined()
  })

  it('redacts endpoints and paths from retained official-client diagnostics', () => {
    const diagnostic = safeRailgunWakuDiagnostic(
      new Error(
        'Error connecting to wss://peer.example/path via 127.0.0.1:1080 from D:\\private\\runtime'
      )
    )
    expect(diagnostic).toContain('Error connecting')
    expect(diagnostic).not.toContain('peer.example')
    expect(diagnostic).not.toContain('127.0.0.1')
    expect(diagnostic).not.toContain('private')
  })

  it('waits through the official Searching warm-up until Connected', async () => {
    let clock = 0
    let status: string | undefined = 'Searching'
    const observed = await waitForRailgunBroadcasterStatus(
      () => status,
      'Connected',
      {
        timeoutMs: 10,
        pollIntervalMs: 1,
        now: () => clock,
        sleep: async (milliseconds) => {
          clock += milliseconds
          if (clock === 3) status = 'Connected'
        }
      }
    )
    expect(observed).toBe('Connected')
    expect(clock).toBe(3)
  })

  it('returns the last safe status when broadcaster readiness times out', async () => {
    let clock = 0
    const observed = await waitForRailgunBroadcasterStatus(
      () => 'Searching',
      'Connected',
      {
        timeoutMs: 4,
        pollIntervalMs: 1,
        now: () => clock,
        sleep: async (milliseconds) => {
          clock += milliseconds
        }
      }
    )
    expect(observed).toBe('Searching')
    expect(clock).toBe(4)
  })

  it('stops waiting when the broadcaster enters a terminal status', async () => {
    let clock = 0
    let status: string | undefined = 'Searching'
    const observed = await waitForRailgunBroadcasterStatus(
      () => status,
      'Connected',
      {
        timeoutMs: 10,
        pollIntervalMs: 1,
        continueWhile: (current) => current === 'Searching',
        now: () => clock,
        sleep: async (milliseconds) => {
          clock += milliseconds
          status = 'AllUnavailable'
        }
      }
    )
    expect(observed).toBe('AllUnavailable')
    expect(clock).toBe(1)
  })

  it('waits for the requested fee token after global Waku connection', async () => {
    let clock = 0
    let quote: { readonly token: string } | undefined
    const observed = await waitForRailgunBroadcasterSelection(
      () => quote,
      {
        timeoutMs: 10,
        pollIntervalMs: 1,
        now: () => clock,
        sleep: async (milliseconds) => {
          clock += milliseconds
          if (clock === 4) quote = { token: 'WETH' }
        }
      }
    )
    expect(observed).toEqual({ token: 'WETH' })
    expect(clock).toBe(4)
  })

  it('pins the exact proxy-routed direct WSS peer destinations', () => {
    expect(RAILGUN_WAKU_ALLOWED_DESTINATIONS).toEqual([
      { host: 'relay-a.rootedinprivacy.com', port: 8000 },
      { host: 'relay-b.rootedinprivacy.com', port: 8000 },
      { host: 'client-edge.rootedinprivacy.com', port: 8000 },
      { host: 'waku1.privatepaymaster.com', port: 443 },
      { host: 'waku2.privatepaymaster.com', port: 443 }
    ])
  })

  it('sends the hostname to SOCKS5 for remote DNS and enforces TLS', async () => {
    const rawSocket = new PassThrough()
    const secureSocket = new PassThrough() as unknown as TLSSocket
    const createConnection = vi.fn(async () => ({ socket: rawSocket }))
    const connectTLS = vi.fn(() => {
      queueMicrotask(() => secureSocket.emit('secureConnect'))
      return secureSocket
    })
    const agent = new RailgunSocksHttpsAgent(
      PROXY,
      { createConnection },
      connectTLS
    )

    await expect(
      createThroughAgent(agent, 'relay-a.rootedinprivacy.com')
    ).resolves.toBe(secureSocket)
    expect(createConnection).toHaveBeenCalledWith({
      command: 'connect',
      proxy: { host: '127.0.0.1', port: 9050, type: 5 },
      destination: { host: 'relay-a.rootedinprivacy.com', port: 8000 },
      timeout: 30_000,
      set_tcp_nodelay: true
    })
    expect(connectTLS).toHaveBeenCalledWith(
      expect.objectContaining({
        socket: rawSocket,
        servername: 'relay-a.rootedinprivacy.com',
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2'
      })
    )
    agent.destroy()
  })

  it('rejects every non-pinned destination before touching SOCKS', async () => {
    const createConnection = vi.fn(async () => ({ socket: new PassThrough() }))
    const agent = new RailgunSocksHttpsAgent(PROXY, { createConnection })

    await expect(createThroughAgent(agent, 'evil.example')).rejects.toThrow(
      'unapproved peer connection'
    )
    await expect(
      createThroughAgent(agent, 'relay-a.rootedinprivacy.com', 443)
    ).rejects.toThrow('unapproved peer connection')
    expect(createConnection).not.toHaveBeenCalled()
    agent.destroy()
  })

  it(
    'patches official Waku to WebSocket-only direct peers with discovery off',
    async () => {
      const runtime = await validateRailgunRuntimeDirectory(
        resolve('resources', 'railgun-runtime')
      )
      const configured = await configureRailgunWakuProxy(
        runtime.directory,
        runtime.require,
        PROXY
      )

      expect(configured).toMatchObject({
        dnsDiscovery: false,
        peerExchange: false,
        defaultBootstrap: false,
        rawTcpTransport: false
      })
      expect(configured.directPeers).toEqual(RAILGUN_WAKU_DIRECT_PEERS)
      configured.agent.destroy()
    },
    15_000
  )
})
