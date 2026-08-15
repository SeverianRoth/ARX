import type {
  CrossChainSwapProviderId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import {
  crossChainPairKey,
  type CrossChainRouteAdapter
} from './crossChainRouteCoordinator'
import type { SwapWalletKeyMaterial } from './swapWalletAccess'

/**
 * Joins platform-specific implementations of one protocol identity without
 * pretending they are separate providers in the renderer.
 */
export class CompositeCrossChainRouteAdapter
  implements CrossChainRouteAdapter
{
  readonly providerId: CrossChainSwapProviderId
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkPairs: ReadonlySet<string>
  readonly #delegates: readonly CrossChainRouteAdapter[]
  readonly #quoteOwners = new Map<string, CrossChainRouteAdapter>()

  constructor(
    providerId: CrossChainSwapProviderId,
    delegates: readonly CrossChainRouteAdapter[]
  ) {
    if (
      delegates.length === 0 ||
      delegates.some((delegate) => delegate.providerId !== providerId)
    ) {
      throw new Error('Composite cross-chain routes require one provider identity')
    }
    this.providerId = providerId
    this.#delegates = delegates
    this.supportedNetworkIds = new Set(
      delegates.flatMap((delegate) => [...delegate.supportedNetworkIds])
    )
    this.supportedPairs = new Set(
      delegates.flatMap((delegate) => [...delegate.supportedPairs])
    )
    this.supportedNetworkPairs = new Set(
      delegates.flatMap((delegate) => [...(delegate.supportedNetworkPairs ?? [])])
    )
  }

  async supportsPair(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<boolean> {
    const pair = crossChainPairKey(request)
    const results = await Promise.all(
      this.#delegates.map((delegate) =>
        delegate.supportedPairs.has(pair)
          ? Promise.resolve(true)
          : delegate.supportsPair
            ? delegate.supportsPair(profile, request).catch(() => false)
            : Promise.resolve(false)
      )
    )
    return results.some(Boolean)
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    const pair = crossChainPairKey(request)
    const admitted = await Promise.all(
      this.#delegates.map(async (delegate) => ({
        delegate,
        supported:
          delegate.supportedPairs.has(pair) ||
          (delegate.supportsPair
            ? await delegate.supportsPair(profile, request).catch(() => false)
            : false)
      }))
    )
    const candidates = admitted.flatMap(({ delegate, supported }) =>
      supported ? [delegate] : []
    )
    if (candidates.length !== 1) {
      throw new Error(
        candidates.length === 0
          ? `${this.providerId} does not support this route`
          : `${this.providerId} has overlapping platform implementations`
      )
    }
    const quote = await candidates[0].quote(profile, request, keyMaterial)
    if (quote.providerId !== this.providerId) {
      throw new Error('Composite delegate returned the wrong provider identity')
    }
    this.#quoteOwners.set(quote.id, candidates[0])
    return quote
  }

  execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult> {
    const delegate = this.#quoteOwners.get(quoteId)
    this.#quoteOwners.delete(quoteId)
    if (!delegate) {
      seed.fill(0)
      entropy?.fill(0)
      return Promise.reject(new Error('The quote expired; request a fresh quote'))
    }
    return delegate.execute(profile, seed, quoteId, entropy)
  }

  async getHistory(
    profile: WalletPublicProfile,
    seed?: Buffer
  ): Promise<SwapHistoryItem[]> {
    try {
      const histories = await Promise.all(
        this.#delegates.map((delegate) =>
          seed
            ? delegate.getHistory(profile, Buffer.from(seed))
            : delegate.getHistory(profile)
        )
      )
      const unique = new Map<string, SwapHistoryItem>()
      for (const item of histories.flat()) unique.set(item.id, item)
      return [...unique.values()]
    } finally {
      seed?.fill(0)
    }
  }

  dispose(): void {
    this.#quoteOwners.clear()
    for (const delegate of this.#delegates) delegate.dispose()
  }
}
