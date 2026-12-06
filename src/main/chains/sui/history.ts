import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from 'node:crypto'

import { isValidTransactionDigest } from '@mysten/sui/utils'

import type {
  ChainHistoryItem,
  HistorySnapshot
} from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import {
  SUI_CHAIN_ID,
  SUI_COIN_TYPE,
  type SuiNetworkId
} from './constants'
import type {
  SuiHistoryPage,
  SuiHistoryTransaction,
  SuiRpcClient
} from './rpc'
import {
  normalizeCoinType,
  tryNormalizeAccountAddress
} from './validation'

const HISTORY_CURSOR_VERSION = 3
const HISTORY_RPC_PAGE_LIMIT = 50
const MAX_HISTORY_PAGES_PER_REFRESH = 8
const MAX_HISTORY_CURSOR_BYTES = 512 * 1024
const MAX_HISTORY_CURSOR_SKIPS = 2_048
const MAX_HISTORY_ITEMS_PER_TRANSACTION = 4_096
const MAX_U64 = (1n << 64n) - 1n
const HASH_PATTERN = /^[0-9a-f]{64}$/u
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u
const UNSIGNED_PATTERN = /^(0|[1-9][0-9]*)$/u
const SIGNED_PATTERN = /^-?(0|[1-9][0-9]*)$/u
const HISTORY_CURSOR_AUTH_KEY = randomBytes(32)

type HistoryStreamName = 'from' | 'to'
type HistoryStatus = ChainHistoryItem['status']
type HistoryDirection = ChainHistoryItem['direction']

interface HistoryOrderKey {
  checkpoint: string
  timestampMs: string
  digest: string
}

interface BufferedHistoryItem {
  assetId: string
  amountAtomic: string
  direction: HistoryDirection
}

interface BufferedHistoryRecord extends HistoryOrderKey {
  status: HistoryStatus
  gasFeeAtomic: string
  items: BufferedHistoryItem[]
  balanceChangesTruncated?: true
}

interface HistoryStreamState {
  remoteCursor?: string
  remoteComplete: boolean
  buffer: string[]
  tail?: HistoryOrderKey
}

interface HistorySkip {
  digest: string
  checkpoint: string
  fingerprint: string
}

interface PendingHistoryRecord {
  digest: string
  nextItem: number
  sources: HistoryStreamName[]
}

interface HistoryCursor {
  version: typeof HISTORY_CURSOR_VERSION
  scope: string
  from: HistoryStreamState
  to: HistoryStreamState
  records: BufferedHistoryRecord[]
  skipFrom: HistorySkip[]
  skipTo: HistorySkip[]
  pending?: PendingHistoryRecord
}

interface HistoryCursorEnvelope {
  state: HistoryCursor
  mac: string
}

interface MutableHistoryState {
  cursor: HistoryCursor
  records: Map<string, BufferedHistoryRecord>
  skipFrom: Map<string, HistorySkip>
  skipTo: Map<string, HistorySkip>
}

interface RefreshSuiHistoryInput {
  client: SuiRpcClient
  networkId: SuiNetworkId
  accountId: string
  owner: string
  assets?: readonly string[]
  cursor?: string
  limit: number
  observedAt: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
): boolean {
  const allowed = new Set([...required, ...optional])
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  )
}

function invalidCursor(cause?: unknown): ChainAdapterError {
  return new ChainAdapterError(
    'invalid_request',
    'The Sui history cursor is invalid or stale',
    cause === undefined ? undefined : { cause }
  )
}

function canonicalUnsigned(
  value: unknown,
  label: string,
  maximum?: bigint
): string {
  if (
    typeof value !== 'string' ||
    value.length > 80 ||
    !UNSIGNED_PATTERN.test(value)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Sui node returned an invalid ${label}`
    )
  }
  const parsed = BigInt(value)
  if (maximum !== undefined && parsed > maximum) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Sui node returned an out-of-range ${label}`
    )
  }
  return parsed.toString()
}

function canonicalSigned(value: unknown): bigint {
  if (
    typeof value !== 'string' ||
    value.length > 81 ||
    !SIGNED_PATTERN.test(value)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned an invalid signed balance change'
    )
  }
  const parsed = BigInt(value)
  if (parsed < -MAX_U64 || parsed > MAX_U64) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned an out-of-range signed balance change'
    )
  }
  return parsed
}

function canonicalCheckpoint(value: unknown): string {
  return canonicalUnsigned(value, 'history checkpoint', MAX_U64)
}

function canonicalTimestamp(value: unknown): string {
  return canonicalUnsigned(value, 'history timestamp', MAX_U64)
}

function canonicalDigest(value: unknown): string {
  if (typeof value !== 'string' || !isValidTransactionDigest(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned an invalid transaction digest in history'
    )
  }
  return value
}

function canonicalRemoteCursor(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4_096 ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned an invalid GraphQL history cursor'
    )
  }
  return value
}

function historyTimestamp(value: string): string | undefined {
  const milliseconds = Number(value)
  if (!Number.isSafeInteger(milliseconds)) return undefined
  const date = new Date(milliseconds)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

function historyRecordForTransaction(
  transaction: SuiHistoryTransaction,
  accountAddress: string,
  requestedAssets: ReadonlySet<string> | undefined
): BufferedHistoryRecord {
  const digest = canonicalDigest(transaction.digest)
  const checkpoint = canonicalCheckpoint(transaction.checkpoint)
  const timestampMs = canonicalTimestamp(transaction.timestampMs)
  const sender = tryNormalizeAccountAddress(transaction.sender)
  if (!sender) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node omitted a valid transaction sender from history'
    )
  }
  const status: HistoryStatus =
    transaction.status === 'failure' ? 'failed' : 'confirmed'
  const gas = transaction.gasUsed
  const computationCost = BigInt(
    canonicalUnsigned(gas.computationCost, 'gas computation cost', MAX_U64)
  )
  const storageCost = BigInt(
    canonicalUnsigned(gas.storageCost, 'gas storage cost', MAX_U64)
  )
  const storageRebate = BigInt(
    canonicalUnsigned(gas.storageRebate, 'gas storage rebate', MAX_U64)
  )
  const calculatedGasFee = computationCost + storageCost - storageRebate
  const gasFee = calculatedGasFee > 0n ? calculatedGasFee : 0n
  if (gasFee > MAX_U64) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned an out-of-range history gas fee'
    )
  }
  const totals = new Map<string, bigint>()
  const balanceChanges = transaction.balanceChanges
  if (!Array.isArray(balanceChanges)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node omitted balance changes from history'
    )
  }
  for (const change of balanceChanges) {
    if (tryNormalizeAccountAddress(change.owner) !== accountAddress) continue
    const coinType = normalizeCoinType(change.coinType)
    if (requestedAssets && !requestedAssets.has(coinType)) continue
    totals.set(
      coinType,
      (totals.get(coinType) ?? 0n) + canonicalSigned(change.amount)
    )
  }

  const items: BufferedHistoryItem[] = []
  for (const [coinType, amount] of totals) {
    if (amount === 0n) continue
    const direction: HistoryDirection =
      amount > 0n ? (sender === accountAddress ? 'self' : 'received') : 'sent'
    let historyAmount = amount < 0n ? -amount : amount
    if (historyAmount > MAX_U64) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node returned an out-of-range history amount'
      )
    }
    if (
      coinType === SUI_COIN_TYPE &&
      amount < 0n &&
      sender === accountAddress
    ) {
      historyAmount =
        status === 'failed' || historyAmount <= gasFee
          ? 0n
          : historyAmount - gasFee
    }
    if (historyAmount === 0n) continue
    items.push({
      assetId: coinType,
      amountAtomic: historyAmount.toString(),
      direction
    })
  }
  if (
    items.length === 0 &&
    status === 'failed' &&
    sender === accountAddress &&
    (!requestedAssets || requestedAssets.has(SUI_COIN_TYPE))
  ) {
    items.push({
      assetId: SUI_COIN_TYPE,
      amountAtomic: '0',
      direction: 'sent'
    })
  }
  items.sort((left, right) =>
    left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0
  )
  if (items.length > MAX_HISTORY_ITEMS_PER_TRANSACTION) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui history transaction exceeded the item safety limit'
    )
  }
  return {
    digest,
    checkpoint,
    timestampMs,
    status,
    gasFeeAtomic: gasFee.toString(),
    items,
    ...(transaction.balanceChangesTruncated
      ? { balanceChangesTruncated: true as const }
      : {})
  }
}

function historyItemsForRecord(
  record: BufferedHistoryRecord
): ChainHistoryItem[] {
  return record.items.map((item) => ({
    id: `${record.digest}:${item.assetId}`,
    transactionId: record.digest,
    status: record.status,
    direction: item.direction,
    assetId: item.assetId,
    amountAtomic: item.amountAtomic,
    blockReference: record.checkpoint,
    timestamp: historyTimestamp(record.timestampMs),
    metadata: {
      gasFeeAtomic: record.gasFeeAtomic,
      ...(record.balanceChangesTruncated ? { balanceChangesTruncated: true } : {})
    }
  }))
}

function recordFingerprint(record: BufferedHistoryRecord): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        record.digest,
        record.checkpoint,
        record.timestampMs,
        record.status,
        record.gasFeeAtomic,
        record.items.map((item) => [
          item.assetId,
          item.amountAtomic,
          item.direction
        ])
      ])
    )
    .digest('hex')
}

function historyScope(
  networkId: SuiNetworkId,
  owner: string,
  assets: readonly string[] | undefined
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        chainId: SUI_CHAIN_ID,
        networkId,
        owner,
        assets: assets ?? null
      })
    )
    .digest('hex')
}

function initialCursor(scope: string): HistoryCursor {
  return {
    version: HISTORY_CURSOR_VERSION,
    scope,
    from: { remoteComplete: false, buffer: [] },
    to: { remoteComplete: false, buffer: [] },
    records: [],
    skipFrom: [],
    skipTo: []
  }
}

function parseOrderKey(
  value: unknown,
  requireExactKeys = true
): HistoryOrderKey {
  if (
    !isRecord(value) ||
    (requireExactKeys &&
      !hasOnlyKeys(value, ['checkpoint', 'timestampMs', 'digest'])) ||
    !Object.hasOwn(value, 'checkpoint') ||
    !Object.hasOwn(value, 'timestampMs') ||
    !Object.hasOwn(value, 'digest')
  ) {
    throw invalidCursor()
  }
  let digest: string
  try {
    digest = canonicalDigest(value.digest)
  } catch {
    throw invalidCursor()
  }
  try {
    return {
      checkpoint: canonicalCheckpoint(value.checkpoint),
      timestampMs: canonicalTimestamp(value.timestampMs),
      digest
    }
  } catch {
    throw invalidCursor()
  }
}

function parseStreamState(value: unknown): HistoryStreamState {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      ['remoteComplete', 'buffer'],
      ['remoteCursor', 'tail']
    ) ||
    typeof value.remoteComplete !== 'boolean' ||
    !Array.isArray(value.buffer) ||
    value.buffer.length > HISTORY_RPC_PAGE_LIMIT
  ) {
    throw invalidCursor()
  }
  const buffer: string[] = []
  const seen = new Set<string>()
  for (const digestValue of value.buffer) {
    let digest: string
    try {
      digest = canonicalDigest(digestValue)
    } catch {
      throw invalidCursor()
    }
    if (seen.has(digest)) throw invalidCursor()
    seen.add(digest)
    buffer.push(digest)
  }
  let remoteCursor: string | undefined
  if (value.remoteCursor !== undefined) {
    try {
      remoteCursor = canonicalRemoteCursor(value.remoteCursor)
    } catch {
      throw invalidCursor()
    }
  }
  const tail =
    value.tail === undefined ? undefined : parseOrderKey(value.tail)
  if (
    (remoteCursor === undefined) !== (tail === undefined)
  ) {
    throw invalidCursor()
  }
  return {
    remoteComplete: value.remoteComplete,
    buffer,
    ...(remoteCursor === undefined ? {} : { remoteCursor }),
    ...(tail === undefined ? {} : { tail })
  }
}

function parseBufferedItem(value: unknown): BufferedHistoryItem {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['assetId', 'amountAtomic', 'direction']) ||
    typeof value.assetId !== 'string' ||
    typeof value.amountAtomic !== 'string' ||
    value.amountAtomic.length > 80 ||
    !UNSIGNED_PATTERN.test(value.amountAtomic) ||
    !['received', 'sent', 'self'].includes(String(value.direction))
  ) {
    throw invalidCursor()
  }
  let assetId: string
  try {
    assetId = normalizeCoinType(value.assetId)
  } catch {
    throw invalidCursor()
  }
  if (assetId !== value.assetId) throw invalidCursor()
  return {
    assetId,
    amountAtomic: BigInt(value.amountAtomic).toString(),
    direction: value.direction as HistoryDirection
  }
}

function parseBufferedRecord(value: unknown): BufferedHistoryRecord {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      [
        'digest',
        'checkpoint',
        'timestampMs',
        'status',
        'gasFeeAtomic',
        'items'
      ],
      ['balanceChangesTruncated']
    ) ||
    (value.status !== 'confirmed' && value.status !== 'failed') ||
    !Array.isArray(value.items) ||
    value.items.length > MAX_HISTORY_ITEMS_PER_TRANSACTION ||
    (value.balanceChangesTruncated !== undefined &&
      value.balanceChangesTruncated !== true)
  ) {
    throw invalidCursor()
  }
  const key = parseOrderKey(value, false)
  if (
    typeof value.gasFeeAtomic !== 'string' ||
    value.gasFeeAtomic.length > 80 ||
    !UNSIGNED_PATTERN.test(value.gasFeeAtomic)
  ) {
    throw invalidCursor()
  }
  const gasFeeAtomic = BigInt(value.gasFeeAtomic).toString()
  const items = value.items.map(parseBufferedItem)
  const assetIds = new Set<string>()
  for (const item of items) {
    if (assetIds.has(item.assetId)) throw invalidCursor()
    assetIds.add(item.assetId)
  }
  return {
    ...key,
    status: value.status as HistoryStatus,
    gasFeeAtomic,
    items,
    ...(value.balanceChangesTruncated === true
      ? { balanceChangesTruncated: true as const }
      : {})
  }
}

function parseSkip(value: unknown): HistorySkip {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['digest', 'checkpoint', 'fingerprint']) ||
    typeof value.fingerprint !== 'string' ||
    !HASH_PATTERN.test(value.fingerprint)
  ) {
    throw invalidCursor()
  }
  try {
    return {
      digest: canonicalDigest(value.digest),
      checkpoint: canonicalCheckpoint(value.checkpoint),
      fingerprint: value.fingerprint
    }
  } catch {
    throw invalidCursor()
  }
}

function parseSkipList(value: unknown): HistorySkip[] {
  if (!Array.isArray(value) || value.length > MAX_HISTORY_CURSOR_SKIPS) {
    throw invalidCursor()
  }
  const result = value.map(parseSkip)
  if (new Set(result.map((entry) => entry.digest)).size !== result.length) {
    throw invalidCursor()
  }
  return result
}

function parsePending(value: unknown): PendingHistoryRecord {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['digest', 'nextItem', 'sources']) ||
    !Number.isSafeInteger(value.nextItem) ||
    (value.nextItem as number) < 1 ||
    !Array.isArray(value.sources) ||
    value.sources.length < 1 ||
    value.sources.length > 2 ||
    value.sources.some((source) => source !== 'from' && source !== 'to') ||
    new Set(value.sources).size !== value.sources.length
  ) {
    throw invalidCursor()
  }
  try {
    return {
      digest: canonicalDigest(value.digest),
      nextItem: value.nextItem as number,
      sources: [...value.sources] as HistoryStreamName[]
    }
  } catch {
    throw invalidCursor()
  }
}

function parseHistoryCursor(
  encoded: string | undefined,
  expectedScope: string
): MutableHistoryState {
  if (!encoded) {
    const cursor = initialCursor(expectedScope)
    return {
      cursor,
      records: new Map(),
      skipFrom: new Map(),
      skipTo: new Map()
    }
  }
  if (
    encoded.length > Math.ceil((MAX_HISTORY_CURSOR_BYTES * 4) / 3) ||
    !BASE64URL_PATTERN.test(encoded)
  ) {
    throw invalidCursor()
  }
  let decodedValue: unknown
  try {
    const decoded = Buffer.from(encoded, 'base64url')
    if (
      decoded.byteLength > MAX_HISTORY_CURSOR_BYTES ||
      decoded.toString('base64url') !== encoded
    ) {
      throw invalidCursor()
    }
    decodedValue = JSON.parse(decoded.toString('utf8'))
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw invalidCursor(error)
  }
  if (
    !isRecord(decodedValue) ||
    !hasOnlyKeys(decodedValue, ['state', 'mac']) ||
    typeof decodedValue.mac !== 'string' ||
    !HASH_PATTERN.test(decodedValue.mac) ||
    !isRecord(decodedValue.state)
  ) {
    throw invalidCursor()
  }
  const expectedMac = cursorMac(decodedValue.state as unknown as HistoryCursor)
  if (
    !timingSafeEqual(
      Buffer.from(decodedValue.mac, 'hex'),
      Buffer.from(expectedMac, 'hex')
    )
  ) {
    throw invalidCursor()
  }
  const value = decodedValue.state
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      [
        'version',
        'scope',
        'from',
        'to',
        'records',
        'skipFrom',
        'skipTo'
      ],
      ['pending']
    ) ||
    value.version !== HISTORY_CURSOR_VERSION ||
    value.scope !== expectedScope ||
    !Array.isArray(value.records) ||
    value.records.length > HISTORY_RPC_PAGE_LIMIT * 2
  ) {
    throw invalidCursor()
  }
  const from = parseStreamState(value.from)
  const to = parseStreamState(value.to)
  const recordsArray = value.records.map(parseBufferedRecord)
  const records = new Map<string, BufferedHistoryRecord>()
  for (const record of recordsArray) {
    if (records.has(record.digest)) throw invalidCursor()
    records.set(record.digest, record)
  }
  const skipFromArray = parseSkipList(value.skipFrom)
  const skipToArray = parseSkipList(value.skipTo)
  if (
    (from.remoteComplete && from.buffer.length === 0 && skipFromArray.length > 0) ||
    (to.remoteComplete && to.buffer.length === 0 && skipToArray.length > 0)
  ) {
    throw invalidCursor()
  }
  const skipFrom = new Map(
    skipFromArray.map((entry) => [entry.digest, entry] as const)
  )
  const skipTo = new Map(
    skipToArray.map((entry) => [entry.digest, entry] as const)
  )
  const pending =
    value.pending === undefined ? undefined : parsePending(value.pending)
  for (const digest of [...from.buffer, ...to.buffer]) {
    if (!records.has(digest)) throw invalidCursor()
  }
  const referenced = new Set([...from.buffer, ...to.buffer])
  if (pending) {
    const record = records.get(pending.digest)
    if (
      !record ||
      pending.nextItem >= record.items.length ||
      pending.sources.some(
        (source) => (source === 'from' ? from : to).buffer[0] !== pending.digest
      ) ||
      pending.sources.some((source) =>
        (source === 'from' ? skipFrom : skipTo).has(pending.digest)
      )
    ) {
      throw invalidCursor()
    }
    referenced.add(pending.digest)
  }
  if (
    records.size !== referenced.size ||
    [...records.keys()].some((digest) => !referenced.has(digest)) ||
    (from.remoteComplete &&
      from.buffer.length === 0 &&
      to.remoteComplete &&
      to.buffer.length === 0 &&
      !pending)
  ) {
    throw invalidCursor()
  }
  const cursor: HistoryCursor = {
    version: HISTORY_CURSOR_VERSION,
    scope: expectedScope,
    from,
    to,
    records: recordsArray,
    skipFrom: skipFromArray,
    skipTo: skipToArray,
    ...(pending === undefined ? {} : { pending })
  }
  return { cursor, records, skipFrom, skipTo }
}

function streamState(
  state: MutableHistoryState,
  stream: HistoryStreamName
): HistoryStreamState {
  return stream === 'from' ? state.cursor.from : state.cursor.to
}

function skipMap(
  state: MutableHistoryState,
  stream: HistoryStreamName
): Map<string, HistorySkip> {
  return stream === 'from' ? state.skipFrom : state.skipTo
}

function oppositeStream(stream: HistoryStreamName): HistoryStreamName {
  return stream === 'from' ? 'to' : 'from'
}

function compareOrder(
  left: HistoryOrderKey,
  right: HistoryOrderKey
): number {
  const leftCheckpoint = BigInt(left.checkpoint)
  const rightCheckpoint = BigInt(right.checkpoint)
  if (leftCheckpoint !== rightCheckpoint) {
    return leftCheckpoint > rightCheckpoint ? -1 : 1
  }
  const leftTimestamp = BigInt(left.timestampMs)
  const rightTimestamp = BigInt(right.timestampMs)
  if (leftTimestamp !== rightTimestamp) {
    return leftTimestamp > rightTimestamp ? -1 : 1
  }
  return left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0
}

function isNewerThan(
  candidate: HistoryOrderKey,
  previous: HistoryOrderKey
): boolean {
  const candidateCheckpoint = BigInt(candidate.checkpoint)
  const previousCheckpoint = BigInt(previous.checkpoint)
  if (candidateCheckpoint !== previousCheckpoint) {
    return candidateCheckpoint > previousCheckpoint
  }
  return BigInt(candidate.timestampMs) > BigInt(previous.timestampMs)
}

function headRecord(
  state: MutableHistoryState,
  stream: HistoryStreamName
): BufferedHistoryRecord | undefined {
  const digest = streamState(state, stream).buffer[0]
  if (!digest) return undefined
  const record = state.records.get(digest)
  if (!record) throw invalidCursor()
  return record
}

function streamDrained(stream: HistoryStreamState): boolean {
  return stream.remoteComplete && stream.buffer.length === 0
}

function validateRpcPage(
  pageValue: SuiHistoryPage,
  pageLimit: number,
  previousCursor: string | undefined
): SuiHistoryPage {
  const page = pageValue as unknown
  if (
    !isRecord(page) ||
    !Array.isArray(page.data) ||
    page.data.length > pageLimit ||
    typeof page.hasNextPage !== 'boolean' ||
    (page.nextCursor !== undefined &&
      page.nextCursor !== null &&
      typeof page.nextCursor !== 'string')
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned an invalid history page'
    )
  }
  if (page.hasNextPage && page.data.length === 0) {
    throw new ChainAdapterError(
      'stale_state',
      'The Sui history cursor did not advance'
    )
  }
  if (
    page.hasNextPage &&
    typeof page.nextCursor !== 'string'
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node omitted a valid history pagination cursor'
    )
  }
  if (page.data.length > 0) canonicalRemoteCursor(page.nextCursor)
  if (
    previousCursor !== undefined &&
    page.nextCursor === previousCursor
  ) {
    throw new ChainAdapterError(
      'stale_state',
      'The Sui history cursor did not advance'
    )
  }
  return page as unknown as SuiHistoryPage
}

async function fillStream(
  state: MutableHistoryState,
  stream: HistoryStreamName,
  input: {
    client: SuiRpcClient
    owner: string
    assets: ReadonlySet<string> | undefined
    pageLimit: number
    pagesLoaded: { value: number }
  }
): Promise<'ready' | 'drained' | 'budget'> {
  const streamCursor = streamState(state, stream)
  if (streamCursor.buffer.length > 0) return 'ready'
  if (streamCursor.remoteComplete) return 'drained'
  if (input.pagesLoaded.value >= MAX_HISTORY_PAGES_PER_REFRESH) {
    return 'budget'
  }
  input.pagesLoaded.value += 1
  const page = validateRpcPage(
    await input.client.queryAddressTransactions({
      owner: input.owner,
      relation: stream === 'from' ? 'SENT' : 'AFFECTED',
      cursor: streamCursor.remoteCursor,
      limit: input.pageLimit
    }),
    input.pageLimit,
    streamCursor.remoteCursor
  )
  if (page.data.length === 0) {
    streamCursor.remoteComplete = true
    return 'drained'
  }

  const pageDigests = new Set<string>()
  let previousKey = streamCursor.tail
  for (const transaction of page.data) {
    const record = historyRecordForTransaction(
      transaction,
      input.owner,
      input.assets
    )
    if (
      pageDigests.has(record.digest) ||
      streamCursor.buffer.includes(record.digest)
    ) {
      throw new ChainAdapterError(
        'stale_state',
        'The Sui history stream repeated a transaction digest'
      )
    }
    if (previousKey && isNewerThan(record, previousKey)) {
      throw new ChainAdapterError(
        'stale_state',
        'The Sui history stream returned transactions out of order'
      )
    }
    const existing = state.records.get(record.digest)
    if (
      existing &&
      recordFingerprint(existing) !== recordFingerprint(record)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui history streams disagreed about a transaction'
      )
    }
    if (!existing) state.records.set(record.digest, record)
    streamCursor.buffer.push(record.digest)
    pageDigests.add(record.digest)
    previousKey = record
  }
  const lastRecord = state.records.get(
    streamCursor.buffer[streamCursor.buffer.length - 1]!
  )
  if (!lastRecord) throw invalidCursor()
  streamCursor.remoteCursor = canonicalRemoteCursor(page.nextCursor)
  streamCursor.tail = {
    checkpoint: lastRecord.checkpoint,
    timestampMs: lastRecord.timestampMs,
    digest: lastRecord.digest
  }
  streamCursor.remoteComplete = !page.hasNextPage
  return 'ready'
}

function pruneSkips(
  state: MutableHistoryState,
  stream: HistoryStreamName
): void {
  const streamCursor = streamState(state, stream)
  const skips = skipMap(state, stream)
  if (streamDrained(streamCursor)) {
    skips.clear()
    return
  }
  const frontier = headRecord(state, stream) ?? streamCursor.tail
  if (!frontier) return
  const frontierCheckpoint = BigInt(frontier.checkpoint)
  for (const [digest, skip] of skips) {
    if (frontierCheckpoint < BigInt(skip.checkpoint)) skips.delete(digest)
  }
}

function releaseUnreferencedRecord(
  state: MutableHistoryState,
  digest: string
): void {
  if (
    state.cursor.from.buffer.includes(digest) ||
    state.cursor.to.buffer.includes(digest) ||
    state.cursor.pending?.digest === digest
  ) {
    return
  }
  state.records.delete(digest)
}

function popHead(
  state: MutableHistoryState,
  stream: HistoryStreamName,
  expectedDigest: string
): void {
  const cursor = streamState(state, stream)
  if (cursor.buffer[0] !== expectedDigest) throw invalidCursor()
  cursor.buffer.shift()
}

function processSkippedHead(state: MutableHistoryState): boolean {
  for (const stream of ['from', 'to'] as const) {
    const record = headRecord(state, stream)
    if (!record) continue
    const skipped = skipMap(state, stream).get(record.digest)
    if (!skipped) continue
    if (
      skipped.checkpoint !== record.checkpoint ||
      skipped.fingerprint !== recordFingerprint(record)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui history duplicate did not match its buffered transaction'
      )
    }
    popHead(state, stream, record.digest)
    skipMap(state, stream).delete(record.digest)
    const other = oppositeStream(stream)
    if (headRecord(state, other)?.digest === record.digest) {
      popHead(state, other, record.digest)
      skipMap(state, other).delete(record.digest)
    }
    releaseUnreferencedRecord(state, record.digest)
    return true
  }
  return false
}

function shouldExpectDuplicate(
  state: MutableHistoryState,
  stream: HistoryStreamName,
  record: BufferedHistoryRecord
): boolean {
  const cursor = streamState(state, stream)
  if (cursor.buffer.includes(record.digest)) return true
  if (streamDrained(cursor)) return false
  const frontier = headRecord(state, stream) ?? cursor.tail
  return !frontier || BigInt(frontier.checkpoint) >= BigInt(record.checkpoint)
}

function addExpectedDuplicate(
  state: MutableHistoryState,
  stream: HistoryStreamName,
  record: BufferedHistoryRecord
): void {
  if (!shouldExpectDuplicate(state, stream, record)) return
  const skips = skipMap(state, stream)
  const value: HistorySkip = {
    digest: record.digest,
    checkpoint: record.checkpoint,
    fingerprint: recordFingerprint(record)
  }
  const existing = skips.get(record.digest)
  if (
    existing &&
    (existing.checkpoint !== value.checkpoint ||
      existing.fingerprint !== value.fingerprint)
  ) {
    throw invalidCursor()
  }
  skips.set(record.digest, value)
  if (skips.size > MAX_HISTORY_CURSOR_SKIPS) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui history duplicate buffer exceeded the safety limit'
    )
  }
}

function finalizeRecord(
  state: MutableHistoryState,
  record: BufferedHistoryRecord,
  sources: readonly HistoryStreamName[]
): void {
  for (const source of sources) popHead(state, source, record.digest)
  if (sources.length === 1) {
    addExpectedDuplicate(state, oppositeStream(sources[0]!), record)
  }
  state.cursor.pending = undefined
  releaseUnreferencedRecord(state, record.digest)
}

function compactCursor(state: MutableHistoryState): HistoryCursor {
  const referenced = new Set([
    ...state.cursor.from.buffer,
    ...state.cursor.to.buffer
  ])
  if (state.cursor.pending) referenced.add(state.cursor.pending.digest)
  for (const digest of [...state.records.keys()]) {
    if (!referenced.has(digest)) state.records.delete(digest)
  }
  const byDigest = <T extends { digest: string }>(left: T, right: T) =>
    left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0
  const cursor: HistoryCursor = {
    ...state.cursor,
    records: [...state.records.values()].sort(byDigest),
    skipFrom: [...state.skipFrom.values()].sort(byDigest),
    skipTo: [...state.skipTo.values()].sort(byDigest)
  }
  state.cursor = cursor
  return cursor
}

function cursorMac(cursor: HistoryCursor): string {
  return createHmac('sha256', HISTORY_CURSOR_AUTH_KEY)
    .update(JSON.stringify(cursor))
    .digest('hex')
}

function encodeHistoryCursor(state: MutableHistoryState): string {
  const cursor = compactCursor(state)
  const envelope: HistoryCursorEnvelope = {
    state: cursor,
    mac: cursorMac(cursor)
  }
  const encoded = Buffer.from(
    JSON.stringify(envelope),
    'utf8'
  ).toString('base64url')
  if (Buffer.byteLength(encoded, 'utf8') > Math.ceil((MAX_HISTORY_CURSOR_BYTES * 4) / 3)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui history cursor exceeded the safety limit'
    )
  }
  return encoded
}

function historyComplete(state: MutableHistoryState): boolean {
  return (
    !state.cursor.pending &&
    streamDrained(state.cursor.from) &&
    streamDrained(state.cursor.to)
  )
}

export async function refreshSuiHistory(
  input: RefreshSuiHistoryInput
): Promise<HistorySnapshot> {
  const normalizedAssets =
    input.assets === undefined
      ? undefined
      : [...new Set(input.assets.map(normalizeCoinType))].sort()
  const assets =
    normalizedAssets === undefined ? undefined : new Set(normalizedAssets)
  const scope = historyScope(input.networkId, input.owner, normalizedAssets)
  const state = parseHistoryCursor(input.cursor, scope)
  const result: ChainHistoryItem[] = []
  const pageLimit = Math.min(HISTORY_RPC_PAGE_LIMIT, input.limit)
  const pagesLoaded = { value: 0 }

  if (state.cursor.pending) {
    const pending = state.cursor.pending
    const record = state.records.get(pending.digest)
    if (!record) throw invalidCursor()
    const items = historyItemsForRecord(record)
    const remaining = input.limit - result.length
    const nextItem = Math.min(items.length, pending.nextItem + remaining)
    result.push(...items.slice(pending.nextItem, nextItem))
    pending.nextItem = nextItem
    if (nextItem === items.length) {
      finalizeRecord(state, record, pending.sources)
    }
  }

  while (result.length < input.limit && !state.cursor.pending) {
    const fromReady = await fillStream(state, 'from', {
      client: input.client,
      owner: input.owner,
      assets,
      pageLimit,
      pagesLoaded
    })
    const toReady = await fillStream(state, 'to', {
      client: input.client,
      owner: input.owner,
      assets,
      pageLimit,
      pagesLoaded
    })
    pruneSkips(state, 'from')
    pruneSkips(state, 'to')
    if (processSkippedHead(state)) continue
    if (fromReady === 'budget' || toReady === 'budget') break

    const from = headRecord(state, 'from')
    const to = headRecord(state, 'to')
    if (!from && !to) break
    let record: BufferedHistoryRecord
    let sources: HistoryStreamName[]
    if (from && to && from.digest === to.digest) {
      record = from
      sources = ['from', 'to']
    } else if (!to || (from && compareOrder(from, to) <= 0)) {
      record = from!
      sources = ['from']
    } else {
      record = to
      sources = ['to']
    }

    const items = historyItemsForRecord(record)
    const room = input.limit - result.length
    if (items.length > room) {
      result.push(...items.slice(0, room))
      state.cursor.pending = {
        digest: record.digest,
        nextItem: room,
        sources
      }
      break
    }
    result.push(...items)
    finalizeRecord(state, record, sources)
  }

  pruneSkips(state, 'from')
  pruneSkips(state, 'to')
  const complete = historyComplete(state)
  return {
    chainId: SUI_CHAIN_ID,
    networkId: input.networkId,
    accountId: input.accountId,
    observedAt: input.observedAt,
    items: result,
    nextCursor: complete ? undefined : encodeHistoryCursor(state),
    complete
  }
}
