import { createHash, randomUUID } from 'node:crypto'

import { amount, contracts, getExecutorTokenBridgeDestinationAddresses, serializeLayout, toChainId } from '@wormhole-foundation/sdk-base'
import {
  executorTokenBridgeRoute,
  type Quote
} from '@wormhole-foundation/sdk-connect/routes'
import {
  canonicalAddress,
  relayInstructionsLayout,
  signedQuoteLayout,
  toUniversal
} from '@wormhole-foundation/sdk-definitions'
import {
  formatUnits,
  getAddress,
  getBytes,
  hexlify,
  Interface,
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
import { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import { withEvmProvider } from '../wallet/evmRpc'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  planExactErc20Authorization,
  signEvmCrossChainBatch,
  submitSignedEvmCrossChainOperation
} from './crossChainEvmTransactions'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { getDirectEvmSwapRuntime } from './directEvmSwapServices'
import {
  getWormholeAutomaticAsset,
  isWormholeAutomaticEvmNetwork,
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

const QUOTE_TTL_MS = 90_000
const DEADLINE_SAFETY_MS = 15_000
const MAX_EXECUTOR_NATIVE_OVERHEAD = 10n ** 17n

const WTT_ROUTE = executorTokenBridgeRoute()
type WttRoute = InstanceType<typeof WTT_ROUTE>
export type WttProtocolQuote = Extract<
  Awaited<ReturnType<WttRoute['quote']>>,
  { success: true }
>
type WttQuote = WttProtocolQuote

const WTT_RELAYER = new Interface([
  'function transferTokensWithRelay(address tokenBridgeRelayer,address token,uint256 amount,uint16 targetChain,bytes32 targetRecipient,uint32 nonce,bytes32 dstTransferRecipient,bytes32 dstExecutionAddress,uint256 executionAmount,address refundAddr,bytes signedQuoteBytes,bytes relayInstructions,(uint256 transferTokenFee,uint256 nativeTokenFee,address payee) feeArgs) payable returns (uint64)',
  'function wrapAndTransferEthWithRelay(address tokenBridgeRelayer,uint256 amount,uint16 targetChain,bytes32 targetRecipient,uint32 nonce,bytes32 dstTransferRecipient,bytes32 dstExecutionAddress,uint256 executionAmount,address refundAddr,bytes signedQuoteBytes,bytes relayInstructions,(uint256 transferTokenFee,uint256 nativeTokenFee,address payee) feeArgs) payable returns (uint64)'
])
const ERC20_APPROVAL = new Interface([
  'function approve(address spender,uint256 amount) returns (bool)'
])

const supportedWttChains = new Set(WTT_ROUTE.supportedChains('Mainnet'))

interface InternalWttQuote {
  readonly publicQuote: SwapQuote
  readonly protocolQuote: WttQuote
  readonly sourceAsset: WormholeAutomaticAsset & { readonly networkId: Exclude<WormholeAutomaticAsset['networkId'], 'solana'> }
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly sourceTransaction: TransactionRequest
  readonly approvalSpender?: string
}

function normalizedToken(value: string): string {
  return /^0x[a-fA-F0-9]{40}$/u.test(value)
    ? value.toLowerCase()
    : value
}

function exactToken(left: { chain: string; address: unknown }, right: { chain: string; address: unknown }): boolean {
  return (
    left.chain === right.chain &&
    normalizedToken(canonicalAddress(left as never)) ===
      normalizedToken(canonicalAddress(right as never))
  )
}

function bytes32For(chain: WormholeAutomaticAsset['chain'], address: string): string {
  return hexlify(toUniversal(chain, address).toUint8Array()).toLowerCase()
}

function canonicalTransaction(transaction: TransactionRequest): {
  readonly to: string
  readonly data: string
  readonly value: string
} {
  if (!transaction.to) throw new Error('WTT source transaction has no target')
  const data = String(transaction.data ?? '0x')
  if (!/^0x(?:[a-fA-F0-9]{2})*$/u.test(data)) {
    throw new Error('WTT source transaction has invalid calldata')
  }
  return {
    to: getAddress(String(transaction.to)),
    data: data.toLowerCase(),
    value: BigInt(transaction.value ?? 0).toString()
  }
}

export function calculateWttPreparedCommitment(input: {
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: string
  readonly amountOutMinimumAtomic: string
  readonly quoteDeadline: string
  readonly transaction: TransactionRequest
}): string {
  const canonical = JSON.stringify({
    provider: 'wormhole-wtt',
    protocol: 'wormhole-wtt-executor',
    sourceNetworkId: input.sourceAsset.networkId,
    destinationNetworkId: input.destinationAsset.networkId,
    sourceAddress: input.sourceAddress.toLowerCase(),
    destinationAddress: input.destinationAddress,
    fromAssetOptionId: input.sourceAsset.optionId,
    toAssetOptionId: input.destinationAsset.optionId,
    amountInAtomic: input.amountInAtomic,
    amountOutMinimumAtomic: input.amountOutMinimumAtomic,
    quoteDeadline: input.quoteDeadline,
    transaction: canonicalTransaction(input.transaction)
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

function wttDeployments(
  source: WormholeAutomaticAsset,
  destination: WormholeAutomaticAsset
): {
  readonly sourceRelayer: string
  readonly sourceRelayerWithReferrer: string
  readonly destinationRelayer: string
} {
  const sourceDeployment = contracts.executorTokenBridge.get(
    'Mainnet',
    source.chain
  )
  const destinationDeployment = contracts.executorTokenBridge.get(
    'Mainnet',
    destination.chain
  )
  if (
    !sourceDeployment?.relayer ||
    !('relayerWithReferrer' in sourceDeployment) ||
    !sourceDeployment.relayerWithReferrer ||
    !destinationDeployment?.relayer
  ) {
    throw new Error('WTT Executor deployment is unavailable for this route')
  }
  return {
    sourceRelayer: sourceDeployment.relayer,
    sourceRelayerWithReferrer: getAddress(
      sourceDeployment.relayerWithReferrer
    ),
    destinationRelayer: destinationDeployment.relayer
  }
}

function assertZeroReferrerFee(value: unknown): void {
  const fee = value as {
    transferTokenFee?: bigint
    nativeTokenFee?: bigint
    payee?: string
  }
  if (
    BigInt(fee.transferTokenFee ?? -1n) !== 0n ||
    BigInt(fee.nativeTokenFee ?? -1n) !== 0n ||
    getAddress(String(fee.payee)) !== ZeroAddress
  ) {
    throw new Error('WTT returned an unexpected referrer fee')
  }
}

export function validateWttEvmSourceTransaction(input: {
  readonly transaction: TransactionRequest
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly protocolQuote?: WttQuote
}): { readonly approvalSpender: string } {
  if (
    !isWormholeAutomaticEvmNetwork(input.sourceAsset.networkId) ||
    input.sourceAsset.chain === 'Solana'
  ) {
    throw new Error('WTT EVM validator received a non-EVM source')
  }
  const deployments = wttDeployments(input.sourceAsset, input.destinationAsset)
  const transaction = canonicalTransaction(input.transaction)
  if (
    transaction.to.toLowerCase() !==
      deployments.sourceRelayerWithReferrer.toLowerCase()
  ) {
    throw new Error('WTT source targets an unpinned relayer')
  }
  const parsed = WTT_RELAYER.parseTransaction({
    data: transaction.data,
    value: BigInt(transaction.value)
  })
  if (!parsed) throw new Error('WTT source calldata is not recognized')
  const tokenRoute = parsed.name === 'transferTokensWithRelay'
  const nativeRoute = parsed.name === 'wrapAndTransferEthWithRelay'
  if ((!input.sourceAsset.native && !tokenRoute) || (input.sourceAsset.native && !nativeRoute)) {
    throw new Error('WTT source uses the wrong native/token method')
  }
  const offset = tokenRoute ? 0 : -1
  if (
    getAddress(String(parsed.args[0])) !==
      getAddress(deployments.sourceRelayer) ||
    (tokenRoute &&
      getAddress(String(parsed.args[1])) !== getAddress(input.sourceAsset.token)) ||
    BigInt(parsed.args[tokenRoute ? 2 : 1]) !== input.amountInAtomic ||
    Number(parsed.args[tokenRoute ? 3 : 2]) !==
      toChainId(input.destinationAsset.chain) ||
    String(parsed.args[tokenRoute ? 4 : 3]).toLowerCase() !==
      bytes32For(input.destinationAsset.chain, input.destinationAddress) ||
    Number(parsed.args[tokenRoute ? 5 : 4]) !== 0 ||
    getAddress(String(parsed.args[tokenRoute ? 9 : 8])) !==
      getAddress(input.sourceAddress)
  ) {
    throw new Error('WTT source intent does not match the reviewed route')
  }
  const destinationAddresses = getExecutorTokenBridgeDestinationAddresses(
    'Mainnet',
    input.destinationAsset.chain,
    deployments.destinationRelayer
  )
  if (
    String(parsed.args[6 + offset]).toLowerCase() !==
      bytes32For(
        input.destinationAsset.chain,
        destinationAddresses.dstTransferRecipient
      ) ||
    String(parsed.args[7 + offset]).toLowerCase() !==
      bytes32For(
        input.destinationAsset.chain,
        destinationAddresses.dstExecutionAddress
      )
  ) {
    throw new Error('WTT source names the wrong destination executor')
  }
  assertZeroReferrerFee(parsed.args[12 + offset])
  if (input.protocolQuote) {
    const details = input.protocolQuote.details
    if (!details?.executorQuote) {
      throw new Error('WTT quote omitted executor details')
    }
    const executorQuote = details.executorQuote
    const signed = executorQuote.signedQuote.quote
    const relayRequests = executorQuote.relayInstructions.requests
    if (
      signed.srcChain !== toChainId(input.sourceAsset.chain) ||
      signed.dstChain !== toChainId(input.destinationAsset.chain) ||
      signed.expiryTime.getTime() !== input.protocolQuote.expires?.getTime() ||
      relayRequests.length !== 1 ||
      relayRequests[0].request.type !== 'GasInstruction' ||
      relayRequests[0].request.msgValue !== 0n ||
      BigInt(parsed.args[8 + offset]) !== executorQuote.estimatedCost ||
      String(parsed.args[10 + offset]).toLowerCase() !==
        hexlify(
          serializeLayout(signedQuoteLayout, executorQuote.signedQuote)
        ).toLowerCase() ||
      String(parsed.args[11 + offset]).toLowerCase() !==
        hexlify(
          serializeLayout(
            relayInstructionsLayout,
            executorQuote.relayInstructions
          )
        ).toLowerCase()
    ) {
      throw new Error('WTT source does not match the signed executor quote')
    }
    const expectedValue = executorQuote.estimatedCost +
      (input.sourceAsset.native ? input.amountInAtomic : 0n)
    const actualValue = BigInt(transaction.value)
    if (
      actualValue < expectedValue ||
      actualValue - expectedValue > MAX_EXECUTOR_NATIVE_OVERHEAD
    ) {
      throw new Error('WTT source forwards an excessive native value')
    }
  }
  return { approvalSpender: deployments.sourceRelayerWithReferrer }
}

function extractEvmTransactions(input: {
  readonly built: Awaited<ReturnType<WttRoute['buildInitiateTransactions']>>
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly protocolQuote: WttQuote
}): { readonly source: TransactionRequest; readonly approvalSpender?: string } {
  const approval = input.built.filter(
    (transaction) => transaction.description.toLowerCase() === 'approve'
  )
  const sources = input.built.filter(
    (transaction) => transaction.description.toLowerCase() !== 'approve'
  )
  if (approval.length > 1 || sources.length !== 1) {
    throw new Error('WTT SDK built an unexpected EVM transaction batch')
  }
  const source = sources[0].transaction as TransactionRequest
  const { approvalSpender } = validateWttEvmSourceTransaction({
    transaction: source,
    sourceAsset: input.sourceAsset,
    destinationAsset: input.destinationAsset,
    sourceAddress: input.sourceAddress,
    destinationAddress: input.destinationAddress,
    amountInAtomic: input.amountInAtomic,
    protocolQuote: input.protocolQuote
  })
  if (approval.length === 1) {
    const transaction = approval[0].transaction as TransactionRequest
    if (!transaction.to || getAddress(String(transaction.to)) !== getAddress(input.sourceAsset.token)) {
      throw new Error('WTT SDK approval targets the wrong token')
    }
    const parsed = ERC20_APPROVAL.parseTransaction({
      data: String(transaction.data ?? '0x'),
      value: transaction.value ?? 0
    })
    if (
      !parsed ||
      parsed.name !== 'approve' ||
      getAddress(String(parsed.args.spender)) !== approvalSpender ||
      BigInt(parsed.args.amount) !== input.amountInAtomic
    ) {
      throw new Error('WTT SDK approval is not exact')
    }
  }
  return {
    source,
    ...(input.sourceAsset.native ? {} : { approvalSpender })
  }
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

export class WormholeWttEvmRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId = 'wormhole-wtt' as const
  readonly supportedPairs = wormholeWttExactPairs({
    source: (asset) =>
      isWormholeAutomaticEvmNetwork(asset.networkId) &&
      supportedWttChains.has(asset.chain),
    destination: (asset) => supportedWttChains.has(asset.chain),
    pair: (source, destination) => source.symbol === destination.symbol
  })
  readonly supportedNetworkIds = wormholeNetworkSet(this.supportedPairs)
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #settlement: WormholeSettlementTracker
  readonly #quotes = new Map<string, InternalWttQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    _evmTransactions: EvmTransactionCoordinator
  ) {
    this.#transport = transport
    this.#store = store
    this.#settlement = new WormholeSettlementTracker(transport, store)
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    const sourceAsset = getWormholeAutomaticAsset(request.fromAssetOptionId)
    const destinationAsset = getWormholeAutomaticAsset(request.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset ||
      !isWormholeAutomaticEvmNetwork(sourceAsset.networkId) ||
      !this.supportedPairs.has(`${sourceAsset.optionId}->${destinationAsset.optionId}`) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('Wormhole Token Bridge Executor does not support this route')
    }
    const amountInAtomic = parseDecimalUnits(request.amount, sourceAsset.decimals)
    const sourceAddress = wormholeAddressForProfile(profile, sourceAsset.networkId)
    const destinationAddress = wormholeAddressForProfile(
      profile,
      destinationAsset.networkId
    )
    return withBoundWormholeRequest(
      this.#transport,
      profile,
      sourceAsset,
      destinationAsset,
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
        const protocolQuote = await route.quote(
          bound.request,
          validated.params as Parameters<WttRoute['quote']>[1]
        )
        if (!protocolQuote.success) throw protocolQuote.error
        if (
          protocolQuote.warnings?.length ||
          !exactToken(protocolQuote.sourceToken.token, bound.sourceToken) ||
          !exactToken(protocolQuote.destinationToken.token, bound.destinationToken) ||
          amount.units(protocolQuote.sourceToken.amount) !== amountInAtomic ||
          !protocolQuote.expires ||
          !protocolQuote.details?.executorQuote ||
          protocolQuote.details.referrerFee
        ) {
          throw new Error('WTT quote falls outside ARX automatic-route policy')
        }
        const amountOutAtomic = amount.units(protocolQuote.destinationToken.amount)
        if (amountOutAtomic <= 0n) throw new Error('WTT returned no destination amount')
        const built = await route.buildInitiateTransactions(
          bound.request,
          bound.sourceAddress,
          bound.destinationAddress,
          protocolQuote
        )
        const extracted = extractEvmTransactions({
          built,
          sourceAsset,
          destinationAsset,
          sourceAddress,
          destinationAddress,
          amountInAtomic,
          protocolQuote
        })
        const provider = (await bound.request.fromChain.getRpc()) as JsonRpcProvider
        const authorization = extracted.approvalSpender
          ? await planExactErc20Authorization(provider, {
              tokenAddress: sourceAsset.token,
              owner: sourceAddress,
              spender: extracted.approvalSpender,
              desiredAllowance: amountInAtomic
            })
          : {
              approvalRequired: false,
              resetRequired: false,
              currentAllowance: amountInAtomic,
              intents: [],
              totalGasLimit: 0n
            }
        const [sourceGas, feeData, blockNumber] = await Promise.all([
          provider.estimateGas({ from: sourceAddress, ...extracted.source }),
          provider.getFeeData(),
          provider.getBlockNumber()
        ])
        const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice
        const totalGas = sourceGas + authorization.totalGasLimit
        const quoteDeadline = protocolQuote.expires.toISOString()
        const expiresAtMs = Math.min(
          Date.now() + QUOTE_TTL_MS,
          protocolQuote.expires.getTime() - DEADLINE_SAFETY_MS
        )
        if (expiresAtMs <= Date.now()) {
          throw new Error('WTT executor quote expired while ARX was verifying it')
        }
        const commitment = calculateWttPreparedCommitment({
          sourceAsset,
          destinationAsset,
          sourceAddress,
          destinationAddress,
          amountInAtomic: amountInAtomic.toString(),
          amountOutMinimumAtomic: amountOutAtomic.toString(),
          quoteDeadline,
          transaction: extracted.source
        })
        const quoteId = randomUUID()
        const runtime = getDirectEvmSwapRuntime(
          sourceAsset.networkId as Parameters<typeof getDirectEvmSwapRuntime>[0]
        )
        const protocolNative = BigInt(extracted.source.value ?? 0) -
          (sourceAsset.native ? amountInAtomic : 0n)
        const etaSeconds = Math.max(
          1,
          Math.ceil((protocolQuote.eta ?? 180_000) / 1_000)
        )
        const providerQuoteId = `0x${createHash('sha256')
          .update(
            serializeLayout(
              signedQuoteLayout,
              protocolQuote.details.executorQuote.signedQuote
            )
          )
          .digest('hex')}`
        const publicQuote: SwapQuote = {
          id: quoteId,
          providerId: this.providerId,
          networkId: sourceAsset.networkId,
          destinationNetworkId: destinationAsset.networkId,
          executionKind: 'cross-chain',
          crossChainRoute: {
            protocol: 'wormhole-wtt-executor',
            label: 'Wormhole Token Bridge Executor',
            destinationAssetForm:
              destinationAsset.canonicality === 'issuer-native'
                ? 'issuer-native'
                : 'wormhole-wrapped',
            automaticCompletion: true,
            trustModel: 'guardian-attested'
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
          rate: formatRate(
            amountInAtomic,
            sourceAsset.decimals,
            amountOutAtomic,
            destinationAsset.decimals
          ),
          route: [],
          effectiveSlippageBasisPoints: 0,
          autoSuggestedSlippageBasisPoints: 0,
          providerFeeBasisPoints: 0,
          preparedCommitment: commitment,
          executionProtection: runtime.executionProtection,
          freshnessProtection: {
            mode: 'onchain-deadline',
            label: 'Executor-signed expiry and exact destination asset',
            onchainDeadline: true
          },
          gas: {
            approvalRequired: authorization.approvalRequired,
            resetRequired: authorization.resetRequired,
            currentAllowance: formatUnits(
              authorization.currentAllowance,
              sourceAsset.decimals
            ),
            swapGasLimit: sourceGas.toString(),
            swapFeeNative: gasPrice
              ? formatUnits(sourceGas * gasPrice, 18)
              : undefined,
            networkFeeNative: gasPrice
              ? formatUnits(totalGas * gasPrice, 18)
              : undefined,
            ...(protocolNative > 0n
              ? { protocolFeeNative: formatUnits(protocolNative, 18) }
              : {}),
            totalGasLimit: totalGas.toString(),
            totalFeeNative: gasPrice
              ? formatUnits(totalGas * gasPrice + protocolNative, 18)
              : undefined,
            feeEstimateComplete:
              runtime.network.fees.previewCoverage === 'maximum-total',
            nativeSymbol: runtime.nativeSymbol
          },
          estimatedDurationSeconds: {
            minimum: Math.max(1, Math.floor(etaSeconds / 2)),
            maximum: Math.max(5, etaSeconds * 3)
          },
          blockNumber,
          expiresAt: new Date(expiresAtMs).toISOString()
        }
        this.#quotes.set(quoteId, {
          publicQuote,
          protocolQuote,
          sourceAsset: sourceAsset as InternalWttQuote['sourceAsset'],
          destinationAsset,
          sourceAddress,
          destinationAddress,
          sourceTransaction: extracted.source,
          ...(extracted.approvalSpender
            ? { approvalSpender: extracted.approvalSpender }
            : {})
        })
        Object.defineProperty(publicQuote, '__providerQuoteId', {
          value: providerQuoteId,
          enumerable: false
        })
        return structuredClone(publicQuote)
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
      if (signer.address.toLowerCase() !== internal.sourceAddress.toLowerCase()) {
        throw new Error('The WTT route belongs to a different wallet')
      }
      const runtime = getDirectEvmSwapRuntime(internal.sourceAsset.networkId)
      let durable = false
      return this.#withExecutionProviders(
        runtime,
        async (publicProvider, privateProvider) => {
          const commitment = calculateWttPreparedCommitment({
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            amountInAtomic: parseDecimalUnits(
              internal.publicQuote.amountIn,
              internal.sourceAsset.decimals
            ).toString(),
            amountOutMinimumAtomic: parseDecimalUnits(
              internal.publicQuote.amountOutMinimum,
              internal.destinationAsset.decimals
            ).toString(),
            quoteDeadline: internal.protocolQuote.expires!.toISOString(),
            transaction: internal.sourceTransaction
          })
          if (commitment !== internal.publicQuote.preparedCommitment) {
            throw new Error('The WTT source changed after review; quote again')
          }
          const amountInAtomic = parseDecimalUnits(
            internal.publicQuote.amountIn,
            internal.sourceAsset.decimals
          )
          const authorization = internal.approvalSpender
            ? await planExactErc20Authorization(publicProvider, {
                tokenAddress: internal.sourceAsset.token,
                owner: internal.sourceAddress,
                spender: internal.approvalSpender,
                desiredAllowance: amountInAtomic
              })
            : { intents: [] }
          const signed = await signEvmCrossChainBatch({
            runtime,
            publicProvider,
            privateProvider,
            signer: signer.connect(publicProvider),
            authorizations: authorization.intents,
            sourceTransaction: internal.sourceTransaction,
            sourceExpiresAt: internal.protocolQuote.expires!.toISOString()
          })
          const providerQuoteId = `0x${createHash('sha256')
            .update(
              serializeLayout(
                signedQuoteLayout,
                internal.protocolQuote.details!.executorQuote.signedQuote
              )
            )
            .digest('hex')}`
          const now = new Date().toISOString()
          const operation: UnifiedCrossChainSwapOperation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: 'wormhole-wtt-executor',
            status: 'source-signed',
            sourceNetworkId: internal.sourceAsset.networkId,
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
            providerQuoteId,
            quoteDeadline: internal.protocolQuote.expires!.toISOString(),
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
              kind: 'wormhole-executor',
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
                    'Source confirmed; Wormhole Executor delivery is in progress',
                  updatedAt: new Date().toISOString()
                } satisfies UnifiedCrossChainSwapOperation)
              : submitted
          if (next !== submitted) await this.#settlement.persist(next)
          if (next.status === 'settling') {
            await this.#settlement.track(next).catch(() => next)
          }
          return {
            txHash: next.sourceTransaction.txHash,
            status:
              next.status === 'source-confirmed' || next.status === 'settling'
                ? 'confirmed'
                : 'submitted',
            explorerUrl: wormholeTransactionExplorerUrl(
              internal.sourceAsset.networkId,
              next.sourceTransaction.txHash
            ),
            ...(next.sourceBlockNumber !== undefined
              ? { blockNumber: next.sourceBlockNumber }
              : {}),
            ...(next.authorizationTransactions.find((entry) => entry.kind === 'reset')
              ? {
                  resetTxHash: next.authorizationTransactions.find(
                    (entry) => entry.kind === 'reset'
                  )!.txHash
                }
              : {}),
            ...(next.authorizationTransactions.find((entry) => entry.kind === 'approval')
              ? {
                  approvalTxHash: next.authorizationTransactions.find(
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
    return this.#settlement.history(profile, this.providerId)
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
    const sourceAsset = getWormholeAutomaticAsset(operation.fromAssetOptionId)
    const destinationAsset = getWormholeAutomaticAsset(operation.toAssetOptionId)
    if (!sourceAsset || !destinationAsset) {
      throw new Error('Persisted WTT operation names an unknown asset')
    }
    validateWttEvmSourceTransaction({
      transaction: {
        to: transaction.to,
        data: transaction.data,
        value: transaction.value,
        chainId: transaction.chainId,
        from: transaction.from
      },
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      amountInAtomic: BigInt(operation.amountInAtomic)
    })
    const commitment = calculateWttPreparedCommitment({
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      amountInAtomic: operation.amountInAtomic,
      amountOutMinimumAtomic: operation.amountOutMinimumAtomic,
      quoteDeadline: operation.quoteDeadline,
      transaction
    })
    if (commitment !== operation.preparedCommitment) {
      throw new Error('Persisted WTT source does not match its commitment')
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
        if (!isWormholeAutomaticEvmNetwork(initial.sourceNetworkId as never)) {
          continue
        }
        const runtime = getDirectEvmSwapRuntime(initial.sourceNetworkId as never)
        let current = await this.#withExecutionProviders(
          runtime,
          async (publicProvider, privateProvider) =>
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
        if (current.status === 'source-submitted') {
          const receipt = await withEvmProvider(
            runtime.network,
            this.#transport,
            (provider) =>
              provider.getTransactionReceipt(current.sourceTransaction.txHash)
          )
          if (receipt) {
            current = {
              ...current,
              status: receipt.status === 1 ? 'settling' : 'failed',
              sourceBlockNumber: receipt.blockNumber,
              statusMessage:
                receipt.status === 1
                  ? 'Source confirmed; Wormhole Executor delivery is in progress'
                  : 'The WTT source transaction reverted',
              updatedAt: new Date().toISOString(),
              ...(receipt.status === 1
                ? {}
                : { completedAt: new Date().toISOString() })
            }
            await this.#settlement.persist(current)
          }
        } else if (current.status === 'source-confirmed') {
          current = {
            ...current,
            status: 'settling',
            statusMessage:
              'Source confirmed; Wormhole Executor delivery is in progress',
            updatedAt: new Date().toISOString()
          }
          await this.#settlement.persist(current)
        }
        if (current.status === 'settling') await this.#settlement.track(current)
      } catch {
        // Signed bytes and operation identity remain durable for the next poll.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalWttQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      quote.sourceAddress.toLowerCase() !== profile.evmAddress.toLowerCase() ||
      quote.destinationAddress !==
        wormholeAddressForProfile(profile, quote.destinationAsset.networkId)
    ) {
      throw new Error('The WTT quote expired; request a fresh quote')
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
