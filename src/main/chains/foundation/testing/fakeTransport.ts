import { PassThrough, type Duplex } from 'node:stream'

import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'

import { ChainAdapterError } from '../errors'
import {
  createTestChainTransport,
  type ChainEndpointClass,
  type ChainTransport,
  type TestChainTransportDriver
} from '../transport'

export interface FakeHttpResponse {
  status?: number
  statusText?: string
  headers?: Readonly<Record<string, string>>
  body?: string | Uint8Array
}

export interface FakeHttpExchange {
  endpointClass: ChainEndpointClass
  url: string
  method?: string
  response?: FakeHttpResponse
  error?: Error
}

export interface FakeTlsExchange {
  endpointClass: ChainEndpointClass
  host: string
  port: number
  createSocket?: () => Duplex
  error?: Error
}

export interface FakeTransportRequest {
  kind: 'http' | 'tls'
  endpointClass: ChainEndpointClass
  target: string
  method?: string
}

export interface DeterministicFakeTransport {
  transport: ChainTransport
  requests: readonly FakeTransportRequest[]
  assertExhausted(): void
}

function normalizedMethod(method?: string): string {
  return (method ?? 'GET').toUpperCase()
}

function mismatch(message: string): never {
  throw new ChainAdapterError('network_policy_violation', message)
}

class FakeTransportDriver implements TestChainTransportDriver {
  readonly requests: FakeTransportRequest[] = []
  readonly #http: FakeHttpExchange[]
  readonly #tls: FakeTlsExchange[]

  constructor(http: readonly FakeHttpExchange[], tls: readonly FakeTlsExchange[]) {
    this.#http = http.map((exchange) => ({ ...exchange }))
    this.#tls = tls.map((exchange) => ({ ...exchange }))
  }

  async fetch(
    endpointClass: ChainEndpointClass,
    input: URL,
    init?: RequestInit
  ): Promise<Response> {
    const method = normalizedMethod(init?.method)
    this.requests.push({
      kind: 'http',
      endpointClass,
      target: input.toString(),
      method
    })
    const exchange = this.#http.shift()
    if (!exchange) mismatch('Unexpected adapter HTTP request; no fake route remains')
    if (
      exchange.endpointClass !== endpointClass ||
      new URL(exchange.url).toString() !== input.toString() ||
      normalizedMethod(exchange.method) !== method
    ) {
      mismatch('Adapter HTTP request did not match the next deterministic route')
    }
    if (exchange.error) throw exchange.error
    const response = exchange.response ?? {}
    return new Response(response.body ?? '', {
      status: response.status ?? 200,
      statusText: response.statusText,
      headers: response.headers
    })
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    signal?.checkSignal()
    const response = await this.fetch('rpc', new URL(request.url), {
      method: request.method,
      headers: request.headers,
      body: request.body ? Buffer.from(request.body) : undefined
    })
    return {
      statusCode: response.status,
      statusMessage: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      body: new Uint8Array(await response.arrayBuffer())
    }
  }

  async connectTls(
    endpointClass: ChainEndpointClass,
    host: string,
    port: number
  ): Promise<Duplex> {
    this.requests.push({
      kind: 'tls',
      endpointClass,
      target: `${host}:${port}`
    })
    const exchange = this.#tls.shift()
    if (!exchange) mismatch('Unexpected adapter TLS request; no fake route remains')
    if (
      exchange.endpointClass !== endpointClass ||
      exchange.host !== host ||
      exchange.port !== port
    ) {
      mismatch('Adapter TLS request did not match the next deterministic route')
    }
    if (exchange.error) throw exchange.error
    return exchange.createSocket?.() ?? new PassThrough()
  }

  assertExhausted(): void {
    if (this.#http.length !== 0 || this.#tls.length !== 0) {
      throw new ChainAdapterError(
        'verification_failed',
        'The adapter did not consume every deterministic transport route',
        {
          diagnostic: `${this.#http.length} HTTP and ${this.#tls.length} TLS routes remain`
        }
      )
    }
  }
}

export function createDeterministicFakeTransport(options: {
  http?: readonly FakeHttpExchange[]
  tls?: readonly FakeTlsExchange[]
} = {}): DeterministicFakeTransport {
  const driver = new FakeTransportDriver(options.http ?? [], options.tls ?? [])
  return {
    transport: createTestChainTransport(driver),
    requests: driver.requests,
    assertExhausted: () => driver.assertExhausted()
  }
}
