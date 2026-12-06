import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

import {
  ARX_NOTIFICATION_KINDS,
  defaultARXNotificationPreferences,
  type ARXNotificationItem,
  type ARXNotificationKind,
  type ARXNotificationPreferences,
  type ARXNotificationState
} from '../../shared/notifications'
import type {
  AnonymousFundingOperation,
  AnonymousPrivateOperation
} from '../../shared/privacy'
import type { ARXAppUpdateState } from '../../shared/update'
import type {
  OperationalWalletProfileKind,
  SwapHistoryItem,
  WalletPortfolioSnapshot
} from '../../shared/wallet'

const MAX_ITEMS = 80
const MAX_EVENT_KEYS = 4_000
const MAX_WALLET_STATES = 12_000
const MAX_SWAP_STATES = 2_000
const MAX_SWAP_TRANSACTION_IDS = 4_000
const MAX_BASELINES = 512
const MAX_ACTIVITY_CLOCK_SKEW_MS = 5 * 60 * 1_000

const PUBLIC_TRANSFER_NOTIFICATION_KINDS = new Set<ARXNotificationKind>([
  'incoming-transfer',
  'outgoing-transfer-confirmed',
  'outgoing-transfer-failed'
])

const notificationKindSchema = z.enum(ARX_NOTIFICATION_KINDS)
const notificationItemSchema = z
  .object({
    id: z.string().uuid(),
    kind: notificationKindSchema,
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(320),
    createdAt: z.string().datetime(),
    read: z.boolean()
  })
  .strict()
const persistedNotificationStateFields = {
  preferences: z
    .object({
      version: z.literal(1),
      enabled: z.record(z.string(), z.boolean())
    })
    .strict(),
  items: z.array(notificationItemSchema).max(MAX_ITEMS),
  eventKeys: z.array(z.string().min(1).max(600)).max(MAX_EVENT_KEYS),
  walletBaselines: z.array(z.string().min(1).max(300)).max(MAX_BASELINES),
  walletStates: z.record(z.string(), z.string()),
  swapBaselines: z.array(z.string().min(1).max(200)).max(MAX_BASELINES),
  swapStates: z.record(z.string(), z.string()),
  swapTransactionIds: z
    .array(z.string().min(1).max(200))
    .max(MAX_SWAP_TRANSACTION_IDS)
}
const persistedNotificationStateV1Schema = z
  .object({
    version: z.literal(1),
    ...persistedNotificationStateFields
  })
  .strict()
const persistedNotificationStateSchema = z
  .object({
    version: z.literal(2),
    ...persistedNotificationStateFields
  })
  .strict()
const storedNotificationStateSchema = z.union([
  persistedNotificationStateSchema,
  persistedNotificationStateV1Schema
])

interface PersistedNotificationState {
  version: 2
  preferences: ARXNotificationPreferences
  items: ARXNotificationItem[]
  eventKeys: string[]
  walletBaselines: string[]
  walletStates: Record<string, string>
  swapBaselines: string[]
  swapStates: Record<string, string>
  swapTransactionIds: string[]
}

export interface NotificationProfileContext {
  readonly kind: OperationalWalletProfileKind
  readonly id: string
}

export interface ARXNativeNotificationPresenter {
  isSupported(): boolean
  show(item: ARXNotificationItem): void
}

export interface NotificationServiceLogger {
  error(message: string, error?: unknown): void
}

function defaultPersistedState(): PersistedNotificationState {
  return {
    version: 2,
    preferences: defaultARXNotificationPreferences(),
    items: [],
    eventKeys: [],
    walletBaselines: [],
    walletStates: {},
    swapBaselines: [],
    swapStates: {},
    swapTransactionIds: []
  }
}

function normalizePreferences(
  stored: z.infer<typeof storedNotificationStateSchema>['preferences']
): ARXNotificationPreferences {
  const defaults = defaultARXNotificationPreferences()
  return {
    version: 1,
    enabled: Object.fromEntries(
      ARX_NOTIFICATION_KINDS.map((kind) => [
        kind,
        stored.enabled[kind] ?? defaults.enabled[kind]
      ])
    ) as Record<ARXNotificationKind, boolean>
  }
}

function profileLabel(kind: OperationalWalletProfileKind): string {
  return `${kind[0].toUpperCase()}${kind.slice(1)}`
}

function assetLabel(assetId: string): string {
  if (assetId === 'zec-unshielded') return 'ZEC'
  if (assetId.startsWith('custom-')) return 'token'
  return assetId.toUpperCase()
}

function networkLabel(networkId: string): string {
  const labels: Readonly<Record<string, string>> = {
    ethereum: 'Ethereum',
    solana: 'Solana',
    bsc: 'BNB Smart Chain',
    base: 'Base',
    arbitrum: 'Arbitrum One',
    optimism: 'OP Mainnet',
    polygon: 'Polygon',
    avalanche: 'Avalanche',
    hyperevm: 'HyperEVM',
    plasma: 'Plasma',
    monad: 'Monad',
    'tron-mainnet': 'Tron',
    'ton-mainnet': 'TON',
    'xrp-mainnet': 'XRP Ledger',
    'sui-mainnet': 'Sui',
    'stellar-mainnet': 'Stellar',
    'aptos-mainnet': 'Aptos',
    'monero-mainnet': 'Monero',
    'zcash-mainnet': 'Zcash'
  }
  if (labels[networkId]) return labels[networkId]
  if (networkId.startsWith('bitcoin-cash-')) return 'Bitcoin Cash'
  if (networkId.startsWith('bitcoin-')) return 'Bitcoin'
  if (networkId.startsWith('dogecoin-')) return 'Dogecoin'
  if (networkId.startsWith('litecoin-')) return 'Litecoin'
  return networkId
}

function privateOperationLabel(kind: AnonymousPrivateOperation['kind']): string {
  switch (kind) {
    case 'private-usdt-to-weth':
      return 'Private USDT → WETH swap'
    case 'private-weth-to-usdt':
      return 'Private WETH → USDT swap'
    case 'private-usdt-transfer':
      return 'Private USDT transfer'
    case 'private-weth-transfer':
      return 'Private WETH transfer'
    case 'weth-to-native-eth':
      return 'Private WETH → ETH withdrawal'
    case 'usdt-to-native-eth':
      return 'Private USDT → ETH withdrawal'
    case 'usdt':
      return 'Private USDT withdrawal'
  }
}

function pushLimited(values: string[], value: string, maximum: number): boolean {
  if (values.includes(value)) return false
  values.push(value)
  if (values.length > maximum) values.splice(0, values.length - maximum)
  return true
}

function trimRecord(record: Record<string, string>, maximum: number): void {
  const keys = Object.keys(record)
  for (let index = 0; index < keys.length - maximum; index += 1) {
    delete record[keys[index]]
  }
}

function occurredAfterBaseline(
  timestamp: string | undefined,
  baselineMs: number,
  observedAtMs: number
): boolean {
  if (!timestamp) return false
  const occurredAtMs = Date.parse(timestamp)
  return (
    Number.isFinite(occurredAtMs) &&
    occurredAtMs > baselineMs &&
    occurredAtMs <= observedAtMs + MAX_ACTIVITY_CLOCK_SKEW_MS
  )
}

export class NotificationService {
  readonly #statePath: string
  readonly #presenter: ARXNativeNotificationPresenter
  readonly #logger: NotificationServiceLogger
  readonly #clock: () => Date
  readonly #listeners = new Set<(state: ARXNotificationState) => void>()
  readonly #walletSessionBaselines = new Map<string, number>()
  readonly #walletSessionCandidates = new Set<string>()
  #data = defaultPersistedState()
  #initialization: Promise<void> | null = null
  #mutationQueue: Promise<void> = Promise.resolve()

  constructor(options: {
    readonly statePath: string
    readonly presenter: ARXNativeNotificationPresenter
    readonly logger?: NotificationServiceLogger
    readonly clock?: () => Date
  }) {
    this.#statePath = options.statePath
    this.#presenter = options.presenter
    this.#logger = options.logger ?? console
    this.#clock = options.clock ?? (() => new Date())
  }

  initialize(): Promise<void> {
    if (!this.#initialization) this.#initialization = this.#initialize()
    return this.#initialization
  }

  async getState(): Promise<ARXNotificationState> {
    await this.initialize()
    return this.#snapshot()
  }

  onState(listener: (state: ARXNotificationState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  setPreference(
    kind: ARXNotificationKind,
    enabled: boolean
  ): Promise<ARXNotificationState> {
    return this.#mutate(async () => {
      this.#data.preferences = {
        version: 1,
        enabled: { ...this.#data.preferences.enabled, [kind]: enabled }
      }
      return true
    })
  }

  markRead(id: string): Promise<ARXNotificationState> {
    return this.#mutate(async () => {
      const item = this.#data.items.find((candidate) => candidate.id === id)
      if (!item || item.read) return false
      this.#data.items = this.#data.items.map((candidate) =>
        candidate.id === id ? { ...candidate, read: true } : candidate
      )
      return true
    })
  }

  markAllRead(): Promise<ARXNotificationState> {
    return this.#mutate(async () => {
      if (this.#data.items.every((item) => item.read)) return false
      this.#data.items = this.#data.items.map((item) => ({
        ...item,
        read: true
      }))
      return true
    })
  }

  dismiss(id: string): Promise<ARXNotificationState> {
    return this.#mutate(async () => {
      const next = this.#data.items.filter((item) => item.id !== id)
      if (next.length === this.#data.items.length) return false
      this.#data.items = next
      return true
    })
  }

  clear(): Promise<ARXNotificationState> {
    return this.#mutate(async () => {
      if (this.#data.items.length === 0) return false
      this.#data.items = []
      return true
    })
  }

  observeWalletSnapshot(
    profile: NotificationProfileContext,
    snapshot: WalletPortfolioSnapshot,
    options: { readonly historyRequested: boolean }
  ): Promise<ARXNotificationState> {
    return this.#mutate(async (nativeItems) => {
      if (!options.historyRequested) return false
      let changed = false
      const observedAtMs = this.#clock().getTime()
      const swapTransactionIds = new Set(this.#data.swapTransactionIds)
      for (const network of snapshot.networks) {
        if (network.error) continue
        const baselineKey = `${profile.id}:${network.assetId}:${network.networkId}`
        const persistedBaseline = this.#data.walletBaselines.includes(baselineKey)
        const sessionBaselineMs = this.#walletSessionBaselines.get(baselineKey)
        const sessionInitialized = sessionBaselineMs !== undefined
        for (const activity of network.activity) {
          const stateKey = `${baselineKey}:${activity.txid.toLowerCase()}`
          const nextState = `${activity.direction}:${activity.status}`
          const previousState = this.#data.walletStates[stateKey]
          const swapTransaction = swapTransactionIds.has(
            activity.txid.toLowerCase()
          )
          if (
            sessionInitialized &&
            previousState === undefined &&
            !swapTransaction &&
            occurredAfterBaseline(
              activity.timestamp,
              sessionBaselineMs,
              observedAtMs
            )
          ) {
            this.#walletSessionCandidates.add(stateKey)
          }
          if (previousState !== nextState) {
            this.#data.walletStates[stateKey] = nextState
            changed = true
          }
          if (
            !sessionInitialized ||
            !this.#walletSessionCandidates.has(stateKey) ||
            previousState === nextState ||
            swapTransaction
          ) {
            continue
          }
          const wallet = `${profileLabel(profile.kind)} wallet`
          const asset = assetLabel(network.assetId)
          const chain = networkLabel(network.networkId)
          if (
            activity.direction === 'received' &&
            activity.status === 'confirmed'
          ) {
            this.#recordEvent(
              `wallet:${stateKey}:received-confirmed`,
              'incoming-transfer',
              'Coins received',
              `Received ${activity.amount} ${asset} on ${chain} in your ${wallet}.`,
              nativeItems
            )
            this.#walletSessionCandidates.delete(stateKey)
            changed = true
          } else if (
            activity.direction === 'sent' &&
            activity.status === 'confirmed'
          ) {
            this.#recordEvent(
              `wallet:${stateKey}:sent-confirmed`,
              'outgoing-transfer-confirmed',
              'Transfer confirmed',
              `${activity.amount} ${asset} was confirmed on ${chain} from your ${wallet}.`,
              nativeItems
            )
            this.#walletSessionCandidates.delete(stateKey)
            changed = true
          } else if (
            activity.direction === 'sent' &&
            activity.status === 'failed'
          ) {
            this.#recordEvent(
              `wallet:${stateKey}:sent-failed`,
              'outgoing-transfer-failed',
              'Transfer failed',
              `Your ${asset} transfer on ${chain} from the ${wallet} failed.`,
              nativeItems
            )
            this.#walletSessionCandidates.delete(stateKey)
            changed = true
          }
        }
        if (!sessionInitialized) {
          this.#walletSessionBaselines.set(baselineKey, observedAtMs)
        }
        if (!persistedBaseline) {
          changed = pushLimited(
            this.#data.walletBaselines,
            baselineKey,
            MAX_BASELINES
          ) || changed
        }
      }
      trimRecord(this.#data.walletStates, MAX_WALLET_STATES)
      return changed
    })
  }

  observeSwapHistory(
    profile: NotificationProfileContext,
    history: readonly SwapHistoryItem[]
  ): Promise<ARXNotificationState> {
    return this.#mutate(async (nativeItems) => {
      const baselineKey = profile.id
      const initialized = this.#data.swapBaselines.includes(baselineKey)
      let changed = false
      for (const item of history) {
        changed = pushLimited(
          this.#data.swapTransactionIds,
          item.txHash.toLowerCase(),
          MAX_SWAP_TRANSACTION_IDS
        ) || changed
        if (item.destinationTxHash) {
          changed = pushLimited(
            this.#data.swapTransactionIds,
            item.destinationTxHash.toLowerCase(),
            MAX_SWAP_TRANSACTION_IDS
          ) || changed
        }
        const stateKey = `${profile.id}:${item.id}`
        const previousStatus = this.#data.swapStates[stateKey]
        if (previousStatus !== item.status) {
          this.#data.swapStates[stateKey] = item.status
          changed = true
        }
        if (
          !initialized ||
          previousStatus === item.status ||
          item.status === 'pending'
        ) {
          continue
        }
        const provider = item.providerId
        const wallet = profileLabel(profile.kind)
        if (item.status === 'confirmed') {
          const belowMinimum = /below the reviewed minimum/iu.test(item.statusMessage ?? '')
          this.#recordEvent(
            `swap:${stateKey}:confirmed`,
            'swap-confirmed',
            belowMinimum ? 'Swap confirmed below minimum' : 'Swap confirmed',
            belowMinimum
              ? `Your ${provider} swap in the ${wallet} wallet completed below the reviewed minimum. Open swap history for the received amount.`
              : `Your ${provider} swap in the ${wallet} wallet completed successfully.`,
            nativeItems
          )
        } else if (item.status === 'refunded') {
          this.#recordEvent(
            `swap:${stateKey}:refunded`,
            'swap-refunded',
            'Swap refunded',
            `Your ${provider} swap did not complete and its refund was confirmed.`,
            nativeItems
          )
        } else if (item.status === 'failed') {
          const reverted = /revert/iu.test(item.statusMessage ?? '')
          this.#recordEvent(
            `swap:${stateKey}:failed`,
            'swap-failed',
            reverted ? 'Swap reverted' : 'Swap failed',
            `Your ${provider} swap in the ${wallet} wallet ${
              reverted ? 'reverted' : 'failed'
            }.`,
            nativeItems
          )
        }
        changed = true
      }
      if (!initialized) {
        changed = pushLimited(
          this.#data.swapBaselines,
          baselineKey,
          MAX_BASELINES
        ) || changed
      }
      trimRecord(this.#data.swapStates, MAX_SWAP_STATES)
      return changed
    })
  }

  observeFundingOperation(
    operation: AnonymousFundingOperation
  ): Promise<ARXNotificationState> {
    return this.#mutate(async (nativeItems) => {
      if (operation.stage === 'spendable') {
        const asset = operation.terminalAsset === '0zk-weth' ? 'WETH' : 'USDT'
        return this.#recordEvent(
          `funding:${operation.id}:spendable`,
          'private-funds-available',
          '0zk funds available',
          `Your shielded ${asset} passed POI standby and is now spendable.`,
          nativeItems
        )
      }
      if (operation.stage === 'failed') {
        return this.#recordEvent(
          `funding:${operation.id}:failed`,
          'private-operation-failed',
          '0zk funding failed',
          'The public-to-private funding operation failed. Open ARX for recovery details.',
          nativeItems
        )
      }
      return false
    })
  }

  observePrivateOperation(
    operation: AnonymousPrivateOperation
  ): Promise<ARXNotificationState> {
    return this.#mutate(async (nativeItems) => {
      const label = privateOperationLabel(operation.kind)
      if (operation.stage === 'confirmed') {
        return this.#recordEvent(
          `private:${operation.id}:confirmed`,
          'private-operation-confirmed',
          'Private operation confirmed',
          `${label} completed successfully.`,
          nativeItems
        )
      }
      if (operation.stage === 'failed') {
        return this.#recordEvent(
          `private:${operation.id}:failed`,
          'private-operation-failed',
          'Private operation failed',
          `${label} failed. Open ARX for recovery details.`,
          nativeItems
        )
      }
      return false
    })
  }

  observeUpdateState(state: ARXAppUpdateState): Promise<ARXNotificationState> {
    return this.#mutate(async (nativeItems) => {
      if (state.phase !== 'ready' || !state.availableVersion) return false
      return this.#recordEvent(
        `update:${state.availableVersion}:ready`,
        'update-ready',
        'ARX update ready',
        `ARX ${state.availableVersion} is downloaded and ready to apply with one restart.`,
        nativeItems
      )
    })
  }

  async #initialize(): Promise<void> {
    try {
      const parsed = storedNotificationStateSchema.parse(
        JSON.parse(await readFile(this.#statePath, 'utf8'))
      )
      this.#data = {
        ...parsed,
        version: 2,
        items:
          parsed.version === 1
            ? parsed.items.filter(
                (item) => !PUBLIC_TRANSFER_NOTIFICATION_KINDS.has(item.kind)
              )
            : parsed.items,
        preferences: normalizePreferences(parsed.preferences)
      }
      if (parsed.version === 1) await this.#persist()
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return
      }
      this.#logger.error(
        '[notifications] Stored notification state is unreadable; using defaults',
        error
      )
    }
  }

  #recordEvent(
    eventKey: string,
    kind: ARXNotificationKind,
    title: string,
    body: string,
    nativeItems: ARXNotificationItem[]
  ): boolean {
    const normalizedKey = eventKey.trim().slice(0, 600)
    const normalizedTitle = (title.trim() || 'ARX notification').slice(0, 120)
    const normalizedBody = (body.trim() || normalizedTitle).slice(0, 320)
    if (
      !normalizedKey ||
      !pushLimited(this.#data.eventKeys, normalizedKey, MAX_EVENT_KEYS)
    ) {
      return false
    }
    if (!this.#data.preferences.enabled[kind]) return true
    const item: ARXNotificationItem = {
      id: randomUUID(),
      kind,
      title: normalizedTitle,
      body: normalizedBody,
      createdAt: this.#clock().toISOString(),
      read: false
    }
    this.#data.items.unshift(item)
    if (this.#data.items.length > MAX_ITEMS) {
      this.#data.items.length = MAX_ITEMS
    }
    nativeItems.push(item)
    return true
  }

  #mutate(
    operation: (nativeItems: ARXNotificationItem[]) => Promise<boolean>
  ): Promise<ARXNotificationState> {
    const result = this.#mutationQueue.then(async () => {
      await this.initialize()
      const nativeItems: ARXNotificationItem[] = []
      const changed = await operation(nativeItems)
      if (changed) {
        await this.#persist()
        this.#emitState()
      }
      for (const item of nativeItems) {
        try {
          this.#presenter.show(item)
        } catch (error: unknown) {
          this.#logger.error('[notifications] Native notification failed', error)
        }
      }
      return this.#snapshot()
    })
    this.#mutationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  async #persist(): Promise<void> {
    await mkdir(dirname(this.#statePath), { recursive: true, mode: 0o700 })
    await writeFileAtomic(
      this.#statePath,
      `${JSON.stringify(this.#data, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 }
    )
  }

  #snapshot(): ARXNotificationState {
    const items = this.#data.items.map((item) => ({ ...item }))
    return {
      items,
      unreadCount: items.filter((item) => !item.read).length,
      preferences: {
        version: 1,
        enabled: { ...this.#data.preferences.enabled }
      },
      nativeSupported: this.#presenter.isSupported()
    }
  }

  #emitState(): void {
    const state = this.#snapshot()
    for (const listener of this.#listeners) listener(state)
  }
}
