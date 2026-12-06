import { Connection, type FetchFn } from '@solana/web3.js'

import type { NetworkTransport } from '../network/transport'
import type { SolanaWalletNetworkId } from '../../shared/wallet'
import { SOLANA_RPC_URLS } from './networkConfig'

const NON_RETRYABLE_METHODS = new Set(['requestAirdrop', 'sendTransaction'])
const MAX_RATE_LIMIT_ATTEMPTS = 5
const DEFAULT_RATE_LIMIT_DELAYS_MS = [250, 500, 1_000, 2_000] as const
const MAX_RETRY_AFTER_MS = 3_000
const MAX_CONCURRENT_READ_REQUESTS = 2
const MIN_READ_REQUEST_START_INTERVAL_MS = 80
const MAX_RATE_LIMIT_RESPONSE_BYTES = 16 * 1024

interface ReadRequestWaiter {
  readonly signal?: AbortSignal
  readonly resolve: (release: () => void) => void
  readonly reject: (error: unknown) => void
  aborted: boolean
  onAbort?: () => void
}

let activeReadRequests = 0
let readCooldownUntil = 0
let nextReadRequestStartAt = 0
const readRequestWaiters: ReadRequestWaiter[] = []

export interface SolanaConnectionOptions {
  readonly signal?: AbortSignal
  readonly requestTimeoutMs?: number
}

function inputUrl(input: Parameters<FetchFn>[0]): string {
  if (typeof input === 'string') return input
  if (typeof input === 'object' && input !== null && 'url' in input) {
    return String(input.url)
  }
  return String(input)
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Solana RPC request was canceled')
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReason(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function dispatchReadRequest(): void {
  while (
    activeReadRequests < MAX_CONCURRENT_READ_REQUESTS &&
    readRequestWaiters.length > 0
  ) {
    const waiter = readRequestWaiters.shift()!
    if (waiter.aborted || waiter.signal?.aborted) continue
    waiter.signal?.removeEventListener('abort', waiter.onAbort!)
    activeReadRequests += 1
    let released = false
    waiter.resolve(() => {
      if (released) return
      released = true
      activeReadRequests -= 1
      dispatchReadRequest()
    })
  }
}

function acquireReadRequest(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const waiter: ReadRequestWaiter = {
      ...(signal ? { signal } : {}),
      resolve,
      reject,
      aborted: false
    }
    waiter.onAbort = () => {
      waiter.aborted = true
      reject(abortReason(signal!))
    }
    signal?.addEventListener('abort', waiter.onAbort, { once: true })
    readRequestWaiters.push(waiter)
    dispatchReadRequest()
  })
}

async function waitForReadStart(signal?: AbortSignal): Promise<void> {
  const now = Date.now()
  const startAt = Math.max(now, readCooldownUntil, nextReadRequestStartAt)
  nextReadRequestStartAt = startAt + MIN_READ_REQUEST_START_INTERVAL_MS
  await wait(startAt - now, signal)
}

function rpcMethods(init: Parameters<FetchFn>[1]): readonly string[] {
  if (typeof init?.body !== 'string') return []
  try {
    const payload: unknown = JSON.parse(init.body)
    const requests = Array.isArray(payload) ? payload : [payload]
    if (
      requests.some(
        (request) =>
          typeof request !== 'object' ||
          request === null ||
          !('method' in request) ||
          typeof request.method !== 'string'
      )
    ) {
      return []
    }
    return requests.map((request) =>
      String((request as { method: string }).method)
    )
  } catch {
    return []
  }
}

function retryAfterMilliseconds(response: Response, attempt: number): number {
  const header = response.headers.get('retry-after')?.trim()
  let requested: number | undefined
  if (header && /^\d+(?:\.\d+)?$/u.test(header)) {
    requested = Math.ceil(Number(header) * 1_000)
  } else if (header) {
    const deadline = Date.parse(header)
    if (Number.isFinite(deadline)) requested = Math.max(0, deadline - Date.now())
  }
  const fallback = DEFAULT_RATE_LIMIT_DELAYS_MS[attempt]
  const selected =
    requested !== undefined && Number.isFinite(requested)
      ? requested
      : fallback ?? 0
  return Math.min(
    MAX_RETRY_AFTER_MS,
    Math.max(0, selected)
  )
}

function isRateLimitError(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('error' in value)) {
    return false
  }
  const error = (value as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { code?: unknown; message?: unknown }
  return (
    Number(candidate.code) === 429 ||
    (typeof candidate.message === 'string' &&
      /(?:too many requests|rate[- ]limit(?:ed|ing)?)/iu.test(candidate.message))
  )
}

function hasJsonRpcRateLimit(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_RATE_LIMIT_RESPONSE_BYTES) {
    return false
  }
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return Array.isArray(payload)
      ? payload.some(isRateLimitError)
      : isRateLimitError(payload)
  } catch {
    return false
  }
}

async function inspectReadResponse(response: Response): Promise<{
  readonly response: Response
  readonly rateLimited: boolean
}> {
  const bytes = new Uint8Array(await response.arrayBuffer())
  return {
    response: new Response(bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    }),
    rateLimited:
      response.status === 429 ||
      (response.ok && hasJsonRpcRateLimit(bytes))
  }
}

const DEFAULT_SOLANA_RPC_TIMEOUT_MS = 25_000

async function fetchWithSolanaRpcPolicy(
  transport: NetworkTransport,
  url: string,
  init: Parameters<FetchFn>[1],
  options: SolanaConnectionOptions
): Promise<Response> {
  const signals = [init?.signal, options.signal].filter(
    (signal): signal is AbortSignal => signal instanceof AbortSignal
  )
  const effectiveTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_SOLANA_RPC_TIMEOUT_MS
  signals.push(AbortSignal.timeout(effectiveTimeoutMs))
  const requestInit = {
    ...(init as RequestInit),
    ...(signals.length === 0
      ? {}
      : {
          signal:
            signals.length === 1
              ? signals[0]
              : AbortSignal.any(signals)
        })
  }
  const methods = rpcMethods(requestInit)
  const retryable =
    methods.length > 0 &&
    methods.every((method) => !NON_RETRYABLE_METHODS.has(method))
  const signal = requestInit.signal ?? undefined

  for (let attempt = 0; ; attempt += 1) {
    const release = retryable
      ? await acquireReadRequest(signal)
      : undefined
    let response: Response
    let inspected: Awaited<ReturnType<typeof inspectReadResponse>> | undefined
    try {
      if (retryable) await waitForReadStart(signal)
      response = await transport.fetch(url, requestInit)
      if (retryable) inspected = await inspectReadResponse(response)
    } finally {
      release?.()
    }
    if (!retryable) {
      return response
    }
    if (!inspected!.rateLimited) return inspected!.response
    const delay = retryAfterMilliseconds(inspected!.response, attempt)
    readCooldownUntil = Math.max(readCooldownUntil, Date.now() + delay)
    if (attempt >= MAX_RATE_LIMIT_ATTEMPTS - 1) return inspected!.response
  }
}

export function isRetryableSolanaRpcError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    error.name === 'AbortError' ||
    error.name === 'TimeoutError' ||
    /(?:\b429\b|too many requests|rate[- ]limit|timed out|timeout|fetch failed|econn(?:reset|refused)|socket hang up)/iu.test(
      error.message
    )
  )
}

export function createSolanaConnection(
  transport: NetworkTransport,
  networkId: SolanaWalletNetworkId = 'solana',
  options: SolanaConnectionOptions = {}
): Connection {
  if (
    options.requestTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.requestTimeoutMs) ||
      options.requestTimeoutMs < 1 ||
      options.requestTimeoutMs > 120_000)
  ) {
    throw new Error('Solana RPC request timeout is invalid')
  }
  const proxiedFetch = (async (
    input: Parameters<FetchFn>[0],
    init: Parameters<FetchFn>[1]
  ) =>
    fetchWithSolanaRpcPolicy(
      transport,
      inputUrl(input),
      init,
      options
    )) as unknown as FetchFn

  return new Connection(SOLANA_RPC_URLS[networkId], {
    commitment: 'confirmed',
    fetch: proxiedFetch,
    // ARX owns the bounded Retry-After policy above so raw 429 payloads are not
    // repeatedly printed by web3.js. The small shared read limiter protects a
    // proxy-backed public endpoint while still allowing useful concurrency.
    disableRetryOnRateLimit: true,
    // ARX currently uses HTTP RPC only. Any future accidental subscription
    // attempt fails locally instead of opening a direct Node WebSocket.
    wsEndpoint: 'ws://127.0.0.1:9'
  })
}
