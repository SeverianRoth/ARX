import type {
  EvmWalletNetworkId,
  SwapCapabilities,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { installAxiosNetworkTransport } from '../network/axiosTransport'
import { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { TransactionService } from '../wallet/transactions'
import { createDirectEvmSwapServices } from './directEvmSwapServices'
import { CrossChainRouteCoordinator } from './crossChainRouteCoordinator'
import { resolveEvmSwapAsset } from './evmSwapConfig'
import type { EthereumSwapService } from './ethereumSwapService'
import { getSolanaSwapAsset } from './solanaSwapConfig'
import { SolanaSwapService } from './solanaSwapService'
import { StargateV2EvmRouteAdapter } from './stargateV2EvmRouteAdapter'
import { createThorchainRouteAdapter } from './thorchainRouteAdapters'
import { createMayanAutomaticRouteAdapters } from './mayanAutomaticRouteAdapters'
import { createMayachainRouteAdapter } from './mayachainRouteAdapters'
import { createWormholeWttRouteAdapter } from './wormholeWttRouteAdapters'
import { WormholeRouteService } from './wormholeRouteService'
import type { SwapWalletKeyMaterial } from './swapWalletAccess'

export interface WalletSwapService {
  getCapabilities(): SwapCapabilities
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
    profile?: WalletPublicProfile,
    seed?: Buffer
  ): Promise<SwapHistoryItem[]>
  reconcileDirectEvmSwap?(
    profile: WalletPublicProfile,
    seed: Buffer,
    networkId: EvmWalletNetworkId,
    operationId: string
  ): Promise<DirectEvmSwapRecovery>
  resumeSession?(): void
  dispose(): void
}

export type DirectEvmSwapRecovery =
  | { readonly status: 'none' }
  | { readonly status: 'pending'; readonly transactionHash?: string }
  | { readonly status: 'confirmed'; readonly history: SwapHistoryItem }
  | { readonly status: 'failed'; readonly transactionHash?: string }

export class SwapService implements WalletSwapService {
  readonly #store: PublicStateStore
  readonly #directEvm: ReadonlyMap<EvmWalletNetworkId, EthereumSwapService>
  readonly #solana: SolanaSwapService
  readonly #wormhole: WormholeRouteService
  readonly #crossChain: CrossChainRouteCoordinator
  readonly #quoteLanes = new Map<
    string,
    {
      lane:
        | EvmWalletNetworkId
        | 'solana-direct'
        | 'cross-chain'
      expiresAt: number
    }
  >()
  readonly #historyRecoveries = new Map<string, Promise<void>>()
  readonly #activeRecoverySecrets = new Set<Buffer>()
  #disposed = false
  #sessionGeneration = 0

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    evmTransactions = new EvmTransactionCoordinator(),
    transactionService?: TransactionService
  ) {
    this.#store = store
    installAxiosNetworkTransport(transport)
    this.#directEvm = createDirectEvmSwapServices(
      transport,
      store,
      evmTransactions
    )
    this.#solana = new SolanaSwapService(transport, store)
    this.#wormhole = new WormholeRouteService(transport, store)
    this.#crossChain = new CrossChainRouteCoordinator([
      ...createMayanAutomaticRouteAdapters(
        transport,
        store,
        evmTransactions,
        transactionService
      ),
      createWormholeWttRouteAdapter(transport, store, evmTransactions),
      new StargateV2EvmRouteAdapter(transport, store, evmTransactions),
      createThorchainRouteAdapter(
        transport,
        store,
        evmTransactions,
        transactionService
      ),
      createMayachainRouteAdapter(
        transport,
        store,
        evmTransactions,
        transactionService
      )
    ])
  }

  getCapabilities(): SwapCapabilities {
    const direct = [...this.#directEvm.values()].map((service) =>
      service.getCapabilities()
    )
    const solana = this.#solana.getCapabilities()
    const crossChain = this.#crossChain.getCapabilities()
    const capabilities = [...direct, solana, crossChain]
    const providersByNetwork: NonNullable<SwapCapabilities['providersByNetwork']> = {}
    for (const capability of capabilities) {
      const declaredProviders = capability.providersByNetwork
        ? Object.entries(capability.providersByNetwork)
        : capability.crossChainProvidersByPair
          ? []
          : capability.supportedNetworkIds.map((networkId) => [
              networkId,
              capability.supportedProviderIds
            ] as const)
      for (const [networkId, providerIds] of declaredProviders) {
        providersByNetwork[networkId as keyof typeof providersByNetwork] = [
          ...new Set([
            ...(providersByNetwork[
              networkId as keyof typeof providersByNetwork
            ] ?? []),
            ...(providerIds ?? [])
          ])
        ]
      }
    }
    return {
      localSettingsConnected: true,
      quoteRoutingConnected: capabilities.every(
        (capability) => capability.quoteRoutingConnected
      ),
      supportedNetworkIds: [
        ...new Set([
          ...capabilities.flatMap(
            (capability) => capability.supportedNetworkIds
          )
        ])
      ],
      supportedProviderIds: [
        ...new Set([
          ...capabilities.flatMap(
            (capability) => capability.supportedProviderIds
          )
        ])
      ],
      providersByNetwork,
      crossChainProvidersByPair: Object.fromEntries(
        Object.entries(crossChain.crossChainProvidersByPair ?? {}).map(([pair, providers]) => [
          pair,
          [...new Set(providers)]
        ])
      ),
      crossChainProvidersByNetworkPair: Object.fromEntries(
        Object.entries(crossChain.crossChainProvidersByNetworkPair ?? {}).map(
          ([pair, providers]) => [pair, [...new Set(providers)]]
        )
      )
    }
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuoteLanes()
    const needsCatalog =
      request.fromAssetOptionId.startsWith('custom-') ||
      request.toAssetOptionId.startsWith('custom-')
    const catalog = needsCatalog
      ? await this.#store.getAssetCatalog(profile.id)
      : undefined
    const fromEvmAsset = resolveEvmSwapAsset(
      request.fromAssetOptionId,
      catalog
    )
    const toEvmAsset = resolveEvmSwapAsset(
      request.toAssetOptionId,
      catalog
    )
    const fromSolanaAsset = getSolanaSwapAsset(request.fromAssetOptionId)
    const toSolanaAsset = getSolanaSwapAsset(request.toAssetOptionId)
    const directNetworkId =
      fromEvmAsset &&
      toEvmAsset &&
      fromEvmAsset.networkId === toEvmAsset.networkId
        ? fromEvmAsset.networkId
        : undefined
    const lane = directNetworkId
        ? directNetworkId
        : fromSolanaAsset && toSolanaAsset
          ? 'solana-direct'
          : 'cross-chain'
    if (!lane) {
      throw new Error('No connected provider supports this asset pair')
    }
    if (
      request.routeCommitment &&
      (lane === 'cross-chain' || lane === 'solana-direct')
    ) {
      throw new Error('Reviewed route selection requires a direct EVM swap')
    }
    const directService =
      lane !== 'cross-chain' &&
      lane !== 'solana-direct'
        ? this.#directEvm.get(lane)
        : undefined
    if (
      lane !== 'cross-chain' &&
      lane !== 'solana-direct' &&
      !directService
    ) {
      throw new Error(`Direct swaps are unavailable on ${lane}`)
    }
    const quote =
      lane === 'cross-chain'
          ? await this.#crossChain.quote(profile, request, keyMaterial)
          : lane === 'solana-direct'
            ? await this.#solana.quote(profile, request)
            : await directService!.quote(profile, request)
    this.#quoteLanes.set(quote.id, {
      lane,
      expiresAt: Date.parse(quote.expiresAt)
    })
    return quote
  }

  execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult> {
    this.#pruneQuoteLanes()
    const quoteLane = this.#quoteLanes.get(quoteId)
    this.#quoteLanes.delete(quoteId)
    if (!quoteLane) {
      seed.fill(0)
      entropy?.fill(0)
      return Promise.reject(
        new Error('The quote expired; request a fresh quote')
      )
    }
    if (quoteLane.lane === 'cross-chain') {
      return this.#crossChain.execute(profile, seed, quoteId, entropy)
    }
    if (quoteLane.lane === 'solana-direct') {
      entropy?.fill(0)
      return this.#solana.execute(profile, seed, quoteId)
    }
    const directService = this.#directEvm.get(quoteLane.lane)
    if (!directService) {
      seed.fill(0)
      entropy?.fill(0)
      return Promise.reject(new Error('The direct swap runtime is unavailable'))
    }
    entropy?.fill(0)
    return directService.execute(profile, seed, quoteId)
  }

  async getHistory(
    profile?: WalletPublicProfile,
    seed?: Buffer
  ): Promise<SwapHistoryItem[]> {
    try {
      if (profile) {
        for (const [networkId, service] of this.#directEvm) {
          this.#scheduleHistoryRecovery(`${profile.id}:evm:${networkId}`, () =>
            service.getHistory(profile)
          )
        }
        this.#scheduleHistoryRecovery(`${profile.id}:solana`, () =>
          this.#solana.getHistory(profile)
        )
        this.#scheduleHistoryRecovery(`${profile.id}:legacy-wormhole`, () =>
          this.#wormhole.getHistory(profile)
        )
        const recoverySeed = seed ? Buffer.from(seed) : undefined
        this.#scheduleHistoryRecovery(
          `${profile.id}:cross-chain`,
          () => this.#crossChain.getHistory(profile, recoverySeed),
          recoverySeed
        )
      }
      // History is durable local state. Never make this read wait for RPC
      // recovery, native-wallet synchronization, or destination post-processing.
      // The scheduled lanes update the same store and the renderer's next poll
      // observes their progress.
      return await this.#store.getSwapHistory()
    } finally {
      seed?.fill(0)
    }
  }

  reconcileDirectEvmSwap(
    profile: WalletPublicProfile,
    seed: Buffer,
    networkId: EvmWalletNetworkId,
    operationId: string
  ): Promise<DirectEvmSwapRecovery> {
    const service = this.#directEvm.get(networkId)
    if (!service) {
      seed.fill(0)
      return Promise.reject(new Error('The direct swap runtime is unavailable'))
    }
    return service.reconcileExecution(profile, seed, operationId)
  }

  resumeSession(): void {
    this.#disposed = false
  }

  dispose(): void {
    this.#sessionGeneration++
    this.#disposed = true
    for (const secret of this.#activeRecoverySecrets) {
      secret.fill(0)
    }
    this.#activeRecoverySecrets.clear()
    this.#quoteLanes.clear()
    for (const service of this.#directEvm.values()) service.dispose()
    this.#solana.dispose()
    this.#wormhole.dispose()
    this.#crossChain.dispose()
  }

  #scheduleHistoryRecovery(
    lane: string,
    recover: () => Promise<unknown>,
    sensitive?: Buffer
  ): void {
    if (this.#disposed || this.#historyRecoveries.has(lane)) {
      sensitive?.fill(0)
      return
    }
    if (sensitive) {
      this.#activeRecoverySecrets.add(sensitive)
    }
    const generation = this.#sessionGeneration
    let task: Promise<void>
    task = Promise.resolve()
      .then(() => generation === this.#sessionGeneration ? recover() : undefined)
      .then(() => undefined)
      .catch((error: unknown) => {
        const diagnostic =
          error instanceof Error
            ? error.message.replaceAll(/\s+/gu, ' ').trim().slice(0, 240)
            : 'unknown recovery error'
        console.error(`[swap:recovery:${lane}] ${diagnostic}`)
      })
      .finally(() => {
        if (sensitive) {
          sensitive.fill(0)
          this.#activeRecoverySecrets.delete(sensitive)
        }
        if (this.#historyRecoveries.get(lane) === task) {
          this.#historyRecoveries.delete(lane)
        }
      })
    this.#historyRecoveries.set(lane, task)
  }

  #pruneQuoteLanes(): void {
    const now = Date.now()
    for (const [quoteId, quoteLane] of this.#quoteLanes) {
      if (!Number.isFinite(quoteLane.expiresAt) || quoteLane.expiresAt <= now) {
        this.#quoteLanes.delete(quoteId)
      }
    }
  }
}
