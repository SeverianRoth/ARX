import { isIP } from 'node:net'

import { SocksProxyAgent } from 'socks-proxy-agent'
import WebSocket from 'ws'

import type { ARXProxyEndpoint, ARXProxyStatus } from '../../shared/proxy'
import type { ProxyService } from '../network/proxyService'

function proxyUrl(endpoint: ARXProxyEndpoint): string {
  const host = isIP(endpoint.host) === 6 ? `[${endpoint.host}]` : endpoint.host
  // socks5h delegates DNS resolution to the configured proxy.
  return `socks5h://${host}:${endpoint.port}`
}

function requireVerifiedEndpoint(
  getStatus: () => ARXProxyStatus
): ARXProxyEndpoint {
  const status = getStatus()
  if (!status.ready || !status.endpoint) {
    throw new Error(
      'WalletConnect is blocked until the SOCKS5 proxy is configured and verified'
    )
  }
  return status.endpoint
}

export function createProxyBoundWebSocket(
  getStatus: () => ARXProxyStatus
): typeof WebSocket {
  const ProxyBoundWebSocket = class extends WebSocket {
    constructor(
      address: string | URL,
      protocols?: string | string[],
      options: WebSocket.ClientOptions = {}
    ) {
      const url = new URL(String(address))
      if (url.protocol !== 'wss:') {
        throw new Error('WalletConnect relay connections require WSS')
      }
      const endpoint = requireVerifiedEndpoint(getStatus)
      super(address, protocols, {
        ...options,
        agent: new SocksProxyAgent(proxyUrl(endpoint))
      })
    }
  }
  return ProxyBoundWebSocket as unknown as typeof WebSocket
}

function extractFetchUrl(input: string | URL | Request): URL {
  if (typeof input === 'string') return new URL(input)
  if (input instanceof URL) return new URL(input.toString())
  return new URL(input.url)
}

function isLoopbackHttpUrl(url: URL): boolean {
  if (url.protocol !== 'http:') return false
  const hostname = url.hostname.toLowerCase()
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]'
  )
}

async function proxyBoundFetch(
  proxyService: ProxyService,
  originalFetch: typeof fetch | undefined,
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  const url = extractFetchUrl(input)
  if (isLoopbackHttpUrl(url)) {
    if (!originalFetch) {
      throw new Error('Loopback HTTP fetch transport is unavailable')
    }
    return originalFetch(input, init)
  }
  if (url.protocol !== 'https:') {
    throw new Error('WalletConnect HTTP requests require HTTPS')
  }
  const request = new Request(input, init)
  const method = request.method.toUpperCase()
  const body =
    method === 'GET' || method === 'HEAD'
      ? undefined
      : Buffer.from(await request.arrayBuffer())
  try {
    return await proxyService.fetch(url.toString(), {
      method,
      headers: Object.fromEntries(request.headers.entries()),
      ...(body ? { body } : {}),
      redirect: request.redirect,
      signal: request.signal
    })
  } finally {
    body?.fill(0)
  }
}

export interface InstalledWalletConnectNetworkBoundary {
  restore: () => void
}

/**
 * WalletConnect's official Node client resolves global fetch/WebSocket at
 * runtime. Install proxy-only implementations before importing WalletKit so
 * relay, Verify, Echo, and telemetry traffic cannot fall back to clearnet.
 */
export function installWalletConnectNetworkBoundary(
  proxyService: ProxyService
): InstalledWalletConnectNetworkBoundary {
  const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const webSocketDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'WebSocket'
  )
  const originalFetch =
    typeof globalThis.fetch === 'function'
      ? globalThis.fetch.bind(globalThis)
      : undefined
  const ProxyBoundWebSocket = createProxyBoundWebSocket(() =>
    proxyService.getStatus()
  )

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: (input: string | URL | Request, init?: RequestInit) =>
      proxyBoundFetch(proxyService, originalFetch, input, init)
  })
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: ProxyBoundWebSocket
  })

  let restored = false
  return {
    restore: () => {
      if (restored) return
      restored = true
      if (fetchDescriptor) {
        Object.defineProperty(globalThis, 'fetch', fetchDescriptor)
      } else {
        Reflect.deleteProperty(globalThis, 'fetch')
      }
      if (webSocketDescriptor) {
        Object.defineProperty(globalThis, 'WebSocket', webSocketDescriptor)
      } else {
        Reflect.deleteProperty(globalThis, 'WebSocket')
      }
    }
  }
}
