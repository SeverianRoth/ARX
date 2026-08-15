import { getAddress } from 'ethers'
import { z } from 'zod'

import type {
  ChainHistoryItem,
  HistorySnapshot
} from '../chains/foundation/adapter'
import type { ChainTransport } from '../chains/foundation/transport'
import type { WalletAssetId } from '../../shared/wallet'
import type {
  EvmHistoryIndexerConfig,
  EvmTokenConfig,
  WalletIntegratedEvmNetworkConfig
} from './evmNetworks'

const DEFAULT_HISTORY_LIMIT = 50
const MAX_HISTORY_LIMIT = 100
const MAX_BLOCKSCOUT_PAGES = 10
const MAX_BLOCKSCOUT_BODY_CHARACTERS = 5_000_000
const BLOCKSCOUT_TIMEOUT_MS = 12_000
const BLOCKSCOUT_REQUEST_INTERVAL_MS = 350
const HISTORY_CACHE_TTL_MS = 15_000
const MAX_CACHE_ENTRIES = 100

const evmAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/u)
const transactionHashSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/u)
const decimalIntegerSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]*)$/u)
  .max(100)
const blockNumberSchema = z.union([
  z.number().int().nonnegative().safe(),
  decimalIntegerSchema.transform((value) => {
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed)) {
      throw new Error('Blockscout returned an unsafe block number')
    }
    return parsed
  })
])
const addressReferenceSchema = z
  .object({ hash: evmAddressSchema })
  .passthrough()
const timestampSchema = z.string().min(1).max(64)
const cursorValueSchema = z.union([
  z.string().max(256),
  z.number().safe()
])
const pageCursorSchema = z
  .record(cursorValueSchema)
  .refine(
    (value) =>
      Object.keys(value).length <= 12 &&
      Object.keys(value).every((key) => /^[a-z][a-z0-9_]{0,63}$/u.test(key)),
    'Blockscout returned invalid pagination parameters'
  )
const blockscoutPageSchema = z
  .object({
    items: z.array(z.unknown()).max(100),
    next_page_params: pageCursorSchema.nullable()
  })
  .passthrough()

const normalTransactionSchema = z
  .object({
    hash: transactionHashSchema,
    timestamp: timestampSchema,
    block_number: blockNumberSchema,
    status: z.enum(['ok', 'error']),
    from: addressReferenceSchema,
    to: addressReferenceSchema.nullable(),
    value: decimalIntegerSchema
  })
  .passthrough()

const internalTransactionSchema = z
  .object({
    transaction_hash: transactionHashSchema,
    timestamp: timestampSchema,
    block_number: blockNumberSchema,
    index: z.union([z.number().int().nonnegative(), decimalIntegerSchema]),
    success: z.boolean(),
    from: addressReferenceSchema.nullable(),
    to: addressReferenceSchema.nullable(),
    value: decimalIntegerSchema
  })
  .passthrough()

const tokenTransferSchema = z
  .object({
    transaction_hash: transactionHashSchema,
    timestamp: timestampSchema,
    block_number: blockNumberSchema.optional(),
    log_index: z
      .union([z.number().int().nonnegative(), decimalIntegerSchema])
      .optional(),
    from: addressReferenceSchema,
    to: addressReferenceSchema,
    token_type: z.literal('ERC-20').optional(),
    token: z
      .object({
        address_hash: evmAddressSchema,
        decimals: decimalIntegerSchema,
        type: z.literal('ERC-20')
      })
      .passthrough(),
    total: z
      .object({
        decimals: decimalIntegerSchema,
        value: decimalIntegerSchema
      })
      .passthrough()
  })
  .passthrough()

type NormalTransaction = z.infer<typeof normalTransactionSchema>
type InternalTransaction = z.infer<typeof internalTransactionSchema>
type TokenTransfer = z.infer<typeof tokenTransferSchema>

interface Movement {
  transactionId: string
  status: ChainHistoryItem['status']
  from?: string
  to?: string
  amount: bigint
  blockNumber?: number
  timestamp: string
}

interface FetchedStream<T> {
  items: T[]
  complete: boolean
}

interface CachedHistory {
  expiresAt: number
  value: Promise<{ items: ChainHistoryItem[]; complete: boolean }>
}

function parseTimestamp(value: string): string {
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) {
    throw new Error('Blockscout returned an invalid transaction timestamp')
  }
  return new Date(milliseconds).toISOString()
}

function normalizedHistoryLimit(value?: number): number {
  if (value === undefined) return DEFAULT_HISTORY_LIMIT
  if (!Number.isInteger(value) || value < 1 || value > MAX_HISTORY_LIMIT) {
    throw new Error(`EVM history limit must be between 1 and ${MAX_HISTORY_LIMIT}`)
  }
  return value
}

function ownerMatches(candidate: string | undefined, owner: string): boolean {
  return candidate?.toLowerCase() === owner.toLowerCase()
}

function movementIsRelevant(movement: Movement, owner: string): boolean {
  return (
    movement.amount > 0n &&
    (ownerMatches(movement.from, owner) || ownerMatches(movement.to, owner))
  )
}

function aggregateMovements(
  movements: readonly Movement[],
  owner: string,
  networkId: string,
  assetId: string
): ChainHistoryItem[] {
  const groups = new Map<
    string,
    {
      status: ChainHistoryItem['status']
      incoming: bigint
      outgoing: bigint
      counterparties: Set<string>
      blockNumber?: number
      timestamp: string
    }
  >()

  for (const movement of movements) {
    if (!movementIsRelevant(movement, owner)) continue
    const transactionId = movement.transactionId.toLowerCase()
    const existing = groups.get(transactionId)
    if (existing && existing.status !== movement.status) {
      throw new Error('Blockscout returned inconsistent transaction status')
    }
    const group =
      existing ?? {
        status: movement.status,
        incoming: 0n,
        outgoing: 0n,
        counterparties: new Set<string>(),
        blockNumber: movement.blockNumber,
        timestamp: movement.timestamp
      }
    const fromOwner = ownerMatches(movement.from, owner)
    const toOwner = ownerMatches(movement.to, owner)
    if (fromOwner) group.outgoing += movement.amount
    if (toOwner) group.incoming += movement.amount
    if (fromOwner && movement.to && !toOwner) {
      group.counterparties.add(getAddress(movement.to.toLowerCase()))
    }
    if (toOwner && movement.from && !fromOwner) {
      group.counterparties.add(getAddress(movement.from.toLowerCase()))
    }
    if ((movement.blockNumber ?? -1) > (group.blockNumber ?? -1)) {
      group.blockNumber = movement.blockNumber
    }
    if (movement.timestamp > group.timestamp) group.timestamp = movement.timestamp
    groups.set(transactionId, group)
  }

  return [...groups.entries()]
    .map(([transactionId, group]): ChainHistoryItem | undefined => {
      const delta = group.incoming - group.outgoing
      const amount =
        delta === 0n
          ? group.incoming > group.outgoing
            ? group.incoming
            : group.outgoing
          : delta < 0n
            ? -delta
            : delta
      if (amount === 0n) return undefined
      const direction: ChainHistoryItem['direction'] =
        delta > 0n ? 'received' : delta < 0n ? 'sent' : 'self'
      const counterparties = [...group.counterparties]
      return {
        id: `evm:${networkId}:${assetId}:${transactionId}`,
        transactionId,
        status: group.status,
        direction,
        assetId,
        amountAtomic: amount.toString(),
        ...(counterparties.length === 1
          ? { counterparty: counterparties[0] }
          : {}),
        ...(group.blockNumber === undefined
          ? {}
          : { blockReference: group.blockNumber.toString() }),
        timestamp: group.timestamp,
        metadata: { source: 'blockscout-v2' }
      }
    })
    .filter((item): item is ChainHistoryItem => item !== undefined)
    .sort((left, right) => {
      const byTimestamp = (right.timestamp ?? '').localeCompare(
        left.timestamp ?? ''
      )
      return byTimestamp || right.transactionId.localeCompare(left.transactionId)
    })
}

function normalMovement(transaction: NormalTransaction): Movement {
  return {
    transactionId: transaction.hash,
    status: transaction.status === 'ok' ? 'confirmed' : 'failed',
    from: transaction.from.hash,
    to: transaction.to?.hash,
    amount: BigInt(transaction.value),
    blockNumber: transaction.block_number,
    timestamp: parseTimestamp(transaction.timestamp)
  }
}

function internalMovement(transaction: InternalTransaction): Movement {
  return {
    transactionId: transaction.transaction_hash,
    status: transaction.success ? 'confirmed' : 'failed',
    from: transaction.from?.hash,
    to: transaction.to?.hash,
    amount: BigInt(transaction.value),
    blockNumber: transaction.block_number,
    timestamp: parseTimestamp(transaction.timestamp)
  }
}

function tokenMovement(
  transfer: TokenTransfer,
  token: EvmTokenConfig
): Movement {
  if (
    getAddress(transfer.token.address_hash.toLowerCase()) !== token.address ||
    Number(transfer.token.decimals) !== token.decimals ||
    Number(transfer.total.decimals) !== token.decimals
  ) {
    throw new Error('Blockscout returned mismatched ERC-20 metadata')
  }
  return {
    transactionId: transfer.transaction_hash,
    status: 'confirmed',
    from: transfer.from.hash,
    to: transfer.to.hash,
    amount: BigInt(transfer.total.value),
    blockNumber: transfer.block_number,
    timestamp: parseTimestamp(transfer.timestamp)
  }
}

export class EvmHistoryClient {
  readonly #transport: ChainTransport
  readonly #now: () => number
  readonly #requestIntervalMs: number
  readonly #cacheTtlMs: number
  readonly #maxPages: number
  readonly #hostQueues = new Map<string, Promise<void>>()
  readonly #hostLastRequestAt = new Map<string, number>()
  readonly #cache = new Map<string, CachedHistory>()

  constructor(
    transport: ChainTransport,
    now: () => number,
    options: {
      requestIntervalMs?: number
      cacheTtlMs?: number
      maxPages?: number
    } = {}
  ) {
    this.#transport = transport
    this.#now = now
    this.#requestIntervalMs =
      options.requestIntervalMs ??
      (transport.policy.mode === 'deterministic-fake'
        ? 0
        : BLOCKSCOUT_REQUEST_INTERVAL_MS)
    this.#cacheTtlMs = options.cacheTtlMs ?? HISTORY_CACHE_TTL_MS
    this.#maxPages = options.maxPages ?? MAX_BLOCKSCOUT_PAGES
  }

  async getHistory(request: {
    network: WalletIntegratedEvmNetworkConfig
    accountId: string
    owner: string
    assetId: WalletAssetId
    token?: EvmTokenConfig
    limit?: number
  }): Promise<HistorySnapshot> {
    const owner = getAddress(request.owner)
    const limit = normalizedHistoryLimit(request.limit)
    const observedAt = new Date(this.#now()).toISOString()
    if (request.network.historyIndexers.length === 0) {
      return {
        chainId: 'evm',
        networkId: request.network.networkId,
        accountId: request.accountId,
        observedAt,
        items: [],
        complete: false
      }
    }

    for (const indexer of request.network.historyIndexers) {
      try {
        const history = await this.#getCachedAssetHistory({
          indexer,
          network: request.network,
          owner,
          assetId: request.assetId,
          token: request.token,
          limit
        })
        return {
          chainId: 'evm',
          networkId: request.network.networkId,
          accountId: request.accountId,
          observedAt,
          items: history.items,
          complete: history.complete
        }
      } catch {
        // A different configured indexer may still satisfy the same request.
        // There is deliberately no direct-network or generic RPC fallback.
      }
    }

    return {
      chainId: 'evm',
      networkId: request.network.networkId,
      accountId: request.accountId,
      observedAt,
      items: [],
      complete: false
    }
  }

  async #getCachedAssetHistory(request: {
    indexer: EvmHistoryIndexerConfig
    network: WalletIntegratedEvmNetworkConfig
    owner: string
    assetId: WalletAssetId
    token?: EvmTokenConfig
    limit: number
  }): Promise<{ items: ChainHistoryItem[]; complete: boolean }> {
    const key = [
      request.indexer.url,
      request.network.networkId,
      request.owner.toLowerCase(),
      request.assetId,
      request.limit.toString()
    ].join('|')
    const cached = this.#cache.get(key)
    if (cached && cached.expiresAt > this.#now()) return await cached.value
    if (cached) this.#cache.delete(key)

    const value = request.token
      ? this.#getTokenHistory({ ...request, token: request.token })
      : this.#getNativeHistory(request)
    this.#cache.set(key, {
      expiresAt: this.#now() + this.#cacheTtlMs,
      value
    })
    while (this.#cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.#cache.delete(oldest)
    }
    try {
      return await value
    } catch (error) {
      if (this.#cache.get(key)?.value === value) this.#cache.delete(key)
      throw error
    }
  }

  async #getNativeHistory(request: {
    indexer: EvmHistoryIndexerConfig
    network: WalletIntegratedEvmNetworkConfig
    owner: string
    assetId: WalletAssetId
    limit: number
  }): Promise<{ items: ChainHistoryItem[]; complete: boolean }> {
    const path = `/api/v2/addresses/${request.owner}`
    const [normal, internal] = await Promise.all([
      this.#fetchPages(
        request.indexer,
        `${path}/transactions`,
        {},
        normalTransactionSchema,
        (items) =>
          items
            .map(normalMovement)
            .filter((movement) => movementIsRelevant(movement, request.owner))
            .length >= request.limit
      ),
      this.#fetchPages(
        request.indexer,
        `${path}/internal-transactions`,
        {},
        internalTransactionSchema,
        (items) =>
          items
            .filter((transaction) => transaction.success)
            .map(internalMovement)
            .filter((movement) => movementIsRelevant(movement, request.owner))
            .length >= request.limit
      )
    ])
    const movements = [
      ...normal.items.map(normalMovement),
      ...internal.items
        .filter((transaction) => transaction.success)
        .map(internalMovement)
    ]
    const aggregated = aggregateMovements(
      movements,
      request.owner,
      request.network.networkId,
      request.assetId
    )
    return {
      items: aggregated.slice(0, request.limit),
      complete:
        normal.complete &&
        internal.complete &&
        aggregated.length <= request.limit
    }
  }

  async #getTokenHistory(request: {
    indexer: EvmHistoryIndexerConfig
    network: WalletIntegratedEvmNetworkConfig
    owner: string
    assetId: WalletAssetId
    token: EvmTokenConfig
    limit: number
  }): Promise<{ items: ChainHistoryItem[]; complete: boolean }> {
    const transfers = await this.#fetchPages(
      request.indexer,
      `/api/v2/addresses/${request.owner}/token-transfers`,
      { type: 'ERC-20', token: request.token.address },
      tokenTransferSchema,
      (items) =>
        new Set(items.map((item) => item.transaction_hash.toLowerCase())).size >=
        request.limit
    )
    const aggregated = aggregateMovements(
      transfers.items.map((transfer) => tokenMovement(transfer, request.token)),
      request.owner,
      request.network.networkId,
      request.assetId
    )
    return {
      items: aggregated.slice(0, request.limit),
      complete: transfers.complete && aggregated.length <= request.limit
    }
  }

  async #fetchPages<T>(
    indexer: EvmHistoryIndexerConfig,
    path: string,
    staticParameters: Readonly<Record<string, string>>,
    itemSchema: z.ZodType<T, z.ZodTypeDef, unknown>,
    enough: (items: readonly T[]) => boolean
  ): Promise<FetchedStream<T>> {
    const items: T[] = []
    let cursor: z.infer<typeof pageCursorSchema> | null = null
    const cursorFingerprints = new Set<string>()

    for (let pageNumber = 0; pageNumber < this.#maxPages; pageNumber += 1) {
      const url = new URL(path, `${indexer.url}/`)
      if (url.origin !== indexer.url) {
        throw new Error('Blockscout history path escaped its configured origin')
      }
      for (const [key, value] of Object.entries(staticParameters)) {
        url.searchParams.set(key, value)
      }
      if (cursor) {
        for (const [key, value] of Object.entries(cursor)) {
          if (key in staticParameters) {
            throw new Error('Blockscout pagination overwrote a request filter')
          }
          url.searchParams.set(key, String(value))
        }
      }

      const page = await this.#fetchPage(indexer, url, itemSchema)
      items.push(...page.items)
      if (!page.nextCursor) return { items, complete: true }
      if (page.items.length === 0) {
        throw new Error('Blockscout returned an empty page with a continuation')
      }
      if (enough(items)) return { items, complete: false }

      const fingerprint = JSON.stringify(
        Object.entries(page.nextCursor).sort(([left], [right]) =>
          left.localeCompare(right)
        )
      )
      if (cursorFingerprints.has(fingerprint)) {
        throw new Error('Blockscout repeated a pagination cursor')
      }
      cursorFingerprints.add(fingerprint)
      cursor = page.nextCursor
    }

    return { items, complete: false }
  }

  async #fetchPage<T>(
    indexer: EvmHistoryIndexerConfig,
    url: URL,
    itemSchema: z.ZodType<T, z.ZodTypeDef, unknown>
  ): Promise<{ items: T[]; nextCursor: z.infer<typeof pageCursorSchema> | null }> {
    const body = await this.#schedule(indexer.url, async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), BLOCKSCOUT_TIMEOUT_MS)
      try {
        const response = await this.#transport.fetch('indexer', url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal
        })
        if (!response.ok) throw new Error(`Blockscout HTTP ${response.status}`)
        const text = await response.text()
        if (text.length > MAX_BLOCKSCOUT_BODY_CHARACTERS) {
          throw new Error('Blockscout response exceeded the history size limit')
        }
        return text
      } finally {
        clearTimeout(timer)
      }
    })

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(body) as unknown
    } catch (error) {
      throw new Error('Blockscout returned invalid JSON', { cause: error })
    }
    const page = blockscoutPageSchema.parse(parsedJson)
    return {
      items: page.items.map((item) => itemSchema.parse(item)),
      nextCursor: page.next_page_params
    }
  }

  async #schedule<T>(origin: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#hostQueues.get(origin) ?? Promise.resolve()
    let tail: Promise<void>
    const run = previous.catch(() => undefined).then(async () => {
      const waitMs = Math.max(
        0,
        (this.#hostLastRequestAt.get(origin) ?? 0) +
          this.#requestIntervalMs -
          Date.now()
      )
      if (waitMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      }
      this.#hostLastRequestAt.set(origin, Date.now())
      return await operation()
    })
    tail = run.then(
      () => undefined,
      () => undefined
    )
    this.#hostQueues.set(origin, tail)
    try {
      return await run
    } finally {
      if (this.#hostQueues.get(origin) === tail) this.#hostQueues.delete(origin)
    }
  }
}
