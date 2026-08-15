import { createHash, randomUUID } from 'node:crypto'

import type { Chain } from '@chainlink/ccip-sdk/dist/chain.js'
import {
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type Connection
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
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import {
  CHAINLINK_CCIP_ASSETS,
  CHAINLINK_CCIP_PAIRS,
  getChainlinkCcipAsset,
  getChainlinkCcipNetwork,
  type ChainlinkCcipNetworkId
} from './chainlinkCcipConfig'
import {
  createChainlinkCcipEvmChain,
  createChainlinkCcipSolanaChain
} from './chainlinkCcipRuntime'
import { ChainlinkCcipSettlementTracker } from './chainlinkCcipSettlementTracker'
import {
  prepareExactChainlinkCcipSolanaInstructions,
  validateChainlinkCcipSolanaTransaction
} from './chainlinkCcipSolanaTransaction'
import {
  inspectChainlinkCcipTopology,
  quoteChainlinkCcipTokenFee,
  type ChainlinkCcipTopology
} from './chainlinkCcipValidation'
import {
  assertSignedCrossChainSolanaTransaction,
  calculateCrossChainSolanaPreparedCommitment
} from './mayanSolanaTransaction'
import type { WormholeAutomaticAsset } from './wormholeAutomaticConfig'

const QUOTE_TTL_MS = 60_000
const SOLANA_CHAIN_ID = 101

interface InternalChainlinkCcipSolanaQuote {
  readonly publicQuote: SwapQuote
  readonly sourceAsset: WormholeAutomaticAsset & { readonly networkId: 'solana' }
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutAtomic: bigint
  readonly nativeFeeLamports: bigint
  readonly providerQuoteId: string
  readonly transaction: VersionedTransaction
  readonly lastValidBlockHeight: number
}

function pairKey(
  source: WormholeAutomaticAsset,
  destination: WormholeAutomaticAsset
): string {
  return `${source.optionId}->${destination.optionId}`
}

function exactRpcInteger(value: number | null, label: string): bigint {
  if (value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Solana RPC returned an invalid ${label}`)
  }
  return BigInt(value)
}

function rate(amountIn: bigint, amountOut: bigint): string {
  return formatUnits((amountOut * 10n ** 18n) / amountIn, 18)
}

function ccipMessage(input: {
  readonly destinationAddress: string
  readonly sourceAsset: WormholeAutomaticAsset
  readonly amountInAtomic: bigint
  readonly fee?: bigint
}) {
  return {
    receiver: input.destinationAddress,
    data: '0x',
    tokenAmounts: [
      { token: input.sourceAsset.token, amount: input.amountInAtomic }
    ],
    extraArgs: { gasLimit: 0n, allowOutOfOrderExecution: true },
    ...(input.fee !== undefined ? { fee: input.fee } : {})
  } as const
}

function executionProtection(): NonNullable<SwapQuote['executionProtection']> {
  return {
    mode: 'public-mempool',
    label: 'Solana public RPC · no MEV relay',
    failClosed: false
  }
}

async function withDestinationChain<T>(
  transport: NetworkTransport,
  destination: WormholeAutomaticAsset,
  operation: (chain: Chain) => Promise<T>
): Promise<T> {
  if (destination.networkId === 'solana') {
    throw new Error('CCIP Solana source requires an EVM destination')
  }
  const networkId = destination.networkId as Exclude<
    ChainlinkCcipNetworkId,
    'solana'
  >
  return withEvmProvider(EVM_NETWORKS[networkId], transport, (provider) =>
    operation(createChainlinkCcipEvmChain(provider, networkId, transport))
  )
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

export class ChainlinkCcipSolanaRouteAdapter
  implements CrossChainRouteAdapter
{
  readonly providerId = 'chainlink-ccip' as const
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<ChainlinkCcipNetworkId>
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #settlement: ChainlinkCcipSettlementTracker
  readonly #quotes = new Map<string, InternalChainlinkCcipSolanaQuote>()

  constructor(transport: NetworkTransport, store: PublicStateStore) {
    this.#transport = transport
    this.#store = store
    this.#settlement = new ChainlinkCcipSettlementTracker(transport, store)
    const source = getChainlinkCcipAsset('usdc-solana')!
    const pairs = new Set<string>()
    const networks = new Set<ChainlinkCcipNetworkId>(['solana'])
    for (const destination of CHAINLINK_CCIP_ASSETS) {
      if (destination.networkId === 'solana') continue
      const key = pairKey(source, destination)
      if (!CHAINLINK_CCIP_PAIRS.has(key)) continue
      pairs.add(key)
      networks.add(destination.networkId as ChainlinkCcipNetworkId)
    }
    this.supportedPairs = Object.freeze(pairs)
    this.supportedNetworkIds = Object.freeze(networks)
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const source = getChainlinkCcipAsset(request.fromAssetOptionId)
    const destination = getChainlinkCcipAsset(request.toAssetOptionId)
    if (
      !source ||
      !destination ||
      source.networkId !== 'solana' ||
      destination.networkId === 'solana' ||
      !this.supportedPairs.has(pairKey(source, destination)) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('Chainlink CCIP does not support this Solana source route')
    }
    const sourceAsset = source as InternalChainlinkCcipSolanaQuote['sourceAsset']
    const amountInAtomic = parseDecimalUnits(request.amount, source.decimals)
    if (amountInAtomic <= 0n) throw new Error('CCIP amount must be positive')
    const sourceAddress = profile.solanaAddress
    const destinationAddress = profile.evmAddress
    const connection = createSolanaConnection(this.#transport, 'solana')
    const sourceChain = createChainlinkCcipSolanaChain(
      connection,
      this.#transport
    )
    return withDestinationChain(
      this.#transport,
      destination,
      async (destinationChain) => {
        const topology = await inspectChainlinkCcipTopology({
          source: sourceChain,
          destination: destinationChain,
          sourceAsset,
          destinationAsset: destination,
          amountInAtomic,
          amountOutMinimumAtomic: amountInAtomic
        })
        const tokenFee = await quoteChainlinkCcipTokenFee({
          transport: this.#transport,
          sourceAsset,
          destinationAsset: destination,
          topology,
          amountInAtomic
        })
        if (tokenFee.feeAtomic >= amountInAtomic) {
          throw new Error('CCIP token fee consumes the transfer')
        }
        const amountOutAtomic = amountInAtomic - tokenFee.feeAtomic
        const destinationNetwork = getChainlinkCcipNetwork(
          destination.networkId
        )!
        const nativeFeeLamports = await sourceChain.getFee({
          router: getChainlinkCcipNetwork('solana')!.router,
          destChainSelector: destinationNetwork.chainSelector,
          message: ccipMessage({
            destinationAddress,
            sourceAsset,
            amountInAtomic
          })
        })
        if (nativeFeeLamports <= 0n) {
          throw new Error('CCIP returned an invalid Solana fee')
        }
        const unsigned = await sourceChain.generateUnsignedSendMessage({
          sender: sourceAddress,
          router: getChainlinkCcipNetwork('solana')!.router,
          destChainSelector: destinationNetwork.chainSelector,
          message: ccipMessage({
            destinationAddress,
            sourceAsset,
            amountInAtomic,
            fee: nativeFeeLamports
          }),
          approveMax: false
        })
        const exact = prepareExactChainlinkCcipSolanaInstructions({
          unsigned,
          sourceAsset,
          sourceAddress,
          amountInAtomic
        })
        const latest = await connection.getLatestBlockhash('confirmed')
        const transaction = new VersionedTransaction(
          new TransactionMessage({
            payerKey: new PublicKey(sourceAddress),
            recentBlockhash: latest.blockhash,
            instructions: [...exact.instructions]
          }).compileToV0Message([...exact.lookupTables])
        )
        const validated = await validateChainlinkCcipSolanaTransaction({
          connection,
          transaction,
          sourceAsset,
          destinationAsset: destination,
          sourceAddress,
          destinationAddress,
          amountInAtomic,
          topology
        })
        const providerQuoteId = `0x${createHash('sha256')
          .update(validated.providerQuoteId)
          .update(nativeFeeLamports.toString())
          .digest('hex')}`
        const networkFeeLamports = exactRpcInteger(
          (await connection.getFeeForMessage(transaction.message, 'confirmed'))
            .value,
          'network fee estimate'
        )
        const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
        const preparedCommitment = calculateCrossChainSolanaPreparedCommitment({
          providerId: this.providerId,
          protocol: 'chainlink-ccip',
          sourceNetworkId: 'solana',
          destinationNetworkId: destination.networkId,
          sourceAddress,
          destinationAddress,
          fromAssetOptionId: sourceAsset.optionId,
          toAssetOptionId: destination.optionId,
          amountInAtomic: amountInAtomic.toString(),
          amountOutMinimumAtomic: amountOutAtomic.toString(),
          quoteDeadline: expiresAt,
          providerQuoteId,
          message: transaction.message
        })
        const id = randomUUID()
        const totalFee = networkFeeLamports + nativeFeeLamports
        const publicQuote: SwapQuote = {
          id,
          providerId: this.providerId,
          networkId: 'solana',
          destinationNetworkId: destination.networkId,
          executionKind: 'cross-chain',
          crossChainRoute: {
            protocol: 'chainlink-ccip',
            label: 'Chainlink CCIP',
            destinationAssetForm: 'issuer-native',
            automaticCompletion: true,
            trustModel: 'don-attested'
          },
          chainId: SOLANA_CHAIN_ID,
          fromAssetOptionId: sourceAsset.optionId,
          toAssetOptionId: destination.optionId,
          amountIn: formatUnits(amountInAtomic, sourceAsset.decimals),
          amountOut: formatUnits(amountOutAtomic, destination.decimals),
          amountOutMinimum: formatUnits(amountOutAtomic, destination.decimals),
          rate: rate(amountInAtomic, amountOutAtomic),
          route: [],
          effectiveSlippageBasisPoints: 0,
          autoSuggestedSlippageBasisPoints: 0,
          providerFeeBasisPoints: tokenFee.feeBasisPoints,
          priceImpactBasisPoints: tokenFee.feeBasisPoints,
          preparedCommitment,
          executionProtection: executionProtection(),
          freshnessProtection: {
            mode: 'minimum-output-and-cancellation',
            label: 'Exact token route, fee recheck, and blockhash expiry',
            onchainDeadline: true
          },
          gas: {
            approvalRequired: false,
            resetRequired: false,
            currentAllowance: formatUnits(amountInAtomic, sourceAsset.decimals),
            networkFeeNative: formatUnits(networkFeeLamports, 9),
            swapFeeNative: formatUnits(networkFeeLamports, 9),
            protocolFeeNative: formatUnits(nativeFeeLamports, 9),
            totalFeeNative: formatUnits(totalFee, 9),
            feeEstimateComplete: true,
            nativeSymbol: 'SOL'
          },
          estimatedDurationSeconds: { minimum: 45, maximum: 900 },
          blockNumber: await connection.getSlot('confirmed'),
          expiresAt
        }
        this.#quotes.set(id, {
          publicQuote,
          sourceAsset,
          destinationAsset: destination,
          sourceAddress,
          destinationAddress,
          amountInAtomic,
          amountOutAtomic,
          nativeFeeLamports,
          providerQuoteId,
          transaction,
          lastValidBlockHeight: latest.lastValidBlockHeight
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
        const validity = await connection.isBlockhashValid(
          internal.transaction.message.recentBlockhash,
          { commitment: 'confirmed' }
        )
        if (!validity.value) {
          throw new Error('CCIP Solana blockhash expired; request a fresh quote')
        }
        const topology = await this.#inspectTopology(
          connection,
          internal.sourceAsset,
          internal.destinationAsset,
          internal.amountInAtomic,
          internal.amountOutAtomic
        )
        const currentTokenFee = await quoteChainlinkCcipTokenFee({
          transport: this.#transport,
          sourceAsset: internal.sourceAsset,
          destinationAsset: internal.destinationAsset,
          topology,
          amountInAtomic: internal.amountInAtomic
        })
        if (
          internal.amountInAtomic - currentTokenFee.feeAtomic <
          internal.amountOutAtomic
        ) {
          throw new Error('The CCIP token fee changed; request a fresh quote')
        }
        const sourceChain = createChainlinkCcipSolanaChain(
          connection,
          this.#transport
        )
        const currentNativeFee = await sourceChain.getFee({
          router: getChainlinkCcipNetwork('solana')!.router,
          destChainSelector: getChainlinkCcipNetwork(
            internal.destinationAsset.networkId
          )!.chainSelector,
          message: ccipMessage({
            destinationAddress: internal.destinationAddress,
            sourceAsset: internal.sourceAsset,
            amountInAtomic: internal.amountInAtomic
          })
        })
        if (currentNativeFee !== internal.nativeFeeLamports) {
          throw new Error('The CCIP network fee changed; request a fresh quote')
        }
        await validateChainlinkCcipSolanaTransaction({
          connection,
          transaction: internal.transaction,
          sourceAsset: internal.sourceAsset,
          destinationAsset: internal.destinationAsset,
          sourceAddress: internal.sourceAddress,
          destinationAddress: internal.destinationAddress,
          amountInAtomic: internal.amountInAtomic,
          topology
        })
        const commitment = this.#commitment(internal, internal.transaction)
        if (commitment !== internal.publicQuote.preparedCommitment) {
          throw new Error('CCIP Solana transaction changed after review')
        }
        internal.transaction.sign([wallet])
        const txHash = assertSignedCrossChainSolanaTransaction(
          internal.transaction,
          new Set([wallet.publicKey.toBase58()])
        )
        const simulation = await connection.simulateTransaction(
          internal.transaction,
          {
            commitment: 'confirmed',
            sigVerify: true,
            replaceRecentBlockhash: false
          }
        )
        if (simulation.value.err) {
          throw new Error(
            `CCIP Solana simulation failed: ${JSON.stringify(simulation.value.err)}`
          )
        }
        const raw = Buffer.from(internal.transaction.serialize())
        const now = new Date().toISOString()
        const operation: UnifiedCrossChainSwapOperation = {
          version: 2,
          id: quoteId,
          profileId: profile.id,
          providerId: this.providerId,
          protocol: 'chainlink-ccip',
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
          amountOutMinimumAtomic: internal.amountOutAtomic.toString(),
          providerQuoteId: internal.providerQuoteId,
          quoteDeadline: internal.publicQuote.expiresAt,
          preparedCommitment: commitment,
          authorizationTransactions: [],
          sourceTransaction: {
            format: 'solana-base64',
            txHash,
            rawTransaction: raw.toString('base64'),
            blockhash: internal.transaction.message.recentBlockhash,
            lastValidBlockHeight: internal.lastValidBlockHeight,
            expiresAt: internal.publicQuote.expiresAt
          },
          recovery: {
            kind: 'ccip-message',
            primaryId: txHash
          },
          statusMessage:
            simulation.value.unitsConsumed === undefined
              ? 'Signed Chainlink CCIP source transaction is ready'
              : `Chainlink CCIP source simulated in ${simulation.value.unitsConsumed} compute units`,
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
          explorerUrl: `https://solscan.io/tx/${encodeURIComponent(txHash)}`,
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
        seed.fill(0)
      }
    })
  }

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await this.#recoverOperations(profile)
    return this.#settlement.history(profile)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #inspectTopology(
    connection: Connection,
    sourceAsset: InternalChainlinkCcipSolanaQuote['sourceAsset'],
    destinationAsset: WormholeAutomaticAsset,
    amountInAtomic: bigint,
    amountOutMinimumAtomic: bigint
  ): Promise<ChainlinkCcipTopology> {
    const sourceChain = createChainlinkCcipSolanaChain(
      connection,
      this.#transport
    )
    return withDestinationChain(
      this.#transport,
      destinationAsset,
      (destinationChain) =>
        inspectChainlinkCcipTopology({
          source: sourceChain,
          destination: destinationChain,
          sourceAsset,
          destinationAsset,
          amountInAtomic,
          amountOutMinimumAtomic
        })
    )
  }

  #commitment(
    internal: InternalChainlinkCcipSolanaQuote,
    transaction: VersionedTransaction
  ): string {
    return calculateCrossChainSolanaPreparedCommitment({
      providerId: this.providerId,
      protocol: 'chainlink-ccip',
      sourceNetworkId: 'solana',
      destinationNetworkId: internal.destinationAsset.networkId,
      sourceAddress: internal.sourceAddress,
      destinationAddress: internal.destinationAddress,
      fromAssetOptionId: internal.sourceAsset.optionId,
      toAssetOptionId: internal.destinationAsset.optionId,
      amountInAtomic: internal.amountInAtomic.toString(),
      amountOutMinimumAtomic: internal.amountOutAtomic.toString(),
      quoteDeadline: internal.publicQuote.expiresAt,
      providerQuoteId: internal.providerQuoteId,
      message: transaction.message
    })
  }

  #commitmentFromOperation(
    operation: UnifiedCrossChainSwapOperation,
    transaction: VersionedTransaction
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
      message: transaction.message
    })
  }

  async #submitOrReconcile(
    connection: Connection,
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    const raw = Buffer.from(initial.sourceTransaction.rawTransaction, 'base64')
    const transaction = VersionedTransaction.deserialize(raw)
    const sourceAsset = getChainlinkCcipAsset(initial.fromAssetOptionId)
    const destinationAsset = getChainlinkCcipAsset(initial.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      sourceAsset.networkId !== 'solana' ||
      destinationAsset.networkId === 'solana' ||
      initial.protocol !== 'chainlink-ccip' ||
      initial.sourceTransaction.format !== 'solana-base64'
    ) {
      throw new Error('Persisted CCIP Solana route is invalid')
    }
    const signerKeys = transaction.message.staticAccountKeys.slice(
      0,
      transaction.message.header.numRequiredSignatures
    )
    if (
      signerKeys.length !== 1 ||
      signerKeys[0].toBase58() !== initial.sourceAddress
    ) {
      throw new Error('Persisted CCIP Solana transaction has unexpected signers')
    }
    const txHash = assertSignedCrossChainSolanaTransaction(
      transaction,
      new Set([initial.sourceAddress])
    )
    const topology = await this.#inspectTopology(
      connection,
      sourceAsset as InternalChainlinkCcipSolanaQuote['sourceAsset'],
      destinationAsset,
      BigInt(initial.amountInAtomic),
      BigInt(initial.amountOutMinimumAtomic)
    )
    await validateChainlinkCcipSolanaTransaction({
      connection,
      transaction,
      sourceAsset,
      destinationAsset,
      sourceAddress: initial.sourceAddress,
      destinationAddress: initial.destinationAddress,
      amountInAtomic: BigInt(initial.amountInAtomic),
      topology
    })
    if (
      txHash !== initial.sourceTransaction.txHash ||
      transaction.message.recentBlockhash !== initial.sourceTransaction.blockhash ||
      this.#commitmentFromOperation(initial, transaction) !==
        initial.preparedCommitment
    ) {
      throw new Error('Persisted CCIP Solana transaction is invalid')
    }
    const status = await connection.getSignatureStatus(txHash, {
      searchTransactionHistory: true
    })
    if (status.value?.err) {
      const failed: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'failed',
        statusMessage: `Chainlink CCIP source failed: ${JSON.stringify(status.value.err)}`,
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
          'Source confirmed; Chainlink CCIP delivery is in progress',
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
        statusMessage: 'Signed CCIP Solana transaction expired before broadcast',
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
        throw new Error('Solana RPC returned the wrong CCIP signature')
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
      statusMessage: 'Chainlink CCIP source transaction submitted',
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
        if (operation.status === 'settling') {
          await this.#settlement.track(operation)
        } else {
          await this.#submitOrReconcile(connection, operation)
        }
      } catch {
        // Signed bytes and CCIP message locator remain durable for retry.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalChainlinkCcipSolanaQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      quote.sourceAddress !== profile.solanaAddress
    ) {
      throw new Error('The CCIP Solana quote expired; request a fresh quote')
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
