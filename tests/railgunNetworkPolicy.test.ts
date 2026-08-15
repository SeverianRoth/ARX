import { describe, expect, it, vi } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import {
  performRailgunNetworkRequest,
  RailgunNetworkPolicy
} from '../src/main/privacy/railgunNetworkPolicy'
import type { RailgunWorkerNetworkRequest } from '../src/main/privacy/railgunProtocol'

const RPC = 'https://ethereum-rpc.publicnode.com'
const GRAPHQL =
  'https://rail-squid.squids.live/squid-railgun-ethereum-v2/graphql'
const POI = 'https://ppoi.fdi.network'
const ARTIFACT = 'https://ipfs-lb.com/ipfs/QmPinned/artifacts/01/test.zkey'

function request(
  url: string,
  method = 'POST',
  body = '{}'
): RailgunWorkerNetworkRequest {
  const bytes = new TextEncoder().encode(body)
  return {
    type: 'network-request',
    id: 7,
    url,
    method,
    headers: [
      ['content-type', 'application/json'],
      ['authorization', 'must-not-forward'],
      ['cookie', 'must-not-forward']
    ],
    body: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ),
    timeoutMs: 5_000
  }
}

function transportWith(
  fetch: NetworkTransport['fetch']
): NetworkTransport {
  return {
    fetch,
    getEthersUrl: async () => {
      throw new Error('Unexpected direct Ethers transport')
    },
    connectTls: async () => {
      throw new Error('Unexpected direct TLS transport')
    }
  }
}

describe('RAILGUN fail-closed network policy', () => {
  it('admits only the exact required HTTPS endpoint and method pairs', () => {
    const policy = new RailgunNetworkPolicy([RPC])
    expect(policy.classify(RPC, 'POST')).toBe('rpc')
    expect(policy.classify(GRAPHQL, 'POST')).toBe('graphql')
    expect(policy.classify(`${POI}/`, 'POST')).toBe('poi')
    expect(policy.classify(ARTIFACT, 'GET')).toBe('artifact')

    for (const [url, method] of [
      [RPC, 'GET'],
      [`${RPC}/extra`, 'POST'],
      [`${RPC}?key=secret`, 'POST'],
      [GRAPHQL, 'GET'],
      [`${GRAPHQL}?query=1`, 'POST'],
      [`${POI}/health`, 'POST'],
      [ARTIFACT, 'POST'],
      ['http://ipfs-lb.com/ipfs/QmPinned/a.zkey', 'GET'],
      ['https://user:pass@ipfs-lb.com/ipfs/QmPinned/a.zkey', 'GET'],
      ['https://ipfs-lb.com/ipfs/QmPinned/a.zkey?download=1', 'GET'],
      ['https://ipfs-lb.com/ipfs/QmPinned/a//b.zkey', 'GET'],
      ['https://ipfs-lb.com/ipfs/QmPinned/%2Fetc/passwd', 'GET'],
      ['https://ipfs-lb.com/ipfs/QmPinned/%2e%2e/outside', 'GET'],
      ['https://api.0x.org/swap', 'GET'],
      ['https://api.railway.xyz/quote', 'POST'],
      ['wss://relay-a.rootedinprivacy.com:8000', 'GET']
    ]) {
      expect(() => policy.classify(url, method)).toThrow()
    }
  })

  it('forwards admitted requests through the injected proxy and strips credentials', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.has('authorization')).toBe(false)
      expect(headers.has('cookie')).toBe(false)
      expect(init?.redirect).toBe('error')
      return new Response('{"jsonrpc":"2.0","result":"0x1"}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-secret-upstream': 'must-not-return'
        }
      })
    })
    const result = await performRailgunNetworkRequest(
      transportWith(fetch),
      new RailgunNetworkPolicy([RPC]),
      request(RPC)
    )

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(200)
    expect(result.headers).toEqual([['content-type', 'application/json']])
    expect(new TextDecoder().decode(result.body)).toContain('"result":"0x1"')
  })

  it('blocks forbidden destinations before the proxy transport can observe them', async () => {
    const fetch = vi.fn(async () => new Response('unexpected'))
    const result = await performRailgunNetworkRequest(
      transportWith(fetch),
      new RailgunNetworkPolicy([RPC]),
      request('https://evil.example/collect')
    )

    expect(fetch).not.toHaveBeenCalled()
    expect(result.error).toBe('RAILGUN attempted an unapproved network destination')
  })

  it('fails closed on redirects, oversized responses, and proxy failure', async () => {
    const policy = new RailgunNetworkPolicy([RPC])
    const redirect = await performRailgunNetworkRequest(
      transportWith(async () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example' } })
      ),
      policy,
      request(RPC)
    )
    expect(redirect.error).toBe('RAILGUN proxied request attempted a redirect')

    const oversized = await performRailgunNetworkRequest(
      transportWith(async () =>
        new Response('small', {
          status: 200,
          headers: { 'content-length': String(97 * 1024 * 1024) }
        })
      ),
      policy,
      request(RPC)
    )
    expect(oversized.error).toBe(
      'RAILGUN proxied response exceeds its admitted size'
    )

    const failed = await performRailgunNetworkRequest(
      transportWith(async () => {
        throw new Error('SOCKS failed for https://private-rpc.example/key')
      }),
      policy,
      request(RPC)
    )
    expect(failed.error).toBe('SOCKS failed for [endpoint]')
  })
})
