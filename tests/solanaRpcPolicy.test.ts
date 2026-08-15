import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'
import { PublicKey } from '@solana/web3.js'
import { describe, expect, it, vi } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import { SOLANA_RPC_URL } from '../src/main/wallet/networkConfig'
import { createSolanaConnection } from '../src/main/wallet/solanaRpc'

function transportWithFetch(
  fetch: NetworkTransport['fetch']
): NetworkTransport {
  return {
    fetch,
    getEthersUrl: vi.fn(
      async (_request: FetchRequest, _signal?: FetchCancelSignal) =>
        ({}) as GetUrlResponse
    ),
    connectTls: vi.fn(async () => {
      throw new Error('TLS is not used by the Solana RPC policy test')
    })
  }
}

function rpcMethod(init?: RequestInit): { id: number | string; method: string } {
  return JSON.parse(String(init?.body ?? '')) as {
    id: number | string
    method: string
  }
}

describe('Solana RPC rate-limit policy', () => {
  it('retries a bounded read-only 429 through the same injected transport', async () => {
    let calls = 0
    const transport = transportWithFetch(async (url, init) => {
      expect(url).toBe(SOLANA_RPC_URL)
      const request = rpcMethod(init)
      calls += 1
      if (calls === 1) {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: request.id,
            error: { code: 429, message: 'rate limited' }
          },
          { status: 429, headers: { 'retry-after': '0' } }
        )
      }
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        result: { context: { slot: 1 }, value: 7 }
      })
    })
    await expect(
      createSolanaConnection(transport).getBalance(PublicKey.default)
    ).resolves.toBe(7)
    expect(calls).toBe(2)
  })

  it('retries a JSON-RPC 429 returned with HTTP 200 without exposing it to web3', async () => {
    let calls = 0
    const transport = transportWithFetch(async (_url, init) => {
      const request = rpcMethod(init)
      calls += 1
      if (calls < 5) {
        return Response.json({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: 429, message: 'Too many requests' }
        }, { headers: { 'retry-after': '0' } })
      }
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        result: { context: { slot: 1 }, value: 9 }
      })
    })

    await expect(
      createSolanaConnection(transport).getBalance(PublicKey.default)
    ).resolves.toBe(9)
    expect(calls).toBe(5)
  })

  it('never automatically retries a transaction broadcast', async () => {
    let calls = 0
    const transport = transportWithFetch(async (_url, init) => {
      const request = rpcMethod(init)
      calls += 1
      return Response.json(
        {
          jsonrpc: '2.0',
          id: request.id,
          error: { code: 429, message: 'rate limited' }
        },
        { status: 429, headers: { 'retry-after': '0' } }
      )
    })
    await expect(
      createSolanaConnection(transport).sendEncodedTransaction('AQ==')
    ).rejects.toThrow(/429/iu)
    expect(calls).toBe(1)
  })

  it('bounds concurrent reads across provider connections without a one-request bottleneck', async () => {
    const starts: string[] = []
    let active = 0
    let maximumActive = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const transport = transportWithFetch(async (_url, init) => {
      const request = rpcMethod(init)
      starts.push(request.method)
      active += 1
      maximumActive = Math.max(maximumActive, active)
      await gate
      active -= 1
      return Response.json({ jsonrpc: '2.0', id: request.id, result: [] })
    })
    const first = createSolanaConnection(transport)
    const second = createSolanaConnection(transport)
    const third = createSolanaConnection(transport)
    const pending = Promise.all([
      first.getProgramAccounts(PublicKey.default),
      second.getProgramAccounts(PublicKey.default),
      third.getProgramAccounts(PublicKey.default)
    ])
    await vi.waitFor(() => expect(starts).toHaveLength(2))
    expect(maximumActive).toBe(2)
    release()
    await pending
    expect(starts).toHaveLength(3)
    expect(maximumActive).toBe(2)
  })

  it('propagates a quote cancellation into the injected RPC transport', async () => {
    const controller = new AbortController()
    const fetch = vi.fn(
      async (_url: string, init?: RequestInit): Promise<Response> =>
        await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (!signal) {
            reject(new Error('Solana RPC request omitted its cancellation signal'))
            return
          }
          signal.addEventListener(
            'abort',
            () => reject(signal.reason),
            { once: true }
          )
        })
    )
    const pending = createSolanaConnection(
      transportWithFetch(fetch),
      'solana',
      { signal: controller.signal, requestTimeoutMs: 10_000 }
    ).getBalance(PublicKey.default)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    controller.abort(new Error('quote deadline reached'))

    await expect(pending).rejects.toThrow('quote deadline reached')
  })
})
