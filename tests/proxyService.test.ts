import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { ARXProxyEndpoint } from '../src/shared/proxy'
import {
  parseProxyConfiguration,
  ProxyService,
  type ProxyGateway,
  type ProxySecretProtector
} from '../src/main/network/proxyService'

class FakeProxySession {
  proxyRules = ''
  resolution = ''
  fetchCalls: string[] = []
  responseFactory: (input: string) => Response = () =>
    new Response('fl=1\nip=203.0.113.40\n', {
      status: 200,
      headers: { 'content-type': 'text/plain' }
    })

  async setProxy(config: Electron.ProxyConfig): Promise<void> {
    this.proxyRules = config.proxyRules ?? ''
    const endpoint = this.proxyRules.replace(/^socks5:\/\//u, '')
    this.resolution = `SOCKS5 ${endpoint}`
  }

  async closeAllConnections(): Promise<void> {}

  async resolveProxy(): Promise<string> {
    return this.resolution
  }

  async fetch(input: string): Promise<Response> {
    this.fetchCalls.push(input)
    return this.responseFactory(input)
  }
}

class FakeGateway implements ProxyGateway {
  readonly endpoint: ARXProxyEndpoint = {
    protocol: 'socks5',
    host: '127.0.0.1',
    port: 41_337
  }
  starts: Array<Parameters<ProxyGateway['start']>[0]> = []
  stops = 0

  async start(
    upstream?: Parameters<ProxyGateway['start']>[0]
  ): Promise<ARXProxyEndpoint> {
    this.starts.push(upstream)
    return this.endpoint
  }

  async stop(): Promise<void> {
    this.stops += 1
  }
}

class FakeSecretProtector implements ProxySecretProtector {
  async protect(value: string): Promise<string> {
    return Buffer.from(`protected:${value}`, 'utf8').toString('base64')
  }

  async unprotect(value: string): Promise<string> {
    const decoded = Buffer.from(value, 'base64').toString('utf8')
    if (!decoded.startsWith('protected:')) throw new Error('bad secret')
    return decoded.slice('protected:'.length)
  }
}

async function serviceFixture(maxResponseBytes?: number): Promise<{
  session: FakeProxySession
  gateway: FakeGateway
  service: ProxyService
  filePath: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'arx-proxy-'))
  const filePath = join(directory, 'network-policy.json')
  const session = new FakeProxySession()
  const gateway = new FakeGateway()
  const service = new ProxyService(session as never, filePath, {
    gateway,
    secretProtector: new FakeSecretProtector(),
    ...(maxResponseBytes === undefined ? {} : { maxResponseBytes })
  })
  await service.initialize()
  return { session, gateway, service, filePath }
}

describe('connection privacy policy', () => {
  it('starts fail closed until a connection mode is selected', async () => {
    const { session, service } = await serviceFixture()

    expect(service.getStatus()).toMatchObject({
      mode: 'unconfigured',
      configured: false,
      ready: false
    })
    expect(session.proxyRules).toBe('socks5://127.0.0.1:9')
    await expect(service.fetch('https://example.com')).rejects.toThrow(
      /blocked/u
    )
  })

  it.each(['http', 'https', 'socks4a', 'socks5'] as const)(
    'accepts and verifies a %s upstream through the local SOCKS5 boundary',
    async (protocol) => {
      const { session, gateway, service, filePath } = await serviceFixture()

      const status = await service.configureAndCheck({
        protocol,
        host: 'proxy.example.com',
        port: 1089
      })

      expect(status).toMatchObject({
        mode: 'proxy',
        configured: true,
        ready: true,
        endpoint: gateway.endpoint,
        proxy: {
          protocol,
          host: 'proxy.example.com',
          port: 1089,
          hasAuthentication: false
        },
        exitIp: '203.0.113.40'
      })
      expect(gateway.starts.at(-1)).toMatchObject({
        protocol,
        host: 'proxy.example.com',
        port: 1089
      })
      expect(session.proxyRules).toBe('socks5://127.0.0.1:41337')
      expect(JSON.parse(await readFile(filePath, 'utf8'))).toMatchObject({
        version: 2,
        mode: 'proxy',
        proxy: { protocol, host: 'proxy.example.com', port: 1089 }
      })
    }
  )

  it('protects credentials at rest and never returns them to the renderer', async () => {
    const { gateway, service, filePath } = await serviceFixture()
    const status = await service.configureAndCheck({
      protocol: 'https',
      host: 'proxy.example.com',
      port: 443,
      username: 'wallet-user',
      password: 'private-value'
    })
    const persisted = await readFile(filePath, 'utf8')

    expect(status.proxy).toMatchObject({ hasAuthentication: true })
    expect(JSON.stringify(status)).not.toContain('wallet-user')
    expect(JSON.stringify(status)).not.toContain('private-value')
    expect(persisted).not.toContain('wallet-user')
    expect(persisted).not.toContain('private-value')
    expect(gateway.starts.at(-1)).toMatchObject({
      username: 'wallet-user',
      password: 'private-value'
    })
  })

  it.each(['vpn', 'direct'] as const)(
    'persists explicit %s mode while retaining one local route for native clients',
    async (mode) => {
      const { gateway, service, filePath } = await serviceFixture()
      const status = await service.useSystemNetwork(mode)

      expect(status).toMatchObject({
        mode,
        configured: true,
        ready: true,
        endpoint: gateway.endpoint
      })
      expect(status.proxy).toBeUndefined()
      expect(gateway.starts.at(-1)).toBeUndefined()
      expect(JSON.parse(await readFile(filePath, 'utf8'))).toMatchObject({
        version: 2,
        mode
      })
    }
  )

  it('clears an existing route and returns to fail-closed selection', async () => {
    const { session, gateway, service, filePath } = await serviceFixture()
    await service.useSystemNetwork('direct')

    const status = await service.requireSelection()

    expect(status).toMatchObject({
      mode: 'unconfigured',
      configured: false,
      ready: false
    })
    expect(session.proxyRules).toBe('socks5://127.0.0.1:9')
    expect(gateway.stops).toBeGreaterThanOrEqual(1)
    await expect(readFile(filePath, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(service.fetch('https://example.com')).rejects.toThrow(
      /blocked/u
    )
  })

  it('rejects DIRECT resolution and returns to the blocking route', async () => {
    const { session, service } = await serviceFixture()
    session.resolveProxy = async () => 'DIRECT'

    await expect(
      service.configureAndCheck({
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 1089
      })
    ).rejects.toThrow(/did not resolve/u)

    expect(service.getStatus()).toMatchObject({
      mode: 'unconfigured',
      configured: false,
      ready: false
    })
    expect(session.proxyRules).toBe('socks5://127.0.0.1:9')
  })

  it('migrates and restores the legacy checked SOCKS5 policy', async () => {
    const { service, filePath } = await serviceFixture()
    await service.configureAndCheck({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 1089
    })

    const nextSession = new FakeProxySession()
    const nextGateway = new FakeGateway()
    const restored = new ProxyService(nextSession as never, filePath, {
      gateway: nextGateway,
      secretProtector: new FakeSecretProtector()
    })
    await restored.initialize()

    expect(restored.getStatus()).toMatchObject({
      mode: 'proxy',
      configured: true,
      ready: true,
      proxy: { host: '127.0.0.1', port: 1089 }
    })
    expect(nextGateway.starts.at(-1)).toMatchObject({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 1089
    })
  })

  it('accepts hostnames and rejects malformed proxy hosts', () => {
    expect(
      parseProxyConfiguration({
        protocol: 'http',
        host: 'proxy.example.com',
        port: 8080
      })
    ).toMatchObject({ host: 'proxy.example.com' })
    expect(() =>
      parseProxyConfiguration({
        protocol: 'http',
        host: 'bad host',
        port: 8080
      })
    ).toThrow(/hostname/u)
  })

  it('rejects a declared oversized response before a caller buffers it', async () => {
    const { session, service } = await serviceFixture(8)
    await service.useSystemNetwork('direct')
    session.responseFactory = () =>
      new Response('oversized', {
        headers: { 'content-length': '9' }
      })

    await expect(service.fetch('https://example.com/data')).rejects.toThrow(
      /byte limit/u
    )
  })

  it('aborts chunked responses when their decompressed body crosses the cap', async () => {
    const { session, service } = await serviceFixture(8)
    await service.useSystemNetwork('direct')
    session.responseFactory = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.of(1, 2, 3, 4))
            controller.enqueue(Uint8Array.of(5, 6, 7, 8))
            controller.enqueue(Uint8Array.of(9))
            controller.close()
          }
        }),
        { status: 206, headers: { 'x-arx-test': 'bounded' } }
      )

    const response = await service.fetch('https://example.com/chunked')
    expect(response.status).toBe(206)
    expect(response.headers.get('x-arx-test')).toBe('bounded')
    await expect(response.arrayBuffer()).rejects.toThrow(/byte limit/u)
  })

  it('applies the same response cap to the Ethers transport adapter', async () => {
    const { session, service } = await serviceFixture(8)
    await service.useSystemNetwork('direct')
    session.responseFactory = () =>
      new Response('123456789', { headers: { 'content-length': '9' } })

    await expect(
      service.getEthersUrl({
        url: 'https://example.com/rpc',
        method: 'POST',
        headers: {},
        body: null,
        timeout: 1_000
      } as never)
    ).rejects.toThrow(/byte limit/u)
  })
})
