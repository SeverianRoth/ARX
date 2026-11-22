import { createHash, randomUUID } from 'node:crypto'

import { payments } from 'bitcoinjs-lib'
import { formatUnits } from 'ethers'

import type {
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  UtxoProductNetworkId,
  WalletAssetId,
  WalletPublicProfile
} from '../../shared/wallet'
import { estimateTransactionVbytes } from '../chains/utxo/planner'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { getTransactionExplorerUrl } from '../wallet/explorers'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import {
  getThorchainAsset,
  getThorchainProductAsset,
  sameThorchainAddress,
  THORCHAIN_PRODUCT_SOURCE_NETWORKS,
  THORCHAIN_PRODUCT_SOURCE_PAIRS,
  type ThorchainAsset
} from './thorchainConfig'
import {
  SwapWalletAccess,
  wipeSwapWalletKeyMaterial,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'
import { ThorchainRuntime } from './thorchainRuntime'
import { ThorchainSettlementTracker } from './thorchainSettlementTracker'
import {
  parseThorchainInputAmount,
  reconcileFreshThresholdQuote,
  reconcileThorchainQuotes,
  thorchainDurationEstimate,
  type ReconciledThorchainQuote
} from './thorchainValidation'
import { getUtxoProductNetwork } from '../wallet/utxoProductNetworks'

const AUTO_LIQUIDITY_TOLERANCE_BPS = 50
const LOCAL_QUOTE_TTL_MS = 60_000

type ProductAsset = NonNullable<ReturnType<typeof getThorchainProductAsset>>

interface ProductFeeEstimate {
  readonly amountAtomic: bigint
  readonly units: number
  readonly symbol: 'BCH' | 'DOGE' | 'LTC' | 'TRX' | 'XRP' | 'ZEC'
  readonly complete: boolean
  readonly warning?: string
}

interface ThorchainProductIntent {
  readonly sourceAddress: string
  readonly destinationOptionId: string
  readonly destinationAddress: string
  readonly inboundAddress: string
  readonly amountInAtomic: string
  readonly memo: string
  readonly quoteDeadline: string
}

interface InternalThorchainProductQuote {
  readonly profileId: string
  readonly publicQuote: SwapQuote
  readonly sourceAsset: ProductAsset
  readonly destinationAsset: ThorchainAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly providerQuoteId: string
  readonly intent: ThorchainProductIntent
  readonly feeEstimate: ProductFeeEstimate
}

function commitment(intent: ThorchainProductIntent): string {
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

function walletAssetId(asset: ProductAsset): WalletAssetId {
  switch (asset.optionId) {
    case 'bch-bitcoin-cash':
      return 'bch'
    case 'doge-dogecoin':
      return 'doge'
    case 'ltc-litecoin':
      return 'ltc'
    case 'trx-tron':
      return 'trx'
    case 'usdt-tron':
      return 'usdt'
    case 'xrp-xrp':
      return 'xrp'
    case 'zec-unshielded-zcash':
      return 'zec-unshielded'
    default:
      throw new Error(`THORChain product asset ${asset.optionId} is unmapped`)
  }
}

function feeEstimate(
  asset: ProductAsset,
  quote: ReconciledThorchainQuote
): ProductFeeEstimate {
  const rateAtomic = BigInt(Math.max(1, Math.ceil(quote.recommendedGasRate)))
  if (asset.sourceKind === 'utxo-product') {
    const network = getUtxoProductNetwork(
      asset.networkId as UtxoProductNetworkId
    )
    const addressType = network.addressType
    const recipientScript =
      addressType === 'native-segwit'
        ? new Uint8Array(22)
        : new Uint8Array(25)
    const memoScript = payments.embed({
      data: [Buffer.from(quote.memo, 'utf8')]
    }).output
    if (!memoScript) throw new Error('THORChain memo cannot be encoded')
    const units = estimateTransactionVbytes(
      network.definition,
      [{ addressType }],
      [recipientScript, recipientScript, memoScript]
    )
    return {
      amountAtomic: rateAtomic * BigInt(units),
      units,
      symbol: network.feeSymbol,
      complete: false,
      warning:
        `${network.feeSymbol} fee assumes one source input; exact coin selection is checked before signing`
    }
  }
  if (asset.sourceKind === 'zcash') {
    return {
      amountAtomic: 25_000n,
      units: 1,
      symbol: 'ZEC',
      complete: false,
      warning: 'The exact ZIP-317 fee is checked against confirmed transparent inputs before signing'
    }
  }
  if (asset.sourceKind === 'tron') {
    return {
      amountAtomic: rateAtomic,
      units: 1,
      symbol: 'TRX',
      complete: false,
      warning:
        'TRON fee is a conservative network recommendation; the signed preview recalculates Bandwidth and Energy from the wallet account'
    }
  }
  return {
    amountAtomic: rateAtomic,
    units: 1,
    symbol: 'XRP',
    complete: true
  }
}

function signedReference(input: {
  readonly networkId: string
  readonly memo: string
  readonly inboundAddress: string
  readonly amountInAtomic: string
  readonly signedFormat: string
  readonly signedTransactionBase64: string
}): string {
  return Buffer.from(
    JSON.stringify({ version: 1, ...input }),
    'utf8'
  ).toString('base64')
}

export class ThorchainProductRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId = 'thorchain' as const
  readonly supportedPairs = THORCHAIN_PRODUCT_SOURCE_PAIRS
  readonly supportedNetworkIds = THORCHAIN_PRODUCT_SOURCE_NETWORKS
  readonly #store: PublicStateStore
  readonly #runtime: ThorchainRuntime
  readonly #settlement: ThorchainSettlementTracker
  readonly #walletAccess: SwapWalletAccess
  readonly #quotes = new Map<string, InternalThorchainProductQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    runtime: ThorchainRuntime,
    walletAccess: SwapWalletAccess
  ) {
    if (!walletAccess.available) {
      throw new Error('THORChain product routes require wallet transaction access')
    }
    this.#store = store
    this.#runtime = runtime
    this.#walletAccess = walletAccess
    this.#settlement = new ThorchainSettlementTracker(transport, store, runtime)
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const sourceAsset = getThorchainProductAsset(request.fromAssetOptionId)
    const destinationAsset = getThorchainAsset(request.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      !this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      ) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('THORChain does not support this native-chain source route')
    }
    if (!keyMaterial) throw new Error('Unlock ARX to quote this native-chain route')
    const sourceAddress = await this.#walletAccess.thorchainAddress(
      profile,
      sourceAsset.networkId,
      keyMaterial
    )
    const destinationAddress = await this.#walletAccess.thorchainAddress(
      profile,
      destinationAsset.networkId,
      keyMaterial
    )
    const amount = parseThorchainInputAmount(request.amount, sourceAsset.decimals)
    const effectiveSlippageBasisPoints =
      request.slippage.mode === 'custom'
        ? request.slippage.basisPoints
        : AUTO_LIQUIDITY_TOLERANCE_BPS
    const runtimeInput = {
      sourceAsset,
      destinationAsset,
      amountThorAtomic: amount.thorAtomic,
      destinationAddress,
      refundAddress:
        ['utxo-product', 'zcash'].includes(sourceAsset.sourceKind) ? undefined : sourceAddress,
      liquidityToleranceBasisPoints: effectiveSlippageBasisPoints
    }
    const reconciled = await reconcileFreshThresholdQuote({
      readSnapshots: () => this.#runtime.quote(runtimeInput),
      reconcile: (snapshots) =>
        reconcileThorchainQuotes({
          snapshots,
          sourceAsset,
          destinationAsset,
          amountThorAtomic: amount.thorAtomic,
          destinationAddress,
          refundAddress: sourceAddress
        })
    })
    const estimatedFee = feeEstimate(sourceAsset, reconciled)
    const quoteDeadline = new Date(reconciled.expirySeconds * 1_000).toISOString()
    const intent: ThorchainProductIntent = {
      sourceAddress,
      destinationOptionId: destinationAsset.optionId,
      destinationAddress,
      inboundAddress: reconciled.inboundAddress,
      amountInAtomic: amount.sourceAtomic.toString(),
      memo: reconciled.memo,
      quoteDeadline
    }
    const id = randomUUID()
    const providerQuoteId = createHash('sha256')
      .update(
        JSON.stringify({
          memo: reconciled.memo,
          inboundAddress: reconciled.inboundAddress,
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
        protocol: 'thorchain-swap',
        label: 'THORChain',
        destinationAssetForm: destinationAsset.destinationAssetForm,
        automaticCompletion: true,
        trustModel: 'threshold-vault'
      },
      chainId: 0,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountIn: formatUnits(amount.sourceAtomic, sourceAsset.decimals),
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
        sourceAsset.decimals,
        reconciled.expectedOutAtomic,
        destinationAsset.decimals
      ),
      route: [],
      effectiveSlippageBasisPoints,
      autoSuggestedSlippageBasisPoints: AUTO_LIQUIDITY_TOLERANCE_BPS,
      ...(reconciled.arxFee ? { arxFee: reconciled.arxFee } : {}),
      providerFeeBasisPoints: reconciled.providerFeeBasisPoints,
      priceImpactBasisPoints: Math.max(
        0,
        reconciled.selected.quote.fees.slippage_bps
      ),
      preparedCommitment: commitment(intent),
      executionProtection: {
        mode: 'public-mempool',
        label: `Ordinary ${estimatedFee.symbol} network broadcast`,
        failClosed: false
      },
      freshnessProtection: {
        mode: 'onchain-deadline',
        label: 'THORChain expiry, price limit, and automatic refund',
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: formatUnits(amount.sourceAtomic, sourceAsset.decimals),
        swapGasLimit: String(estimatedFee.units),
        swapFeeNative: formatUnits(estimatedFee.amountAtomic, sourceAsset.decimals),
        networkFeeNative: formatUnits(
          estimatedFee.amountAtomic,
          ['utxo-product', 'zcash'].includes(sourceAsset.sourceKind) ? 8 : 6
        ),
        totalGasLimit: String(estimatedFee.units),
        totalFeeNative: formatUnits(
          estimatedFee.amountAtomic,
          ['utxo-product', 'zcash'].includes(sourceAsset.sourceKind) ? 8 : 6
        ),
        feeEstimateComplete: estimatedFee.complete,
        ...(estimatedFee.warning ? { feeWarning: estimatedFee.warning } : {}),
        nativeSymbol: estimatedFee.symbol
      },
      estimatedDurationSeconds: thorchainDurationEstimate(
        reconciled.durationSeconds,
        30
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
      amountInAtomic: amount.sourceAtomic,
      amountOutMinimumAtomic: reconciled.minimumOutAtomic,
      providerQuoteId,
      intent,
      feeEstimate: estimatedFee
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
          operation.providerId === this.providerId &&
          operation.sourceNetworkId === internal.sourceAsset.networkId &&
          !['completed', 'refunded', 'failed'].includes(operation.status)
      )
      if (unresolved) {
        throw new Error(
          `A previous ${internal.sourceAsset.symbol} cross-chain swap is unresolved`
        )
      }
      await this.#validateLiveVault(internal)
      if (commitment(internal.intent) !== internal.publicQuote.preparedCommitment) {
        throw new Error('THORChain native-chain intent changed after review')
      }
      let operation: UnifiedCrossChainSwapOperation | undefined
      const result = await this.#walletAccess.broadcastNativeTransfer({
        profile,
        material,
        networkId: internal.sourceAsset.networkId,
        assetId: walletAssetId(internal.sourceAsset),
        to: internal.intent.inboundAddress,
        amount: internal.publicQuote.amountIn,
        memo: internal.intent.memo,
        ...(internal.sourceAsset.sourceKind === 'utxo-product'
          ? {
              feeRateAtomicPerVbyte: String(
                internal.feeEstimate.amountAtomic /
                  BigInt(internal.feeEstimate.units)
              )
            }
          : {}),
        validatePreview: (preview) => {
          if (
            preview.from !== internal.sourceAddress ||
            preview.amount !== internal.publicQuote.amountIn
          ) {
            throw new Error('Native-chain transaction preview changed the reviewed intent')
          }
          const actualFee = parseDecimalUnits(
            preview.feeAmount,
            ['utxo-product', 'zcash'].includes(internal.sourceAsset.sourceKind) ? 8 : 6
          )
          const tolerance = internal.feeEstimate.amountAtomic * 3n +
            (internal.sourceAsset.sourceKind === 'zcash' ? 2_000n : 2_000_000n)
          if (actualFee > tolerance) {
            throw new Error('Native-chain fee changed materially; request a fresh quote')
          }
        },
        beforeBroadcast: async (checkpoint) => {
          const now = new Date().toISOString()
          operation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: 'thorchain-swap',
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
                inboundAddress: internal.intent.inboundAddress,
                amountInAtomic: internal.amountInAtomic.toString(),
                signedFormat: checkpoint.signedFormat,
                signedTransactionBase64: checkpoint.signedTransactionBase64
              }),
              expiresAt: internal.intent.quoteDeadline
            },
            recovery: {
              kind: 'thorchain-inbound',
              primaryId: checkpoint.transactionId
            },
            statusMessage: `Signed ${internal.sourceAsset.symbol} THORChain source transaction`,
            createdAt: now,
            updatedAt: now
          }
          await this.#settlement.persist(operation)
        }
      })
      if (!operation || operation.sourceTransaction.txHash !== result.txid) {
        throw new Error('Native-chain broadcast did not match the signed checkpoint')
      }
      operation = {
        ...operation,
        status: 'settling',
        statusMessage: 'Source submitted; THORChain is observing the inbound',
        updatedAt: new Date().toISOString()
      }
      await this.#settlement.persist(operation)
      const settled = await this.#settlement.track(operation).catch(() => operation!)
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

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlement.history(profile)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #validateLiveVault(internal: InternalThorchainProductQuote): Promise<void> {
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
          inbound.halted ||
          inbound.global_trading_paused ||
          inbound.chain_trading_paused ||
          !sameThorchainAddress(
            internal.sourceAsset.chain,
            inbound.address,
            internal.intent.inboundAddress
          )
      )
    ) {
      throw new Error(
        `THORChain live ${internal.sourceAsset.chain} vault changed after review`
      )
    }
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (
      await this.#store.getCrossChainOperations(profile.id)
    ).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        getThorchainProductAsset(operation.fromAssetOptionId) !== undefined
    )
    for (const stored of operations) {
      if (['completed', 'refunded', 'failed'].includes(stored.status)) continue
      const operation =
        stored.status === 'settling'
          ? stored
          : {
              ...stored,
              status: 'settling' as const,
              statusMessage: 'Recovering THORChain source observation',
              updatedAt: new Date().toISOString()
            }
      try {
        if (operation !== stored) await this.#settlement.persist(operation)
        await this.#settlement.track(operation)
      } catch {
        // The durable signed reference remains available for later recovery.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalThorchainProductQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      quote.profileId !== profile.id ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now()
    ) {
      throw new Error('The THORChain native-chain quote expired; request a fresh quote')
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
