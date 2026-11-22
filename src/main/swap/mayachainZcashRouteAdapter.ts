import { createHash, randomUUID } from 'node:crypto'

import { formatUnits } from 'ethers'

import type {
  SwapAssetOptionId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { getTransactionExplorerUrl } from '../wallet/explorers'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import {
  MAYACHAIN_SUPPORTED_NETWORKS,
  MAYACHAIN_ZCASH_SOURCE_NETWORKS,
  MAYACHAIN_ZCASH_SOURCE_PAIRS,
  resolveMayachainAsset,
  type MayachainAsset
} from './mayachainConfig'
import {
  MayachainRuntime,
  type MayachainZcashDepositConfiguration
} from './mayachainRuntime'
import { createMayachainSettlementTracker } from './mayachainSettlementTracker'
import {
  mayachainDurationEstimate,
  parseMayachainInputAmount,
  reconcileMayachainQuotes
} from './mayachainValidation'
import { reconcileFreshThresholdQuote } from './thorchainValidation'
import {
  SwapWalletAccess,
  wipeSwapWalletKeyMaterial,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'

const AUTO_LIQUIDITY_TOLERANCE_BPS = 50
const LOCAL_QUOTE_TTL_MS = 60_000

interface MayachainZcashIntent {
  readonly sourceAddress: string
  readonly refundAddress: string
  readonly destinationOptionId: SwapAssetOptionId
  readonly destinationAddress: string
  readonly vaultAddress: string
  readonly memoAddress: string
  readonly amountInAtomic: string
  readonly amountOutMinimumThorAtomic: string
  readonly memo: string
  readonly quoteDeadline: string
}

interface InternalMayachainZcashQuote {
  readonly profileId: string
  readonly publicQuote: SwapQuote
  readonly sourceAsset: MayachainAsset & { readonly sourceKind: 'zcash' }
  readonly destinationAsset: MayachainAsset
  readonly sourceAddress: string
  readonly refundAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly quotedFeeAtomic: bigint
  readonly providerQuoteId: string
  readonly intent: MayachainZcashIntent
}

function networkPairs(): ReadonlySet<string> {
  return new Set(
    [...MAYACHAIN_ZCASH_SOURCE_NETWORKS].flatMap((source) =>
      [...MAYACHAIN_SUPPORTED_NETWORKS].flatMap((destination) =>
        source === destination ? [] : [`${source}->${destination}`]
      )
    )
  )
}

function commitment(intent: MayachainZcashIntent): string {
  return `0x${createHash('sha256')
    .update(JSON.stringify(intent))
    .digest('hex')}`
}

function signedReference(input: {
  readonly memo: string
  readonly memoAddress: string
  readonly inboundAddress: string
  readonly amountInAtomic: string
  readonly signedFormat: string
  readonly signedTransactionBase64: string
}): string {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      networkId: 'zcash-mainnet',
      ...input
    }),
    'utf8'
  ).toString('base64')
}

function rate(
  amountIn: bigint,
  amountOut: bigint,
  outputDecimals: number
): string {
  const scale = 10n ** 18n
  return formatUnits(
    (amountOut * 10n ** 8n * scale) /
      (amountIn * 10n ** BigInt(outputDecimals)),
    18
  )
}

export class MayachainZcashRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId = 'mayachain' as const
  readonly supportedPairs = MAYACHAIN_ZCASH_SOURCE_PAIRS
  readonly supportedNetworkIds = MAYACHAIN_SUPPORTED_NETWORKS
  readonly supportedNetworkPairs = networkPairs()
  readonly #store: PublicStateStore
  readonly #runtime: MayachainRuntime
  readonly #settlement
  readonly #walletAccess: SwapWalletAccess
  readonly #quotes = new Map<string, InternalMayachainZcashQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    runtime: MayachainRuntime,
    walletAccess: SwapWalletAccess
  ) {
    if (!walletAccess.available) {
      throw new Error('MayaChain Zcash routes require wallet transaction access')
    }
    this.#store = store
    this.#runtime = runtime
    this.#walletAccess = walletAccess
    this.#settlement = createMayachainSettlementTracker(
      transport,
      store,
      runtime
    )
  }

  async supportsPair(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<boolean> {
    const [source, destination] = await Promise.all([
      this.#resolveAsset(profile, request.fromAssetOptionId),
      this.#resolveAsset(profile, request.toAssetOptionId)
    ])
    return (
      source?.sourceKind === 'zcash' &&
      destination !== undefined &&
      source.networkId !== destination.networkId
    )
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    if (!keyMaterial) throw new Error('Unlock ARX to quote a Zcash swap')
    const [resolvedSource, destinationAsset, deposit] = await Promise.all([
      this.#resolveAsset(profile, request.fromAssetOptionId),
      this.#resolveAsset(profile, request.toAssetOptionId),
      this.#runtime.zcashDepositConfiguration()
    ])
    const sourceAsset =
      resolvedSource?.sourceKind === 'zcash'
        ? (resolvedSource as MayachainAsset & {
            readonly sourceKind: 'zcash'
          })
        : undefined
    if (
      !sourceAsset ||
      !destinationAsset ||
      sourceAsset.networkId === destinationAsset.networkId ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('MayaChain does not support this Zcash-source route')
    }
    const [sourceAddress, refundAddress, destinationAddress] = await Promise.all([
      this.#walletAccess.address(
        profile,
        sourceAsset.networkId,
        keyMaterial
      ),
      this.#walletAccess.zcashShieldedSwapAddress(profile, keyMaterial),
      this.#walletAccess.address(
        profile,
        destinationAsset.networkId,
        keyMaterial
      )
    ])
    const amount = parseMayachainInputAmount(request.amount, 8)
    const effectiveSlippageBasisPoints =
      request.slippage.mode === 'custom'
        ? request.slippage.basisPoints
        : AUTO_LIQUIDITY_TOLERANCE_BPS
    const runtimeInput = {
      sourceAsset,
      destinationAsset,
      amountThorAtomic: amount.thorAtomic,
      destinationAddress,
      refundAddress,
      sourceAddress: refundAddress,
      liquidityToleranceBasisPoints: effectiveSlippageBasisPoints
    }
    const reconciled = await reconcileFreshThresholdQuote({
      readSnapshots: () => this.#runtime.quote(runtimeInput),
      reconcile: (snapshots) =>
        reconcileMayachainQuotes({
          snapshots,
          sourceAsset,
          destinationAsset,
          amountThorAtomic: amount.thorAtomic,
          destinationAddress,
          refundAddress
        })
    })
    if (reconciled.inboundAddress !== deposit.vaultAddress) {
      throw new Error('MayaChain quote used a different Zcash vault')
    }
    // Reuse Zingo's unsigned proposal and ZIP-317 note selection. No proof,
    // prepared token, signature or broadcast is created while quoting.
    const funding = await this.#walletAccess.estimateZcashSend({
      profile,
      material: keyMaterial,
      to: deposit.vaultAddress,
      amount: formatUnits(amount.sourceAtomic, 8),
      memo: reconciled.memo,
      memoRecipient: deposit.memoAddress
    })
    const quotedFeeAtomic = BigInt(funding.feeAtomic)
    const quotedFee = formatUnits(quotedFeeAtomic, 8)
    const quoteDeadline = new Date(reconciled.expirySeconds * 1_000).toISOString()
    const intent: MayachainZcashIntent = {
      sourceAddress,
      refundAddress,
      destinationOptionId: destinationAsset.optionId,
      destinationAddress,
      vaultAddress: deposit.vaultAddress,
      memoAddress: deposit.memoAddress,
      amountInAtomic: amount.sourceAtomic.toString(),
      amountOutMinimumThorAtomic: reconciled.minimumOutThorAtomic.toString(),
      memo: reconciled.memo,
      quoteDeadline
    }
    const id = randomUUID()
    const providerQuoteId = createHash('sha256')
      .update(
        JSON.stringify({
          memo: reconciled.memo,
          vaultAddress: deposit.vaultAddress,
          memoAddress: deposit.memoAddress,
          expiry: reconciled.expirySeconds,
          height: reconciled.thorHeight
        })
      )
      .digest('hex')
    const publicQuote: SwapQuote = {
      id,
      providerId: this.providerId,
      networkId: sourceAsset.networkId,
      destinationNetworkId: destinationAsset.networkId,
      executionKind: 'cross-chain',
      crossChainRoute: {
        protocol: 'mayachain-swap',
        label: 'MayaChain',
        destinationAssetForm: destinationAsset.destinationAssetForm,
        automaticCompletion: true,
        trustModel: 'threshold-vault'
      },
      chainId: 0,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountIn: formatUnits(amount.sourceAtomic, 8),
      maximumAmountIn: formatUnits(BigInt(funding.maximumAmountAtomic), 8),
      amountOut: formatUnits(
        reconciled.expectedOutAtomic,
        destinationAsset.decimals
      ),
      amountOutMinimum: formatUnits(
        reconciled.minimumOutAtomic,
        destinationAsset.decimals
      ),
      rate: rate(
        amount.sourceAtomic,
        reconciled.expectedOutAtomic,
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
      preparedCommitment: commitment(intent),
      executionProtection: {
        mode: 'public-mempool',
        label: 'Shielded Zcash spend with a transparent Maya vault value output',
        failClosed: false
      },
      freshnessProtection: {
        mode: 'onchain-deadline',
        label: 'MayaChain expiry, price limit, and automatic refund',
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: formatUnits(amount.sourceAtomic, 8),
        swapGasLimit: '1',
        swapFeeNative: quotedFee,
        networkFeeNative: quotedFee,
        totalGasLimit: '1',
        totalFeeNative: quotedFee,
        feeEstimateComplete: true,
        nativeSymbol: 'ZEC'
      },
      estimatedDurationSeconds: mayachainDurationEstimate(
        reconciled.durationSeconds,
        75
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
      refundAddress,
      destinationAddress,
      amountInAtomic: amount.sourceAtomic,
      amountOutMinimumAtomic: reconciled.minimumOutAtomic,
      quotedFeeAtomic,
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
      await this.#recoverOperations(profile)
      const internal = this.#consumeQuote(profile, quoteId)
      const unresolved = (
        await this.#store.getCrossChainOperations(profile.id)
      ).find(
        (operation) =>
          operation.version === 2 &&
          operation.sourceNetworkId === 'zcash-mainnet' &&
          !['completed', 'refunded', 'failed'].includes(operation.status)
      )
      if (unresolved) {
        throw new Error('A previous Zcash cross-chain swap is unresolved')
      }
      await this.#validateLiveDeposit(internal.intent)
      if (commitment(internal.intent) !== internal.publicQuote.preparedCommitment) {
        throw new Error('MayaChain Zcash intent changed after review')
      }
      let operation: UnifiedCrossChainSwapOperation | undefined
      const result = await this.#walletAccess.broadcastNativeTransfer({
        profile,
        material,
        networkId: 'zcash-mainnet',
        assetId: 'zec',
        to: internal.intent.vaultAddress,
        amount: internal.publicQuote.amountIn,
        memo: internal.intent.memo,
        memoRecipient: internal.intent.memoAddress,
        validatePreview: (preview) => {
          if (
            preview.from !== internal.sourceAddress ||
            preview.to !== internal.intent.vaultAddress ||
            preview.amount !== internal.publicQuote.amountIn ||
            preview.memo !== internal.intent.memo
          ) {
            throw new Error('Zcash transaction preview changed the reviewed intent')
          }
          const fee = parseDecimalUnits(preview.feeAmount, 8)
          if (fee > internal.quotedFeeAtomic * 6n + 10_000n) {
            throw new Error('Zcash fee changed materially; request a fresh quote')
          }
        },
        beforeBroadcast: async (checkpoint) => {
          const now = new Date().toISOString()
          operation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: 'mayachain-swap',
            status: 'source-signed',
            sourceNetworkId: 'zcash-mainnet',
            destinationNetworkId: internal.destinationAsset.networkId,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            refundAddress: internal.refundAddress,
            fromAssetOptionId: internal.sourceAsset.optionId,
            toAssetOptionId: internal.destinationAsset.optionId,
            amountIn: internal.publicQuote.amountIn,
            amountInAtomic: internal.amountInAtomic.toString(),
            amountOutQuoted: internal.publicQuote.amountOut,
            amountOutMinimum: internal.publicQuote.amountOutMinimum,
            amountOutMinimumAtomic: internal.amountOutMinimumAtomic.toString(),
            providerQuoteId: internal.providerQuoteId,
            quoteDeadline: internal.intent.quoteDeadline,
            preparedCommitment: internal.publicQuote.preparedCommitment!,
            authorizationTransactions: [],
            sourceTransaction: {
              format: 'chain-native-reference',
              txHash: checkpoint.transactionId,
              rawTransaction: signedReference({
                memo: internal.intent.memo,
                memoAddress: internal.intent.memoAddress,
                inboundAddress: internal.intent.vaultAddress,
                amountInAtomic: internal.amountInAtomic.toString(),
                signedFormat: checkpoint.signedFormat,
                signedTransactionBase64: checkpoint.signedTransactionBase64
              }),
              expiresAt: internal.intent.quoteDeadline
            },
            recovery: {
              kind: 'mayachain-inbound',
              primaryId: checkpoint.transactionId
            },
            statusMessage: 'Signed MayaChain Zcash source transaction',
            createdAt: now,
            updatedAt: now
          }
          await this.#settlement.persist(operation)
        }
      })
      if (!operation || operation.sourceTransaction.txHash !== result.txid) {
        throw new Error('Zcash broadcast did not match the signed checkpoint')
      }
      operation = {
        ...operation,
        status: 'settling',
        statusMessage: 'Source submitted; MayaChain is observing the Zcash inbound',
        updatedAt: new Date().toISOString()
      }
      await this.#settlement.persist(operation)
      const settled = await this.#settlement.track(operation).catch(() => operation!)
      return {
        txHash: result.txid,
        status: settled.status === 'completed' ? 'confirmed' : 'submitted',
        explorerUrl: getTransactionExplorerUrl('zcash-mainnet', result.txid),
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

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlement.history(profile)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #resolveAsset(
    profile: WalletPublicProfile,
    optionId: SwapAssetOptionId
  ): Promise<MayachainAsset | undefined> {
    const [catalog, pools] = await Promise.all([
      optionId.startsWith('custom-')
        ? this.#store.getAssetCatalog(profile.id)
        : Promise.resolve(undefined),
      this.#runtime.availablePoolAssets()
    ])
    return resolveMayachainAsset(optionId, catalog, pools)
  }

  async #validateLiveDeposit(intent: MayachainZcashIntent): Promise<void> {
    const current = await this.#runtime.zcashDepositConfiguration()
    if (
      current.vaultAddress !== intent.vaultAddress ||
      current.memoAddress !== intent.memoAddress
    ) {
      throw new Error('MayaChain Zcash deposit changed after review')
    }
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (
      await this.#store.getCrossChainOperations(profile.id)
    ).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        operation.protocol === 'mayachain-swap' &&
        operation.sourceNetworkId === 'zcash-mainnet'
    )
    for (const stored of operations) {
      if (['completed', 'refunded', 'failed'].includes(stored.status)) continue
      const operation =
        stored.status === 'settling'
          ? stored
          : {
              ...stored,
              status: 'settling' as const,
              statusMessage: 'Recovering MayaChain Zcash source observation',
              updatedAt: new Date().toISOString()
            }
      try {
        if (operation !== stored) await this.#settlement.persist(operation)
        await this.#settlement.track(operation)
      } catch {
        // The signed reference and protocol observation identity remain durable.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalMayachainZcashQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      quote.profileId !== profile.id ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now()
    ) {
      throw new Error('The MayaChain Zcash quote expired; request a fresh quote')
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
