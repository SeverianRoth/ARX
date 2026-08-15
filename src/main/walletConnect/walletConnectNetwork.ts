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

async function proxyBoundFetch(
  proxyService: ProxyService,
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  const request = new Request(input, init)
  const url = new URL(request.url)
  if (url.protocol !== 'https:') {
    throw new Error('WalletConnect HTTP requests require HTTPS')
  }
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
  const ProxyBoundWebSocket = createProxyBoundWebSocket(() =>
    proxyService.getStatus()
  )

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: (input: string | URL | Request, init?: RequestInit) =>
      proxyBoundFetch(proxyService, input, init)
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
