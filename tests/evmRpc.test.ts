import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import { ChainAdapterError } from '../src/main/chains/foundation/errors'
import {
  EVM_NETWORKS,
  type EvmNetworkConfig
} from '../src/main/wallet/evmNetworks'
import {
  assertEvmRpcChainId,
  isRetryableEvmProviderError,
  withEvmProvider
} from '../src/main/wallet/evmRpc'

interface RpcPayload {
  id: number | string
  method: string
}

class FakeEvmTransport implements NetworkTransport {
  readonly chainIds: Readonly<Record<string, string>>
  readonly rpcCalls: Array<{ url: string; method: string }> = []
  fetchCalls = 0
  tlsCalls = 0

  constructor(chainIds: Readonly<Record<string, string>>) {
    this.chainIds = chainIds
  }

  async fetch(): Promise<Response> {
    this.fetchCalls += 1
    throw new Error('Direct fetch is forbidden in the EVM RPC test')
  }

  async connectTls(): Promise<never> {
    this.tlsCalls += 1
    throw new Error('Direct TLS is forbidden in the EVM RPC test')
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    signal?.checkSignal()
    const serialized = request.body
      ? Buffer.from(request.body).toString('utf8')
      : ''
    const payload = JSON.parse(serialized) as RpcPayload | RpcPayload[]
    const payloads = Array.isArray(payload) ? payload : [payload]
    const responses = payloads.map((item) => {
      this.rpcCalls.push({ url: request.url, method: item.method })
      if (item.method === 'eth_chainId') {
        return {
          jsonrpc: '2.0',
          id: item.id,
          result: this.chainIds[request.url] ?? '0x1'
        }
      }
      if (item.method === 'eth_blockNumber') {
        return { jsonrpc: '2.0', id: item.id, result: '0x1234' }
      }
      return {
        jsonrpc: '2.0',
        id: item.id,
        error: { code: -32601, message: 'Method not configured in fake RPC' }
      }
    })
    const responseBody = Array.isArray(payload) ? responses : responses[0]

    return {
      statusCode: 200,
      statusMessage: 'OK',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify(responseBody))
    }
  }
}

function withOnlyEndpoints(
  network: EvmNetworkConfig,
  count: number
): EvmNetworkConfig {
  const endpoints = network.rpcEndpoints.slice(0, count)
  if (endpoints.length === 0) throw new Error('Test network needs an endpoint')
  return {
    ...network,
    rpcEndpoints: endpoints as EvmNetworkConfig['rpcEndpoints'],
    rpcUrls: endpoints.map((endpoint) => endpoint.url)
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('EVM provider proxy and network boundary', () => {
  it('rejects an RPC that reports the wrong configured chain', async () => {
    const network = withOnlyEndpoints(EVM_NETWORKS.ethereum, 1)
    const endpoint = network.rpcEndpoints[0]
    const transport = new FakeEvmTransport({ [endpoint.url]: '0x38' })

    await expect(
      withEvmProvider(network, transport, async () => 'unreachable')
    ).rejects.toThrow(/wrong chain ID for Ethereum/u)
    expect(transport.rpcCalls).toEqual([
      { url: endpoint.url, method: 'eth_chainId' }
    ])
  })

  it('fails over after a mismatch and completes a configured Ethereum path', async () => {
    const network = withOnlyEndpoints(EVM_NETWORKS.ethereum, 2)
    const [first, second] = network.rpcEndpoints
    const transport = new FakeEvmTransport({
      [first.url]: '0x38',
      [second.url]: '0x1'
    })
    const directFetch = vi.fn(async () => {
      throw new Error('Global fetch must not be used')
    })
    vi.stubGlobal('fetch', directFetch)

    await expect(
      withEvmProvider(network, transport, (provider) => provider.getBlockNumber())
    ).resolves.toBe(0x1234)
    expect(transport.rpcCalls).toEqual([
      { url: first.url, method: 'eth_chainId' },
      { url: second.url, method: 'eth_chainId' },
      { url: second.url, method: 'eth_blockNumber' }
    ])
    expect(directFetch).not.toHaveBeenCalled()
    expect(transport.fetchCalls).toBe(0)
    expect(transport.tlsCalls).toBe(0)
  })

  it('does not replay a stateful operation after the caller closes the retry gate', async () => {
    const network = withOnlyEndpoints(EVM_NETWORKS.ethereum, 2)
    const [first] = network.rpcEndpoints
    const transport = new FakeEvmTransport({
      [network.rpcEndpoints[0].url]: '0x1',
      [network.rpcEndpoints[1].url]: '0x1'
    })
    let attempts = 0

    await expect(
      withEvmProvider(
        network,
        transport,
        async () => {
          attempts += 1
          throw new Error('signed bytes were already checkpointed')
        },
        { shouldRetryOperation: () => false }
      )
    ).rejects.toThrow('signed bytes were already checkpointed')
    expect(attempts).toBe(1)
    expect(transport.rpcCalls).toEqual([
      { url: first.url, method: 'eth_chainId' }
    ])
  })

  it('does not hide a protocol or policy failure behind later RPC endpoints', async () => {
    const network = withOnlyEndpoints(EVM_NETWORKS.ethereum, 2)
    const [first] = network.rpcEndpoints
    const transport = new FakeEvmTransport({
      [network.rpcEndpoints[0].url]: '0x1',
      [network.rpcEndpoints[1].url]: '0x1'
    })
    let attempts = 0

    await expect(
      withEvmProvider(network, transport, async () => {
        attempts += 1
        throw new Error('provider quote API returned HTTP 503')
      })
    ).rejects.toThrow('provider quote API returned HTTP 503')
    expect(attempts).toBe(1)
    expect(transport.rpcCalls).toEqual([
      { url: first.url, method: 'eth_chainId' }
    ])
  })

  it('still fails over for a classified RPC transport failure', async () => {
    const network = withOnlyEndpoints(EVM_NETWORKS.ethereum, 2)
    const transport = new FakeEvmTransport({
      [network.rpcEndpoints[0].url]: '0x1',
      [network.rpcEndpoints[1].url]: '0x1'
    })
    let attempts = 0

    await expect(
      withEvmProvider(network, transport, async () => {
        attempts += 1
        if (attempts === 1) {
          throw Object.assign(new Error('temporary RPC server error'), {
            code: 'SERVER_ERROR'
          })
        }
        return 'second endpoint'
      })
    ).resolves.toBe('second endpoint')
    expect(attempts).toBe(2)
    expect(isRetryableEvmProviderError({ code: 'CALL_EXCEPTION' })).toBe(false)
  })

  it('continues past repeated -32046 endpoint failures', async () => {
    const network = withOnlyEndpoints(EVM_NETWORKS.ethereum, 3)
    const transport = new FakeEvmTransport(
      Object.fromEntries(network.rpcUrls.map((url) => [url, '0x1']))
    )
    let attempts = 0

    await expect(
      withEvmProvider(network, transport, async (provider) => {
        attempts += 1
        if (attempts < 3) {
          throw Object.assign(
            new Error('could not coalesce error: Cannot fulfill request'),
            {
              code: 'UNKNOWN_ERROR',
              error: { code: -32046, message: 'Cannot fulfill request' }
            }
          )
        }
        return provider.getBlockNumber()
      })
    ).resolves.toBe(0x1234)
    expect(attempts).toBe(3)
    expect(transport.rpcCalls).toEqual([
      { url: network.rpcUrls[0], method: 'eth_chainId' },
      { url: network.rpcUrls[1], method: 'eth_chainId' },
      { url: network.rpcUrls[2], method: 'eth_chainId' },
      { url: network.rpcUrls[2], method: 'eth_blockNumber' }
    ])
  })

  it('recognizes an RPC rate limit wrapped by ethers as a call exception', () => {
    expect(
      isRetryableEvmProviderError({
        code: 'CALL_EXCEPTION',
        info: {
          error: { code: -32016, message: 'over rate limit' }
        }
      })
    ).toBe(true)
    expect(
      isRetryableEvmProviderError({
        code: 'CALL_EXCEPTION',
        info: {
          error: { code: -32002, message: 'the resource eth_call is not available.' }
        }
      })
    ).toBe(true)
    expect(isRetryableEvmProviderError(new Error('Request aborted'))).toBe(true)
    expect(
      isRetryableEvmProviderError({
        code: 'CALL_EXCEPTION',
        info: {
          error: { code: -32046, message: 'Cannot fulfill request' }
        }
      })
    ).toBe(true)
    expect(
      isRetryableEvmProviderError({
        code: 'CALL_EXCEPTION',
        info: {
          error: { code: -32000, message: 'execution reverted' }
        }
      })
    ).toBe(false)
  })

  it('rejects malformed chain identifiers before an operation runs', () => {
    expect(() => assertEvmRpcChainId(EVM_NETWORKS.ethereum, 'not-a-chain')).toThrow(
      /invalid chain ID/u
    )
    expect(() => assertEvmRpcChainId(EVM_NETWORKS.ethereum, null)).toThrow(
      /invalid chain ID/u
    )
  })

  it('fails over on ChainAdapterError network_unavailable after eth_chainId and stops on network_blocked', async () => {
    expect(
      isRetryableEvmProviderError(
        new ChainAdapterError(
          'network_unavailable',
          'The chain endpoint is unavailable through the configured proxy'
        )
      )
    ).toBe(true)
    expect(
      isRetryableEvmProviderError(
        new ChainAdapterError(
          'network_blocked',
          'Network access is blocked until the configured proxy is verified'
        )
      )
    ).toBe(false)
    expect(
      isRetryableEvmProviderError(
        Object.assign(new Error('This operation was aborted'), {
          name: 'AbortError'
        })
      )
    ).toBe(true)
    expect(
      isRetryableEvmProviderError(new Error('net::ERR_CONNECTION_RESET'))
    ).toBe(true)

    const network = withOnlyEndpoints(EVM_NETWORKS.bsc, 2)
    const calls: Array<{ url: string; method: string }> = []
    const transport: NetworkTransport = {
      async fetch() {
        throw new Error('not used')
      },
      async connectTls() {
        throw new Error('not used')
      },
      async getEthersUrl(request) {
        const payload = JSON.parse(
          Buffer.from(request.body ?? []).toString('utf8')
        ) as RpcPayload
        calls.push({ url: request.url, method: payload.method })
        if (
          request.url === network.rpcUrls[0] &&
          payload.method === 'eth_blockNumber'
        ) {
          throw new ChainAdapterError(
            'network_unavailable',
            'The chain endpoint is unavailable through the configured proxy'
          )
        }
        const result = payload.method === 'eth_chainId' ? '0x38' : '0x42'
        return {
          statusCode: 200,
          statusMessage: 'OK',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(
            JSON.stringify({ jsonrpc: '2.0', id: payload.id, result })
          )
        }
      }
    }

    const blockNumber = await withEvmProvider(network, transport, (provider) =>
      provider.getBlockNumber()
    )
    expect(blockNumber).toBe(0x42)
    expect(calls).toEqual([
      { url: network.rpcUrls[0], method: 'eth_chainId' },
      { url: network.rpcUrls[0], method: 'eth_blockNumber' },
      { url: network.rpcUrls[1], method: 'eth_chainId' },
      { url: network.rpcUrls[1], method: 'eth_blockNumber' }
    ])
  })

  it('disables JSON-RPC batching for endpoints without batchRequests supported', async () => {
    const publicEndpoint = EVM_NETWORKS.bsc.rpcEndpoints.find(
      (endpoint) => endpoint.url === 'https://bsc-dataseed-public.bnbchain.org'
    )
    expect(publicEndpoint?.capabilities.batchRequests).toBe('unsupported')

    let sawBatchArray = false
    const transport: NetworkTransport = {
      async fetch() {
        throw new Error('not used')
      },
      async connectTls() {
        throw new Error('not used')
      },
      async getEthersUrl(request) {
        const parsed = JSON.parse(
          Buffer.from(request.body ?? []).toString('utf8')
        ) as RpcPayload | RpcPayload[]
        if (Array.isArray(parsed)) {
          sawBatchArray = true
          throw new Error('Batch request sent to non-batch endpoint')
        }
        const result = parsed.method === 'eth_chainId' ? '0x38' : '0x1'
        return {
          statusCode: 200,
          statusMessage: 'OK',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(
            JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result })
          )
        }
      }
    }

    const singleOnlyNetwork = {
      ...EVM_NETWORKS.bsc,
      rpcEndpoints: [publicEndpoint!],
      rpcUrls: [publicEndpoint!.url]
    }
    const [a, b] = await withEvmProvider(
      singleOnlyNetwork,
      transport,
      (provider) => Promise.all([provider.getBlockNumber(), provider.getBlockNumber()])
    )
    expect([a, b]).toEqual([1, 1])
    expect(sawBatchArray).toBe(false)
  })
})
