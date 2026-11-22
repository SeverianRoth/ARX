import { createHash, randomUUID } from 'node:crypto'

import {
  formatUnits,
  getAddress,
  Transaction,
  Wallet,
  type JsonRpcProvider,
  type TransactionRequest
} from 'ethers'

import type {
  CrossChainSwapProtocolId,
  CrossChainSwapProviderId,
  SwapAssetOptionId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { deriveEvmPrivateKey } from '../wallet/derivation'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import { withEvmProvider } from '../wallet/evmRpc'
import { getTransactionExplorerUrl } from '../wallet/explorers'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  planExactErc20Authorization,
  signEvmCrossChainBatch,
  submitSignedEvmCrossChainOperation,
  type EvmAuthorizationPlan
} from './crossChainEvmTransactions'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { getDirectEvmSwapRuntime } from './directEvmSwapServices'
import {
  expectedEvmGasPrice,
  maximumEvmGasPrice
} from './evmGasPricing'
import {
  getThorchainAsset,
  getThorchainEvmAsset,
  getThorchainUnderlyingEvmAsset,
  THORCHAIN_EVM_SOURCE_PAIRS,
  THORCHAIN_SUPPORTED_NETWORKS,
  type ThorchainAsset
} from './thorchainConfig'
import {
  SwapWalletAccess,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'
import {
  buildThorchainEvmTransaction,
  calculateThorchainEvmCommitment,
  THORCHAIN_ROUTER_INTERFACE,
  validateThorchainEvmTransaction,
  type ThorchainEvmIntent
} from './thorchainEvmTransaction'
import { ThorchainRuntime } from './thorchainRuntime'
import { ThorchainSettlementTracker } from './thorchainSettlementTracker'
import {
  parseThorchainInputAmount,
  reconcileFreshThresholdQuote,
  reconcileThorchainQuotes,
  thorchainDurationEstimate,
  type ReconciledThorchainQuote
} from './thorchainValidation'

const AUTO_LIQUIDITY_TOLERANCE_BPS = 50
const SOURCE_GAS_FALLBACK = 200_000n

interface ThresholdEvmRuntime {
  inboundAddresses(sourceChain?: ThorchainAsset['chain']): Promise<
    readonly (readonly import('@xchainjs/xchain-thornode').InboundAddress[])[]
  >
}

export interface ThresholdEvmRouteConfiguration {
  readonly providerId: CrossChainSwapProviderId
  readonly protocol: CrossChainSwapProtocolId
  readonly label: string
  readonly recoveryKind: 'thorchain-inbound' | 'mayachain-inbound'
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedNetworkPairs?: ReadonlySet<string>
  readonly runtime: ThresholdEvmRuntime
  readonly settlement: ThorchainSettlementTracker
  resolveAsset(
    profile: WalletPublicProfile,
    optionId: SwapAssetOptionId
  ): Promise<ThorchainAsset | undefined>
  supportsResolvedPair?(
    profile: WalletPublicProfile,
    sourceAsset: ThorchainAsset & { readonly sourceKind: 'evm' },
    destinationAsset: ThorchainAsset
  ): Promise<boolean>
  resolveDestinationAddress?(input: {
    readonly profile: WalletPublicProfile
    readonly destinationAsset: ThorchainAsset
    readonly keyMaterial?: SwapWalletKeyMaterial
  }): Promise<string>
  adjustDestinationQuote?(input: {
    readonly destinationAsset: ThorchainAsset
    readonly expectedOutAtomic: bigint
    readonly minimumOutAtomic: bigint
  }): {
    readonly expectedOutAtomic: bigint
    readonly minimumOutAtomic: bigint
    readonly includedProtocolFees?: SwapQuote['includedProtocolFees']
    readonly routeWarning?: string
    readonly durationExtraSeconds?: number
  }
  postProcessCompleted?(
    profile: WalletPublicProfile,
    seed: Buffer | undefined,
    operation: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation>
  getUnderlyingEvmAsset(
    asset: ThorchainAsset
  ): ReturnType<typeof getThorchainUnderlyingEvmAsset>
  quote(input: {
    readonly sourceAsset: ThorchainAsset & { readonly sourceKind: 'evm' }
    readonly destinationAsset: ThorchainAsset
    readonly amountThorAtomic: bigint
    readonly destinationAddress: string
    readonly refundAddress: string
    readonly liquidityToleranceBasisPoints: number
  }): Promise<ReconciledThorchainQuote>
  parseInputAmount(
    amount: string,
    decimals: number
  ): ReturnType<typeof parseThorchainInputAmount>
  durationEstimate(
    protocolSeconds: number,
    minimumSeconds: number
  ): ReturnType<typeof thorchainDurationEstimate>
}

interface InternalThorchainQuote {
  readonly profileId: string
  readonly publicQuote: SwapQuote
  readonly sourceAsset: ThorchainAsset & { readonly sourceKind: 'evm' }
  readonly destinationAsset: ThorchainAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountInThorAtomic: bigint
  readonly amountOutMinimumThorAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly providerQuoteId: string
  readonly intent: ThorchainEvmIntent
  readonly sourceTransaction: TransactionRequest
  readonly sourceGasLimit: bigint
}

function rate(
  amountIn: bigint,
  inputDecimals: number,
  amountOut: bigint,
  outputDecimals: number
): string {
  const scale = 10n ** 18n
  const numerator = amountOut * 10n ** BigInt(inputDecimals) * scale
  const denominator = amountIn * 10n ** BigInt(outputDecimals)
  return formatUnits(numerator / denominator, 18)
}

async function sourceGas(
  provider: JsonRpcProvider,
  sourceAddress: string,
  transaction: TransactionRequest
): Promise<{ readonly gas: bigint; readonly fallback: boolean }> {
  try {
    return {
      gas: await provider.estimateGas({
        from: getAddress(sourceAddress),
        ...transaction
      }),
      fallback: false
    }
  } catch {
    return { gas: SOURCE_GAS_FALLBACK, fallback: true }
  }
}

function noAuthorization(amountInAtomic: bigint): EvmAuthorizationPlan {
  return {
    approvalRequired: false,
    resetRequired: false,
    currentAllowance: amountInAtomic,
    intents: [],
    totalGasLimit: 0n
  }
}

function quoteIdentity(reconciled: ReconciledThorchainQuote): string {
  return `0x${createHash('sha256')
    .update(
      JSON.stringify({
        inboundAddress: reconciled.inboundAddress,
        router: reconciled.router,
        memo: reconciled.memo,
        expirySeconds: reconciled.expirySeconds,
        thorHeight: reconciled.thorHeight
      })
    )
    .digest('hex')}`
}

export class ThorchainEvmRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId: CrossChainSwapProviderId
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedNetworkPairs?: ReadonlySet<string>
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #runtime: ThresholdEvmRuntime
  readonly #settlement: ThorchainSettlementTracker
  readonly #configuration: ThresholdEvmRouteConfiguration
  readonly #walletAccess: SwapWalletAccess
  readonly #quotes = new Map<string, InternalThorchainQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    _evmTransactions: EvmTransactionCoordinator,
    runtime: ThorchainRuntime | ThresholdEvmRuntime,
    walletAccess = new SwapWalletAccess(),
    configuration?: ThresholdEvmRouteConfiguration
  ) {
    this.#transport = transport
    this.#store = store
    const thorRuntime = runtime as ThorchainRuntime
    const resolvedConfiguration =
      configuration ??
      ({
        providerId: 'thorchain',
        protocol: 'thorchain-swap',
        label: 'THORChain',
        recoveryKind: 'thorchain-inbound',
        supportedPairs: THORCHAIN_EVM_SOURCE_PAIRS,
        supportedNetworkIds: THORCHAIN_SUPPORTED_NETWORKS,
        runtime,
        settlement: new ThorchainSettlementTracker(
          transport,
          store,
          runtime as ThorchainRuntime
        ),
        async resolveAsset(_profile, optionId) {
          return getThorchainAsset(optionId)
        },
        getUnderlyingEvmAsset: getThorchainUnderlyingEvmAsset,
        async quote(input) {
          return reconcileFreshThresholdQuote({
            readSnapshots: () => thorRuntime.quote(input),
            reconcile: (snapshots) =>
              reconcileThorchainQuotes({
                snapshots,
                ...input
              })
          })
        },
        parseInputAmount: parseThorchainInputAmount,
        durationEstimate: thorchainDurationEstimate
      } satisfies ThresholdEvmRouteConfiguration)
    this.providerId = resolvedConfiguration.providerId
    this.supportedPairs = resolvedConfiguration.supportedPairs
    this.supportedNetworkIds = resolvedConfiguration.supportedNetworkIds
    this.supportedNetworkPairs = resolvedConfiguration.supportedNetworkPairs
    this.#configuration = resolvedConfiguration
    this.#runtime = resolvedConfiguration.runtime
    this.#walletAccess = walletAccess
    this.#settlement = resolvedConfiguration.settlement
  }

  async supportsPair(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<boolean> {
    const [source, destination] = await Promise.all([
      this.#configuration.resolveAsset(profile, request.fromAssetOptionId),
      this.#configuration.resolveAsset(profile, request.toAssetOptionId)
    ])
    if (source?.sourceKind !== 'evm' || !destination) return false
    return this.#supportsResolvedPair(
      profile,
      source as ThorchainAsset & { readonly sourceKind: 'evm' },
      destination
    )
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const [resolvedSource, destinationAsset] = await Promise.all([
      this.#configuration.resolveAsset(profile, request.fromAssetOptionId),
      this.#configuration.resolveAsset(profile, request.toAssetOptionId)
    ])
    const sourceAsset =
      resolvedSource?.sourceKind === 'evm'
        ? (resolvedSource as ThorchainAsset & { readonly sourceKind: 'evm' })
        : undefined
    if (
      !sourceAsset ||
      !destinationAsset ||
      !(await this.#supportsResolvedPair(profile, sourceAsset, destinationAsset)) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error(
        `${this.#configuration.label} does not support this EVM-source route`
      )
    }
    const underlying = this.#configuration.getUnderlyingEvmAsset(sourceAsset)
    if (!underlying) {
      throw new Error(
        `${this.#configuration.label} source asset has no verified EVM runtime`
      )
    }
    const runtime = getDirectEvmSwapRuntime(underlying.networkId)
    const sourceAddress = getAddress(profile.evmAddress)
    const destinationAddress = this.#configuration.resolveDestinationAddress
      ? await this.#configuration.resolveDestinationAddress({
          profile,
          destinationAsset,
          keyMaterial
        })
      : await this.#walletAccess.thorchainAddress(
          profile,
          destinationAsset.networkId,
          keyMaterial
        )
    const amount = this.#configuration.parseInputAmount(
      request.amount,
      sourceAsset.decimals
    )
    const effectiveSlippageBasisPoints =
      request.slippage.mode === 'custom'
        ? request.slippage.basisPoints
        : AUTO_LIQUIDITY_TOLERANCE_BPS
    const reconciled = await this.#configuration.quote({
      sourceAsset,
      destinationAsset,
      amountThorAtomic: amount.thorAtomic,
      destinationAddress,
      refundAddress: sourceAddress,
      liquidityToleranceBasisPoints: effectiveSlippageBasisPoints
    })
    if (!reconciled.router) {
      throw new Error(`${this.#configuration.label} quote omitted the current EVM router`)
    }
    const intent: ThorchainEvmIntent = {
      sourceAsset,
      sourceAddress,
      inboundAddress: reconciled.inboundAddress,
      router: reconciled.router,
      amountInAtomic: amount.sourceAtomic,
      memo: reconciled.memo,
      expirySeconds: reconciled.expirySeconds,
      chainId: runtime.chainId
    }
    const sourceTransaction = buildThorchainEvmTransaction(intent)
    validateThorchainEvmTransaction({ intent, transaction: sourceTransaction })
    return withEvmProvider(
      EVM_NETWORKS[underlying.networkId],
      this.#transport,
      async (provider) => {
        const code = await provider.getCode(reconciled.router!)
        if (code === '0x') {
          throw new Error(`${this.#configuration.label} router has no deployed code`)
        }
        const authorization = sourceAsset.native
          ? noAuthorization(amount.sourceAtomic)
          : await planExactErc20Authorization(provider, {
              tokenAddress: sourceAsset.tokenAddress!,
              owner: sourceAddress,
              spender: reconciled.router!,
              desiredAllowance: amount.sourceAtomic
            })
        const [gas, feeData, blockNumber] = await Promise.all([
          sourceGas(provider, sourceAddress, sourceTransaction),
          provider.getFeeData(),
          provider.getBlockNumber()
        ])
        const expectedGasPrice = expectedEvmGasPrice(
          feeData,
          runtime.transactionEnvelope
        )
        const gasPrice = maximumEvmGasPrice(feeData)
        const totalGas = gas.gas + authorization.totalGasLimit
        const adjusted = this.#configuration.adjustDestinationQuote?.({
          destinationAsset,
          expectedOutAtomic: reconciled.expectedOutAtomic,
          minimumOutAtomic: reconciled.minimumOutAtomic
        }) ?? {
          expectedOutAtomic: reconciled.expectedOutAtomic,
          minimumOutAtomic: reconciled.minimumOutAtomic
        }
        if (
          adjusted.expectedOutAtomic <= 0n ||
          adjusted.minimumOutAtomic <= 0n ||
          adjusted.minimumOutAtomic > adjusted.expectedOutAtomic
        ) {
          throw new Error(
            `${this.#configuration.label} destination processing consumed the quoted output`
          )
        }
        const amountOut = adjusted.expectedOutAtomic
        const amountOutMinimum = adjusted.minimumOutAtomic
        const expiresAt = new Date(
          reconciled.expirySeconds * 1_000
        ).toISOString()
        const preparedCommitment = calculateThorchainEvmCommitment({
          intent,
          transaction: sourceTransaction,
          destinationOptionId: destinationAsset.optionId,
          destinationAddress,
          amountOutMinimumThorAtomic: reconciled.minimumOutThorAtomic
        })
        const id = randomUUID()
        const publicQuote: SwapQuote = {
          id,
          providerId: this.providerId,
          networkId: sourceAsset.networkId,
          destinationNetworkId: destinationAsset.networkId,
          executionKind: 'cross-chain',
          crossChainRoute: {
            protocol: this.#configuration.protocol,
            label: this.#configuration.label,
            destinationAssetForm: destinationAsset.destinationAssetForm,
            automaticCompletion: true,
            trustModel: 'threshold-vault'
          },
          chainId: runtime.chainId,
          fromAssetOptionId: sourceAsset.optionId,
          toAssetOptionId: destinationAsset.optionId,
          amountIn: formatUnits(amount.sourceAtomic, sourceAsset.decimals),
          amountOut: formatUnits(amountOut, destinationAsset.decimals),
          amountOutMinimum: formatUnits(
            amountOutMinimum,
            destinationAsset.decimals
          ),
          rate: rate(
            amount.sourceAtomic,
            sourceAsset.decimals,
            amountOut,
            destinationAsset.decimals
          ),
          route: [],
          ...(adjusted.includedProtocolFees
            ? { includedProtocolFees: adjusted.includedProtocolFees }
            : {}),
          effectiveSlippageBasisPoints,
          autoSuggestedSlippageBasisPoints:
            AUTO_LIQUIDITY_TOLERANCE_BPS,
          arxFee: reconciled.arxFee,
          providerFeeBasisPoints: reconciled.providerFeeBasisPoints,
          priceImpactBasisPoints: Math.max(
            0,
            reconciled.selected.quote.fees.slippage_bps
          ),
          ...(adjusted.routeWarning
            ? { routeWarning: adjusted.routeWarning }
            : {}),
          preparedCommitment,
          executionProtection: runtime.executionProtection,
          freshnessProtection: {
            mode: 'onchain-deadline',
            label: 'On-chain expiry, price limit, and automatic refund',
            onchainDeadline: true
          },
          gas: {
            approvalRequired: authorization.approvalRequired,
            resetRequired: authorization.resetRequired,
            currentAllowance: formatUnits(
              authorization.currentAllowance,
              sourceAsset.decimals
            ),
            swapGasLimit: gas.gas.toString(),
            swapFeeNative: gasPrice
              ? formatUnits(gas.gas * gasPrice, 18)
              : undefined,
            networkFeeNative: expectedGasPrice
              ? formatUnits(totalGas * expectedGasPrice, 18)
              : undefined,
            totalGasLimit: totalGas.toString(),
            totalFeeNative: gasPrice
              ? formatUnits(totalGas * gasPrice, 18)
              : undefined,
            feeEstimateComplete:
              !gas.fallback &&
              runtime.network.fees.previewCoverage === 'maximum-total',
            ...(gas.fallback
              ? {
                  feeWarning:
                    'Source gas uses a conservative cap until the exact approval confirms'
                }
              : {}),
            nativeSymbol: runtime.nativeSymbol
          },
          estimatedDurationSeconds: (() => {
            const duration = this.#configuration.durationEstimate(
              reconciled.durationSeconds,
              15
            )
            const extra = adjusted.durationExtraSeconds ?? 0
            return {
              minimum: duration.minimum + extra,
              maximum: duration.maximum + extra
            }
          })(),
          blockNumber,
          expiresAt
        }
        this.#quotes.set(id, {
          profileId: profile.id,
          publicQuote,
          sourceAsset,
          destinationAsset,
          sourceAddress,
          destinationAddress,
          amountInAtomic: amount.sourceAtomic,
          amountInThorAtomic: amount.thorAtomic,
          amountOutMinimumThorAtomic: reconciled.minimumOutThorAtomic,
          amountOutMinimumAtomic: adjusted.minimumOutAtomic,
          providerQuoteId: quoteIdentity(reconciled),
          intent,
          sourceTransaction,
          sourceGasLimit: gas.gas
        })
        return structuredClone(publicQuote)
      }
    )
  }

  async #supportsResolvedPair(
    profile: WalletPublicProfile,
    sourceAsset: ThorchainAsset & { readonly sourceKind: 'evm' },
    destinationAsset: ThorchainAsset
  ): Promise<boolean> {
    if (
      this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      )
    ) {
      return true
    }
    return this.#configuration.supportsResolvedPair
      ? this.#configuration.supportsResolvedPair(
          profile,
          sourceAsset,
          destinationAsset
        )
      : false
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string
  ): Promise<SwapTransactionResult> {
    try {
      const internal = this.#consumeQuote(profile, quoteId)
      if (
        this.providerId === 'mayachain' &&
        internal.destinationAsset.networkId === 'zcash-mainnet'
      ) {
        const unresolvedZcashDestination = (
          await this.#store.getCrossChainOperations(profile.id)
        ).find(
          (operation) =>
            operation.version === 2 &&
            operation.providerId === 'mayachain' &&
            operation.protocol === 'mayachain-swap' &&
            operation.destinationNetworkId === 'zcash-mainnet' &&
            !['refunded', 'failed'].includes(operation.status) &&
            operation.zcashDestinationShielding?.status !== 'confirmed'
        )
        if (unresolvedZcashDestination) {
          throw new Error(
            'A previous MayaChain ZEC payout is not shielded yet; wait for automatic Ironwood shielding'
          )
        }
      }
      const underlying = this.#configuration.getUnderlyingEvmAsset(
        internal.sourceAsset
      )
      if (!underlying) {
        throw new Error(`${this.#configuration.label} source runtime disappeared`)
      }
      const privateKey = deriveEvmPrivateKey(seed)
      let signer: Wallet
      try {
        signer = new Wallet(`0x${privateKey.toString('hex')}`)
      } finally {
        privateKey.fill(0)
      }
      if (getAddress(signer.address) !== getAddress(internal.sourceAddress)) {
        throw new Error(
          `The ${this.#configuration.label} quote belongs to a different wallet`
        )
      }
      const runtime = getDirectEvmSwapRuntime(underlying.networkId)
      let durable = false
      return this.#withExecutionProviders(
        runtime,
        async (publicProvider, privateProvider) => {
          await this.#validateLiveRouter(internal, publicProvider)
          validateThorchainEvmTransaction({
            intent: internal.intent,
            transaction: internal.sourceTransaction
          })
          const commitment = calculateThorchainEvmCommitment({
            intent: internal.intent,
            transaction: internal.sourceTransaction,
            destinationOptionId: internal.destinationAsset.optionId,
            destinationAddress: internal.destinationAddress,
            amountOutMinimumThorAtomic:
              internal.amountOutMinimumThorAtomic
          })
          if (commitment !== internal.publicQuote.preparedCommitment) {
            throw new Error(
              `The ${this.#configuration.label} source changed after review`
            )
          }
          const authorization = internal.sourceAsset.native
            ? noAuthorization(internal.amountInAtomic)
            : await planExactErc20Authorization(publicProvider, {
                tokenAddress: internal.sourceAsset.tokenAddress!,
                owner: internal.sourceAddress,
                spender: internal.intent.router,
                desiredAllowance: internal.amountInAtomic
              })
          const signed = await signEvmCrossChainBatch({
            runtime,
            publicProvider,
            privateProvider,
            signer: signer.connect(publicProvider),
            authorizations: authorization.intents,
            sourceTransaction: internal.sourceTransaction,
            sourceGasLimit: internal.sourceGasLimit,
            sourceExpiresAt: internal.publicQuote.expiresAt
          })
          const now = new Date().toISOString()
          const operation: UnifiedCrossChainSwapOperation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: this.#configuration.protocol,
            status: 'source-signed',
            sourceNetworkId: internal.sourceAsset.networkId,
            destinationNetworkId: internal.destinationAsset.networkId,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            refundAddress: internal.sourceAddress,
            fromAssetOptionId: internal.sourceAsset.optionId,
            toAssetOptionId: internal.destinationAsset.optionId,
            amountIn: internal.publicQuote.amountIn,
            amountInAtomic: internal.amountInAtomic.toString(),
            amountOutQuoted: internal.publicQuote.amountOut,
            amountOutMinimum: internal.publicQuote.amountOutMinimum,
            amountOutMinimumAtomic:
              internal.amountOutMinimumAtomic.toString(),
            protocolAmountOutMinimumAtomic:
              internal.amountOutMinimumThorAtomic.toString(),
            providerQuoteId: internal.providerQuoteId,
            quoteDeadline: internal.publicQuote.expiresAt,
            preparedCommitment: commitment,
            authorizationTransactions: signed.authorizationTransactions,
            ...(signed.approvalCleanupTransactions.length
              ? {
                  approvalCleanupTransactions:
                    signed.approvalCleanupTransactions
                }
              : {}),
            sourceTransaction: signed.sourceTransaction,
            recovery: {
              kind: this.#configuration.recoveryKind,
              primaryId: signed.sourceTransaction.txHash
            },
            createdAt: now,
            updatedAt: now
          }
          await this.#settlement.persist(operation)
          durable = true
          const submitted = await submitSignedEvmCrossChainOperation({
            operation,
            runtime,
            publicProvider,
            privateProvider,
            persist: (next) => this.#settlement.persist(next),
            validateSource: (transaction) =>
              this.#validatePersistedSource(
                transaction,
                operation,
                internal.sourceAsset
              )
          })
          const next =
            submitted.status === 'source-confirmed'
              ? ({
                  ...submitted,
                  status: 'settling' as const,
                  statusMessage:
                    `Source confirmed; ${this.#configuration.label} is executing the swap`,
                  updatedAt: new Date().toISOString()
                } satisfies UnifiedCrossChainSwapOperation)
              : submitted
          if (next !== submitted) await this.#settlement.persist(next)
          const reconciled =
            next.status === 'settling'
              ? await this.#settlement.track(next).catch(() => next)
              : next
          const processed = await this.#postProcessCompleted(
            profile,
            seed,
            reconciled
          )
          return {
            txHash: processed.sourceTransaction.txHash,
            status:
              processed.status === 'source-confirmed' ||
              processed.status === 'settling' ||
              processed.status === 'completed'
                ? 'confirmed'
                : 'submitted',
            explorerUrl: getTransactionExplorerUrl(
              internal.sourceAsset.networkId,
              processed.sourceTransaction.txHash
            ),
            ...(processed.sourceBlockNumber !== undefined
              ? { blockNumber: processed.sourceBlockNumber }
              : {}),
            ...(processed.destinationTxHash
              ? {
                  destinationTxHash: processed.destinationTxHash,
                  ...(processed.destinationExplorerUrl
                    ? {
                        destinationExplorerUrl:
                          processed.destinationExplorerUrl
                      }
                    : {})
                }
              : {}),
            ...(processed.authorizationTransactions.find(
              (entry) => entry.kind === 'reset'
            )
              ? {
                  resetTxHash: processed.authorizationTransactions.find(
                    (entry) => entry.kind === 'reset'
                  )!.txHash
                }
              : {}),
            ...(processed.authorizationTransactions.find(
              (entry) => entry.kind === 'approval'
            )
              ? {
                  approvalTxHash: processed.authorizationTransactions.find(
                    (entry) => entry.kind === 'approval'
                  )!.txHash
                }
              : {})
          }
        },
        () => !durable
      )
    } finally {
      seed.fill(0)
    }
  }

  async getHistory(
    profile: WalletPublicProfile,
    seed?: Buffer
  ): Promise<SwapHistoryItem[]> {
    try {
      await this.#recoverOperations(profile, seed)
      return this.#settlement.history(profile)
    } finally {
      seed?.fill(0)
    }
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #validateLiveRouter(
    internal: InternalThorchainQuote,
    provider: JsonRpcProvider
  ): Promise<void> {
    const responses = await this.#runtime.inboundAddresses(internal.sourceAsset.chain)
    const inbounds = responses.map((items) =>
      items.find(
        (item) => item.chain?.toUpperCase() === internal.sourceAsset.chain
      )
    )
    if (
      inbounds.length === 0 ||
      inbounds.some(
        (inbound) =>
          !inbound?.address ||
          !inbound.router ||
          inbound.halted ||
          inbound.global_trading_paused ||
          inbound.chain_trading_paused ||
          inbound.address.toLowerCase() !==
            internal.intent.inboundAddress.toLowerCase() ||
          inbound.router.toLowerCase() !== internal.intent.router.toLowerCase()
      )
    ) {
      throw new Error(
        `${this.#configuration.label} live vault/router changed after review`
      )
    }
    if ((await provider.getCode(internal.intent.router)) === '0x') {
      throw new Error(`${this.#configuration.label} live router has no deployed code`)
    }
  }

  #validatePersistedSource(
    transaction: Transaction,
    operation: UnifiedCrossChainSwapOperation,
    resolvedSource?: ThorchainAsset & { readonly sourceKind: 'evm' }
  ): void {
    const sourceAsset = resolvedSource ?? getThorchainEvmAsset(operation.fromAssetOptionId)
    if (!sourceAsset) {
      throw new Error(
        `Persisted ${this.#configuration.label} operation names an unknown source`
      )
    }
    const parsed = THORCHAIN_ROUTER_INTERFACE.parseTransaction({
      data: transaction.data,
      value: transaction.value
    })
    if (!parsed || parsed.name !== 'depositWithExpiry') {
      throw new Error(
        `Persisted ${this.#configuration.label} operation has invalid calldata`
      )
    }
    const intent: ThorchainEvmIntent = {
      sourceAsset,
      sourceAddress: operation.sourceAddress,
      inboundAddress: String(parsed.args.vault),
      router: String(transaction.to),
      amountInAtomic: BigInt(operation.amountInAtomic),
      memo: String(parsed.args.memo),
      expirySeconds: Number(parsed.args.expiration),
      chainId: Number(transaction.chainId)
    }
    validateThorchainEvmTransaction({ intent, transaction })
    const minimumThorAtomic = operation.protocolAmountOutMinimumAtomic
      ? BigInt(operation.protocolAmountOutMinimumAtomic)
      : this.#configuration.parseInputAmount(
          operation.amountOutMinimum,
          8
        ).thorAtomic
    const commitment = calculateThorchainEvmCommitment({
      intent,
      transaction,
      destinationOptionId: operation.toAssetOptionId,
      destinationAddress: operation.destinationAddress,
      amountOutMinimumThorAtomic: minimumThorAtomic
    })
    if (commitment !== operation.preparedCommitment) {
      throw new Error(
        `Persisted ${this.#configuration.label} source differs from its commitment`
      )
    }
  }

  async #recoverOperations(
    profile: WalletPublicProfile,
    seed?: Buffer
  ): Promise<void> {
    const operations = (await this.#store.getCrossChainOperations(profile.id)).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        operation.protocol === this.#configuration.protocol
    )
    for (const initial of operations) {
      if (
        initial.status === 'completed' ||
        (initial.destinationTxHash && initial.zcashDestinationShielding)
      ) {
        await this.#postProcessCompleted(profile, seed, initial).catch(
          () => initial
        )
        continue
      }
      if (['refunded', 'failed'].includes(initial.status)) continue
      try {
        const resolvedSource = await this.#configuration.resolveAsset(
          profile,
          initial.fromAssetOptionId
        )
        const sourceAsset =
          resolvedSource?.sourceKind === 'evm'
            ? (resolvedSource as ThorchainAsset & {
                readonly sourceKind: 'evm'
              })
            : undefined
        const underlying = sourceAsset
          ? this.#configuration.getUnderlyingEvmAsset(sourceAsset)
          : undefined
        if (!sourceAsset || !underlying) {
          continue
        }
        const runtime = getDirectEvmSwapRuntime(underlying.networkId)
        let current = await this.#withExecutionProviders(
          runtime,
          (publicProvider, privateProvider) =>
            submitSignedEvmCrossChainOperation({
              operation: initial,
              runtime,
              publicProvider,
              privateProvider,
              persist: (next) => this.#settlement.persist(next),
              validateSource: (transaction) =>
                this.#validatePersistedSource(transaction, initial, sourceAsset)
            }),
          () => false
        )
        if (current.status === 'source-confirmed') {
          current = {
            ...current,
            status: 'settling',
            statusMessage: `Source confirmed; ${this.#configuration.label} is executing the swap`,
            updatedAt: new Date().toISOString()
          }
          await this.#settlement.persist(current)
        }
        if (current.status === 'settling') {
          current = await this.#settlement.track(current)
        }
        await this.#postProcessCompleted(profile, seed, current)
      } catch (error) {
        const diagnostic =
          error instanceof Error
            ? error.message.replaceAll(/\s+/gu, ' ').trim().slice(0, 240)
            : 'unknown recovery error'
        console.error(
          `[${this.providerId}:recovery] ${this.#configuration.label} settlement recovery failed: ${diagnostic}`
        )
        try {
          const latest = (
            await this.#store.getCrossChainOperations(profile.id)
          ).find(
            (operation): operation is UnifiedCrossChainSwapOperation =>
              operation.version === 2 && operation.id === initial.id
          )
          if (
            latest &&
            !['completed', 'refunded', 'failed'].includes(latest.status)
          ) {
            await this.#settlement.persist({
              ...latest,
              statusMessage:
                `${this.#configuration.label} settlement recovery failed; retrying automatically`,
              updatedAt: new Date().toISOString()
            })
          }
        } catch (persistenceError) {
          const persistenceDiagnostic =
            persistenceError instanceof Error
              ? persistenceError.message
                  .replaceAll(/\s+/gu, ' ')
                  .trim()
                  .slice(0, 240)
              : 'unknown persistence error'
          console.error(
            `[${this.providerId}:recovery] could not persist the recovery failure: ${persistenceDiagnostic}`
          )
        }
      }
    }
  }

  async #postProcessCompleted(
    profile: WalletPublicProfile,
    seed: Buffer | undefined,
    operation: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    return (operation.status === 'completed' ||
      Boolean(operation.destinationTxHash && operation.zcashDestinationShielding)) &&
      this.#configuration.postProcessCompleted
      ? this.#configuration.postProcessCompleted(
          profile,
          seed ? Buffer.from(seed) : undefined,
          operation
        )
      : operation
  }

  async #withExecutionProviders<T>(
    runtime: ReturnType<typeof getDirectEvmSwapRuntime>,
    operation: (
      publicProvider: JsonRpcProvider,
      privateProvider: JsonRpcProvider
    ) => Promise<T>,
    shouldRetry: () => boolean
  ): Promise<T> {
    return withEvmProvider(
      runtime.network,
      this.#transport,
      (publicProvider) =>
        runtime.withPrivateProvider(
          this.#transport,
          (privateProvider) => operation(publicProvider, privateProvider),
          { shouldRetryOperation: shouldRetry }
        ),
      { shouldRetryOperation: shouldRetry }
    )
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalThorchainQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      quote.profileId !== profile.id ||
      getAddress(quote.sourceAddress) !== getAddress(profile.evmAddress) ||
      !quote.destinationAddress
    ) {
      throw new Error(
        `The ${this.#configuration.label} quote expired; request a fresh quote`
      )
    }
    return quote
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [id, quote] of this.#quotes) {
      if (Date.parse(quote.publicQuote.expiresAt) <= now) this.#quotes.delete(id)
    }
  }
}
