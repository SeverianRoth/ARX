import { assertAgentFundingOperation, assertAgentFundingPreview } from './agentFundingPolicy'
import { join } from 'node:path'

import { parseUnits } from 'ethers'

import type {
  AnonymousFundingOperation,
  AnonymousFundingPreview,
  AnonymousFundingSourceAsset,
  AnonymousFundingSourceProfile,
  AnonymousFundingStage
} from '../../shared/privacy'
import type { SwapQuote } from '../../shared/wallet'
import type { WalletEngine } from '../wallet/engine'
import { isRetryableEvmProviderError } from '../wallet/evmRpc'
import { calculateDirectEvmRouteCommitment } from '../swap/ethereumSwapUtils'
import { AnonymousFundingJournal } from './anonymousFundingJournal'
import { AnonymousFundingPlanStore } from './anonymousFundingPlans'
import {
  AnonymousFundingTransactionStore,
  type AnonymousFundingTransactionKind
} from './anonymousFundingTransactions'
import type { AnonymousRailgunService } from './anonymousRailgunService'
import {
  RailgunPublicShieldExecutor,
  RailgunPublicShieldPlanner,
  type RailgunFundingCheckpointAccess,
  type RailgunPublicShieldPlan,
  type RailgunShieldProviderAccess
} from './railgunPublicShield'

const FUNDED_TEST_PRINCIPAL_ATOMIC = 10_000_000n
const MAX_FUNDED_TEST_QUOTED_USDT_ATOMIC = 10_200_000n
const MONITOR_INTERVAL_MS = 30_000
const MAX_TRANSIENT_MONITOR_ERRORS = 10
const MAX_CACHED_PREVIEWS = 64
const SWAP_RECOVERY_INTERVAL_MS = 15_000
const DEFAULT_PUBLIC_SWAP_RETRY_DELAYS_MS = Object.freeze([5_000, 15_000])

function isTransientSpendabilityRefreshError(error: unknown): boolean {
  if (isRetryableEvmProviderError(error)) return true
  return /(?:worker (?:is unavailable|exited)|timed out|temporarily unavailable|network (?:error|request)|connection (?:closed|failed|reset)|socket hang up|fetch failed|rate limit|cannot fulfill request|request aborted|proxied request failed|502|503|504|429)/iu.test(
    sanitizedRetryError(error)
  )
}

function sourceProfileLabel(profile: AnonymousFundingSourceProfile): string {
  if (profile === 'main') return 'Main'
  if (profile === 'agent') return 'Agent'
  return 'Anonymous'
}

interface CachedFundingPreview {
  readonly operation: AnonymousFundingOperation
  readonly preview?: AnonymousFundingPreview
  readonly sourceEngine: WalletEngine
  readonly shieldPlan: RailgunPublicShieldPlan
  readonly journal: AnonymousFundingJournal
  readonly plans: AnonymousFundingPlanStore
  readonly transactions: AnonymousFundingTransactionStore
  swapQuote?: SwapQuote
}

export type AnonymousFundingOperationObserver = (
  operation: AnonymousFundingOperation
) => void | Promise<void>

type ResumableFundingStage = Exclude<
  AnonymousFundingStage,
  'reviewed' | 'failed' | 'spendable'
>

function earlierIso(first: string, second: string): string {
  return Date.parse(first) <= Date.parse(second) ? first : second
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Anonymous funding failed'
}

function sanitizedRetryError(error: unknown): string {
  return message(error)
    .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 240)
}

interface AnonymousFundingSwapPolicy {
  readonly authorizationScope: 'funded-test' | 'user'
  readonly sourceAmount: string
  readonly principalUsdtAtomic: string
  readonly expectedProvider?: string
  readonly maximumNetworkFeeWei?: string
  readonly routeCommitment?: string
}

interface AnonymousFundingSwapReview {
  readonly networkFeeWei: bigint
  readonly routeCommitment: string
  readonly protocolVersion: 'v2' | 'v3' | 'v4'
  readonly executionProtection: {
    readonly mode: 'mev-blocker-fullprivacy'
    readonly label: string
    readonly failClosed: true
  }
  readonly freshnessProtection: {
    readonly mode: 'onchain-deadline'
    readonly label: string
    readonly onchainDeadline: true
  }
}

function isReviewedUniswapPoolIdentifier(
  value: string,
  protocolVersion: SwapQuote['protocolVersion']
): boolean {
  // Uniswap V4 routes identify singleton pools by bytes32 PoolId. V2/V3
  // routes identify their separately deployed pool contracts by address.
  if (protocolVersion === 'v4') return /^0x[a-fA-F0-9]{64}$/u.test(value)
  if (protocolVersion === 'v2' || protocolVersion === 'v3') {
    return /^0x[a-fA-F0-9]{40}$/u.test(value)
  }
  return false
}

export function reviewAnonymousFundingSwapQuote(
  quote: SwapQuote,
  policy: AnonymousFundingSwapPolicy
): AnonymousFundingSwapReview {
  const protocolVersion = quote.protocolVersion
  const executionProtection = quote.executionProtection
  const freshnessProtection = quote.freshnessProtection
  if (
    quote.providerId !== 'uniswap' ||
    quote.chainId !== 1 ||
    quote.networkId !== 'ethereum' ||
    quote.destinationNetworkId !== undefined ||
    (quote.executionKind !== undefined && quote.executionKind !== 'same-chain') ||
    quote.fromAssetOptionId !== 'eth-ethereum' ||
    quote.toAssetOptionId !== 'usdt-ethereum' ||
    !['v2', 'v3', 'v4'].includes(protocolVersion ?? '') ||
    !executionProtection ||
    executionProtection.mode !== 'mev-blocker-fullprivacy' ||
    executionProtection.failClosed !== true ||
    !freshnessProtection ||
    freshnessProtection.mode !== 'onchain-deadline' ||
    freshnessProtection.onchainDeadline !== true ||
    quote.gas.nativeSymbol !== 'ETH' ||
    quote.gas.feeEstimateComplete !== true ||
    quote.gas.approvalRequired ||
    quote.gas.resetRequired ||
    !quote.gas.totalFeeNative ||
    !quote.gas.totalGasLimit ||
    !quote.gas.swapFeeNative ||
    !quote.gas.swapGasLimit ||
    !Number.isInteger(quote.blockNumber) ||
    quote.blockNumber <= 0 ||
    !Number.isFinite(Date.parse(quote.expiresAt)) ||
    Date.parse(quote.expiresAt) <= Date.now() ||
    !Number.isFinite(quote.providerFeeBasisPoints) ||
    quote.providerFeeBasisPoints < 0 ||
    quote.providerFeeBasisPoints > 10_000 ||
    !Number.isInteger(quote.effectiveSlippageBasisPoints) ||
    quote.effectiveSlippageBasisPoints <= 0 ||
    quote.effectiveSlippageBasisPoints > 50 ||
    quote.route.length === 0 ||
    quote.route[0].tokenInSymbol !== 'ETH' ||
    quote.route.at(-1)?.tokenOutSymbol !== 'USDT' ||
    quote.route.some(
      (hop, index) =>
        !isReviewedUniswapPoolIdentifier(hop.poolAddress, protocolVersion) ||
        !Number.isInteger(hop.feeBasisPoints) ||
        hop.feeBasisPoints < 0 ||
        hop.feeBasisPoints > 10_000 ||
        (index > 0 &&
          quote.route[index - 1].tokenOutSymbol !== hop.tokenInSymbol)
    )
  ) {
    throw new Error('Public conversion quote left the approved direct route')
  }
  let amountIn: bigint
  let amountOut: bigint
  let amountOutMinimum: bigint
  let sourceAmount: bigint
  let networkFeeWei: bigint
  let totalGasLimit: bigint
  let swapFeeWei: bigint
  let swapGasLimit: bigint
  try {
    amountIn = parseUnits(quote.amountIn, 18)
    amountOut = parseUnits(quote.amountOut, 6)
    amountOutMinimum = parseUnits(quote.amountOutMinimum, 6)
    sourceAmount = parseUnits(policy.sourceAmount, 18)
    networkFeeWei = parseUnits(quote.gas.totalFeeNative, 18)
    totalGasLimit = BigInt(quote.gas.totalGasLimit)
    swapFeeWei = parseUnits(quote.gas.swapFeeNative, 18)
    swapGasLimit = BigInt(quote.gas.swapGasLimit)
  } catch {
    throw new Error('Public conversion quote contains an invalid amount')
  }
  if (
    amountIn !== sourceAmount ||
    amountOutMinimum < BigInt(policy.principalUsdtAtomic) ||
    networkFeeWei <= 0n ||
    totalGasLimit <= 0n ||
    swapFeeWei !== networkFeeWei ||
    swapGasLimit !== totalGasLimit ||
    (policy.authorizationScope === 'funded-test' &&
      amountOut > MAX_FUNDED_TEST_QUOTED_USDT_ATOMIC)
  ) {
    throw new Error('Public conversion quote exceeds the reviewed amounts')
  }
  const routeCommitment = calculateDirectEvmRouteCommitment(quote)
  if (
    (policy.expectedProvider && quote.providerId !== policy.expectedProvider) ||
    (policy.maximumNetworkFeeWei &&
      networkFeeWei > BigInt(policy.maximumNetworkFeeWei)) ||
    (policy.routeCommitment && routeCommitment !== policy.routeCommitment)
  ) {
    throw new Error('Public conversion quote exceeds its authorized route policy')
  }
  return {
    networkFeeWei,
    routeCommitment,
    protocolVersion: protocolVersion as 'v2' | 'v3' | 'v4',
    executionProtection: executionProtection as AnonymousFundingSwapReview['executionProtection'],
    freshnessProtection: freshnessProtection as AnonymousFundingSwapReview['freshnessProtection']
  }
}

export class AnonymousFundingCoordinator {
  readonly #sourceEngines: Readonly<
    Record<AnonymousFundingSourceProfile, WalletEngine>
  >
  readonly #anonymousEngine: WalletEngine
  readonly #anonymousService: AnonymousRailgunService
  readonly #providers: RailgunShieldProviderAccess
  readonly #railgunDirectory: string
  readonly #publicSwapRetryDelaysMs: readonly number[]
  readonly #monitorIntervalMs: number
  readonly #onOperationChanged?: AnonymousFundingOperationObserver
  readonly #previews = new Map<string, CachedFundingPreview>()
  readonly #runs = new Map<string, Promise<void>>()
  readonly #monitorAbort = new AbortController()
  #initialization: Promise<void> | undefined
  #disposed = false

  constructor(options: {
    readonly mainEngine: WalletEngine
    readonly agentEngine: WalletEngine
    readonly anonymousEngine: WalletEngine
    readonly anonymousService: AnonymousRailgunService
    readonly providerAccess: RailgunShieldProviderAccess
    readonly anonymousDataDirectory: string
    readonly publicSwapRetryDelaysMs?: readonly number[]
    readonly monitorIntervalMs?: number
    readonly onOperationChanged?: AnonymousFundingOperationObserver
  }) {
    this.#sourceEngines = {
      main: options.mainEngine,
      agent: options.agentEngine,
      anonymous: options.anonymousEngine
    }
    this.#anonymousEngine = options.anonymousEngine
    this.#anonymousService = options.anonymousService
    this.#providers = options.providerAccess
    this.#railgunDirectory = join(options.anonymousDataDirectory, 'railgun')
    this.#monitorIntervalMs = options.monitorIntervalMs ?? MONITOR_INTERVAL_MS
    this.#onOperationChanged = options.onOperationChanged
    const retryDelays =
      options.publicSwapRetryDelaysMs ?? DEFAULT_PUBLIC_SWAP_RETRY_DELAYS_MS
    if (
      retryDelays.some(
        (delay) => !Number.isSafeInteger(delay) || delay < 0 || delay > 60_000
      )
    ) {
      throw new Error('Anonymous public-swap retry delay is invalid')
    }
    this.#publicSwapRetryDelaysMs = Object.freeze([...retryDelays])
  }

  previewUser(
    sourceProfile: AnonymousFundingSourceProfile,
    request: {
      readonly sourceAsset: AnonymousFundingSourceAsset
      readonly sourceAmount: string
      readonly targetAsset?: '0zk-usdt' | '0zk-weth'
    }
  ): Promise<AnonymousFundingPreview> {
    return this.#preview(sourceProfile, request, 'user')
  }

  previewFundedTest(request: {
    readonly sourceAsset: AnonymousFundingSourceAsset
    readonly sourceAmount: string
  }): Promise<AnonymousFundingPreview> {
    return this.#preview('agent', request, 'funded-test')
  }

  initialize(): Promise<void> {
    if (this.#disposed) {
      return Promise.reject(new Error('Anonymous funding coordinator is stopped'))
    }
    if (!this.#initialization) {
      const initialization = this.#resumePendingOperations()
      this.#initialization = initialization
      const clear = (): void => {
        if (this.#initialization === initialization) this.#initialization = undefined
      }
      void initialization.then(clear, clear)
    }
    return this.#initialization
  }

  async authorize(
    previewId: string,
    expectedSourceProfile: AnonymousFundingSourceProfile,
    expectedScope: AnonymousFundingOperation['authorizationScope']
  ): Promise<AnonymousFundingOperation> {
    if (this.#disposed) throw new Error('Anonymous funding coordinator is stopped')
    this.#pruneExpiredPreviews()
    const cached = this.#previews.get(previewId)
    if (
      !cached?.preview ||
      Date.parse(cached.preview.expiresAt) <= Date.now()
    ) {
      this.#previews.delete(previewId)
      const resumed = await this.#resumeRecoverableFailure(
        previewId,
        expectedSourceProfile,
        expectedScope
      )
      if (resumed) return resumed
      throw new Error('Anonymous funding preview expired; review a fresh route')
    }
    if (cached.preview.sourceProfile !== expectedSourceProfile) {
      throw new Error('Shield source profile changed after review')
    }
    if (cached.operation.authorizationScope !== expectedScope) {
      throw new Error('Funding authorization scope changed after review')
    }
    if (expectedScope === 'funded-test') {
      assertAgentFundingOperation(cached.operation)
      assertAgentFundingPreview(cached.preview)
    }
    const operation = await this.#transition(cached, 'authorized')
    this.#startRun(cached)
    return operation
  }

  async listOperations(): Promise<readonly AnonymousFundingOperation[]> {
    this.#pruneExpiredPreviews()
    const context = await this.#journalContext()
    return this.#withAnonymousEntropy((entropy) => context.journal.list(entropy))
  }

  async waitForRun(operationId: string): Promise<void> {
    await this.#runs.get(operationId)
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#monitorAbort.abort()
    this.#previews.clear()
    await Promise.allSettled(this.#runs.values())
  }

  #startRun(cached: CachedFundingPreview): void {
    if (this.#runs.has(cached.operation.id)) return
    const run = this.#run(cached).finally(() => {
      this.#runs.delete(cached.operation.id)
      this.#previews.delete(cached.operation.id)
    })
    this.#runs.set(cached.operation.id, run)
  }

  async #resumePendingOperations(): Promise<void> {
    const anonymousStatus = await this.#anonymousEngine.getStatus()
    if (!anonymousStatus.unlocked || !anonymousStatus.profile) return
    const privacyProfileId = this.#anonymousEngine.getPrivacyProfileId()
    const journal = new AnonymousFundingJournal(
      this.#railgunDirectory,
      privacyProfileId
    )
    const plans = new AnonymousFundingPlanStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    const transactions = new AnonymousFundingTransactionStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    const operations = await this.#withAnonymousEntropy((entropy) =>
      journal.list(entropy)
    )
    for (const operation of operations) {
      if (
        operation.stage === 'reviewed' ||
        operation.stage === 'spendable' ||
        operation.stage === 'failed' ||
        this.#runs.has(operation.id)
      ) {
        continue
      }
      const sourceEngine = this.#sourceEngines[operation.sourceProfile]
      const [sourceStatus, shieldPlan] = await Promise.all([
        sourceEngine.getStatus(),
        this.#withAnonymousEntropy((entropy) =>
          plans.get(entropy, operation.id)
        )
      ])
      if (!shieldPlan) {
        await this.#markUnrecoverable(
          journal,
          operation,
          'The exact prepared shield plan is missing'
        )
        continue
      }
      if (!sourceStatus.unlocked || !sourceStatus.profile) continue
      if (
        sourceStatus.profile.id !== shieldPlan.profileId ||
        sourceStatus.profile.evmAddress.toLowerCase() !==
          shieldPlan.owner.toLowerCase()
      ) {
        await this.#markUnrecoverable(
          journal,
          operation,
          'The source profile no longer matches the authorized shield plan'
        )
        continue
      }
      const cached: CachedFundingPreview = {
        operation,
        sourceEngine,
        shieldPlan,
        journal,
        plans,
        transactions
      }
      await this.#normalizeResumeStage(cached)
      this.#startRun(cached)
    }
  }

  async #resumeRecoverableFailure(
    operationId: string,
    expectedSourceProfile: AnonymousFundingSourceProfile,
    expectedScope: AnonymousFundingOperation['authorizationScope']
  ): Promise<AnonymousFundingOperation | undefined> {
    const anonymousStatus = await this.#anonymousEngine.getStatus()
    if (!anonymousStatus.unlocked || !anonymousStatus.profile) {
      throw new Error('Unlock Anonymous before resuming private funding')
    }
    const privacyProfileId = this.#anonymousEngine.getPrivacyProfileId()
    const journal = new AnonymousFundingJournal(
      this.#railgunDirectory,
      privacyProfileId
    )
    const plans = new AnonymousFundingPlanStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    const transactions = new AnonymousFundingTransactionStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    const operation = (
      await this.#withAnonymousEntropy((entropy) => journal.list(entropy))
    ).find((candidate) => candidate.id === operationId)
    if (!operation) return undefined
    if (operation.stage !== 'failed') return undefined
    if (!operation.recoverable) {
      throw new Error('Anonymous funding failure is not safely recoverable')
    }
    if (operation.sourceProfile !== expectedSourceProfile) {
      throw new Error('Shield source profile changed after review')
    }
    if (operation.authorizationScope !== expectedScope) {
      throw new Error('Funding authorization scope changed after review')
    }
    if (expectedScope === 'funded-test') assertAgentFundingOperation(operation)
    const sourceEngine = this.#sourceEngines[operation.sourceProfile]
    const [sourceStatus, shieldPlan] = await Promise.all([
      sourceEngine.getStatus(),
      this.#withAnonymousEntropy((entropy) =>
        plans.get(entropy, operation.id)
      )
    ])
    if (!shieldPlan) {
      await this.#markUnrecoverable(
        journal,
        operation,
        'The exact prepared shield plan is missing'
      )
      throw new Error('The exact prepared shield plan is missing')
    }
    if (!sourceStatus.unlocked || !sourceStatus.profile) {
      throw new Error(
        `Unlock ${sourceProfileLabel(operation.sourceProfile)} before resuming private funding`
      )
    }
    if (
      sourceStatus.profile.id !== shieldPlan.profileId ||
      sourceStatus.profile.evmAddress.toLowerCase() !==
        shieldPlan.owner.toLowerCase()
    ) {
      await this.#markUnrecoverable(
        journal,
        operation,
        'The source profile no longer matches the authorized shield plan'
      )
      throw new Error(
        'The source profile no longer matches the authorized shield plan'
      )
    }
    const cached: CachedFundingPreview = {
      operation,
      sourceEngine,
      shieldPlan,
      journal,
      plans,
      transactions
    }
    await this.#normalizeResumeStage(cached)
    const resumed = await this.#withAnonymousEntropy((entropy) =>
      journal.patch(entropy, operation.id, {
        publicSwapRetryCount: 0,
        lastPublicSwapRetryError: undefined,
        nextPublicSwapRetryAt: undefined
      })
    )
    this.#previews.set(operation.id, cached)
    this.#startRun(cached)
    return resumed
  }

  async #markUnrecoverable(
    journal: AnonymousFundingJournal,
    operation: AnonymousFundingOperation,
    error: string
  ): Promise<void> {
    const failed = await this.#withAnonymousEntropy((entropy) =>
      operation.stage === 'failed'
        ? journal.patch(entropy, operation.id, {
            error,
            recoverable: false
          })
        : journal.transition(entropy, operation.id, 'failed', {
            error,
            recoverable: false
          })
    )
    this.#emitOperationChanged(failed)
  }

  async #normalizeResumeStage(cached: CachedFundingPreview): Promise<void> {
    const current = await this.#operation(cached)
    const checkpoints = await this.#withAnonymousEntropy((entropy) =>
      cached.transactions.list(entropy, current.id)
    )
    const checkpoint = (kind: AnonymousFundingTransactionKind) =>
      checkpoints.find((candidate) => candidate.kind === kind)
    const shield = checkpoint('shield')
    const approval = checkpoint('approval')
    const approvalReset = checkpoint('approval-reset')
    const wrap = checkpoint('wrap')
    let stage: ResumableFundingStage
    if (shield?.status === 'confirmed') {
      stage =
        current.stage === 'poi-standby' || current.stage === 'poi-generating'
          ? current.stage
          : current.stage === 'failed'
            ? 'poi-standby'
            : 'shield-confirmed'
    } else if (shield) {
      stage = 'shield-submitting'
    } else if (approval?.status === 'confirmed') {
      stage = 'approval-confirmed'
    } else if (approval) {
      stage = 'approval-submitting'
    } else if (approvalReset?.status === 'confirmed') {
      stage = 'approval-reset-confirmed'
    } else if (approvalReset) {
      stage = 'approval-reset-submitting'
    } else if (wrap?.status === 'confirmed') {
      stage = 'public-swap-confirmed'
    } else if (wrap) {
      stage = 'public-swap-submitting'
    } else if (current.publicSwapHash) {
      stage = 'public-swap-confirmed'
    } else if (
      current.sourceAsset === 'eth' &&
      (current.stage === 'public-swap-submitting' ||
        current.stage === 'public-swap-confirming')
    ) {
      stage = current.stage
    } else {
      stage = 'authorized'
    }
    if (current.stage === stage) return
    await this.#withAnonymousEntropy((entropy) =>
      cached.journal.recover(entropy, current.id, stage)
    )
  }

  async #preview(
    sourceProfile: AnonymousFundingSourceProfile,
    request: {
      readonly sourceAsset: AnonymousFundingSourceAsset
      readonly sourceAmount: string
      readonly targetAsset?: '0zk-usdt' | '0zk-weth'
    },
    authorizationScope: 'funded-test' | 'user'
  ): Promise<AnonymousFundingPreview> {
    if (this.#disposed) throw new Error('Anonymous funding coordinator is stopped')
    this.#pruneExpiredPreviews()
    const targetAsset = request.targetAsset ?? '0zk-usdt'
    if (targetAsset !== '0zk-usdt' && targetAsset !== '0zk-weth') {
      throw new Error('Shared 0zk funding target asset is invalid')
    }
    if (!['eth', 'usdt'].includes(request.sourceAsset)) {
      throw new Error('Shared 0zk funding supports Ethereum ETH or USDT only')
    }
    if (targetAsset === '0zk-weth') {
      return this.#previewWethFunding(sourceProfile, request, authorizationScope)
    }
    const sourceEngine = this.#sourceEngines[sourceProfile]
    const sourceStatus = await sourceEngine.getStatus()
    const anonymousStatus = await this.#anonymousEngine.getStatus()
    if (!sourceStatus.unlocked || !sourceStatus.profile) {
      const sourceLabel = sourceProfile[0].toUpperCase() + sourceProfile.slice(1)
      throw new Error(`Unlock ${sourceLabel} first`)
    }
    if (!anonymousStatus.unlocked || !anonymousStatus.profile) {
      throw new Error('Unlock the shared 0zk account before shielding')
    }
    let swapQuote: SwapQuote | undefined
    let swapReview: AnonymousFundingSwapReview | undefined
    let principalAtomic: bigint
    let anticipatedUsdtAtomic = 0n
    if (request.sourceAsset === 'eth') {
      swapQuote = await sourceEngine.getSwapQuote({
        fromAssetOptionId: 'eth-ethereum',
        toAssetOptionId: 'usdt-ethereum',
        amount: request.sourceAmount,
        slippage: { mode: 'auto', basisPoints: 50 }
      })
      anticipatedUsdtAtomic = parseUnits(swapQuote.amountOutMinimum, 6)
      principalAtomic =
        authorizationScope === 'funded-test'
          ? FUNDED_TEST_PRINCIPAL_ATOMIC
          : anticipatedUsdtAtomic
      swapReview = reviewAnonymousFundingSwapQuote(swapQuote, {
        authorizationScope,
        sourceAmount: request.sourceAmount,
        principalUsdtAtomic: principalAtomic.toString()
      })
    } else {
      principalAtomic = parseUnits(request.sourceAmount, 6)
    }
    if (
      authorizationScope === 'funded-test' &&
      principalAtomic !== FUNDED_TEST_PRINCIPAL_ATOMIC
    ) {
      throw new Error('Funded test must shield exactly 10 USDT')
    }
    const privateStatus = await this.#anonymousService.getStatus()
    const baselinePrivateUsdtAtomic = BigInt(
      privateStatus.balances.spendable
    )
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine,
      anonymousService: this.#anonymousService,
      providers: this.#providers
    })
    const shieldPlan = await planner.prepare(
      principalAtomic.toString(),
      anticipatedUsdtAtomic.toString()
    )
    const privacyProfileId = this.#anonymousEngine.getPrivacyProfileId()
    const journal = new AnonymousFundingJournal(
      this.#railgunDirectory,
      privacyProfileId
    )
    const transactions = new AnonymousFundingTransactionStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    const plans = new AnonymousFundingPlanStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    let operation = await this.#withAnonymousEntropy((entropy) =>
      journal.create(entropy, {
        authorizationScope,
        sourceProfile,
        sourceAsset: request.sourceAsset,
        sourceAmount: request.sourceAmount,
        principalUsdtAtomic: principalAtomic.toString(),
        expectedPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic,
        minimumPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic,
        baselinePrivateUsdtAtomic: baselinePrivateUsdtAtomic.toString(),
        ...(swapQuote
          ? {
              quoteId: swapQuote.id,
              quoteProvider: swapQuote.providerId,
              quoteExpiresAt: swapQuote.expiresAt,
              maximumPublicSwapNetworkFeeWei:
                swapReview!.networkFeeWei.toString(),
              publicSwapRouteCommitment: swapReview!.routeCommitment
            }
          : {})
      })
    )
    try {
      await this.#withAnonymousEntropy((entropy) =>
        plans.save(entropy, operation.id, shieldPlan)
      )
      operation = await this.#withAnonymousEntropy((entropy) =>
        journal.patch(entropy, operation.id, {
          decodedActions: shieldPlan.decodedActions
        })
      )
    } catch (error) {
      await this.#withAnonymousEntropy((entropy) =>
        journal.transition(entropy, operation.id, 'failed', {
          error: message(error),
          recoverable: false
        })
      ).catch(() => undefined)
      throw error
    }
    const expiresAt = swapQuote
      ? earlierIso(shieldPlan.expiresAt, swapQuote.expiresAt)
      : shieldPlan.expiresAt
    const approvalShieldNetworkFee = BigInt(shieldPlan.maximumNetworkFeeAtomic)
    const preview: AnonymousFundingPreview = {
      id: operation.id,
      sourceProfile,
      destinationProfile: 'anonymous',
      sourceAsset: request.sourceAsset,
      sourceAmount: request.sourceAmount,
      targetAsset,
      shieldAmountAtomic: principalAtomic.toString(),
      expectedPrivateAtomic: shieldPlan.expectedPrivateAtomic,
      minimumPrivateAtomic: shieldPlan.expectedPrivateAtomic,
      protocolDeductionAtomic: shieldPlan.protocolDeductionAtomic,
      arxFeeAtomic: shieldPlan.arxFeeAtomic,
      arxFeeBasisPoints: shieldPlan.arxFeeBasisPoints,
      arxFeeTreasuryAddress: shieldPlan.arxFeeTreasuryAddress,
      shieldUsdtAtomic: principalAtomic.toString(),
      expectedPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic,
      minimumPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic,
      protocolDeductionUsdtAtomic: shieldPlan.protocolDeductionAtomic,
      maximumPublicNetworkFeeWei: (
        approvalShieldNetworkFee + (swapReview?.networkFeeWei ?? 0n)
      ).toString(),
      maximumApprovalShieldNetworkFeeWei:
        approvalShieldNetworkFee.toString(),
      approvalRequired: shieldPlan.approvalRequired,
      resetRequired: shieldPlan.resetRequired,
      ...(swapQuote
        ? {
            publicSwap: {
              quoteId: swapQuote.id,
              provider: swapQuote.providerId,
              expectedUsdt: swapQuote.amountOut,
              minimumUsdt: swapQuote.amountOutMinimum,
              protocolVersion: swapReview!.protocolVersion,
              route: structuredClone(swapQuote.route),
              routeCommitment: swapReview!.routeCommitment,
              providerFeeBasisPoints: swapQuote.providerFeeBasisPoints,
              effectiveSlippageBasisPoints:
                swapQuote.effectiveSlippageBasisPoints,
              ...(swapQuote.priceImpactBasisPoints === undefined
                ? {}
                : {
                    priceImpactBasisPoints:
                      swapQuote.priceImpactBasisPoints
                  }),
              blockNumber: swapQuote.blockNumber,
              networkFeeWei: swapReview!.networkFeeWei.toString(),
              gas: structuredClone(swapQuote.gas),
              executionProtection: swapReview!.executionProtection,
              freshnessProtection: swapReview!.freshnessProtection,
              expiresAt: swapQuote.expiresAt
            }
          }
        : {}),
      stages: [
        'Public conversion',
        'Exact USDT approval',
        'RAILGUN shield',
        'POI standby and proof',
        'Spendable 0zk USDT'
      ],
      successfulTerminalAsset: '0zk-usdt',
      automaticUnshield: false,
      expiresAt
    }
    this.#cachePreview(operation.id, {
      operation,
      preview,
      sourceEngine,
      shieldPlan,
      journal,
      plans,
      transactions,
      ...(swapQuote ? { swapQuote } : {})
    })
    return structuredClone(preview)
  }

  async #previewWethFunding(
    sourceProfile: AnonymousFundingSourceProfile,
    request: {
      readonly sourceAsset: AnonymousFundingSourceAsset
      readonly sourceAmount: string
      readonly targetAsset?: '0zk-usdt' | '0zk-weth'
    },
    authorizationScope: 'funded-test' | 'user'
  ): Promise<AnonymousFundingPreview> {
    if (authorizationScope !== 'user') {
      throw new Error('The funded capability test is fixed to 10 USDT')
    }
    if (request.sourceAsset !== 'eth') {
      throw new Error('0zk ETH shielding accepts native Ethereum ETH')
    }
    const amount = parseUnits(request.sourceAmount, 18)
    if (amount <= 0n) throw new Error('0zk ETH shield amount must be positive')
    const sourceEngine = this.#sourceEngines[sourceProfile]
    const [sourceStatus, anonymousStatus, privateStatus] = await Promise.all([
      sourceEngine.getStatus(),
      this.#anonymousEngine.getStatus(),
      this.#anonymousService.getStatus()
    ])
    if (!sourceStatus.unlocked || !sourceStatus.profile) {
      const label = sourceProfile[0].toUpperCase() + sourceProfile.slice(1)
      throw new Error(`Unlock ${label} first`)
    }
    if (!anonymousStatus.unlocked || !anonymousStatus.profile) {
      throw new Error('Unlock Anonymous before shielding into the shared 0zk account')
    }
    const baselinePrivateWethAtomic =
      privateStatus.wethBalances?.spendable ?? '0'
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine,
      anonymousService: this.#anonymousService,
      providers: this.#providers
    })
    const shieldPlan = await planner.prepare(
      amount.toString(),
      amount.toString(),
      '0zk-weth',
      amount.toString()
    )
    const privacyProfileId = this.#anonymousEngine.getPrivacyProfileId()
    const journal = new AnonymousFundingJournal(
      this.#railgunDirectory,
      privacyProfileId
    )
    const transactions = new AnonymousFundingTransactionStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    const plans = new AnonymousFundingPlanStore(
      this.#railgunDirectory,
      privacyProfileId
    )
    let operation = await this.#withAnonymousEntropy((entropy) =>
      journal.create(entropy, {
        authorizationScope,
        sourceProfile,
        sourceAsset: 'eth',
        sourceAmount: request.sourceAmount,
        terminalAsset: '0zk-weth',
        principalAtomic: amount.toString(),
        principalUsdtAtomic: amount.toString(),
        expectedPrivateAtomic: shieldPlan.expectedPrivateAtomic,
        minimumPrivateAtomic: shieldPlan.expectedPrivateAtomic,
        baselinePrivateAtomic: baselinePrivateWethAtomic,
        baselinePrivateWethAtomic,
        // Persist the legacy aliases so an older packaged reader fails safe
        // on asset identity instead of losing the amount checkpoint.
        expectedPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic,
        minimumPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic
      })
    )
    try {
      await this.#withAnonymousEntropy((entropy) =>
        plans.save(entropy, operation.id, shieldPlan)
      )
      operation = await this.#withAnonymousEntropy((entropy) =>
        journal.patch(entropy, operation.id, {
          decodedActions: shieldPlan.decodedActions
        })
      )
    } catch (error) {
      await this.#withAnonymousEntropy((entropy) =>
        journal.transition(entropy, operation.id, 'failed', {
          error: message(error),
          recoverable: false
        })
      ).catch(() => undefined)
      throw error
    }
    const preview: AnonymousFundingPreview = {
      id: operation.id,
      sourceProfile,
      destinationProfile: 'anonymous',
      sourceAsset: 'eth',
      sourceAmount: request.sourceAmount,
      targetAsset: '0zk-weth',
      shieldAmountAtomic: amount.toString(),
      expectedPrivateAtomic: shieldPlan.expectedPrivateAtomic,
      minimumPrivateAtomic: shieldPlan.expectedPrivateAtomic,
      protocolDeductionAtomic: shieldPlan.protocolDeductionAtomic,
      arxFeeAtomic: shieldPlan.arxFeeAtomic,
      arxFeeBasisPoints: shieldPlan.arxFeeBasisPoints,
      arxFeeTreasuryAddress: shieldPlan.arxFeeTreasuryAddress,
      shieldUsdtAtomic: amount.toString(),
      expectedPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic,
      minimumPrivateUsdtAtomic: shieldPlan.expectedPrivateAtomic,
      protocolDeductionUsdtAtomic: shieldPlan.protocolDeductionAtomic,
      maximumPublicNetworkFeeWei: shieldPlan.maximumNetworkFeeAtomic,
      maximumApprovalShieldNetworkFeeWei: shieldPlan.maximumNetworkFeeAtomic,
      approvalRequired: shieldPlan.approvalRequired,
      resetRequired: shieldPlan.resetRequired,
      stages: [
        'Wrap native ETH to WETH',
        'Exact WETH approval',
        'RAILGUN shield',
        'POI standby and proof',
        'Spendable 0zk ETH'
      ],
      successfulTerminalAsset: '0zk-weth',
      automaticUnshield: false,
      expiresAt: shieldPlan.expiresAt
    }
    this.#cachePreview(operation.id, {
      operation,
      preview,
      sourceEngine,
      shieldPlan,
      journal,
      plans,
      transactions
    })
    return structuredClone(preview)
  }

  async #run(cached: CachedFundingPreview): Promise<void> {
    try {
      await this.#ensurePublicConversion(cached)
      let current = await this.#operation(cached)
      if (
        current.stage !== 'shield-confirmed' &&
        current.stage !== 'poi-standby' &&
        current.stage !== 'poi-generating'
      ) {
        const checkpoints = this.#checkpointAccess(cached)
        const executor = new RailgunPublicShieldExecutor({
          sourceEngine: cached.sourceEngine,
          anonymousService: this.#anonymousService,
          providers: this.#providers
        })
        await executor.execute({
          plan: cached.shieldPlan,
          checkpoints,
          onProgress: (kind, status, transactionHash) =>
            this.#transactionProgress(cached, kind, status, transactionHash)
        })
        current = await this.#operation(cached)
      }
      try {
        await this.#anonymousService.refreshBalances()
      } catch (error) {
        if (!isTransientSpendabilityRefreshError(error)) throw error
      }
      if (current.stage === 'shield-confirmed') {
        await this.#transition(cached, 'poi-standby')
      }
      await this.#monitorSpendability(cached)
    } catch (error) {
      await this.#fail(cached, error)
    }
  }

  async #ensurePublicConversion(cached: CachedFundingPreview): Promise<void> {
    if (
      cached.operation.sourceAsset !== 'eth' ||
      cached.operation.terminalAsset === '0zk-weth'
    ) return
    let executable =
      cached.swapQuote && Date.parse(cached.swapQuote.expiresAt) > Date.now()
        ? cached.swapQuote
        : undefined
    while (!this.#disposed) {
      let current = await this.#operation(cached)
      current = await this.#waitForScheduledPublicSwapRetry(cached, current)
      if (this.#disposed) break
      if (current.publicSwapHash) return
      if (executable) {
        this.#assertApprovedPublicSwapQuote(executable, current)
        current = await this.#withAnonymousEntropy((entropy) =>
          cached.journal.patch(entropy, current.id, {
            quoteId: executable!.id,
            quoteProvider: executable!.providerId,
            quoteExpiresAt: executable!.expiresAt
          })
        )
        await this.#setResumableStage(cached, 'public-swap-submitting')
        try {
          const result = await cached.sourceEngine.executeSwap(executable.id)
          if (result.status === 'confirmed') {
            await this.#setResumableStage(cached, 'public-swap-confirmed', {
              publicSwapHash: result.txHash,
              nextPublicSwapRetryAt: undefined
            })
            cached.swapQuote = undefined
            return
          }
        } catch (executionError) {
          const recovery = await cached.sourceEngine.reconcileEthereumSwap(
            executable.id
          )
          if (recovery.status === 'none') {
            if (
              await this.#schedulePublicSwapRetry(cached, executionError)
            ) {
              executable = undefined
              cached.swapQuote = undefined
              continue
            }
            throw executionError
          }
          if (recovery.status === 'failed') {
            throw executionError
          }
          if (recovery.status === 'confirmed') {
            await this.#setResumableStage(cached, 'public-swap-confirmed', {
              publicSwapHash: recovery.history.txHash,
              nextPublicSwapRetryAt: undefined
            })
            cached.swapQuote = undefined
            return
          }
        }
        executable = undefined
        cached.swapQuote = undefined
        await this.#setResumableStage(cached, 'public-swap-confirming')
      }

      current = await this.#operation(cached)
      if (current.quoteId) {
        const recovery = await cached.sourceEngine.reconcileEthereumSwap(
          current.quoteId
        )
        if (recovery.status === 'confirmed') {
          await this.#setResumableStage(cached, 'public-swap-confirmed', {
            publicSwapHash: recovery.history.txHash,
            nextPublicSwapRetryAt: undefined
          })
          return
        }
        if (recovery.status === 'pending') {
          await this.#setResumableStage(cached, 'public-swap-confirming')
          await this.#wait(SWAP_RECOVERY_INTERVAL_MS)
          continue
        }
        if (recovery.status === 'failed') {
          throw new Error('The authorized public conversion failed')
        }
      }

      const quote = await cached.sourceEngine.getSwapQuote({
        fromAssetOptionId: 'eth-ethereum',
        toAssetOptionId: 'usdt-ethereum',
        amount: current.sourceAmount,
        slippage: { mode: 'auto', basisPoints: 50 },
        providerId: 'uniswap',
        routeCommitment: current.publicSwapRouteCommitment
      })
      this.#assertApprovedPublicSwapQuote(quote, current)
      cached.swapQuote = quote
      executable = quote
    }
    throw new Error('Anonymous funding coordinator is stopped')
  }

  async #waitForScheduledPublicSwapRetry(
    cached: CachedFundingPreview,
    operation: AnonymousFundingOperation
  ): Promise<AnonymousFundingOperation> {
    if (!operation.nextPublicSwapRetryAt) return operation
    const remaining = Date.parse(operation.nextPublicSwapRetryAt) - Date.now()
    if (remaining > 0) await this.#wait(remaining)
    if (this.#disposed) return operation
    return this.#withAnonymousEntropy((entropy) =>
      cached.journal.patch(entropy, operation.id, {
        nextPublicSwapRetryAt: undefined
      })
    )
  }

  async #schedulePublicSwapRetry(
    cached: CachedFundingPreview,
    error: unknown
  ): Promise<boolean> {
    if (!isRetryableEvmProviderError(error)) return false
    const current = await this.#operation(cached)
    if (current.publicSwapHash) return false
    const retryCount = (current.publicSwapRetryCount ?? 0) + 1
    const retryDelay = this.#publicSwapRetryDelaysMs[retryCount - 1]
    const nextPublicSwapRetryAt =
      retryDelay === undefined
        ? undefined
        : new Date(Date.now() + retryDelay).toISOString()
    await this.#withAnonymousEntropy((entropy) =>
      cached.journal.patch(entropy, current.id, {
        publicSwapRetryCount: retryCount,
        lastPublicSwapRetryError: sanitizedRetryError(error),
        nextPublicSwapRetryAt
      })
    )
    if (retryDelay === undefined) return false
    if (retryDelay > 0) await this.#wait(retryDelay)
    if (this.#disposed) return false
    await this.#withAnonymousEntropy((entropy) =>
      cached.journal.patch(entropy, current.id, {
        nextPublicSwapRetryAt: undefined
      })
    )
    return true
  }

  #assertApprovedPublicSwapQuote(
    quote: SwapQuote,
    operation: AnonymousFundingOperation
  ): void {
    if (
      !operation.quoteProvider ||
      !operation.maximumPublicSwapNetworkFeeWei ||
      !operation.publicSwapRouteCommitment
    ) {
      throw new Error('Authorized public conversion policy is incomplete')
    }
    reviewAnonymousFundingSwapQuote(quote, {
      authorizationScope: operation.authorizationScope,
      sourceAmount: operation.sourceAmount,
      principalUsdtAtomic: operation.principalUsdtAtomic,
      expectedProvider: operation.quoteProvider,
      maximumNetworkFeeWei: operation.maximumPublicSwapNetworkFeeWei,
      routeCommitment: operation.publicSwapRouteCommitment
    })
  }

  async #setResumableStage(
    cached: CachedFundingPreview,
    stage: ResumableFundingStage,
    patch: Partial<AnonymousFundingOperation> = {}
  ): Promise<AnonymousFundingOperation> {
    const current = await this.#operation(cached)
    if (current.stage === stage) {
      return this.#withAnonymousEntropy((entropy) =>
        cached.journal.patch(entropy, current.id, patch)
      )
    }
    try {
      return await this.#transition(cached, stage, patch)
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes('cannot transition')
      ) {
        throw error
      }
      return this.#withAnonymousEntropy((entropy) =>
        cached.journal.recover(entropy, current.id, stage, patch)
      )
    }
  }

  async #wait(milliseconds: number): Promise<void> {
    if (this.#monitorAbort.signal.aborted) return
    await new Promise<void>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout>
      const complete = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.#monitorAbort.signal.removeEventListener('abort', complete)
        resolve()
      }
      timer = setTimeout(complete, milliseconds)
      this.#monitorAbort.signal.addEventListener('abort', complete, {
        once: true
      })
      if (this.#monitorAbort.signal.aborted) complete()
    })
  }

  #checkpointAccess(cached: CachedFundingPreview): RailgunFundingCheckpointAccess {
    const find = async (kind: AnonymousFundingTransactionKind) =>
      (
        await this.#withAnonymousEntropy((entropy) =>
          cached.transactions.list(entropy, cached.operation.id)
        )
      ).find((checkpoint) => checkpoint.kind === kind)
    return {
      get: find,
      saveSigned: (kind, rawTransaction) =>
        this.#withAnonymousEntropy((entropy) =>
          cached.transactions.saveSigned(entropy, {
            operationId: cached.operation.id,
            kind,
            rawTransaction
          })
        ),
      markSubmitted: (kind) =>
        this.#withAnonymousEntropy((entropy) =>
          cached.transactions.markSubmitted(
            entropy,
            cached.operation.id,
            kind
          )
        ),
      markConfirmed: (kind, confirmation) =>
        this.#withAnonymousEntropy((entropy) =>
          cached.transactions.markConfirmed(
            entropy,
            cached.operation.id,
            kind,
            confirmation
          )
        ),
      markFailed: (kind, error) =>
        this.#withAnonymousEntropy((entropy) =>
          cached.transactions.markFailed(
            entropy,
            cached.operation.id,
            kind,
            error
          )
        )
    }
  }

  async #transactionProgress(
    cached: CachedFundingPreview,
    kind: AnonymousFundingTransactionKind,
    status: 'submitting' | 'confirming' | 'confirmed',
    transactionHash?: string
  ): Promise<void> {
    const stage = kind === 'wrap'
      ? (`public-swap-${status}` as ResumableFundingStage)
      : (`${kind}-${status}` as ResumableFundingStage)
    const hashPatch = transactionHash
      ? kind === 'wrap'
        ? { publicSwapHash: transactionHash }
        : kind === 'approval-reset'
        ? { approvalResetHash: transactionHash }
        : kind === 'approval'
          ? { approvalHash: transactionHash }
          : { shieldHash: transactionHash }
      : {}
    const confirmationPatch = kind === 'shield' && status === 'confirmed'
      ? { shieldConfirmedAt: new Date().toISOString() }
      : {}
    await this.#setResumableStage(cached, stage, {
      ...hashPatch,
      ...confirmationPatch
    })
  }

  async #monitorSpendability(cached: CachedFundingPreview): Promise<void> {
    const target =
      BigInt(
        cached.operation.baselinePrivateAtomic ??
        (cached.operation.terminalAsset === '0zk-weth'
          ? cached.operation.baselinePrivateWethAtomic
          : cached.operation.baselinePrivateUsdtAtomic) ??
        '0'
      ) +
      BigInt(
        cached.operation.minimumPrivateAtomic ??
        cached.operation.minimumPrivateUsdtAtomic ??
        '0'
      )
    let consecutiveRefreshErrors = 0
    while (!this.#disposed) {
      let status: Awaited<
        ReturnType<AnonymousRailgunService['refreshBalances']>
      >
      try {
        status = await this.#anonymousService.refreshBalances()
        consecutiveRefreshErrors = 0
      } catch (error) {
        if (this.#disposed) return
        consecutiveRefreshErrors += 1
        if (
          !isTransientSpendabilityRefreshError(error) ||
          consecutiveRefreshErrors > MAX_TRANSIENT_MONITOR_ERRORS
        ) {
          throw error
        }
        await this.#wait(this.#monitorIntervalMs)
        continue
      }
      const spendable = cached.operation.terminalAsset === '0zk-weth'
        ? BigInt(status.wethBalances?.spendable ?? '0')
        : BigInt(status.balances.spendable)
      if (spendable >= target) {
        await this.#transition(cached, 'spendable', {
          poiOperationId: status.poi.operationId
        })
        return
      }
      const current = await this.#operation(cached)
      if (
        current.stage === 'poi-standby' &&
        status.poi.status &&
        status.poi.progress > 0
      ) {
        await this.#transition(cached, 'poi-generating', {
          poiOperationId: status.poi.operationId
        })
      } else if (
        current.stage === 'poi-generating' &&
        (!status.poi.status || status.poi.progress === 0)
      ) {
        await this.#transition(cached, 'poi-standby', {
          poiOperationId: status.poi.operationId
        })
      }
      await this.#wait(this.#monitorIntervalMs)
    }
  }

  #cachePreview(id: string, entry: CachedFundingPreview): void {
    this.#pruneExpiredPreviews()
    this.#previews.set(id, entry)
    while (this.#previews.size > MAX_CACHED_PREVIEWS) {
      let evicted = false
      for (const candidateId of this.#previews.keys()) {
        if (candidateId === id || this.#runs.has(candidateId)) continue
        this.#previews.delete(candidateId)
        evicted = true
        break
      }
      if (!evicted) break
    }
  }

  #pruneExpiredPreviews(now = Date.now()): void {
    for (const [id, entry] of this.#previews.entries()) {
      if (this.#runs.has(id)) continue
      if (entry.preview && Date.parse(entry.preview.expiresAt) <= now) {
        this.#previews.delete(id)
      }
    }
  }

  async #operation(cached: CachedFundingPreview): Promise<AnonymousFundingOperation> {
    const operations = await this.#withAnonymousEntropy((entropy) =>
      cached.journal.list(entropy)
    )
    const operation = operations.find((value) => value.id === cached.operation.id)
    if (!operation) throw new Error('Anonymous funding operation disappeared')
    return operation
  }

  async #transition(
    cached: CachedFundingPreview,
    stage: AnonymousFundingStage,
    patch: Partial<AnonymousFundingOperation> = {}
  ): Promise<AnonymousFundingOperation> {
    const operation = await this.#withAnonymousEntropy((entropy) =>
      cached.journal.transition(entropy, cached.operation.id, stage, patch)
    )
    this.#emitOperationChanged(operation)
    return operation
  }

  #emitOperationChanged(operation: AnonymousFundingOperation): void {
    if (!this.#onOperationChanged) return
    void Promise.resolve(this.#onOperationChanged(operation)).catch(
      (error: unknown) => {
        console.error(
          '[notifications] Anonymous funding notification failed',
          error
        )
      }
    )
  }

  async #fail(cached: CachedFundingPreview, error: unknown): Promise<void> {
    if (this.#disposed) return
    const current = await this.#operation(cached).catch(() => undefined)
    if (!current || current.stage === 'spendable' || current.stage === 'failed') {
      return
    }
    await this.#transition(cached, 'failed', {
      error: message(error),
      recoverable: true
    }).catch(() => undefined)
  }

  async #journalContext(): Promise<{ journal: AnonymousFundingJournal }> {
    const status = await this.#anonymousEngine.getStatus()
    if (!status.unlocked || !status.profile) {
      throw new Error('Unlock the shared 0zk account to read shield operations')
    }
    return {
      journal: new AnonymousFundingJournal(
        this.#railgunDirectory,
        this.#anonymousEngine.getPrivacyProfileId()
      )
    }
  }

  async #withAnonymousEntropy<T>(
    operation: (entropy: Uint8Array) => Promise<T>
  ): Promise<T> {
    const entropy = this.#anonymousEngine.getPrivacySessionEntropy()
    try {
      return await operation(entropy)
    } finally {
      entropy.fill(0)
    }
  }
}
