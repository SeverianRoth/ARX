import type {
  CrossChainSwapProtocolId,
  CrossChainSwapProviderId,
  SwapCapabilities,
  SwapHistoryItem,
  SwapProviderId,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  WalletPublicProfile,
  WalletNetworkId
} from '../../shared/wallet'
import {
  cloneSwapWalletKeyMaterial,
  wipeSwapWalletKeyMaterial,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'
import { isLongSwapRouteDuration } from '../../shared/wallet'
import { SWAP_RECOMMENDATION_VALUE_TOLERANCE_BASIS_POINTS } from '../../shared/swapRecommendation'

const DEFAULT_QUOTE_ROUND_TIMEOUT_MS = 20_000
const DURATION_PENALTY_GRACE_SECONDS = 30
const DURATION_PENALTY_RAMP_SECONDS = 600
const BASIS_POINTS_DENOMINATOR = 10_000n

export interface CrossChainRouteAdapter {
  readonly providerId: CrossChainSwapProviderId
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkPairs?: ReadonlySet<string>
  supportsPair?(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<boolean>
  quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote>
  execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult>
  getHistory(
    profile: WalletPublicProfile,
    seed?: Buffer
  ): Promise<SwapHistoryItem[]>
  dispose(): void
}

interface QuoteOwner {
  readonly providerId: CrossChainSwapProviderId
  readonly expiresAt: number
}

function protocols(
  ...ids: CrossChainSwapProtocolId[]
): ReadonlySet<CrossChainSwapProtocolId> {
  return new Set(ids)
}

const PROTOCOLS_BY_PROVIDER: Readonly<
  Record<CrossChainSwapProviderId, ReadonlySet<CrossChainSwapProtocolId>>
> = Object.freeze({
  'mayan-swift': protocols('mayan-swift-v2'),
  'mayan-mctp': protocols('mayan-mctp', 'mayan-fast-mctp'),
  'mayan-wormhole': protocols('mayan-wormhole'),
  'circle-cctp': protocols(
    'circle-cctp-v2-standard',
    'circle-cctp-v2-fast'
  ),
  'wormhole-wtt': protocols('wormhole-wtt-executor'),
  'wormhole-eth-bridge': protocols('wormhole-eth-bridge'),
  'wormhole-usdt-bridge': protocols('wormhole-usdt-bridge'),
  'wormhole-ntt': protocols('wormhole-ntt-executor'),
  stargate: protocols('stargate-v2-taxi'),
  'layerzero-oft': protocols('layerzero-oft'),
  'axelar-gmp': protocols('axelar-gmp'),
  'axelar-its': protocols('axelar-its'),
  'chainlink-ccip': protocols('chainlink-ccip'),
  thorchain: protocols('thorchain-swap'),
  mayachain: protocols('mayachain-swap')
})

interface DecimalParts {
  readonly whole: string
  readonly fraction: string
}

function decimalParts(value: string, label: string): DecimalParts {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/u.exec(value)
  if (!match) throw new Error(`Cross-chain adapter returned an invalid ${label}`)
  return {
    whole: match[1],
    fraction: (match[2] ?? '').replace(/0+$/u, '')
  }
}

function compareDecimal(left: string, right: string): number {
  const a = decimalParts(left, 'amount')
  const b = decimalParts(right, 'amount')
  if (a.whole.length !== b.whole.length) {
    return a.whole.length < b.whole.length ? -1 : 1
  }
  if (a.whole !== b.whole) return a.whole < b.whole ? -1 : 1
  const width = Math.max(a.fraction.length, b.fraction.length)
  const aFraction = a.fraction.padEnd(width, '0')
  const bFraction = b.fraction.padEnd(width, '0')
  if (aFraction === bFraction) return 0
  return aFraction < bFraction ? -1 : 1
}

function scaledDecimalValue(value: string, fractionWidth: number): bigint {
  const parts = decimalParts(value, 'amount')
  return BigInt(`${parts.whole}${parts.fraction.padEnd(fractionWidth, '0')}`)
}

function durationPenaltyBasisPoints(maximumDurationSeconds: number): bigint {
  if (!Number.isFinite(maximumDurationSeconds) || maximumDurationSeconds <= DURATION_PENALTY_GRACE_SECONDS) {
    return 0n
  }
  const excessSeconds = Math.floor(
    maximumDurationSeconds - DURATION_PENALTY_GRACE_SECONDS
  )
  const scaled =
    (BigInt(excessSeconds) * SWAP_RECOMMENDATION_VALUE_TOLERANCE_BASIS_POINTS) /
    BigInt(DURATION_PENALTY_RAMP_SECONDS)
  return scaled > SWAP_RECOMMENDATION_VALUE_TOLERANCE_BASIS_POINTS
    ? SWAP_RECOMMENDATION_VALUE_TOLERANCE_BASIS_POINTS
    : scaled
}

async function withQuoteRoundTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  providerId: CrossChainSwapProviderId
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return operation
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `Cross-chain provider ${providerId} timed out while quoting`
            )
          )
        }, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

function validateQuote(
  adapter: CrossChainRouteAdapter,
  request: SwapQuoteRequest,
  quote: SwapQuote
): void {
  if (
    quote.providerId !== adapter.providerId ||
    quote.fromAssetOptionId !== request.fromAssetOptionId ||
    quote.toAssetOptionId !== request.toAssetOptionId
  ) {
    throw new Error('Cross-chain adapter returned a mismatched quote identity')
  }
  if (
    quote.executionKind !== 'cross-chain' ||
    !quote.crossChainRoute ||
    quote.crossChainRoute.automaticCompletion !== true
  ) {
    throw new Error('Cross-chain adapter returned a non-automatic route')
  }
  if (
    !PROTOCOLS_BY_PROVIDER[adapter.providerId].has(
      quote.crossChainRoute.protocol
    )
  ) {
    throw new Error('Cross-chain adapter returned a mismatched protocol identity')
  }
  if (
    !quote.destinationNetworkId ||
    quote.destinationNetworkId === quote.networkId ||
    !adapter.supportedNetworkIds.has(quote.networkId) ||
    !adapter.supportedNetworkIds.has(quote.destinationNetworkId)
  ) {
    throw new Error('Cross-chain adapter returned a mismatched network route')
  }
  if (!/^0x[0-9a-f]{64}$/u.test(quote.preparedCommitment ?? '')) {
    throw new Error('Cross-chain adapter omitted its canonical prepared commitment')
  }
  if (
    !Number.isInteger(quote.providerFeeBasisPoints) ||
    quote.providerFeeBasisPoints < 0 ||
    quote.providerFeeBasisPoints > 10_000 ||
    !Number.isInteger(quote.effectiveSlippageBasisPoints) ||
    quote.effectiveSlippageBasisPoints < 0 ||
    quote.effectiveSlippageBasisPoints > 10_000
  ) {
    throw new Error('Cross-chain adapter returned invalid fee or slippage bounds')
  }
  if (
    !Number.isFinite(quote.estimatedDurationSeconds.minimum) ||
    !Number.isFinite(quote.estimatedDurationSeconds.maximum) ||
    quote.estimatedDurationSeconds.minimum < 0 ||
    quote.estimatedDurationSeconds.maximum <= 0 ||
    quote.estimatedDurationSeconds.maximum <
      quote.estimatedDurationSeconds.minimum
  ) {
    throw new Error('Cross-chain adapter returned an invalid duration estimate')
  }
  if (
    compareDecimal(quote.amountIn, '0') <= 0 ||
    compareDecimal(quote.amountOut, '0') <= 0 ||
    compareDecimal(quote.amountOutMinimum, '0') <= 0 ||
    compareDecimal(quote.amountOutMinimum, quote.amountOut) > 0
  ) {
    throw new Error('Cross-chain adapter returned invalid enforceable amounts')
  }
  const expiresAt = Date.parse(quote.expiresAt)
  if (!quote.id || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new Error('Cross-chain adapter returned an expired quote')
  }
}

export function crossChainPairKey(
  request: Pick<SwapQuoteRequest, 'fromAssetOptionId' | 'toAssetOptionId'>
): string {
  return `${request.fromAssetOptionId}->${request.toAssetOptionId}`
}

export interface CrossChainRouteCoordinatorOptions {
  readonly quoteTimeoutMs?: number
}

/**
 * Owns provider selection and quote ownership only. Protocol adapters retain
 * construction, validation, signing, persistence, and recovery responsibility.
 */
export class CrossChainRouteCoordinator {
  readonly #adapters: ReadonlyMap<
    CrossChainSwapProviderId,
    CrossChainRouteAdapter
  >
  readonly #quoteOwners = new Map<string, QuoteOwner>()
  readonly #quoteTimeoutMs: number

  constructor(
    adapters: readonly CrossChainRouteAdapter[],
    options: CrossChainRouteCoordinatorOptions = {}
  ) {
    const byId = new Map<CrossChainSwapProviderId, CrossChainRouteAdapter>()
    for (const adapter of adapters) {
      if (byId.has(adapter.providerId)) {
        throw new Error(`Duplicate cross-chain provider ${adapter.providerId}`)
      }
      byId.set(adapter.providerId, adapter)
    }
    this.#adapters = byId
    this.#quoteTimeoutMs =
      options.quoteTimeoutMs ?? DEFAULT_QUOTE_ROUND_TIMEOUT_MS
  }

  getCapabilities(): SwapCapabilities {
    const crossChainProvidersByPair: Record<string, SwapProviderId[]> = {}
    const crossChainProvidersByNetworkPair: Record<string, SwapProviderId[]> = {}
    const networks = new Set<SwapCapabilities['supportedNetworkIds'][number]>()
    const activeAdapters = [...this.#adapters.values()].filter(
      (adapter) => adapter.supportedPairs.size > 0
    )
    for (const adapter of activeAdapters) {
      for (const networkId of adapter.supportedNetworkIds) {
        networks.add(networkId)
      }
      for (const pair of adapter.supportedPairs) {
        ;(crossChainProvidersByPair[pair] ??= []).push(adapter.providerId)
      }
      for (const pair of adapter.supportedNetworkPairs ?? []) {
        ;(crossChainProvidersByNetworkPair[pair] ??= []).push(adapter.providerId)
      }
    }
    return {
      localSettingsConnected: true,
      quoteRoutingConnected: true,
      supportedNetworkIds: [...networks],
      supportedProviderIds: activeAdapters.map((adapter) => adapter.providerId),
      crossChainProvidersByPair,
      crossChainProvidersByNetworkPair
    }
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const pair = crossChainPairKey(request)
    const candidates = request.providerId
      ? this.#adapters.has(request.providerId as CrossChainSwapProviderId)
        ? [
            this.#adapters.get(
              request.providerId as CrossChainSwapProviderId
            )!
          ]
        : []
      : [...this.#adapters.values()]
    const eligibility = await Promise.all(
      candidates.map(async (adapter) => ({
        adapter,
        supported:
          adapter.supportedPairs.has(pair) ||
          (adapter.supportsPair
            ? await adapter.supportsPair(profile, request).catch(() => false)
            : false)
      }))
    )
    const eligible = eligibility.flatMap(({ adapter, supported }) =>
      supported ? [adapter] : []
    )
    if (eligible.length === 0) {
      throw new Error('No connected cross-chain provider supports this pair')
    }

    const results = await Promise.allSettled(
      eligible.map(async (adapter) => {
        const scoped = keyMaterial
          ? cloneSwapWalletKeyMaterial(keyMaterial)
          : undefined
        try {
          const quote = await withQuoteRoundTimeout(
            adapter.quote(profile, request, scoped),
            this.#quoteTimeoutMs,
            adapter.providerId
          )
          validateQuote(adapter, request, quote)
          return { adapter, quote }
        } finally {
          wipeSwapWalletKeyMaterial(scoped)
        }
      })
    )
    const settledAt = Date.now()
    const quotes = results.flatMap((result) =>
      result.status === 'fulfilled' &&
      Date.parse(result.value.quote.expiresAt) > settledAt
        ? [result.value]
        : []
    )
    if (quotes.length === 0) {
      const hadExpiredFulfilled = results.some(
        (result) => result.status === 'fulfilled'
      )
      if (hadExpiredFulfilled) {
        throw new Error('Cross-chain quote expired before route selection completed')
      }
      const firstFailure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      )
      if (firstFailure?.reason instanceof Error) throw firstFailure.reason
      throw new Error('No connected cross-chain route is currently available')
    }
    const fractionWidth = quotes.reduce(
      (maxWidth, entry) =>
        Math.max(
          maxWidth,
          decimalParts(entry.quote.amountOut, 'amount').fraction.length
        ),
      0
    )
    const scored = quotes.map((entry) => {
      const scaledOut = scaledDecimalValue(entry.quote.amountOut, fractionWidth)
      const penaltyBps = durationPenaltyBasisPoints(
        entry.quote.estimatedDurationSeconds.maximum
      )
      return {
        ...entry,
        isLong: isLongSwapRouteDuration(entry.quote.estimatedDurationSeconds)
          ? 1
          : 0,
        effectiveScore: scaledOut * (BASIS_POINTS_DENOMINATOR - penaltyBps),
        maxDuration: entry.quote.estimatedDurationSeconds.maximum,
        scaledOut
      }
    })
    scored.sort((left, right) => {
      if (left.isLong !== right.isLong) return left.isLong - right.isLong
      if (left.effectiveScore !== right.effectiveScore) {
        return right.effectiveScore > left.effectiveScore ? 1 : -1
      }
      if (left.maxDuration !== right.maxDuration) {
        return left.maxDuration - right.maxDuration
      }
      if (left.scaledOut !== right.scaledOut) {
        return right.scaledOut > left.scaledOut ? 1 : -1
      }
      return left.adapter.providerId.localeCompare(right.adapter.providerId)
    })
    const { adapter, quote } = scored[0]
    if (this.#quoteOwners.has(quote.id)) {
      throw new Error('Cross-chain adapter returned a duplicate quote identifier')
    }
    this.#quoteOwners.set(quote.id, {
      providerId: adapter.providerId,
      expiresAt: Date.parse(quote.expiresAt)
    })
    return quote
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult> {
    this.#pruneQuotes()
    const owner = this.#quoteOwners.get(quoteId)
    this.#quoteOwners.delete(quoteId)
    const adapter = owner ? this.#adapters.get(owner.providerId) : undefined
    if (!adapter) {
      seed.fill(0)
      entropy?.fill(0)
      return Promise.reject(new Error('The quote expired; request a fresh quote'))
    }
    try {
      return await adapter.execute(profile, seed, quoteId, entropy)
    } finally {
      seed.fill(0)
      entropy?.fill(0)
    }
  }

  async getHistory(
    profile: WalletPublicProfile,
    seed?: Buffer
  ): Promise<SwapHistoryItem[]> {
    try {
      const histories = await Promise.all(
        [...this.#adapters.values()].map(async (adapter) => {
          const scopedSeed = seed ? Buffer.from(seed) : undefined
          try {
            return await adapter.getHistory(profile, scopedSeed)
          } finally {
            scopedSeed?.fill(0)
          }
        })
      )
      const unique = new Map<string, SwapHistoryItem>()
      for (const item of histories.flat()) {
        const existing = unique.get(item.id)
        if (!existing || Date.parse(item.timestamp) > Date.parse(existing.timestamp)) {
          unique.set(item.id, item)
        }
      }
      return [...unique.values()].sort(
        (left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp)
      )
    } finally {
      seed?.fill(0)
    }
  }

  dispose(): void {
    this.#quoteOwners.clear()
    for (const adapter of this.#adapters.values()) adapter.dispose()
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [quoteId, owner] of this.#quoteOwners) {
      if (!Number.isFinite(owner.expiresAt) || owner.expiresAt <= now) {
        this.#quoteOwners.delete(quoteId)
      }
    }
  }
}
