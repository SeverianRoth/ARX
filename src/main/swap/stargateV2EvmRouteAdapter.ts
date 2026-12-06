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
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../../shared/arxFees'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { deriveEvmPrivateKey } from '../wallet/derivation'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  planExactErc20Authorization,
  signEvmCrossChainBatch,
  submitSignedEvmCrossChainOperation
} from './crossChainEvmTransactions'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { getDirectEvmSwapRuntime } from './directEvmSwapServices'
import {
  erc20SourceBalanceCheck,
  recoverEvmCrossChainSourceOperation,
  reviewedCrossChainGasFeeCapAtomic,
  runEvmCrossChainExclusiveWithProviders
} from './evmCrossChainGuard'
import {
  expectedEvmGasPrice,
  maximumEvmGasPrice
} from './evmGasPricing'
import type { EthereumSwapAsset } from './ethereumSwapConfig'
import {
  getStargateV2Asset,
  STARGATE_V2_NETWORKS,
  STARGATE_V2_PAIRS
} from './stargateV2Config'
import { StargateV2SettlementTracker } from './stargateV2SettlementTracker'
import {
  calculateStargateV2Commitment,
  inspectStargateV2SourceTransaction,
  quoteStargateV2,
  validateStargateV2SendTransaction,
  verifyStargateV2FeePlan,
  verifyStargateV2Topology
} from './stargateV2Transaction'

const QUOTE_TTL_MS = 60_000
const AUTO_SLIPPAGE_BPS = 30
const SOURCE_GAS_FALLBACK = 700_000n
const APPROXIMATE_BLOCK_SECONDS = Object.freeze({
  ethereum: 12,
  bsc: 3,
  base: 2,
  arbitrum: 1,
  polygon: 2,
  avalanche: 2,
  optimism: 2
} as const)

interface InternalStargateQuote {
  readonly publicQuote: SwapQuote
  readonly sourceAsset: EthereumSwapAsset
  readonly destinationAsset: EthereumSwapAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly sourceAmountOutMinimumAtomic: bigint
  readonly bridgeAmountInAtomic: bigint
  readonly arxFeeAtomic: bigint
  readonly officialWrapperFeeAtomic: bigint
  readonly approvalSpender?: string
  readonly nativeMessagingFee: bigint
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

function lossBasisPoints(
  amountIn: bigint,
  inputDecimals: number,
  amountOut: bigint,
  outputDecimals: number
): number {
  const normalizedOut =
    outputDecimals > inputDecimals
      ? amountOut / 10n ** BigInt(outputDecimals - inputDecimals)
      : amountOut * 10n ** BigInt(inputDecimals - outputDecimals)
  if (normalizedOut >= amountIn) return 0
  return Math.min(
    10_000,
    Number(((amountIn - normalizedOut) * 10_000n + amountIn - 1n) / amountIn)
  )
}

async function estimateSourceGas(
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

function explorerUrl(networkId: keyof typeof EVM_NETWORKS, hash: string): string {
  return `${EVM_NETWORKS[networkId].explorerUrl}/tx/${hash}`
}

function estimatedDuration(
  networkId: EthereumSwapAsset['networkId'],
  confirmations: bigint
): { readonly minimum: number; readonly maximum: number } {
  const blockSeconds = APPROXIMATE_BLOCK_SECONDS[
    networkId as keyof typeof APPROXIMATE_BLOCK_SECONDS
  ]
  if (blockSeconds === undefined) {
    throw new Error('Stargate V2 has no finality estimate for this network')
  }
  const boundedConfirmations = Number(
    confirmations > 10_000n ? 10_000n : confirmations
  )
  const sourceFinalitySeconds = Math.ceil(
    boundedConfirmations * blockSeconds
  )
  return {
    minimum: Math.max(15, sourceFinalitySeconds + 15),
    maximum: Math.max(120, sourceFinalitySeconds * 2 + 180)
  }
}

function alignStargateGrossAmountToSharedDecimals(
  grossAmountInAtomic: bigint,
  conversionRate: bigint,
  isNative: boolean
): bigint {
  if (conversionRate <= 1n || grossAmountInAtomic <= 0n) {
    return grossAmountInAtomic
  }
  const netFor = (gross: bigint): bigint => {
    const arxFee = (gross * BigInt(ARX_SWAP_FEE_BASIS_POINTS)) / 10_000n
    const wrapperFee = isNative ? 0n : (gross * 2n) / 10_000n
    return gross - arxFee - wrapperFee
  }
  let candidate = grossAmountInAtomic
  for (let step = 0; step < 8 && candidate > 0n; step += 1) {
    const remainder = netFor(candidate) % conversionRate
    if (remainder === 0n) return candidate
    if (candidate <= remainder) return 0n
    candidate -= remainder
  }
  return candidate
}

export class StargateV2EvmRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId = 'stargate' as const
  readonly supportedPairs = STARGATE_V2_PAIRS
  readonly supportedNetworkIds = STARGATE_V2_NETWORKS
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #evmTransactions: EvmTransactionCoordinator
  readonly #settlement: StargateV2SettlementTracker
  readonly #quotes = new Map<string, InternalStargateQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    evmTransactions: EvmTransactionCoordinator
  ) {
    this.#transport = transport
    this.#store = store
    this.#evmTransactions = evmTransactions
    this.#settlement = new StargateV2SettlementTracker(transport, store)
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const sourceAsset = getStargateV2Asset(request.fromAssetOptionId)
    const destinationAsset = getStargateV2Asset(request.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      !this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      ) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('Stargate V2 Taxi does not support this route')
    }
    const sourceAddress = profile.evmAddress
    const destinationAddress = profile.evmAddress
    const requestedAmountInAtomic = parseDecimalUnits(
      request.amount,
      sourceAsset.decimals
    )
    const slippageBasisPoints =
      request.slippage.mode === 'custom'
        ? request.slippage.basisPoints
        : AUTO_SLIPPAGE_BPS
    return withEvmProvider(
      EVM_NETWORKS[sourceAsset.networkId],
      this.#transport,
      async (sourceProvider) =>
        withEvmProvider(
          EVM_NETWORKS[destinationAsset.networkId],
          this.#transport,
          async (destinationProvider) => {
            const topology = await verifyStargateV2Topology(
              sourceProvider,
              destinationProvider,
              sourceAsset,
              destinationAsset
            )
            const conversionRate =
              10n ** BigInt(sourceAsset.decimals - topology.sharedDecimals)
            const amountInAtomic = alignStargateGrossAmountToSharedDecimals(
              requestedAmountInAtomic,
              conversionRate,
              sourceAsset.native
            )
            if (amountInAtomic <= 0n) {
              throw new Error(
                `The post-fee Stargate amount supports at most ${topology.sharedDecimals} decimal places`
              )
            }
            const protocol = await quoteStargateV2(
              sourceProvider,
              sourceAsset,
              destinationAsset,
              sourceAddress,
              destinationAddress,
              amountInAtomic,
              slippageBasisPoints
            )
            if (
              topology.availableCreditAtomic < protocol.bridgeAmountInAtomic
            ) {
              throw new Error('Stargate V2 has insufficient live path credit')
            }
            if (protocol.bridgeAmountInAtomic % conversionRate !== 0n) {
              throw new Error(
                `The post-fee Stargate amount supports at most ${topology.sharedDecimals} decimal places`
              )
            }
            const approvalSpender = protocol.approvalSpender
            const authorization = approvalSpender
              ? await planExactErc20Authorization(sourceProvider, {
                  tokenAddress: sourceAsset.address,
                  owner: sourceAddress,
                  spender: approvalSpender,
                  desiredAllowance: amountInAtomic
                })
              : {
                  approvalRequired: false,
                  resetRequired: false,
                  currentAllowance: amountInAtomic,
                  intents: [],
                  totalGasLimit: 0n
                }
            const runtime = getDirectEvmSwapRuntime(sourceAsset.networkId)
            const [sourceGas, feeData, blockNumber] = await Promise.all([
              estimateSourceGas(
                sourceProvider,
                sourceAddress,
                protocol.transaction
              ),
              sourceProvider.getFeeData(),
              sourceProvider.getBlockNumber()
            ])
            const expectedGasPrice = expectedEvmGasPrice(
              feeData,
              runtime.transactionEnvelope
            )
            const gasPrice = maximumEvmGasPrice(feeData)
            const totalGas = sourceGas.gas + authorization.totalGasLimit
            const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
            const preparedCommitment = calculateStargateV2Commitment({
              sourceAsset,
              destinationAsset,
              sourceAddress,
              destinationAddress,
              amountInAtomic,
              sourceAmountOutMinimumAtomic:
                protocol.sourceAmountOutMinimumAtomic,
              nativeMessagingFee: protocol.nativeMessagingFee,
              transaction: protocol.transaction,
              quoteDeadline: expiresAt
            })
            const providerFeeBasisPoints = lossBasisPoints(
              amountInAtomic - protocol.arxFeeAtomic,
              sourceAsset.decimals,
              protocol.amountOutAtomic,
              destinationAsset.decimals
            )
            const id = randomUUID()
            const publicQuote: SwapQuote = {
              id,
              providerId: this.providerId,
              networkId: sourceAsset.networkId,
              destinationNetworkId: destinationAsset.networkId,
              executionKind: 'cross-chain',
              crossChainRoute: {
                protocol: 'stargate-v2-taxi',
                label: 'Stargate V2 Taxi',
                destinationAssetForm: destinationAsset.native
                  ? 'native'
                  : 'issuer-native',
                automaticCompletion: true,
                trustModel: 'dvn-attested'
              },
              chainId: runtime.chainId,
              fromAssetOptionId: sourceAsset.optionId,
              toAssetOptionId: destinationAsset.optionId,
              amountIn: formatUnits(amountInAtomic, sourceAsset.decimals),
              amountOut: formatUnits(
                protocol.amountOutAtomic,
                destinationAsset.decimals
              ),
              amountOutMinimum: formatUnits(
                protocol.amountOutMinimumAtomic,
                destinationAsset.decimals
              ),
              rate: rate(
                amountInAtomic,
                sourceAsset.decimals,
                protocol.amountOutAtomic,
                destinationAsset.decimals
              ),
              route: [],
              effectiveSlippageBasisPoints: slippageBasisPoints,
              autoSuggestedSlippageBasisPoints: AUTO_SLIPPAGE_BPS,
              ...(protocol.officialWrapperFeeAtomic > 0n
                ? {
                    includedProtocolFees: [
                      {
                        label: 'Stargate OFTWrapper fee',
                        amount: formatUnits(
                          protocol.officialWrapperFeeAtomic,
                          sourceAsset.decimals
                        ),
                        assetSymbol: sourceAsset.symbol,
                        networkName: runtime.network.name
                      }
                    ]
                  }
                : {}),
              arxFee: {
                basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
                amount: formatUnits(
                  protocol.arxFeeAtomic,
                  sourceAsset.decimals
                ),
                assetSymbol: sourceAsset.symbol,
                chargedOn: 'input',
                settlementLabel: 'Paid atomically on the source chain',
                treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
              },
              providerFeeBasisPoints,
              priceImpactBasisPoints: providerFeeBasisPoints,
              preparedCommitment,
              executionProtection: runtime.executionProtection,
              freshnessProtection: {
                mode: 'minimum-output-and-cancellation',
                label: 'On-chain minimum output plus pre-broadcast expiry',
                onchainDeadline: false
              },
              gas: {
                approvalRequired: authorization.approvalRequired,
                resetRequired: authorization.resetRequired,
                currentAllowance: formatUnits(
                  authorization.currentAllowance,
                  sourceAsset.decimals
                ),
                swapGasLimit: sourceGas.gas.toString(),
                swapFeeNative: gasPrice
                  ? formatUnits(sourceGas.gas * gasPrice, 18)
                  : undefined,
                networkFeeNative: expectedGasPrice
                  ? formatUnits(totalGas * expectedGasPrice, 18)
                  : undefined,
                protocolFeeNative: formatUnits(
                  protocol.nativeMessagingFee,
                  18
                ),
                totalGasLimit: totalGas.toString(),
                totalFeeNative: gasPrice
                  ? formatUnits(
                      totalGas * gasPrice + protocol.nativeMessagingFee,
                      18
                    )
                  : undefined,
                feeEstimateComplete:
                  !sourceGas.fallback &&
                  runtime.network.fees.previewCoverage === 'maximum-total',
                ...(sourceGas.fallback
                  ? {
                      feeWarning:
                        'Source gas uses a conservative cap until the exact approval confirms'
                    }
                  : {}),
                nativeSymbol: runtime.nativeSymbol
              },
              estimatedDurationSeconds: estimatedDuration(
                sourceAsset.networkId,
                topology.sendSecurity.confirmations
              ),
              blockNumber,
              expiresAt
            }
            this.#quotes.set(id, {
              publicQuote,
              sourceAsset,
              destinationAsset,
              sourceAddress,
              destinationAddress,
              amountInAtomic,
              amountOutAtomic: protocol.amountOutAtomic,
              amountOutMinimumAtomic: protocol.amountOutMinimumAtomic,
              sourceAmountOutMinimumAtomic:
                protocol.sourceAmountOutMinimumAtomic,
              bridgeAmountInAtomic: protocol.bridgeAmountInAtomic,
              arxFeeAtomic: protocol.arxFeeAtomic,
              officialWrapperFeeAtomic:
                protocol.officialWrapperFeeAtomic,
              ...(protocol.approvalSpender
                ? { approvalSpender: protocol.approvalSpender }
                : {}),
              nativeMessagingFee: protocol.nativeMessagingFee,
              sourceTransaction: protocol.transaction,
              sourceGasLimit: sourceGas.gas
            })
            return structuredClone(publicQuote)
          }
        )
    )
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string
  ): Promise<SwapTransactionResult> {
    try {
      const internal = this.#consumeQuote(profile, quoteId)
      const privateKey = deriveEvmPrivateKey(seed)
      let signer: Wallet
      try {
        signer = new Wallet(`0x${privateKey.toString('hex')}`)
      } finally {
        privateKey.fill(0)
      }
      if (getAddress(signer.address) !== getAddress(internal.sourceAddress)) {
        throw new Error('The Stargate quote belongs to a different wallet')
      }
      const runtime = getDirectEvmSwapRuntime(internal.sourceAsset.networkId)
      let durable = false
      const reviewedMaxGasFeeAtomic = reviewedCrossChainGasFeeCapAtomic(
        internal.publicQuote
      )
      const tokenBalanceCheck = erc20SourceBalanceCheck({
        isNative: internal.sourceAsset.native,
        tokenAddress: internal.sourceAsset.address,
        requiredAmount: internal.amountInAtomic,
        tokenSymbol: internal.sourceAsset.symbol
      })
      const next = await runEvmCrossChainExclusiveWithProviders({
        evmTransactions: this.#evmTransactions,
        runtime,
        transport: this.#transport,
        owner: signer.address,
        shouldRetry: () => !durable,
        operation: async (publicProvider, privateProvider) => {
          const topology = await withEvmProvider(
            EVM_NETWORKS[internal.destinationAsset.networkId],
            this.#transport,
            (destinationProvider) =>
              verifyStargateV2Topology(
                publicProvider,
                destinationProvider,
                internal.sourceAsset,
                internal.destinationAsset
              )
          )
          const feePlan = await verifyStargateV2FeePlan(
            publicProvider,
            internal.sourceAsset,
            internal.amountInAtomic
          )
          const conversionRate =
            10n **
            BigInt(internal.sourceAsset.decimals - topology.sharedDecimals)
          if (
            feePlan.mode !==
              (internal.sourceAsset.native
                ? 'multicall3-native'
                : 'official-oft-wrapper') ||
            feePlan.bridgeAmountInAtomic !== internal.bridgeAmountInAtomic ||
            feePlan.arxFeeAtomic !== internal.arxFeeAtomic ||
            feePlan.officialWrapperFeeAtomic !==
              internal.officialWrapperFeeAtomic ||
            feePlan.approvalSpender !== internal.approvalSpender ||
            topology.availableCreditAtomic < internal.bridgeAmountInAtomic ||
            internal.bridgeAmountInAtomic % conversionRate !== 0n
          ) {
            throw new Error('The Stargate fee or route state changed after review')
          }
          validateStargateV2SendTransaction({
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            amountInAtomic: internal.amountInAtomic,
            sourceAmountOutMinimumAtomic:
              internal.sourceAmountOutMinimumAtomic,
            nativeMessagingFee: internal.nativeMessagingFee,
            transaction: internal.sourceTransaction
          })
          const commitment = calculateStargateV2Commitment({
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            amountInAtomic: internal.amountInAtomic,
            sourceAmountOutMinimumAtomic:
              internal.sourceAmountOutMinimumAtomic,
            nativeMessagingFee: internal.nativeMessagingFee,
            transaction: internal.sourceTransaction,
            quoteDeadline: internal.publicQuote.expiresAt
          })
          if (commitment !== internal.publicQuote.preparedCommitment) {
            throw new Error('The Stargate source changed after review')
          }
          const authorization = internal.sourceAsset.native
            ? { intents: [] }
            : await planExactErc20Authorization(publicProvider, {
                tokenAddress: internal.sourceAsset.address,
                owner: internal.sourceAddress,
                spender: internal.approvalSpender!,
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
            sourceExpiresAt: internal.publicQuote.expiresAt,
            ...(tokenBalanceCheck ? { tokenBalanceCheck } : {}),
            ...(reviewedMaxGasFeeAtomic !== undefined
              ? { reviewedMaxGasFeeAtomic }
              : {})
          })
          const now = new Date().toISOString()
          const operation: UnifiedCrossChainSwapOperation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: 'stargate-v2-taxi',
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
            amountOutMinimumAtomic: internal.amountOutMinimumAtomic.toString(),
            sourceAmountOutMinimumAtomic:
              internal.sourceAmountOutMinimumAtomic.toString(),
            providerQuoteId: `0x${createHash('sha256')
              .update(commitment)
              .digest('hex')}`,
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
              kind: 'stargate-message',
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
              this.#validatePersistedSource(transaction, operation)
          })
          const settled =
            submitted.status === 'source-confirmed'
              ? ({
                  ...submitted,
                  status: 'settling' as const,
                  statusMessage:
                    'Source confirmed; Stargate V2 Taxi delivery is in progress',
                  updatedAt: new Date().toISOString()
                } satisfies UnifiedCrossChainSwapOperation)
              : submitted
          if (settled !== submitted) await this.#settlement.persist(settled)
          return settled
        }
      })
      const reconciled =
        next.status === 'settling'
          ? await this.#settlement.track(next).catch(() => next)
          : next
      return {
        txHash: reconciled.sourceTransaction.txHash,
        status:
          reconciled.status === 'source-confirmed' ||
          reconciled.status === 'settling' ||
          reconciled.status === 'completed'
            ? 'confirmed'
            : 'submitted',
        explorerUrl: explorerUrl(
          internal.sourceAsset.networkId,
          reconciled.sourceTransaction.txHash
        ),
        ...(reconciled.sourceBlockNumber !== undefined
          ? { blockNumber: reconciled.sourceBlockNumber }
          : {}),
        ...(reconciled.destinationTxHash
          ? {
              destinationTxHash: reconciled.destinationTxHash,
              destinationExplorerUrl: reconciled.destinationExplorerUrl
            }
          : {}),
        ...(reconciled.authorizationTransactions.find(
          (entry) => entry.kind === 'reset'
        )
          ? {
              resetTxHash: reconciled.authorizationTransactions.find(
                (entry) => entry.kind === 'reset'
              )!.txHash
            }
          : {}),
        ...(reconciled.authorizationTransactions.find(
          (entry) => entry.kind === 'approval'
        )
          ? {
              approvalTxHash: reconciled.authorizationTransactions.find(
                (entry) => entry.kind === 'approval'
              )!.txHash
            }
          : {})
      }
    } finally {
      seed.fill(0)
    }
  }

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlement.history(profile)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  #validatePersistedSource(
    transaction: Transaction,
    operation: UnifiedCrossChainSwapOperation
  ): void {
    const sourceAsset = getStargateV2Asset(operation.fromAssetOptionId)
    const destinationAsset = getStargateV2Asset(operation.toAssetOptionId)
    if (!sourceAsset || !destinationAsset) {
      throw new Error('Persisted Stargate operation names an unknown asset')
    }
    const decoded = inspectStargateV2SourceTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      transaction
    })
    const nativeMessagingFee = decoded.nativeMessagingFee
    validateStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      amountInAtomic: BigInt(operation.amountInAtomic),
      sourceAmountOutMinimumAtomic: BigInt(
        operation.sourceAmountOutMinimumAtomic ??
          operation.amountOutMinimumAtomic
      ),
      nativeMessagingFee,
      transaction: {
        from: transaction.from,
        to: transaction.to,
        data: transaction.data,
        value: transaction.value,
        chainId: transaction.chainId
      }
    }, { allowLegacyDirect: true })
    const commitment = calculateStargateV2Commitment({
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      amountInAtomic: BigInt(operation.amountInAtomic),
      sourceAmountOutMinimumAtomic: BigInt(
        operation.sourceAmountOutMinimumAtomic ??
          operation.amountOutMinimumAtomic
      ),
      nativeMessagingFee,
      transaction,
      quoteDeadline: operation.quoteDeadline
    })
    if (commitment !== operation.preparedCommitment) {
      throw new Error('Persisted Stargate source differs from its commitment')
    }
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (await this.#store.getCrossChainOperations(profile.id)).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 && operation.providerId === this.providerId
    )
    for (const initial of operations) {
      if (['completed', 'refunded', 'failed'].includes(initial.status)) continue
      try {
        const sourceAsset = getStargateV2Asset(initial.fromAssetOptionId)
        if (!sourceAsset) continue
        const runtime = getDirectEvmSwapRuntime(sourceAsset.networkId)
        const current = await recoverEvmCrossChainSourceOperation({
          evmTransactions: this.#evmTransactions,
          store: this.#store,
          runtime,
          transport: this.#transport,
          initial,
          settlingMessage:
            'Source confirmed; Stargate V2 Taxi delivery is in progress',
          persist: (next) => this.#settlement.persist(next),
          validateSource: (transaction, operation) =>
            this.#validatePersistedSource(transaction, operation)
        })
        if (current.status === 'settling') await this.#settlement.track(current)
      } catch {
        // The exact signed bytes and route identity remain durable for retry.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalStargateQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      getAddress(quote.sourceAddress) !== getAddress(profile.evmAddress) ||
      getAddress(quote.destinationAddress) !== getAddress(profile.evmAddress)
    ) {
      throw new Error('The Stargate quote expired; request a fresh quote')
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
