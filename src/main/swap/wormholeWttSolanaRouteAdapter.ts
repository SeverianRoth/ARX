import { randomUUID } from 'node:crypto'

import { amount } from '@wormhole-foundation/sdk-base'
import { canonicalAddress } from '@wormhole-foundation/sdk-definitions'
import {
  executorTokenBridgeRoute,
  type RouteTransferRequest
} from '@wormhole-foundation/sdk-connect/routes'
import type { SolanaExecutorTokenBridge } from '@wormhole-foundation/sdk-solana-tokenbridge'
import {
  VersionedTransaction,
  type Connection,
  type Keypair
} from '@solana/web3.js'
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
import { parseDecimalUnits } from '../wallet/amounts'
import { deriveSolanaKeypair } from '../wallet/derivation'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import {
  assertSignedCrossChainSolanaTransaction,
  calculateCrossChainSolanaPreparedCommitment,
  wipeSolanaSigners
} from './mayanSolanaTransaction'
import {
  getWormholeAutomaticAsset,
  wormholeAddressForProfile,
  wormholeWttExactPairs,
  wormholeNetworkSet,
  type WormholeAutomaticAsset
} from './wormholeAutomaticConfig'
import {
  getWormholeSdkRuntime,
  withBoundWormholeRequest,
  type BoundWormholeRequest
} from './wormholeSdkRuntime'
import {
  WormholeSettlementTracker,
  wormholeTransactionExplorerUrl
} from './wormholeSettlementTracker'
import type { WttProtocolQuote } from './wormholeWttEvmRouteAdapter'
import { validateWttSolanaTransaction } from './wormholeWttSolanaTransaction'

const QUOTE_TTL_MS = 60_000
const DEADLINE_SAFETY_MS = 15_000
const SOLANA_CHAIN_ID = 101

const WTT_ROUTE = executorTokenBridgeRoute()
const WTT_MAINNET_CHAINS = new Set(WTT_ROUTE.supportedChains('Mainnet'))
type WttRoute = InstanceType<typeof WTT_ROUTE>

interface BuiltWttSolanaRoute {
  readonly transaction: VersionedTransaction
  readonly signers: readonly Keypair[]
  readonly protocolQuote: WttProtocolQuote
  readonly providerQuoteId: string
  readonly networkFeeLamports: bigint
  readonly protocolFeeLamports: bigint
  readonly lastValidBlockHeight: number
  readonly preparedCommitment: string
}

interface InternalWttSolanaQuote {
  readonly publicQuote: SwapQuote
  readonly sourceAsset: WormholeAutomaticAsset & { readonly networkId: 'solana' }
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly built: BuiltWttSolanaRoute
}

interface SdkSolanaTransaction {
  readonly transaction: VersionedTransaction
  readonly signers: readonly Keypair[]
}

function exactToken(
  left: { chain: string; address: unknown },
  right: { chain: string; address: unknown }
): boolean {
  return (
    left.chain === right.chain &&
    canonicalAddress(left as never) === canonicalAddress(right as never)
  )
}

function exactRpcInteger(value: number | null, label: string): bigint {
  if (value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Solana RPC returned an invalid ${label}`)
  }
  return BigInt(value)
}

function formatRate(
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

function solanaExecutionProtection(): NonNullable<
  SwapQuote['executionProtection']
> {
  return {
    mode: 'public-mempool',
    label: 'Solana public RPC · no MEV relay',
    failClosed: false
  }
}

let executionTail = Promise.resolve()

async function runExclusive<T>(operation: () => Promise<T>): Promise<T> {
  const previous = executionTail
  let release: () => void = () => undefined
  executionTail = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

export class WormholeWttSolanaRouteAdapter
  implements CrossChainRouteAdapter
{
  readonly providerId = 'wormhole-wtt' as const
  readonly supportedPairs = wormholeWttExactPairs({
    source: (asset) =>
      asset.networkId === 'solana' && WTT_MAINNET_CHAINS.has(asset.chain),
    destination: (asset) =>
      asset.networkId !== 'solana' && WTT_MAINNET_CHAINS.has(asset.chain),
    pair: (source, destination) => source.symbol === destination.symbol
  })
  readonly supportedNetworkIds = wormholeNetworkSet(this.supportedPairs)
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #settlement: WormholeSettlementTracker
  readonly #quotes = new Map<string, InternalWttSolanaQuote>()

  constructor(transport: NetworkTransport, store: PublicStateStore) {
    this.#transport = transport
    this.#store = store
    this.#settlement = new WormholeSettlementTracker(transport, store)
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const source = getWormholeAutomaticAsset(request.fromAssetOptionId)
    const destination = getWormholeAutomaticAsset(request.toAssetOptionId)
    if (
      !source ||
      !destination ||
      source.networkId !== 'solana' ||
      destination.networkId === 'solana' ||
      !this.supportedPairs.has(`${source.optionId}->${destination.optionId}`) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('Wormhole Token Bridge Executor does not support this Solana route')
    }
    const sourceAsset = source as InternalWttSolanaQuote['sourceAsset']
    const amountInAtomic = parseDecimalUnits(request.amount, source.decimals)
    const sourceAddress = profile.solanaAddress
    const destinationAddress = wormholeAddressForProfile(
      profile,
      destination.networkId
    )
    return withBoundWormholeRequest(
      this.#transport,
      profile,
      sourceAsset,
      destination,
      async (bound) => {
        const destinations = await WTT_ROUTE.supportedDestinationTokens(
          bound.sourceToken,
          bound.request.fromChain,
          bound.request.toChain
        )
        if (!destinations.some((token) => exactToken(token, bound.destinationToken))) {
          throw new Error(
            'WTT would deliver a wrapped token different from the selected asset'
          )
        }
        const route = new WTT_ROUTE(bound.wh)
        const validated = await route.validate(bound.request, {
          amount: request.amount,
          options: { nativeGas: 0 }
        })
        if (!validated.valid) throw validated.error
        const quoted = await route.quote(
          bound.request,
          validated.params as Parameters<WttRoute['quote']>[1]
        )
        if (!quoted.success) throw quoted.error
        const protocolQuote = quoted as WttProtocolQuote
        if (
          protocolQuote.warnings?.length ||
          !exactToken(protocolQuote.sourceToken.token, bound.sourceToken) ||
          !exactToken(protocolQuote.destinationToken.token, bound.destinationToken) ||
          amount.units(protocolQuote.sourceToken.amount) !== amountInAtomic ||
          !protocolQuote.expires ||
          !protocolQuote.details?.executorQuote ||
          protocolQuote.details.referrerFee
        ) {
          throw new Error('WTT Solana quote falls outside ARX policy')
        }
        const amountOutAtomic = amount.units(protocolQuote.destinationToken.amount)
        if (amountOutAtomic <= 0n) {
          throw new Error('WTT returned no destination amount')
        }
        const built = await this.#buildRoute({
          connection: (await bound.request.fromChain.getRpc()) as Connection,
          route,
          bound,
          protocolQuote,
          sourceAsset,
          destinationAsset: destination,
          sourceAddress,
          destinationAddress,
          amountInAtomic,
          amountOutAtomic
        })
        const expiresAtMs = Math.min(
          Date.now() + QUOTE_TTL_MS,
          protocolQuote.expires.getTime() - DEADLINE_SAFETY_MS
        )
        if (expiresAtMs <= Date.now()) {
          wipeSolanaSigners(built.signers)
          throw new Error('WTT Solana quote expired while ARX verified it')
        }
        const id = randomUUID()
        const etaSeconds = Math.max(
          1,
          Math.ceil((protocolQuote.eta ?? 180_000) / 1_000)
        )
        const totalFee = built.networkFeeLamports + built.protocolFeeLamports
        const publicQuote: SwapQuote = {
          id,
          providerId: this.providerId,
          networkId: 'solana',
          destinationNetworkId: destination.networkId,
          executionKind: 'cross-chain',
          crossChainRoute: {
            protocol: 'wormhole-wtt-executor',
            label: 'Wormhole Token Bridge Executor',
            destinationAssetForm:
              destination.canonicality === 'issuer-native'
                ? 'issuer-native'
                : 'wormhole-wrapped',
            automaticCompletion: true,
            trustModel: 'guardian-attested'
          },
          chainId: SOLANA_CHAIN_ID,
          fromAssetOptionId: source.optionId,
          toAssetOptionId: destination.optionId,
          amountIn: formatUnits(amountInAtomic, source.decimals),
          amountOut: formatUnits(amountOutAtomic, destination.decimals),
          amountOutMinimum: formatUnits(amountOutAtomic, destination.decimals),
          rate: formatRate(
            amountInAtomic,
            source.decimals,
            amountOutAtomic,
            destination.decimals
          ),
          route: [],
          effectiveSlippageBasisPoints: 0,
          autoSuggestedSlippageBasisPoints: 0,
          providerFeeBasisPoints: 0,
          preparedCommitment: built.preparedCommitment,
          executionProtection: solanaExecutionProtection(),
          freshnessProtection: {
            mode: 'onchain-deadline',
            label: 'Executor-signed expiry and exact destination asset',
            onchainDeadline: true
          },
          gas: {
            approvalRequired: false,
            resetRequired: false,
            currentAllowance: formatUnits(amountInAtomic, source.decimals),
            swapFeeNative: formatUnits(built.networkFeeLamports, 9),
            networkFeeNative: formatUnits(built.networkFeeLamports, 9),
            protocolFeeNative: formatUnits(built.protocolFeeLamports, 9),
            totalFeeNative: formatUnits(totalFee, 9),
            feeEstimateComplete: false,
            feeWarning:
              'Wormhole message and temporary-account rent are verified during execution and are not included in this preview',
            nativeSymbol: 'SOL'
          },
          estimatedDurationSeconds: {
            minimum: Math.max(1, Math.floor(etaSeconds / 2)),
            maximum: Math.max(5, etaSeconds * 3)
          },
          blockNumber: await (
            (await bound.request.fromChain.getRpc()) as Connection
          ).getSlot('confirmed'),
          expiresAt: new Date(expiresAtMs).toISOString()
        }
        this.#quotes.set(id, {
          publicQuote,
          sourceAsset,
          destinationAsset: destination,
          sourceAddress,
          destinationAddress,
          built
        })
        return structuredClone(publicQuote)
      }
    )
  }

  execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string
  ): Promise<SwapTransactionResult> {
    return runExclusive(async () => {
      let wallet: ReturnType<typeof deriveSolanaKeypair> | undefined
      let internal: InternalWttSolanaQuote | undefined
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
        internal = this.#consumeQuote(profile, quoteId)
        wallet = deriveSolanaKeypair(seed, profile.accountIndex)
        if (wallet.publicKey.toBase58() !== internal.sourceAddress) {
          throw new Error('Solana signing key does not match the active wallet')
        }
        const connection = createSolanaConnection(this.#transport, 'solana')
        const validity = await connection.isBlockhashValid(
          internal.built.transaction.message.recentBlockhash,
          { commitment: 'confirmed' }
        )
        if (!validity.value) {
          throw new Error('WTT Solana blockhash expired; request a fresh quote')
        }
        const protocol = await this.#protocol(connection)
        await validateWttSolanaTransaction({
          connection,
          transaction: internal.built.transaction,
          auxiliarySigners: internal.built.signers.map((signer) => signer.publicKey),
          protocol,
          sourceAsset: internal.sourceAsset,
          destinationAsset: internal.destinationAsset,
          sourceAddress: internal.sourceAddress,
          destinationAddress: internal.destinationAddress,
          amountInAtomic: parseDecimalUnits(
            internal.publicQuote.amountIn,
            internal.sourceAsset.decimals
          ),
          quoteDeadline: internal.built.protocolQuote.expires!.toISOString(),
          protocolQuote: internal.built.protocolQuote
        })
        const commitment = this.#commitment(
          internal,
          internal.built.transaction.message
        )
        if (commitment !== internal.publicQuote.preparedCommitment) {
          throw new Error('WTT Solana transaction changed after review')
        }
        internal.built.transaction.sign([wallet, ...internal.built.signers])
        const expectedSigners = new Set([
          wallet.publicKey.toBase58(),
          ...internal.built.signers.map((signer) => signer.publicKey.toBase58())
        ])
        const txHash = assertSignedCrossChainSolanaTransaction(
          internal.built.transaction,
          expectedSigners
        )
        const simulation = await connection.simulateTransaction(
          internal.built.transaction,
          {
            commitment: 'confirmed',
            sigVerify: true,
            replaceRecentBlockhash: false
          }
        )
        if (simulation.value.err) {
          throw new Error(
            `WTT Solana simulation failed: ${JSON.stringify(simulation.value.err)}`
          )
        }
        const raw = Buffer.from(internal.built.transaction.serialize())
        const now = new Date().toISOString()
        const amountInAtomic = parseDecimalUnits(
          internal.publicQuote.amountIn,
          internal.sourceAsset.decimals
        )
        const operation: UnifiedCrossChainSwapOperation = {
          version: 2,
          id: quoteId,
          profileId: profile.id,
          providerId: this.providerId,
          protocol: 'wormhole-wtt-executor',
          status: 'source-signed',
          sourceNetworkId: 'solana',
          destinationNetworkId: internal.destinationAsset.networkId,
          sourceAddress: internal.sourceAddress,
          destinationAddress: internal.destinationAddress,
          refundAddress: internal.sourceAddress,
          fromAssetOptionId: internal.sourceAsset.optionId,
          toAssetOptionId: internal.destinationAsset.optionId,
          amountIn: internal.publicQuote.amountIn,
          amountInAtomic: amountInAtomic.toString(),
          amountOutQuoted: internal.publicQuote.amountOut,
          amountOutMinimum: internal.publicQuote.amountOutMinimum,
          amountOutMinimumAtomic: parseDecimalUnits(
            internal.publicQuote.amountOutMinimum,
            internal.destinationAsset.decimals
          ).toString(),
          providerQuoteId: internal.built.providerQuoteId,
          quoteDeadline: internal.built.protocolQuote.expires!.toISOString(),
          preparedCommitment: commitment,
          authorizationTransactions: [],
          sourceTransaction: {
            format: 'solana-base64',
            txHash,
            rawTransaction: raw.toString('base64'),
            blockhash: internal.built.transaction.message.recentBlockhash,
            lastValidBlockHeight: internal.built.lastValidBlockHeight,
            expiresAt: internal.publicQuote.expiresAt
          },
          recovery: {
            kind: 'wormhole-executor',
            primaryId: txHash
          },
          statusMessage:
            simulation.value.unitsConsumed === undefined
              ? 'Signed WTT source transaction is ready'
              : `WTT source simulated in ${simulation.value.unitsConsumed} compute units`,
          createdAt: now,
          updatedAt: now
        }
        await this.#settlement.persist(operation)
        const submitted = await this.#submitOrReconcile(connection, operation)
        return {
          txHash,
          status: ['source-confirmed', 'settling', 'completed'].includes(
            submitted.status
          )
            ? 'confirmed'
            : 'submitted',
          explorerUrl: wormholeTransactionExplorerUrl('solana', txHash),
          ...(submitted.sourceBlockNumber !== undefined
            ? { blockNumber: submitted.sourceBlockNumber }
            : {}),
          ...(submitted.destinationTxHash
            ? {
                destinationTxHash: submitted.destinationTxHash,
                destinationExplorerUrl: submitted.destinationExplorerUrl
              }
            : {})
        }
      } finally {
        wallet?.secretKey.fill(0)
        if (internal) wipeSolanaSigners(internal.built.signers)
        seed.fill(0)
      }
    })
  }

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlement.history(profile, this.providerId)
  }

  dispose(): void {
    for (const quote of this.#quotes.values()) {
      wipeSolanaSigners(quote.built.signers)
    }
    this.#quotes.clear()
  }

  async #protocol(
    connection: Connection
  ): Promise<SolanaExecutorTokenBridge<'Mainnet', 'Solana'>> {
    const wh = await getWormholeSdkRuntime(this.#transport)
    const platform = wh.getPlatform('Solana')
    const chain = platform.getChain('Solana', connection) as unknown as {
      getProtocol(name: 'ExecutorTokenBridge'): Promise<
        SolanaExecutorTokenBridge<'Mainnet', 'Solana'>
      >
    }
    return chain.getProtocol('ExecutorTokenBridge')
  }

  async #buildRoute(input: {
    readonly connection: Connection
    readonly route: WttRoute
    readonly bound: BoundWormholeRequest
    readonly protocolQuote: WttProtocolQuote
    readonly sourceAsset: InternalWttSolanaQuote['sourceAsset']
    readonly destinationAsset: WormholeAutomaticAsset
    readonly sourceAddress: string
    readonly destinationAddress: string
    readonly amountInAtomic: bigint
    readonly amountOutAtomic: bigint
  }): Promise<BuiltWttSolanaRoute> {
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let signers: readonly Keypair[] = []
      try {
        const built = await input.route.buildInitiateTransactions(
          input.bound.request,
          input.bound.sourceAddress,
          input.bound.destinationAddress,
          input.protocolQuote
        )
        if (built.length !== 1) {
          throw new Error('WTT SDK built an unexpected Solana transaction batch')
        }
        const sdkTransaction = built[0].transaction as unknown as SdkSolanaTransaction
        if (
          !(sdkTransaction.transaction instanceof VersionedTransaction) ||
          !Array.isArray(sdkTransaction.signers)
        ) {
          throw new Error('WTT SDK returned an invalid Solana transaction')
        }
        signers = sdkTransaction.signers
        const latest = await input.connection.getLatestBlockhash('confirmed')
        if (
          sdkTransaction.transaction.message.recentBlockhash !== latest.blockhash
        ) {
          wipeSolanaSigners(signers)
          continue
        }
        const protocol = (await input.bound.request.fromChain.getProtocol(
          'ExecutorTokenBridge'
        )) as SolanaExecutorTokenBridge<'Mainnet', 'Solana'>
        const validated = await validateWttSolanaTransaction({
          connection: input.connection,
          transaction: sdkTransaction.transaction,
          auxiliarySigners: signers.map((signer) => signer.publicKey),
          protocol,
          sourceAsset: input.sourceAsset,
          destinationAsset: input.destinationAsset,
          sourceAddress: input.sourceAddress,
          destinationAddress: input.destinationAddress,
          amountInAtomic: input.amountInAtomic,
          quoteDeadline: input.protocolQuote.expires!.toISOString(),
          protocolQuote: input.protocolQuote
        })
        const networkFeeLamports = exactRpcInteger(
          (
            await input.connection.getFeeForMessage(
              sdkTransaction.transaction.message,
              'confirmed'
            )
          ).value,
          'network fee estimate'
        )
        const preparedCommitment =
          calculateCrossChainSolanaPreparedCommitment({
            providerId: this.providerId,
            protocol: 'wormhole-wtt-executor',
            sourceNetworkId: 'solana',
            destinationNetworkId: input.destinationAsset.networkId,
            sourceAddress: input.sourceAddress,
            destinationAddress: input.destinationAddress,
            fromAssetOptionId: input.sourceAsset.optionId,
            toAssetOptionId: input.destinationAsset.optionId,
            amountInAtomic: input.amountInAtomic.toString(),
            amountOutMinimumAtomic: input.amountOutAtomic.toString(),
            quoteDeadline: input.protocolQuote.expires!.toISOString(),
            providerQuoteId: validated.providerQuoteId,
            message: sdkTransaction.transaction.message
          })
        return {
          transaction: sdkTransaction.transaction,
          signers,
          protocolQuote: input.protocolQuote,
          providerQuoteId: validated.providerQuoteId,
          networkFeeLamports,
          protocolFeeLamports: validated.protocolFeeLamports,
          lastValidBlockHeight: latest.lastValidBlockHeight,
          preparedCommitment
        }
      } catch (error) {
        wipeSolanaSigners(signers)
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('WTT returned no constructible Solana source transaction')
  }

  #commitment(
    internal: InternalWttSolanaQuote,
    message: VersionedTransaction['message']
  ): string {
    return calculateCrossChainSolanaPreparedCommitment({
      providerId: this.providerId,
      protocol: 'wormhole-wtt-executor',
      sourceNetworkId: 'solana',
      destinationNetworkId: internal.destinationAsset.networkId,
      sourceAddress: internal.sourceAddress,
      destinationAddress: internal.destinationAddress,
      fromAssetOptionId: internal.sourceAsset.optionId,
      toAssetOptionId: internal.destinationAsset.optionId,
      amountInAtomic: parseDecimalUnits(
        internal.publicQuote.amountIn,
        internal.sourceAsset.decimals
      ).toString(),
      amountOutMinimumAtomic: parseDecimalUnits(
        internal.publicQuote.amountOutMinimum,
        internal.destinationAsset.decimals
      ).toString(),
      quoteDeadline: internal.built.protocolQuote.expires!.toISOString(),
      providerQuoteId: internal.built.providerQuoteId,
      message
    })
  }

  #commitmentFromOperation(
    operation: UnifiedCrossChainSwapOperation,
    message: VersionedTransaction['message']
  ): string {
    return calculateCrossChainSolanaPreparedCommitment({
      providerId: operation.providerId,
      protocol: operation.protocol,
      sourceNetworkId: 'solana',
      destinationNetworkId: operation.destinationNetworkId,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      fromAssetOptionId: operation.fromAssetOptionId,
      toAssetOptionId: operation.toAssetOptionId,
      amountInAtomic: operation.amountInAtomic,
      amountOutMinimumAtomic: operation.amountOutMinimumAtomic,
      quoteDeadline: operation.quoteDeadline,
      providerQuoteId: operation.providerQuoteId,
      message
    })
  }

  async #submitOrReconcile(
    connection: Connection,
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    const raw = Buffer.from(initial.sourceTransaction.rawTransaction, 'base64')
    const transaction = VersionedTransaction.deserialize(raw)
    const signerKeys = transaction.message.staticAccountKeys.slice(
      0,
      transaction.message.header.numRequiredSignatures
    )
    const expectedSigners = new Set(signerKeys.map((key) => key.toBase58()))
    if (!expectedSigners.has(initial.sourceAddress)) {
      throw new Error('Persisted WTT transaction omits the source signer')
    }
    const txHash = assertSignedCrossChainSolanaTransaction(
      transaction,
      expectedSigners
    )
    const sourceAsset = getWormholeAutomaticAsset(initial.fromAssetOptionId)
    const destinationAsset = getWormholeAutomaticAsset(initial.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      sourceAsset.networkId !== 'solana' ||
      initial.protocol !== 'wormhole-wtt-executor'
    ) {
      throw new Error('Persisted WTT Solana route is invalid')
    }
    await validateWttSolanaTransaction({
      connection,
      transaction,
      auxiliarySigners: signerKeys.filter(
        (key) => key.toBase58() !== initial.sourceAddress
      ),
      protocol: await this.#protocol(connection),
      sourceAsset,
      destinationAsset,
      sourceAddress: initial.sourceAddress,
      destinationAddress: initial.destinationAddress,
      amountInAtomic: BigInt(initial.amountInAtomic),
      quoteDeadline: initial.quoteDeadline
    })
    if (
      txHash !== initial.sourceTransaction.txHash ||
      transaction.message.recentBlockhash !== initial.sourceTransaction.blockhash ||
      this.#commitmentFromOperation(initial, transaction.message) !==
        initial.preparedCommitment
    ) {
      throw new Error('Persisted WTT Solana transaction is invalid')
    }
    const status = await connection.getSignatureStatus(txHash, {
      searchTransactionHistory: true
    })
    if (status.value?.err) {
      const failed: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'failed',
        statusMessage: `WTT source failed: ${JSON.stringify(status.value.err)}`,
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#settlement.persist(failed)
      return failed
    }
    if (
      status.value?.confirmationStatus === 'confirmed' ||
      status.value?.confirmationStatus === 'finalized'
    ) {
      const settling: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'settling',
        sourceBlockNumber: status.value.slot,
        statusMessage:
          'WTT source confirmed; Guardian attestation and automatic delivery are in progress',
        updatedAt: new Date().toISOString()
      }
      await this.#settlement.persist(settling)
      return this.#settlement.track(settling).catch(() => settling)
    }
    const blockHeight = await connection.getBlockHeight('confirmed')
    if (
      initial.sourceTransaction.lastValidBlockHeight === undefined ||
      blockHeight > initial.sourceTransaction.lastValidBlockHeight
    ) {
      const failed: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'failed',
        statusMessage: 'Signed WTT Solana transaction expired before broadcast',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#settlement.persist(failed)
      return failed
    }
    try {
      const submittedHash = await connection.sendRawTransaction(raw, {
        preflightCommitment: 'confirmed',
        skipPreflight: false,
        maxRetries: 3
      })
      if (submittedHash !== txHash) {
        throw new Error('Solana RPC returned the wrong WTT signature')
      }
    } catch (error) {
      const reconciled = await connection.getSignatureStatus(txHash, {
        searchTransactionHistory: true
      })
      if (!reconciled.value || reconciled.value.err) throw error
    }
    const submitted: UnifiedCrossChainSwapOperation = {
      ...initial,
      status: 'source-submitted',
      statusMessage: 'WTT source transaction submitted',
      updatedAt: new Date().toISOString()
    }
    await this.#settlement.persist(submitted)
    return submitted
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (
      await this.#store.getCrossChainOperations(profile.id)
    ).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        operation.sourceNetworkId === 'solana'
    )
    const connection = createSolanaConnection(this.#transport, 'solana')
    for (const operation of operations) {
      if (['completed', 'refunded', 'failed'].includes(operation.status)) continue
      try {
        if (
          operation.status === 'settling' ||
          operation.status === 'refund-pending'
        ) {
          await this.#settlement.track(operation)
        } else {
          await this.#submitOrReconcile(connection, operation)
        }
      } catch {
        // Durable signed bytes remain available for the next recovery poll.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalWttSolanaQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      quote.sourceAddress !== profile.solanaAddress
    ) {
      if (quote) wipeSolanaSigners(quote.built.signers)
      throw new Error('The WTT Solana quote expired; request a fresh quote')
    }
    return quote
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [id, quote] of this.#quotes) {
      if (Date.parse(quote.publicQuote.expiresAt) <= now) {
        wipeSolanaSigners(quote.built.signers)
        this.#quotes.delete(id)
      }
    }
  }
}
