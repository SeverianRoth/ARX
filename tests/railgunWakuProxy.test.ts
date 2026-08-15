import { PassThrough, type Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'

import { describe, expect, it, vi } from 'vitest'

import {
  configureRailgunWakuProxy,
  RAILGUN_WAKU_ALLOWED_DESTINATIONS,
  RailgunSocksHttpsAgent,
  safeRailgunWakuDiagnostic,
  waitForRailgunBroadcasterStatus
} from '../src/main/privacy/railgunWakuProxy'
import { RAILGUN_WAKU_DIRECT_PEERS } from '../src/main/privacy/railgunProtocol'
import { validateRailgunRuntimeDirectory } from '../src/main/privacy/railgunRuntime'

const PROXY = {
  protocol: 'socks5' as const,
  host: '127.0.0.1',
  port: 9050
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

  it('pins the exact official direct WSS peer destinations', () => {
    expect(RAILGUN_WAKU_ALLOWED_DESTINATIONS).toEqual([
      { host: 'relay-a.rootedinprivacy.com', port: 8000 },
      { host: 'relay-b.rootedinprivacy.com', port: 8000 },
      { host: 'client-edge.rootedinprivacy.com', port: 8000 }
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
        'D:\\projects\\arx\\resources\\railgun-runtime'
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
