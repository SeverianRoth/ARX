import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_MAX_NETWORK_RESPONSE_BYTES,
  ProxyService,
  type ProxyGateway,
  type ProxySecretProtector
} from '../src/main/network/proxyService'
import { NotificationService } from '../src/main/notifications/notificationService'
import { parseRuntimeUpdateFeedUrl } from '../src/main/update/velopackAppUpdater'
import { AgentWalletBridgeServer } from '../src/main/wallet/agentBridge'
import { selectBitcoinCoins } from '../src/main/wallet/bitcoinTransactions'
import { CustomAssetInspector } from '../src/main/wallet/customAssets'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import type { ARXProxyEndpoint } from '../src/shared/proxy'

class DeferredProxySession {
  proxyRules = ''
  resolution = ''
  onCheckStart?: () => void
  checkBarrier?: Promise<void>
  responseSize = 64

  async setProxy(config: Electron.ProxyConfig): Promise<void> {
    this.proxyRules = config.proxyRules ?? ''
    const endpoint = this.proxyRules.replace(/^socks5:\/\//u, '')
    this.resolution = `SOCKS5 ${endpoint}`
  }

  async closeAllConnections(): Promise<void> {}

  async resolveProxy(): Promise<string> {
    return this.resolution
  }

  async fetch(input: string, init?: RequestInit): Promise<Response> {
    if (input.includes('cdn-cgi/trace')) {
      this.onCheckStart?.()
      if (this.checkBarrier) await this.checkBarrier
      return new Response('fl=1\nip=198.51.100.7\n', {
        status: 200,
        headers: { 'content-type': 'text/plain' }
      })
    }
    if (input.includes('hang.example')) {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted by timeout'))
        })
      })
    }
    return new Response(new Uint8Array(this.responseSize), {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(this.responseSize)
      }
    })
  }
}

class StaticGateway implements ProxyGateway {
  endpoint: ARXProxyEndpoint = {
    protocol: 'socks5',
    host: '127.0.0.1',
    port: 44_123
  }
  #exitListener?: () => void

  onUnexpectedExit(listener: () => void): () => void {
    this.#exitListener = listener
    return () => {
      this.#exitListener = undefined
    }
  }

  simulateCrash(): void {
    this.#exitListener?.()
  }

  async start(): Promise<ARXProxyEndpoint> {
    return this.endpoint
  }

  async stop(): Promise<void> {}
}

class PlainSecretProtector implements ProxySecretProtector {
  async protect(value: string): Promise<string> {
    return Buffer.from(value, 'utf8').toString('base64')
  }

  async unprotect(value: string): Promise<string> {
    return Buffer.from(value, 'base64').toString('utf8')
  }
}

describe('Core security, proxy, notification, and UTXO regression fixes', () => {
  it('keeps ProxyService fail-closed during proxy verification and supports explicit response limits & timeouts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-proxy-audit-'))
    const session = new DeferredProxySession()
    const gateway = new StaticGateway()
    const service = new ProxyService(
      session as never,
      join(dir, 'network-policy.json'),
      {
        gateway,
        secretProtector: new PlainSecretProtector(),
        maxResponseBytes: 1024
      }
    )
    await service.initialize()

    const routeChanges: boolean[] = []
    service.onRouteChange((status) => routeChanges.push(status.ready))

    let releaseCheck!: () => void
    session.checkBarrier = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    let readyDuringCheck = true
    session.onCheckStart = () => {
      readyDuringCheck = service.getStatus().ready
    }

    const pendingConfigure = service.configureAndCheck({
      protocol: 'socks5',
      host: 'proxy.example.com',
      port: 1080
    })

    // Wait a tick for checkActiveProxy to begin
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readyDuringCheck).toBe(false)
    await expect(service.fetch('https://example.com')).rejects.toThrow(
      /blocked/iu
    )

    releaseCheck()
    const status = await pendingConfigure
    expect(status.ready).toBe(true)
    expect(routeChanges.at(-1)).toBe(true)

    // Default limit rejects 2048 bytes, explicit maxResponseBytes (e.g. RAILGUN) allows it
    session.responseSize = 2048
    await expect(service.fetch('https://example.com/blob')).rejects.toThrow(
      /byte limit/iu
    )
    const allowed = await service.fetch('https://example.com/blob', {
      maxResponseBytes: DEFAULT_MAX_NETWORK_RESPONSE_BYTES + 4096
    })
    expect((await allowed.arrayBuffer()).byteLength).toBe(2048)

    // Explicit short timeout aborts hung requests
    await expect(
      service.fetch('https://hang.example/rpc', { timeoutMs: 25 })
    ).rejects.toThrow(/aborted/iu)

    // Unexpected GOST crash immediately marks ProxyService not ready
    gateway.simulateCrash()
    expect(service.getStatus().ready).toBe(false)
    await expect(service.fetch('https://example.com')).rejects.toThrow(
      /blocked/iu
    )
    await service.dispose()
  })

  it('rejects loopback HTTP update feeds when allowLoopbackHttp is false', () => {
    expect(() =>
      parseRuntimeUpdateFeedUrl('http://127.0.0.1:3000/', {
        allowLoopbackHttp: false
      })
    ).toThrow(/HTTPS/u)
    expect(() =>
      parseRuntimeUpdateFeedUrl('http://localhost:3000/', {
        allowLoopbackHttp: false
      })
    ).toThrow(/HTTPS/u)
    expect(
      parseRuntimeUpdateFeedUrl('https://updates.example.com/win/', {
        allowLoopbackHttp: false
      })
    ).toBe('https://updates.example.com/win')
  })

  it('blocks private and loopback HTTPS hosts for custom EVM RPC URLs', async () => {
    const inspector = new CustomAssetInspector(BLOCKED_NETWORK_TRANSPORT)
    for (const rpcUrl of [
      'https://127.0.0.1',
      'https://localhost',
      'https://169.254.169.254',
      'https://10.0.0.1',
      'https://192.168.1.1',
      'https://[::1]'
    ]) {
      await expect(
        inspector.inspectEvmNetwork({
          name: 'Local Test',
          chainId: 999999,
          nativeName: 'Test',
          nativeSymbol: 'TST',
          rpcUrl
        })
      ).rejects.toThrow(/local or private/iu)
    }
  })

  it('labels Bitcoin Cash notifications correctly and truncates oversized fields safely', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-notif-audit-'))
    const statePath = join(dir, 'notifications.json')
    const presenter = {
      isSupported: () => false,
      show: () => undefined
    }
    let currentTime = Date.parse('2026-12-03T00:00:00.000Z')
    const service = new NotificationService({
      statePath,
      presenter,
      clock: () => new Date(currentTime)
    })
    await service.initialize()
    await service.setPreference('incoming-transfer', true)

    await service.observeWalletSnapshot(
      { kind: 'main', id: 'main-profile-1' },
      {
        updatedAt: new Date(currentTime).toISOString(),
        market: [],
        networks: [
          {
            assetId: 'bch',
            networkId: 'bitcoin-cash-mainnet',
            balance: '1',
            activity: [],
            activityComplete: true,
            updatedAt: new Date(currentTime).toISOString()
          }
        ]
      },
      { historyRequested: true }
    )

    currentTime += 60_000
    const hugeAmount = `1.${'0'.repeat(400)}`
    await service.observeWalletSnapshot(
      { kind: 'main', id: 'main-profile-1' },
      {
        updatedAt: new Date(currentTime).toISOString(),
        market: [],
        networks: [
          {
            assetId: 'bch',
            networkId: 'bitcoin-cash-mainnet',
            balance: '2',
            activity: [
              {
                id: 'tx-bch-1',
                txid: 'a'.repeat(64),
                direction: 'received',
                amount: '1',
                counterparty: 'bitcoincash:qp3wjpa3tjlj042z2wv7hahsldgwhwy0rq9sywjpyy',
                timestamp: new Date(currentTime).toISOString(),
                status: 'confirmed'
              },
              {
                id: 'tx-bch-2',
                txid: 'b'.repeat(64),
                direction: 'received',
                amount: hugeAmount,
                counterparty: 'bitcoincash:qp3wjpa3tjlj042z2wv7hahsldgwhwy0rq9sywjpyy',
                timestamp: new Date(currentTime).toISOString(),
                status: 'confirmed'
              }
            ],
            activityComplete: true,
            updatedAt: new Date(currentTime).toISOString()
          }
        ]
      },
      { historyRequested: true }
    )

    const state = await service.getState()
    expect(state.items).toHaveLength(2)
    expect(state.items.some((item) => item.body.includes('Bitcoin Cash'))).toBe(
      true
    )
    expect(state.items.every((item) => item.body.length <= 320)).toBe(true)

    // Verify persisted state reloads cleanly without failing schema validation
    const reloaded = new NotificationService({ statePath, presenter })
    await reloaded.initialize()
    const reloadedState = await reloaded.getState()
    expect(reloadedState.items).toHaveLength(2)
    expect(
      reloadedState.items.some((item) => item.body.includes('Bitcoin Cash'))
    ).toBe(true)
  })

  it('selects Bitcoin coins cleanly when balance fits no-change fee but not with-change fee', () => {
    const recipient = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
    const changeAddress = 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'
    const utxo = {
      txid: '11'.repeat(32),
      vout: 0,
      value: 10_000n,
      address: recipient,
      addressType: 'nativeSegwit' as const,
      change: 0 as const,
      index: 0
    }
    // At 10 sat/vB, nativeSegwit 1-in/1-out is ~110 vB (1100 sat) and 1-in/2-out is ~141 vB (1410 sat).
    // Sending 8800 sat leaves 1200 sat >= 1100 (noChangeFee) but < 1410 (withChangeFee).
    const selection = selectBitcoinCoins(
      [utxo],
      8_800n,
      recipient,
      changeAddress,
      10
    )
    expect(selection.change).toBe(0n)
    expect(selection.fee).toBe(1_200n)
    expect(selection.inputs).toHaveLength(1)
  })

  it('closes AgentWalletBridgeServer promptly even with lingering open client sockets and respects profile visibility', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-bridge-audit-'))
    const discoveryPath = join(dir, 'agent-bridge.json')
    const stubEngine = {
      getStatus: async () => ({ unlocked: false })
    } as never
    const bridge = new AgentWalletBridgeServer(
      { agent: stubEngine, anonymous: stubEngine },
      discoveryPath,
      undefined,
      { isProfileEnabled: (profile) => profile === 'agent' }
    )
    await bridge.start()
    const discovery = JSON.parse(await readFile(discoveryPath, 'utf8')) as {
      pipeName: string
      token: string
    }

    // Request against disabled profile is rejected
    const response = await new Promise<{ error?: string }>((resolve, reject) => {
      const client = connect(discovery.pipeName)
      let out = ''
      client.on('error', reject)
      client.on('data', (chunk) => {
        out += chunk.toString('utf8')
      })
      client.on('end', () => resolve(JSON.parse(out.trim())))
      client.write(
        `${JSON.stringify({
          id: randomUUID(),
          token: discovery.token,
          profile: 'anonymous',
          method: 'status',
          params: {}
        })}\n`
      )
    })
    expect(response.error).toMatch(/not enabled/iu)

    // Lingering idle client socket must not block close()
    const lingering = connect(discovery.pipeName)
    lingering.on('error', () => undefined)
    await new Promise<void>((resolve) => lingering.once('connect', resolve))

    const startedClose = Date.now()
    await bridge.close()
    expect(Date.now() - startedClose).toBeLessThan(2_000)
    lingering.destroy()
  })
})
