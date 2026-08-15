import { createHash, randomUUID } from 'node:crypto'

import type { Chain } from '@chainlink/ccip-sdk/dist/chain.js'
import {
  formatUnits,
  getAddress,
  Transaction,
  Wallet,
  ZeroAddress,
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
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { deriveEvmPrivateKey } from '../wallet/derivation'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import {
  planExactErc20Authorization,
  signEvmCrossChainBatch,
  submitSignedEvmCrossChainOperation
} from './crossChainEvmTransactions'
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
  calculateChainlinkCcipCommitment,
  inspectChainlinkCcipTopology,
  quoteChainlinkCcipTokenFee,
  validateChainlinkCcipEvmTransactions,
  type ChainlinkCcipTopology
} from './chainlinkCcipValidation'
import { getDirectEvmSwapRuntime } from './directEvmSwapServices'
import type { WormholeAutomaticAsset } from './wormholeAutomaticConfig'

const QUOTE_TTL_MS = 60_000
const SOURCE_GAS_FALLBACK = 850_000n

interface InternalChainlinkCcipQuote {
  readonly publicQuote: SwapQuote
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutAtomic: bigint
  readonly nativeFee: bigint
  readonly sourceTransaction: TransactionRequest
  readonly sourceGasLimit: bigint
}

function pairKey(
  source: WormholeAutomaticAsset,
  destination: WormholeAutomaticAsset
): string {
  return `${source.optionId}->${destination.optionId}`
}

function rate(amountIn: bigint, amountOut: bigint): string {
  return formatUnits((amountOut * 10n ** 18n) / amountIn, 18)
}

function estimatedDuration(
  sourceNetworkId: Exclude<ChainlinkCcipNetworkId, 'solana'>
): { readonly minimum: number; readonly maximum: number } {
  return sourceNetworkId === 'ethereum'
    ? { minimum: 120, maximum: 1_200 }
    : { minimum: 45, maximum: 900 }
}

function explorerUrl(
  networkId: Exclude<ChainlinkCcipNetworkId, 'solana'>,
  hash: string
): string {
  return `${EVM_NETWORKS[networkId].explorerUrl}/tx/${hash}`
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
    feeToken: ZeroAddress,
    extraArgs: { gasLimit: 0n, allowOutOfOrderExecution: true },
    ...(input.fee !== undefined ? { fee: input.fee } : {})
  } as const
}

async function withDestinationChain<T>(
  transport: NetworkTransport,
  destination: WormholeAutomaticAsset,
  operation: (chain: Chain) => Promise<T>
): Promise<T> {
  if (destination.networkId === 'solana') {
    return operation(
      createChainlinkCcipSolanaChain(
        createSolanaConnection(transport, 'solana'),
        transport
      )
    )
  }
  const networkId = destination.networkId as Exclude<
    ChainlinkCcipNetworkId,
    'solana'
  >
  return withEvmProvider(EVM_NETWORKS[networkId], transport, (provider) =>
    operation(createChainlinkCcipEvmChain(provider, networkId, transport))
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

export class ChainlinkCcipEvmRouteAdapter
  implements CrossChainRouteAdapter
{
  readonly providerId = 'chainlink-ccip' as const
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<ChainlinkCcipNetworkId>
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #settlement: ChainlinkCcipSettlementTracker
  readonly #quotes = new Map<string, InternalChainlinkCcipQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    _evmTransactions: EvmTransactionCoordinator
  ) {
    this.#transport = transport
    this.#store = store
    this.#settlement = new ChainlinkCcipSettlementTracker(transport, store)
    const sourceOptions = new Set(
      CHAINLINK_CCIP_ASSETS.filter((asset) => asset.networkId !== 'solana').map(
        (asset) => asset.optionId
      )
    )
    const pairs = new Set<string>()
    const networks = new Set<ChainlinkCcipNetworkId>()
    for (const source of CHAINLINK_CCIP_ASSETS) {
      if (!sourceOptions.has(source.optionId)) continue
      for (const destination of CHAINLINK_CCIP_ASSETS) {
        if (source.networkId === destination.networkId) continue
        const key = pairKey(source, destination)
        if (!CHAINLINK_CCIP_PAIRS.has(key)) continue
        pairs.add(key)
        networks.add(source.networkId as ChainlinkCcipNetworkId)
        networks.add(destination.networkId as ChainlinkCcipNetworkId)
      }
    }
    this.supportedPairs = Object.freeze(pairs)
    this.supportedNetworkIds = Object.freeze(networks)
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const sourceAsset = getChainlinkCcipAsset(request.fromAssetOptionId)
    const destinationAsset = getChainlinkCcipAsset(request.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      sourceAsset.networkId === 'solana' ||
      !this.supportedPairs.has(pairKey(sourceAsset, destinationAsset)) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('Chainlink CCIP does not support this exact route')
    }
    const sourceNetworkId = sourceAsset.networkId as Exclude<
      ChainlinkCcipNetworkId,
      'solana'
    >
    const sourceAddress = profile.evmAddress
    const destinationAddress =
      destinationAsset.networkId === 'solana'
        ? profile.solanaAddress
        : profile.evmAddress
    const amountInAtomic = parseDecimalUnits(request.amount, sourceAsset.decimals)
    if (amountInAtomic <= 0n) throw new Error('CCIP amount must be positive')

    return withEvmProvider(
      EVM_NETWORKS[sourceNetworkId],
      this.#transport,
      async (provider) => {
        const sourceChain = createChainlinkCcipEvmChain(
          provider,
          sourceNetworkId,
          this.#transport
        )
        return withDestinationChain(
          this.#transport,
          destinationAsset,
          async (destinationChain) => {
            const topology = await inspectChainlinkCcipTopology({
              source: sourceChain,
              destination: destinationChain,
              sourceAsset,
              destinationAsset,
              amountInAtomic,
              amountOutMinimumAtomic: amountInAtomic
            })
            const tokenFee = await quoteChainlinkCcipTokenFee({
              transport: this.#transport,
              sourceAsset,
              destinationAsset,
              topology,
              amountInAtomic
            })
            if (tokenFee.feeAtomic >= amountInAtomic) {
              throw new Error('CCIP token fee consumes the transfer')
            }
            const amountOutAtomic = amountInAtomic - tokenFee.feeAtomic
            const destinationNetwork = getChainlinkCcipNetwork(
              destinationAsset.networkId
            )!
            const message = ccipMessage({
              destinationAddress,
              sourceAsset,
              amountInAtomic
            })
            const nativeFee = await sourceChain.getFee({
              router: getChainlinkCcipNetwork(sourceNetworkId)!.router,
              destChainSelector: destinationNetwork.chainSelector,
              message
            })
            if (nativeFee <= 0n) throw new Error('CCIP returned an invalid fee')
            const unsigned = await sourceChain.generateUnsignedSendMessage({
              sender: sourceAddress,
              router: getChainlinkCcipNetwork(sourceNetworkId)!.router,
              destChainSelector: destinationNetwork.chainSelector,
              message: ccipMessage({
                destinationAddress,
                sourceAsset,
                amountInAtomic,
                fee: nativeFee
              }),
              approveMax: false
            })
            const sourceTransaction = validateChainlinkCcipEvmTransactions({
              sourceAsset,
              destinationAsset,
              sourceAddress,
              destinationAddress,
              amountInAtomic,
              nativeFee,
              transactions: unsigned.transactions
            })
            const authorization = await planExactErc20Authorization(provider, {
              tokenAddress: sourceAsset.token,
              owner: sourceAddress,
              spender: getChainlinkCcipNetwork(sourceNetworkId)!.router,
              desiredAllowance: amountInAtomic
            })
            const [sourceGas, feeData, blockNumber] = await Promise.all([
              estimateSourceGas(provider, sourceAddress, sourceTransaction),
              provider.getFeeData(),
              provider.getBlockNumber()
            ])
            const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice
            const totalGas = sourceGas.gas + authorization.totalGasLimit
            const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
            const commitment = calculateChainlinkCcipCommitment({
              sourceAsset,
              destinationAsset,
              sourceAddress,
              destinationAddress,
              amountInAtomic,
              amountOutMinimumAtomic: amountOutAtomic,
              nativeFee,
              transaction: sourceTransaction,
              quoteDeadline: expiresAt
            })
            const runtime = getDirectEvmSwapRuntime(sourceNetworkId)
            const id = randomUUID()
            const publicQuote: SwapQuote = {
              id,
              providerId: this.providerId,
              networkId: sourceNetworkId,
              destinationNetworkId: destinationAsset.networkId,
              executionKind: 'cross-chain',
              crossChainRoute: {
                protocol: 'chainlink-ccip',
                label: 'Chainlink CCIP',
                destinationAssetForm: 'issuer-native',
                automaticCompletion: true,
                trustModel: 'don-attested'
              },
              chainId: runtime.chainId,
              fromAssetOptionId: sourceAsset.optionId,
              toAssetOptionId: destinationAsset.optionId,
              amountIn: formatUnits(amountInAtomic, sourceAsset.decimals),
              amountOut: formatUnits(amountOutAtomic, destinationAsset.decimals),
              amountOutMinimum: formatUnits(
                amountOutAtomic,
                destinationAsset.decimals
              ),
              rate: rate(amountInAtomic, amountOutAtomic),
              route: [],
              effectiveSlippageBasisPoints: 0,
              autoSuggestedSlippageBasisPoints: 0,
              providerFeeBasisPoints: tokenFee.feeBasisPoints,
              priceImpactBasisPoints: tokenFee.feeBasisPoints,
              preparedCommitment: commitment,
              executionProtection: runtime.executionProtection,
              freshnessProtection: {
                mode: 'minimum-output-and-cancellation',
                label: 'Exact token route plus pre-broadcast expiry',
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
                networkFeeNative: gasPrice
                  ? formatUnits(totalGas * gasPrice, 18)
                  : undefined,
                protocolFeeNative: formatUnits(nativeFee, 18),
                totalGasLimit: totalGas.toString(),
                totalFeeNative: gasPrice
                  ? formatUnits(totalGas * gasPrice + nativeFee, 18)
                  : undefined,
                feeEstimateComplete:
                  !sourceGas.fallback &&
                  runtime.network.fees.previewCoverage === 'maximum-total',
                ...(sourceGas.fallback
                  ? {
                      feeWarning:
                        'CCIP source gas uses a conservative cap until exact approval confirms'
                    }
                  : {}),
                nativeSymbol: runtime.nativeSymbol
              },
              estimatedDurationSeconds: estimatedDuration(sourceNetworkId),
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
              amountOutAtomic,
              nativeFee,
              sourceTransaction,
              sourceGasLimit: sourceGas.gas
            })
            return structuredClone(publicQuote)
          }
        )
      }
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
        throw new Error('The CCIP quote belongs to a different wallet')
      }
      const sourceNetworkId = internal.sourceAsset.networkId as Exclude<
        ChainlinkCcipNetworkId,
        'solana'
      >
      const runtime = getDirectEvmSwapRuntime(sourceNetworkId)
      let durable = false
      return this.#withExecutionProviders(
        runtime,
        async (publicProvider, privateProvider) => {
          const sourceChain = createChainlinkCcipEvmChain(
            publicProvider,
            sourceNetworkId,
            this.#transport
          )
          let topology!: ChainlinkCcipTopology
          await withDestinationChain(
            this.#transport,
            internal.destinationAsset,
            async (destinationChain) => {
              topology = await inspectChainlinkCcipTopology({
                source: sourceChain,
                destination: destinationChain,
                sourceAsset: internal.sourceAsset,
                destinationAsset: internal.destinationAsset,
                amountInAtomic: internal.amountInAtomic,
                amountOutMinimumAtomic: internal.amountOutAtomic
              })
            }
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
          const currentNativeFee = await sourceChain.getFee({
            router: getChainlinkCcipNetwork(sourceNetworkId)!.router,
            destChainSelector: getChainlinkCcipNetwork(
              internal.destinationAsset.networkId
            )!.chainSelector,
            message: ccipMessage({
              destinationAddress: internal.destinationAddress,
              sourceAsset: internal.sourceAsset,
              amountInAtomic: internal.amountInAtomic
            })
          })
          if (currentNativeFee !== internal.nativeFee) {
            throw new Error('The CCIP network fee changed; request a fresh quote')
          }
          validateChainlinkCcipEvmTransactions({
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            amountInAtomic: internal.amountInAtomic,
            nativeFee: internal.nativeFee,
            transactions: [internal.sourceTransaction]
          })
          const commitment = calculateChainlinkCcipCommitment({
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            amountInAtomic: internal.amountInAtomic,
            amountOutMinimumAtomic: internal.amountOutAtomic,
            nativeFee: internal.nativeFee,
            transaction: internal.sourceTransaction,
            quoteDeadline: internal.publicQuote.expiresAt
          })
          if (commitment !== internal.publicQuote.preparedCommitment) {
            throw new Error('The CCIP source changed after review')
          }
          const authorization = await planExactErc20Authorization(
            publicProvider,
            {
              tokenAddress: internal.sourceAsset.token,
              owner: internal.sourceAddress,
              spender: getChainlinkCcipNetwork(sourceNetworkId)!.router,
              desiredAllowance: internal.amountInAtomic
            }
          )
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
            protocol: 'chainlink-ccip',
            status: 'source-signed',
            sourceNetworkId,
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
              kind: 'ccip-message',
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
          const next =
            submitted.status === 'source-confirmed'
              ? ({
                  ...submitted,
                  status: 'settling' as const,
                  statusMessage:
                    'Source confirmed; Chainlink CCIP delivery is in progress',
                  updatedAt: new Date().toISOString()
                } satisfies UnifiedCrossChainSwapOperation)
              : submitted
          if (next !== submitted) await this.#settlement.persist(next)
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
              sourceNetworkId,
              reconciled.sourceTransaction.txHash
            ),
            ...(reconciled.sourceBlockNumber !== undefined
              ? { blockNumber: reconciled.sourceBlockNumber }
              : {}),
            ...(reconciled.destinationTxHash
              ? {
                  destinationTxHash: reconciled.destinationTxHash,
                  destinationExplorerUrl:
                    reconciled.destinationExplorerUrl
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
        },
        () => !durable
      )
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

  #validatePersistedSource(
    transaction: Transaction,
    operation: UnifiedCrossChainSwapOperation
  ): void {
    const sourceAsset = getChainlinkCcipAsset(operation.fromAssetOptionId)
    const destinationAsset = getChainlinkCcipAsset(operation.toAssetOptionId)
    if (!sourceAsset || !destinationAsset || sourceAsset.networkId === 'solana') {
      throw new Error('Persisted CCIP operation names an unknown EVM route')
    }
    validateChainlinkCcipEvmTransactions({
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      amountInAtomic: BigInt(operation.amountInAtomic),
      nativeFee: transaction.value,
      transactions: [
        {
          from: transaction.from,
          to: transaction.to,
          data: transaction.data,
          value: transaction.value
        }
      ]
    })
    const commitment = calculateChainlinkCcipCommitment({
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      amountInAtomic: BigInt(operation.amountInAtomic),
      amountOutMinimumAtomic: BigInt(operation.amountOutMinimumAtomic),
      nativeFee: transaction.value,
      transaction,
      quoteDeadline: operation.quoteDeadline
    })
    if (commitment !== operation.preparedCommitment) {
      throw new Error('Persisted CCIP source differs from its commitment')
    }
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (await this.#store.getCrossChainOperations(profile.id)).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        operation.sourceTransaction.format === 'evm-raw-hex'
    )
    for (const initial of operations) {
      if (['completed', 'refunded', 'failed'].includes(initial.status)) continue
      try {
        const sourceAsset = getChainlinkCcipAsset(initial.fromAssetOptionId)
        if (!sourceAsset || sourceAsset.networkId === 'solana') continue
        const runtime = getDirectEvmSwapRuntime(sourceAsset.networkId)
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
                this.#validatePersistedSource(transaction, initial)
            }),
          () => false
        )
        if (current.status === 'source-confirmed') {
          current = {
            ...current,
            status: 'settling',
            statusMessage:
              'Source confirmed; Chainlink CCIP delivery is in progress',
            updatedAt: new Date().toISOString()
          }
          await this.#settlement.persist(current)
        }
        if (current.status === 'settling') await this.#settlement.track(current)
      } catch {
        // Signed bytes and CCIP message locator remain durable for retry.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalChainlinkCcipQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      getAddress(quote.sourceAddress) !== getAddress(profile.evmAddress) ||
      (quote.destinationAsset.networkId === 'solana'
        ? quote.destinationAddress !== profile.solanaAddress
        : getAddress(quote.destinationAddress) !== getAddress(profile.evmAddress))
    ) {
      throw new Error('The Chainlink CCIP quote expired; request a fresh quote')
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
