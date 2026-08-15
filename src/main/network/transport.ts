import type { TLSSocket } from 'node:tls'

import type {
  FetchCancelSignal,
  FetchGetUrlFunc,
  FetchRequest,
  GetUrlResponse
} from 'ethers'

export interface NetworkTransport {
  fetch(input: string, init?: RequestInit): Promise<Response>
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
