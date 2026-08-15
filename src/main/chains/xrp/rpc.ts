import type { JsonObject, JsonValue } from '../foundation/adapter'
import { ChainAdapterError, type ChainErrorCode } from '../foundation/errors'
import type {
  ChainEndpointClass,
  ChainTransport
} from '../foundation/transport'
import type { XrpNetworkConfig } from './types'

const MAX_RPC_BODY_BYTES = 16 * 1024 * 1024

export class XrpRpcError extends ChainAdapterError {
  readonly rpcCode: string

  constructor(
    rpcCode: string,
    message: string,
    options: {
      code?: ChainErrorCode
      networkId: string
      diagnostic?: string
    }
  ) {
    super(options.code ?? rpcErrorCode(rpcCode), message, {
      chainId: 'xrp',
      networkId: options.networkId,
      diagnostic: options.diagnostic
    })
    this.name = 'XrpRpcError'
    this.rpcCode = rpcCode
  }
}

function rpcErrorCode(code: string): ChainErrorCode {
  if (/^(?:invalidParams|actMalformed|malformedAddress)$/u.test(code)) {
    return 'invalid_request'
  }
  if (/^(?:lgrNotFound|notSynced|noNetwork)$/u.test(code)) return 'stale_state'
  if (/^(?:tooBusy|slowDown|internal)$/u.test(code)) return 'network_unavailable'
  return 'network_unavailable'
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readRpcError(result: JsonObject): { code: string; message: string } | undefined {
  if (typeof result.error !== 'string') return undefined
  return {
    code: result.error,
    message:
      typeof result.error_message === 'string'
        ? result.error_message
        : `The XRP Ledger node returned ${result.error}`
  }
}

export class XrpJsonRpcClient {
  readonly #transport: ChainTransport
  readonly #network: XrpNetworkConfig

  constructor(transport: ChainTransport, network: XrpNetworkConfig) {
    this.#transport = transport
    this.#network = network
  }

  async call<T extends JsonObject = JsonObject>(
    method: string,
    params: JsonObject = {},
    endpointClass: ChainEndpointClass = 'rpc'
  ): Promise<T> {
    const body = JSON.stringify({ method, params: [params] })
    let response: Response
    try {
      response = await this.#transport.fetch(
        endpointClass,
        this.#network.rpcUrl,
        {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body
        }
      )
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'network_unavailable',
        'The XRP Ledger endpoint is unavailable through the proxy',
        { chainId: 'xrp', networkId: this.#network.id, cause: error }
      )
    }
    if (!response.ok) {
      throw new ChainAdapterError(
        'network_unavailable',
        'The XRP Ledger endpoint returned an HTTP error',
        {
          chainId: 'xrp',
          networkId: this.#network.id,
          diagnostic: `HTTP ${response.status}`
        }
      )
    }
    const contentLength = response.headers.get('content-length')
    if (contentLength && Number(contentLength) > MAX_RPC_BODY_BYTES) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP Ledger endpoint returned an oversized response',
        { chainId: 'xrp', networkId: this.#network.id }
      )
    }
    const text = await response.text()
    if (Buffer.byteLength(text) > MAX_RPC_BODY_BYTES) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP Ledger endpoint returned an oversized response',
        { chainId: 'xrp', networkId: this.#network.id }
      )
    }
    let decoded: JsonValue
    try {
      decoded = JSON.parse(text) as JsonValue
    } catch (error) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP Ledger endpoint returned malformed JSON',
        { chainId: 'xrp', networkId: this.#network.id, cause: error }
      )
    }
    if (!isJsonObject(decoded) || !isJsonObject(decoded.result)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP Ledger endpoint returned a malformed RPC envelope',
        { chainId: 'xrp', networkId: this.#network.id }
      )
    }
    const error = readRpcError(decoded.result)
    if (error) {
      throw new XrpRpcError(error.code, error.message, {
        networkId: this.#network.id,
        diagnostic: error.code
      })
    }
    if (
      decoded.result.status !== undefined &&
      decoded.result.status !== 'success'
    ) {
      throw new ChainAdapterError(
        'network_unavailable',
        'The XRP Ledger node did not complete the RPC request',
        {
          chainId: 'xrp',
          networkId: this.#network.id,
          diagnostic:
            typeof decoded.result.status === 'string'
              ? decoded.result.status
              : undefined
        }
      )
    }
    return decoded.result as T
  }
}

export function isXrpRpcError(error: unknown, code: string): boolean {
  return error instanceof XrpRpcError && error.rpcCode === code
}
