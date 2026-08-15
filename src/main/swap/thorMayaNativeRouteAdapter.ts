import { createHash, randomUUID } from 'node:crypto'

import { formatUnits } from 'ethers'

import type {
  CrossChainSwapProtocolId,
  CrossChainSwapProviderId,
  SwapAssetOptionId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletAssetId,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { getTransactionExplorerUrl } from '../wallet/explorers'
import { parseDecimalUnits } from '../wallet/amounts'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import type { ThorchainAsset } from './thorchainConfig'
import type { ThorchainSettlementTracker } from './thorchainSettlementTracker'
import type { ReconciledThorchainQuote } from './thorchainValidation'
import {
  SwapWalletAccess,
  wipeSwapWalletKeyMaterial,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'

const AUTO_LIQUIDITY_TOLERANCE_BPS = 50
const LOCAL_QUOTE_TTL_MS = 60_000

export interface ThresholdNativeDestinationAdjustment {
  readonly expectedOutAtomic: bigint
  readonly minimumOutAtomic: bigint
  readonly includedProtocolFees?: SwapQuote['includedProtocolFees']
  readonly routeWarning?: string
  readonly durationExtraSeconds?: number
}

export interface ThresholdNativeRouteConfiguration {
  readonly providerId: Extract<CrossChainSwapProviderId, 'thorchain' | 'mayachain'>
  readonly protocol: Extract<
    CrossChainSwapProtocolId,
    'thorchain-swap' | 'mayachain-swap'
  >
  readonly label: 'THORChain' | 'MayaChain'
  readonly recoveryKind: 'thorchain-inbound' | 'mayachain-inbound'
  readonly sourceAsset: ThorchainAsset & { readonly protocolSettlement: true }
  readonly sourceWalletAssetId: Extract<WalletAssetId, 'rune' | 'cacao'>
  readonly nativeFeeAtomic: bigint
  readonly depositGasLimit: bigint
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedNetworkPairs: ReadonlySet<string>
  readonly minimumDurationSeconds: number
  readonly settlement: ThorchainSettlementTracker
  resolveAsset(
    profile: WalletPublicProfile,
    optionId: SwapAssetOptionId
  ): Promise<ThorchainAsset | undefined>
  resolveDestinationAddress(input: {
    readonly profile: WalletPublicProfile
    readonly destinationAsset: ThorchainAsset
    readonly keyMaterial?: SwapWalletKeyMaterial
  }): Promise<string>
  quote(input: {
    readonly sourceAsset: ThorchainAsset
    readonly destinationAsset: ThorchainAsset
    readonly amountProtocolAtomic: bigint
    readonly destinationAddress: string
    readonly refundAddress: string
    readonly liquidityToleranceBasisPoints: number
  }): Promise<ReconciledThorchainQuote>
  durationEstimate(
    protocolSeconds: number,
    minimumSeconds: number
  ): { readonly minimum: number; readonly maximum: number }
  adjustDestinationQuote?(input: {
    readonly destinationAsset: ThorchainAsset
    readonly expectedOutAtomic: bigint
    readonly minimumOutAtomic: bigint
  }): ThresholdNativeDestinationAdjustment
  postProcessCompleted?(
    profile: WalletPublicProfile,
    seed: Buffer | undefined,
    completed: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation>
}

interface NativeIntent {
  readonly sourceAddress: string
  readonly destinationOptionId: string
  readonly destinationAddress: string
  readonly amountInAtomic: string
  readonly memo: string
  readonly quoteDeadline: string
}

interface InternalNativeQuote {
  readonly profileId: string
  readonly publicQuote: SwapQuote
  readonly sourceAsset: ThorchainAsset
  readonly destinationAsset: ThorchainAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly protocolAmountOutMinimumAtomic: bigint
  readonly providerQuoteId: string
  readonly intent: NativeIntent
}

function commitment(intent: NativeIntent): string {
  return `0x${createHash('sha256')
    .update(JSON.stringify(intent))
    .digest('hex')}`
}

function rate(
  amountIn: bigint,
  inputDecimals: number,
  amountOut: bigint,
  outputDecimals: number
): string {
  const scale = 10n ** 18n
  return formatUnits(
    (amountOut * 10n ** BigInt(inputDecimals) * scale) /
      (amountIn * 10n ** BigInt(outputDecimals)),
    18
  )
}

function signedReference(input: {
  readonly networkId: string
  readonly memo: string
  readonly destinationAddress: string
  readonly amountInAtomic: string
  readonly signedFormat: string
  readonly signedTransactionBase64: string
}): string {
  return Buffer.from(
    JSON.stringify({ version: 1, transactionKind: 'MsgDeposit', ...input }),
    'utf8'
  ).toString('base64')
}

export class ThorMayaNativeRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId: ThresholdNativeRouteConfiguration['providerId']
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedNetworkPairs: ReadonlySet<string>
  readonly #store: PublicStateStore
  readonly #walletAccess: SwapWalletAccess
  readonly #config: ThresholdNativeRouteConfiguration
  readonly #quotes = new Map<string, InternalNativeQuote>()

  constructor(
    store: PublicStateStore,
    walletAccess: SwapWalletAccess,
    config: ThresholdNativeRouteConfiguration
  ) {
    if (!walletAccess.available) {
      throw new Error(`${config.label} native routes require wallet transaction access`)
    }
    this.#store = store
    this.#walletAccess = walletAccess
    this.#config = config
    this.providerId = config.providerId
    this.supportedPairs = config.supportedPairs
    this.supportedNetworkIds = config.supportedNetworkIds
    this.supportedNetworkPairs = config.supportedNetworkPairs
  }

  async supportsPair(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<boolean> {
    if (
      request.fromAssetOptionId !== this.#config.sourceAsset.optionId ||
      request.toAssetOptionId === request.fromAssetOptionId ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      return false
    }
    const destination = await this.#config.resolveAsset(
      profile,
      request.toAssetOptionId
    )
    return (
      destination !== undefined &&
      destination.networkId !== this.#config.sourceAsset.networkId
    )
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    if (!(await this.supportsPair(profile, request))) {
      throw new Error(`${this.#config.label} does not support this native source route`)
    }
    if (!keyMaterial) {
      throw new Error(`Unlock ARX to quote this ${this.#config.label} route`)
    }
    const sourceAsset = this.#config.sourceAsset
    const destinationAsset = await this.#config.resolveAsset(
      profile,
      request.toAssetOptionId
    )
    if (!destinationAsset) {
      throw new Error(`${this.#config.label} destination asset is unavailable`)
    }
    const [sourceAddress, destinationAddress] = await Promise.all([
      this.#walletAccess.address(
        profile,
        sourceAsset.networkId,
        keyMaterial
      ),
      this.#config.resolveDestinationAddress({
        profile,
        destinationAsset,
        keyMaterial
      })
    ])
    const amountInAtomic = parseDecimalUnits(request.amount, sourceAsset.decimals)
    if (amountInAtomic <= 0n) {
      throw new Error(`${this.#config.label} swap amount must be positive`)
    }
    const effectiveSlippageBasisPoints =
      request.slippage.mode === 'custom'
        ? request.slippage.basisPoints
        : AUTO_LIQUIDITY_TOLERANCE_BPS
    const reconciled = await this.#config.quote({
      sourceAsset,
      destinationAsset,
      amountProtocolAtomic: amountInAtomic,
      destinationAddress,
      refundAddress: sourceAddress,
      liquidityToleranceBasisPoints: effectiveSlippageBasisPoints
    })
    const adjusted = this.#config.adjustDestinationQuote?.({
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
      throw new Error(`${this.#config.label} returned an invalid destination amount`)
    }
    const quoteDeadline = new Date(reconciled.expirySeconds * 1_000).toISOString()
    const intent: NativeIntent = {
      sourceAddress,
      destinationOptionId: destinationAsset.optionId,
      destinationAddress,
      amountInAtomic: amountInAtomic.toString(),
      memo: reconciled.memo,
      quoteDeadline
    }
    const id = randomUUID()
    const providerQuoteId = createHash('sha256')
      .update(
        JSON.stringify({
          memo: reconciled.memo,
          expiry: reconciled.expirySeconds,
          height: reconciled.thorHeight,
          sourceAddress
        })
      )
      .digest('hex')
    const nativeFee = formatUnits(
      this.#config.nativeFeeAtomic,
      sourceAsset.decimals
    )
    const publicQuote: SwapQuote = {
      id,
      providerId: this.providerId,
      networkId: sourceAsset.networkId,
      destinationNetworkId: destinationAsset.networkId,
      executionKind: 'cross-chain',
      crossChainRoute: {
        protocol: this.#config.protocol,
        label: this.#config.label,
        destinationAssetForm: destinationAsset.destinationAssetForm,
        automaticCompletion: true,
        trustModel: 'threshold-vault'
      },
      chainId: 0,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountIn: formatUnits(amountInAtomic, sourceAsset.decimals),
      amountOut: formatUnits(
        adjusted.expectedOutAtomic,
        destinationAsset.decimals
      ),
      amountOutMinimum: formatUnits(
        adjusted.minimumOutAtomic,
        destinationAsset.decimals
      ),
      rate: rate(
        amountInAtomic,
        sourceAsset.decimals,
        adjusted.expectedOutAtomic,
        destinationAsset.decimals
      ),
      route: [],
      effectiveSlippageBasisPoints,
      autoSuggestedSlippageBasisPoints: AUTO_LIQUIDITY_TOLERANCE_BPS,
      arxFee: reconciled.arxFee,
      providerFeeBasisPoints: reconciled.providerFeeBasisPoints,
      priceImpactBasisPoints: Math.max(
        0,
        reconciled.selected.quote.fees.slippage_bps
      ),
      ...(adjusted.includedProtocolFees
        ? { includedProtocolFees: adjusted.includedProtocolFees }
        : {}),
      ...(adjusted.routeWarning
        ? { routeWarning: adjusted.routeWarning }
        : {}),
      preparedCommitment: commitment(intent),
      executionProtection: {
        mode: 'public-mempool',
        label: `Native ${sourceAsset.symbol} MsgDeposit broadcast`,
        failClosed: false
      },
      freshnessProtection: {
        mode: 'onchain-deadline',
        label: `${this.#config.label} expiry, price limit, and automatic refund`,
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: formatUnits(amountInAtomic, sourceAsset.decimals),
        swapGasLimit: this.#config.depositGasLimit.toString(),
        swapFeeNative: nativeFee,
        networkFeeNative: nativeFee,
        totalGasLimit: this.#config.depositGasLimit.toString(),
        totalFeeNative: nativeFee,
        feeEstimateComplete: true,
        nativeSymbol: sourceAsset.symbol as 'RUNE' | 'CACAO'
      },
      estimatedDurationSeconds: this.#config.durationEstimate(
        reconciled.durationSeconds + (adjusted.durationExtraSeconds ?? 0),
        this.#config.minimumDurationSeconds
      ),
      blockNumber: reconciled.thorHeight,
      expiresAt: new Date(
        Math.min(
          reconciled.expirySeconds * 1_000,
          Date.now() + LOCAL_QUOTE_TTL_MS
        )
      ).toISOString()
    }
    this.#quotes.set(id, {
      profileId: profile.id,
      publicQuote,
      sourceAsset,
      destinationAsset,
      sourceAddress,
      destinationAddress,
      amountInAtomic,
      amountOutMinimumAtomic: adjusted.minimumOutAtomic,
      protocolAmountOutMinimumAtomic: reconciled.minimumOutThorAtomic,
      providerQuoteId,
      intent
    })
    return structuredClone(publicQuote)
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult> {
    const material = entropy ? { seed, entropy } : undefined
    try {
      if (!material) throw new Error('Unlock ARX before executing this swap')
      await this.#recoverOperations(profile, Buffer.from(seed))
      const internal = this.#consumeQuote(profile, quoteId)
      const unresolved = (
        await this.#store.getCrossChainOperations(profile.id)
      ).find(
        (operation) =>
          operation.version === 2 &&
          operation.providerId === this.providerId &&
          operation.sourceNetworkId === internal.sourceAsset.networkId &&
          !['completed', 'refunded', 'failed'].includes(operation.status)
      )
      if (unresolved) {
        throw new Error(
          `A previous ${internal.sourceAsset.symbol} cross-chain swap is unresolved`
        )
      }
      if (commitment(internal.intent) !== internal.publicQuote.preparedCommitment) {
        throw new Error(`${this.#config.label} native intent changed after review`)
      }
      let operation: UnifiedCrossChainSwapOperation | undefined
      const result = await this.#walletAccess.broadcastNativeTransfer({
        profile,
        material,
        networkId: internal.sourceAsset.networkId,
        assetId: this.#config.sourceWalletAssetId,
        to: internal.destinationAddress,
        amount: internal.publicQuote.amountIn,
        memo: internal.intent.memo,
        protocolDeposit: true,
        validatePreview: (preview) => {
          if (
            preview.from !== internal.sourceAddress ||
            preview.to !== internal.destinationAddress ||
            preview.amount !== internal.publicQuote.amountIn ||
            preview.memo !== internal.intent.memo
          ) {
            throw new Error(
              `${this.#config.label} MsgDeposit preview changed the reviewed intent`
            )
          }
          const fee = parseDecimalUnits(
            preview.feeAmount,
            internal.sourceAsset.decimals
          )
          if (fee !== this.#config.nativeFeeAtomic) {
            throw new Error(
              `${this.#config.label} native fee changed; request a fresh quote`
            )
          }
        },
        beforeBroadcast: async (checkpoint) => {
          const now = new Date().toISOString()
          operation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: this.#config.protocol,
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
              internal.protocolAmountOutMinimumAtomic.toString(),
            providerQuoteId: internal.providerQuoteId,
            quoteDeadline: internal.intent.quoteDeadline,
            preparedCommitment: internal.publicQuote.preparedCommitment!,
            authorizationTransactions: [],
            sourceTransaction: {
              format: 'chain-native-reference',
              txHash: checkpoint.transactionId,
              rawTransaction: signedReference({
                networkId: internal.sourceAsset.networkId,
                memo: internal.intent.memo,
                destinationAddress: internal.destinationAddress,
                amountInAtomic: internal.amountInAtomic.toString(),
                signedFormat: checkpoint.signedFormat,
                signedTransactionBase64: checkpoint.signedTransactionBase64
              }),
              expiresAt: internal.intent.quoteDeadline
            },
            recovery: {
              kind: this.#config.recoveryKind,
              primaryId: checkpoint.transactionId
            },
            statusMessage: `Signed native ${internal.sourceAsset.symbol} ${this.#config.label} MsgDeposit`,
            createdAt: now,
            updatedAt: now
          }
          await this.#config.settlement.persist(operation)
        }
      })
      if (!operation || operation.sourceTransaction.txHash !== result.txid) {
        throw new Error(
          `${this.#config.label} broadcast did not match the signed checkpoint`
        )
      }
      operation = {
        ...operation,
        status: 'settling',
        statusMessage: `Native ${internal.sourceAsset.symbol} deposit submitted; ${this.#config.label} is processing the swap`,
        updatedAt: new Date().toISOString()
      }
      await this.#config.settlement.persist(operation)
      let settled = await this.#config.settlement
        .track(operation)
        .catch(() => operation!)
      if (settled.status === 'completed' && this.#config.postProcessCompleted) {
        settled = await this.#config.postProcessCompleted(
          profile,
          Buffer.from(seed),
          settled
        )
      }
      return {
        txHash: result.txid,
        status: settled.status === 'completed' ? 'confirmed' : 'submitted',
        explorerUrl: getTransactionExplorerUrl(
          internal.sourceAsset.networkId,
          result.txid
        ),
        ...(settled.destinationTxHash
          ? {
              destinationTxHash: settled.destinationTxHash,
              ...(settled.destinationExplorerUrl
                ? { destinationExplorerUrl: settled.destinationExplorerUrl }
                : {})
            }
          : {})
      }
    } finally {
      wipeSwapWalletKeyMaterial(material)
    }
  }

  async getHistory(
    profile: WalletPublicProfile,
    seed?: Buffer
  ): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile, seed)
    return this.#config.settlement.history(profile)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #recoverOperations(
    profile: WalletPublicProfile,
    seed?: Buffer
  ): Promise<void> {
    try {
      const operations = (
        await this.#store.getCrossChainOperations(profile.id)
      ).filter(
        (operation): operation is UnifiedCrossChainSwapOperation =>
          operation.version === 2 &&
          operation.providerId === this.providerId &&
          operation.fromAssetOptionId === this.#config.sourceAsset.optionId
      )
      for (const stored of operations) {
        if (['refunded', 'failed'].includes(stored.status)) continue
        if (stored.status === 'completed') {
          if (this.#config.postProcessCompleted) {
            await this.#config
              .postProcessCompleted(
                profile,
                seed ? Buffer.from(seed) : undefined,
                stored
              )
              .catch(() => stored)
          }
          continue
        }
        const operation =
          stored.status === 'settling'
            ? stored
            : {
                ...stored,
                status: 'settling' as const,
                statusMessage: `Recovering ${this.#config.label} native deposit`,
                updatedAt: new Date().toISOString()
              }
        try {
          if (operation !== stored) {
            await this.#config.settlement.persist(operation)
          }
          let settled = await this.#config.settlement.track(operation)
          if (
            settled.status === 'completed' &&
            this.#config.postProcessCompleted
          ) {
            settled = await this.#config.postProcessCompleted(
              profile,
              seed ? Buffer.from(seed) : undefined,
              settled
            )
          }
        } catch {
          // Durable signed bytes and transaction id remain available for retry.
        }
      }
    } finally {
      seed?.fill(0)
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalNativeQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      quote.profileId !== profile.id ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now()
    ) {
      throw new Error(`${this.#config.label} native quote expired; request a fresh quote`)
    }
    return quote
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [id, quote] of this.#quotes) {
      if (Date.parse(quote.publicQuote.expiresAt) <= now) {
        this.#quotes.delete(id)
      }
    }
  }
}
