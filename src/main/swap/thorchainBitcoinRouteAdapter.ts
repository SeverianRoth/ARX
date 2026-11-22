import { createHash, randomUUID } from 'node:crypto'

import {
  address as bitcoinAddress,
  networks,
  payments,
  Transaction
} from 'bitcoinjs-lib'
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
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import {
  broadcastBitcoinRawTransaction,
  estimateBitcoinMemoTransferFee,
  isBitcoinRawTransactionKnown,
  prepareBitcoinMemoTransfer,
  signBitcoinMemoTransfer
} from '../wallet/bitcoinTransactions'
import { getTransactionExplorerUrl } from '../wallet/explorers'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import {
  getThorchainAsset,
  THORCHAIN_BITCOIN_SOURCE_NETWORKS,
  THORCHAIN_BITCOIN_SOURCE_PAIRS,
  type ThorchainAsset
} from './thorchainConfig'
import {
  SwapWalletAccess,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'
import { ThorchainRuntime } from './thorchainRuntime'
import {
  readBitcoinTransactionStatus,
  ThorchainSettlementTracker
} from './thorchainSettlementTracker'
import {
  parseThorchainInputAmount,
  reconcileFreshThresholdQuote,
  reconcileThorchainQuotes,
  thorchainDurationEstimate
} from './thorchainValidation'
import type { ReconciledThorchainQuote } from './thorchainValidation'

const AUTO_LIQUIDITY_TOLERANCE_BPS = 50
const LOCAL_QUOTE_TTL_MS = 60_000

interface ThorchainBitcoinIntent {
  readonly sourceAddress: string
  readonly destinationOptionId: string
  readonly destinationAddress: string
  readonly inboundAddress: string
  readonly amountSats: bigint
  readonly amountOutMinimumThorAtomic: bigint
  readonly memo: string
  readonly quoteDeadline: string
}

interface InternalThorchainBitcoinQuote {
  readonly profileId: string
  readonly publicQuote: SwapQuote
  readonly sourceAsset: ThorchainAsset & { readonly sourceKind: 'bitcoin' }
  readonly destinationAsset: ThorchainAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumThorAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly feeRateSatsPerVbyte: number
  readonly estimatedFeeSats: bigint
  readonly providerQuoteId: string
  readonly intent: ThorchainBitcoinIntent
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

function commitment(intent: ThorchainBitcoinIntent): string {
  return `0x${createHash('sha256')
    .update(
      JSON.stringify({
        ...intent,
        amountSats: intent.amountSats.toString(),
        amountOutMinimumThorAtomic:
          intent.amountOutMinimumThorAtomic.toString()
      })
    )
    .digest('hex')}`
}

function memoFromTransaction(transaction: Transaction, label: string): string {
  const memos = transaction.outs.flatMap((output) => {
    const data = payments.embed({ output: Buffer.from(output.script) }).data
    return data?.length === 1
      ? [Buffer.from(data[0]).toString('utf8')]
      : []
  })
  if (memos.length !== 1) {
    throw new Error(`${label} Bitcoin transaction has no unique OP_RETURN memo`)
  }
  return memos[0]
}

interface ThresholdBitcoinRuntime {
  inboundAddresses(sourceChain?: ThorchainAsset['chain']): Promise<
    readonly (readonly import('@xchainjs/xchain-thornode').InboundAddress[])[]
  >
}

export interface ThresholdBitcoinRouteConfiguration {
  readonly providerId: CrossChainSwapProviderId
  readonly protocol: CrossChainSwapProtocolId
  readonly label: string
  readonly recoveryKind: 'thorchain-inbound' | 'mayachain-inbound'
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedNetworkPairs?: ReadonlySet<string>
  readonly runtime: ThresholdBitcoinRuntime
  readonly settlement: ThorchainSettlementTracker
  resolveAsset(
    profile: WalletPublicProfile,
    optionId: SwapAssetOptionId
  ): Promise<ThorchainAsset | undefined>
  supportsResolvedPair?(
    profile: WalletPublicProfile,
    sourceAsset: ThorchainAsset & { readonly sourceKind: 'bitcoin' },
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
  quote(input: {
    readonly sourceAsset: ThorchainAsset & { readonly sourceKind: 'bitcoin' }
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

async function mempoolStatus(
  transport: NetworkTransport,
  txid: string
): Promise<{ readonly confirmed: boolean; readonly blockHeight?: number } | undefined> {
  const status = await readBitcoinTransactionStatus(transport, txid)
  if (status.state === 'not-found') return undefined
  return status.state === 'confirmed'
    ? { confirmed: true, blockHeight: status.blockHeight }
    : { confirmed: false }
}

export class ThorchainBitcoinRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId: CrossChainSwapProviderId
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly supportedNetworkPairs?: ReadonlySet<string>
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #runtime: ThresholdBitcoinRuntime
  readonly #settlement: ThorchainSettlementTracker
  readonly #configuration: ThresholdBitcoinRouteConfiguration
  readonly #walletAccess: SwapWalletAccess
  readonly #quotes = new Map<string, InternalThorchainBitcoinQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    runtime: ThorchainRuntime | ThresholdBitcoinRuntime,
    walletAccess = new SwapWalletAccess(),
    configuration?: ThresholdBitcoinRouteConfiguration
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
        supportedPairs: THORCHAIN_BITCOIN_SOURCE_PAIRS,
        supportedNetworkIds: THORCHAIN_BITCOIN_SOURCE_NETWORKS,
        runtime,
        settlement: new ThorchainSettlementTracker(
          transport,
          store,
          thorRuntime
        ),
        async resolveAsset(_profile, optionId) {
          return getThorchainAsset(optionId)
        },
        async quote({ refundAddress, ...input }) {
          return reconcileFreshThresholdQuote({
            readSnapshots: () => thorRuntime.quote(input),
            reconcile: (snapshots) =>
              reconcileThorchainQuotes({
                snapshots,
                ...input,
                refundAddress,
                affiliateBasisPoints: 0
              })
          })
        },
        parseInputAmount: parseThorchainInputAmount,
        durationEstimate: thorchainDurationEstimate
      } satisfies ThresholdBitcoinRouteConfiguration)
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
    if (source?.sourceKind !== 'bitcoin' || !destination) return false
    return this.#supportsResolvedPair(
      profile,
      source as ThorchainAsset & { readonly sourceKind: 'bitcoin' },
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
      resolvedSource?.sourceKind === 'bitcoin'
        ? (resolvedSource as ThorchainAsset & {
            readonly sourceKind: 'bitcoin'
          })
        : undefined
    if (
      !sourceAsset ||
      !destinationAsset ||
      !(await this.#supportsResolvedPair(profile, sourceAsset, destinationAsset)) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error(
        `${this.#configuration.label} does not support this Bitcoin-source route`
      )
    }
    const sourceAddress = await this.#walletAccess.thorchainAddress(
      profile,
      sourceAsset.networkId,
      keyMaterial
    )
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
    const amount = this.#configuration.parseInputAmount(request.amount, 8)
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
      // UTXO refunds are inferred from the observed sender. The configuration
      // omits this field from the node request while retaining it for quote
      // identity validation, because adding it can exceed Bitcoin OP_RETURN.
      liquidityToleranceBasisPoints: effectiveSlippageBasisPoints
    })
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
    const feeRateSatsPerVbyte = Math.max(
      1,
      Math.ceil(reconciled.recommendedGasRate)
    )
    const estimated = estimateBitcoinMemoTransferFee({
      recipient: reconciled.inboundAddress,
      memo: reconciled.memo,
      feeRateSatsPerVbyte
    })
    const quoteDeadline = new Date(
      reconciled.expirySeconds * 1_000
    ).toISOString()
    const intent: ThorchainBitcoinIntent = {
      sourceAddress,
      destinationOptionId: destinationAsset.optionId,
      destinationAddress,
      inboundAddress: reconciled.inboundAddress,
      amountSats: amount.sourceAtomic,
      amountOutMinimumThorAtomic: reconciled.minimumOutThorAtomic,
      memo: reconciled.memo,
      quoteDeadline
    }
    const preparedCommitment = commitment(intent)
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
      networkId: 'bitcoin-taproot',
      destinationNetworkId: destinationAsset.networkId,
      executionKind: 'cross-chain',
      crossChainRoute: {
        protocol: this.#configuration.protocol,
        label: this.#configuration.label,
        destinationAssetForm: destinationAsset.destinationAssetForm,
        automaticCompletion: true,
        trustModel: 'threshold-vault'
      },
      chainId: 0,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountIn: formatUnits(amount.sourceAtomic, 8),
      amountOut: formatUnits(adjusted.expectedOutAtomic, destinationAsset.decimals),
      amountOutMinimum: formatUnits(
        adjusted.minimumOutAtomic,
        destinationAsset.decimals
      ),
      rate: rate(
        amount.sourceAtomic,
        8,
        adjusted.expectedOutAtomic,
        destinationAsset.decimals
      ),
      route: [],
      ...(adjusted.includedProtocolFees
        ? { includedProtocolFees: adjusted.includedProtocolFees }
        : {}),
      effectiveSlippageBasisPoints,
      autoSuggestedSlippageBasisPoints: AUTO_LIQUIDITY_TOLERANCE_BPS,
      ...(reconciled.arxFee ? { arxFee: reconciled.arxFee } : {}),
      providerFeeBasisPoints: reconciled.providerFeeBasisPoints,
      priceImpactBasisPoints: Math.max(
        0,
        reconciled.selected.quote.fees.slippage_bps
      ),
      ...(adjusted.routeWarning
        ? { routeWarning: adjusted.routeWarning }
        : {}),
      preparedCommitment,
      executionProtection: {
        mode: 'public-mempool',
        label: 'Ordinary Bitcoin peer-to-peer broadcast',
        failClosed: false
      },
      freshnessProtection: {
        mode: 'onchain-deadline',
        label: `${this.#configuration.label} expiry, price limit, and automatic refund`,
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: formatUnits(amount.sourceAtomic, 8),
        swapGasLimit: String(estimated.estimatedVbytes),
        swapFeeNative: formatUnits(estimated.feeSats, 8),
        networkFeeNative: formatUnits(estimated.feeSats, 8),
        totalGasLimit: String(estimated.estimatedVbytes),
        totalFeeNative: formatUnits(estimated.feeSats, 8),
        feeEstimateComplete: false,
        feeWarning:
          'Bitcoin fee assumes one Taproot input; exact coin selection is checked before signing',
        nativeSymbol: 'BTC'
      },
      estimatedDurationSeconds: (() => {
        const duration = this.#configuration.durationEstimate(
          reconciled.durationSeconds,
          60
        )
        const extra = adjusted.durationExtraSeconds ?? 0
        return {
          minimum: duration.minimum + extra,
          maximum: duration.maximum + extra
        }
      })(),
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
      amountOutMinimumThorAtomic: reconciled.minimumOutThorAtomic,
      amountOutMinimumAtomic: adjusted.minimumOutAtomic,
      feeRateSatsPerVbyte,
      estimatedFeeSats: estimated.feeSats,
      providerQuoteId,
      intent
    })
    return structuredClone(publicQuote)
  }

  async #supportsResolvedPair(
    profile: WalletPublicProfile,
    sourceAsset: ThorchainAsset & { readonly sourceKind: 'bitcoin' },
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
      await this.#recoverOperations(profile, Buffer.from(seed))
      const unresolved = (
        await this.#store.getCrossChainOperations(profile.id)
      ).find(
        (operation) =>
          operation.version === 2 &&
          operation.sourceNetworkId === 'bitcoin-taproot' &&
          !['completed', 'refunded', 'failed'].includes(operation.status)
      )
      if (unresolved) {
        throw new Error(
          'A previous Bitcoin cross-chain swap is unresolved; ARX will not submit another'
        )
      }
      const internal = this.#consumeQuote(profile, quoteId)
      await this.#validateLiveVault(internal)
      if (commitment(internal.intent) !== internal.publicQuote.preparedCommitment) {
        throw new Error(
          `${this.#configuration.label} Bitcoin intent changed after review`
        )
      }
      const plan = await prepareBitcoinMemoTransfer({
        transport: this.#transport,
        accountIndex: profile.accountIndex,
        account: profile.bitcoin.taproot,
        recipient: internal.intent.inboundAddress,
        amountSats: internal.amountInAtomic,
        memo: internal.intent.memo,
        minimumFeeRateSatsPerVbyte: internal.feeRateSatsPerVbyte
      })
      if (
        plan.sourceAddress !== internal.sourceAddress ||
        plan.recipient !== internal.intent.inboundAddress ||
        plan.memo !== internal.intent.memo ||
        plan.amountSats !== internal.amountInAtomic ||
        plan.feeSats > internal.estimatedFeeSats * 3n + 2_000n
      ) {
        throw new Error('Bitcoin coin selection changed materially; request a fresh quote')
      }
      const signed = signBitcoinMemoTransfer(plan, seed)
      const now = new Date().toISOString()
      const operation: UnifiedCrossChainSwapOperation = {
        version: 2,
        id: quoteId,
        profileId: profile.id,
        providerId: this.providerId,
        protocol: this.#configuration.protocol,
        status: 'source-signed',
        sourceNetworkId: 'bitcoin-taproot',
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
        protocolAmountOutMinimumAtomic:
          internal.amountOutMinimumThorAtomic.toString(),
        providerQuoteId: internal.providerQuoteId,
        quoteDeadline: internal.intent.quoteDeadline,
        preparedCommitment: internal.publicQuote.preparedCommitment!,
        authorizationTransactions: [],
        sourceTransaction: {
          format: 'utxo-hex',
          txHash: signed.txid,
          rawTransaction: signed.rawTransactionHex,
          expiresAt: internal.intent.quoteDeadline
        },
        recovery: {
          kind: this.#configuration.recoveryKind,
          primaryId: signed.txid
        },
        statusMessage: `Signed ${this.#configuration.label} Bitcoin source uses ${signed.virtualSize} vB and ${signed.feeSats} sats`,
        createdAt: now,
        updatedAt: now
      }
      await this.#settlement.persist(operation)
      const submitted = await this.#postProcessCompleted(
        profile,
        seed,
        await this.#submitOrReconcile(operation)
      )
      return {
        txHash: signed.txid,
        status:
          submitted.status === 'source-confirmed' ||
          submitted.status === 'settling' ||
          submitted.status === 'completed'
            ? 'confirmed'
            : 'submitted',
        explorerUrl: getTransactionExplorerUrl(
          'bitcoin-taproot',
          signed.txid
        ),
        ...(submitted.sourceBlockNumber !== undefined
          ? { blockNumber: submitted.sourceBlockNumber }
          : {}),
        ...(submitted.destinationTxHash
          ? {
              destinationTxHash: submitted.destinationTxHash,
              ...(submitted.destinationExplorerUrl
                ? {
                    destinationExplorerUrl:
                      submitted.destinationExplorerUrl
                  }
                : {})
            }
          : {})
      }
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

  async #validateLiveVault(
    internal: InternalThorchainBitcoinQuote
  ): Promise<void> {
    const responses = await this.#runtime.inboundAddresses('BTC')
    const inbounds = responses.map((items) =>
      items.find((item) => item.chain?.toUpperCase() === 'BTC')
    )
    if (
      inbounds.length === 0 ||
      inbounds.some(
        (inbound) =>
          !inbound?.address ||
          inbound.halted ||
          inbound.global_trading_paused ||
          inbound.chain_trading_paused ||
          inbound.address !== internal.intent.inboundAddress
      )
    ) {
      throw new Error(
        `${this.#configuration.label} live Bitcoin vault changed after review`
      )
    }
  }

  async #validatePersisted(
    operation: UnifiedCrossChainSwapOperation
  ): Promise<void> {
    if (operation.sourceTransaction.format !== 'utxo-hex') {
      throw new Error(
        `Persisted ${this.#configuration.label} Bitcoin source has the wrong format`
      )
    }
    const transaction = Transaction.fromHex(
      operation.sourceTransaction.rawTransaction
    )
    if (
      transaction.toHex() !==
        operation.sourceTransaction.rawTransaction.toLowerCase() ||
      transaction.getId() !== operation.sourceTransaction.txHash.toLowerCase() ||
      transaction.outs.length !== 3
    ) {
      throw new Error(
        `Persisted ${this.#configuration.label} Bitcoin bytes are invalid`
      )
    }
    const recipient = bitcoinAddress.fromOutputScript(
      Buffer.from(transaction.outs[0].script),
      networks.bitcoin
    )
    const memo = memoFromTransaction(transaction, this.#configuration.label)
    const profile = (await this.#store.getState()).walletProfile
    if (!profile || profile.id !== operation.profileId) {
      throw new Error('Persisted cross-chain operation profile is unavailable')
    }
    const destinationAsset = await this.#configuration.resolveAsset(
      profile,
      operation.toAssetOptionId
    )
    if (!destinationAsset) {
      throw new Error(
        `Persisted ${this.#configuration.label} Bitcoin destination is unknown`
      )
    }
    const intent: ThorchainBitcoinIntent = {
      sourceAddress: operation.sourceAddress,
      destinationOptionId: operation.toAssetOptionId,
      destinationAddress: operation.destinationAddress,
      inboundAddress: recipient,
      amountSats: BigInt(operation.amountInAtomic),
      amountOutMinimumThorAtomic: operation.protocolAmountOutMinimumAtomic
        ? BigInt(operation.protocolAmountOutMinimumAtomic)
        : this.#configuration.parseInputAmount(
            operation.amountOutMinimum,
            8
          ).thorAtomic,
      memo,
      quoteDeadline: operation.quoteDeadline
    }
    if (
      transaction.outs[0].value !== intent.amountSats ||
      commitment(intent) !== operation.preparedCommitment
    ) {
      throw new Error(
        `Persisted ${this.#configuration.label} Bitcoin intent differs from review`
      )
    }
  }

  async #submitOrReconcile(
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    await this.#validatePersisted(initial)
    let operation = initial
    const status = await mempoolStatus(
      this.#transport,
      operation.sourceTransaction.txHash
    )
    if (status?.confirmed) {
      operation = {
        ...operation,
        status: 'settling',
        ...(status.blockHeight !== undefined
          ? { sourceBlockNumber: status.blockHeight }
          : {}),
        statusMessage: `Source confirmed; ${this.#configuration.label} is executing the swap`,
        updatedAt: new Date().toISOString()
      }
      await this.#settlement.persist(operation)
      return this.#settlement.track(operation).catch(() => operation)
    }
    if (status || (await isBitcoinRawTransactionKnown(
      this.#transport,
      operation.sourceTransaction.txHash
    ))) {
      if (operation.status !== 'source-submitted') {
        operation = {
          ...operation,
          status: 'source-submitted',
          statusMessage: `${this.#configuration.label} Bitcoin source transaction is pending`,
          updatedAt: new Date().toISOString()
        }
        await this.#settlement.persist(operation)
      }
      return operation
    }
    if (Date.parse(operation.quoteDeadline) <= Date.now()) {
      const expired: UnifiedCrossChainSwapOperation = {
        ...operation,
        status: 'failed',
        statusMessage:
          'The signed Bitcoin source expired before broadcast; no funds moved',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#settlement.persist(expired)
      return expired
    }
    const accepted = await broadcastBitcoinRawTransaction(
      this.#transport,
      operation.sourceTransaction.rawTransaction
    )
    if (accepted !== operation.sourceTransaction.txHash) {
      throw new Error(
        `Bitcoin relay returned the wrong ${this.#configuration.label} source hash`
      )
    }
    operation = {
      ...operation,
      status: 'source-submitted',
      statusMessage: `${this.#configuration.label} Bitcoin source transaction submitted`,
      updatedAt: new Date().toISOString()
    }
    await this.#settlement.persist(operation)
    return operation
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
          operation.protocol === this.#configuration.protocol &&
          operation.sourceNetworkId === 'bitcoin-taproot'
      )
      for (const operation of operations) {
        if (
          operation.status === 'completed' ||
          (operation.destinationTxHash && operation.zcashDestinationShielding)
        ) {
          await this.#postProcessCompleted(profile, seed, operation).catch(
            () => operation
          )
          continue
        }
        if (['refunded', 'failed'].includes(operation.status)) continue
        try {
          await this.#postProcessCompleted(
            profile,
            seed,
            await this.#submitOrReconcile(operation)
          )
        } catch {
          // Exact signed bytes and memo expiry remain durable for retry.
        }
      }
    } finally {
      seed?.fill(0)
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

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalThorchainBitcoinQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      quote.profileId !== profile.id ||
      !quote.sourceAddress ||
      !quote.destinationAddress
    ) {
      throw new Error(
        `The ${this.#configuration.label} Bitcoin quote expired; request a fresh quote`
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
