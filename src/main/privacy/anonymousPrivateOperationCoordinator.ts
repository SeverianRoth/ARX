import { randomUUID } from 'node:crypto'

import {
  getAddress,
  Interface,
  type JsonRpcProvider,
  type TransactionReceipt
} from 'ethers'

import type {
  AnonymousPrivateOperation,
  AnonymousPrivateOperationPreview,
  AnonymousRailgunBucketBalances,
  AnonymousShieldOutKind,
  WithdrawalActivityReport
} from '../../shared/privacy'
import type { OperationalWalletProfileKind } from '../../shared/wallet'
import { parseDecimalUnits } from '../wallet/amounts'
import type { WalletEngine } from '../wallet/engine'
import {
  isRetryableEvmProviderError,
  withEvmProvider
} from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { ProxyService } from '../network/proxyService'
import {
  AnonymousPrivateOperationJournal,
  type AnonymousPrivateOperationRecord,
  type PrivateReviewOrigin
} from './anonymousPrivateOperationJournal'
import type { AnonymousRailgunService } from './anonymousRailgunService'
import {
  RailgunPrivateSwapRoutePlanner,
  type RailgunPrivateSwapRoutePlan
} from './railgunPrivateSwap'
import {
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunBroadcasterQuote,
  type RailgunPreparePrivateSwapRequest,
  type RailgunPreparePrivateTransferRequest,
  type RailgunPrepareUnshieldRequest,
  type RailgunPrivateSwapEstimate,
  type RailgunPrivateTransferEstimate,
  type RailgunUnshieldEstimate,
  type RailgunUnshieldKind
} from './railgunProtocol'

const CONFIRMATIONS = 2
const RECEIPT_POLL_MS = 5_000
const RECEIPT_TIMEOUT_MS = 20 * 60_000
const BALANCE_SETTLE_TIMEOUT_MS = 90 * 60_000
const PRIVATE_OBSERVATION_RETRY_TIMEOUT_MS = 2 * 60_000
const PRIVATE_SWAP_TOTAL_REVIEW_ATTEMPTS = 5

const ERC20_TRANSFER = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])
const RAILGUN_UNSHIELD_EVENT = new Interface([
  'event Unshield(address to, tuple(uint8 tokenType, address tokenAddress, uint256 tokenSubID) token, uint256 amount, uint256 fee)'
])
const WETH_WITHDRAWAL_EVENT = new Interface([
  'event Withdrawal(address indexed src, uint256 wad)'
])

function isMissingHistoricalStateError(error: unknown): boolean {
  return /(?:missing trie node|state (?:is )?not available|historical state|pruned|header not found|block not found|distance to target block exceeds)/iu.test(
    cleanError(error)
  )
}

export type AnonymousPrivateOperationObserver = (
  operation: AnonymousPrivateOperation
) => void | Promise<void>

function privateBalanceTotal(
  balances: AnonymousRailgunBucketBalances | undefined
): bigint {
  if (!balances) return 0n
  return (
    BigInt(balances.spendable) +
    BigInt(balances.shieldPending) +
    BigInt(balances.shieldBlocked) +
    BigInt(balances.proofSubmitted) +
    BigInt(balances.missingInternalPoi) +
    BigInt(balances.missingExternalPoi)
  )
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('Private operation stopped'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(new Error('Private operation stopped'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function cleanError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
    .replaceAll(/0zk[0-9a-z]{40,}/giu, '[private address]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 240)
}

export function isRetryablePrivateObservationError(error: unknown): boolean {
  if (isRetryableEvmProviderError(error)) return true
  return /(?:worker (?:is unavailable|exited)|timed out|temporarily unavailable|network (?:error|request)|connection (?:closed|failed|reset)|socket hang up|fetch failed|rate limit|cannot fulfill request|request aborted)/iu.test(
    cleanError(error)
  )
}

/**
 * A broadcaster fee-policy rejection cannot reuse its checkpointed proof: the
 * broadcaster address and exact fee are committed inside that proof. Retrying
 * it would submit the same rejected payload forever. A fresh review is needed
 * so the official estimator can bind a viable broadcaster and fee.
 */
export function privateFailureRequiresFreshReview(error: unknown): boolean {
  return /(?:broadcaster rejected the private transaction|gas cost is too high(?: for this broadcaster)?|fee ratio\s*1:1)/iu.test(
    cleanError(error)
  )
}

function operationPreview(
  id: string,
  plan: RailgunPrivateSwapRoutePlan,
  estimate: Awaited<ReturnType<AnonymousRailgunService['estimatePrivateSwap']>>,
  walletContextProfile: OperationalWalletProfileKind
): AnonymousPrivateOperationPreview {
  const direction = plan.direction ?? 'usdt-to-weth'
  const publicNative = plan.outputMode === 'public-native'
  const inputAsset = direction === 'weth-to-usdt' ? '0zk-weth' : '0zk-usdt'
  const outputAsset = publicNative
    ? 'eth'
    : direction === 'weth-to-usdt'
      ? '0zk-usdt'
      : '0zk-weth'
  const inputFeeAsset: 'usdt' | 'weth' =
    direction === 'weth-to-usdt' ? 'weth' : 'usdt'
  const outputFeeAsset: 'usdt' | 'weth' =
    direction === 'weth-to-usdt' ? 'usdt' : 'weth'
  const feeAsset = broadcasterFeeAsset(estimate.broadcaster)
  const grossInputAtomic =
    estimate.grossInputAmountAtomic ?? estimate.grossUsdtAmountAtomic
  const totalInputAtomic =
    (direction === 'usdt-to-weth' && feeAsset === 'usdt') ||
    (direction === 'weth-to-usdt' && feeAsset === 'weth')
      ? (
          BigInt(grossInputAtomic) +
          BigInt(estimate.broadcasterFeeUsdtAtomic)
        ).toString()
      : grossInputAtomic
  return {
    version: 1,
    id,
    kind: publicNative
      ? 'usdt-to-native-eth'
      : direction === 'weth-to-usdt'
        ? 'private-weth-to-usdt'
        : 'private-usdt-to-weth',
    inputAsset,
    outputAsset,
    inputAmountAtomic: totalInputAtomic,
    outputAmountAtomic: plan.quotedOutputAtomic ?? plan.quotedWethAtomic,
    minimumOutputAtomic: publicNative
      ? estimate.minimumOutputBeforeShieldAtomic ??
        estimate.minimumWethBeforeShieldAtomic
      : estimate.minimumPrivateOutputAtomic ?? estimate.minimumPrivateWethAtomic,
    protocolFeeAtomic:
      estimate.unshieldFeeInputAtomic ?? estimate.unshieldFeeUsdtAtomic,
    protocolFees: [
      {
        asset: inputFeeAsset,
        amountAtomic:
          estimate.unshieldFeeInputAtomic ?? estimate.unshieldFeeUsdtAtomic,
        label: 'RAILGUN unshield deduction' as const
      },
      ...(publicNative
        ? []
        : [{
            asset: outputFeeAsset,
            amountAtomic:
              estimate.shieldFeeOutputAtomic ?? estimate.shieldFeeWethAtomic,
            label: 'RAILGUN reshield deduction' as const
          }])
    ],
    broadcasterFeeAsset: feeAsset,
    broadcasterFeeUsdtAtomic: estimate.broadcasterFeeUsdtAtomic,
    gasEstimate: estimate.gasEstimate,
    gasPrice: estimate.gasPrice,
    recipientAddress: publicNative ? plan.recipientAddress : undefined,
    walletContextProfile,
    routeLabel: publicNative
      ? 'RAILGUN + direct Uniswap shield out to native ETH'
      : 'RAILGUN + direct Uniswap private swap',
    routeHops: [
      ...plan.publicRoute.map(
        (hop) => `${hop.tokenInSymbol} → ${hop.tokenOutSymbol}`
      ),
      ...(publicNative ? ['WETH → native ETH', 'ETH → active public address'] : [])
    ],
    expiresAt: new Date(
      Math.min(Date.parse(plan.expiresAt), estimate.broadcaster.expiration)
    ).toISOString(),
    userAuthorizationRequired: true,
    automaticFundingStage: false
  }
}

function broadcasterFeeAsset(
  broadcaster: RailgunBroadcasterQuote
): 'usdt' | 'weth' {
  const tokenAddress = broadcaster.tokenAddress.toLowerCase()
  if (tokenAddress === RAILGUN_ETHEREUM_USDT_ADDRESS.toLowerCase()) {
    return 'usdt'
  }
  if (tokenAddress === RAILGUN_ETHEREUM_WETH_ADDRESS.toLowerCase()) {
    return 'weth'
  }
  throw new Error('Reviewed RAILGUN broadcaster fee token is unsupported')
}

function unshieldPreview(
  id: string,
  estimate: Awaited<ReturnType<AnonymousRailgunService['estimateUnshield']>>,
  walletContextProfile: OperationalWalletProfileKind,
  withdrawalActivity?: WithdrawalActivityReport,
  totalInputAtomic?: string
): AnonymousPrivateOperationPreview {
  const native = estimate.kind === 'weth-to-native-eth'
  return {
    version: 1,
    id,
    kind: estimate.kind,
    inputAsset: native ? '0zk-weth' : '0zk-usdt',
    outputAsset: native ? 'eth' : 'usdt',
    inputAmountAtomic: totalInputAtomic ?? estimate.grossPrivateDebitAtomic,
    outputAmountAtomic: estimate.netPublicOutputAtomic,
    minimumOutputAtomic: estimate.netPublicOutputAtomic,
    protocolFeeAtomic: estimate.protocolFeeAtomic,
    protocolFees: [{
      asset: native ? 'weth' : 'usdt',
      amountAtomic: estimate.protocolFeeAtomic,
      label: 'RAILGUN unshield deduction'
    }],
    broadcasterFeeAsset: broadcasterFeeAsset(estimate.broadcaster),
    broadcasterFeeUsdtAtomic: estimate.broadcasterFeeUsdtAtomic,
    gasEstimate: estimate.gasEstimate,
    gasPrice: estimate.gasPrice,
    recipientAddress: estimate.recipientAddress,
    walletContextProfile,
    ...(withdrawalActivity ? { withdrawalActivity } : {}),
    routeLabel: native
      ? 'RAILGUN WETH base-token unshield to native ETH'
      : 'RAILGUN USDT unshield',
    routeHops: native
      ? ['0zk WETH → WETH unshield', 'WETH → native ETH unwrap']
      : ['0zk USDT → public USDT'],
    expiresAt: new Date(estimate.broadcaster.expiration).toISOString(),
    userAuthorizationRequired: true,
    automaticFundingStage: false
  }
}

function privateTransferPreview(
  id: string,
  estimate: RailgunPrivateTransferEstimate,
  walletContextProfile: OperationalWalletProfileKind
): AnonymousPrivateOperationPreview {
  const asset = estimate.asset ?? '0zk-usdt'
  const amountAtomic = estimate.amountAtomic ?? estimate.amountUsdtAtomic
  const symbol = asset === '0zk-weth' ? '0zk ETH' : '0zk USDT'
  return {
    version: 1,
    id,
    kind: asset === '0zk-weth'
      ? 'private-weth-transfer'
      : 'private-usdt-transfer',
    inputAsset: asset,
    outputAsset: asset,
    inputAmountAtomic: amountAtomic,
    outputAmountAtomic: amountAtomic,
    minimumOutputAtomic: amountAtomic,
    protocolFeeAtomic: '0',
    protocolFees: [],
    broadcasterFeeAsset: broadcasterFeeAsset(estimate.broadcaster),
    broadcasterFeeUsdtAtomic: estimate.broadcasterFeeUsdtAtomic,
    gasEstimate: estimate.gasEstimate,
    gasPrice: estimate.gasPrice,
    walletContextProfile,
    privateRecipientAddress: estimate.recipientRailgunAddress,
    routeLabel: `RAILGUN private ${symbol} transfer`,
    routeHops: [`${symbol} → ${symbol}`],
    expiresAt: new Date(estimate.broadcaster.expiration).toISOString(),
    userAuthorizationRequired: true,
    automaticFundingStage: false
  }
}

export class AnonymousPrivateOperationCoordinator {
  readonly #anonymousEngine: WalletEngine
  readonly #publicEngines: Readonly<
    Record<OperationalWalletProfileKind, WalletEngine>
  >
  readonly #service: AnonymousRailgunService
  readonly #planner: Pick<
    RailgunPrivateSwapRoutePlanner,
    'quote' | 'currentGasPrice'
  >
  readonly #providerAccess: AnonymousPrivateProviderAccess
  readonly #railgunDirectory: string
  readonly #onOperationChanged?: AnonymousPrivateOperationObserver
  readonly #unregisterSessionDisposer: () => void
  readonly #runs = new Map<
    string,
    { readonly controller: AbortController; readonly promise: Promise<void> }
  >()
  #initialized = false
  #initializePromise: Promise<void> | undefined

  constructor(options: {
    readonly anonymousEngine: WalletEngine
    readonly publicEngines?: Readonly<
      Record<OperationalWalletProfileKind, WalletEngine>
    >
    readonly service: AnonymousRailgunService
    readonly proxyService: ProxyService
    readonly railgunDirectory: string
    readonly planner?: Pick<
      RailgunPrivateSwapRoutePlanner,
      'quote' | 'currentGasPrice'
    >
    readonly providerAccess?: AnonymousPrivateProviderAccess
    readonly onOperationChanged?: AnonymousPrivateOperationObserver
  }) {
    this.#anonymousEngine = options.anonymousEngine
    this.#publicEngines = options.publicEngines ?? {
      main: options.anonymousEngine,
      agent: options.anonymousEngine,
      anonymous: options.anonymousEngine
    }
    this.#service = options.service
    this.#planner =
      options.planner ?? new RailgunPrivateSwapRoutePlanner(options.proxyService)
    this.#providerAccess = options.providerAccess ?? {
      run: <T>(operation: (provider: JsonRpcProvider) => Promise<T>) =>
        withEvmProvider(EVM_NETWORKS.ethereum, options.proxyService, operation)
    }
    this.#railgunDirectory = options.railgunDirectory
    this.#onOperationChanged = options.onOperationChanged
    this.#unregisterSessionDisposer =
      this.#anonymousEngine.registerSessionDisposer(() => {
        this.#initialized = false
        return this.#stopRuns()
      })
  }

  async previewPrivateSwap(request: {
    readonly amountUsdt?: string
    readonly amount?: string
    readonly inputAsset?: '0zk-usdt' | '0zk-weth'
    readonly walletContextProfile?: OperationalWalletProfileKind
  }, origin: PrivateReviewOrigin = 'desktop'): Promise<AnonymousPrivateOperationPreview> {
    const walletContextProfile = request.walletContextProfile ?? 'anonymous'
    const inputAsset = request.inputAsset ?? '0zk-usdt'
    if (inputAsset !== '0zk-usdt') {
      return this.#previewPrivateWethSwap({
        amount: request.amount ?? request.amountUsdt ?? '',
        walletContextProfile
      }, origin)
    }
    const totalSpend = parseDecimalUnits(
      request.amount ?? request.amountUsdt ?? '',
      6
    )
    if (totalSpend <= 0n) throw new Error('Private swap amount must be positive')
    const id = randomUUID()
    const status = await this.#service.getStatus()
    if (BigInt(status.balances.spendable) < totalSpend) {
      throw new Error('Anonymous spendable 0zk USDT is too low')
    }
    const { plan, estimate } = await this.#quotePrivateUsdtSwapWithinTotal(
      id,
      totalSpend
    )
    const preview = operationPreview(id, plan, estimate, walletContextProfile)
    const now = new Date().toISOString()
    await this.#withJournal(async (journal, entropy) => {
      await journal.create(entropy, {
        reviewOrigin: origin,
        version: 1,
        operation: {
          version: 1,
          id,
          kind: preview.kind,
          stage: 'reviewed',
          preview,
          createdAt: now,
          updatedAt: now
        },
        baselineUsdtSpendableAtomic: status.balances.spendable,
        baselineWethSpendableAtomic: status.wethBalances?.spendable ?? '0',
        baselineUsdtTotalAtomic: privateBalanceTotal(status.balances).toString(),
        baselineWethTotalAtomic: privateBalanceTotal(
          status.wethBalances
        ).toString(),
        privateSwap: { plan, estimate }
      })
    })
    return preview
  }

  async #quotePrivateUsdtSwapWithinTotal(
    operationId: string,
    totalSpend: bigint,
    output: {
      readonly outputMode?: 'private' | 'public-native'
      readonly recipientAddress?: string
    } = {}
  ): Promise<{
    readonly plan: RailgunPrivateSwapRoutePlan
    readonly estimate: RailgunPrivateSwapEstimate
  }> {
    let broadcasterFeeReserve = 0n
    let reviewedBroadcaster: RailgunBroadcasterQuote | undefined
    for (
      let attempt = 0;
      attempt < PRIVATE_SWAP_TOTAL_REVIEW_ATTEMPTS;
      attempt += 1
    ) {
      const grossUsdt = totalSpend - broadcasterFeeReserve
      const amounts = await this.#service.getPrivateSwapAmounts({
        grossUsdtAmountAtomic: grossUsdt.toString()
      })
      const plan = await this.#planner.quote({
        operationId,
        amounts,
        outputMode: output.outputMode,
        recipientAddress: output.recipientAddress
      })
      const estimate = await this.#service.estimatePrivateSwap({
        operationId,
        outputMode: plan.outputMode,
        recipientAddress: plan.recipientAddress,
        grossUsdtAmountAtomic: plan.grossUsdtAmountAtomic,
        minimumWethBeforeShieldAtomic: plan.minimumWethBeforeShieldAtomic,
        crossContractCalls: plan.crossContractCalls,
        gasPrice: plan.gasPrice,
        ...(reviewedBroadcaster ? { reviewedBroadcaster } : {})
      })
      const reviewedGross = BigInt(
        estimate.grossInputAmountAtomic ?? estimate.grossUsdtAmountAtomic
      )
      if (reviewedGross !== grossUsdt) {
        throw new Error('Private swap estimate changed the reviewed input')
      }
      const broadcasterFee = BigInt(estimate.broadcasterFeeUsdtAtomic)
      if (broadcasterFee <= 0n || broadcasterFee >= totalSpend) {
        throw new Error(
          'Private swap total is too low to cover the broadcaster fee'
        )
      }
      reviewedBroadcaster = estimate.broadcaster
      if (broadcasterFee <= broadcasterFeeReserve) return { plan, estimate }
      broadcasterFeeReserve = broadcasterFee
    }
    throw new Error(
      'Private swap broadcaster fee did not stabilize inside the entered total'
    )
  }

  async #previewPrivateWethSwap(request: {
    readonly amount: string
    readonly walletContextProfile: OperationalWalletProfileKind
  }, origin: PrivateReviewOrigin = 'desktop'): Promise<AnonymousPrivateOperationPreview> {
    const gross = parseDecimalUnits(request.amount, 18)
    if (gross <= 0n) throw new Error('Private swap amount must be positive')
    const id = randomUUID()
    const status = await this.#service.getStatus()
    const amounts = await this.#service.getPrivateSwapAmounts({
      direction: 'weth-to-usdt',
      grossInputAmountAtomic: gross.toString(),
      grossUsdtAmountAtomic: gross.toString()
    })
    const plan = await this.#planner.quote({ operationId: id, amounts })
    const minimumOutput =
      plan.minimumOutputBeforeShieldAtomic ??
      plan.minimumWethBeforeShieldAtomic
    const estimate = await this.#service.estimatePrivateSwap({
      operationId: id,
      direction: 'weth-to-usdt',
      grossInputAmountAtomic: plan.grossInputAtomic ?? plan.grossUsdtAmountAtomic,
      grossUsdtAmountAtomic: plan.grossUsdtAmountAtomic,
      minimumOutputBeforeShieldAtomic: minimumOutput,
      minimumWethBeforeShieldAtomic: plan.minimumWethBeforeShieldAtomic,
      crossContractCalls: plan.crossContractCalls,
      gasPrice: plan.gasPrice
    })
    const preview = operationPreview(
      id,
      plan,
      estimate,
      request.walletContextProfile
    )
    const now = new Date().toISOString()
    await this.#withJournal(async (journal, entropy) => {
      await journal.create(entropy, {
        reviewOrigin: origin,
        version: 1,
        operation: {
          version: 1,
          id,
          kind: preview.kind,
          stage: 'reviewed',
          preview,
          createdAt: now,
          updatedAt: now
        },
        baselineUsdtSpendableAtomic: status.balances.spendable,
        baselineWethSpendableAtomic: status.wethBalances?.spendable ?? '0',
        baselineUsdtTotalAtomic: privateBalanceTotal(status.balances).toString(),
        baselineWethTotalAtomic: privateBalanceTotal(
          status.wethBalances
        ).toString(),
        privateSwap: { plan, estimate }
      })
    })
    return preview
  }

  async previewPrivateTransfer(request: {
    readonly recipientRailgunAddress: string
    readonly amountUsdt?: string
    readonly amount?: string
    readonly asset?: '0zk-usdt' | '0zk-weth'
    readonly walletContextProfile?: OperationalWalletProfileKind
  }, origin: PrivateReviewOrigin = 'desktop'): Promise<AnonymousPrivateOperationPreview> {
    const walletContextProfile = request.walletContextProfile ?? 'anonymous'
    const asset = request.asset ?? '0zk-usdt'
    const decimals = asset === '0zk-usdt' ? 6 : 18
    const amount = parseDecimalUnits(request.amount ?? request.amountUsdt ?? '', decimals)
    if (amount <= 0n) throw new Error('Private transfer amount must be positive')
    const id = randomUUID()
    const [status, gasPrice, history] = await Promise.all([
      this.#service.getStatus(),
      this.#planner.currentGasPrice(),
      this.#service.getPrivateHistory()
    ])
    const estimate = await this.#service.estimatePrivateTransfer({
      operationId: id,
      recipientRailgunAddress: request.recipientRailgunAddress,
      asset,
      amountAtomic: amount.toString(),
      gasPrice
    })
    const preview = privateTransferPreview(id, estimate, walletContextProfile)
    const now = new Date().toISOString()
    await this.#withJournal(async (journal, entropy) => {
      await journal.create(entropy, {
        reviewOrigin: origin,
        version: 1,
        operation: {
          version: 1,
          id,
          kind: preview.kind,
          stage: 'reviewed',
          preview,
          createdAt: now,
          updatedAt: now
        },
        baselineUsdtSpendableAtomic: status.balances.spendable,
        baselineWethSpendableAtomic: status.wethBalances?.spendable ?? '0',
        baselineUsdtTotalAtomic: privateBalanceTotal(status.balances).toString(),
        baselineWethTotalAtomic: privateBalanceTotal(
          status.wethBalances
        ).toString(),
        privateTransfer: {
          estimate,
          baselineHistoryTxids: history.map((item) => item.txid)
        }
      })
    })
    return preview
  }

  async #previewUsdtToNativeEth(request: {
    readonly amount: string
    readonly destinationProfile: OperationalWalletProfileKind
  }, origin: PrivateReviewOrigin = 'desktop'): Promise<AnonymousPrivateOperationPreview> {
    const totalSpend = parseDecimalUnits(request.amount, 6)
    if (totalSpend <= 0n) {
      throw new Error('0zk USDT shield-out amount must be positive')
    }
    const [privateWallet, destinationWallet, status] = await Promise.all([
      this.#anonymousEngine.getStatus(),
      this.#publicEngines[request.destinationProfile].getStatus(),
      this.#service.getStatus()
    ])
    if (!privateWallet.unlocked || !privateWallet.profile) {
      throw new Error('Unlock the shared 0zk account before reviewing a shield out')
    }
    if (!destinationWallet.unlocked || !destinationWallet.profile) {
      throw new Error(
        `Unlock ${request.destinationProfile} before reviewing a shield out`
      )
    }
    if (BigInt(status.balances.spendable) < totalSpend) {
      throw new Error('Anonymous spendable 0zk USDT is too low')
    }
    const id = randomUUID()
    const { plan, estimate } = await this.#quotePrivateUsdtSwapWithinTotal(
      id,
      totalSpend,
      {
        outputMode: 'public-native',
        recipientAddress: destinationWallet.profile.evmAddress
      }
    )
    const preview = operationPreview(
      id,
      plan,
      estimate,
      request.destinationProfile
    )
    const now = new Date().toISOString()
    await this.#withJournal(async (journal, entropy) => {
      await journal.create(entropy, {
        reviewOrigin: origin,
        version: 1,
        operation: {
          version: 1,
          id,
          kind: preview.kind,
          stage: 'reviewed',
          preview,
          createdAt: now,
          updatedAt: now
        },
        baselineUsdtSpendableAtomic: status.balances.spendable,
        baselineWethSpendableAtomic: status.wethBalances?.spendable ?? '0',
        baselineUsdtTotalAtomic: privateBalanceTotal(status.balances).toString(),
        baselineWethTotalAtomic: privateBalanceTotal(
          status.wethBalances
        ).toString(),
        privateSwap: { plan, estimate }
      })
    })
    return preview
  }

  async #estimateDirectUnshieldWithinTotal(request: {
    readonly operationId: string
    readonly kind: RailgunUnshieldKind
    readonly totalSpendAtomic: bigint
    readonly recipientAddress: string
    readonly gasPrice: string
  }): Promise<RailgunUnshieldEstimate> {
    const inputFeeAsset = request.kind === 'weth-to-native-eth'
      ? 'weth'
      : 'usdt'
    let broadcasterFeeReserve = 0n
    let reviewedBroadcaster: RailgunBroadcasterQuote | undefined
    for (
      let attempt = 0;
      attempt < PRIVATE_SWAP_TOTAL_REVIEW_ATTEMPTS;
      attempt += 1
    ) {
      const grossPrivateDebit =
        request.totalSpendAtomic - broadcasterFeeReserve
      const amounts = await this.#service.getUnshieldAmounts({
        grossPrivateDebitAtomic: grossPrivateDebit.toString()
      })
      const cost = await this.#service.estimateUnshieldCost({
        operationId: request.operationId,
        kind: request.kind,
        grossPrivateDebitAtomic: amounts.grossPrivateDebitAtomic,
        recipientAddress: request.recipientAddress,
        gasPrice: request.gasPrice,
        ...(reviewedBroadcaster ? { reviewedBroadcaster } : {})
      })
      if (
        cost.grossPrivateDebitAtomic !== amounts.grossPrivateDebitAtomic ||
        cost.protocolFeeAtomic !== amounts.protocolFeeAtomic ||
        cost.netPublicOutputAtomic !== amounts.netPublicOutputAtomic
      ) {
        throw new Error('Unshield cost changed the official total-spend amounts')
      }
      const feeAsset = broadcasterFeeAsset(cost.broadcaster)
      const finalize = () => this.#service.estimateUnshield({
        operationId: request.operationId,
        kind: request.kind,
        targetNetOutputAtomic: amounts.netPublicOutputAtomic,
        recipientAddress: request.recipientAddress,
        gasPrice: request.gasPrice,
        reviewedCost: cost
      })
      const broadcasterFee = BigInt(cost.broadcasterFeeUsdtAtomic)
      if (broadcasterFee <= 0n) {
        throw new Error('Shield-out broadcaster fee is invalid')
      }
      if (
        feeAsset === inputFeeAsset &&
        broadcasterFee >= request.totalSpendAtomic
      ) {
        throw new Error('Shield-out total is too low to cover the broadcaster fee')
      }
      reviewedBroadcaster = cost.broadcaster
      // A fee paid in the other private asset is separate from the entered
      // input-asset total. The official SDK accepts an independent fee token,
      // so keep the complete entered amount available for the unshield.
      if (feeAsset !== inputFeeAsset) return finalize()
      if (broadcasterFee <= broadcasterFeeReserve) return finalize()
      broadcasterFeeReserve = broadcasterFee
    }
    throw new Error(
      'Shield-out broadcaster fee did not stabilize inside the entered total'
    )
  }

  async previewUnshield(request: {
    readonly kind: AnonymousShieldOutKind
    readonly netOutput?: string
    readonly amount?: string
    readonly destinationProfile?: OperationalWalletProfileKind
  }, origin: PrivateReviewOrigin = 'desktop'): Promise<AnonymousPrivateOperationPreview> {
    if (!['usdt', 'weth-to-native-eth', 'usdt-to-native-eth'].includes(request.kind)) {
      throw new Error('Unshield kind is invalid')
    }
    const destinationProfile = request.destinationProfile ?? 'anonymous'
    if (request.kind === 'usdt-to-native-eth') {
      return this.#previewUsdtToNativeEth({
        amount: request.amount ?? '',
        destinationProfile
      }, origin)
    }
    const kind: RailgunUnshieldKind = request.kind
    const decimals = kind === 'usdt' ? 6 : 18
    const totalSpendMode = request.amount !== undefined
    const requestedAmount = parseDecimalUnits(
      totalSpendMode ? request.amount ?? '' : request.netOutput ?? '',
      decimals
    )
    if (requestedAmount <= 0n) {
      throw new Error(
        totalSpendMode
          ? 'Shield-out total spend must be positive'
          : 'Unshield net output must be positive'
      )
    }
    const [privateWallet, destinationWallet] = await Promise.all([
      this.#anonymousEngine.getStatus(),
      this.#publicEngines[destinationProfile].getStatus()
    ])
    if (!privateWallet.unlocked || !privateWallet.profile) {
      throw new Error('Unlock the shared 0zk account before reviewing an unshield')
    }
    if (!destinationWallet.unlocked || !destinationWallet.profile) {
      throw new Error(`Unlock ${destinationProfile} before reviewing an unshield`)
    }
    const id = randomUUID()
    const [status, gasPrice] = await Promise.all([
      this.#service.getStatus(),
      this.#planner.currentGasPrice()
    ])
    const available = kind === 'usdt'
      ? BigInt(status.balances.spendable)
      : BigInt(status.wethBalances?.spendable ?? '0')
    if (totalSpendMode && available < requestedAmount) {
      throw new Error(
        kind === 'usdt'
          ? 'Anonymous spendable 0zk USDT is too low'
          : 'Anonymous spendable 0zk ETH is too low'
      )
    }
    const estimate = totalSpendMode
      ? await this.#estimateDirectUnshieldWithinTotal({
          operationId: id,
          kind,
          totalSpendAtomic: requestedAmount,
          recipientAddress: destinationWallet.profile.evmAddress,
          gasPrice
        })
      : await this.#service.estimateUnshield({
          operationId: id,
          kind,
          targetNetOutputAtomic: requestedAmount.toString(),
          recipientAddress: destinationWallet.profile.evmAddress,
          gasPrice
        })
    const feeAsset = broadcasterFeeAsset(estimate.broadcaster)
    const inputFeeAsset = kind === 'usdt' ? 'usdt' : 'weth'
    const broadcasterFee = BigInt(estimate.broadcasterFeeUsdtAtomic)
    const grossPrivateDebit = BigInt(estimate.grossPrivateDebitAtomic)
    const inputRequired = grossPrivateDebit +
      (feeAsset === inputFeeAsset ? broadcasterFee : 0n)
    if (available < inputRequired) {
      throw new Error(
        kind === 'usdt'
          ? 'Anonymous spendable 0zk USDT is too low'
          : 'Anonymous spendable 0zk ETH is too low'
      )
    }
    if (
      feeAsset === 'usdt' &&
      inputFeeAsset !== 'usdt' &&
      BigInt(status.balances.spendable) < broadcasterFee
    ) {
      throw new Error(
        'No approved WETH RAILGUN broadcaster is available and Anonymous spendable 0zk USDT cannot pay the fallback broadcaster fee'
      )
    }
    if (
      feeAsset === 'weth' &&
      inputFeeAsset !== 'weth' &&
      BigInt(status.wethBalances?.spendable ?? '0') < broadcasterFee
    ) {
      throw new Error(
        'No approved USDT RAILGUN broadcaster is available and Anonymous spendable 0zk ETH cannot pay the fallback broadcaster fee'
      )
    }
    const ownTransactionHashes = await this.#withJournal(
      async (journal, entropy) =>
        (await journal.list(entropy))
          .map((record) => record.operation.publicTransactionHash)
          .filter((hash): hash is string => Boolean(hash))
    )
    const withdrawalActivity = await this.#service.scanWithdrawalActivity({
      asset: kind === 'usdt' ? '0zk-usdt' : '0zk-weth',
      selectedNoteEligibilityBlocks: estimate.selectedNotes.map(
        (note) => note.eligibilityBlock
      ),
      ownTransactionHashes
    })
    const preview = unshieldPreview(
      id,
      estimate,
      destinationProfile,
      withdrawalActivity,
      totalSpendMode ? requestedAmount.toString() : undefined
    )
    const now = new Date().toISOString()
    await this.#withJournal(async (journal, entropy) => {
      await journal.create(entropy, {
        reviewOrigin: origin,
        version: 1,
        operation: {
          version: 1,
          id,
          kind: preview.kind,
          stage: 'reviewed',
          preview,
          createdAt: now,
          updatedAt: now
        },
        baselineUsdtSpendableAtomic: status.balances.spendable,
        baselineWethSpendableAtomic: status.wethBalances?.spendable ?? '0',
        baselineUsdtTotalAtomic: privateBalanceTotal(status.balances).toString(),
        baselineWethTotalAtomic: privateBalanceTotal(
          status.wethBalances
        ).toString(),
        unshield: { estimate }
      })
    })
    return preview
  }

  async authorize(
    operationId: string,
    expectedWalletContextProfile: OperationalWalletProfileKind = 'anonymous',
    origin: PrivateReviewOrigin = 'desktop'
  ): Promise<AnonymousPrivateOperation> {
    if (!/^[a-zA-Z0-9:_-]{8,160}$/u.test(operationId)) {
      throw new Error('Private operation identity is invalid')
    }
    let authorized: AnonymousPrivateOperationRecord | undefined
    await this.#withJournal(async (journal, entropy) => {
      const current = await journal.get(entropy, operationId)
      if (!current || current.operation.stage !== 'reviewed') {
        throw new Error('Private operation is not awaiting authorization')
      }
      if (current.reviewOrigin !== origin) {
        throw new Error('Private review belongs to a different approval channel; request a fresh review')
      }
      if (current.operation.preview.walletContextProfile !== expectedWalletContextProfile) {
        throw new Error('Active wallet changed after private review')
      }
      if (Date.parse(current.operation.preview.expiresAt) <= Date.now() + 40_000) {
        throw new Error('Private operation review expired; request a fresh quote')
      }
      await this.#assertBalance(current)
      authorized = await journal.transition(entropy, operationId, 'authorized')
    })
    this.#launch(operationId)
    return structuredClone(authorized!.operation)
  }

  async listOperations(
    profile: OperationalWalletProfileKind = 'anonymous',
    origin: PrivateReviewOrigin = 'desktop'
  ): Promise<readonly AnonymousPrivateOperation[]> {
    if (origin === 'desktop') await this.initialize()
    return this.#withJournal(async (journal, entropy) =>
      (await journal.list(entropy))
        .filter((record) =>
          (record.operation.preview.walletContextProfile ?? 'anonymous') === profile &&
          (record.reviewOrigin === origin ||
            (origin === 'desktop' && !record.reviewOrigin && record.operation.stage !== 'reviewed'))
        )
        .map((record) => structuredClone(record.operation))
    )
  }

  async waitForRun(operationId: string): Promise<void> {
    await this.#runs.get(operationId)?.promise
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return
    if (this.#initializePromise) return this.#initializePromise
    this.#initializePromise = this.#withJournal(async (journal, entropy) => {
      const records = await journal.list(entropy)
      for (const record of records) {
        if (
          ['authorized', 'proof-generating', 'proof-ready', 'broadcasting', 'confirming'].includes(
            record.operation.stage
          ) ||
          (record.operation.stage === 'failed' &&
            record.operation.recoverable &&
            !privateFailureRequiresFreshReview(record.operation.error))
        ) {
          this.#launch(record.operation.id)
        }
      }
      this.#initialized = true
    })
      .catch((error: unknown) => {
        if (!/Unlock Anonymous/iu.test(cleanError(error))) throw error
      })
      .finally(() => {
        this.#initializePromise = undefined
      })
    return this.#initializePromise
  }

  async dispose(): Promise<void> {
    this.#unregisterSessionDisposer()
    await this.#stopRuns()
  }

  async #assertBalance(record: AnonymousPrivateOperationRecord): Promise<void> {
    const status = await this.#service.refreshBalances()
    const usdt = BigInt(status.balances.spendable)
    const weth = BigInt(status.wethBalances?.spendable ?? '0')
    const fee = BigInt(record.operation.preview.broadcasterFeeUsdtAtomic)
    if (record.privateSwap) {
      const estimate = record.privateSwap.estimate
      const feeAsset = broadcasterFeeAsset(estimate.broadcaster)
      const amount = BigInt(
        estimate.grossInputAmountAtomic ?? estimate.grossUsdtAmountAtomic
      )
      if ((estimate.direction ?? 'usdt-to-weth') === 'weth-to-usdt') {
        const wethNeeded = amount + (feeAsset === 'weth' ? fee : 0n)
        if (weth < wethNeeded) {
          throw new Error('Anonymous spendable 0zk ETH is too low')
        }
        if (feeAsset === 'usdt' && usdt < fee) {
          throw new Error('Anonymous spendable 0zk USDT cannot pay the broadcaster')
        }
        return
      }
      const needed = amount + (feeAsset === 'usdt' ? fee : 0n)
      if (usdt < needed) throw new Error('Anonymous spendable 0zk USDT is too low')
      return
    }
    if (record.privateTransfer) {
      const estimate = record.privateTransfer.estimate
      const feeAsset = broadcasterFeeAsset(estimate.broadcaster)
      const amount = BigInt(estimate.amountAtomic ?? estimate.amountUsdtAtomic)
      if ((estimate.asset ?? '0zk-usdt') === '0zk-weth') {
        const wethNeeded = amount + (feeAsset === 'weth' ? fee : 0n)
        if (weth < wethNeeded) {
          throw new Error('Anonymous spendable 0zk ETH is too low')
        }
        if (feeAsset === 'usdt' && usdt < fee) {
          throw new Error('Anonymous spendable 0zk USDT cannot pay the broadcaster')
        }
        return
      }
      const needed = amount + (feeAsset === 'usdt' ? fee : 0n)
      if (usdt < needed) throw new Error('Anonymous spendable 0zk USDT is too low')
      return
    }
    const estimate = record.unshield!.estimate
    const feeAsset = broadcasterFeeAsset(estimate.broadcaster)
    if (estimate.kind === 'usdt') {
      const needed = BigInt(estimate.grossPrivateDebitAtomic) +
        (feeAsset === 'usdt' ? fee : 0n)
      if (usdt < needed) {
        throw new Error('Anonymous spendable 0zk USDT is too low')
      }
      if (feeAsset === 'weth' && weth < fee) {
        throw new Error('Anonymous spendable 0zk ETH cannot pay the broadcaster')
      }
      return
    }
    const needed = BigInt(estimate.grossPrivateDebitAtomic) +
      (feeAsset === 'weth' ? fee : 0n)
    if (weth < needed) {
      throw new Error('Anonymous spendable 0zk WETH is too low')
    }
    if (feeAsset === 'usdt' && usdt < fee) {
      throw new Error('Anonymous spendable 0zk USDT cannot pay the broadcaster')
    }
  }

  #launch(operationId: string): void {
    if (this.#runs.has(operationId)) return
    const controller = new AbortController()
    const promise = this.#run(operationId, controller.signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.#runs.get(operationId)?.controller === controller) {
          this.#runs.delete(operationId)
        }
      })
    this.#runs.set(operationId, { controller, promise })
  }

  async #run(operationId: string, signal: AbortSignal): Promise<void> {
    try {
      let record = await this.#loadRecord(operationId)
      if (record.operation.stage === 'failed') {
        if (privateFailureRequiresFreshReview(record.operation.error)) return
        const resumeStage = record.operation.publicTransactionHash
          ? 'confirming'
          : record.prepared
            ? 'proof-ready'
            : 'authorized'
        record = await this.#transition(operationId, resumeStage)
      }
      if (record.operation.stage === 'authorized') {
        record = await this.#transition(operationId, 'proof-generating')
      }
      if (record.operation.stage === 'proof-generating') {
        if (!record.prepared) {
          const prepared = record.privateSwap
            ? await this.#service.preparePrivateSwap(
                {
                  operationId,
                  direction:
                    record.privateSwap.plan.direction ?? 'usdt-to-weth',
                  outputMode:
                    record.privateSwap.plan.outputMode ?? 'private',
                  recipientAddress:
                    record.privateSwap.plan.recipientAddress,
                  grossInputAmountAtomic:
                    record.privateSwap.plan.grossInputAtomic ??
                    record.privateSwap.plan.grossUsdtAmountAtomic,
                  grossUsdtAmountAtomic:
                    record.privateSwap.plan.grossUsdtAmountAtomic,
                  minimumOutputBeforeShieldAtomic:
                    record.privateSwap.plan.minimumOutputBeforeShieldAtomic ??
                    record.privateSwap.plan.minimumWethBeforeShieldAtomic,
                  minimumWethBeforeShieldAtomic:
                    record.privateSwap.plan.minimumWethBeforeShieldAtomic,
                  crossContractCalls:
                    record.privateSwap.plan.crossContractCalls,
                  gasPrice: record.privateSwap.plan.gasPrice,
                  estimate: record.privateSwap.estimate
                } satisfies RailgunPreparePrivateSwapRequest,
                record.privateSwap.plan
              )
            : record.privateTransfer
              ? await this.#service.preparePrivateTransfer({
                  operationId,
                  recipientRailgunAddress:
                    record.privateTransfer.estimate.recipientRailgunAddress,
                  asset:
                    record.privateTransfer.estimate.asset ?? '0zk-usdt',
                  amountAtomic:
                    record.privateTransfer.estimate.amountAtomic ??
                    record.privateTransfer.estimate.amountUsdtAtomic,
                  amountUsdtAtomic:
                    record.privateTransfer.estimate.amountUsdtAtomic,
                  gasPrice: record.privateTransfer.estimate.gasPrice,
                  estimate: record.privateTransfer.estimate
                } satisfies RailgunPreparePrivateTransferRequest)
            : await this.#service.prepareUnshield({
                operationId,
                kind: record.unshield!.estimate.kind,
                targetNetOutputAtomic:
                  record.unshield!.estimate.targetNetOutputAtomic,
                recipientAddress: record.unshield!.estimate.recipientAddress,
                gasPrice: record.unshield!.estimate.gasPrice,
                estimate: record.unshield!.estimate
              } satisfies RailgunPrepareUnshieldRequest)
          record = await this.#savePrepared(operationId, prepared)
        } else {
          record = await this.#transition(operationId, 'proof-ready')
        }
      }
      if (signal.aborted) return
      if (record.operation.stage === 'proof-ready') {
        record = await this.#transition(operationId, 'broadcasting')
      }
      if (signal.aborted) return
      if (record.operation.stage === 'broadcasting') {
        if (!record.prepared) throw new Error('Private proof checkpoint is missing')
        const result = await this.#service.broadcastPrivateTransaction(
          { prepared: record.prepared },
          record.privateSwap
            ? { kind: 'private-swap', plan: record.privateSwap.plan }
            : record.privateTransfer
              ? {
                  kind: 'private-transfer',
                  estimate: record.privateTransfer.estimate
                }
            : { kind: 'unshield', estimate: record.unshield!.estimate }
        )
        record = await this.#transition(operationId, 'confirming', {
          publicTransactionHash: result.transactionHash,
          submittedAt: result.submittedAt
        })
      }
      if (record.operation.stage === 'confirming') {
        if (!record.operation.publicTransactionHash) {
          throw new Error('Private operation transaction hash is missing')
        }
        const receipt = await this.#waitForReceipt(
          record.operation.publicTransactionHash,
          signal
        )
        if (
          record.operation.kind === 'private-usdt-to-weth' ||
          record.operation.kind === 'private-weth-to-usdt' ||
          record.operation.kind === 'weth-to-native-eth' ||
          record.operation.kind === 'usdt-to-native-eth'
        ) {
          const checked = await this.#service.validateRelayAdaptReceipt({
            operationId,
            logs: receipt.logs.map((log) => ({
              address: log.address,
              topics: [...log.topics],
              data: log.data
            }))
          })
          if (!checked.succeeded) {
            throw new Error(checked.error ?? 'Relay Adapt embedded call failed')
          }
        }
        const settlement = await this.#verifyPostSettlement(
          record,
          receipt,
          signal
        )
        await this.#transition(operationId, 'confirmed', {
          confirmedAt: new Date().toISOString(),
          blockNumber: receipt.blockNumber,
          networkFeeWei: (receipt.gasUsed * receipt.gasPrice).toString(),
          ...settlement
        })
      }
    } catch (error) {
      if (signal.aborted) return
      await this.#fail(operationId, error).catch(() => undefined)
      throw error
    }
  }

  async #waitForReceipt(transactionHash: string, signal: AbortSignal) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < RECEIPT_TIMEOUT_MS) {
      if (signal.aborted) throw new Error('Private operation stopped')
      let result: TransactionReceipt | undefined
      try {
        result = await this.#providerAccess.run(async (provider) => {
          const receipt = await provider.getTransactionReceipt(transactionHash)
          if (!receipt) return undefined
          if (receipt.status !== 1) {
            throw new Error('Private transaction reverted')
          }
          const block = await provider.getBlockNumber()
          return block >= receipt.blockNumber + CONFIRMATIONS - 1
            ? receipt
            : undefined
        })
      } catch (error) {
        if (!isRetryablePrivateObservationError(error)) throw error
      }
      if (result) return result
      await wait(RECEIPT_POLL_MS, signal)
    }
    throw new Error('Private transaction confirmation timed out')
  }

  async #verifyPostSettlement(
    record: AnonymousPrivateOperationRecord,
    receipt: TransactionReceipt,
    signal: AbortSignal
  ): Promise<Pick<
    AnonymousPrivateOperation,
    | 'settledOutputAtomic'
    | 'settledPrivateUsdtDebitAtomic'
    | 'settledPrivateWethDebitAtomic'
    | 'settledPrivateUsdtRemainderAtomic'
    | 'settledPrivateWethRemainderAtomic'
    | 'settledPrivateHistoryTxids'
  >> {
    const baselineUsdt = BigInt(record.baselineUsdtTotalAtomic)
    const baselineWeth = BigInt(record.baselineWethTotalAtomic)
    const broadcasterFee = BigInt(
      record.operation.preview.broadcasterFeeUsdtAtomic
    )
    if (record.unshield) {
      const settled = await this.#verifyPublicUnshieldOutput(
        record.unshield.estimate,
        receipt,
        signal
      )
      const feeAsset = broadcasterFeeAsset(record.unshield.estimate.broadcaster)
      const grossDebit = BigInt(record.unshield.estimate.grossPrivateDebitAtomic)
      const wethDebit =
        (record.unshield.estimate.kind === 'weth-to-native-eth'
          ? grossDebit
          : 0n) +
        (feeAsset === 'weth' ? broadcasterFee : 0n)
      const usdtDebit =
        (record.unshield.estimate.kind === 'usdt' ? grossDebit : 0n) +
        (feeAsset === 'usdt' ? broadcasterFee : 0n)
      return this.#waitForExactPrivateSettlement({
        signal,
        transactionHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        baselineUsdt,
        baselineWeth,
        expectedUsdtDebit: usdtDebit,
        expectedWethDebit: wethDebit,
        settledOutputAtomic: settled.toString(),
        requireWethSpendableIncrease: 0n,
        baselineWethSpendable: BigInt(record.baselineWethSpendableAtomic)
      })
    }

    if (record.privateTransfer) {
      const transfer = record.privateTransfer.estimate
      const asset = transfer.asset ?? '0zk-usdt'
      const feeAsset = broadcasterFeeAsset(transfer.broadcaster)
      const amount = BigInt(transfer.amountAtomic ?? transfer.amountUsdtAtomic)
      return this.#waitForExactPrivateSettlement({
        signal,
        transactionHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        baselineUsdt,
        baselineWeth,
        expectedUsdtDebit:
          (asset === '0zk-usdt' ? amount : 0n) +
          (feeAsset === 'usdt' ? broadcasterFee : 0n),
        expectedWethDebit:
          (asset === '0zk-weth' ? amount : 0n) +
          (feeAsset === 'weth' ? broadcasterFee : 0n),
        settledOutputAtomic: amount.toString(),
        requireWethSpendableIncrease: 0n,
        baselineWethSpendable: BigInt(record.baselineWethSpendableAtomic),
        privateTransferHistory: {
          baselineTxids: record.privateTransfer.baselineHistoryTxids,
          recipientRailgunAddress:
            transfer.recipientRailgunAddress,
          asset,
          amountAtomic: amount,
          broadcasterFeeAsset: feeAsset,
          broadcasterFeeUsdtAtomic: broadcasterFee,
          blockNumber: receipt.blockNumber
        }
      })
    }

    const swap = record.privateSwap!.estimate
    const swapPlan = record.privateSwap!.plan
    const direction = swap.direction ?? 'usdt-to-weth'
    const feeAsset = broadcasterFeeAsset(swap.broadcaster)
    const gross = BigInt(
      swap.grossInputAmountAtomic ?? swap.grossUsdtAmountAtomic
    )
    if ((swap.outputMode ?? 'private') === 'public-native') {
      const recipientAddress = swapPlan.recipientAddress
      if (!recipientAddress) {
        throw new Error('Reviewed public native exit recipient is missing')
      }
      const minimumPublicOutput = BigInt(
        swap.minimumOutputBeforeShieldAtomic ??
          swap.minimumWethBeforeShieldAtomic
      )
      const settled = await this.#verifyNativeEthOutput(
        recipientAddress,
        receipt,
        minimumPublicOutput,
        false,
        signal
      )
      return this.#waitForExactPrivateSettlement({
        signal,
        transactionHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        baselineUsdt,
        baselineWeth,
        expectedUsdtDebit: broadcasterFee + gross,
        expectedWethDebit: 0n,
        settledOutputAtomic: settled.toString(),
        requireWethSpendableIncrease: 0n,
        baselineWethSpendable: BigInt(record.baselineWethSpendableAtomic)
      })
    }
    const minimumOutput = BigInt(
      swap.minimumPrivateOutputAtomic ?? swap.minimumPrivateWethAtomic
    )
    return this.#waitForExactPrivateSettlement({
      signal,
      transactionHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      baselineUsdt,
      baselineWeth,
      expectedUsdtDebit:
        (direction === 'usdt-to-weth' ? gross : 0n) +
        (feeAsset === 'usdt' ? broadcasterFee : 0n),
      expectedWethDebit:
        (direction === 'weth-to-usdt' ? gross : 0n) +
        (feeAsset === 'weth' ? broadcasterFee : 0n),
      privateOutput: {
        asset: direction === 'weth-to-usdt' ? '0zk-usdt' : '0zk-weth',
        minimumAtomic: minimumOutput,
        baselineSpendableAtomic: direction === 'weth-to-usdt'
          ? BigInt(record.baselineUsdtSpendableAtomic)
          : BigInt(record.baselineWethSpendableAtomic),
        spendableDebitAtomic:
          direction === 'weth-to-usdt' && feeAsset === 'usdt'
            ? broadcasterFee
            : 0n
      },
      requireWethSpendableIncrease: 0n,
      baselineWethSpendable: BigInt(record.baselineWethSpendableAtomic)
    })
  }

  async #waitForExactPrivateSettlement(input: {
    readonly signal: AbortSignal
    readonly transactionHash: string
    readonly blockNumber: number
    readonly baselineUsdt: bigint
    readonly baselineWeth: bigint
    readonly expectedUsdtDebit: bigint
    readonly expectedWethDebit: bigint
    readonly settledOutputAtomic?: string
    readonly requireWethSpendableIncrease: bigint
    readonly baselineWethSpendable: bigint
    readonly privateOutput?: {
      readonly asset: '0zk-usdt' | '0zk-weth'
      readonly minimumAtomic: bigint
      readonly baselineSpendableAtomic: bigint
      readonly spendableDebitAtomic?: bigint
    }
    readonly privateTransferHistory?: {
      readonly baselineTxids: readonly string[]
      readonly recipientRailgunAddress: string
      readonly asset: '0zk-usdt' | '0zk-weth'
      readonly amountAtomic: bigint
      readonly broadcasterFeeAsset: 'usdt' | 'weth'
      readonly broadcasterFeeUsdtAtomic: bigint
      readonly blockNumber: number
    }
  }): Promise<Pick<
    AnonymousPrivateOperation,
    | 'settledOutputAtomic'
    | 'settledPrivateUsdtDebitAtomic'
    | 'settledPrivateWethDebitAtomic'
    | 'settledPrivateUsdtRemainderAtomic'
    | 'settledPrivateWethRemainderAtomic'
    | 'settledPrivateHistoryTxids'
  >> {
    if (
      input.expectedUsdtDebit > input.baselineUsdt ||
      input.expectedWethDebit > input.baselineWeth
    ) {
      throw new Error('Reviewed private debit exceeds the shielded baseline')
    }
    const expectedUsdtRemainder =
      input.baselineUsdt - input.expectedUsdtDebit
    const expectedWethRemainder =
      input.baselineWeth - input.expectedWethDebit
    const startedAt = Date.now()
    while (Date.now() - startedAt < BALANCE_SETTLE_TIMEOUT_MS) {
      let status: Awaited<
        ReturnType<AnonymousRailgunService['refreshBalances']>
      >
      try {
        status = await this.#service.refreshBalances()
      } catch (error) {
        if (!isRetryablePrivateObservationError(error)) throw error
        await wait(RECEIPT_POLL_MS, input.signal)
        continue
      }
      const usdtTotal = privateBalanceTotal(status.balances)
      const wethTotal = privateBalanceTotal(status.wethBalances)
      if (
        usdtTotal < expectedUsdtRemainder ||
        wethTotal < expectedWethRemainder
      ) {
        throw new Error('Confirmed private debit exceeds reviewed amount')
      }
      const wethSpendable = BigInt(status.wethBalances?.spendable ?? '0')
      const usdtSpendable = BigInt(status.balances.spendable)
      const outputAsset = input.privateOutput?.asset ??
        (input.requireWethSpendableIncrease > 0n ? '0zk-weth' : undefined)
      const minimumOutput = input.privateOutput?.minimumAtomic ??
        input.requireWethSpendableIncrease
      const usdtCredit = usdtTotal - expectedUsdtRemainder
      const wethCredit = wethTotal - expectedWethRemainder
      const exactDebits = outputAsset === '0zk-usdt'
        ? usdtTotal >= expectedUsdtRemainder &&
          wethTotal === expectedWethRemainder
        : outputAsset === '0zk-weth'
          ? usdtTotal === expectedUsdtRemainder &&
            wethTotal >= expectedWethRemainder
          : usdtTotal === expectedUsdtRemainder &&
            wethTotal === expectedWethRemainder
      const privateOutputSpendable = !outputAsset ||
        (outputAsset === '0zk-usdt'
          ? usdtCredit >= minimumOutput &&
            usdtSpendable >=
              (input.privateOutput?.baselineSpendableAtomic ?? 0n) -
                (input.privateOutput?.spendableDebitAtomic ?? 0n) +
                minimumOutput
          : wethCredit >= minimumOutput &&
            wethSpendable >=
              (input.privateOutput?.baselineSpendableAtomic ??
                input.baselineWethSpendable) + minimumOutput)
      if (privateOutputSpendable) {
        let debitsObserved = exactDebits
        let settledPrivateHistoryTxids: readonly string[] | undefined
        if (input.privateTransferHistory) {
          try {
            settledPrivateHistoryTxids = await this.#privateTransferHistoryMatch(
              input.privateTransferHistory
            )
          } catch (error) {
            if (!isRetryablePrivateObservationError(error)) throw error
            await wait(RECEIPT_POLL_MS, input.signal)
            continue
          }
          if (!settledPrivateHistoryTxids) {
            await wait(RECEIPT_POLL_MS, input.signal)
            continue
          }
          // Official private history matched our exact sent amount and fee,
          // and no debit overrun occurred; an unrelated incoming deposit may
          // have raised the total balance above the baseline remainder.
          debitsObserved = true
        } else if (
          !debitsObserved &&
          typeof this.#service.getPrivateHistory === 'function'
        ) {
          try {
            debitsObserved = await this.#historyShowsConfirmedSpend(
              input.transactionHash,
              input.blockNumber
            )
          } catch (error) {
            if (!isRetryablePrivateObservationError(error)) throw error
            await wait(RECEIPT_POLL_MS, input.signal)
            continue
          }
        }
        if (debitsObserved) {
          const settledOutputAtomic = input.settledOutputAtomic ??
            (outputAsset === '0zk-usdt' ? usdtCredit : wethCredit).toString()
          return {
            settledOutputAtomic,
            settledPrivateUsdtDebitAtomic: input.expectedUsdtDebit.toString(),
            ...(input.expectedWethDebit > 0n
              ? {
                  settledPrivateWethDebitAtomic:
                    input.expectedWethDebit.toString()
                }
              : {}),
            settledPrivateUsdtRemainderAtomic: usdtTotal.toString(),
            settledPrivateWethRemainderAtomic: wethTotal.toString(),
            ...(settledPrivateHistoryTxids
              ? { settledPrivateHistoryTxids }
              : {})
          }
        }
      }
      await wait(RECEIPT_POLL_MS, input.signal)
    }
    throw new Error(
      (input.privateOutput || input.requireWethSpendableIncrease > 0n)
        ? 'Confirmed private swap did not reconcile as spendable private output'
        : input.privateTransferHistory
          ? 'Confirmed private transfer did not reconcile official private history'
        : 'Confirmed unshield did not reconcile the exact shielded remainder'
    )
  }

  async #historyShowsConfirmedSpend(
    transactionHash: string,
    blockNumber: number
  ): Promise<boolean> {
    const expectedTxid = transactionHash.toLowerCase()
    const history = await this.#service.getPrivateHistory()
    return history.some(
      (item) =>
        item.txid.toLowerCase() === expectedTxid ||
        (item.blockNumber === blockNumber &&
          (item.unshielded.length > 0 || item.sent.length > 0))
    )
  }

  async #privateTransferHistoryMatch(input: {
    readonly baselineTxids: readonly string[]
    readonly recipientRailgunAddress: string
    readonly asset: '0zk-usdt' | '0zk-weth'
    readonly amountAtomic: bigint
    readonly broadcasterFeeAsset: 'usdt' | 'weth'
    readonly broadcasterFeeUsdtAtomic: bigint
    readonly blockNumber: number
  }): Promise<readonly string[] | undefined> {
    const baseline = new Set(input.baselineTxids.map((txid) => txid.toLowerCase()))
    const candidates = (await this.#service.getPrivateHistory()).filter(
      (item) =>
        !baseline.has(item.txid.toLowerCase()) &&
        item.blockNumber === input.blockNumber &&
        (item.sent.length > 0 || item.unshielded.length > 0)
    )
    if (candidates.length === 0) return undefined
    if (
      candidates.some(
        (item) =>
          item.unshielded.length > 0 ||
          item.sent.some(
            (amount) =>
              amount.asset !== input.asset ||
              amount.counterpartyAddress?.toLowerCase() !==
                input.recipientRailgunAddress.toLowerCase()
          )
      )
    ) {
      throw new Error('Confirmed private transfer history differs from review')
    }
    const amount = candidates.reduce(
      (sum, item) =>
        sum + item.sent.reduce(
          (itemSum, value) => itemSum + BigInt(value.amountAtomic),
          0n
        ),
      0n
    )
    const fee = candidates.reduce(
      (sum, item) =>
        sum + BigInt(item.broadcasterFeeUsdtAtomic ?? '0'),
      0n
    )
    const expectedHistoryUsdtFee =
      input.broadcasterFeeAsset === 'usdt'
        ? input.broadcasterFeeUsdtAtomic
        : 0n
    if (
      amount !== input.amountAtomic ||
      fee !== expectedHistoryUsdtFee
    ) {
      throw new Error('Confirmed private transfer history differs from review')
    }
    return candidates.map((item) => item.txid)
  }

  async #verifyPublicUnshieldOutput(
    estimate: RailgunUnshieldEstimate,
    receipt: TransactionReceipt,
    signal: AbortSignal
  ): Promise<bigint> {
    const expected = BigInt(estimate.netPublicOutputAtomic)
    if (estimate.kind === 'usdt') {
      let received = 0n
      for (const log of receipt.logs) {
        if (
          log.address.toLowerCase() !==
          estimate.tokenAddress.toLowerCase()
        ) {
          continue
        }
        try {
          const parsed = ERC20_TRANSFER.parseLog(log)
          if (
            parsed &&
            getAddress(String(parsed.args.to)) ===
              getAddress(estimate.recipientAddress)
          ) {
            received += BigInt(parsed.args.value)
          }
        } catch {
          // Ignore unrelated events emitted by the token contract.
        }
      }
      if (received !== expected) {
        throw new Error('Confirmed USDT unshield output differs from review')
      }
      return received
    }

    return this.#verifyNativeEthOutput(
      estimate.recipientAddress,
      receipt,
      expected,
      true,
      signal
    )
  }

  async #verifyNativeEthOutput(
    recipientAddress: string,
    receipt: TransactionReceipt,
    reviewedOutput: bigint,
    exact: boolean,
    signal: AbortSignal
  ): Promise<bigint> {
    if (receipt.blockNumber <= 0 || reviewedOutput <= 0n) {
      throw new Error('Native ETH shield-out receipt or amount is invalid')
    }
    const loggedOutput = this.#nativeEthOutputFromLogs(
      recipientAddress,
      receipt,
      exact
    )
    if (loggedOutput !== undefined) {
      if (
        (exact && loggedOutput !== reviewedOutput) ||
        (!exact && loggedOutput < reviewedOutput)
      ) {
        throw new Error('Confirmed native ETH shield-out output differs from review')
      }
      return loggedOutput
    }
    let before: bigint
    let after: bigint
    try {
      ;[before, after] = await this.#retryPrivateObservation(
        () =>
          this.#providerAccess.run(async (provider) =>
            Promise.all([
              provider.getBalance(recipientAddress, receipt.blockNumber - 1),
              provider.getBalance(recipientAddress, receipt.blockNumber)
            ])
          ),
        signal
      )
    } catch (error) {
      if (isMissingHistoricalStateError(error)) {
        throw new Error(
          'Ethereum RPC does not retain historical state to verify native ETH output without receipt logs'
        )
      }
      throw error
    }
    const received = after >= before ? after - before : 0n
    if (
      (exact && received !== reviewedOutput) ||
      (!exact && received < reviewedOutput)
    ) {
      throw new Error('Confirmed native ETH shield-out output differs from review')
    }
    return received
  }

  #nativeEthOutputFromLogs(
    recipientAddress: string,
    receipt: TransactionReceipt,
    exact: boolean
  ): bigint | undefined {
    const proxyAddress = RAILGUN_ETHEREUM_PROXY_ADDRESS.toLowerCase()
    const relayAdaptAddress = getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS)
    const normalizedRecipient = getAddress(recipientAddress)
    const wethAddress = RAILGUN_ETHEREUM_WETH_ADDRESS.toLowerCase()
    let unshieldedWeth = 0n
    let foundUnshieldLog = false
    let withdrawnEth = 0n
    let foundWithdrawalLog = false
    for (const log of receipt.logs) {
      const logAddress = log.address.toLowerCase()
      if (logAddress === proxyAddress) {
        try {
          const parsed = RAILGUN_UNSHIELD_EVENT.parseLog(log)
          if (!parsed || parsed.name !== 'Unshield') continue
          const to = getAddress(String(parsed.args[0]))
          const token = parsed.args[1] as {
            readonly tokenType: bigint
            readonly tokenAddress: string
            readonly tokenSubID: bigint
          }
          if (
            token.tokenType === 0n &&
            token.tokenAddress.toLowerCase() === wethAddress &&
            token.tokenSubID === 0n &&
            (to === relayAdaptAddress || to === normalizedRecipient)
          ) {
            unshieldedWeth += BigInt(parsed.args[2])
            foundUnshieldLog = true
          }
        } catch {
          // Ignore non-Unshield events from the RAILGUN proxy contract.
        }
      } else if (logAddress === wethAddress) {
        try {
          const parsed = WETH_WITHDRAWAL_EVENT.parseLog(log)
          if (
            parsed &&
            parsed.name === 'Withdrawal' &&
            getAddress(String(parsed.args[0])) === relayAdaptAddress
          ) {
            withdrawnEth += BigInt(parsed.args[1])
            foundWithdrawalLog = true
          }
        } catch {
          // Ignore non-Withdrawal events from WETH.
        }
      }
    }
    if (exact) {
      if (foundUnshieldLog) {
        if (foundWithdrawalLog && withdrawnEth !== unshieldedWeth) {
          throw new Error('Confirmed native ETH shield-out output differs from review')
        }
        return unshieldedWeth
      }
      return foundWithdrawalLog ? withdrawnEth : undefined
    }
    if (foundWithdrawalLog) return withdrawnEth
    return foundUnshieldLog ? unshieldedWeth : undefined
  }

  async #retryPrivateObservation<T>(
    operation: () => Promise<T>,
    signal: AbortSignal
  ): Promise<T> {
    const startedAt = Date.now()
    let lastError: unknown = new Error('Private settlement observation failed')
    while (Date.now() - startedAt < PRIVATE_OBSERVATION_RETRY_TIMEOUT_MS) {
      if (signal.aborted) throw new Error('Private operation stopped')
      try {
        return await operation()
      } catch (error) {
        if (!isRetryablePrivateObservationError(error)) throw error
        lastError = error
      }
      await wait(RECEIPT_POLL_MS, signal)
    }
    throw lastError
  }

  async #loadRecord(operationId: string): Promise<AnonymousPrivateOperationRecord> {
    return this.#withJournal(async (journal, entropy) => {
      const record = await journal.get(entropy, operationId)
      if (!record) throw new Error('Private operation was not found')
      return record
    })
  }

  async #transition(
    operationId: string,
    stage: AnonymousPrivateOperation['stage'],
    patch: Partial<AnonymousPrivateOperation> = {}
  ): Promise<AnonymousPrivateOperationRecord> {
    const record = await this.#withJournal((journal, entropy) =>
      journal.transition(entropy, operationId, stage, patch)
    )
    this.#emitOperationChanged(record.operation)
    return record
  }

  #emitOperationChanged(operation: AnonymousPrivateOperation): void {
    if (!this.#onOperationChanged) return
    void Promise.resolve(this.#onOperationChanged(operation)).catch(
      (error: unknown) => {
        console.error(
          '[notifications] Private-operation notification failed',
          error
        )
      }
    )
  }

  #savePrepared(
    operationId: string,
    prepared: Parameters<AnonymousPrivateOperationJournal['savePrepared']>[2]
  ): Promise<AnonymousPrivateOperationRecord> {
    return this.#withJournal((journal, entropy) =>
      journal.savePrepared(entropy, operationId, prepared)
    )
  }

  async #fail(operationId: string, error: unknown): Promise<void> {
    const current = await this.#loadRecord(operationId)
    if (current.operation.stage === 'confirmed' || current.operation.stage === 'failed') {
      return
    }
    await this.#transition(operationId, 'failed', {
      error: cleanError(error),
      recoverable:
        Boolean(current.prepared || current.operation.publicTransactionHash) &&
        !privateFailureRequiresFreshReview(error) &&
        !/expired|differs from review|debit exceeds reviewed|reverted|embedded call failed/iu.test(
          cleanError(error)
        )
    })
  }

  async #withJournal<T>(
    operation: (
      journal: AnonymousPrivateOperationJournal,
      entropy: Uint8Array
    ) => Promise<T>
  ): Promise<T> {
    const wallet = await this.#anonymousEngine.getStatus()
    if (!wallet.unlocked || !wallet.profile) {
      throw new Error('Unlock Anonymous to use private operations')
    }
    const entropy = this.#anonymousEngine.getPrivacySessionEntropy()
    try {
      return await operation(
        new AnonymousPrivateOperationJournal(
          this.#railgunDirectory,
          this.#anonymousEngine.getPrivacyProfileId()
        ),
        entropy
      )
    } finally {
      entropy.fill(0)
    }
  }

  async #stopRuns(): Promise<void> {
    for (const { controller } of this.#runs.values()) controller.abort()
    this.#runs.clear()
  }
}

export interface AnonymousPrivateProviderAccess {
  run<T>(operation: (provider: JsonRpcProvider) => Promise<T>): Promise<T>
}
