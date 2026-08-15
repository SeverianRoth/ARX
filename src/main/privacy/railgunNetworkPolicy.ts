import type { NetworkTransport } from '../network/transport'
import {
  RAILGUN_PRODUCTION_POI_URL,
  type RailgunWorkerNetworkRequest,
  type RailgunWorkerNetworkResponse
} from './railgunProtocol'

const RAILGUN_GRAPHQL_URL =
  'https://rail-squid.squids.live/squid-railgun-ethereum-v2/graphql'
const RAILGUN_ARTIFACT_ORIGIN = 'https://ipfs-lb.com'
const RAILGUN_ARTIFACT_PATH = /^\/ipfs\/[A-Za-z0-9]+\/[A-Za-z0-9._/-]+$/u
const MAX_REQUEST_BYTES = 4 * 1024 * 1024
const MAX_STANDARD_RESPONSE_BYTES = 96 * 1024 * 1024
const MAX_ARTIFACT_RESPONSE_BYTES = 512 * 1024 * 1024
const MAX_NETWORK_TIMEOUT_MS = 90_000
const FORWARDED_REQUEST_HEADERS = new Set([
  'accept',
  'content-type',
  'user-agent'
])
const FORWARDED_RESPONSE_HEADERS = new Set([
  'cache-control',
  'content-length',
  'content-type',
  'etag',
  'last-modified'
])

export type RailgunNetworkRequestClass =
  | 'rpc'
  | 'graphql'
  | 'poi'
  | 'artifact'

function canonicalEndpoint(value: string): string {
  const url = new URL(value)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  ) {
    throw new Error('RAILGUN endpoints must be credential-free HTTPS URLs')
  }
  return `${url.origin}${url.pathname.replace(/\/$/u, '') || '/'}`
}

export class RailgunNetworkPolicy {
  readonly #rpcEndpoints: ReadonlySet<string>

  constructor(rpcUrls: readonly string[]) {
    if (rpcUrls.length === 0 || rpcUrls.length > 4) {
      throw new Error('RAILGUN requires one to four admitted Ethereum RPCs')
    }
    this.#rpcEndpoints = new Set(rpcUrls.map(canonicalEndpoint))
  }

  classify(urlValue: string, methodValue: string): RailgunNetworkRequestClass {
    let url: URL
    try {
      url = new URL(urlValue)
    } catch {
      throw new Error('RAILGUN attempted an invalid network URL')
    }
    const method = methodValue.toUpperCase()
    if (
      (method !== 'GET' && method !== 'POST') ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new Error('RAILGUN attempted a forbidden network request')
    }

    const canonical = `${url.origin}${url.pathname.replace(/\/$/u, '') || '/'}`
    if (this.#rpcEndpoints.has(canonical) && !url.search) {
      if (method !== 'POST') {
        throw new Error('RAILGUN Ethereum RPC must use POST')
      }
      return 'rpc'
    }
    if (url.toString() === RAILGUN_GRAPHQL_URL && method === 'POST') {
      return 'graphql'
    }
    if (
      url.origin === new URL(RAILGUN_PRODUCTION_POI_URL).origin &&
      url.pathname === '/' &&
      !url.search &&
      method === 'POST'
    ) {
      return 'poi'
    }
    if (
      url.origin === RAILGUN_ARTIFACT_ORIGIN &&
      method === 'GET' &&
      !url.search &&
      RAILGUN_ARTIFACT_PATH.test(url.pathname) &&
      !url.pathname.includes('/../') &&
      !url.pathname.includes('//') &&
      !url.pathname.includes('%')
    ) {
      return 'artifact'
    }
    throw new Error('RAILGUN attempted an unapproved network destination')
  }
}

function cleanNetworkError(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error)
  return value
    .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 240) || 'RAILGUN proxied request failed'
}

function filteredHeaders(
  input: readonly (readonly [string, string])[],
  allowed: ReadonlySet<string>
): Headers {
  const headers = new Headers()
  for (const [rawName, rawValue] of input) {
    const name = rawName.trim().toLowerCase()
    if (
      !allowed.has(name) ||
      rawValue.length > 8_192 ||
      /[\r\n]/u.test(rawValue)
    ) {
      continue
    }
    headers.append(name, rawValue)
  }
  return headers
}

async function readResponseWithLimit(
  response: Response,
  maximumBytes: number
): Promise<ArrayBuffer> {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    throw new Error('RAILGUN proxied response exceeds its admitted size')
  }
  if (!response.body) return new ArrayBuffer(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maximumBytes) {
        await reader.cancel()
        throw new Error('RAILGUN proxied response exceeds its admitted size')
      }
      chunks.push(value)
    }
    const combined = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
    return combined.buffer.slice(
      combined.byteOffset,
      combined.byteOffset + combined.byteLength
    )
  } finally {
    reader.releaseLock()
  }
}

export async function performRailgunNetworkRequest(
  transport: NetworkTransport,
  policy: RailgunNetworkPolicy,
  request: RailgunWorkerNetworkRequest
): Promise<RailgunWorkerNetworkResponse> {
  try {
    const requestClass = policy.classify(request.url, request.method)
    const body = request.body ? Buffer.from(request.body) : undefined
    if (body && body.byteLength > MAX_REQUEST_BYTES) {
      throw new Error('RAILGUN proxied request exceeds its admitted size')
    }
    const timeoutMs = Math.max(
      1_000,
      Math.min(request.timeoutMs, MAX_NETWORK_TIMEOUT_MS)
    )
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await transport.fetch(request.url, {
        method: request.method.toUpperCase(),
        headers: filteredHeaders(request.headers, FORWARDED_REQUEST_HEADERS),
        body,
        redirect: 'error',
        signal: controller.signal
      })
      if (response.status >= 300 && response.status < 400) {
        throw new Error('RAILGUN proxied request attempted a redirect')
      }
      const responseBody = await readResponseWithLimit(
        response,
        requestClass === 'artifact'
          ? MAX_ARTIFACT_RESPONSE_BYTES
          : MAX_STANDARD_RESPONSE_BYTES
      )
      return {
        type: 'network-response',
        id: request.id,
        status: response.status,
        statusText: response.statusText,
        headers: [
          ...filteredHeaders(
            [...response.headers.entries()],
            FORWARDED_RESPONSE_HEADERS
          ).entries()
        ],
        body: responseBody
      }
    } finally {
      clearTimeout(timer)
      body?.fill(0)
    }
  } catch (error) {
    return {
      type: 'network-response',
      id: request.id,
      error: cleanNetworkError(error)
    }
  }
}
