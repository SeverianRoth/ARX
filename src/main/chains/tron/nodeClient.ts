import type { ChainEndpointClass, ChainTransport } from '../foundation/transport'
import { ChainAdapterError } from '../foundation/errors'
import { parseTronJson, stringifyTronJson } from './json'
import type { TronNetworkConfig } from './types'

const MAX_NODE_RESPONSE_BYTES = 16 * 1024 * 1024
const NODE_REQUEST_TIMEOUT_MS = 30_000

function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/u, '')}/${path.replace(/^\/+/, '')}`
}

async function readResponseText(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.byteLength
      if (length > MAX_NODE_RESPONSE_BYTES) {
        await reader.cancel()
        throw new ChainAdapterError(
          'verification_failed',
          'The TRON node response exceeds the safety limit'
        )
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks, length)
    )
  } catch (cause) {
    if (cause instanceof ChainAdapterError) throw cause
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON node returned invalid UTF-8',
      { cause }
    )
  }
}

export class TronNodeHttpError extends ChainAdapterError {
  readonly status: number

  constructor(status: number, message: string) {
    super('network_unavailable', message, { retryable: status >= 500 })
    this.name = 'TronNodeHttpError'
    this.status = status
  }
}

export class TronNodeClient {
  readonly #transport: ChainTransport
  readonly #network: TronNetworkConfig

  constructor(transport: ChainTransport, network: TronNetworkConfig) {
    this.#transport = transport
    this.#network = network
  }

  full(path: string, body: unknown = {}): Promise<unknown> {
    return this.#post('node', this.#network.fullNodeUrl, `/wallet/${path}`, body)
  }

  solidity(path: string, body: unknown = {}): Promise<unknown> {
    return this.#post(
      'node',
      this.#network.solidityNodeUrl,
      `/walletsolidity/${path}`,
      body
    )
  }

  broadcast(body: unknown): Promise<unknown> {
    return this.#post(
      'broadcast',
      this.#network.fullNodeUrl,
      '/wallet/broadcasttransaction',
      body
    )
  }

  async #post(
    endpointClass: ChainEndpointClass,
    baseUrl: string,
    path: string,
    body: unknown
  ): Promise<unknown> {
    let response: Response
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), NODE_REQUEST_TIMEOUT_MS)
    timer.unref()
    try {
      response = await this.#transport.fetch(endpointClass, endpoint(baseUrl, path), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body: stringifyTronJson(body),
        signal: controller.signal
      })
    } catch (error) {
      clearTimeout(timer)
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'network_unavailable',
        'The TRON node is unavailable through the configured proxy',
        { cause: error }
      )
    }
    const declaredLength = response.headers.get('content-length')
    if (
      declaredLength &&
      /^\d+$/u.test(declaredLength) &&
      BigInt(declaredLength) > BigInt(MAX_NODE_RESPONSE_BYTES)
    ) {
      clearTimeout(timer)
      throw new ChainAdapterError(
        'verification_failed',
        'The TRON node response exceeds the safety limit'
      )
    }
    let text: string
    try {
      text = await readResponseText(response)
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'network_unavailable',
        'The TRON node response timed out through the configured proxy',
        { cause: error, retryable: true }
      )
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      throw new TronNodeHttpError(
        response.status,
        `The TRON node rejected the HTTP request (${response.status})`
      )
    }
    if (!text.trim()) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TRON node returned an empty response'
      )
    }
    return parseTronJson(text)
  }
}

Object.freeze(TronNodeClient.prototype)
