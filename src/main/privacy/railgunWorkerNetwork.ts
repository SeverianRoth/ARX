import type { MessagePort } from 'node:worker_threads'

import type {
  RailgunWorkerNetworkAbort,
  RailgunWorkerNetworkRequest,
  RailgunWorkerNetworkResponse
} from './railgunProtocol'

interface PendingNetworkRequest {
  readonly resolve: (response: RailgunWorkerNetworkResponse) => void
  readonly reject: (error: Error) => void
}

interface EthersFetchRequestLike {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: Uint8Array
  readonly timeout: number
}

interface EthersCancelSignalLike {
  checkSignal(): void
  addListener(listener: () => void): void
}

interface EthersGetUrlResponseLike {
  readonly statusCode: number
  readonly statusMessage: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer
}

type RailgunFetchInput = string | URL | Request

function requestURL(input: RailgunFetchInput): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

async function requestBody(
  input: RailgunFetchInput,
  init?: RequestInit
): Promise<ArrayBuffer | undefined> {
  const body = init?.body
  if (body === undefined || body === null) {
    if (input instanceof Request && input.body) {
      return await input.clone().arrayBuffer()
    }
    return undefined
  }
  if (typeof body === 'string') return arrayBuffer(new TextEncoder().encode(body))
  if (body instanceof URLSearchParams) {
    return arrayBuffer(new TextEncoder().encode(body.toString()))
  }
  if (body instanceof ArrayBuffer) return body.slice(0)
  if (ArrayBuffer.isView(body)) {
    return arrayBuffer(
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    )
  }
  if (body instanceof Blob) return await body.arrayBuffer()
  throw new Error('RAILGUN attempted an unsupported proxied request body')
}

function requestHeaders(
  input: RailgunFetchInput,
  init?: RequestInit
): readonly (readonly [string, string])[] {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined)
  )
  return [...headers.entries()]
}

function cleanBridgeError(error: unknown): Error {
  const value = error instanceof Error ? error.message : String(error)
  return new Error(
    value
      .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
      .replaceAll(/\s+/gu, ' ')
      .trim()
      .slice(0, 240) || 'RAILGUN proxied request failed'
  )
}

export class RailgunWorkerNetworkBridge {
  readonly #port: MessagePort
  readonly #pending = new Map<number, PendingNetworkRequest>()
  #nextRequestId = 0

  constructor(port: MessagePort) {
    this.#port = port
    this.#port.on('message', (message) => {
      if (message.type !== 'network-response') return
      const pending = this.#pending.get(message.id)
      if (!pending) return
      this.#pending.delete(message.id)
      if (message.error) {
        pending.reject(new Error(message.error))
      } else {
        pending.resolve(message)
      }
    })
  }

  readonly fetch: typeof fetch = async (input, init) => {
    init?.signal?.throwIfAborted()
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase()
    const body = await requestBody(input, init)
    const response = await this.#send(
      {
        url: requestURL(input),
        method,
        headers: requestHeaders(input, init),
        ...(body ? { body } : {}),
        timeoutMs: 90_000
      },
      init?.signal ?? undefined
    )
    if (
      response.status === undefined ||
      response.statusText === undefined ||
      response.headers === undefined
    ) {
      throw new Error('RAILGUN received an incomplete proxied response')
    }
    const headers = new Headers()
    for (const [name, value] of response.headers) headers.append(name, value)
    return new Response(response.body ?? new ArrayBuffer(0), {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  readonly getEthersUrl = async (
    request: EthersFetchRequestLike,
    signal?: EthersCancelSignalLike
  ): Promise<EthersGetUrlResponseLike> => {
    signal?.checkSignal()
    const controller = new AbortController()
    signal?.addListener(() => controller.abort())
    const body = request.body ? arrayBuffer(request.body) : undefined
    const response = await this.#send(
      {
        url: request.url,
        method: request.method,
        headers: Object.entries(request.headers),
        ...(body ? { body } : {}),
        timeoutMs: request.timeout
      },
      controller.signal
    )
    if (
      response.status === undefined ||
      response.statusText === undefined ||
      response.headers === undefined ||
      response.body === undefined
    ) {
      throw new Error('RAILGUN received an incomplete proxied response')
    }
    return {
      statusCode: response.status,
      statusMessage: response.statusText,
      headers: Object.fromEntries(response.headers),
      body: new Uint8Array(response.body)
    }
  }

  rejectAll(reason: string): void {
    const error = new Error(reason)
    for (const [id, pending] of this.#pending.entries()) {
      try {
        this.#port.postMessage({
          type: 'network-abort',
          id
        } satisfies RailgunWorkerNetworkAbort)
      } catch {
        // Best-effort cancellation during shutdown.
      }
      pending.reject(error)
    }
    this.#pending.clear()
  }

  #send(
    request: Omit<RailgunWorkerNetworkRequest, 'type' | 'id'>,
    signal?: AbortSignal
  ): Promise<RailgunWorkerNetworkResponse> {
    const id = ++this.#nextRequestId
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('RAILGUN request was canceled'))
        return
      }
      const onAbort = (): void => {
        if (!this.#pending.delete(id)) return
        try {
          this.#port.postMessage({
            type: 'network-abort',
            id
          } satisfies RailgunWorkerNetworkAbort)
        } catch {
          // Best-effort cancellation when the worker port is closing.
        }
        reject(signal?.reason ?? new Error('RAILGUN request was canceled'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, {
        resolve: (response) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(response)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(cleanBridgeError(error))
        }
      })
      const message: RailgunWorkerNetworkRequest = {
        type: 'network-request',
        id,
        ...request
      }
      const transfers = message.body ? [message.body] : []
      this.#port.postMessage(message, transfers)
    })
  }
}

interface AxiosModuleLike {
  readonly defaults: { adapter?: unknown }
  readonly default?: { defaults: { adapter?: unknown } }
}

interface EthersModuleLike {
  readonly FetchRequest: {
    registerGetUrl(
      handler: (
        request: EthersFetchRequestLike,
        signal?: EthersCancelSignalLike
      ) => Promise<EthersGetUrlResponseLike>
    ): void
  }
}

export function installRailgunHTTPInterceptors(
  runtimeRequire: NodeRequire,
  bridge: RailgunWorkerNetworkBridge
): void {
  globalThis.fetch = bridge.fetch

  const whatwgFetch = runtimeRequire('@whatwg-node/fetch') as {
    fetch: typeof fetch
  }
  whatwgFetch.fetch = bridge.fetch

  const axios = runtimeRequire('axios') as AxiosModuleLike
  axios.defaults.adapter = 'fetch'
  if (axios.default) axios.default.defaults.adapter = 'fetch'

  const ethers = runtimeRequire('ethers') as EthersModuleLike
  ethers.FetchRequest.registerGetUrl(bridge.getEthersUrl)
}
