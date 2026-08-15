import { randomBytes, randomUUID } from 'node:crypto'

import {
  createSwapFromSolanaInstructions,
  generateFetchQuoteUrlAndBody,
  type QuoteType
} from '@mayanfinance/swap-sdk'
import {
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Connection,
  type Keypair,
  type TransactionInstruction,
  type VersionedMessage
} from '@solana/web3.js'
import { formatUnits } from 'ethers'

import type {
  CrossChainSwapProviderId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import {
  ARX_MAYAN_REFERRER_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../../shared/arxFees'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { deriveSolanaKeypair } from '../wallet/derivation'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import type { TransactionService } from '../wallet/transactions'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import {
  getMayanAutomaticAsset,
  mayanAddressForProfile,
  mayanCrossChainPairs,
  mayanNetworkSet,
  type MayanAutomaticAsset
} from './mayanAutomaticConfig'
import {
  mayanEnforceableMinimumAtomic,
  mayanArxFeeDisclosure,
  mayanArxReferrerAddress,
  mayanFailureMessage,
  mayanFormattedRate,
  mayanOrderHashFor,
  mayanProtocolFor,
  mayanProtocolLabel,
  mayanProviderFeeBps,
  mayanQuoteDeadlineMs,
  mayanQuoteOptions,
  mayanQuoteWireIsExact,
  mayanSolanaReferrerInitializationInstruction,
  mayanTrustModel,
  parseMayanAutomaticQuoteEnvelope,
  validateMayanAutomaticQuote,
  type MayanAutomaticRoutePolicy,
  type ValidatedMayanQuote
} from './mayanAutomaticEvmRouteAdapter'
import { MayanSettlementTracker, mayanTransactionExplorerUrl } from './mayanSettlementTracker'
import {
  assertSignedMayanSolanaTransaction,
  calculateMayanSolanaPreparedCommitment,
  unwrapApprovedMayanCpiProxyInstructions,
  validateMayanSolanaInstructionBundle,
  verifyMayanSolanaExecutionSimulation,
  wipeSolanaSigners
} from './mayanSolanaTransaction'
import {
  MAYAN_PRICE_API,
  MAYAN_SWAP_SDK_WIRE_VERSION
} from './mayanSwiftConfig'
import { createMayanWormholeSolanaInstructions } from './mayanWormholeSolanaBuilder'
import { createMayanSwiftSolanaInstructions } from './mayanSwiftSolanaBuilder'
import {
  SwapWalletAccess,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'

const QUOTE_TTL_MS = 90_000
const DEADLINE_SAFETY_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000
const QUOTE_CONSTRUCTION_TIMEOUT_MS = 30_000
const MAX_ROUTE_RENT_LAMPORTS = 50_000_000n

interface SolanaPolicy extends MayanAutomaticRoutePolicy {
  readonly sourceAsset: (asset: MayanAutomaticAsset) => boolean
}

const SOLANA_POLICIES: readonly SolanaPolicy[] = Object.freeze([
  Object.freeze({
    providerId: 'mayan-swift' as const,
    quoteTypes: ['SWIFT'] as readonly QuoteType[],
    sourceAsset: (asset: MayanAutomaticAsset) => asset.networkId === 'solana'
  }),
  Object.freeze({
    providerId: 'mayan-mctp' as const,
    quoteTypes: ['MCTP', 'FAST_MCTP'] as readonly QuoteType[],
    sourceAsset: (asset: MayanAutomaticAsset) => asset.networkId === 'solana'
  })
])

interface BuiltSolanaRoute {
  readonly instructions: readonly TransactionInstruction[]
  readonly signers: readonly Keypair[]
  readonly lookupTables: readonly AddressLookupTableAccount[]
  readonly routeAccountRentLamports: bigint
  readonly networkFeeLamports: bigint
  readonly sourceTokenAccount?: PublicKey
  readonly quoteMessage: ReturnType<TransactionMessage['compileToV0Message']>
  readonly preparedCommitment: string
  readonly reviewedSourceSwapInstruction?: TransactionInstruction
  readonly reviewedSourceSwapLookupTableAddresses?: readonly string[]
}

interface InternalSolanaQuote {
  readonly publicQuote: SwapQuote
  readonly protocolQuote: ValidatedMayanQuote
  readonly sourceAsset: MayanAutomaticAsset
  readonly destinationAsset: MayanAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly built: BuiltSolanaRoute
  readonly orderHash?: string
}

function exactRpcInteger(value: number | null, label: string): bigint {
  if (value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Solana RPC returned an invalid ${label}`)
  }
  return BigInt(value)
}

function destinationAssetForm(
  asset: MayanAutomaticAsset
): NonNullable<SwapQuote['crossChainRoute']>['destinationAssetForm'] {
  if (asset.native) return 'native'
  if (asset.canonicality === 'issuer-native') return 'issuer-native'
  return 'protocol-wrapped'
}

function solanaExecutionProtection(): NonNullable<SwapQuote['executionProtection']> {
  return {
    mode: 'public-mempool',
    label: 'Solana public RPC · no MEV relay',
    failClosed: false
  }
}

let solanaExecutionTail = Promise.resolve()

async function runSolanaExclusive<T>(operation: () => Promise<T>): Promise<T> {
  const previous = solanaExecutionTail
  let release: () => void = () => undefined
  solanaExecutionTail = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

export class MayanAutomaticSolanaRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId: Extract<
    CrossChainSwapProviderId,
    'mayan-swift' | 'mayan-mctp' | 'mayan-wormhole'
  >
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds
  readonly #policy: SolanaPolicy
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #settlementTracker: MayanSettlementTracker
  readonly #walletAccess: SwapWalletAccess
  readonly #quotes = new Map<string, InternalSolanaQuote>()

  constructor(
    policy: SolanaPolicy,
    transport: NetworkTransport,
    store: PublicStateStore,
    transactionService?: TransactionService
  ) {
    this.#policy = policy
    this.providerId = policy.providerId
    this.supportedPairs =
      policy.providerId !== 'mayan-wormhole'
        ? mayanCrossChainPairs({ source: policy.sourceAsset })
        : new Set<string>()
    this.supportedNetworkIds = mayanNetworkSet(this.supportedPairs)
    this.#transport = transport
    this.#store = store
    this.#walletAccess = new SwapWalletAccess(transactionService)
    this.#settlementTracker = new MayanSettlementTracker(transport, store)
    if (MAYAN_PRICE_API !== 'https://price-api.mayan.finance/v3/quote') {
      throw new Error('Pinned Mayan quote endpoint is invalid')
    }
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest,
    keyMaterial?: SwapWalletKeyMaterial
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const sourceAsset = getMayanAutomaticAsset(request.fromAssetOptionId)
    const destinationAsset = getMayanAutomaticAsset(request.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      sourceAsset.networkId !== 'solana' ||
      sourceAsset.networkId === destinationAsset.networkId ||
      !this.#policy.sourceAsset(sourceAsset) ||
      !this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      ) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error(`${this.providerId} does not support this route`)
    }
    if (
      !Number.isInteger(request.slippage.basisPoints) ||
      request.slippage.basisPoints < 1 ||
      request.slippage.basisPoints > 5_000
    ) {
      throw new Error('Slippage must be between 0.01% and 50%')
    }
    const amountInAtomic = parseDecimalUnits(request.amount, sourceAsset.decimals)
    const sourceAddress = profile.solanaAddress
    const destinationAddress =
      destinationAsset.networkId === 'sui-mainnet'
        ? keyMaterial
          ? await this.#walletAccess.address(
              profile,
              destinationAsset.networkId,
              keyMaterial
            )
          : (() => {
              throw new Error('Unlock ARX to quote a Sui destination route')
            })()
        : mayanAddressForProfile(profile, destinationAsset.networkId)
    const quoteSignal = AbortSignal.timeout(QUOTE_CONSTRUCTION_TIMEOUT_MS)
    const memoHex =
      this.providerId === 'mayan-swift'
        ? `0x${randomBytes(16).toString('hex')}`
        : undefined
    const options = mayanQuoteOptions(this.#policy)
    const { url, body } = generateFetchQuoteUrlAndBody(
      {
        amountIn64: amountInAtomic.toString(),
        fromToken: sourceAsset.quoteToken,
        fromChain: 'solana',
        toToken: destinationAsset.quoteToken,
        toChain: destinationAsset.chainName,
        slippageBps:
          request.slippage.mode === 'auto'
            ? 'auto'
            : request.slippage.basisPoints,
        gasDrop: 0,
        referrerBps: ARX_SWAP_FEE_BASIS_POINTS,
        destinationAddress
      },
      { ...options, ...(memoHex ? { memoHex } : {}) }
    )
    if (
      url !== MAYAN_PRICE_API ||
      !mayanQuoteWireIsExact(body, this.#policy) ||
      !body.includes(MAYAN_SWAP_SDK_WIRE_VERSION)
    ) {
      throw new Error('Pinned Mayan Solana quote transport does not match the SDK')
    }
    const response = await this.#transport.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.any([
        quoteSignal,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      ])
    })
    const responseBody: unknown = await response.json()
    if (!response.ok) {
      throw new Error(
        mayanFailureMessage(responseBody, sourceAsset.symbol) ??
          'Mayan could not quote this Solana route'
      )
    }
    const candidates = parseMayanAutomaticQuoteEnvelope(responseBody).flatMap(
      (candidate) => {
        try {
          return [
            validateMayanAutomaticQuote(
              candidate,
              this.#policy,
              sourceAsset,
              destinationAsset,
              amountInAtomic,
              memoHex
            )
          ]
        } catch {
          return []
        }
      }
    )
    if (candidates.length === 0) {
      throw new Error(`${this.providerId} returned no automatic route for this pair and amount`)
    }
    candidates.sort((left, right) => {
      const output =
        BigInt(right.expectedAmountOutBaseUnits) -
        BigInt(left.expectedAmountOutBaseUnits)
      return output === 0n
        ? left.etaSeconds - right.etaSeconds
        : output > 0n
          ? 1
          : -1
    })
    const connection = createSolanaConnection(this.#transport, 'solana', {
      signal: quoteSignal,
      requestTimeoutMs: REQUEST_TIMEOUT_MS
    })
    let selected:
      | { quote: ValidatedMayanQuote; built: BuiltSolanaRoute }
      | undefined
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        const referrerInitialization =
          await mayanSolanaReferrerInitializationInstruction(
            candidate,
            sourceAddress,
            connection
          )
        selected = {
          quote: candidate,
          built: await this.#buildRoute(
            connection,
            candidate,
            sourceAsset,
            destinationAsset,
            sourceAddress,
            destinationAddress,
            referrerInitialization,
            quoteSignal
          )
        }
        break
      } catch (error) {
        lastError = error
        if (quoteSignal.aborted) break
      }
    }
    if (!selected) {
      throw lastError instanceof Error
        ? lastError
        : new Error('Mayan returned no constructible Solana route')
    }
    const protocolQuote = selected.quote
    const built = selected.built
    const minimumAtomic = mayanEnforceableMinimumAtomic(protocolQuote)
    const deadlineMs = mayanQuoteDeadlineMs(protocolQuote)
    const expiresAtMs = Math.min(
      Date.now() + QUOTE_TTL_MS,
      deadlineMs - DEADLINE_SAFETY_MS
    )
    if (expiresAtMs <= Date.now()) {
      wipeSolanaSigners(built.signers)
      throw new Error('Mayan route expired while ARX verified it')
    }
    const id = randomUUID()
    const protocol = mayanProtocolFor(protocolQuote)
    const totalFee =
      built.networkFeeLamports + built.routeAccountRentLamports
    const publicQuote: SwapQuote = {
      id,
      providerId: this.providerId,
      networkId: 'solana',
      destinationNetworkId: destinationAsset.networkId,
      executionKind: 'cross-chain',
      crossChainRoute: {
        protocol,
        label: mayanProtocolLabel(protocolQuote),
        destinationAssetForm: destinationAssetForm(destinationAsset),
        automaticCompletion: true,
        trustModel: mayanTrustModel(protocolQuote)
      },
      chainId: sourceAsset.chainId,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountIn: formatUnits(amountInAtomic, sourceAsset.decimals),
      amountOut: formatUnits(
        BigInt(protocolQuote.expectedAmountOutBaseUnits),
        destinationAsset.decimals
      ),
      amountOutMinimum: formatUnits(minimumAtomic, destinationAsset.decimals),
      rate: mayanFormattedRate(
        amountInAtomic,
        sourceAsset.decimals,
        BigInt(protocolQuote.expectedAmountOutBaseUnits),
        destinationAsset.decimals
      ),
      route: [],
      effectiveSlippageBasisPoints: protocolQuote.slippageBps,
      autoSuggestedSlippageBasisPoints: protocolQuote.slippageBps,
      providerFeeBasisPoints: mayanProviderFeeBps(
        protocolQuote,
        amountInAtomic,
        sourceAsset.decimals
      ),
      arxFee: mayanArxFeeDisclosure(protocolQuote, sourceAsset),
      ...(Number.isFinite(protocolQuote.priceImpact)
        ? {
            priceImpactBasisPoints: Math.max(
              0,
              Math.round(Math.abs(protocolQuote.priceImpact!) * 100)
            )
          }
        : {}),
      preparedCommitment: built.preparedCommitment,
      executionProtection: solanaExecutionProtection(),
      freshnessProtection: {
        mode: 'minimum-output-and-cancellation',
        label: 'Minimum output plus expiring Mayan order',
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: formatUnits(amountInAtomic, sourceAsset.decimals),
        networkFeeNative: formatUnits(built.networkFeeLamports, 9),
        swapFeeNative: formatUnits(built.networkFeeLamports, 9),
        ...(built.routeAccountRentLamports > 0n
          ? {
              routeAccountRentNative: formatUnits(
                built.routeAccountRentLamports,
                9
              )
            }
          : {}),
        totalFeeNative: formatUnits(totalFee, 9),
        feeEstimateComplete: true,
        nativeSymbol: 'SOL'
      },
      estimatedDurationSeconds: {
        minimum: Math.max(1, Math.floor(protocolQuote.etaSeconds / 2)),
        maximum: Math.max(3, protocolQuote.etaSeconds * 3)
      },
      blockNumber: await connection.getSlot('confirmed'),
      expiresAt: new Date(expiresAtMs).toISOString()
    }
    const orderHash = mayanOrderHashFor(
      protocolQuote,
      sourceAddress,
      destinationAddress
    )
    this.#quotes.set(id, {
      publicQuote,
      protocolQuote,
      sourceAsset,
      destinationAsset,
      sourceAddress,
      destinationAddress,
      built,
      ...(orderHash ? { orderHash } : {})
    })
    return structuredClone(publicQuote)
  }

  execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult> {
    return runSolanaExclusive(async () => {
      let wallet: ReturnType<typeof deriveSolanaKeypair> | undefined
      let internal: InternalSolanaQuote | undefined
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
        const expectedDestinationAddress =
          internal.destinationAsset.networkId === 'sui-mainnet'
            ? entropy
              ? await this.#walletAccess.address(
                  profile,
                  internal.destinationAsset.networkId,
                  { seed, entropy }
                )
              : (() => {
                  throw new Error('Unlock ARX to verify the Sui destination')
                })()
            : mayanAddressForProfile(
                profile,
                internal.destinationAsset.networkId
              )
        if (
          expectedDestinationAddress.toLowerCase() !==
          internal.destinationAddress.toLowerCase()
        ) {
          throw new Error('The Mayan quote belongs to a different wallet')
        }
        wallet = deriveSolanaKeypair(seed, profile.accountIndex)
        if (wallet.publicKey.toBase58() !== internal.sourceAddress) {
          throw new Error('Solana signing key does not match the active wallet')
        }
        const connection = createSolanaConnection(this.#transport, 'solana')
        const validated = await validateMayanSolanaInstructionBundle({
          connection,
          protocol: mayanProtocolFor(internal.protocolQuote),
          sourceAsset: internal.sourceAsset,
          sourceAddress: internal.sourceAddress,
          amountInAtomic: BigInt(internal.protocolQuote.effectiveAmountIn64),
          instructions: internal.built.instructions,
          signers: internal.built.signers,
          lookupTables: internal.built.lookupTables,
          hasSeparateSwapMessage: false,
          ...(internal.built.reviewedSourceSwapInstruction
            ? {
                reviewedSourceSwapInstruction:
                  internal.built.reviewedSourceSwapInstruction,
                reviewedSourceSwapLookupTableAddresses:
                  internal.built.reviewedSourceSwapLookupTableAddresses
              }
            : {})
        })
        if (
          validated.routeAccountRentLamports >
          internal.built.routeAccountRentLamports
        ) {
          throw new Error('Mayan Solana rent increased; request a fresh quote')
        }
        const latest = await connection.getLatestBlockhash('confirmed')
        const message = new TransactionMessage({
          payerKey: wallet.publicKey,
          recentBlockhash: latest.blockhash,
          instructions: [...internal.built.instructions]
        }).compileToV0Message([...internal.built.lookupTables])
        const commitment = this.#commitment(internal, message)
        if (commitment !== internal.publicQuote.preparedCommitment) {
          throw new Error('Mayan Solana transaction changed after quoting')
        }
        const networkFee = exactRpcInteger(
          (await connection.getFeeForMessage(message, 'confirmed')).value,
          'network fee'
        )
        if (networkFee > internal.built.networkFeeLamports * 2n + 10_000n) {
          throw new Error('Solana network fee changed materially; request a fresh quote')
        }
        const transaction = new VersionedTransaction(message)
        transaction.sign([wallet, ...internal.built.signers])
        const expectedSigners = new Set([
          wallet.publicKey.toBase58(),
          ...internal.built.signers.map((signer) => signer.publicKey.toBase58())
        ])
        const txHash = assertSignedMayanSolanaTransaction(
          transaction,
          expectedSigners
        )
        const unitsConsumed = await verifyMayanSolanaExecutionSimulation({
          connection,
          transaction,
          sourceAsset: internal.sourceAsset,
          sourceAddress: internal.sourceAddress,
          ...(validated.sourceTokenAccount
            ? { sourceTokenAccount: validated.sourceTokenAccount }
            : {}),
          amountInAtomic: BigInt(internal.protocolQuote.effectiveAmountIn64),
          networkFeeLamports: networkFee,
          routeAccountRentLamports: internal.built.routeAccountRentLamports
        })
        const raw = Buffer.from(transaction.serialize())
        const now = new Date().toISOString()
        const operation: UnifiedCrossChainSwapOperation = {
          version: 2,
          id: quoteId,
          profileId: profile.id,
          providerId: this.providerId,
          protocol: mayanProtocolFor(internal.protocolQuote),
          status: 'source-signed',
          sourceNetworkId: 'solana',
          destinationNetworkId: internal.destinationAsset.networkId,
          sourceAddress: internal.sourceAddress,
          destinationAddress: internal.destinationAddress,
          refundAddress: internal.sourceAddress,
          fromAssetOptionId: internal.sourceAsset.optionId,
          toAssetOptionId: internal.destinationAsset.optionId,
          amountIn: internal.publicQuote.amountIn,
          amountInAtomic: internal.protocolQuote.effectiveAmountIn64,
          amountOutQuoted: internal.publicQuote.amountOut,
          amountOutMinimum: internal.publicQuote.amountOutMinimum,
          amountOutMinimumAtomic: mayanEnforceableMinimumAtomic(
            internal.protocolQuote
          ).toString(),
          providerQuoteId: internal.protocolQuote.quoteId,
          quoteDeadline: new Date(
            mayanQuoteDeadlineMs(internal.protocolQuote)
          ).toISOString(),
          preparedCommitment: commitment,
          authorizationTransactions: [],
          sourceTransaction: {
            format: 'solana-base64',
            txHash,
            rawTransaction: raw.toString('base64'),
            blockhash: latest.blockhash,
            lastValidBlockHeight: latest.lastValidBlockHeight,
            expiresAt: internal.publicQuote.expiresAt
          },
          recovery: {
            kind: 'mayan-explorer',
            primaryId: txHash,
            ...(internal.orderHash ? { secondaryId: internal.orderHash } : {})
          },
          statusMessage:
            unitsConsumed === undefined
              ? 'Signed Mayan source transaction is ready for broadcast'
              : `Signed Mayan source transaction simulated in ${unitsConsumed} compute units`,
          createdAt: now,
          updatedAt: now
        }
        await this.#settlementTracker.persist(operation)
        const submitted = await this.#submitOrReconcile(connection, operation)
        return {
          txHash,
          status:
            submitted.status === 'source-confirmed' ||
            submitted.status === 'settling' ||
            submitted.status === 'completed'
              ? 'confirmed'
              : 'submitted',
          explorerUrl: mayanTransactionExplorerUrl('solana', txHash),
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
        entropy?.fill(0)
      }
    })
  }

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlementTracker.history(profile, this.providerId)
  }

  dispose(): void {
    for (const quote of this.#quotes.values()) {
      wipeSolanaSigners(quote.built.signers)
    }
    this.#quotes.clear()
  }

  async #buildRoute(
    connection: Connection,
    quote: ValidatedMayanQuote,
    sourceAsset: MayanAutomaticAsset,
    destinationAsset: MayanAutomaticAsset,
    sourceAddress: string,
    destinationAddress: string,
    referrerInitialization?: TransactionInstruction,
    signal?: AbortSignal
  ): Promise<BuiltSolanaRoute> {
    const result =
      quote.type === 'WH'
        ? await createMayanWormholeSolanaInstructions({
            quote,
            sourceAddress,
            destinationAddress,
            connection,
            transport: this.#transport
          })
        : quote.type === 'SWIFT'
          ? await createMayanSwiftSolanaInstructions({
              quote,
              sourceAddress,
              destinationAddress,
              connection,
              transport: this.#transport,
              signal
            })
        : await createSwapFromSolanaInstructions(
            quote,
            sourceAddress,
            destinationAddress,
            ARX_MAYAN_REFERRER_ADDRESSES,
            connection,
            {
              forceSkipCctpInstructions: false,
              skipProxyMayanInstructions: true,
              separateSwapTx: false,
              customPayload: null,
              swiftRefundAddress: sourceAddress
            }
          )
    try {
      const protocol = mayanProtocolFor(quote)
      const normalizedInstructions = unwrapApprovedMayanCpiProxyInstructions(
        result.instructions
      )
      const instructions = referrerInitialization
        ? [referrerInitialization, ...normalizedInstructions]
        : normalizedInstructions
      const validated = await validateMayanSolanaInstructionBundle({
        connection,
        protocol,
        sourceAsset,
        sourceAddress,
        amountInAtomic: BigInt(quote.effectiveAmountIn64),
        instructions,
        signers: result.signers,
        lookupTables: result.lookupTables,
        hasSeparateSwapMessage: result.swapMessageV0Params !== null,
        ...('reviewedSourceSwapInstruction' in result &&
        result.reviewedSourceSwapInstruction
          ? {
              reviewedSourceSwapInstruction:
                result.reviewedSourceSwapInstruction,
              reviewedSourceSwapLookupTableAddresses:
                result.reviewedSourceSwapLookupTableAddresses
            }
          : {})
      })
      const providerRent = BigInt(quote.rentCost ?? '0')
      const routeAccountRentLamports =
        providerRent > validated.routeAccountRentLamports
          ? providerRent
          : validated.routeAccountRentLamports
      if (routeAccountRentLamports > MAX_ROUTE_RENT_LAMPORTS) {
        throw new Error('Mayan requested excessive Solana account rent')
      }
      const latest = await connection.getLatestBlockhash('confirmed')
      const quoteMessage = new TransactionMessage({
        payerKey: new PublicKey(sourceAddress),
        recentBlockhash: latest.blockhash,
        instructions: [...instructions]
      }).compileToV0Message([...result.lookupTables])
      const networkFeeLamports = exactRpcInteger(
        (await connection.getFeeForMessage(quoteMessage, 'confirmed')).value,
        'network fee estimate'
      )
      const minimumAtomic = mayanEnforceableMinimumAtomic(quote)
      const preparedCommitment = calculateMayanSolanaPreparedCommitment({
        providerId: this.providerId,
        protocol,
        sourceNetworkId: 'solana',
        destinationNetworkId: destinationAsset.networkId,
        sourceAddress,
        destinationAddress,
        fromAssetOptionId: sourceAsset.optionId,
        toAssetOptionId: destinationAsset.optionId,
        amountInAtomic: quote.effectiveAmountIn64,
        amountOutMinimumAtomic: minimumAtomic.toString(),
        quoteDeadline: new Date(mayanQuoteDeadlineMs(quote)).toISOString(),
        providerQuoteId: quote.quoteId,
        message: quoteMessage
      })
      return {
        instructions,
        signers: result.signers,
        lookupTables: result.lookupTables,
        routeAccountRentLamports,
        networkFeeLamports,
        ...(validated.sourceTokenAccount
          ? { sourceTokenAccount: validated.sourceTokenAccount }
          : {}),
        ...('reviewedSourceSwapInstruction' in result &&
        result.reviewedSourceSwapInstruction
          ? {
              reviewedSourceSwapInstruction:
                result.reviewedSourceSwapInstruction,
              reviewedSourceSwapLookupTableAddresses:
                result.reviewedSourceSwapLookupTableAddresses
            }
          : {}),
        quoteMessage,
        preparedCommitment
      }
    } catch (error) {
      wipeSolanaSigners(result.signers)
      throw error
    }
  }

  #commitment(
    internal: InternalSolanaQuote,
    message: ReturnType<TransactionMessage['compileToV0Message']>
  ): string {
    return calculateMayanSolanaPreparedCommitment({
      providerId: this.providerId,
      protocol: mayanProtocolFor(internal.protocolQuote),
      sourceNetworkId: 'solana',
      destinationNetworkId: internal.destinationAsset.networkId,
      sourceAddress: internal.sourceAddress,
      destinationAddress: internal.destinationAddress,
      fromAssetOptionId: internal.sourceAsset.optionId,
      toAssetOptionId: internal.destinationAsset.optionId,
      amountInAtomic: internal.protocolQuote.effectiveAmountIn64,
      amountOutMinimumAtomic: mayanEnforceableMinimumAtomic(
        internal.protocolQuote
      ).toString(),
      quoteDeadline: new Date(
        mayanQuoteDeadlineMs(internal.protocolQuote)
      ).toISOString(),
      providerQuoteId: internal.protocolQuote.quoteId,
      message
    })
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalSolanaQuote {
    this.#pruneQuotes()
    const internal = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !internal ||
      Date.parse(internal.publicQuote.expiresAt) <= Date.now() ||
      internal.sourceAddress !== profile.solanaAddress
    ) {
      if (internal) wipeSolanaSigners(internal.built.signers)
      throw new Error('The Mayan Solana quote expired; request a fresh quote')
    }
    return internal
  }

  async #submitOrReconcile(
    connection: Connection,
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    const raw = Buffer.from(initial.sourceTransaction.rawTransaction, 'base64')
    const transaction = VersionedTransaction.deserialize(raw)
    const expectedSignerAddresses = new Set(
      transaction.message.staticAccountKeys
        .slice(0, transaction.message.header.numRequiredSignatures)
        .map((key) => key.toBase58())
    )
    if (!expectedSignerAddresses.has(initial.sourceAddress)) {
      throw new Error('Persisted Mayan transaction omits the source signer')
    }
    const txHash = assertSignedMayanSolanaTransaction(
      transaction,
      expectedSignerAddresses
    )
    if (
      txHash !== initial.sourceTransaction.txHash ||
      transaction.message.recentBlockhash !== initial.sourceTransaction.blockhash ||
      this.#commitmentFromOperation(initial, transaction.message) !==
        initial.preparedCommitment
    ) {
      throw new Error('Persisted Mayan Solana transaction is invalid')
    }
    const currentStatus = await connection.getSignatureStatus(txHash, {
      searchTransactionHistory: true
    })
    if (currentStatus.value?.err) {
      const failed: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'failed',
        statusMessage: `Mayan source failed: ${JSON.stringify(currentStatus.value.err)}`,
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#settlementTracker.persist(failed)
      return failed
    }
    if (
      currentStatus.value?.confirmationStatus === 'confirmed' ||
      currentStatus.value?.confirmationStatus === 'finalized'
    ) {
      const settling: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'settling',
        sourceBlockNumber: currentStatus.value.slot,
        statusMessage: 'Source confirmed; Mayan settlement is in progress',
        updatedAt: new Date().toISOString()
      }
      await this.#settlementTracker.persist(settling)
      return this.#settlementTracker.track(settling).catch(() => settling)
    }
    const blockHeight = await connection.getBlockHeight('confirmed')
    if (
      initial.sourceTransaction.lastValidBlockHeight === undefined ||
      blockHeight > initial.sourceTransaction.lastValidBlockHeight
    ) {
      const failed: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'failed',
        statusMessage: 'Signed Mayan source transaction expired before broadcast',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#settlementTracker.persist(failed)
      return failed
    }
    try {
      const submitted = await connection.sendRawTransaction(raw, {
        preflightCommitment: 'confirmed',
        skipPreflight: false,
        maxRetries: 3
      })
      if (submitted !== txHash) {
        throw new Error('Solana RPC returned the wrong Mayan signature')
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
      statusMessage: 'Mayan source transaction submitted',
      updatedAt: new Date().toISOString()
    }
    await this.#settlementTracker.persist(submitted)
    return submitted
  }

  #commitmentFromOperation(
    operation: UnifiedCrossChainSwapOperation,
    message: VersionedMessage
  ): string {
    return calculateMayanSolanaPreparedCommitment({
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
      if (['completed', 'refunded', 'failed'].includes(operation.status)) {
        continue
      }
      try {
        if (
          operation.status === 'settling' ||
          operation.status === 'refund-pending'
        ) {
          await this.#settlementTracker.track(operation)
        } else {
          await this.#submitOrReconcile(connection, operation)
        }
      } catch {
        // Durable signed bytes remain available for the next recovery poll.
      }
    }
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [quoteId, quote] of this.#quotes) {
      if (Date.parse(quote.publicQuote.expiresAt) <= now) {
        wipeSolanaSigners(quote.built.signers)
        this.#quotes.delete(quoteId)
      }
    }
  }
}

export function createMayanAutomaticSolanaRouteAdapters(
  transport: NetworkTransport,
  store: PublicStateStore,
  transactionService?: TransactionService
): readonly MayanAutomaticSolanaRouteAdapter[] {
  return SOLANA_POLICIES.map(
    (policy) =>
      new MayanAutomaticSolanaRouteAdapter(
        policy,
        transport,
        store,
        transactionService
      )
  )
}
