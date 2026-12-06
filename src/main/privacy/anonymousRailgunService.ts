import { join } from 'node:path'

import type { ARXProxyEndpoint } from '../../shared/proxy'
import type {
  AnonymousPrivateAsset,
  AnonymousRailgunHistoryItem,
  WithdrawalActivityReport
} from '../../shared/privacy'
import type { ProxyService } from '../network/proxyService'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { WalletEngine } from '../wallet/engine'
import {
  emptyAnonymousRailgunStatus,
  RAILGUN_ETHEREUM_RPC_URLS,
  RAILGUN_PRODUCTION_POI_URL,
  type AnonymousRailgunStatus,
  type RailgunBroadcastPrivateTransactionRequest,
  type RailgunBroadcastPrivateTransactionResult,
  type RailgunPreparePrivateSwapRequest,
  type RailgunPreparePrivateTransferRequest,
  type RailgunPrepareShieldRequest,
  type RailgunPrepareUnshieldRequest,
  type RailgunPreparedPrivateTransaction,
  type RailgunPreparedShield,
  type RailgunPrivateSwapAmounts,
  type RailgunPrivateSwapAmountsRequest,
  type RailgunPrivateSwapEstimate,
  type RailgunPrivateSwapEstimateRequest,
  type RailgunPrivateTransferEstimate,
  type RailgunPrivateTransferEstimateRequest,
  type RailgunRelayAdaptReceiptRequest,
  type RailgunRelayAdaptReceiptResult,
  type RailgunUnshieldAmounts,
  type RailgunUnshieldAmountsRequest,
  type RailgunUnshieldCostEstimate,
  type RailgunUnshieldCostEstimateRequest,
  type RailgunUnshieldEstimate,
  type RailgunUnshieldEstimateRequest
} from './railgunProtocol'
import { RailgunShieldValidator } from './railgunShieldValidator'
import type { RailgunPrivateSwapRoutePlan } from './railgunPrivateSwap'
import { RailgunPrivateTransactionValidator } from './railgunPrivateTransactionValidator'
import {
  RailgunWithdrawalActivityScanner,
  RailgunWithdrawalActivityStore
} from './railgunWithdrawalActivity'
import { RailgunWorkerClient } from './railgunWorkerClient'

const RAILGUN_STATUS_START_SETTLE_MS = 100
export const RAILGUN_START_RETRY_COOLDOWN_MS = 60_000

function endpointIdentity(endpoint: ARXProxyEndpoint): string {
  return `${endpoint.protocol}:${endpoint.host}:${endpoint.port}`
}

export class AnonymousRailgunService {
  readonly #anonymousEngine: WalletEngine
  readonly #proxyService: ProxyService
  readonly #runtimeDirectory: string
  readonly #railgunDirectory: string
  readonly #workerEntryPath: string
  readonly #workerClientFactory: typeof RailgunWorkerClient
  readonly #unregisterSessionDisposer: () => void
  readonly #unregisterProxyRouteChange: () => void
  #client: RailgunWorkerClient | undefined
  #clientIdentity: string | undefined
  #clientEndpointIdentity: string | undefined
  #status = emptyAnonymousRailgunStatus()
  #startPromise: Promise<void> | undefined
  #retryIdentity: string | undefined
  #retryNotBefore = 0
  #validatorPromise: Promise<RailgunShieldValidator> | undefined
  #privateValidatorPromise:
    | Promise<RailgunPrivateTransactionValidator>
    | undefined
  #withdrawalScannerPromise:
    | Promise<RailgunWithdrawalActivityScanner>
    | undefined

  constructor(options: {
    readonly anonymousEngine: WalletEngine
    readonly proxyService: ProxyService
    readonly runtimeDirectory: string
    readonly anonymousDataDirectory: string
    readonly workerEntryPath: string
    readonly workerClientFactory?: typeof RailgunWorkerClient
  }) {
    this.#anonymousEngine = options.anonymousEngine
    this.#proxyService = options.proxyService
    this.#runtimeDirectory = options.runtimeDirectory
    this.#railgunDirectory = join(options.anonymousDataDirectory, 'railgun')
    this.#workerEntryPath = options.workerEntryPath
    this.#workerClientFactory =
      options.workerClientFactory ?? RailgunWorkerClient
    this.#unregisterSessionDisposer =
      this.#anonymousEngine.registerSessionDisposer(() => this.stop())
    this.#unregisterProxyRouteChange =
      this.#proxyService.onRouteChange?.((proxyStatus) => {
        if (!this.#client && !this.#startPromise) return
        const nextEndpoint =
          proxyStatus.ready && proxyStatus.endpoint
            ? endpointIdentity(proxyStatus.endpoint)
            : undefined
        if (!nextEndpoint || nextEndpoint !== this.#clientEndpointIdentity) {
          void this.stop().catch(() => undefined)
        }
      }) ?? (() => undefined)
  }

  async getStatus(): Promise<AnonymousRailgunStatus> {
    const wallet = await this.#anonymousEngine.getStatus()
    if (!wallet.unlocked || !wallet.profile) {
      await this.stop()
      return structuredClone(this.#status)
    }
    try {
      const starting = this.ensureStarted()
      await Promise.race([
        starting.catch(() => undefined),
        new Promise<void>((resolve) =>
          setTimeout(resolve, RAILGUN_STATUS_START_SETTLE_MS)
        )
      ])
    } catch {
      // The worker status preserves the fail-closed reason for the UI.
    }
    return structuredClone(this.#status)
  }

  async ensureStarted(forceRetry = false): Promise<void> {
    const wallet = await this.#anonymousEngine.getStatus()
    if (!wallet.unlocked || !wallet.profile) {
      throw new Error('Unlock Anonymous before starting its private balance')
    }
    const proxy = this.#proxyService.getStatus()
    if (!proxy.ready || !proxy.endpoint) {
      throw new Error('Verify the SOCKS5 proxy before starting Anonymous')
    }
    const privacyProfileId = this.#anonymousEngine.getPrivacyProfileId()
    const identity = `${privacyProfileId}:${endpointIdentity(proxy.endpoint)}`
    if (this.#startPromise) return this.#startPromise
    if (this.#client && !this.#client.isUsable) {
      const failedClient = this.#client
      this.#client = undefined
      this.#clientIdentity = undefined
      this.#clientEndpointIdentity = undefined
      await failedClient.dispose().catch(() => undefined)
    }
    if (
      this.#client &&
      this.#clientIdentity === identity &&
      this.#status.initialized
    ) {
      return
    }
    if (
      !forceRetry &&
      this.#retryIdentity === identity &&
      Date.now() < this.#retryNotBefore
    ) {
      throw new Error(
        this.#status.error ??
          'Anonymous RAILGUN initialization is cooling down before retry'
      )
    }
    this.#startPromise = this.#start(
      identity,
      privacyProfileId,
      proxy.endpoint
    )
    try {
      await this.#startPromise
      this.#retryIdentity = undefined
      this.#retryNotBefore = 0
    } catch (error) {
      this.#retryIdentity = identity
      this.#retryNotBefore = Date.now() + RAILGUN_START_RETRY_COOLDOWN_MS
      throw error
    } finally {
      this.#startPromise = undefined
    }
  }

  async getShieldSignatureMessage(): Promise<string> {
    const message = await this.#withClient((client) =>
      client.getShieldSignatureMessage()
    )
    const validator = await this.#getShieldValidator()
    validator.assertShieldSignatureMessage(message)
    return message
  }

  refreshBalances(): Promise<AnonymousRailgunStatus> {
    return this.#withClient((client) => client.refreshBalances(), true)
  }

  getPrivateHistory(): Promise<readonly AnonymousRailgunHistoryItem[]> {
    return this.#withClient((client) => client.getPrivateHistory())
  }

  async getWithdrawalActivity(
    asset: AnonymousPrivateAsset = '0zk-usdt'
  ): Promise<WithdrawalActivityReport | undefined> {
    const wallet = await this.#anonymousEngine.getStatus()
    if (!wallet.unlocked || !wallet.profile) {
      throw new Error('Unlock Anonymous to read withdrawal activity')
    }
    const store = new RailgunWithdrawalActivityStore(
      this.#railgunDirectory,
      this.#anonymousEngine.getPrivacyProfileId(),
      asset
    )
    const entropy = this.#anonymousEngine.getPrivacySessionEntropy()
    try {
      return await store.load(entropy)
    } finally {
      entropy.fill(0)
    }
  }

  async scanWithdrawalActivity(input: {
    readonly asset?: AnonymousPrivateAsset
    readonly selectedNoteEligibilityBlocks: readonly number[]
    readonly ownTransactionHashes?: readonly string[]
  }): Promise<WithdrawalActivityReport> {
    if (
      input.selectedNoteEligibilityBlocks.length === 0 ||
      input.selectedNoteEligibilityBlocks.some(
        (block) => !Number.isSafeInteger(block) || block < 0
      )
    ) {
      throw new Error('Selected-note eligibility blocks are invalid')
    }
    const wallet = await this.#anonymousEngine.getStatus()
    if (!wallet.unlocked || !wallet.profile) {
      throw new Error('Unlock Anonymous to scan withdrawal activity')
    }
    const scanner = await this.#getWithdrawalScanner()
    const report = await scanner.scan({
      asset: input.asset ?? '0zk-usdt',
      selectedNotes: input.selectedNoteEligibilityBlocks.map(
        (eligibilityBlock) => ({ eligibilityBlock })
      ),
      ownTransactionHashes: input.ownTransactionHashes
    })
    const store = new RailgunWithdrawalActivityStore(
      this.#railgunDirectory,
      this.#anonymousEngine.getPrivacyProfileId(),
      input.asset ?? '0zk-usdt'
    )
    const entropy = this.#anonymousEngine.getPrivacySessionEntropy()
    try {
      await store.save(entropy, report)
    } finally {
      entropy.fill(0)
    }
    return report
  }

  async prepareShield(
    request: RailgunPrepareShieldRequest
  ): Promise<RailgunPreparedShield> {
    const prepared = await this.#withClient((client) =>
      client.prepareShield(request)
    )
    const current = this.#status
    if (!current.railgunAddress) {
      throw new Error('Anonymous 0zk address is unavailable')
    }
    const validator = await this.#getShieldValidator()
    await validator.validate(prepared, {
      amountAtomic: request.amountAtomic,
      asset: request.asset ?? '0zk-usdt',
      railgunAddress: current.railgunAddress,
      shieldPrivateKey: request.shieldPrivateKey
    })
    return prepared
  }

  async validatePreparedShield(
    prepared: RailgunPreparedShield,
    request: RailgunPrepareShieldRequest
  ): Promise<void> {
    const current = this.#status
    if (!current.railgunAddress) {
      throw new Error('Anonymous 0zk address is unavailable')
    }
    const validator = await this.#getShieldValidator()
    await validator.validate(prepared, {
      amountAtomic: request.amountAtomic,
      asset: request.asset ?? '0zk-usdt',
      railgunAddress: current.railgunAddress,
      shieldPrivateKey: request.shieldPrivateKey
    })
  }

  getPrivateSwapAmounts(
    request: RailgunPrivateSwapAmountsRequest
  ): Promise<RailgunPrivateSwapAmounts> {
    return this.#withClient((client) => client.getPrivateSwapAmounts(request))
  }

  estimatePrivateSwap(
    request: RailgunPrivateSwapEstimateRequest
  ): Promise<RailgunPrivateSwapEstimate> {
    return this.#withClient((client) => client.estimatePrivateSwap(request))
  }

  estimatePrivateTransfer(
    request: RailgunPrivateTransferEstimateRequest
  ): Promise<RailgunPrivateTransferEstimate> {
    return this.#withClient((client) => client.estimatePrivateTransfer(request))
  }

  async preparePrivateTransfer(
    request: RailgunPreparePrivateTransferRequest
  ): Promise<RailgunPreparedPrivateTransaction> {
    const prepared = await this.#withClient((client) =>
      client.preparePrivateTransfer(request)
    )
    const validator = await this.#getPrivateTransactionValidator()
    validator.validatePrivateTransfer(prepared, request.estimate)
    return prepared
  }

  async preparePrivateSwap(
    request: RailgunPreparePrivateSwapRequest,
    plan: RailgunPrivateSwapRoutePlan
  ): Promise<RailgunPreparedPrivateTransaction> {
    const prepared = await this.#withClient((client) =>
      client.preparePrivateSwap(request)
    )
    const validator = await this.#getPrivateTransactionValidator()
    validator.validatePrivateSwap(prepared, plan)
    return prepared
  }

  estimateUnshield(
    request: RailgunUnshieldEstimateRequest
  ): Promise<RailgunUnshieldEstimate> {
    return this.#withClient((client) => client.estimateUnshield(request))
  }

  getUnshieldAmounts(
    request: RailgunUnshieldAmountsRequest
  ): Promise<RailgunUnshieldAmounts> {
    return this.#withClient((client) => client.getUnshieldAmounts(request))
  }

  estimateUnshieldCost(
    request: RailgunUnshieldCostEstimateRequest
  ): Promise<RailgunUnshieldCostEstimate> {
    return this.#withClient((client) => client.estimateUnshieldCost(request))
  }

  async prepareUnshield(
    request: RailgunPrepareUnshieldRequest
  ): Promise<RailgunPreparedPrivateTransaction> {
    const prepared = await this.#withClient((client) =>
      client.prepareUnshield(request)
    )
    const validator = await this.#getPrivateTransactionValidator()
    validator.validateUnshield(prepared, request.estimate)
    return prepared
  }

  async broadcastPrivateTransaction(
    request: RailgunBroadcastPrivateTransactionRequest,
    review:
      | { readonly kind: 'private-swap'; readonly plan: RailgunPrivateSwapRoutePlan }
      | {
          readonly kind: 'private-transfer'
          readonly estimate: RailgunPrivateTransferEstimate
        }
      | { readonly kind: 'unshield'; readonly estimate: RailgunUnshieldEstimate }
  ): Promise<RailgunBroadcastPrivateTransactionResult> {
    const validator = await this.#getPrivateTransactionValidator()
    if (review.kind === 'private-swap') {
      validator.validatePrivateSwap(request.prepared, review.plan)
    } else if (review.kind === 'private-transfer') {
      validator.validatePrivateTransfer(request.prepared, review.estimate)
    } else {
      validator.validateUnshield(request.prepared, review.estimate)
    }
    return this.#withClient((client) =>
      client.broadcastPrivateTransaction(request)
    )
  }

  validateRelayAdaptReceipt(
    request: RailgunRelayAdaptReceiptRequest
  ): Promise<RailgunRelayAdaptReceiptResult> {
    return this.#withClient((client) =>
      client.validateRelayAdaptReceipt(request)
    )
  }

  async stop(): Promise<void> {
    const client = this.#client
    this.#client = undefined
    this.#clientIdentity = undefined
    this.#clientEndpointIdentity = undefined
    if (client) {
      // The official Waku client owns process-static polling loops which its
      // stop method does not cancel. Terminate the isolated worker so a later
      // unlock starts with one clean SDK/Waku singleton set instead of stacking
      // stale pollers and reconnect races.
      await client.dispose()
    }
    this.#retryIdentity = undefined
    this.#retryNotBefore = 0
    this.#status = emptyAnonymousRailgunStatus()
  }

  async dispose(): Promise<void> {
    this.#unregisterProxyRouteChange()
    this.#unregisterSessionDisposer()
    const client = this.#client
    this.#client = undefined
    this.#clientIdentity = undefined
    this.#clientEndpointIdentity = undefined
    this.#retryIdentity = undefined
    this.#retryNotBefore = 0
    if (client) await client.dispose()
    this.#status = emptyAnonymousRailgunStatus()
  }

  #getShieldValidator(): Promise<RailgunShieldValidator> {
    if (!this.#validatorPromise) {
      const pending = RailgunShieldValidator.create(
        this.#runtimeDirectory
      ).catch((error: unknown) => {
        if (this.#validatorPromise === pending) {
          this.#validatorPromise = undefined
        }
        throw error
      })
      this.#validatorPromise = pending
    }
    return this.#validatorPromise
  }

  #getPrivateTransactionValidator(): Promise<RailgunPrivateTransactionValidator> {
    if (!this.#privateValidatorPromise) {
      const pending = RailgunPrivateTransactionValidator.create(
        this.#runtimeDirectory
      ).catch((error: unknown) => {
        if (this.#privateValidatorPromise === pending) {
          this.#privateValidatorPromise = undefined
        }
        throw error
      })
      this.#privateValidatorPromise = pending
    }
    return this.#privateValidatorPromise
  }

  #getWithdrawalScanner(): Promise<RailgunWithdrawalActivityScanner> {
    if (!this.#withdrawalScannerPromise) {
      const pending = RailgunWithdrawalActivityScanner.create({
        runtimeDirectory: this.#runtimeDirectory,
        transport: this.#proxyService,
        network: EVM_NETWORKS.ethereum
      }).catch((error: unknown) => {
        if (this.#withdrawalScannerPromise === pending) {
          this.#withdrawalScannerPromise = undefined
        }
        throw error
      })
      this.#withdrawalScannerPromise = pending
    }
    return this.#withdrawalScannerPromise
  }

  async #start(
    identity: string,
    profileId: string,
    proxyEndpoint: ARXProxyEndpoint
  ): Promise<void> {
    await this.stop()
    const rpcUrls = RAILGUN_ETHEREUM_RPC_URLS
    const client =
      this.#client ??
      new this.#workerClientFactory({
        transport: this.#proxyService,
        rpcUrls,
        workerEntryPath: this.#workerEntryPath,
        onStatus: (status) => {
          if (this.#client === client) this.#status = structuredClone(status)
        }
      })
    this.#client = client
    this.#clientIdentity = identity
    this.#clientEndpointIdentity = endpointIdentity(proxyEndpoint)
    const entropy = this.#anonymousEngine.getPrivacySessionEntropy()
    try {
      this.#status = await client.initialize({
        runtimeDirectory: this.#runtimeDirectory,
        railgunDirectory: this.#railgunDirectory,
        profileId,
        entropy,
        rpcUrls,
        proxyEndpoint,
        poiNodeUrl: RAILGUN_PRODUCTION_POI_URL,
        recoveryValidation: false
      })
    } catch (error) {
      const failedStatus = structuredClone(this.#status)
      if (this.#client === client && !client.isUsable) {
        this.#client = undefined
        this.#clientIdentity = undefined
        this.#clientEndpointIdentity = undefined
        await client.dispose()
      }
      this.#status = failedStatus
      throw error
    } finally {
      entropy.fill(0)
    }
  }

  async #withClient<T>(
    operation: (client: RailgunWorkerClient) => Promise<T>,
    forceRetry = false
  ): Promise<T> {
    await this.ensureStarted(forceRetry)
    const client = this.#client
    if (!client) throw new Error('Anonymous RAILGUN worker is unavailable')
    try {
      return await operation(client)
    } catch (error) {
      if (!client.isUsable && this.#client === client) {
        this.#client = undefined
        this.#clientIdentity = undefined
        this.#clientEndpointIdentity = undefined
        await client.dispose().catch(() => undefined)
      }
      throw error
    }
  }
}
