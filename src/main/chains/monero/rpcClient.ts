import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'

const DEFAULT_TIMEOUT_MS = 30_000
/**
 * A restored wallet can legitimately spend many minutes scanning its birthday
 * range. Keep this finite, but above the host's bounded refresh timeout.
 */
export const MONERO_RPC_MAX_TIMEOUT_MS = 30 * 60_000
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const UINT64_MAX = 0xffff_ffff_ffff_ffffn

interface DigestChallenge {
  realm: string
  nonce: string
  opaque?: string
  algorithm: 'MD5' | 'MD5-sess'
  qop?: 'auth'
}

interface HttpResponse {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

interface JsonRpcEnvelope<TResult> {
  jsonrpc?: string
  id?: string
  result?: TResult
  error?: {
    code?: string
    message?: string
  }
}

const moneroIntegerBrand: unique symbol = Symbol('ARXMoneroJsonInteger')

export interface MoneroJsonInteger {
  readonly [moneroIntegerBrand]: true
  readonly value: string
}

export function moneroRpcInteger(value: string): MoneroJsonInteger {
  if (
    !/^(0|[1-9][0-9]{0,19})$/u.test(value) ||
    BigInt(value) > UINT64_MAX
  ) {
    throw new Error('Monero RPC integer is outside the uint64 JSON boundary')
  }
  return Object.freeze({ [moneroIntegerBrand]: true as const, value })
}

function stringifyRpcValue(value: unknown): string {
  if (
    typeof value === 'object' &&
    value !== null &&
    moneroIntegerBrand in value &&
    value[moneroIntegerBrand] === true
  ) {
    return (value as MoneroJsonInteger).value
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error('Monero RPC JSON numbers must be safe integers')
    }
    return String(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringifyRpcValue(item)).join(',')}]`
  }
  if (typeof value === 'object' && value !== null) {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('Monero RPC parameters must be plain JSON values')
    }
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(
        ([key, item]) => `${JSON.stringify(key)}:${stringifyRpcValue(item)}`
      )
      .join(',')}}`
  }
  throw new Error('Monero RPC parameters contain an unsupported value')
}

function md5(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex')
}

function quoteDigest(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function parseDigestChallenge(header: string | undefined): DigestChallenge {
  if (!header?.startsWith('Digest ')) {
    throw new Error('Monero wallet RPC did not return a Digest challenge')
  }
  const fields = new Map<string, string>()
  const source = header.slice('Digest '.length)
  const pattern = /([a-zA-Z0-9_-]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/gu
  for (const match of source.matchAll(pattern)) {
    fields.set(
      match[1].toLowerCase(),
      (match[2] ?? match[3] ?? '').replaceAll(/\\(.)/gu, '$1')
    )
  }
  const realm = fields.get('realm')
  const nonce = fields.get('nonce')
  const algorithm = fields.get('algorithm') ?? 'MD5'
  const qopValues = (fields.get('qop') ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
  if (
    !realm ||
    !nonce ||
    (algorithm.toUpperCase() !== 'MD5' &&
      algorithm.toUpperCase() !== 'MD5-SESS') ||
    (qopValues.length > 0 && !qopValues.includes('auth'))
  ) {
    throw new Error('Monero wallet RPC returned an unsupported Digest challenge')
  }
  return {
    realm,
    nonce,
    ...(fields.get('opaque') ? { opaque: fields.get('opaque') } : {}),
    algorithm: algorithm.toUpperCase() === 'MD5-SESS' ? 'MD5-sess' : 'MD5',
    ...(qopValues.includes('auth') ? { qop: 'auth' as const } : {})
  }
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

export class MoneroRpcError extends Error {
  readonly rpcCode: number | undefined

  constructor(message: string, rpcCode?: number, options?: ErrorOptions) {
    super(message, options)
    this.name = 'MoneroRpcError'
    this.rpcCode = rpcCode
  }
}

/** Preserve every JSON integer as text; Monero serializes uint64 values as numbers. */
const LOSSLESS_NUMBER_PATTERN =
  /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/uy
const EXACT_INTEGER_PATTERN = /^-?(?:0|[1-9][0-9]*)$/u

export function parseLosslessJson(value: string): unknown {
  const parts: string[] = []
  let copyStart = 0
  let index = 0
  while (index < value.length) {
    const character = value[index]
    if (character === '"') {
      index += 1
      let escaped = false
      while (index < value.length) {
        const current = value[index]
        if (escaped) escaped = false
        else if (current === '\\') escaped = true
        else if (current === '"') {
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (character === '-' || (character >= '0' && character <= '9')) {
      LOSSLESS_NUMBER_PATTERN.lastIndex = index
      const match = LOSSLESS_NUMBER_PATTERN.exec(value)
      if (match) {
        const token = match[0]
        if (EXACT_INTEGER_PATTERN.test(token)) {
          if (index > copyStart) parts.push(value.slice(copyStart, index))
          parts.push(`"${token}"`)
          copyStart = index + token.length
        }
        index += token.length
        continue
      }
    }
    index += 1
  }
  if (copyStart === 0) {
    return JSON.parse(value) as unknown
  }
  if (copyStart < value.length) {
    parts.push(value.slice(copyStart))
  }
  return JSON.parse(parts.join('')) as unknown
}

/** Loopback-only JSON-RPC client with RFC 7616 Digest authentication. */
export class MoneroWalletRpcClient {
  readonly #port: number
  readonly #username: string
  readonly #password: string
  #challenge: DigestChallenge | undefined
  #nonceCount = 0
  #nextId = 0

  constructor(port: number, username: string, password: string) {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new Error('Monero wallet RPC port is invalid')
    }
    if (!username || !password || username.includes(':')) {
      throw new Error('Monero wallet RPC credentials are invalid')
    }
    this.#port = port
    this.#username = username
    this.#password = password
  }

  async call<TResult extends object>(
    method: string,
    params: object = {},
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<TResult> {
    if (!/^[a-z][a-z0-9_]{0,63}$/u.test(method)) {
      throw new Error('Monero wallet RPC method is invalid')
    }
    const id = `arx-${++this.#nextId}`
    const body = Buffer.from(
      stringifyRpcValue({ jsonrpc: '2.0', id, method, params }),
      'utf8'
    )
    let response: HttpResponse | undefined
    try {
      response = await this.#send(body, timeoutMs, this.#challenge)
      if (response.statusCode === 401) {
        this.#challenge = parseDigestChallenge(
          headerValue(response.headers, 'www-authenticate')
        )
        response.body.fill(0)
        response = undefined
        response = await this.#send(body, timeoutMs, this.#challenge)
      }
      if (response.statusCode !== 200) {
        throw new MoneroRpcError(
          `Monero wallet RPC returned HTTP ${response.statusCode}`
        )
      }
      let decoded: JsonRpcEnvelope<TResult>
      try {
        decoded = parseLosslessJson(
          response.body.toString('utf8')
        ) as JsonRpcEnvelope<TResult>
      } catch (cause) {
        throw new MoneroRpcError('Monero wallet RPC returned malformed JSON', undefined, {
          cause
        })
      }
      if (
        typeof decoded !== 'object' ||
        decoded === null ||
        decoded.jsonrpc !== '2.0' ||
        decoded.id !== id ||
        Array.isArray(decoded)
      ) {
        throw new MoneroRpcError('Monero wallet RPC returned a mismatched response')
      }
      if (decoded.error) {
        const cleanMessage = String(decoded.error.message ?? 'RPC request failed')
          .replaceAll(/[\r\n\t]+/gu, ' ')
          .slice(0, 240)
        const code = decoded.error.code
        throw new MoneroRpcError(
          cleanMessage,
          typeof code === 'string' && /^-?[0-9]+$/u.test(code)
            ? Number(code)
            : undefined
        )
      }
      if (typeof decoded.result !== 'object' || decoded.result === null) {
        throw new MoneroRpcError('Monero wallet RPC result is missing')
      }
      return decoded.result
    } finally {
      body.fill(0)
      response?.body.fill(0)
    }
  }

  #authorization(challenge: DigestChallenge): string {
    const uri = '/json_rpc'
    const cnonce = randomBytes(16).toString('hex')
    const nc = (++this.#nonceCount).toString(16).padStart(8, '0')
    const baseHa1 = md5(
      `${this.#username}:${challenge.realm}:${this.#password}`
    )
    const ha1 =
      challenge.algorithm === 'MD5-sess'
        ? md5(`${baseHa1}:${challenge.nonce}:${cnonce}`)
        : baseHa1
    const ha2 = md5(`POST:${uri}`)
    const response = challenge.qop
      ? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`)
      : md5(`${ha1}:${challenge.nonce}:${ha2}`)
    const fields = [
      `username="${quoteDigest(this.#username)}"`,
      `realm="${quoteDigest(challenge.realm)}"`,
      `nonce="${quoteDigest(challenge.nonce)}"`,
      `uri="${uri}"`,
      `response="${response}"`,
      `algorithm=${challenge.algorithm}`
    ]
    if (challenge.opaque) {
      fields.push(`opaque="${quoteDigest(challenge.opaque)}"`)
    }
    if (challenge.qop) {
      fields.push('qop=auth', `nc=${nc}`, `cnonce="${cnonce}"`)
    }
    return `Digest ${fields.join(', ')}`
  }

  #send(
    body: Buffer,
    timeoutMs: number,
    challenge?: DigestChallenge
  ): Promise<HttpResponse> {
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MONERO_RPC_MAX_TIMEOUT_MS
    ) {
      throw new Error('Monero wallet RPC timeout is invalid')
    }
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        hostname: '127.0.0.1',
        port: this.#port,
        path: '/json_rpc',
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(body.byteLength),
          ...(challenge
            ? { Authorization: this.#authorization(challenge) }
            : {})
        }
      })
      const timer = setTimeout(() => {
        request.destroy(new Error('Monero wallet RPC request timed out'))
      }, timeoutMs)
      timer.unref()
      request.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      request.once('response', (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.byteLength
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy(
              new Error('Monero wallet RPC response exceeded the safety limit')
            )
            return
          }
          chunks.push(Buffer.from(chunk))
        })
        response.once('error', (error) => {
          clearTimeout(timer)
          for (const chunk of chunks) chunk.fill(0)
          reject(error)
        })
        response.once('end', () => {
          clearTimeout(timer)
          const responseBody = Buffer.concat(chunks)
          for (const chunk of chunks) chunk.fill(0)
          resolve({
            statusCode: response.statusCode ?? 0,
            headers: response.headers,
            body: responseBody
          })
        })
      })
      request.end(body)
    })
  }
}
