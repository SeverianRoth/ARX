import { describe, expect, it, vi } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import {
  performRailgunNetworkRequest,
  RAILGUN_GRAPHQL_RETRY_DELAYS_MS,
  RailgunNetworkPolicy
} from '../src/main/privacy/railgunNetworkPolicy'
import {
  RAILGUN_ETHEREUM_RPC_URLS,
  RAILGUN_SCAN_HEAD_LAG_BLOCKS,
  type RailgunWorkerNetworkRequest
} from '../src/main/privacy/railgunProtocol'

const RPC = RAILGUN_ETHEREUM_RPC_URLS[0]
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
  it('admits every exact current Ethereum fallback and no derived path', () => {
    const policy = new RailgunNetworkPolicy(RAILGUN_ETHEREUM_RPC_URLS)
    for (const rpcUrl of RAILGUN_ETHEREUM_RPC_URLS) {
      expect(policy.classify(rpcUrl, 'POST')).toBe('rpc')
      expect(() => policy.classify(`${rpcUrl}/extra`, 'POST')).toThrow()
    }
    expect(() =>
      policy.classify('https://ethereum-rpc.publicnode.com', 'POST')
    ).toThrow()
  })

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
      ['wss://relay-a.rootedinprivacy.com:8000', 'GET'],
      ['wss://waku1.privatepaymaster.com:443', 'GET']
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

  it('retries bounded transient GraphQL responses without changing the request', async () => {
    const fetch = vi
      .fn<NetworkTransport['fetch']>()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(
        new Response('{"data":{"commitments":[]}}', {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      )
    const result = await performRailgunNetworkRequest(
      transportWith(fetch),
      new RailgunNetworkPolicy([RPC]),
      request(GRAPHQL)
    )

    expect(RAILGUN_GRAPHQL_RETRY_DELAYS_MS).toEqual([250, 750])
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[0]?.[0]).toBe(GRAPHQL)
    expect(fetch.mock.calls[1]?.[0]).toBe(GRAPHQL)
    expect(result.status).toBe(200)
    expect(new TextDecoder().decode(result.body)).toContain('commitments')
  })

  it('turns malformed embedded transient RPC failures into provider failover', async () => {
    for (const body of [
      '{"jsonrpc":"2.0","id":1,"result":{"code":503,"message":"server unavailable"}}',
      '[{"jsonrpc":"2.0","id":1,"result":"0x1"},{"jsonrpc":"2.0","id":2,"result":{"code":429,"message":"rate limited"}}]'
    ]) {
      const result = await performRailgunNetworkRequest(
        transportWith(async () =>
          new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        ),
        new RailgunNetworkPolicy([RPC]),
        request(RPC)
      )
      expect(result.error).toBe(
        'RAILGUN RPC returned an embedded transient provider failure'
      )
      expect(result.body).toBeUndefined()
    }
  })

  it('exposes a conservative scan head only for the matching block-number response', async () => {
    const upstreamBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 'head',
      result: '0x100'
    })
    const result = await performRailgunNetworkRequest(
      transportWith(async () =>
        new Response(upstreamBody, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(upstreamBody))
          }
        })
      ),
      new RailgunNetworkPolicy([RPC]),
      request(
        RPC,
        'POST',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'head',
          method: 'eth_blockNumber',
          params: []
        })
      )
    )

    const body = new TextDecoder().decode(result.body)
    expect(JSON.parse(body)).toEqual({
      jsonrpc: '2.0',
      id: 'head',
      result: `0x${(0x100 - RAILGUN_SCAN_HEAD_LAG_BLOCKS).toString(16)}`
    })
    expect(result.headers).toContainEqual([
      'content-length',
      String(Buffer.byteLength(body))
    ])
  })

  it('normalizes matching batched heads without changing unrelated responses', async () => {
    const requestBody = JSON.stringify([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_blockNumber',
        params: []
      },
      { jsonrpc: '2.0', id: 2, method: 'eth_chainId', params: [] }
    ])
    const result = await performRailgunNetworkRequest(
      transportWith(async () =>
        new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 2, result: '0x1' },
            { jsonrpc: '2.0', id: 1, result: '0xa' }
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      ),
      new RailgunNetworkPolicy([RPC]),
      request(RPC, 'POST', requestBody)
    )

    expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual([
      { jsonrpc: '2.0', id: 2, result: '0x1' },
      { jsonrpc: '2.0', id: 1, result: '0x0' }
    ])
  })

  it('preserves valid object results and standard JSON-RPC errors', async () => {
    for (const body of [
      '{"jsonrpc":"2.0","id":1,"result":{"code":1,"message":"valid application data","value":"0x1"}}',
      '{"jsonrpc":"2.0","id":1,"error":{"code":503,"message":"server unavailable"}}'
    ]) {
      const result = await performRailgunNetworkRequest(
        transportWith(async () =>
          new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        ),
        new RailgunNetworkPolicy([RPC]),
        request(
          RPC,
          'POST',
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'eth_blockNumber',
            params: []
          })
        )
      )
      expect(result.error).toBeUndefined()
      expect(new TextDecoder().decode(result.body)).toBe(body)
    }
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
