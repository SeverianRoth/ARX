import type { Duplex } from 'node:stream'

import { ChainAdapterError } from '../foundation/errors'
import type { ChainTransport } from '../foundation/transport'
import type { UtxoElectrumEndpoint } from './types'

const MAX_BATCH_CALLS = 50
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 20_000
const ELECTRUM_PROTOCOL_MIN = '1.4'
const ELECTRUM_PROTOCOL_MAX = '1.4.3'
const MAX_ELECTRUM_ENDPOINTS = 5

export interface ElectrumCall {
  method: string
  params: readonly unknown[]
}

/**
 * Small protocol-neutral surface consumed by the verified UTXO data source.
 * Electrum and Esplora clients both implement these exact, bounded calls.
 */
export interface UtxoRpcClient {
  request<T>(method: string, params?: readonly unknown[]): Promise<T>
  requestBatch<T>(calls: readonly ElectrumCall[]): Promise<T[]>
  withSession?<T>(operation: (client: UtxoRpcClient) => Promise<T>): Promise<T>
}

interface ElectrumSession {
  socket?: Duplex
  idleErrorListener?: () => void
  nextId: number
  tail: Promise<void>
  depth: number
}

interface ElectrumResponse {
  id: number
  result?: unknown
  error?: {
    code?: number
    message?: string
  }
}

export interface ElectrumBalance {
  confirmed: number | string
  unconfirmed: number | string
}

export interface ElectrumHistoryEntry {
  tx_hash: string
  height: number
  fee?: number | string
}

export interface ElectrumUnspent {
  tx_hash: string
  tx_pos: number
  value: number | string
  height: number
  token_data?: unknown
}

export class ElectrumRpcError extends Error {
  readonly rpcCode?: number

  constructor(message: string, rpcCode?: number) {
    super(message)
    this.name = 'ElectrumRpcError'
    this.rpcCode = rpcCode
  }
}

export function assertElectrumEndpoint(
  value: unknown
): asserts value is UtxoElectrumEndpoint {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('host' in value) ||
    typeof value.host !== 'string' ||
    value.host.length < 1 ||
    value.host.length > 253 ||
    value.host.trim() !== value.host ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu.test(value.host) ||
    value.host.includes('..') ||
    !('port' in value) ||
    !Number.isInteger(value.port) ||
    (value.port as number) < 1 ||
    (value.port as number) > 65_535
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Electrum endpoint must be a credential-free hostname and valid TLS port'
    )
  }
}

export function normalizeElectrumEndpoints(
  primary: unknown,
  fallbacks: unknown = []
): readonly UtxoElectrumEndpoint[] {
  assertElectrumEndpoint(primary)
  if (!Array.isArray(fallbacks)) {
    throw new ChainAdapterError(
      'invalid_request',
      'Electrum fallback endpoints must be an array'
    )
  }
  if (fallbacks.length + 1 > MAX_ELECTRUM_ENDPOINTS) {
    throw new ChainAdapterError(
      'invalid_request',
      `At most ${MAX_ELECTRUM_ENDPOINTS} Electrum endpoints may be configured`
    )
  }
  const endpoints = [primary, ...fallbacks].map((endpoint) => {
    assertElectrumEndpoint(endpoint)
    return Object.freeze({ host: endpoint.host, port: endpoint.port })
  })
  const identities = endpoints.map(
    (endpoint) => `${endpoint.host.toLowerCase()}:${endpoint.port}`
  )
  if (new Set(identities).size !== identities.length) {
    throw new ChainAdapterError(
      'invalid_request',
      'Electrum endpoints must be distinct'
    )
  }
  return Object.freeze(endpoints)
}

function responseError(error: unknown): Error {
  if (error instanceof Error) return error
  return new Error('Electrum transport failed')
}

function validateCall(call: ElectrumCall): void {
  if (
    !/^[a-z][a-z0-9_.]*$/u.test(call.method) ||
    !Array.isArray(call.params)
  ) {
    throw new ChainAdapterError('invalid_request', 'Electrum call is malformed')
  }
}

/**
 * Preserve every non-integer JSON number and every integer outside JavaScript's
 * safe range as its exact source lexeme. Electrum commonly returns atomic
 * values as bare JSON numbers, and a DOGE UTXO can legitimately exceed 2^53-1
 * koinu. Native JSON.parse would silently round such a value.
 */
export function parseElectrumJson(value: string): unknown {
  let rewritten = ''
  let index = 0
  const numberPattern =
    /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/uy
  while (index < value.length) {
    const character = value[index]
    if (character === '"') {
      const start = index
      index += 1
      let escaped = false
      for (; index < value.length; index += 1) {
        const current = value[index]
        if (escaped) {
          escaped = false
        } else if (current === '\\') {
          escaped = true
        } else if (current === '"') {
          index += 1
          break
        }
      }
      rewritten += value.slice(start, index)
      continue
    }
    if (character === '-' || (character >= '0' && character <= '9')) {
      numberPattern.lastIndex = index
      const match = numberPattern.exec(value)
      if (match) {
        const token = match[0]
        if (token.length > 128) {
          throw new Error('Electrum JSON number exceeds the safety limit')
        }
        const exactInteger = !/[.eE]/u.test(token)
        const safeInteger =
          exactInteger && Number.isSafeInteger(Number(token))
        rewritten += safeInteger ? token : JSON.stringify(token)
        index += token.length
        continue
      }
    }
    rewritten += character
    index += 1
  }
  return JSON.parse(rewritten)
}

export class ProxyElectrumClient implements UtxoRpcClient {
  readonly #transport: ChainTransport
  readonly #endpoint: UtxoElectrumEndpoint
  #session?: ElectrumSession

  constructor(transport: ChainTransport, endpoint: UtxoElectrumEndpoint) {
    assertElectrumEndpoint(endpoint)
    this.#transport = transport
    this.#endpoint = { ...endpoint }
  }

  async withSession<T>(
    operation: (client: ProxyElectrumClient) => Promise<T>
  ): Promise<T> {
    if (this.#session) {
      this.#session.depth += 1
      try {
        return await operation(this)
      } finally {
        this.#session.depth -= 1
      }
    }
    const session: ElectrumSession = {
      nextId: 1,
      tail: Promise.resolve(),
      depth: 1
    }
    this.#session = session
    try {
      return await operation(this)
    } finally {
      session.depth -= 1
      if (this.#session === session) {
        this.#session = undefined
      }
      this.#destroySessionSocket(session)
    }
  }

  async request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    return (await this.requestBatch<T>([{ method, params }]))[0]
  }

  async requestBatch<T>(calls: readonly ElectrumCall[]): Promise<T[]> {
    if (calls.length === 0) return []
    calls.forEach(validateCall)
    const session = this.#session
    if (session) {
      return await this.#enqueueSessionBatch<T>(session, calls)
    }
    const socket = await this.#transport.connectTls(
      'node',
      this.#endpoint.host,
      this.#endpoint.port
    )
    try {
      const idCounter = { value: 1 }
      await this.#negotiateVersion(socket, idCounter)
      return await this.#runChunkedOnSocket<T>(socket, calls, idCounter)
    } finally {
      socket.destroy()
    }
  }

  #destroySessionSocket(session: ElectrumSession): void {
    const socket = session.socket
    if (!socket) return
    session.socket = undefined
    if (session.idleErrorListener) {
      socket.removeListener('error', session.idleErrorListener)
      socket.removeListener('close', session.idleErrorListener)
      session.idleErrorListener = undefined
    }
    socket.destroy()
  }

  async #enqueueSessionBatch<T>(
    session: ElectrumSession,
    calls: readonly ElectrumCall[]
  ): Promise<T[]> {
    let release!: () => void
    const previous = session.tail
    session.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      let socket = session.socket
      if (!socket || socket.destroyed || !socket.writable) {
        this.#destroySessionSocket(session)
        socket = await this.#transport.connectTls(
          'node',
          this.#endpoint.host,
          this.#endpoint.port
        )
        const onDrop = (): void => {
          if (session.socket === socket) {
            session.socket = undefined
            session.idleErrorListener = undefined
          }
        }
        socket.on('error', onDrop)
        socket.once('close', onDrop)
        session.socket = socket
        session.idleErrorListener = onDrop
        const idCounter = { value: session.nextId }
        try {
          await this.#negotiateVersion(socket, idCounter)
        } catch (error) {
          this.#destroySessionSocket(session)
          throw error
        } finally {
          session.nextId = idCounter.value
        }
      }
      const idCounter = { value: session.nextId }
      try {
        return await this.#runChunkedOnSocket<T>(socket, calls, idCounter)
      } catch (error) {
        if (!(error instanceof ElectrumRpcError)) {
          this.#destroySessionSocket(session)
        }
        throw error
      } finally {
        session.nextId = idCounter.value
      }
    } finally {
      release()
    }
  }

  async #negotiateVersion(
    socket: Duplex,
    idCounter: { value: number }
  ): Promise<void> {
    const [versionResponse] = await this.#writeAndCollect(socket, [
      {
        jsonrpc: '2.0',
        id: idCounter.value++,
        method: 'server.version',
        params: [
          'ARX/utxo-altcoins',
          [ELECTRUM_PROTOCOL_MIN, ELECTRUM_PROTOCOL_MAX]
        ]
      }
    ])
    if (versionResponse.error) {
      throw new ElectrumRpcError(
        versionResponse.error.message ??
          'Electrum protocol negotiation was rejected',
        versionResponse.error.code
      )
    }
    if (
      !Array.isArray(versionResponse.result) ||
      versionResponse.result.length !== 2 ||
      typeof versionResponse.result[0] !== 'string' ||
      typeof versionResponse.result[1] !== 'string' ||
      !/^1\.4(?:\.[0-3])?$/u.test(versionResponse.result[1])
    ) {
      throw new Error('Electrum returned an unsupported protocol version')
    }
  }

  async #runChunkedOnSocket<T>(
    socket: Duplex,
    calls: readonly ElectrumCall[],
    idCounter: { value: number }
  ): Promise<T[]> {
    const results: T[] = []
    for (let start = 0; start < calls.length; start += MAX_BATCH_CALLS) {
      const chunk = calls.slice(start, start + MAX_BATCH_CALLS)
      const requests = chunk.map((call) => ({
        jsonrpc: '2.0',
        id: idCounter.value++,
        method: call.method,
        params: call.params
      }))
      const responses = await this.#writeAndCollect(socket, requests)
      for (const response of responses) {
        if (response.error) {
          throw new ElectrumRpcError(
            response.error.message ?? 'Electrum request was rejected',
            response.error.code
          )
        }
        results.push(response.result as T)
      }
    }
    return results
  }

  async #writeAndCollect(
    socket: Duplex,
    requests: readonly Record<string, unknown>[]
  ): Promise<ElectrumResponse[]> {
    return await new Promise((resolve, reject) => {
      const expectedIds = new Set<number>(
        requests.map((request) => request.id as number)
      )
      const responses = new Map<number, ElectrumResponse>()
      let buffer = ''
      let totalBytes = 0
      let settled = false

      const cleanup = (): void => {
        clearTimeout(timer)
        socket.removeListener('data', onData)
        socket.removeListener('error', onError)
        socket.removeListener('end', onEnd)
        socket.removeListener('close', onEnd)
      }
      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(responseError(error))
      }
      const finish = (): void => {
        if (settled) return
        settled = true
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
      const accept = (value: unknown): void => {
        const items = Array.isArray(value) ? value : [value]
        for (const item of items) {
          if (
            typeof item !== 'object' ||
            item === null ||
            !('id' in item) ||
            !Number.isSafeInteger(item.id)
          ) {
            continue
          }
          const id = item.id as number
          if (!expectedIds.has(id) || responses.has(id)) {
            fail(new Error('Electrum returned an invalid response identifier'))
            return
          }
          responses.set(id, item as ElectrumResponse)
        }
        if (responses.size === requests.length) finish()
      }
      const onData = (chunk: Buffer | string): void => {
        const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        totalBytes += bytes
        if (totalBytes > MAX_RESPONSE_BYTES) {
          fail(new Error('Electrum response exceeded the safety limit'))
          return
        }
        buffer += chunk.toString()
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line) continue
          try {
            accept(parseElectrumJson(line))
          } catch (error) {
            fail(error)
            return
          }
        }
      }
      const onError = (error: Error): void => fail(error)
      const onEnd = (): void => {
        if (responses.size !== requests.length) {
          fail(new Error('Electrum closed before completing the request'))
        }
      }
      const timer = setTimeout(
        () => fail(new Error('Electrum request timed out')),
        REQUEST_TIMEOUT_MS
      )
      timer.unref()
      socket.on('data', onData)
      socket.once('error', onError)
      socket.once('end', onEnd)
      socket.once('close', onEnd)
      socket.write(`${requests.map((request) => JSON.stringify(request)).join('\n')}\n`)
    })
  }
}

function decimalFraction(value: number | string): {
  numerator: bigint
  denominator: bigint
} | undefined {
  const text = String(value).trim().toLowerCase()
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/u.exec(text)
  if (!match) return undefined
  const fraction = match[2] ?? ''
  const exponent = Number(match[3] ?? '0')
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) return undefined
  let numerator = BigInt(`${match[1]}${fraction}`)
  let denominator = 10n ** BigInt(fraction.length)
  if (exponent > 0) numerator *= 10n ** BigInt(exponent)
  else if (exponent < 0) denominator *= 10n ** BigInt(-exponent)
  return { numerator, denominator }
}

/** Converts Electrum coins/kB into an integer atomic-units/vbyte ceiling. */
export function electrumFeeRateToAtomicPerVbyte(
  value: number | string
): bigint | undefined {
  const fraction = decimalFraction(value)
  if (!fraction) return undefined
  const numerator = fraction.numerator * 100_000_000n
  const denominator = fraction.denominator * 1_000n
  if (numerator === 0n) return undefined
  return (numerator + denominator - 1n) / denominator
}
