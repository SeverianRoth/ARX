import { createHash, randomUUID } from 'node:crypto'

import bs58 from 'bs58'
import { Transaction } from '@solana/web3.js'
import { formatUnits } from 'ethers'

import type {
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { deriveSolanaKeypair } from '../wallet/derivation'
import { getTransactionExplorerUrl } from '../wallet/explorers'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import {
  getThorchainAsset,
  getThorchainSolanaAsset,
  THORCHAIN_SOLANA_SOURCE_NETWORKS,
  THORCHAIN_SOLANA_SOURCE_PAIRS,
  type ThorchainAsset
} from './thorchainConfig'
import {
  SwapWalletAccess,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'
import { ThorchainRuntime } from './thorchainRuntime'
import { ThorchainSettlementTracker } from './thorchainSettlementTracker'
import {
  buildThorchainSolanaTransaction,
  calculateThorchainSolanaCommitment,
  validateThorchainSolanaTransaction,
  type ThorchainSolanaIntent
} from './thorchainSolanaTransaction'
import {
  parseThorchainInputAmount,
  reconcileFreshThresholdQuote,
  reconcileThorchainQuotes,
  thorchainDurationEstimate
} from './thorchainValidation'

const SOLANA_CHAIN_ID = 101
const AUTO_LIQUIDITY_TOLERANCE_BPS = 50
const LOCAL_QUOTE_TTL_MS = 45_000

interface InternalThorchainSolanaQuote {
  readonly profileId: string
  readonly publicQuote: SwapQuote
  readonly sourceAsset: ThorchainAsset & { readonly sourceKind: 'solana' }
  readonly destinationAsset: ThorchainAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumThorAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly providerQuoteId: string
  readonly intent: ThorchainSolanaIntent
  readonly transaction: Transaction
  readonly networkFeeLamports: bigint
}

function exactRpcInteger(value: number | null, label: string): bigint {
  if (!Number.isSafeInteger(value) || (value ?? -1) < 0) {
    throw new Error(`Solana RPC returned an unsafe ${label}`)
  }
  return BigInt(value!)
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

function assertSignedTransaction(
  transaction: Transaction,
  sourceAddress: string
): string {
  if (
    transaction.signatures.length !== 1 ||
    transaction.signatures[0].publicKey.toBase58() !== sourceAddress ||
    !transaction.signature ||
    !transaction.verifySignatures()
  ) {
    throw new Error('THORChain Solana transaction signature is invalid')
  }
  return bs58.encode(transaction.signature)
}

function providerQuoteId(input: {
  readonly inboundAddress: string
  readonly memo: string
  readonly expiry: number
  readonly height: number
}): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

export class ThorchainSolanaRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId = 'thorchain' as const
  readonly supportedPairs = THORCHAIN_SOLANA_SOURCE_PAIRS
  readonly supportedNetworkIds = THORCHAIN_SOLANA_SOURCE_NETWORKS
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #runtime: ThorchainRuntime
  readonly #settlement: ThorchainSettlementTracker
  readonly #walletAccess: SwapWalletAccess
  readonly #quotes = new Map<string, InternalThorchainSolanaQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    runtime: ThorchainRuntime,
    walletAccess = new SwapWalletAccess()
  ) {
    this.#transport = transport
    this.#store = store
    this.#runtime = runtime
    this.#walletAccess = walletAccess
    this.#settlement = new ThorchainSettlementTracker(
      transport,
      store,
      runtime
    )
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const sourceAsset = getThorchainSolanaAsset(request.fromAssetOptionId)
    const destinationAsset = getThorchainAsset(request.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      !this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      ) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('THORChain does not support this Solana-source route')
    }
    const sourceAddress = profile.solanaAddress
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
      refundAddress: sourceAddress,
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
    const connection = createSolanaConnection(this.#transport, 'solana')
    const latest = await connection.getLatestBlockhashAndContext('confirmed')
    const intent: ThorchainSolanaIntent = {
      sourceAddress,
      inboundAddress: reconciled.inboundAddress,
      amountLamports: amount.sourceAtomic,
      memo: reconciled.memo,
      blockhash: latest.value.blockhash,
      lastValidBlockHeight: latest.value.lastValidBlockHeight
    }
    const transaction = buildThorchainSolanaTransaction(intent)
    validateThorchainSolanaTransaction({ intent, transaction })
    const networkFeeLamports = exactRpcInteger(
      (await connection.getFeeForMessage(
        transaction.compileMessage(),
        'confirmed'
      )).value,
      'network fee'
    )
    const amountOut = reconciled.expectedOutAtomic
    const expiresAt = new Date(
      Math.min(
        reconciled.expirySeconds * 1_000,
        Date.now() + LOCAL_QUOTE_TTL_MS
      )
    ).toISOString()
    const preparedCommitment = calculateThorchainSolanaCommitment({
      intent,
      transaction,
      destinationOptionId: destinationAsset.optionId,
      destinationAddress,
      amountOutMinimumThorAtomic: reconciled.minimumOutThorAtomic
    })
    const quoteId = providerQuoteId({
      inboundAddress: reconciled.inboundAddress,
      memo: reconciled.memo,
      expiry: reconciled.expirySeconds,
      height: reconciled.thorHeight
    })
    const id = randomUUID()
    const publicQuote: SwapQuote = {
      id,
      providerId: this.providerId,
      networkId: 'solana',
      destinationNetworkId: destinationAsset.networkId,
      executionKind: 'cross-chain',
      crossChainRoute: {
        protocol: 'thorchain-swap',
        label: 'THORChain',
        destinationAssetForm: destinationAsset.destinationAssetForm,
        automaticCompletion: true,
        trustModel: 'threshold-vault'
      },
      chainId: SOLANA_CHAIN_ID,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountIn: formatUnits(amount.sourceAtomic, sourceAsset.decimals),
      amountOut: formatUnits(amountOut, destinationAsset.decimals),
      amountOutMinimum: formatUnits(
        reconciled.minimumOutAtomic,
        destinationAsset.decimals
      ),
      rate: rate(
        amount.sourceAtomic,
        sourceAsset.decimals,
        amountOut,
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
      preparedCommitment,
      executionProtection: {
        mode: 'public-mempool',
        label: 'Ordinary Solana validator submission',
        failClosed: false
      },
      freshnessProtection: {
        mode: 'onchain-deadline',
        label: 'Recent blockhash, THORChain expiry, price limit, and refund',
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: formatUnits(amount.sourceAtomic, sourceAsset.decimals),
        swapFeeNative: formatUnits(networkFeeLamports, 9),
        networkFeeNative: formatUnits(networkFeeLamports, 9),
        totalFeeNative: formatUnits(networkFeeLamports, 9),
        feeEstimateComplete: true,
        nativeSymbol: 'SOL'
      },
      estimatedDurationSeconds: thorchainDurationEstimate(
        reconciled.durationSeconds,
        15
      ),
      blockNumber: latest.context.slot,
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
      amountOutMinimumThorAtomic: reconciled.minimumOutThorAtomic,
      amountOutMinimumAtomic: reconciled.minimumOutAtomic,
      providerQuoteId: quoteId,
      intent,
      transaction,
      networkFeeLamports
    })
    return structuredClone(publicQuote)
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string
  ): Promise<SwapTransactionResult> {
    let wallet: ReturnType<typeof deriveSolanaKeypair> | undefined
    try {
      await this.#recoverOperations(profile)
      const unresolved = (
        await this.#store.getCrossChainOperations(profile.id)
      ).find(
        (operation) =>
          operation.version === 2 &&
          operation.sourceNetworkId === 'solana' &&
          !['completed', 'refunded', 'failed'].includes(operation.status)
      )
      if (unresolved) {
        throw new Error(
          'A previous Solana cross-chain swap is unresolved; ARX will not submit another'
        )
      }
      const internal = this.#consumeQuote(profile, quoteId)
      wallet = deriveSolanaKeypair(seed, profile.accountIndex)
      if (wallet.publicKey.toBase58() !== internal.sourceAddress) {
        throw new Error('Solana signing key does not match the active wallet')
      }
      const connection = createSolanaConnection(this.#transport, 'solana')
      await this.#validateLiveVault(internal)
      validateThorchainSolanaTransaction({
        intent: internal.intent,
        transaction: internal.transaction
      })
      if (
        (await connection.getBlockHeight('confirmed')) >
        internal.intent.lastValidBlockHeight
      ) {
        throw new Error('THORChain Solana quote expired; request a fresh quote')
      }
      const fee = exactRpcInteger(
        (await connection.getFeeForMessage(
          internal.transaction.compileMessage(),
          'confirmed'
        )).value,
        'network fee'
      )
      if (fee > internal.networkFeeLamports * 2n + 10_000n) {
        throw new Error('Solana network fee changed materially; request a fresh quote')
      }
      const balance = BigInt(
        await connection.getBalance(wallet.publicKey, 'confirmed')
      )
      if (balance < internal.amountInAtomic + fee) {
        throw new Error('Insufficient SOL for the swap amount and network fee')
      }
      const commitment = calculateThorchainSolanaCommitment({
        intent: internal.intent,
        transaction: internal.transaction,
        destinationOptionId: internal.destinationAsset.optionId,
        destinationAddress: internal.destinationAddress,
        amountOutMinimumThorAtomic: internal.amountOutMinimumThorAtomic
      })
      if (commitment !== internal.publicQuote.preparedCommitment) {
        throw new Error('THORChain Solana source changed after review')
      }
      internal.transaction.sign(wallet)
      const txHash = assertSignedTransaction(
        internal.transaction,
        internal.sourceAddress
      )
      const simulation = await connection.simulateTransaction(
        internal.transaction
      )
      if (simulation.value.err !== null) {
        throw new Error('THORChain Solana source simulation failed')
      }
      const raw = Buffer.from(
        internal.transaction.serialize({
          requireAllSignatures: true,
          verifySignatures: true
        })
      )
      const roundTrip = Transaction.from(raw)
      validateThorchainSolanaTransaction({
        intent: internal.intent,
        transaction: roundTrip
      })
      if (assertSignedTransaction(roundTrip, internal.sourceAddress) !== txHash) {
        throw new Error('THORChain Solana source failed exact round-trip validation')
      }
      const now = new Date().toISOString()
      const operation: UnifiedCrossChainSwapOperation = {
        version: 2,
        id: quoteId,
        profileId: profile.id,
        providerId: this.providerId,
        protocol: 'thorchain-swap',
        status: 'source-signed',
        sourceNetworkId: 'solana',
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
        quoteDeadline: internal.publicQuote.expiresAt,
        preparedCommitment: commitment,
        authorizationTransactions: [],
        sourceTransaction: {
          format: 'solana-base64',
          txHash,
          rawTransaction: raw.toString('base64'),
          blockhash: internal.intent.blockhash,
          lastValidBlockHeight: internal.intent.lastValidBlockHeight,
          expiresAt: internal.publicQuote.expiresAt
        },
        recovery: {
          kind: 'thorchain-inbound',
          primaryId: txHash
        },
        statusMessage:
          simulation.value.unitsConsumed === undefined
            ? 'Signed THORChain Solana source is ready for broadcast'
            : `Signed THORChain Solana source simulated in ${simulation.value.unitsConsumed} compute units`,
        createdAt: now,
        updatedAt: now
      }
      await this.#settlement.persist(operation)
      const submitted = await this.#submitOrReconcile(connection, operation)
      return {
        txHash,
        status:
          submitted.status === 'source-confirmed' ||
          submitted.status === 'settling' ||
          submitted.status === 'completed'
            ? 'confirmed'
            : 'submitted',
        explorerUrl: getTransactionExplorerUrl('solana', txHash),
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
      wallet?.secretKey.fill(0)
    }
  }

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlement.history(profile)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #validateLiveVault(
    internal: InternalThorchainSolanaQuote
  ): Promise<void> {
    const responses = await this.#runtime.inboundAddresses('SOL')
    const inbounds = responses.map((items) =>
      items.find((item) => item.chain?.toUpperCase() === 'SOL')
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
      throw new Error('THORChain live Solana vault changed after review')
    }
  }

  async #submitOrReconcile(
    connection: ReturnType<typeof createSolanaConnection>,
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    let operation = initial
    const status = await connection.getSignatureStatus(
      operation.sourceTransaction.txHash,
      { searchTransactionHistory: true }
    )
    if (status.value?.err !== null && status.value?.err !== undefined) {
      const failed: UnifiedCrossChainSwapOperation = {
        ...operation,
        status: 'failed',
        statusMessage: 'The THORChain Solana source transaction failed',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#settlement.persist(failed)
      return failed
    }
    if (
      status.value &&
      ['confirmed', 'finalized'].includes(status.value.confirmationStatus ?? '')
    ) {
      operation = {
        ...operation,
        status: 'settling',
        sourceBlockNumber: status.context.slot,
        statusMessage: 'Source confirmed; THORChain is executing the swap',
        updatedAt: new Date().toISOString()
      }
      await this.#settlement.persist(operation)
      return this.#settlement.track(operation).catch(() => operation)
    }
    if (operation.status === 'source-signed') {
      if (
        (await connection.getBlockHeight('confirmed')) >
        (operation.sourceTransaction.lastValidBlockHeight ?? 0)
      ) {
        const expired: UnifiedCrossChainSwapOperation = {
          ...operation,
          status: 'failed',
          statusMessage:
            'The signed Solana source expired before broadcast; no funds moved',
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString()
        }
        await this.#settlement.persist(expired)
        return expired
      }
      const raw = Buffer.from(operation.sourceTransaction.rawTransaction, 'base64')
      const accepted = await connection.sendRawTransaction(raw, {
        skipPreflight: false,
        preflightCommitment: 'confirmed',
        maxRetries: 0
      })
      if (accepted !== operation.sourceTransaction.txHash) {
        throw new Error('Solana RPC returned the wrong THORChain source hash')
      }
      operation = {
        ...operation,
        status: 'source-submitted',
        statusMessage: 'THORChain Solana source transaction submitted',
        updatedAt: new Date().toISOString()
      }
      await this.#settlement.persist(operation)
    }
    return operation
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (await this.#store.getCrossChainOperations(profile.id)).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        operation.sourceNetworkId === 'solana'
    )
    const connection = createSolanaConnection(this.#transport, 'solana')
    for (const operation of operations) {
      if (['completed', 'refunded', 'failed'].includes(operation.status)) continue
      try {
        await this.#submitOrReconcile(connection, operation)
      } catch {
        // Exact signed bytes and blockhash lifetime remain durable for retry.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalThorchainSolanaQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      quote.profileId !== profile.id ||
      quote.sourceAddress !== profile.solanaAddress ||
      !quote.destinationAddress
    ) {
      throw new Error('The THORChain Solana quote expired; request a fresh quote')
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
