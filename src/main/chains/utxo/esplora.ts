import type { ChainEndpointClass, ChainTransport } from '../foundation/transport'
import { ChainAdapterError } from '../foundation/errors'
import {
  ElectrumRpcError,
  parseElectrumJson,
  type ElectrumCall,
  type UtxoRpcClient
} from './electrum'

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const MAX_HISTORY_RECORDS = 10_000
const ESPLORA_CONFIRMED_PAGE_SIZE = 25
const ESPLORA_BATCH_CHUNK_SIZE = 50
const ESPLORA_MAX_BATCH_CALLS = 2_000
const ESPLORA_BATCH_CONCURRENCY = 4
const ESPLORA_BATCH_PAUSE_MS = 50
const ESPLORA_RATE_LIMIT_RETRIES = 4
const ESPLORA_RATE_LIMIT_BASE_DELAY_MS = 1_000
const ESPLORA_RATE_LIMIT_MAX_DELAY_MS = 15_000
const REQUEST_TIMEOUT_MS = 20_000

interface EsploraStatus {
  confirmed?: unknown
  block_height?: unknown
}

interface EsploraTransaction {
  txid?: unknown
  status?: unknown
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function rateLimitDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get('retry-after')?.trim()
  let requestedDelay: number | undefined
  if (retryAfter && /^(0|[1-9][0-9]*)$/u.test(retryAfter)) {
    requestedDelay = Number(retryAfter) * 1_000
  } else if (retryAfter) {
    const retryAt = Date.parse(retryAfter)
    if (Number.isFinite(retryAt)) requestedDelay = retryAt - Date.now()
  }
  const fallback = ESPLORA_RATE_LIMIT_BASE_DELAY_MS * 2 ** attempt
  return Math.max(
    ESPLORA_BATCH_PAUSE_MS,
    Math.min(
      ESPLORA_RATE_LIMIT_MAX_DELAY_MS,
      Number.isFinite(requestedDelay) ? (requestedDelay as number) : fallback
    )
  )
}

function assertHex(value: unknown, bytes: number | undefined, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 2 !== 0 ||
    (bytes !== undefined && value.length !== bytes * 2) ||
    value.length > MAX_RESPONSE_BYTES * 2 ||
    !/^[0-9a-f]+$/iu.test(value)
  ) {
    throw new ChainAdapterError('invalid_request', `${label} is malformed`)
  }
  return value.toLowerCase()
}

/** Electrum reverses SHA-256(scriptPubKey); Esplora uses the digest byte order. */
export function electrumScriptHashToEsplora(value: unknown): string {
  return Buffer.from(assertHex(value, 32, 'Script hash'), 'hex')
    .reverse()
    .toString('hex')
}

export function normalizeEsploraUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2_048) {
    throw new ChainAdapterError(
      'invalid_request',
      'Esplora endpoint must be a credential-free HTTPS URL'
    )
  }
  let url: URL
  try {
    url = new URL(value)
  } catch (cause) {
    throw new ChainAdapterError(
      'invalid_request',
      'Esplora endpoint must be a credential-free HTTPS URL',
      { cause }
    )
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'Esplora endpoint must be a credential-free HTTPS URL'
    )
  }
  url.pathname = url.pathname.replace(/\/+$/u, '')
  return url.toString().replace(/\/$/u, '')
}

function statusFor(value: unknown): { confirmed: boolean; height: number } {
  if (typeof value !== 'object' || value === null) {
    throw new ChainAdapterError('verification_failed', 'Esplora transaction status is malformed')
  }
  const status = value as EsploraStatus
  if (typeof status.confirmed !== 'boolean') {
    throw new ChainAdapterError(
      'verification_failed',
      'Esplora transaction confirmation state is malformed'
    )
  }
  if (!status.confirmed) return { confirmed: false, height: 0 }
  if (!Number.isSafeInteger(status.block_height) || (status.block_height as number) < 1) {
    throw new ChainAdapterError(
      'verification_failed',
      'Esplora confirmed transaction height is malformed'
    )
  }
  return { confirmed: true, height: status.block_height as number }
}

export class ProxyEsploraClient implements UtxoRpcClient {
  readonly #transport: ChainTransport
  readonly #baseUrl: string
  readonly #endpointClass: Extract<ChainEndpointClass, 'node' | 'broadcast'>

  constructor(
    transport: ChainTransport,
    baseUrl: string,
    endpointClass: Extract<ChainEndpointClass, 'node' | 'broadcast'> = 'node'
  ) {
    this.#transport = transport
    this.#baseUrl = normalizeEsploraUrl(baseUrl)
    this.#endpointClass = endpointClass
  }

  async request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    switch (method) {
      case 'server.features': {
        const genesis = assertHex(await this.#text('/block-height/0'), 32, 'Esplora genesis hash')
        return { genesis_hash: genesis } as T
      }
      case 'blockchain.block.header': {
        const height = params[0]
        if (!Number.isSafeInteger(height) || (height as number) < 0) {
          throw new ChainAdapterError('invalid_request', 'Block height is malformed')
        }
        const hash = assertHex(
          await this.#text(`/block-height/${String(height)}`),
          32,
          'Esplora block hash'
        )
        return assertHex(await this.#text(`/block/${hash}/header`), 80, 'Esplora block header') as T
      }
      case 'blockchain.scripthash.get_history':
        return (await this.#history(electrumScriptHashToEsplora(params[0]))) as T
      case 'blockchain.scripthash.listunspent':
        return (await this.#unspent(electrumScriptHashToEsplora(params[0]))) as T
      case 'blockchain.transaction.get':
        return assertHex(
          await this.#text(`/tx/${assertHex(params[0], 32, 'Transaction ID')}/hex`),
          undefined,
          'Raw transaction'
        ) as T
      case 'blockchain.estimatefee':
      case 'blockchain.relayfee':
        // This Esplora compatibility boundary has no fee-table method.
        // Returning zero deliberately selects the chain definition's audited
        // fee floor instead of inventing a provider rate.
        return 0 as T
      case 'blockchain.transaction.broadcast': {
        const encoded = params[0]
        if (
          typeof encoded !== 'string' ||
          encoded.length < 2 ||
          encoded.length > MAX_RESPONSE_BYTES * 2 ||
          encoded.length % 2 !== 0 ||
          !/^[0-9a-f]+$/iu.test(encoded)
        ) {
          throw new ChainAdapterError('invalid_request', 'Raw transaction is malformed')
        }
        return assertHex(
          await this.#text('/tx', {
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: encoded
          }),
          32,
          'Broadcast transaction ID'
        ) as T
      }
      default:
        throw new ElectrumRpcError(`Esplora does not implement ${method}`)
    }
  }

  async requestBatch<T>(calls: readonly ElectrumCall[]): Promise<T[]> {
    if (calls.length === 0) return []
    if (calls.length > ESPLORA_MAX_BATCH_CALLS) {
      throw new ChainAdapterError(
        'invalid_request',
        'Esplora batch exceeds the UTXO safety limit'
      )
    }
    const results: T[] = []
    for (
      let chunkStart = 0;
      chunkStart < calls.length;
      chunkStart += ESPLORA_BATCH_CHUNK_SIZE
    ) {
      const chunk = calls.slice(
        chunkStart,
        chunkStart + ESPLORA_BATCH_CHUNK_SIZE
      )
      for (
        let start = 0;
        start < chunk.length;
        start += ESPLORA_BATCH_CONCURRENCY
      ) {
        results.push(
          ...(await Promise.all(
            chunk
              .slice(start, start + ESPLORA_BATCH_CONCURRENCY)
              .map((call) => this.request<T>(call.method, call.params))
          ))
        )
        const processed = chunkStart + start + ESPLORA_BATCH_CONCURRENCY
        if (
          this.#transport.policy.mode !== 'deterministic-fake' &&
          processed < calls.length
        ) {
          await wait(ESPLORA_BATCH_PAUSE_MS)
        }
      }
    }
    return results
  }

  async #history(scriptHash: string): Promise<unknown[]> {
    const records = new Map<string, { tx_hash: string; height: number }>()
    let path = `/scripthash/${scriptHash}/txs`
    let previousLastConfirmed: string | undefined
    for (;;) {
      const previousSize = records.size
      const page = await this.#json(path)
      if (!Array.isArray(page)) {
        throw new ChainAdapterError('verification_failed', 'Esplora history response is malformed')
      }
      let lastConfirmed: string | undefined
      let confirmedCount = 0
      for (const raw of page) {
        if (typeof raw !== 'object' || raw === null) {
          throw new ChainAdapterError('verification_failed', 'Esplora history entry is malformed')
        }
        const transaction = raw as EsploraTransaction
        const txid = assertHex(transaction.txid, 32, 'History transaction ID')
        const status = statusFor(transaction.status)
        if (status.confirmed) {
          lastConfirmed = txid
          confirmedCount += 1
        }
        records.set(txid, { tx_hash: txid, height: status.height })
        if (records.size > MAX_HISTORY_RECORDS) {
          throw new ChainAdapterError(
            'verification_failed',
            'Esplora history exceeds the scan safety limit'
          )
        }
      }
      if (confirmedCount < ESPLORA_CONFIRMED_PAGE_SIZE || !lastConfirmed) {
        break
      }
      if (lastConfirmed === previousLastConfirmed || records.size === previousSize) {
        throw new ChainAdapterError(
          'verification_failed',
          'Esplora history pagination did not advance'
        )
      }
      previousLastConfirmed = lastConfirmed
      path = `/scripthash/${scriptHash}/txs/chain/${lastConfirmed}`
    }
    return [...records.values()]
  }

  async #unspent(scriptHash: string): Promise<unknown[]> {
    const value = await this.#json(`/scripthash/${scriptHash}/utxo`)
    if (!Array.isArray(value) || value.length > MAX_HISTORY_RECORDS) {
      throw new ChainAdapterError(
        'verification_failed',
        'Esplora UTXO response is malformed or oversized'
      )
    }
    return value.map((raw) => {
      if (typeof raw !== 'object' || raw === null) {
        throw new ChainAdapterError('verification_failed', 'Esplora UTXO entry is malformed')
      }
      const item = raw as Record<string, unknown>
      const txid = assertHex(item.txid, 32, 'UTXO transaction ID')
      if (
        !Number.isSafeInteger(item.vout) ||
        (item.vout as number) < 0 ||
        (typeof item.value !== 'number' && typeof item.value !== 'string')
      ) {
        throw new ChainAdapterError('verification_failed', 'Esplora UTXO entry is malformed')
      }
      const status = statusFor(item.status)
      return {
        tx_hash: txid,
        tx_pos: item.vout,
        value: item.value,
        height: status.height
      }
    })
  }

  async #json(path: string): Promise<unknown> {
    try {
      return parseElectrumJson(await this.#text(path))
    } catch (cause) {
      if (cause instanceof ChainAdapterError || cause instanceof ElectrumRpcError) {
        throw cause
      }
      throw new ChainAdapterError('verification_failed', 'Esplora returned malformed JSON', {
        cause
      })
    }
  }

  async #text(path: string, init?: RequestInit): Promise<string> {
    for (let attempt = 0; attempt <= ESPLORA_RATE_LIMIT_RETRIES; attempt += 1) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      timer.unref()
      try {
        const response = await this.#transport.fetch(
          this.#endpointClass,
          `${this.#baseUrl}${path}`,
          { ...init, signal: controller.signal }
        )
        const contentLength = response.headers.get('content-length')
        if (
          contentLength !== null &&
          (!/^(0|[1-9][0-9]*)$/u.test(contentLength) ||
            BigInt(contentLength) > BigInt(MAX_RESPONSE_BYTES))
        ) {
          throw new ChainAdapterError(
            'verification_failed',
            'Esplora response exceeds the safety limit'
          )
        }
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (bytes.byteLength > MAX_RESPONSE_BYTES) {
          throw new ChainAdapterError(
            'verification_failed',
            'Esplora response exceeds the safety limit'
          )
        }
        let text: string
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
        } catch (cause) {
          throw new ChainAdapterError('verification_failed', 'Esplora returned invalid UTF-8', {
            cause
          })
        }
        if (!response.ok) {
          if (response.status === 429 && attempt < ESPLORA_RATE_LIMIT_RETRIES) {
            clearTimeout(timer)
            await wait(rateLimitDelay(response, attempt))
            continue
          }
          throw new ElectrumRpcError(
            text.slice(0, 512) || `Esplora request failed with HTTP ${response.status}`,
            response.status
          )
        }
        return text
      } finally {
        clearTimeout(timer)
      }
    }
    throw new ElectrumRpcError('Esplora request exhausted its retry budget', 429)
  }
}
