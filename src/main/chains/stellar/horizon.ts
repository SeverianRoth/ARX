import type { ChainTransport } from '../foundation/transport'
import { ChainAdapterError } from '../foundation/errors'
import type { StellarNetworkConfig } from './network'

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

export interface HorizonBalanceRecord {
  readonly asset_type: 'native' | 'credit_alphanum4' | 'credit_alphanum12' | string
  readonly balance: string
  readonly limit?: string
  readonly buying_liabilities?: string
  readonly selling_liabilities?: string
  readonly asset_code?: string
  readonly asset_issuer?: string
  readonly is_authorized?: boolean
  readonly is_authorized_to_maintain_liabilities?: boolean
  readonly is_clawback_enabled?: boolean
}

export interface HorizonAccountRecord {
  readonly id: string
  readonly account_id: string
  readonly sequence: string
  readonly sequence_ledger?: number
  readonly sequence_time?: string
  readonly subentry_count: number
  readonly num_sponsoring?: number
  readonly num_sponsored?: number
  readonly last_modified_ledger?: number
  readonly home_domain?: string
  readonly data?: Readonly<Record<string, string>>
  readonly balances: readonly HorizonBalanceRecord[]
}

export interface HorizonFeeStats {
  readonly last_ledger: string
  readonly last_ledger_base_fee: string
  readonly ledger_capacity_usage?: string
  readonly fee_charged?: Readonly<Record<string, string>>
  readonly max_fee?: Readonly<Record<string, string>>
}

export interface HorizonLedgerRecord {
  readonly id: string
  readonly hash: string
  readonly sequence: number
  readonly closed_at: string
  readonly base_fee_in_stroops: number | string
  readonly base_reserve_in_stroops: number | string
  readonly protocol_version?: number
}

export interface HorizonPaymentRecord {
  readonly id: string
  readonly paging_token: string
  readonly type: string
  readonly type_i?: number
  readonly transaction_hash: string
  readonly transaction_successful?: boolean
  readonly created_at?: string
  readonly from?: string
  readonly from_muxed?: string
  readonly to?: string
  readonly to_muxed?: string
  readonly account?: string
  readonly account_muxed?: string
  readonly funder?: string
  readonly funder_muxed?: string
  readonly into?: string
  readonly into_muxed?: string
  readonly amount?: string
  readonly starting_balance?: string
  readonly source_amount?: string
  readonly source_asset_type?: string
  readonly source_asset_code?: string
  readonly source_asset_issuer?: string
  readonly asset_type?: string
  readonly asset_code?: string
  readonly asset_issuer?: string
  readonly memo_type?: string
  readonly memo?: string
}

export interface HorizonAssetRecord {
  readonly _links?: {
    readonly toml?: {
      readonly href?: string
    }
  }
  readonly asset_type: string
  readonly asset_code: string
  readonly asset_issuer: string
  readonly num_accounts?: number
  readonly amount?: string
  readonly flags?: Readonly<Record<string, boolean>>
}

export interface HorizonSubmitSuccess {
  readonly hash: string
  readonly ledger?: number
  readonly successful?: boolean
  readonly envelope_xdr?: string
  readonly result_xdr?: string
}

interface HorizonCollection<TRecord> {
  readonly _embedded: { readonly records: readonly TRecord[] }
}

interface HorizonFailureBody {
  readonly title?: string
  readonly status?: number
  readonly detail?: string
  readonly extras?: {
    readonly result_codes?: {
      readonly transaction?: string
      readonly operations?: readonly string[]
    }
  }
}

export interface ParsedStellarFailure {
  readonly status: number
  readonly transactionCode?: string
  readonly operationCodes: readonly string[]
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseFailureBody(status: number, value: unknown): ParsedStellarFailure {
  const body = objectValue(value) as HorizonFailureBody | undefined
  const extras = objectValue(body?.extras)
  const resultCodes = objectValue(extras?.result_codes)
  const transactionCode =
    typeof resultCodes?.transaction === 'string'
      ? resultCodes.transaction.slice(0, 128)
      : undefined
  const operationValues = resultCodes?.operations
  const operationCodes = Array.isArray(operationValues)
    ? operationValues
        .filter((code): code is string => typeof code === 'string')
        .slice(0, 100)
        .map((code) => code.slice(0, 128))
    : []
  return { status, transactionCode, operationCodes }
}

export function stellarFailureToError(
  failure: ParsedStellarFailure,
  networkId?: string
): ChainAdapterError {
  const allCodes = [failure.transactionCode, ...failure.operationCodes].filter(
    (code): code is string => Boolean(code)
  )
  const has = (...codes: readonly string[]): boolean =>
    codes.some((code) => allCodes.includes(code))
  const diagnostic = allCodes.length
    ? `HTTP ${failure.status}; result codes: ${allCodes.join(', ')}`
    : `HTTP ${failure.status}`
  const options = { chainId: 'stellar', networkId, diagnostic }

  if (has('tx_bad_seq')) {
    return new ChainAdapterError(
      'stale_state',
      'Stellar account sequence changed after preview',
      options
    )
  }
  if (has('tx_too_late', 'tx_too_early')) {
    return new ChainAdapterError(
      'preview_expired',
      'Stellar transaction is outside its prepared time bounds',
      options
    )
  }
  if (has('tx_insufficient_fee')) {
    return new ChainAdapterError(
      'fee_unavailable',
      'Stellar transaction fee is below the current network requirement',
      options
    )
  }
  if (
    has(
      'tx_insufficient_balance',
      'op_underfunded',
      'op_low_reserve',
      'op_line_full'
    )
  ) {
    return new ChainAdapterError(
      'insufficient_balance',
      'Stellar rejected the transaction for insufficient balance or reserve',
      options
    )
  }
  if (has('op_no_destination', 'op_no_issuer')) {
    return new ChainAdapterError(
      'invalid_address',
      'Stellar destination or asset issuer does not exist',
      options
    )
  }
  if (has('op_no_trust', 'op_not_authorized', 'op_src_not_authorized')) {
    return new ChainAdapterError(
      'broadcast_rejected',
      'Stellar trustline is missing or not authorized',
      options
    )
  }
  if (failure.status === 429 || failure.status >= 500) {
    return new ChainAdapterError(
      'network_unavailable',
      'Stellar endpoint did not return a final submission result',
      options
    )
  }
  return new ChainAdapterError(
    'broadcast_rejected',
    'Stellar rejected the prepared transaction',
    options
  )
}

function endpoint(base: string, path: string): URL {
  const url = new URL(base)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ChainAdapterError(
      'network_policy_violation',
      'Stellar endpoint must use HTTP or HTTPS through ChainTransport'
    )
  }
  if (url.username || url.password) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'Stellar endpoint URL must not contain credentials'
    )
  }
  url.pathname = `${url.pathname.replace(/\/$/u, '')}/${path.replace(/^\//u, '')}`
  url.search = ''
  url.hash = ''
  return url
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const contentLength = response.headers.get('content-length')
  if (
    contentLength !== null &&
    /^\d+$/u.test(contentLength) &&
    Number(contentLength) > MAX_RESPONSE_BYTES
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Stellar endpoint response exceeds the safety limit'
    )
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      'Stellar endpoint response exceeds the safety limit'
    )
  }
  if (!text) return {}
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Stellar endpoint returned malformed JSON',
      { cause: error }
    )
  }
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  const object = objectValue(value)
  if (!object) {
    throw new ChainAdapterError(
      'verification_failed',
      `Stellar endpoint returned a malformed ${label}`
    )
  }
  return object
}

export class StellarHorizonClient {
  readonly #transport: ChainTransport
  readonly #network: StellarNetworkConfig

  constructor(transport: ChainTransport, network: StellarNetworkConfig) {
    this.#transport = transport
    this.#network = network
    endpoint(network.horizonUrl, '/')
  }

  async loadAccount(address: string): Promise<HorizonAccountRecord | null> {
    const response = await this.#request(
      'indexer',
      `accounts/${encodeURIComponent(address)}`,
      undefined,
      true
    )
    if (response === null) return null
    return assertRecord(response, 'account') as unknown as HorizonAccountRecord
  }

  async loadPayments(input: {
    address: string
    cursor?: string
    limit: number
  }): Promise<readonly HorizonPaymentRecord[]> {
    const url = endpoint(
      this.#network.horizonUrl,
      `accounts/${encodeURIComponent(input.address)}/payments`
    )
    url.searchParams.set('order', 'desc')
    url.searchParams.set('limit', input.limit.toString())
    if (input.cursor) url.searchParams.set('cursor', input.cursor)
    const response = await this.#requestUrl('indexer', url)
    const collection = assertRecord(response, 'payment collection') as unknown as
      HorizonCollection<HorizonPaymentRecord>
    if (!Array.isArray(collection._embedded?.records)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Horizon payment collection is malformed'
      )
    }
    return collection._embedded.records
  }

  async loadFeeStats(): Promise<HorizonFeeStats> {
    return assertRecord(
      await this.#request('indexer', 'fee_stats'),
      'fee statistics'
    ) as unknown as HorizonFeeStats
  }

  async loadLatestLedger(): Promise<HorizonLedgerRecord> {
    const url = endpoint(this.#network.horizonUrl, 'ledgers')
    url.searchParams.set('order', 'desc')
    url.searchParams.set('limit', '1')
    const response = await this.#requestUrl('indexer', url)
    const collection = assertRecord(response, 'ledger collection') as unknown as
      HorizonCollection<HorizonLedgerRecord>
    const ledger = collection._embedded?.records?.[0]
    if (!ledger) {
      throw new ChainAdapterError(
        'network_unavailable',
        'Horizon returned no latest ledger'
      )
    }
    return ledger
  }

  async loadAsset(
    code: string,
    issuer: string
  ): Promise<HorizonAssetRecord | null> {
    const url = endpoint(this.#network.horizonUrl, 'assets')
    url.searchParams.set('asset_code', code)
    url.searchParams.set('asset_issuer', issuer)
    url.searchParams.set('limit', '1')
    const response = await this.#requestUrl('indexer', url)
    const collection = assertRecord(response, 'asset collection') as unknown as
      HorizonCollection<HorizonAssetRecord>
    const records = collection._embedded?.records
    if (!Array.isArray(records)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Horizon asset collection is malformed'
      )
    }
    return records[0] ?? null
  }

  async submitTransaction(envelopeXdr: string): Promise<HorizonSubmitSuccess> {
    const body = new URLSearchParams({ tx: envelopeXdr }).toString()
    const response = await this.#request('broadcast', 'transactions', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded;charset=UTF-8'
      },
      body
    })
    return assertRecord(response, 'transaction result') as unknown as HorizonSubmitSuccess
  }

  async #request(
    endpointClass: 'indexer' | 'broadcast',
    path: string,
    init?: RequestInit,
    allowNotFound = false
  ): Promise<unknown | null> {
    return await this.#requestUrl(
      endpointClass,
      endpoint(this.#network.horizonUrl, path),
      init,
      allowNotFound
    )
  }

  async #requestUrl(
    endpointClass: 'indexer' | 'broadcast',
    url: URL,
    init?: RequestInit,
    allowNotFound = false
  ): Promise<unknown | null> {
    const response = await this.#transport.fetch(endpointClass, url, {
      ...init,
      headers: {
        accept: 'application/json',
        ...init?.headers
      }
    })
    const body = await parseResponseBody(response)
    if (allowNotFound && response.status === 404) return null
    if (!response.ok) {
      throw stellarFailureToError(parseFailureBody(response.status, body), this.#network.id)
    }
    return body
  }
}

export interface StellarRpcSendResult {
  readonly hash: string
  readonly status: 'PENDING' | 'DUPLICATE' | 'TRY_AGAIN_LATER' | 'ERROR'
  readonly latestLedger: number
  readonly latestLedgerCloseTime: number
  readonly errorResultXdr?: string
}

/**
 * Proxy-only JSON-RPC surface backed by Stellar Core. The official SDK's RPC
 * and Horizon clients are deliberately not instantiated.
 */
export class StellarCoreRpcClient {
  readonly #transport: ChainTransport
  readonly #url: URL
  #id = 0

  constructor(transport: ChainTransport, rpcUrl: string) {
    this.#transport = transport
    this.#url = endpoint(rpcUrl, '/')
  }

  async getHealth(): Promise<Record<string, unknown>> {
    return await this.#call('getHealth', {})
  }

  async getLatestLedger(): Promise<Record<string, unknown>> {
    return await this.#call('getLatestLedger', {})
  }

  async sendTransaction(transaction: string): Promise<StellarRpcSendResult> {
    const result = await this.#call('sendTransaction', {
      transaction
    })
    const status = result.status
    const hash = result.hash
    const latestLedger = rpcSafeInteger(result.latestLedger)
    const latestLedgerCloseTime = rpcSafeInteger(result.latestLedgerCloseTime)
    if (
      typeof hash !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(hash) ||
      (status !== 'PENDING' &&
        status !== 'DUPLICATE' &&
        status !== 'TRY_AGAIN_LATER' &&
        status !== 'ERROR') ||
      latestLedger === undefined ||
      latestLedger < 1 ||
      latestLedgerCloseTime === undefined
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Stellar RPC returned a malformed send result'
      )
    }
    if (status === 'TRY_AGAIN_LATER') {
      throw new ChainAdapterError(
        'network_unavailable',
        'Stellar Core asked the client to retry the exact transaction later',
        { diagnostic: 'sendTransaction status TRY_AGAIN_LATER' }
      )
    }
    if (status === 'ERROR') {
      throw new ChainAdapterError(
        'broadcast_rejected',
        'Stellar Core rejected the prepared transaction',
        { diagnostic: 'sendTransaction status ERROR' }
      )
    }
    return {
      hash,
      status,
      latestLedger,
      latestLedgerCloseTime,
      ...(typeof result.errorResultXdr === 'string'
        ? { errorResultXdr: result.errorResultXdr }
        : {})
    }
  }

  async #call(
    method: string,
    params: Readonly<Record<string, unknown>>
  ): Promise<Record<string, unknown>> {
    const id = ++this.#id
    const response = await this.#transport.fetch(
      method === 'sendTransaction' ? 'broadcast' : 'node',
      this.#url,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
      }
    )
    const body = assertRecord(await parseResponseBody(response), 'RPC response')
    if (!response.ok) {
      throw new ChainAdapterError(
        response.status >= 500 ? 'network_unavailable' : 'broadcast_rejected',
        'Stellar RPC request failed',
        { diagnostic: `HTTP ${response.status}; method ${method}` }
      )
    }
    if (body.jsonrpc !== '2.0' || body.id !== id) {
      throw new ChainAdapterError(
        'verification_failed',
        'Stellar RPC response does not match the request'
      )
    }
    if (body.error !== undefined) {
      const error = objectValue(body.error)
      const code = typeof error?.code === 'number' ? error.code : 'unknown'
      throw new ChainAdapterError(
        method === 'sendTransaction' ? 'broadcast_rejected' : 'network_unavailable',
        'Stellar RPC returned an error',
        { diagnostic: `RPC ${method} error ${code}` }
      )
    }
    return assertRecord(body.result, 'RPC result')
  }
}

function rpcSafeInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/u.test(value)) {
    return undefined
  }
  const integer = BigInt(value)
  return integer <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(integer) : undefined
}
