import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createDeterministicFakeTransport } from '../src/main/chains/foundation/testing/fakeTransport'
import {
  assertNoAdapterNetworkLeaks,
  auditAdapterSources,
  withDirectNetworkBlocked
} from '../src/main/chains/foundation/testing/networkLeak'
import { BLOCKED_CHAIN_TRANSPORT } from '../src/main/chains/foundation/transport'

async function collectChainModuleSources(
  directory: string,
  relative = ''
): Promise<Array<{ path: string; source: string }>> {
  const files: Array<{ path: string; source: string }> = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!relative && entry.name === 'foundation') continue
    const absolute = join(directory, entry.name)
    const path = join(relative, entry.name).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      files.push(...(await collectChainModuleSources(absolute, path)))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push({ path, source: await readFile(absolute, 'utf8') })
    }
  }
  return files
}

describe('proxy-only chain transport harness', () => {
  it('routes deterministic HTTP and TLS through the injected transport with no fallback', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'rpc',
          url: 'https://rpc.example.invalid/',
          method: 'POST',
          response: {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' })
          }
        }
      ],
      tls: [
        {
          endpointClass: 'node',
          host: 'electrum.example.invalid',
          port: 50_002
        }
      ]
    })

    await withDirectNetworkBlocked(async () => {
      const response = await fake.transport.fetch(
        'rpc',
        'https://rpc.example.invalid',
        { method: 'POST', body: '{}' }
      )
      await expect(response.json()).resolves.toMatchObject({ result: '0x1' })
      const socket = await fake.transport.connectTls(
        'node',
        'electrum.example.invalid',
        50_002
      )
      socket.destroy()
    })

    expect(fake.transport.policy).toEqual({
      mode: 'deterministic-fake',
      failClosed: true,
      proxyResolvesDns: true,
      directFallback: false
    })
    expect(Object.isFrozen(fake.transport)).toBe(true)
    expect(Object.isFrozen(Object.getPrototypeOf(fake.transport))).toBe(true)
    expect(fake.requests).toEqual([
      {
        kind: 'http',
        endpointClass: 'rpc',
        target: 'https://rpc.example.invalid/',
        method: 'POST'
      },
      {
        kind: 'tls',
        endpointClass: 'node',
        target: 'electrum.example.invalid:50002'
      }
    ])
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('blocks unexpected fake requests and ambient global fetch', async () => {
    const fake = createDeterministicFakeTransport()
    await expect(
      fake.transport.fetch('rpc', 'https://unexpected.example.invalid')
    ).rejects.toMatchObject({ code: 'network_policy_violation' })
    await expect(
      withDirectNetworkBlocked(() =>
        globalThis.fetch('https://direct.example.invalid')
      )
    ).rejects.toMatchObject({ code: 'network_policy_violation' })
    await expect(
      BLOCKED_CHAIN_TRANSPORT.fetch('rpc', 'https://rpc.example.invalid')
    ).rejects.toMatchObject({ code: 'network_blocked' })
    await expect(
      fake.transport.fetch(
        'rpc',
        'https://username:password@rpc.example.invalid'
      )
    ).rejects.toMatchObject({ code: 'network_policy_violation' })
  })

  it('detects direct socket, fetch, and WebSocket paths in adapter source', () => {
    const violations = auditAdapterSources([
      {
        path: 'bad.ts',
        source: [
          "import { connect } from 'node:net'",
          "fetch('https://example.invalid')",
          "new WebSocket('wss://example.invalid')",
          'createPreparedTransactionSigner(delegate)'
        ].join('\n')
      },
      {
        path: 'good.ts',
        source:
          "import type { TLSSocket } from 'node:tls'\nimport type { SensitiveBytes } from './walletCore'\ntype SigningLease = SensitiveBytes\ntransport.fetch('rpc', endpoint)"
      }
    ])
    expect(violations.map((item) => item.rule)).toEqual([
      'direct-node-network-import',
      'global-fetch',
      'global-websocket',
      'secret-boundary-constructor'
    ])
  })

  it('keeps the existing Bitcoin, EVM, and Solana paths free of ambient networking', async () => {
    const paths = [
      'src/main/wallet/bitcoinTransactions.ts',
      'src/main/wallet/electrum.ts',
      'src/main/wallet/evmRpc.ts',
      'src/main/wallet/evmTransactions.ts',
      'src/main/wallet/portfolio.ts',
      'src/main/wallet/solanaRpc.ts',
      'src/main/wallet/solanaTransactions.ts'
    ]
    const files = await Promise.all(
      paths.map(async (path) => ({
        path,
        source: await readFile(join(process.cwd(), path), 'utf8')
      }))
    )
    expect(() => assertNoAdapterNetworkLeaks(files)).not.toThrow()
  })

  it('automatically audits every independently added chain module', async () => {
    const files = await collectChainModuleSources(
      join(process.cwd(), 'src/main/chains')
    )
    const violations = auditAdapterSources(files)
    expect(
      violations.map(({ path, rule }) => `${path}:${rule}`)
    ).toEqual([
      'monero/rpcClient.ts:direct-node-network-import',
      'monero/walletRpcHost.ts:direct-node-network-import',
      'monero/walletRpcHost.ts:direct-node-network-import',
      'zcash/sidecarClient.ts:direct-node-network-import'
    ])

    const source = (path: string): string =>
      files.find((file) => file.path === path)?.source ?? ''
    expect(
      source('monero/rpcClient.ts').match(/hostname:\s*[^,\r\n]+/gu)
    ).toEqual(["hostname: '127.0.0.1'"])
    expect(source('monero/rpcClient.ts')).not.toMatch(/https?:\/\//u)
    expect(source('monero/walletRpcHost.ts')).toContain("'--proxy'")
    expect(source('monero/walletRpcHost.ts')).toContain("'--daemon-address'")
    expect(source('monero/walletRpcHost.ts')).toContain('windowsHide: true')
    expect(source('monero/walletRpcHost.ts')).toContain('shell: false')
    expect(source('zcash/sidecarClient.ts')).not.toMatch(
      /node:(?:http|https|http2|net|tls|dns|dgram)/u
    )
  })
})
