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
  WithdrawalActivityReport
} from '../../shared/privacy'
import type { OperationalWalletProfileKind } from '../../shared/wallet'
import { parseDecimalUnits } from '../wallet/amounts'
import type { WalletEngine } from '../wallet/engine'
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { ProxyService } from '../network/proxyService'
import {
  AnonymousPrivateOperationJournal,
  type AnonymousPrivateOperationRecord
} from './anonymousPrivateOperationJournal'
import type { AnonymousRailgunService } from './anonymousRailgunService'
import {
  RailgunPrivateSwapRoutePlanner,
  type RailgunPrivateSwapRoutePlan
} from './railgunPrivateSwap'
import type {
  RailgunPreparePrivateSwapRequest,
  RailgunPreparePrivateTransferRequest,
  RailgunPrepareUnshieldRequest,
  RailgunPrivateTransferEstimate,
  RailgunUnshieldEstimate,
  RailgunUnshieldKind
} from './railgunProtocol'

const CONFIRMATIONS = 2
const RECEIPT_POLL_MS = 5_000
const RECEIPT_TIMEOUT_MS = 20 * 60_000
const BALANCE_SETTLE_TIMEOUT_MS = 90 * 60_000

const ERC20_TRANSFER = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])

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

function operationPreview(
  id: string,
  plan: RailgunPrivateSwapRoutePlan,
  estimate: Awaited<ReturnType<AnonymousRailgunService['estimatePrivateSwap']>>,
  walletContextProfile: OperationalWalletProfileKind
): AnonymousPrivateOperationPreview {
  const direction = plan.direction ?? 'usdt-to-weth'
  const inputAsset = direction === 'weth-to-usdt' ? '0zk-weth' : '0zk-usdt'
  const outputAsset = direction === 'weth-to-usdt' ? '0zk-usdt' : '0zk-weth'
  const inputFeeAsset = direction === 'weth-to-usdt' ? 'weth' : 'usdt'
  const outputFeeAsset = direction === 'weth-to-usdt' ? 'usdt' : 'weth'
  return {
    version: 1,
    id,
    kind: direction === 'weth-to-usdt'
      ? 'private-weth-to-usdt'
      : 'private-usdt-to-weth',
    inputAsset,
    outputAsset,
    inputAmountAtomic:
      estimate.grossInputAmountAtomic ?? estimate.grossUsdtAmountAtomic,
    outputAmountAtomic: plan.quotedOutputAtomic ?? plan.quotedWethAtomic,
    minimumOutputAtomic:
      estimate.minimumPrivateOutputAtomic ?? estimate.minimumPrivateWethAtomic,
    protocolFeeAtomic:
      estimate.unshieldFeeInputAtomic ?? estimate.unshieldFeeUsdtAtomic,
    protocolFees: [
      {
        asset: inputFeeAsset,
        amountAtomic:
          estimate.unshieldFeeInputAtomic ?? estimate.unshieldFeeUsdtAtomic,
        label: 'RAILGUN unshield deduction'
      },
      {
        asset: outputFeeAsset,
        amountAtomic:
          estimate.shieldFeeOutputAtomic ?? estimate.shieldFeeWethAtomic,
        label: 'RAILGUN reshield deduction'
      }
    ],
    broadcasterFeeUsdtAtomic: estimate.broadcasterFeeUsdtAtomic,
    gasEstimate: estimate.gasEstimate,
    gasPrice: estimate.gasPrice,
    walletContextProfile,
    routeLabel: 'RAILGUN + direct Uniswap private swap',
    routeHops: plan.publicRoute.map(
      (hop) => `${hop.tokenInSymbol} → ${hop.tokenOutSymbol}`
    ),
    expiresAt: new Date(
      Math.min(Date.parse(plan.expiresAt), estimate.broadcaster.expiration)
    ).toISOString(),
    userAuthorizationRequired: true,
    automaticFundingStage: false
  }
}

function unshieldPreview(
  id: string,
  estimate: Awaited<ReturnType<AnonymousRailgunService['estimateUnshield']>>,
  walletContextProfile: OperationalWalletProfileKind,
  withdrawalActivity?: WithdrawalActivityReport
): AnonymousPrivateOperationPreview {
  const native = estimate.kind === 'weth-to-native-eth'
  return {
    version: 1,
    id,
    kind: estimate.kind,
    inputAsset: native ? '0zk-weth' : '0zk-usdt',
    outputAsset: native ? 'eth' : 'usdt',
    inputAmountAtomic: estimate.grossPrivateDebitAtomic,
    outputAmountAtomic: estimate.netPublicOutputAtomic,
    minimumOutputAtomic: estimate.netPublicOutputAtomic,
    protocolFeeAtomic: estimate.protocolFeeAtomic,
    protocolFees: [{
      asset: native ? 'weth' : 'usdt',
      amountAtomic: estimate.protocolFeeAtomic,
      label: 'RAILGUN unshield deduction'
    }],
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
  }): Promise<AnonymousPrivateOperationPreview> {
    const walletContextProfile = request.walletContextProfile ?? 'anonymous'
    const inputAsset = request.inputAsset ?? '0zk-usdt'
    if (inputAsset !== '0zk-usdt') {
      return this.#previewPrivateWethSwap({
        amount: request.amount ?? request.amountUsdt ?? '',
        walletContextProfile
      })
    }
    const gross = parseDecimalUnits(request.amount ?? request.amountUsdt ?? '', 6)
    if (gross <= 0n) throw new Error('Private swap amount must be positive')
    const id = randomUUID()
    const status = await this.#service.getStatus()
    const amounts = await this.#service.getPrivateSwapAmounts({
      grossUsdtAmountAtomic: gross.toString()
    })
    const plan = await this.#planner.quote({ operationId: id, amounts })
    const estimate = await this.#service.estimatePrivateSwap({
      operationId: id,
      grossUsdtAmountAtomic: plan.grossUsdtAmountAtomic,
      minimumWethBeforeShieldAtomic: plan.minimumWethBeforeShieldAtomic,
      crossContractCalls: plan.crossContractCalls,
      gasPrice: plan.gasPrice
    })
    const preview = operationPreview(id, plan, estimate, walletContextProfile)
    const now = new Date().toISOString()
    await this.#withJournal(async (journal, entropy) => {
      await journal.create(entropy, {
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

  async #previewPrivateWethSwap(request: {
    readonly amount: string
    readonly walletContextProfile: OperationalWalletProfileKind
  }): Promise<AnonymousPrivateOperationPreview> {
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
  }): Promise<AnonymousPrivateOperationPreview> {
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

  async previewUnshield(request: {
    readonly kind: RailgunUnshieldKind
    readonly netOutput: string
    readonly destinationProfile?: OperationalWalletProfileKind
  }): Promise<AnonymousPrivateOperationPreview> {
    if (!['usdt', 'weth-to-native-eth'].includes(request.kind)) {
      throw new Error('Unshield kind is invalid')
    }
    const decimals = request.kind === 'usdt' ? 6 : 18
    const target = parseDecimalUnits(request.netOutput, decimals)
    if (target <= 0n) throw new Error('Unshield net output must be positive')
    const destinationProfile = request.destinationProfile ?? 'anonymous'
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
    const estimate = await this.#service.estimateUnshield({
      operationId: id,
      kind: request.kind,
      targetNetOutputAtomic: target.toString(),
      recipientAddress: destinationWallet.profile.evmAddress,
      gasPrice
    })
    const ownTransactionHashes = await this.#withJournal(
      async (journal, entropy) =>
        (await journal.list(entropy))
          .map((record) => record.operation.publicTransactionHash)
          .filter((hash): hash is string => Boolean(hash))
    )
    const withdrawalActivity = await this.#service.scanWithdrawalActivity({
      asset: request.kind === 'usdt' ? '0zk-usdt' : '0zk-weth',
      selectedNoteEligibilityBlocks: estimate.selectedNotes.map(
        (note) => note.eligibilityBlock
      ),
      ownTransactionHashes
    })
    const preview = unshieldPreview(
      id,
      estimate,
      destinationProfile,
      withdrawalActivity
    )
    const now = new Date().toISOString()
    await this.#withJournal(async (journal, entropy) => {
      await journal.create(entropy, {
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
    expectedWalletContextProfile?: OperationalWalletProfileKind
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
      if (
        expectedWalletContextProfile &&
        current.operation.preview.walletContextProfile !==
          expectedWalletContextProfile
      ) {
        throw new Error('Active wallet changed after private review')
      }
      if (Date.parse(current.operation.preview.expiresAt) <= Date.now() + 40_000) {
        throw new Error('Private operation review expired; request a fresh quote')
      }
      const all = await journal.list(entropy)
      if (
        all.some(
          (candidate) =>
            candidate.operation.id !== operationId &&
            !['reviewed', 'confirmed', 'failed'].includes(candidate.operation.stage)
        )
      ) {
        throw new Error('Another Anonymous private operation is still active')
      }
      await this.#assertBalance(current)
      authorized = await journal.transition(entropy, operationId, 'authorized')
    })
    this.#launch(operationId)
    return structuredClone(authorized!.operation)
  }

  async listOperations(): Promise<readonly AnonymousPrivateOperation[]> {
    await this.initialize()
    return this.#withJournal(async (journal, entropy) =>
      (await journal.list(entropy)).map((record) =>
        structuredClone(record.operation)
      )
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
          (record.operation.stage === 'failed' && record.operation.recoverable)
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
      const amount = BigInt(
        estimate.grossInputAmountAtomic ?? estimate.grossUsdtAmountAtomic
      )
      if ((estimate.direction ?? 'usdt-to-weth') === 'weth-to-usdt') {
        if (weth < amount) {
          throw new Error('Anonymous spendable 0zk ETH is too low')
        }
        if (usdt < fee) {
          throw new Error('Anonymous spendable 0zk USDT cannot pay the broadcaster')
        }
        return
      }
      const needed = amount + fee
      if (usdt < needed) throw new Error('Anonymous spendable 0zk USDT is too low')
      return
    }
    if (record.privateTransfer) {
      const estimate = record.privateTransfer.estimate
      const amount = BigInt(estimate.amountAtomic ?? estimate.amountUsdtAtomic)
      if ((estimate.asset ?? '0zk-usdt') === '0zk-weth') {
        if (weth < amount) {
          throw new Error('Anonymous spendable 0zk ETH is too low')
        }
        if (usdt < fee) {
          throw new Error('Anonymous spendable 0zk USDT cannot pay the broadcaster')
        }
        return
      }
      const needed = amount + fee
      if (usdt < needed) throw new Error('Anonymous spendable 0zk USDT is too low')
      return
    }
    const estimate = record.unshield!.estimate
    if (estimate.kind === 'usdt') {
      if (usdt < BigInt(estimate.grossPrivateDebitAtomic) + fee) {
        throw new Error('Anonymous spendable 0zk USDT is too low')
      }
      return
    }
    if (weth < BigInt(estimate.grossPrivateDebitAtomic)) {
      throw new Error('Anonymous spendable 0zk WETH is too low')
    }
    if (usdt < fee) {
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
      if (record.operation.stage === 'proof-ready') {
        record = await this.#transition(operationId, 'broadcasting')
      }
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
          record.operation.kind === 'weth-to-native-eth'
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
      const result = await this.#providerAccess.run(async (provider) => {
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
        receipt
      )
      const wethDebit = record.unshield.estimate.kind === 'weth-to-native-eth'
        ? BigInt(record.unshield.estimate.grossPrivateDebitAtomic)
        : 0n
      const usdtDebit = broadcasterFee +
        (record.unshield.estimate.kind === 'usdt'
          ? BigInt(record.unshield.estimate.grossPrivateDebitAtomic)
          : 0n)
      return this.#waitForExactPrivateSettlement({
        signal,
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
      const amount = BigInt(transfer.amountAtomic ?? transfer.amountUsdtAtomic)
      return this.#waitForExactPrivateSettlement({
        signal,
        baselineUsdt,
        baselineWeth,
        expectedUsdtDebit:
          broadcasterFee + (asset === '0zk-usdt' ? amount : 0n),
        expectedWethDebit: asset === '0zk-weth' ? amount : 0n,
        settledOutputAtomic: amount.toString(),
        requireWethSpendableIncrease: 0n,
        baselineWethSpendable: BigInt(record.baselineWethSpendableAtomic),
        privateTransferHistory: {
          baselineTxids: record.privateTransfer.baselineHistoryTxids,
          recipientRailgunAddress:
            transfer.recipientRailgunAddress,
          asset,
          amountAtomic: amount,
          broadcasterFeeUsdtAtomic: broadcasterFee,
          blockNumber: receipt.blockNumber
        }
      })
    }

    const swap = record.privateSwap!.estimate
    const direction = swap.direction ?? 'usdt-to-weth'
    const gross = BigInt(
      swap.grossInputAmountAtomic ?? swap.grossUsdtAmountAtomic
    )
    const minimumOutput = BigInt(
      swap.minimumPrivateOutputAtomic ?? swap.minimumPrivateWethAtomic
    )
    return this.#waitForExactPrivateSettlement({
      signal,
      baselineUsdt,
      baselineWeth,
      expectedUsdtDebit:
        broadcasterFee + (direction === 'usdt-to-weth' ? gross : 0n),
      expectedWethDebit: direction === 'weth-to-usdt' ? gross : 0n,
      privateOutput: {
        asset: direction === 'weth-to-usdt' ? '0zk-usdt' : '0zk-weth',
        minimumAtomic: minimumOutput,
        baselineSpendableAtomic: direction === 'weth-to-usdt'
          ? BigInt(record.baselineUsdtSpendableAtomic)
          : BigInt(record.baselineWethSpendableAtomic),
        spendableDebitAtomic:
          direction === 'weth-to-usdt' ? broadcasterFee : 0n
      },
      requireWethSpendableIncrease: 0n,
      baselineWethSpendable: BigInt(record.baselineWethSpendableAtomic)
    })
  }

  async #waitForExactPrivateSettlement(input: {
    readonly signal: AbortSignal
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
      const status = await this.#service.refreshBalances()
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
      if (exactDebits && privateOutputSpendable) {
        const settledPrivateHistoryTxids = input.privateTransferHistory
          ? await this.#privateTransferHistoryMatch(input.privateTransferHistory)
          : undefined
        if (input.privateTransferHistory && !settledPrivateHistoryTxids) {
          await wait(RECEIPT_POLL_MS, input.signal)
          continue
        }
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

  async #privateTransferHistoryMatch(input: {
    readonly baselineTxids: readonly string[]
    readonly recipientRailgunAddress: string
    readonly asset: '0zk-usdt' | '0zk-weth'
    readonly amountAtomic: bigint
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
    if (
      amount !== input.amountAtomic ||
      fee !== input.broadcasterFeeUsdtAtomic
    ) {
      throw new Error('Confirmed private transfer history differs from review')
    }
    return candidates.map((item) => item.txid)
  }

  async #verifyPublicUnshieldOutput(
    estimate: RailgunUnshieldEstimate,
    receipt: TransactionReceipt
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

    if (receipt.blockNumber <= 0) {
      throw new Error('Native ETH unshield receipt block is invalid')
    }
    const [before, after] = await this.#providerAccess.run(
      async (provider) => Promise.all([
        provider.getBalance(estimate.recipientAddress, receipt.blockNumber - 1),
        provider.getBalance(estimate.recipientAddress, receipt.blockNumber)
      ])
    )
    const received = after >= before ? after - before : 0n
    if (received !== expected) {
      throw new Error('Confirmed native ETH unshield output differs from review')
    }
    return received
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
