import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from 'node:crypto'

import { Address } from '@ton/core'

import { ChainAdapterError } from '../foundation/errors'

import { TonRpcClient } from './rpc'

export type TonHistoryTransaction = Readonly<Record<string, unknown>>

export interface TonHistoryPosition {
  lt: string
  hash: string
}

export interface TonHistoryStream<T> {
  key: string
  address: Address
  context: T
}

export interface TonHistoryRecord<T> {
  stream: TonHistoryStream<T>
  transaction: TonHistoryTransaction
  position: TonHistoryPosition
}

interface TonHistoryStreamState {
  key: string
  position?: TonHistoryPosition
  done: boolean
}

interface TonHistoryCursorV2 {
  version: 2
  scope: string
  streams: readonly TonHistoryStreamState[]
}

interface TonHistoryCursorEnvelope {
  state: TonHistoryCursorV2
  mac: string
}

interface FetchedStream<T> {
  stream: TonHistoryStream<T>
  state: TonHistoryStreamState
  candidates: readonly TonHistoryRecord<T>[]
  mayHaveMore: boolean
}

const MAX_CURSOR_CHARS = 16 * 1024
const MAX_TRANSACTION_HASH_CHARS = 512
const MAX_LOGICAL_TIME_DIGITS = 80
const MAX_RPC_HISTORY_LIMIT = 100
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u
const MAC_PATTERN = /^[0-9a-f]{64}$/u
const TON_HISTORY_CURSOR_AUTH_KEY = randomBytes(32)

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validLogicalTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_LOGICAL_TIME_DIGITS &&
    /^(0|[1-9][0-9]*)$/u.test(value)
  )
}

function validHash(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TRANSACTION_HASH_CHARS
  )
}

export function tonHistoryPosition(
  transaction: TonHistoryTransaction
): TonHistoryPosition {
  const transactionId = isObject(transaction.transaction_id)
    ? transaction.transaction_id
    : undefined
  const hash =
    typeof transactionId?.hash === 'string'
      ? transactionId.hash
      : transaction.hash
  const lt =
    typeof transactionId?.lt === 'string'
      ? transactionId.lt
      : transaction.lt
  if (!validHash(hash) || !validLogicalTime(lt)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TON history item omitted its canonical transaction position'
    )
  }
  return { lt, hash }
}

export function tonHistoryScope(options: {
  networkId: string
  accountId: string
  assets: readonly string[]
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        networkId: options.networkId,
        accountId: options.accountId,
        assets: [...options.assets].sort()
      })
    )
    .digest('base64url')
}

function positionMatches(
  left: TonHistoryPosition,
  right: TonHistoryPosition
): boolean {
  return left.lt === right.lt && left.hash === right.hash
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function compareRecords<T>(
  left: TonHistoryRecord<T>,
  right: TonHistoryRecord<T>
): number {
  const leftLt = BigInt(left.position.lt)
  const rightLt = BigInt(right.position.lt)
  if (leftLt !== rightLt) return leftLt > rightLt ? -1 : 1
  const hashOrder = compareText(left.position.hash, right.position.hash)
  if (hashOrder !== 0) return hashOrder
  return compareText(left.stream.key, right.stream.key)
}

function cursorMac(cursor: TonHistoryCursorV2): string {
  return createHmac('sha256', TON_HISTORY_CURSOR_AUTH_KEY)
    .update(JSON.stringify(cursor))
    .digest('hex')
}

function parseCursor(
  cursor: string | undefined,
  scope: string,
  streamKeys: readonly string[]
): Map<string, TonHistoryStreamState> {
  if (!cursor) {
    return new Map(
      streamKeys.map((key) => [
        key,
        { key, done: false } satisfies TonHistoryStreamState
      ])
    )
  }
  if (
    cursor.length > MAX_CURSOR_CHARS ||
    !BASE64URL_PATTERN.test(cursor)
  ) {
    throw new ChainAdapterError('invalid_request', 'The TON history cursor is invalid')
  }
  try {
    const bytes = Buffer.from(cursor, 'base64url')
    if (bytes.toString('base64url') !== cursor) {
      throw new Error('Non-canonical cursor encoding')
    }
    const envelope: unknown = JSON.parse(bytes.toString('utf8'))
    if (
      !isObject(envelope) ||
      !isObject(envelope.state) ||
      typeof envelope.mac !== 'string' ||
      !MAC_PATTERN.test(envelope.mac)
    ) {
      throw new Error('Malformed cursor envelope')
    }
    const expectedMac = cursorMac(
      envelope.state as unknown as TonHistoryCursorV2
    )
    if (
      !timingSafeEqual(
        Buffer.from(envelope.mac, 'hex'),
        Buffer.from(expectedMac, 'hex')
      )
    ) {
      throw new Error('Cursor authentication failed')
    }
    const decoded = envelope.state
    if (
      decoded.version !== 2 ||
      decoded.scope !== scope ||
      !Array.isArray(decoded.streams) ||
      decoded.streams.length !== streamKeys.length
    ) {
      throw new Error('Cursor scope or stream set does not match')
    }
    const states = new Map<string, TonHistoryStreamState>()
    for (const value of decoded.streams) {
      if (
        !isObject(value) ||
        typeof value.key !== 'string' ||
        !streamKeys.includes(value.key) ||
        typeof value.done !== 'boolean' ||
        states.has(value.key)
      ) {
        throw new Error('Malformed stream state')
      }
      const hasPosition = value.position !== undefined
      let position: TonHistoryPosition | undefined
      if (hasPosition) {
        if (
          !isObject(value.position) ||
          !validLogicalTime(value.position.lt) ||
          !validHash(value.position.hash)
        ) {
          throw new Error('Malformed stream position')
        }
        position = {
          lt: value.position.lt,
          hash: value.position.hash
        }
      }
      states.set(value.key, {
        key: value.key,
        position,
        done: value.done
      })
    }
    if (states.size !== streamKeys.length) {
      throw new Error('Cursor omitted a stream')
    }
    return states
  } catch (error) {
    throw new ChainAdapterError('invalid_request', 'The TON history cursor is invalid', {
      cause: error
    })
  }
}

function encodeCursor(
  scope: string,
  states: ReadonlyMap<string, TonHistoryStreamState>
): string {
  const state: TonHistoryCursorV2 = {
    version: 2,
    scope,
    streams: [...states.values()]
      .sort((left, right) => compareText(left.key, right.key))
      .map((state) => ({
        key: state.key,
        ...(state.position ? { position: { ...state.position } } : {}),
        done: state.done
      }))
  }
  const envelope: TonHistoryCursorEnvelope = {
    state,
    mac: cursorMac(state)
  }
  const encoded = Buffer.from(
    JSON.stringify(envelope),
    'utf8'
  ).toString('base64url')
  if (encoded.length > MAX_CURSOR_CHARS) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TON history cursor exceeded the safety limit'
    )
  }
  return encoded
}

async function fetchStream<T>(
  rpc: TonRpcClient,
  stream: TonHistoryStream<T>,
  state: TonHistoryStreamState,
  limit: number
): Promise<FetchedStream<T>> {
  if (state.done) {
    return {
      stream,
      state,
      candidates: [],
      mayHaveMore: false
    }
  }
  const rpcLimit = Math.min(
    limit + (state.position ? 1 : 0),
    MAX_RPC_HISTORY_LIMIT
  )
  const fetched = await rpc.getTransactions({
    address: stream.address,
    limit: rpcLimit,
    lt: state.position?.lt,
    hash: state.position?.hash
  })
  const positioned = fetched.map((transaction) => ({
    stream,
    transaction,
    position: tonHistoryPosition(transaction)
  }))
  for (let index = 1; index < positioned.length; index += 1) {
    if (
      BigInt(positioned[index - 1].position.lt) <=
      BigInt(positioned[index].position.lt)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON endpoint returned history outside canonical descending order'
      )
    }
  }
  let candidates = positioned
  if (state.position) {
    if (positioned.length === 0) {
      return {
        stream,
        state,
        candidates: [],
        mayHaveMore: false
      }
    }
    if (!positionMatches(positioned[0].position, state.position)) {
      throw new ChainAdapterError(
        'stale_state',
        'The TON endpoint did not honor the inclusive history cursor'
      )
    }
    candidates = positioned.slice(1)
  }
  return {
    stream,
    state,
    candidates,
    mayHaveMore: fetched.length === rpcLimit
  }
}

export async function readTonHistoryPage<T>(options: {
  rpc: TonRpcClient
  streams: readonly TonHistoryStream<T>[]
  scope: string
  cursor?: string
  limit: number
}): Promise<{
  records: readonly TonHistoryRecord<T>[]
  nextCursor?: string
  complete: boolean
}> {
  if (
    !Number.isInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > MAX_RPC_HISTORY_LIMIT
  ) {
    throw new ChainAdapterError('invalid_request', 'TON history limit is invalid')
  }
  const orderedStreams = [...options.streams].sort((left, right) =>
    compareText(left.key, right.key)
  )
  const streamKeys = orderedStreams.map((stream) => stream.key)
  if (
    streamKeys.some((key) => !key || key.length > 1_024) ||
    new Set(streamKeys).size !== streamKeys.length
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'TON history stream identities are invalid'
    )
  }
  const states = parseCursor(options.cursor, options.scope, streamKeys)
  const fetched: FetchedStream<T>[] = []
  for (const stream of orderedStreams) {
    const state = states.get(stream.key)
    if (!state) {
      throw new ChainAdapterError(
        'verification_failed',
        'TON history cursor omitted a required stream'
      )
    }
    fetched.push(await fetchStream(options.rpc, stream, state, options.limit))
  }
  const merged = fetched
    .flatMap((stream) => stream.candidates)
    .sort(compareRecords)
  const records = merged.slice(0, options.limit)
  const consumed = new Map<string, number>()
  for (const record of records) {
    consumed.set(record.stream.key, (consumed.get(record.stream.key) ?? 0) + 1)
    const state = states.get(record.stream.key)
    if (!state) {
      throw new ChainAdapterError(
        'verification_failed',
        'TON history stream state disappeared'
      )
    }
    state.position = { ...record.position }
  }
  for (const result of fetched) {
    const state = states.get(result.stream.key)
    if (!state) continue
    const consumedCount = consumed.get(result.stream.key) ?? 0
    const buffered = result.candidates.length > consumedCount
    state.done = !buffered && !result.mayHaveMore
  }
  const complete = [...states.values()].every((state) => state.done)
  return {
    records,
    nextCursor: complete ? undefined : encodeCursor(options.scope, states),
    complete
  }
}
