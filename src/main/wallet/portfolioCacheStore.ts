import { mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

import {
  WALLET_ASSET_IDS,
  WALLET_NETWORK_IDS,
  type WalletNetworkSnapshot,
  type WalletPortfolioSnapshot
} from '../../shared/wallet'

const CACHE_WRITE_DEBOUNCE_MS = 500
const MAX_CACHED_NETWORKS = 500
const MAX_ACTIVITY_PER_NETWORK = 250

const assetKeySchema = z.union([
  z.enum(WALLET_ASSET_IDS),
  z.string().regex(/^custom-[a-f0-9]{24}$/u)
])
const networkKeySchema = z.union([
  z.enum(WALLET_NETWORK_IDS),
  z.string().regex(/^custom-evm-[a-f0-9]{24}$/u)
])
const decimalSchema = z.string().regex(/^\d+(?:\.\d+)?$/u).max(160)

const activitySchema = z
  .object({
    id: z.string().min(1).max(256),
    txid: z.string().min(1).max(256),
    direction: z.enum(['received', 'sent', 'self']),
    amount: decimalSchema,
    counterparty: z.string().min(1).max(512),
    timestamp: z.string().datetime().optional(),
    status: z.enum(['confirmed', 'pending', 'failed', 'replaced']),
    replaceable: z.boolean().optional()
  })
  .strict()

const networkSnapshotSchema = z
  .object({
    assetId: assetKeySchema,
    networkId: networkKeySchema,
    balance: decimalSchema,
    priceUsd: z.number().finite().positive().optional(),
    dayChangePercent: z.number().finite().optional(),
    feeBalance: z
      .object({
        symbol: z.string().min(1).max(24),
        balance: decimalSchema
      })
      .strict()
      .optional(),
    activity: z.array(activitySchema).max(MAX_ACTIVITY_PER_NETWORK),
    activityComplete: z.boolean(),
    updatedAt: z.string().datetime()
  })
  .strict()

const portfolioSnapshotSchema = z
  .object({
    updatedAt: z.string().datetime(),
    networks: z.array(networkSnapshotSchema).max(MAX_CACHED_NETWORKS),
    market: z
      .array(
        z
          .object({
            assetId: z.enum(WALLET_ASSET_IDS),
            priceUsd: z.number().finite().nonnegative(),
            dayChangePercent: z.number().finite().optional()
          })
          .strict()
      )
      .max(WALLET_ASSET_IDS.length)
  })
  .strict()

const portfolioCacheSchema = z
  .object({
    version: z.literal(1),
    profileId: z.string().regex(/^[a-f0-9]{24}$/u),
    snapshot: portfolioSnapshotSchema
  })
  .strict()

interface PortfolioCacheEnvelope {
  version: 1
  profileId: string
  snapshot: WalletPortfolioSnapshot
}

function cloneSnapshot(snapshot: WalletPortfolioSnapshot): WalletPortfolioSnapshot {
  return structuredClone(snapshot)
}

function networkKey(network: WalletNetworkSnapshot): string {
  return `${network.assetId}\u0000${network.networkId}`
}

function mergeActivity(
  current: WalletNetworkSnapshot | undefined,
  incoming: WalletNetworkSnapshot
): WalletNetworkSnapshot {
  const retainedMarket =
    incoming.priceUsd === undefined && current?.priceUsd !== undefined
      ? {
          priceUsd: current.priceUsd,
          ...(current.dayChangePercent === undefined
            ? {}
            : { dayChangePercent: current.dayChangePercent })
        }
      : {}
  if (incoming.activityComplete || !current) {
    return {
      ...incoming,
      ...retainedMarket,
      activity: incoming.activity.slice(0, MAX_ACTIVITY_PER_NETWORK)
    }
  }

  const activity = new Map(
    incoming.activity.map((item) => [item.txid.toLowerCase(), item])
  )
  for (const item of current.activity) {
    const key = item.txid.toLowerCase()
    if (!activity.has(key)) activity.set(key, item)
  }

  return {
    ...incoming,
    ...retainedMarket,
    activity: [...activity.values()]
      .sort((left, right) =>
        (right.timestamp ?? '').localeCompare(left.timestamp ?? '')
      )
      .slice(0, MAX_ACTIVITY_PER_NETWORK),
    activityComplete: current.activityComplete
  }
}

export function mergePortfolioSnapshots(
  current: WalletPortfolioSnapshot | null,
  incoming: WalletPortfolioSnapshot
): WalletPortfolioSnapshot {
  const networks = new Map(
    (current?.networks ?? []).map((network) => [networkKey(network), network])
  )
  for (const network of incoming.networks) {
    if (network.error) continue
    const key = networkKey(network)
    networks.set(key, mergeActivity(networks.get(key), network))
  }

  const market = new Map(
    (current?.market ?? []).map((entry) => [entry.assetId, entry])
  )
  for (const entry of incoming.market) market.set(entry.assetId, entry)

  return portfolioSnapshotSchema.parse({
    updatedAt: incoming.updatedAt,
    networks: [...networks.values()].slice(0, MAX_CACHED_NETWORKS),
    market: [...market.values()]
  }) as WalletPortfolioSnapshot
}

/**
 * Best-effort display cache only. Transaction construction, fee checks, and
 * signing must continue to use live chain state rather than this snapshot.
 */
export class PortfolioCacheStore {
  readonly #filePath: string
  #loaded = false
  #cache: PortfolioCacheEnvelope | null = null
  #dirty = false
  #flushTimer: ReturnType<typeof setTimeout> | null = null
  #queue: Promise<void> = Promise.resolve()

  constructor(filePath: string) {
    this.#filePath = filePath
  }

  async get(profileId: string): Promise<WalletPortfolioSnapshot | null> {
    await this.#enqueue(async () => this.#load())
    if (this.#cache?.profileId !== profileId) return null
    return cloneSnapshot(this.#cache.snapshot)
  }

  async merge(
    profileId: string,
    snapshot: WalletPortfolioSnapshot
  ): Promise<WalletPortfolioSnapshot> {
    let merged: WalletPortfolioSnapshot | null = null
    await this.#enqueue(async () => {
      await this.#load()
      const current =
        this.#cache?.profileId === profileId ? this.#cache.snapshot : null
      merged = mergePortfolioSnapshots(current, snapshot)
      this.#cache = {
        version: 1,
        profileId,
        snapshot: merged
      }
      this.#dirty = true
      this.#scheduleFlush()
    })
    return cloneSnapshot(merged ?? snapshot)
  }

  async clear(): Promise<void> {
    await this.#enqueue(async () => {
      this.#cancelScheduledFlush()
      this.#cache = null
      this.#loaded = true
      this.#dirty = false
      try {
        await unlink(this.#filePath)
      } catch (error) {
        if (
          typeof error !== 'object' ||
          error === null ||
          !('code' in error) ||
          error.code !== 'ENOENT'
        ) {
          throw error
        }
      }
    })
  }

  async flush(): Promise<void> {
    await this.#enqueue(async () => {
      this.#cancelScheduledFlush()
      if (!this.#dirty || !this.#cache) return
      const serialized = `${JSON.stringify(this.#cache)}\n`
      await mkdir(dirname(this.#filePath), {
        recursive: true,
        mode: 0o700
      })
      await writeFileAtomic(this.#filePath, serialized, {
        encoding: 'utf8',
        mode: 0o600
      })
      this.#dirty = false
    })
  }

  async #load(): Promise<void> {
    if (this.#loaded) return
    this.#loaded = true
    try {
      const parsed = JSON.parse(await readFile(this.#filePath, 'utf8')) as unknown
      this.#cache = portfolioCacheSchema.parse(parsed) as PortfolioCacheEnvelope
    } catch {
      // The cache is disposable. An unreadable cache is a miss, never a
      // wallet-startup failure.
      this.#cache = null
    }
  }

  #scheduleFlush(): void {
    this.#cancelScheduledFlush()
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null
      void this.flush().catch(() => undefined)
    }, CACHE_WRITE_DEBOUNCE_MS)
  }

  #cancelScheduledFlush(): void {
    if (this.#flushTimer === null) return
    clearTimeout(this.#flushTimer)
    this.#flushTimer = null
  }

  async #enqueue(operation: () => Promise<void>): Promise<void> {
    const queued = this.#queue.then(operation)
    this.#queue = queued.catch(() => undefined)
    return queued
  }
}
