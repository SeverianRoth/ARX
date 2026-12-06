import { createHash } from 'node:crypto'
import type { TLSSocket } from 'node:tls'

import {
  address,
  networks,
  type Network as BitcoinNetwork
} from 'bitcoinjs-lib'

import {
  BLOCKED_NETWORK_TRANSPORT,
  type NetworkTransport
} from '../network/transport'

interface ElectrumCall {
  method: string
  params: unknown[]
}

interface ElectrumResponse {
  id: number
  result?: unknown
  error?: {
    code?: number
    message?: string
  }
}

const MAX_RESPONSE_BYTES = 12 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 18_000
const MAX_BATCH_CALLS = 20

export function addressToElectrumScriptHash(
  bitcoinAddress: string,
  network: BitcoinNetwork = networks.bitcoin
): string {
  const outputScript = address.toOutputScript(bitcoinAddress, network)
  return createHash('sha256')
    .update(outputScript)
    .digest()
    .reverse()
    .toString('hex')
}

export class ElectrumClient {
  readonly #transport: NetworkTransport
  readonly #host: string
  readonly #port: number

  constructor(
    transport: NetworkTransport = BLOCKED_NETWORK_TRANSPORT,
    host = 'electrum.blockstream.info',
    port = 50002
  ) {
    this.#transport = transport
    this.#host = host
    this.#port = port
  }

  async requestBatch<T>(calls: ElectrumCall[]): Promise<T[]> {
    if (calls.length === 0) return []

    const socket = await this.#connect()
    try {
      const results: T[] = []
      for (let start = 0; start < calls.length; start += MAX_BATCH_CALLS) {
        results.push(
          ...(await this.#requestChunk<T>(
            socket,
            calls.slice(start, start + MAX_BATCH_CALLS)
          ))
        )
      }
      return results
    } finally {
      socket.destroy()
    }
  }

  async #requestChunk<T>(
    socket: TLSSocket,
    calls: ElectrumCall[]
  ): Promise<T[]> {
    const requests = calls.map((call, index) => ({
      jsonrpc: '2.0',
      id: index + 1,
      method: call.method,
      params: call.params
    }))
    const responses = await this.#writeAndCollect(socket, requests)

    return responses.map((response, index) => {
      if (response.error) {
        throw new Error(
          response.error.message ?? `Electrum request ${index + 1} failed`
        )
      }
      return response.result as T
    })
  }

  async #connect(): Promise<TLSSocket> {
    return this.#transport.connectTls(this.#host, this.#port)
  }

  async #writeAndCollect(
    socket: TLSSocket,
    requests: Array<Record<string, unknown>>
  ): Promise<ElectrumResponse[]> {
    return new Promise((resolve, reject) => {
      const expected = requests.length
      const responses = new Map<number, ElectrumResponse>()
      let buffer = ''
      let totalBytes = 0

      const finish = (): void => {
        cleanup()
        resolve(
          requests.map((request) => {
            const id = request.id as number
            const response = responses.get(id)
            if (!response) throw new Error(`Missing Electrum response ${id}`)
            return response
          })
        )
      }

      const fail = (error: Error): void => {
        cleanup()
        reject(error)
      }

      const timer = setTimeout(
        () => fail(new Error('Electrum request timed out')),
        REQUEST_TIMEOUT_MS
      )

      const cleanup = (): void => {
        clearTimeout(timer)
        socket.removeAllListeners('data')
        socket.removeAllListeners('error')
        socket.removeAllListeners('end')
      }

      const accept = (value: unknown): void => {
        const list = Array.isArray(value) ? value : [value]
        for (const item of list) {
          if (
            typeof item !== 'object' ||
            item === null ||
            !('id' in item) ||
            typeof item.id !== 'number'
          ) {
            continue
          }
          responses.set(item.id, item as ElectrumResponse)
        }
        if (responses.size === expected) finish()
      }

      socket.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length
        if (totalBytes > MAX_RESPONSE_BYTES) {
          fail(new Error('Electrum response exceeded the safety limit'))
          return
        }

        buffer += chunk.toString('utf8')
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line) continue
          let parsed: unknown
          try {
            parsed = JSON.parse(line)
          } catch {
            fail(new Error('Electrum returned malformed JSON'))
            return
          }
          try {
            accept(parsed)
          } catch (error) {
            fail(
              error instanceof Error
                ? error
                : new Error('Electrum response handling failed')
            )
            return
          }
        }
      })
      socket.once('error', fail)
      socket.once('end', () => {
        if (responses.size !== expected) {
          fail(new Error('Electrum closed before completing the request'))
        }
      })

      socket.write(`${JSON.stringify(requests)}\n`)
    })
  }
}
