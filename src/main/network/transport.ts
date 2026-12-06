import type { TLSSocket } from 'node:tls'

import type {
  FetchCancelSignal,
  FetchGetUrlFunc,
  FetchRequest,
  GetUrlResponse
} from 'ethers'

export const DEFAULT_NETWORK_FETCH_TIMEOUT_MS = 30_000
export const MAX_EXPLICIT_NETWORK_RESPONSE_BYTES = 512 * 1024 * 1024

export interface NetworkFetchInit extends RequestInit {
  /** Override the default response byte cap (e.g. RAILGUN ZK artifacts up to 512 MiB). */
  readonly maxResponseBytes?: number
  /** Per-request timeout in ms (defaults to DEFAULT_NETWORK_FETCH_TIMEOUT_MS). */
  readonly timeoutMs?: number
}

export interface NetworkTransport {
  fetch(input: string, init?: NetworkFetchInit): Promise<Response>
  getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse>
  connectTls(host: string, port: number): Promise<TLSSocket>
}

const blocked = (): never => {
  throw new Error(
    'Network access is blocked until a SOCKS5 proxy is configured and verified'
  )
}

export const BLOCKED_NETWORK_TRANSPORT: NetworkTransport = {
  fetch: async () => blocked(),
  getEthersUrl: async () => blocked(),
  connectTls: async () => blocked()
}

export function bindEthersTransport(
  transport: NetworkTransport
): FetchGetUrlFunc {
  return transport.getEthersUrl.bind(transport)
}
