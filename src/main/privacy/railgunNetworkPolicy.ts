import type { NetworkFetchInit, NetworkTransport } from '../network/transport'
import {
  RAILGUN_PRODUCTION_POI_URL,
  RAILGUN_SCAN_HEAD_LAG_BLOCKS,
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
const MAX_ARTIFACT_TIMEOUT_MS = 120_000
const MAX_RPC_FAILURE_ENVELOPE_BYTES = 64 * 1024
export const RAILGUN_GRAPHQL_RETRY_DELAYS_MS = Object.freeze([250, 750] as const)
const TRANSIENT_GRAPHQL_STATUS = new Set([408, 429, 500, 502, 503, 504])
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

async function sleepWithSignal(
  milliseconds: number,
  signal?: AbortSignal | null
): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('RAILGUN proxied request was canceled')
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('RAILGUN proxied request was canceled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchWithGraphQLRetry(
  transport: NetworkTransport,
  requestClass: RailgunNetworkRequestClass,
  url: string,
  init: NetworkFetchInit
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new Error('RAILGUN proxied request was canceled')
    }
    const response = await transport.fetch(url, init)
    if (
      requestClass !== 'graphql' ||
      !TRANSIENT_GRAPHQL_STATUS.has(response.status) ||
      attempt >= RAILGUN_GRAPHQL_RETRY_DELAYS_MS.length
    ) {
      return response
    }
    await response.body?.cancel().catch(() => undefined)
    await sleepWithSignal(RAILGUN_GRAPHQL_RETRY_DELAYS_MS[attempt], init.signal)
  }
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
  maximumBytes: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    throw new Error('RAILGUN proxied response exceeds its admitted size')
  }
  if (!response.body) return new ArrayBuffer(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined)
        throw signal.reason ?? new Error('RAILGUN proxied request was canceled')
      }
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
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

function isEmbeddedTransientRPCFailure(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const envelope = value as Record<string, unknown>
  if ('error' in envelope || !('result' in envelope)) return false
  const result = envelope.result
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return false
  }
  const embedded = result as Record<string, unknown>
  return (
    Object.keys(embedded).every((key) =>
      key === 'code' || key === 'message' || key === 'data'
    ) &&
    typeof embedded.code === 'number' &&
    Number.isInteger(embedded.code) &&
    [429, 500, 502, 503, 504].includes(embedded.code) &&
    typeof embedded.message === 'string'
  )
}

/**
 * Some public RPCs intermittently return an upstream HTTP-style failure inside
 * JSON-RPC `result` instead of the required `error` member. Ethers then treats
 * that object as a successful block number, throws during numeric decoding,
 * and never gives its FallbackProvider a usable provider failure. Reject the
 * malformed transport response so the maintained fallback provider can try
 * the next admitted RPC.
 */
function assertNoEmbeddedTransientRPCFailure(body: ArrayBuffer): void {
  if (body.byteLength > MAX_RPC_FAILURE_ENVELOPE_BYTES) return
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(body).toString('utf8')) as unknown
  } catch {
    return
  }
  const responses = Array.isArray(parsed) ? parsed : [parsed]
  if (responses.some(isEmbeddedTransientRPCFailure)) {
    throw new Error('RAILGUN RPC returned an embedded transient provider failure')
  }
}

function jsonRpcIdKey(value: unknown): string | undefined {
  if (
    value !== null &&
    typeof value !== 'string' &&
    typeof value !== 'number'
  ) {
    return undefined
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return undefined
  return JSON.stringify(value)
}

function jsonRpcItems(value: unknown): readonly Record<string, unknown>[] {
  const values = Array.isArray(value) ? value : [value]
  if (
    values.some(
      (item) => item === null || typeof item !== 'object' || Array.isArray(item)
    )
  ) {
    return []
  }
  return values as readonly Record<string, unknown>[]
}

function requestedBlockNumberIds(requestBody: Buffer): ReadonlySet<string> {
  if (requestBody.byteLength > MAX_RPC_FAILURE_ENVELOPE_BYTES) return new Set()
  let parsed: unknown
  try {
    parsed = JSON.parse(requestBody.toString('utf8')) as unknown
  } catch {
    return new Set()
  }
  const items = jsonRpcItems(parsed)
  if (items.length === 0) return new Set()
  const matching = new Set<string>()
  const duplicateIds = new Set<string>()
  const observedIds = new Set<string>()
  for (const item of items) {
    const id = jsonRpcIdKey(item.id)
    if (id === undefined) continue
    if (observedIds.has(id)) duplicateIds.add(id)
    observedIds.add(id)
    if (
      item.jsonrpc === '2.0' &&
      item.method === 'eth_blockNumber'
    ) {
      matching.add(id)
    }
  }
  for (const id of duplicateIds) matching.delete(id)
  return matching
}

function arrayBufferFromBuffer(value: Buffer): ArrayBuffer {
  return value.buffer.slice(
    value.byteOffset,
    value.byteOffset + value.byteLength
  ) as ArrayBuffer
}

/**
 * The official Engine asks for `eth_blockNumber` and then scans logs through
 * that exact tip. Credential-free RPCs commonly advertise a block before the
 * same provider's log index can serve it; because the tip advances on every
 * retry, this otherwise creates a permanent 50% / `Incomplete` loop. Lower
 * only the response correlated to an exact `eth_blockNumber` request. The
 * Engine's own slow scan, Merkle-root checks, and POI validation stay intact.
 */
function normalizeRailgunScanHead(
  requestBody: Buffer | undefined,
  responseBody: ArrayBuffer
): { readonly body: ArrayBuffer; readonly changed: boolean } {
  if (
    !requestBody ||
    requestBody.byteLength > MAX_RPC_FAILURE_ENVELOPE_BYTES ||
    responseBody.byteLength > MAX_RPC_FAILURE_ENVELOPE_BYTES
  ) {
    return { body: responseBody, changed: false }
  }
  const blockNumberIds = requestedBlockNumberIds(requestBody)
  if (blockNumberIds.size === 0) {
    return { body: responseBody, changed: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(responseBody).toString('utf8')) as unknown
  } catch {
    return { body: responseBody, changed: false }
  }
  const responses = jsonRpcItems(parsed)
  if (responses.length === 0) {
    return { body: responseBody, changed: false }
  }
  let changed = false
  for (const response of responses) {
    const id = jsonRpcIdKey(response.id)
    if (
      id === undefined ||
      !blockNumberIds.has(id) ||
      response.jsonrpc !== '2.0' ||
      Object.prototype.hasOwnProperty.call(response, 'error') ||
      typeof response.result !== 'string' ||
      !/^0x(?:0|[1-9a-f][0-9a-f]*)$/iu.test(response.result)
    ) {
      continue
    }
    const reported = BigInt(response.result)
    const lag = BigInt(RAILGUN_SCAN_HEAD_LAG_BLOCKS)
    const safeHead = reported > lag ? reported - lag : 0n
    response.result = `0x${safeHead.toString(16)}`
    changed = true
  }
  if (!changed) return { body: responseBody, changed: false }
  return {
    body: arrayBufferFromBuffer(Buffer.from(JSON.stringify(parsed), 'utf8')),
    changed: true
  }
}

export async function performRailgunNetworkRequest(
  transport: NetworkTransport,
  policy: RailgunNetworkPolicy,
  request: RailgunWorkerNetworkRequest,
  abortSignal?: AbortSignal
): Promise<RailgunWorkerNetworkResponse> {
  try {
    if (abortSignal?.aborted) {
      throw abortSignal.reason ?? new Error('RAILGUN proxied request was canceled')
    }
    const requestClass = policy.classify(request.url, request.method)
    const body = request.body ? Buffer.from(request.body) : undefined
    if (body && body.byteLength > MAX_REQUEST_BYTES) {
      throw new Error('RAILGUN proxied request exceeds its admitted size')
    }
    const maxBytes =
      requestClass === 'artifact'
        ? MAX_ARTIFACT_RESPONSE_BYTES
        : MAX_STANDARD_RESPONSE_BYTES
    const requestedTimeoutMs = Number.isFinite(request.timeoutMs)
      ? request.timeoutMs
      : MAX_NETWORK_TIMEOUT_MS
    const timeoutMs =
      requestClass === 'artifact'
        ? MAX_ARTIFACT_TIMEOUT_MS
        : Math.max(1_000, Math.min(requestedTimeoutMs, MAX_NETWORK_TIMEOUT_MS))
    const controller = new AbortController()
    const onExternalAbort = (): void => {
      controller.abort(
        abortSignal?.reason ?? new Error('RAILGUN proxied request was canceled')
      )
    }
    abortSignal?.addEventListener('abort', onExternalAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchWithGraphQLRetry(
        transport,
        requestClass,
        request.url,
        {
          method: request.method.toUpperCase(),
          headers: filteredHeaders(
            request.headers,
            FORWARDED_REQUEST_HEADERS
          ),
          body,
          redirect: 'error',
          signal: controller.signal,
          maxResponseBytes: maxBytes,
          timeoutMs
        }
      )
      if (response.status >= 300 && response.status < 400) {
        throw new Error('RAILGUN proxied request attempted a redirect')
      }
      let responseBody = await readResponseWithLimit(
        response,
        maxBytes,
        controller.signal
      )
      if (requestClass === 'rpc') {
        const normalized = normalizeRailgunScanHead(body, responseBody)
        responseBody = normalized.body
        assertNoEmbeddedTransientRPCFailure(responseBody)
        const responseHeaders = filteredHeaders(
          [...response.headers.entries()],
          FORWARDED_RESPONSE_HEADERS
        )
        if (normalized.changed) {
          responseHeaders.set(
            'content-length',
            String(responseBody.byteLength)
          )
        }
        return {
          type: 'network-response',
          id: request.id,
          status: response.status,
          statusText: response.statusText,
          headers: [...responseHeaders.entries()],
          body: responseBody
        }
      }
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
      abortSignal?.removeEventListener('abort', onExternalAbort)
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
