import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { connect as tlsConnect } from 'node:tls'

import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'
import { SocksClient } from 'socks'

import type { NetworkTransport } from '../../src/main/network/transport'

export function normalizeLiveProxyRequestHeaders(
  headers: HeadersInit | undefined
): HeadersInit | undefined {
  return headers instanceof Headers
    ? Object.fromEntries(headers.entries())
    : headers
}

export function liveProxyEndpoint(): { host: string; port: number } {
  const value = process.env.ARX_LIVE_SOCKS_PROXY ?? ''
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/u.exec(value)
  if (!match) throw new Error('ARX_LIVE_SOCKS_PROXY must be IPv4:port')
  const port = Number(match[2])
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('ARX_LIVE_SOCKS_PROXY has an invalid port')
  }
  return { host: match[1], port }
}

async function connectTls(host: string, port: number): Promise<TLSSocket> {
  const proxy = liveProxyEndpoint()
  const established = await SocksClient.createConnection({
    command: 'connect',
    proxy: { ...proxy, type: 5 },
    destination: { host, port },
    timeout: 20_000,
    set_tcp_nodelay: true
  })
  return await new Promise<TLSSocket>((resolve, reject) => {
    const socket = tlsConnect({
      socket: established.socket,
      servername: host,
      rejectUnauthorized: true
    })
    socket.once('secureConnect', () => resolve(socket))
    socket.once('error', reject)
  })
}

async function proxyFetch(
  input: string,
  init: RequestInit = {}
): Promise<Response> {
  const url = new URL(input)
  if (url.protocol !== 'https:') {
    throw new Error('Live conformance transport permits HTTPS only')
  }
  const socket = await connectTls(url.hostname, Number(url.port || 443))
  const requestHeaders = normalizeLiveProxyRequestHeaders(init.headers)
  return await new Promise<Response>((resolve, reject) => {
    const request = httpsRequest(
      url,
      {
        method: init.method ?? 'GET',
        headers: requestHeaders as Record<string, string> | undefined,
        agent: false,
        createConnection: () => socket
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer | Uint8Array) => {
          chunks.push(Buffer.from(chunk))
        })
        response.once('end', () => {
          const headers = new Headers()
          for (const [name, value] of Object.entries(response.headers)) {
            if (Array.isArray(value)) {
              for (const item of value) headers.append(name, item)
            } else if (value !== undefined) {
              headers.set(name, String(value))
            }
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status: response.statusCode ?? 500,
              statusText: response.statusMessage,
              headers
            })
          )
        })
      }
    )
    request.once('error', reject)
    const abort = (): void => request.destroy(new Error('Request aborted'))
    init.signal?.addEventListener('abort', abort, { once: true })
    request.once('close', () => init.signal?.removeEventListener('abort', abort))
    if (init.body !== undefined && init.body !== null) {
      if (
        typeof init.body !== 'string' &&
        !Buffer.isBuffer(init.body) &&
        !(init.body instanceof Uint8Array)
      ) {
        request.destroy(new Error('Unsupported live conformance request body'))
        return
      }
      request.write(init.body)
    }
    request.end()
  })
}

export function createLiveProxyTransport(): NetworkTransport {
  return {
    fetch: proxyFetch,
    connectTls,
    getEthersUrl: async (
      request: FetchRequest,
      signal?: FetchCancelSignal
    ): Promise<GetUrlResponse> => {
      signal?.checkSignal()
      const headers = { ...request.headers }
      delete headers['accept-encoding']
      delete headers['content-length']
      const response = await proxyFetch(request.url, {
        method: request.method,
        headers,
        body: request.body ? Buffer.from(request.body) : undefined,
        signal: signal
          ? AbortSignal.any([
              AbortSignal.timeout(request.timeout),
              await new Promise<AbortSignal>((resolve) => {
                const controller = new AbortController()
                signal.addListener(() => controller.abort())
                resolve(controller.signal)
              })
            ])
          : AbortSignal.timeout(request.timeout)
      })
      return {
        statusCode: response.status,
        statusMessage: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        body: new Uint8Array(await response.arrayBuffer())
      }
    }
  }
}
