import { Duplex } from 'node:stream'

import type { FakeTlsExchange } from '../../../src/main/chains/foundation/testing/fakeTransport'

export interface ElectrumTestCall {
  jsonrpc: string
  id: number
  method: string
  params: readonly unknown[]
}

export interface ElectrumTestReply {
  result?: unknown
  /** Exact JSON result lexeme, used for unsafe integer fixtures. */
  resultJson?: string
  error?: {
    code: number
    message: string
  }
}

export type ElectrumTestHandler = (
  call: ElectrumTestCall
) => ElectrumTestReply

function createRpcSocket(
  handler: ElectrumTestHandler,
  calls?: ElectrumTestCall[]
): Duplex {
  let pending = ''
  return new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      pending += Buffer.from(chunk).toString('utf8')
      try {
        for (;;) {
          const newline = pending.indexOf('\n')
          if (newline < 0) break
          const line = pending.slice(0, newline).trim()
          pending = pending.slice(newline + 1)
          if (!line) continue
          const call = JSON.parse(line) as ElectrumTestCall
          calls?.push(call)
          const reply =
            call.method === 'server.version'
              ? { result: ['ARX deterministic fake Electrum', '1.4.3'] }
              : handler(call)
          const result =
            reply.resultJson !== undefined
              ? reply.resultJson
              : JSON.stringify(reply.result)
          const response = reply.error
            ? JSON.stringify({
                jsonrpc: '2.0',
                id: call.id,
                error: reply.error
              })
            : `{"jsonrpc":"2.0","id":${call.id},"result":${result ?? 'null'}}`
          this.push(`${response}\n`)
        }
        callback()
      } catch (error) {
        callback(error as Error)
      }
    }
  })
}

export function electrumTlsRoutes(options: {
  count: number
  host?: string
  port?: number
  calls?: ElectrumTestCall[]
  handler: ElectrumTestHandler
}): FakeTlsExchange[] {
  return Array.from({ length: options.count }, () => ({
    endpointClass: 'node' as const,
    host: options.host ?? 'electrum.example.invalid',
    port: options.port ?? 50_002,
    createSocket: () => createRpcSocket(options.handler, options.calls)
  }))
}
