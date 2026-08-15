import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

import { SocksClient } from 'socks'
import { describe, expect, it } from 'vitest'

import {
  createGostGatewayConfiguration,
  GostProxyGateway
} from '../src/main/network/gostProxyGateway'

const stagedGost = join(
  process.cwd(),
  '.tmp',
  'native-stage',
  'proxy',
  'gost.exe'
)
const integrationIt =
  process.platform === 'win32' && existsSync(stagedGost) ? it : it.skip

describe('GOST local proxy gateway configuration', () => {
  it('uses a loopback-only SOCKS5 service for explicit direct or VPN mode', () => {
    expect(createGostGatewayConfiguration(41_337)).toEqual({
      services: [
        {
          name: 'arx-local-socks',
          addr: '127.0.0.1:41337',
          handler: { type: 'socks5' },
          listener: { type: 'tcp' }
        }
      ]
    })
  })

  it('converts HTTPS CONNECT to a validated TLS upstream', () => {
    const configuration = createGostGatewayConfiguration(41_337, {
      protocol: 'https',
      host: 'proxy.example.com',
      port: 443,
      username: 'user',
      password: 'password'
    }) as {
      services: Array<{ handler: Record<string, unknown> }>
      chains: Array<{
        hops: Array<{
          nodes: Array<{
            connector: Record<string, unknown>
            dialer: Record<string, unknown>
          }>
        }>
      }>
    }

    expect(configuration.services[0].handler.chain).toBe('arx-upstream')
    expect(configuration.chains[0].hops[0].nodes[0]).toMatchObject({
      connector: {
        type: 'http',
        auth: { username: 'user', password: 'password' }
      },
      dialer: {
        type: 'tls',
        tls: { secure: true, serverName: 'proxy.example.com' }
      }
    })
  })

  it('maps SOCKS4a and SOCKS5 to their upstream connectors', () => {
    const socks4a = JSON.stringify(
      createGostGatewayConfiguration(41_337, {
        protocol: 'socks4a',
        host: '127.0.0.1',
        port: 9050,
        username: 'arx'
      })
    )
    const socks5 = JSON.stringify(
      createGostGatewayConfiguration(41_337, {
        protocol: 'socks5',
        host: '::1',
        port: 1080
      })
    )

    expect(socks4a).toContain('"type":"socks4"')
    expect(socks5).toContain('"type":"socks5"')
    expect(socks5).toContain('"addr":"[::1]:1080"')
  })

  integrationIt(
    'starts the exact-hash Windows sidecar and carries a TCP stream through its local SOCKS5 route',
    async () => {
      const server = createServer((socket) => {
        socket.once('data', (chunk) => socket.end(chunk))
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: '127.0.0.1', port: 0 }, () => resolve())
      })
      const serverAddress = server.address()
      if (!serverAddress || typeof serverAddress === 'string') {
        throw new Error('The local GOST test server has no TCP port')
      }
      const gateway = new GostProxyGateway({
        executablePath: stagedGost,
        manifestPath: join(
          process.cwd(),
          'resources',
          'native',
          'proxy',
          'manifest.json'
        )
      })

      try {
        const endpoint = await gateway.start()
        const connection = await SocksClient.createConnection({
          command: 'connect',
          proxy: { host: endpoint.host, port: endpoint.port, type: 5 },
          destination: { host: '127.0.0.1', port: serverAddress.port }
        })
        const reply = await new Promise<string>((resolve, reject) => {
          connection.socket.once('error', reject)
          connection.socket.once('data', (chunk) =>
            resolve(Buffer.from(chunk).toString('utf8'))
          )
          connection.socket.end('arx-gost-smoke')
        })
        expect(reply).toBe('arx-gost-smoke')
      } finally {
        await gateway.stop()
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
        })
      }
    }
  )
})
