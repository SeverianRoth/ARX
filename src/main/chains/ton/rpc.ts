import { Address, Cell } from '@ton/core'

import type {
  ChainEndpointClass,
  ChainTransport
} from '../foundation/transport'
import { ChainAdapterError } from '../foundation/errors'

import {
  addressFromStackCell,
  addressToStackSliceBoc,
  tonCellFromBase64
} from './codec'
import type {
  TonAccountSnapshot,
  TonFeeEstimate,
  TonJettonWalletSnapshot,
  TonNetworkConfig
} from './types'

const MAX_RPC_RESPONSE_CHARS = 8 * 1024 * 1024
const MAX_HISTORY_LIMIT = 100
const TONCENTER_REQUEST_INTERVAL_MS = 1_500
const TONCENTER_MAX_RETRY_DELAY_MS = 5_000
const TON_READ_MAX_ATTEMPTS = 3

type UnknownObject = Record<string, unknown>

interface ToncenterRequestSchedule {
  queue: Promise<void>
  lastRequestStartedAt: number
}

// Portfolio refreshes and transaction previews intentionally own separate
// adapter registries. Share Toncenter pacing across those registries so their
// public, keyless endpoints still see at most one request per interval from
// this Electron process.
const TONCENTER_REQUEST_SCHEDULES = new Map<string, ToncenterRequestSchedule>()

function toncenterRequestSchedule(
  endpoint: string
): ToncenterRequestSchedule | undefined {
  const url = new URL(endpoint)
  const hostname = url.hostname.toLowerCase()
  if (hostname !== 'toncenter.com' && !hostname.endsWith('.toncenter.com')) {
    return undefined
  }
  const key = url.origin.toLowerCase()
  let schedule = TONCENTER_REQUEST_SCHEDULES.get(key)
  if (!schedule) {
    schedule = { queue: Promise.resolve(), lastRequestStartedAt: 0 }
    TONCENTER_REQUEST_SCHEDULES.set(key, schedule)
  }
  return schedule
}

function isObject(value: unknown): value is UnknownObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function objectValue(value: unknown, label: string): UnknownObject {
  if (!isObject(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `The TON node returned malformed ${label}`
    )
  }
  return value
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.length || value.length > 16_384) {
    throw new ChainAdapterError(
      'verification_failed',
      `The TON node returned an invalid ${label}`
    )
  }
  return value
}

export function parseTonAtomic(value: unknown, label: string): bigint {
  let text: string
  if (typeof value === 'string') text = value
  else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    text = String(value)
  } else {
    throw new ChainAdapterError(
      'verification_failed',
      `The TON node returned an invalid ${label}`
    )
  }
  if (!/^(0|[1-9][0-9]*)$/u.test(text) || text.length > 80) {
    throw new ChainAdapterError(
      'verification_failed',
      `The TON node returned an invalid ${label}`
    )
  }
  return BigInt(text)
}

function parseStackInteger(value: unknown, label: string): bigint {
  const text = stringValue(value, label)
  if (/^-?0x[0-9a-f]+$/iu.test(text)) return BigInt(text)
  if (/^-?(0|[1-9][0-9]*)$/u.test(text)) return BigInt(text)
  throw new ChainAdapterError(
    'verification_failed',
    `The TON node returned an invalid ${label}`
  )
}

function stackTypeAndValue(entry: unknown): { type: string; value: unknown } {
  if (Array.isArray(entry) && entry.length === 2) {
    return { type: String(entry[0]).toLowerCase(), value: entry[1] }
  }
  const object = objectValue(entry, 'TVM stack entry')
  return {
    type: stringValue(object.type, 'TVM stack type').toLowerCase(),
    value: object.value
  }
}

function stackCell(entry: unknown): Cell {
  const { type, value } = stackTypeAndValue(entry)
  if (!type.includes('cell') && !type.includes('slice')) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TON node returned the wrong TVM stack type'
    )
  }
  let encoded: unknown = value
  if (isObject(value)) encoded = value.bytes ?? value.value
  return tonCellFromBase64(stringValue(encoded, 'TVM stack cell'), 'TVM stack')
}

function stackInteger(entry: unknown, label: string): bigint {
  const { type, value } = stackTypeAndValue(entry)
  if (type !== 'num' && type !== 'int') {
    throw new ChainAdapterError(
      'verification_failed',
      `The TON node returned the wrong ${label} stack type`
    )
  }
  return parseStackInteger(value, label)
}

function parseAccountState(value: unknown): TonAccountSnapshot['state'] {
  if (value === 'active') return 'active'
  if (value === 'frozen') return 'frozen'
  if (
    value === 'uninitialized' ||
    value === 'uninit' ||
    value === 'nonexist'
  ) {
    return 'uninitialized'
  }
  throw new ChainAdapterError(
    'verification_failed',
    'The TON node returned an unknown account state'
  )
}

function feePart(source: unknown): TonFeeEstimate {
  if (source === undefined || source === null) {
    return {
      totalAtomic: 0n,
      storageAtomic: 0n,
      forwardAtomic: 0n,
      gasAtomic: 0n,
      inboundForwardAtomic: 0n
    }
  }
  const value = objectValue(source, 'fee estimate')
  const storageAtomic = parseTonAtomic(value.storage_fee ?? '0', 'storage fee')
  const forwardAtomic = parseTonAtomic(value.fwd_fee ?? '0', 'forward fee')
  const gasAtomic = parseTonAtomic(value.gas_fee ?? '0', 'gas fee')
  const inboundForwardAtomic = parseTonAtomic(
    value.in_fwd_fee ?? '0',
    'inbound forward fee'
  )
  return {
    totalAtomic:
      storageAtomic + forwardAtomic + gasAtomic + inboundForwardAtomic,
    storageAtomic,
    forwardAtomic,
    gasAtomic,
    inboundForwardAtomic
  }
}

function addFees(left: TonFeeEstimate, right: TonFeeEstimate): TonFeeEstimate {
  return {
    totalAtomic: left.totalAtomic + right.totalAtomic,
    storageAtomic: left.storageAtomic + right.storageAtomic,
    forwardAtomic: left.forwardAtomic + right.forwardAtomic,
    gasAtomic: left.gasAtomic + right.gasAtomic,
    inboundForwardAtomic:
      left.inboundForwardAtomic + right.inboundForwardAtomic
  }
}

export class TonRpcClient {
  readonly #transport: ChainTransport
  readonly #network: TonNetworkConfig
  readonly #requestSchedule?: ToncenterRequestSchedule
  #requestId = 0

  constructor(transport: ChainTransport, network: TonNetworkConfig) {
    this.#transport = transport
    this.#network = network
    this.#requestSchedule = toncenterRequestSchedule(network.endpoint)
  }

  async getAccount(address: Address): Promise<TonAccountSnapshot> {
    const result = objectValue(
      await this.#call('getAddressInformation', {
        address: address.toRawString()
      }),
      'account information'
    )
    const last = isObject(result.last_transaction_id)
      ? result.last_transaction_id
      : undefined
    const lastTransactionLt =
      typeof last?.lt === 'string' && /^(0|[1-9][0-9]*)$/u.test(last.lt)
        ? last.lt
        : undefined
    const lastTransactionHash =
      typeof last?.hash === 'string' && last.hash.length <= 256
        ? last.hash
        : undefined
    return {
      state: parseAccountState(result.state),
      balanceAtomic: parseTonAtomic(result.balance, 'account balance'),
      lastTransactionLt,
      lastTransactionHash
    }
  }

  async getSeqno(address: Address): Promise<number> {
    const result = await this.runGetMethod(address, 'seqno', [])
    const seqno = stackInteger(result.stack[0], 'wallet seqno')
    if (seqno < 0n || seqno > 0xffff_ffffn) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON node returned an out-of-range wallet seqno'
      )
    }
    return Number(seqno)
  }

  async runGetMethod(
    address: Address,
    method: string,
    stack: readonly unknown[]
  ): Promise<{ stack: readonly unknown[]; exitCode: number }> {
    const result = objectValue(
      await this.#call('runGetMethod', {
        address: address.toRawString(),
        method,
        stack
      }),
      'get-method result'
    )
    const exit = result.exit_code ?? result.exitCode
    if (!Number.isSafeInteger(exit)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON node omitted the get-method exit code'
      )
    }
    if (exit !== 0 && exit !== 1) {
      throw new ChainAdapterError(
        'verification_failed',
        `TON get-method ${method} failed`,
        { diagnostic: `exit_code=${String(exit)}` }
      )
    }
    if (!Array.isArray(result.stack) || result.stack.length === 0) {
      throw new ChainAdapterError(
        'verification_failed',
        `TON get-method ${method} returned an empty stack`
      )
    }
    return { stack: result.stack, exitCode: exit }
  }

  async getJettonWallet(options: {
    master: Address
    owner: Address
  }): Promise<TonJettonWalletSnapshot> {
    const walletAddress = await this.getJettonWalletAddress(
      options.master,
      options.owner
    )
    const walletAccount = await this.getAccount(walletAddress)
    if (walletAccount.state === 'frozen') {
      throw new ChainAdapterError(
        'verification_failed',
        'The canonical Jetton wallet is frozen'
      )
    }
    if (walletAccount.state !== 'active') {
      return {
        walletAddress: walletAddress.toString({
          bounceable: true,
          testOnly: this.#network.testOnly,
          urlSafe: true
        }),
        walletRawAddress: walletAddress.toRawString(),
        ownerRawAddress: options.owner.toRawString(),
        masterRawAddress: options.master.toRawString(),
        balanceAtomic: 0n,
        active: false
      }
    }
    const walletData = await this.runGetMethod(
      walletAddress,
      'get_wallet_data',
      []
    )
    if (walletData.stack.length < 3) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Jetton wallet returned incomplete wallet data'
      )
    }
    const balanceAtomic = stackInteger(
      walletData.stack[0],
      'Jetton wallet balance'
    )
    const returnedOwner = addressFromStackCell(stackCell(walletData.stack[1]))
    const returnedMaster = addressFromStackCell(stackCell(walletData.stack[2]))
    if (
      !returnedOwner.equals(options.owner) ||
      !returnedMaster.equals(options.master)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Jetton wallet failed canonical master and owner validation'
      )
    }
    if (balanceAtomic < 0n) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Jetton wallet returned a negative balance'
      )
    }
    return {
      walletAddress: walletAddress.toString({
        bounceable: true,
        testOnly: this.#network.testOnly,
        urlSafe: true
      }),
      walletRawAddress: walletAddress.toRawString(),
      ownerRawAddress: returnedOwner.toRawString(),
      masterRawAddress: returnedMaster.toRawString(),
      balanceAtomic,
      active: true
    }
  }

  async getJettonWalletAddress(master: Address, owner: Address): Promise<Address> {
    const discovery = await this.runGetMethod(
      master,
      'get_wallet_address',
      [['slice', addressToStackSliceBoc(owner)]]
    )
    return addressFromStackCell(stackCell(discovery.stack[0]))
  }

  async estimateFee(options: {
    address: Address
    bodyBoc: string
    initCodeBoc?: string
    initDataBoc?: string
  }): Promise<TonFeeEstimate> {
    const result = objectValue(
      await this.#call('estimateFee', {
        address: options.address.toRawString(),
        body: options.bodyBoc,
        init_code: options.initCodeBoc ?? '',
        init_data: options.initDataBoc ?? '',
        ignore_chksig: true
      }),
      'fee estimate'
    )
    let total = feePart(result.source_fees)
    if (Array.isArray(result.destination_fees)) {
      for (const part of result.destination_fees) {
        total = addFees(total, feePart(part))
      }
    }
    if (total.totalAtomic <= 0n) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The TON node returned an empty fee estimate'
      )
    }
    return total
  }

  async getTransactions(options: {
    address: Address
    limit: number
    lt?: string
    hash?: string
  }): Promise<readonly UnknownObject[]> {
    if (
      !Number.isInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > MAX_HISTORY_LIMIT
    ) {
      throw new ChainAdapterError('invalid_request', 'TON history limit is invalid')
    }
    const result = await this.#call(
      'getTransactions',
      {
        address: options.address.toRawString(),
        limit: options.limit,
        archival: true,
        ...(options.lt ? { lt: options.lt } : {}),
        ...(options.hash ? { hash: options.hash } : {})
      },
      'indexer'
    )
    if (!Array.isArray(result)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON node returned malformed transaction history'
      )
    }
    return result.map((item) =>
      objectValue(item, 'transaction history item')
    )
  }

  async sendBoc(boc: string): Promise<string> {
    const result = await this.#call(
      'sendBocReturnHash',
      { boc },
      'broadcast'
    )
    if (typeof result === 'string') {
      return stringValue(result, 'external-message hash')
    }
    if (isObject(result) && typeof result.hash === 'string') {
      return stringValue(result.hash, 'external-message hash')
    }
    throw new ChainAdapterError(
      'verification_failed',
      'The TON endpoint omitted the external-message hash'
    )
  }

  async #call(
    method: string,
    params: UnknownObject,
    endpointClass: ChainEndpointClass = 'rpc'
  ): Promise<unknown> {
    const schedule = this.#requestSchedule
    if (!schedule) {
      return await this.#callNow(method, params, endpointClass, 1)
    }
    const operation = schedule.queue.then(async () => {
      const delay = Math.max(
        0,
        schedule.lastRequestStartedAt + TONCENTER_REQUEST_INTERVAL_MS - Date.now()
      )
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      schedule.lastRequestStartedAt = Date.now()
      return await this.#callNow(method, params, endpointClass, 1)
    })
    schedule.queue = operation.then(
      () => undefined,
      () => undefined
    )
    return await operation
  }

  async #callNow(
    method: string,
    params: UnknownObject,
    endpointClass: ChainEndpointClass,
    attempt: number
  ): Promise<unknown> {
    const id = ++this.#requestId
    let response: Response
    try {
      response = await this.#transport.fetch(
        endpointClass,
        this.#network.endpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
        }
      )
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'network_unavailable',
        'The TON endpoint is unavailable through the proxy transport',
        { cause: error }
      )
    }
    const isBroadcast = endpointClass === 'broadcast'
    const retryableStatus =
      response.status === 429 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504
    if (retryableStatus && !isBroadcast && attempt < TON_READ_MAX_ATTEMPTS) {
      const requestedDelaySeconds = Number.parseInt(
        response.headers.get('retry-after') ?? '',
        10
      )
      const retryDelay =
        this.#transport.policy.mode === 'deterministic-fake'
          ? 0
          : Number.isSafeInteger(requestedDelaySeconds)
            ? Math.min(
                Math.max(
                  requestedDelaySeconds * 1_000,
                  TONCENTER_REQUEST_INTERVAL_MS
                ),
                TONCENTER_MAX_RETRY_DELAY_MS
              )
            : Math.min(
                TONCENTER_REQUEST_INTERVAL_MS * attempt,
                TONCENTER_MAX_RETRY_DELAY_MS
              )
      if (retryDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
      }
      if (this.#requestSchedule) {
        this.#requestSchedule.lastRequestStartedAt = Date.now()
      }
      return await this.#callNow(method, params, endpointClass, attempt + 1)
    }
    const text = await response.text()
    if (!response.ok || text.length > MAX_RPC_RESPONSE_CHARS) {
      const readFailureMessage =
        response.status === 429
          ? 'The TON endpoint is rate-limited. Retry the transaction preview.'
          : response.status === 502 ||
              response.status === 503 ||
              response.status === 504
            ? 'The TON endpoint is temporarily unavailable. Retry the transaction preview.'
            : 'The TON endpoint returned an invalid response'
      throw new ChainAdapterError(
        isBroadcast
          ? 'broadcast_rejected'
          : 'network_unavailable',
        isBroadcast
          ? 'The TON endpoint rejected the signed message'
          : readFailureMessage,
        { diagnostic: `http_status=${response.status}` }
      )
    }
    let envelope: UnknownObject
    try {
      envelope = objectValue(JSON.parse(text), 'JSON-RPC response')
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'network_unavailable',
        'The TON endpoint returned invalid JSON',
        { cause: error }
      )
    }
    const standardJsonRpcEnvelope =
      envelope.jsonrpc === '2.0' && envelope.id === id
    const tonCenterEnvelope =
      envelope.jsonrpc === undefined &&
      envelope.id === undefined &&
      typeof envelope.ok === 'boolean'
    if (!standardJsonRpcEnvelope && !tonCenterEnvelope) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON endpoint returned a mismatched JSON-RPC response'
      )
    }
    if (envelope.error !== undefined || envelope.ok === false) {
      const remote = isObject(envelope.error)
        ? `${String(envelope.error.code ?? '')} ${String(envelope.error.message ?? '')}`
        : String(envelope.error ?? envelope.description ?? '')
      throw new ChainAdapterError(
        method.startsWith('sendBoc')
          ? 'broadcast_rejected'
          : method === 'estimateFee'
            ? 'fee_unavailable'
            : 'network_unavailable',
        method.startsWith('sendBoc')
          ? 'The TON endpoint rejected the signed message'
          : `TON RPC method ${method} failed`,
        { diagnostic: remote.slice(0, 2_000) }
      )
    }
    if (!('result' in envelope)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON endpoint omitted its JSON-RPC result'
      )
    }
    return envelope.result
  }
}
