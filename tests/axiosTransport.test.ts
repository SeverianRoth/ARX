import axios from 'axios'
import { describe, expect, it } from 'vitest'

import { createAxiosTransportAdapter } from '../src/main/network/axiosTransport'
import type { NetworkTransport } from '../src/main/network/transport'

describe('proxy-bound Axios adapter', () => {
  it('routes transformed SDK JSON and query parameters through NetworkTransport', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const transport: NetworkTransport = {
      fetch: async (url, init) => {
        seen.push({ url, init })
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      },
      getEthersUrl: async () => {
        throw new Error('unused')
      },
      connectTls: async () => {
        throw new Error('unused')
      }
    }
    const client = axios.create({ adapter: createAxiosTransportAdapter(transport) })
    await expect(
      client.post('https://executor.example/v0/quote', { amount: '10' }, {
        params: { source: 2, destination: 30 }
      })
    ).resolves.toMatchObject({ data: { ok: true }, status: 200 })
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe(
      'https://executor.example/v0/quote?source=2&destination=30'
    )
    expect(seen[0].init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      body: '{"amount":"10"}'
    })
  })

  it('rejects non-HTTPS and credential-bearing SDK requests before transport', async () => {
    let calls = 0
    const transport = {
      fetch: async () => {
        calls += 1
        return new Response()
      }
    } as NetworkTransport
    const client = axios.create({ adapter: createAxiosTransportAdapter(transport) })
    await expect(client.get('http://executor.example/status')).rejects.toThrow(
      'must use HTTPS'
    )
    await expect(
      client.get('https://user:secret@executor.example/status')
    ).rejects.toThrow('must not contain credentials')
    expect(calls).toBe(0)
  })

  it('preserves provider status failures as Axios responses without leaking details', async () => {
    const transport = {
      fetch: async () =>
        new Response('{"internal":"hidden"}', {
          status: 503,
          headers: { 'content-type': 'application/json' }
        })
    } as NetworkTransport
    const client = axios.create({ adapter: createAxiosTransportAdapter(transport) })
    await expect(client.get('https://executor.example/status')).rejects.toMatchObject({
      code: 'ERR_BAD_RESPONSE',
      response: { status: 503 }
    })
  })
})
