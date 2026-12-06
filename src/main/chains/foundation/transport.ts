import type { Duplex } from 'node:stream'

import type {
  FetchCancelSignal,
  FetchGetUrlFunc,
  FetchRequest,
  GetUrlResponse
} from 'ethers'

import {
  BLOCKED_NETWORK_TRANSPORT,
  DEFAULT_NETWORK_FETCH_TIMEOUT_MS,
  type NetworkFetchInit,
  type NetworkTransport
} from '../../network/transport'
import { ChainAdapterError } from './errors'

const chainTransportBrand: unique symbol = Symbol('ARXChainTransport')

export const CHAIN_ENDPOINT_CLASSES = [
  'rpc',
  'node',
  'indexer',
  'explorer',
  'market',
  'broadcast'
] as const

export type ChainEndpointClass = (typeof CHAIN_ENDPOINT_CLASSES)[number]

export interface ChainTransportPolicy {
  mode: 'proxy-only' | 'blocked' | 'deterministic-fake'
  failClosed: true
  proxyResolvesDns: true
  directFallback: false
}

/**
 * Adapter-facing network surface. The private brand prevents a chain module
 * from supplying an arbitrary fetch implementation in place of the main
 * process's verified proxy transport.
 */
export interface ChainTransport {
  readonly [chainTransportBrand]: true
  readonly policy: ChainTransportPolicy
  fetch(
    endpointClass: ChainEndpointClass,
    input: string | URL,
    init?: NetworkFetchInit
  ): Promise<Response>
  getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse>
  connectTls(
    endpointClass: ChainEndpointClass,
    host: string,
    port: number
  ): Promise<Duplex>
}

function parseNetworkUrl(input: string | URL): URL {
  let url: URL
  try {
    url = input instanceof URL ? new URL(input) : new URL(input)
  } catch (error) {
    throw new ChainAdapterError('invalid_request', 'The network endpoint is invalid', {
      cause: error
    })
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ChainAdapterError(
      'network_policy_violation',
      'Chain endpoints must use HTTP or HTTPS through the proxy transport'
    )
  }
  if (url.username || url.password) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'Credentials must not be embedded in a chain endpoint URL'
    )
  }
  return url
}

function networkFailure(error: unknown): ChainAdapterError {
  if (error instanceof ChainAdapterError) return error
  const blocked =
    error instanceof Error && /blocked until|fail(?:ed)? closed/iu.test(error.message)
  return new ChainAdapterError(
    blocked ? 'network_blocked' : 'network_unavailable',
    blocked
      ? 'Network access is blocked until the configured proxy is verified'
      : 'The chain endpoint is unavailable through the configured proxy',
    { cause: error }
  )
}

class BoundChainTransport implements ChainTransport {
  readonly [chainTransportBrand] = true as const
  readonly policy: ChainTransportPolicy
  readonly #delegate: NetworkTransport

  constructor(delegate: NetworkTransport, mode: ChainTransportPolicy['mode']) {
    this.#delegate = delegate
    this.policy = Object.freeze({
      mode,
      failClosed: true,
      proxyResolvesDns: true,
      directFallback: false
    })
  }

  async fetch(
    _endpointClass: ChainEndpointClass,
    input: string | URL,
    init?: NetworkFetchInit
  ): Promise<Response> {
    const url = parseNetworkUrl(input)
    const timeoutMs = init?.timeoutMs ?? DEFAULT_NETWORK_FETCH_TIMEOUT_MS
    const controller =
      !init?.signal && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? new AbortController()
        : null
    const timer = controller
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null
    try {
      return await this.#delegate.fetch(
        url.toString(),
        controller ? { ...init, signal: controller.signal } : init
      )
    } catch (error) {
      throw networkFailure(error)
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    parseNetworkUrl(request.url)
    try {
      return await this.#delegate.getEthersUrl(request, signal)
    } catch (error) {
      throw networkFailure(error)
    }
  }

  async connectTls(
    _endpointClass: ChainEndpointClass,
    host: string,
    port: number
  ): Promise<Duplex> {
    if (!host.trim() || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new ChainAdapterError('invalid_request', 'The TLS endpoint is invalid')
    }
    try {
      return await this.#delegate.connectTls(host, port)
    } catch (error) {
      throw networkFailure(error)
    }
  }
}

export interface TestChainTransportDriver {
  fetch(
    endpointClass: ChainEndpointClass,
    input: URL,
    init?: RequestInit
  ): Promise<Response>
  getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse>
  connectTls(
    endpointClass: ChainEndpointClass,
    host: string,
    port: number
  ): Promise<Duplex>
}

class TestChainTransport implements ChainTransport {
  readonly [chainTransportBrand] = true as const
  readonly policy: ChainTransportPolicy = Object.freeze({
    mode: 'deterministic-fake',
    failClosed: true,
    proxyResolvesDns: true,
    directFallback: false
  })
  readonly #driver: TestChainTransportDriver

  constructor(driver: TestChainTransportDriver) {
    this.#driver = driver
  }

  async fetch(
    endpointClass: ChainEndpointClass,
    input: string | URL,
    init?: RequestInit
  ): Promise<Response> {
    return await this.#driver.fetch(endpointClass, parseNetworkUrl(input), init)
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    parseNetworkUrl(request.url)
    return await this.#driver.getEthersUrl(request, signal)
  }

  async connectTls(
    endpointClass: ChainEndpointClass,
    host: string,
    port: number
  ): Promise<Duplex> {
    return await this.#driver.connectTls(endpointClass, host, port)
  }
}

Object.freeze(BoundChainTransport.prototype)
Object.freeze(TestChainTransport.prototype)

/** Called once by main-process composition code with ProxyService. */
export function createChainTransport(transport: NetworkTransport): ChainTransport {
  return Object.freeze(new BoundChainTransport(transport, 'proxy-only'))
}

export const BLOCKED_CHAIN_TRANSPORT: ChainTransport = Object.freeze(
  new BoundChainTransport(BLOCKED_NETWORK_TRANSPORT, 'blocked')
)

export function assertChainTransport(
  value: unknown
): asserts value is ChainTransport {
  if (
    typeof value !== 'object' ||
    value === null ||
    !(chainTransportBrand in value) ||
    value[chainTransportBrand] !== true
  ) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'Chain modules require the main-process proxy transport'
    )
  }
}

export function bindChainEthersTransport(
  transport: ChainTransport
): FetchGetUrlFunc {
  return transport.getEthersUrl.bind(transport)
}

export function bindChainSdkFetch(
  transport: ChainTransport,
  endpointClass: ChainEndpointClass
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return (input, init) => transport.fetch(endpointClass, input, init)
}

/** Internal constructor used by the deterministic fake harness. */
export function createTestChainTransport(
  driver: TestChainTransportDriver
): ChainTransport {
  return Object.freeze(new TestChainTransport(driver))
}
