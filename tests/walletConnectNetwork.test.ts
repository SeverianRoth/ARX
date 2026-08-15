import { describe, expect, it, vi } from 'vitest'

import {
  createProxyBoundWebSocket,
  installWalletConnectNetworkBoundary
} from '../src/main/walletConnect/walletConnectNetwork'
import type { ProxyService } from '../src/main/network/proxyService'

describe('WalletConnect proxy-only network boundary', () => {
  it('rejects cleartext relay transport and fails closed without a verified proxy', () => {
    const WebSocket = createProxyBoundWebSocket(() => ({
      mode: 'unconfigured',
      configured: false,
      ready: false
    }))
    expect(() => new WebSocket('ws://relay.walletconnect.org')).toThrow(/WSS/u)
    expect(() => new WebSocket('wss://relay.walletconnect.org')).toThrow(
      /blocked until the SOCKS5 proxy/u
    )
  })

  it('routes global WalletConnect fetch through ProxyService and restores globals', async () => {
    const originalFetch = globalThis.fetch
    const originalWebSocket = Object.getOwnPropertyDescriptor(
      globalThis,
      'WebSocket'
    )
    const proxyFetch = vi.fn(async () => new Response('proxied'))
    const proxy = {
      getStatus: () => ({
        mode: 'proxy',
        configured: true,
        ready: true,
        endpoint: { protocol: 'socks5', host: '127.0.0.1', port: 9050 }
      }),
      fetch: proxyFetch
    } as unknown as ProxyService
    const boundary = installWalletConnectNetworkBoundary(proxy)
    try {
      await expect(globalThis.fetch('http://example.com')).rejects.toThrow(/HTTPS/u)
      await expect(globalThis.fetch('https://example.com/check')).resolves.toBeInstanceOf(
        Response
      )
      expect(proxyFetch).toHaveBeenCalledWith(
        'https://example.com/check',
        expect.objectContaining({ method: 'GET' })
      )
    } finally {
      boundary.restore()
    }
    expect(globalThis.fetch).toBe(originalFetch)
    expect(Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')).toEqual(
      originalWebSocket
    )
  })
})
