import { createHash, randomUUID } from 'node:crypto'

import { amount, toChainId } from '@wormhole-foundation/sdk-base'
import {
  PorticoBridge,
  Wormhole,
  canonicalAddress,
  resolveWrappedToken,
  type TokenId
} from '@wormhole-foundation/sdk-connect'
import { AutomaticPorticoRoute } from '@wormhole-foundation/sdk-connect/routes'
import {
  formatUnits,
  getAddress,
  getBytes,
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
  WalletPublicProfile,
  WalletNetworkId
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
import { getEvmSwapAsset } from './evmSwapConfig'
import {
  getWormholeAutomaticAsset,
  isWormholeAutomaticEvmNetwork,
  wormholeAddressForProfile,
  type WormholeAutomaticAsset
} from './wormholeAutomaticConfig'
import {
  withBoundWormholeRequest,
  type BoundWormholeRequest
} from './wormholeSdkRuntime'
import {
  wormholeTransactionExplorerUrl
} from './wormholeSettlementTracker'
import {
  wormholePorticoAddress,
  wormholePorticoGroupForAsset,
  wormholePorticoLabel,
  wormholePorticoProtocolId,
  wormholePorticoProviderId,
  type WormholePorticoGroup
} from './wormholePorticoConfig'
import { WormholePorticoSettlementTracker } from './wormholePorticoSettlementTracker'

const QUOTE_TTL_MS = 90_000
const DEADLINE_SAFETY_MS = 15_000
const PORTICO_FEE_TIER = 100
const SOURCE_GAS_FALLBACK = 1_000_000n

type PorticoRoute = AutomaticPorticoRoute<'Mainnet'>
type PorticoQuote = Extract<
  Awaited<ReturnType<PorticoRoute['quote']>>,
  { success: true }
>

const PORTICO = new Interface([
  'function start((bytes32,address,address,address,address,address,uint256,uint256,uint256,uint256)) returns (address,uint16,uint64)'
])
const ERC20_APPROVAL = new Interface([
  'function approve(address spender,uint256 amount) returns (bool)'
])

interface InternalPorticoQuote {
  readonly publicQuote: SwapQuote
  readonly protocolQuote: PorticoQuote
  readonly sourceAsset: WormholeAutomaticAsset & {
    readonly networkId: Exclude<WormholeAutomaticAsset['networkId'], 'solana'>
  }
  readonly destinationAsset: WormholeAutomaticAsset & {
    readonly networkId: Exclude<WormholeAutomaticAsset['networkId'], 'solana'>
  }
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly sourceTransaction: TransactionRequest
  readonly sourceGasLimit: bigint
  readonly approvalSpender?: string
}

function normalizedToken(value: string): string {
  return /^0x[a-fA-F0-9]{40}$/u.test(value)
    ? value.toLowerCase()
    : value
}

function exactToken(
  left: { chain: string; address: unknown },
  right: { chain: string; address: unknown }
): boolean {
  return (
    left.chain === right.chain &&
    normalizedToken(canonicalAddress(left as never)) ===
      normalizedToken(canonicalAddress(right as never))
  )
}

function resolvedPorticoToken(
  chain: BoundWormholeRequest['request']['fromChain'],
  token: TokenId
): TokenId {
  // Portico's official route normalizes the native sentinel to wrapped native
  // before discovery and quoting, then encodes wrap/unwrap flags in the source
  // transaction. Compare against that exact normalized identity rather than
  // incorrectly comparing WETH to the SDK's `native` sentinel.
  return resolveWrappedToken(chain.network, chain.chain, token)[1]
}

function canonicalTransaction(transaction: TransactionRequest): {
  readonly to: string
  readonly data: string
  readonly value: string
} {
  if (!transaction.to) throw new Error('Portico source transaction has no target')
  const data = String(transaction.data ?? '0x')
  if (!/^0x(?:[a-fA-F0-9]{2})*$/u.test(data)) {
    throw new Error('Portico source transaction has invalid calldata')
  }
  return {
    to: getAddress(String(transaction.to)),
    data: data.toLowerCase(),
    value: BigInt(transaction.value ?? 0).toString()
  }
}

export function calculatePorticoPreparedCommitment(input: {
  readonly group: WormholePorticoGroup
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
    provider: wormholePorticoProviderId(input.group),
    protocol: wormholePorticoProtocolId(input.group),
    sourceNetworkId: input.sourceAsset.networkId,
    destinationNetworkId: input.destinationAsset.networkId,
    sourceAddress: input.sourceAddress.toLowerCase(),
    destinationAddress: input.destinationAddress.toLowerCase(),
    fromAssetOptionId: input.sourceAsset.optionId,
    toAssetOptionId: input.destinationAsset.optionId,
    amountInAtomic: input.amountInAtomic,
    amountOutMinimumAtomic: input.amountOutMinimumAtomic,
    quoteDeadline: input.quoteDeadline,
    transaction: canonicalTransaction(input.transaction)
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

function tokenAddress(token: TokenId): string {
  return getAddress(canonicalAddress(token))
}

export function validatePorticoEvmSourceTransaction(input: {
  readonly group: WormholePorticoGroup
  readonly transaction: TransactionRequest
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly protocolQuote?: PorticoQuote
  readonly expectedMessageFee?: bigint
}): { readonly approvalSpender: string } {
  if (
    !isWormholeAutomaticEvmNetwork(input.sourceAsset.networkId) ||
    !isWormholeAutomaticEvmNetwork(input.destinationAsset.networkId) ||
    wormholePorticoGroupForAsset(input.sourceAsset) !== input.group ||
    wormholePorticoGroupForAsset(input.destinationAsset) !== input.group
  ) {
    throw new Error('Portico validator received an unsupported token group')
  }
  const sourceEvmAsset = getEvmSwapAsset(input.sourceAsset.optionId)
  const destinationEvmAsset = getEvmSwapAsset(input.destinationAsset.optionId)
  if (!sourceEvmAsset || !destinationEvmAsset) {
    throw new Error('Portico validator could not resolve the selected EVM assets')
  }
  const sourcePortico = wormholePorticoAddress(
    input.sourceAsset.chain,
    input.group
  )
  const destinationPortico = wormholePorticoAddress(
    input.destinationAsset.chain,
    input.group
  )
  const transaction = canonicalTransaction(input.transaction)
  if (transaction.to.toLowerCase() !== sourcePortico.toLowerCase()) {
    throw new Error('Portico source targets an unpinned contract')
  }
  const parsed = PORTICO.parseTransaction({
    data: transaction.data,
    value: BigInt(transaction.value)
  })
  if (!parsed || parsed.name !== 'start') {
    throw new Error('Portico source calldata is not recognized')
  }
  const params = parsed.args[0]
  const flags = PorticoBridge.deserializeFlagSet(getBytes(String(params[0])))
  if (
    flags.recipientChain !== toChainId(input.destinationAsset.chain) ||
    flags.feeTierStart !== PORTICO_FEE_TIER ||
    flags.feeTierFinish !== PORTICO_FEE_TIER ||
    flags.flags.shouldWrapNative !== input.sourceAsset.native ||
    flags.flags.shouldUnwrapNative !== input.destinationAsset.native ||
    flags.padding.some((byte) => byte !== 0)
  ) {
    throw new Error('Portico bridge flags do not match the reviewed route')
  }
  const minAmountStart = BigInt(params[7])
  const minAmountFinish = BigInt(params[8])
  const relayerFee = BigInt(params[9])
  if (
    getAddress(String(params[1])) !== getAddress(sourceEvmAsset.address) ||
    getAddress(String(params[2])) === ZeroAddress ||
    getAddress(String(params[3])) !== getAddress(destinationEvmAsset.address) ||
    getAddress(String(params[4])) !== getAddress(input.destinationAddress) ||
    getAddress(String(params[5])) !== destinationPortico ||
    BigInt(params[6]) !== input.amountInAtomic ||
    minAmountStart <= 0n ||
    minAmountStart > input.amountInAtomic ||
    minAmountFinish <= relayerFee
  ) {
    throw new Error('Portico source intent does not match the reviewed route')
  }
  if (input.transaction.from) {
    if (getAddress(String(input.transaction.from)) !== getAddress(input.sourceAddress)) {
      throw new Error('Portico source transaction names the wrong sender')
    }
  }
  if (input.protocolQuote) {
    const normalized = input.protocolQuote.params.normalizedParams
    const details = input.protocolQuote.details
    if (!details) throw new Error('Portico quote omitted route details')
    if (
      getAddress(String(params[2])) !==
        tokenAddress(normalized.canonicalSourceToken) ||
      minAmountStart !== details.swapAmounts.minAmountStart ||
      minAmountFinish !== details.swapAmounts.minAmountFinish ||
      relayerFee !== details.relayerFee ||
      minAmountFinish - relayerFee !==
        amount.units(input.protocolQuote.destinationToken.amount)
    ) {
      throw new Error('Portico source differs from the official route quote')
    }
  }
  if (input.expectedMessageFee !== undefined) {
    const expectedValue =
      input.expectedMessageFee +
      (input.sourceAsset.native ? input.amountInAtomic : 0n)
    if (BigInt(transaction.value) !== expectedValue) {
      throw new Error('Portico source forwards the wrong native value')
    }
  }
  return { approvalSpender: sourcePortico }
}

async function buildPorticoTransactions(input: {
  readonly bound: BoundWormholeRequest
  readonly quote: PorticoQuote
}): Promise<readonly { description: string; transaction: unknown }[]> {
  const sourceBridge = await input.bound.request.fromChain.getPorticoBridge()
  const destinationBridge =
    await input.bound.request.toChain.getPorticoBridge()
  const sourceToken = input.bound.request.source.id.address
  const tokenGroup = sourceBridge.getTokenGroup(sourceToken.toString())
  const destinationPortico = destinationBridge.getPorticoAddress(tokenGroup)
  if (!input.quote.details) {
    throw new Error('Portico quote omitted route details')
  }
  const sender = Wormhole.parseAddress(
    input.bound.sourceAddress.chain,
    input.bound.sourceAddress.address.toString()
  )
  const generator = sourceBridge.transfer(
    sender,
    input.bound.destinationAddress,
    sourceToken,
    amount.units(input.quote.params.normalizedParams.amount),
    input.bound.request.destination.id,
    destinationPortico,
    input.quote.details
  )
  const transactions: { description: string; transaction: unknown }[] = []
  for await (const transaction of generator) {
    transactions.push({
      description: transaction.description,
      transaction: transaction.transaction
    })
  }
  return transactions
}

function extractEvmTransactions(input: {
  readonly built: readonly { description: string; transaction: unknown }[]
  readonly group: WormholePorticoGroup
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly protocolQuote: PorticoQuote
  readonly messageFee: bigint
}): { readonly source: TransactionRequest; readonly approvalSpender?: string } {
  const approvals = input.built.filter((transaction) =>
    transaction.description.toLowerCase().includes('approve')
  )
  const sources = input.built.filter(
    (transaction) => !transaction.description.toLowerCase().includes('approve')
  )
  if (approvals.length > 1 || sources.length !== 1) {
    throw new Error('Portico SDK built an unexpected EVM transaction batch')
  }
  const source = sources[0].transaction as TransactionRequest
  const { approvalSpender } = validatePorticoEvmSourceTransaction({
    group: input.group,
    transaction: source,
    sourceAsset: input.sourceAsset,
    destinationAsset: input.destinationAsset,
    sourceAddress: input.sourceAddress,
    destinationAddress: input.destinationAddress,
    amountInAtomic: input.amountInAtomic,
    protocolQuote: input.protocolQuote,
    expectedMessageFee: input.messageFee
  })
  if (approvals.length === 1) {
    const transaction = approvals[0].transaction as TransactionRequest
    if (
      !transaction.to ||
      getAddress(String(transaction.to)) !== getAddress(input.sourceAsset.token)
    ) {
      throw new Error('Portico SDK approval targets the wrong token')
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
      throw new Error('Portico SDK approval is not exact')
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

function routeLossBasisPoints(
  amountIn: bigint,
  inputDecimals: number,
  amountOut: bigint,
  outputDecimals: number
): number {
  const normalizedOut =
    outputDecimals > inputDecimals
      ? amountOut / 10n ** BigInt(outputDecimals - inputDecimals)
      : amountOut * 10n ** BigInt(inputDecimals - outputDecimals)
  if (normalizedOut >= amountIn) return 0
  return Number(((amountIn - normalizedOut) * 10_000n + amountIn - 1n) / amountIn)
}

async function estimateSourceGas(
  provider: JsonRpcProvider,
  sourceAddress: string,
  transaction: TransactionRequest
): Promise<{ readonly gas: bigint; readonly fallback: boolean }> {
  try {
    return {
      gas: await provider.estimateGas({ from: sourceAddress, ...transaction }),
      fallback: false
    }
  } catch {
    // Exact approvals are signed ahead of the source call. Public RPCs cannot
    // estimate transferFrom-dependent calldata against that future state.
    return { gas: SOURCE_GAS_FALLBACK, fallback: true }
  }
}

export class WormholePorticoEvmRouteAdapter
  implements CrossChainRouteAdapter
{
  readonly providerId
  readonly supportedPairs: ReadonlySet<string>
  readonly supportedNetworkIds: ReadonlySet<WalletNetworkId>
  readonly #group: WormholePorticoGroup
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #settlement: WormholePorticoSettlementTracker
  readonly #quotes = new Map<string, InternalPorticoQuote>()

  constructor(
    group: WormholePorticoGroup,
    transport: NetworkTransport,
    store: PublicStateStore,
    _evmTransactions: EvmTransactionCoordinator
  ) {
    this.#group = group
    this.providerId = wormholePorticoProviderId(group)
    // Portico's official relayer quote endpoint currently returns HTTP 503.
    // Manual claim routes are outside ARX policy, so do not advertise it.
    this.supportedPairs = new Set<string>()
    this.supportedNetworkIds = new Set<WalletNetworkId>()
    this.#transport = transport
    this.#store = store
    this.#settlement = new WormholePorticoSettlementTracker(transport, store)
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
      !isWormholeAutomaticEvmNetwork(destinationAsset.networkId) ||
      !this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      ) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error(`${wormholePorticoLabel(this.#group)} does not support this route`)
    }
    const amountInAtomic = parseDecimalUnits(request.amount, sourceAsset.decimals)
    const sourceAddress = wormholeAddressForProfile(
      profile,
      sourceAsset.networkId
    )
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
        const resolvedSourceToken = resolvedPorticoToken(
          bound.request.fromChain,
          bound.sourceToken
        )
        const resolvedDestinationToken = resolvedPorticoToken(
          bound.request.toChain,
          bound.destinationToken
        )
        const destinations =
          await AutomaticPorticoRoute.supportedDestinationTokens(
            bound.sourceToken,
            bound.request.fromChain,
            bound.request.toChain
          )
        if (
          !destinations.some((token) =>
            exactToken(token, resolvedDestinationToken)
          )
        ) {
          throw new Error('Portico would not deliver the selected canonical token')
        }
        const route = new AutomaticPorticoRoute(bound.wh)
        const validated = await route.validate(bound.request, {
          amount: request.amount,
          options: {}
        })
        if (!validated.valid) throw validated.error
        const protocolQuote = await route.quote(
          bound.request,
          validated.params as Parameters<PorticoRoute['quote']>[1]
        )
        if (!protocolQuote.success) throw protocolQuote.error
        if (
          protocolQuote.warnings?.length ||
          !exactToken(protocolQuote.sourceToken.token, resolvedSourceToken) ||
          !exactToken(
            protocolQuote.destinationToken.token,
            resolvedDestinationToken
          ) ||
          amount.units(protocolQuote.sourceToken.amount) !== amountInAtomic ||
          !protocolQuote.expires ||
          !protocolQuote.details ||
          protocolQuote.details.swapAmounts.minAmountFinish <=
            protocolQuote.details.relayerFee
        ) {
          throw new Error('Portico quote falls outside ARX automatic-route policy')
        }
        const amountOutAtomic = amount.units(protocolQuote.destinationToken.amount)
        if (amountOutAtomic <= 0n) {
          throw new Error('Portico returned no destination amount')
        }
        const core = await bound.request.fromChain.getWormholeCore()
        const messageFee = await core.getMessageFee()
        const built = await buildPorticoTransactions({ bound, quote: protocolQuote })
        const extracted = extractEvmTransactions({
          built,
          group: this.#group,
          sourceAsset,
          destinationAsset,
          sourceAddress,
          destinationAddress,
          amountInAtomic,
          protocolQuote,
          messageFee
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
          estimateSourceGas(provider, sourceAddress, extracted.source),
          provider.getFeeData(),
          provider.getBlockNumber()
        ])
        const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice
        const totalGas = sourceGas.gas + authorization.totalGasLimit
        const quoteDeadline = protocolQuote.expires.toISOString()
        const expiresAtMs = Math.min(
          Date.now() + QUOTE_TTL_MS,
          protocolQuote.expires.getTime() - DEADLINE_SAFETY_MS
        )
        if (expiresAtMs <= Date.now()) {
          throw new Error('Portico quote expired while ARX was verifying it')
        }
        const commitment = calculatePorticoPreparedCommitment({
          group: this.#group,
          sourceAsset,
          destinationAsset,
          sourceAddress,
          destinationAddress,
          amountInAtomic: amountInAtomic.toString(),
          amountOutMinimumAtomic: amountOutAtomic.toString(),
          quoteDeadline,
          transaction: extracted.source
        })
        const runtime = getDirectEvmSwapRuntime(
          sourceAsset.networkId as Parameters<
            typeof getDirectEvmSwapRuntime
          >[0]
        )
        const quoteId = randomUUID()
        const routeLossBps = routeLossBasisPoints(
          amountInAtomic,
          sourceAsset.decimals,
          amountOutAtomic,
          destinationAsset.decimals
        )
        const relayerFeeBps = Number(
          (protocolQuote.details.relayerFee * 10_000n +
            protocolQuote.details.swapAmounts.minAmountFinish -
            1n) /
            protocolQuote.details.swapAmounts.minAmountFinish
        )
        const etaSeconds = Math.max(
          1,
          Math.ceil((protocolQuote.eta ?? 180_000) / 1_000)
        )
        const publicQuote: SwapQuote = {
          id: quoteId,
          providerId: this.providerId,
          networkId: sourceAsset.networkId,
          destinationNetworkId: destinationAsset.networkId,
          executionKind: 'cross-chain',
          crossChainRoute: {
            protocol: wormholePorticoProtocolId(this.#group),
            label: wormholePorticoLabel(this.#group),
            destinationAssetForm: destinationAsset.native
              ? 'native'
              : 'issuer-native',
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
          effectiveSlippageBasisPoints: Math.min(routeLossBps, 10_000),
          autoSuggestedSlippageBasisPoints: 30,
          providerFeeBasisPoints: Math.min(relayerFeeBps, 10_000),
          priceImpactBasisPoints: Math.min(routeLossBps, 10_000),
          preparedCommitment: commitment,
          executionProtection: runtime.executionProtection,
          freshnessProtection: {
            mode: 'minimum-output-and-cancellation',
            label: 'On-chain minimum output plus pre-broadcast expiry',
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
            protocolFeeNative: formatUnits(messageFee, 18),
            totalGasLimit: totalGas.toString(),
            totalFeeNative: gasPrice
              ? formatUnits(totalGas * gasPrice + messageFee, 18)
              : undefined,
            feeEstimateComplete:
              !sourceGas.fallback &&
              runtime.network.fees.previewCoverage === 'maximum-total',
            ...(sourceGas.fallback
              ? {
                  feeWarning:
                    'Source gas uses a conservative cap until the exact approval confirms'
                }
              : {}),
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
          sourceAsset: sourceAsset as InternalPorticoQuote['sourceAsset'],
          destinationAsset:
            destinationAsset as InternalPorticoQuote['destinationAsset'],
          sourceAddress,
          destinationAddress,
          sourceTransaction: extracted.source,
          sourceGasLimit: sourceGas.gas,
          ...(extracted.approvalSpender
            ? { approvalSpender: extracted.approvalSpender }
            : {})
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
        throw new Error('The Portico route belongs to a different wallet')
      }
      const runtime = getDirectEvmSwapRuntime(internal.sourceAsset.networkId)
      let durable = false
      return this.#withExecutionProviders(
        runtime,
        async (publicProvider, privateProvider) => {
          const amountInAtomic = parseDecimalUnits(
            internal.publicQuote.amountIn,
            internal.sourceAsset.decimals
          )
          const commitment = calculatePorticoPreparedCommitment({
            group: this.#group,
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            amountInAtomic: amountInAtomic.toString(),
            amountOutMinimumAtomic: parseDecimalUnits(
              internal.publicQuote.amountOutMinimum,
              internal.destinationAsset.decimals
            ).toString(),
            quoteDeadline: internal.protocolQuote.expires!.toISOString(),
            transaction: internal.sourceTransaction
          })
          if (commitment !== internal.publicQuote.preparedCommitment) {
            throw new Error('The Portico source changed after review; quote again')
          }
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
            sourceGasLimit: internal.sourceGasLimit,
            sourceExpiresAt: internal.publicQuote.expiresAt
          })
          const providerQuoteId = `0x${createHash('sha256')
            .update(
              JSON.stringify({
                transaction: canonicalTransaction(internal.sourceTransaction),
                expires: internal.protocolQuote.expires!.toISOString()
              })
            )
            .digest('hex')}`
          const now = new Date().toISOString()
          const operation: UnifiedCrossChainSwapOperation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: wormholePorticoProtocolId(this.#group),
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
              kind: 'wormhole-vaa',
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
                    'Source confirmed; Wormhole Portico delivery is in progress',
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
            ...(next.authorizationTransactions.find(
              (entry) => entry.kind === 'reset'
            )
              ? {
                  resetTxHash: next.authorizationTransactions.find(
                    (entry) => entry.kind === 'reset'
                  )!.txHash
                }
              : {}),
            ...(next.authorizationTransactions.find(
              (entry) => entry.kind === 'approval'
            )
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
      throw new Error('Persisted Portico operation names an unknown asset')
    }
    validatePorticoEvmSourceTransaction({
      group: this.#group,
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
    const commitment = calculatePorticoPreparedCommitment({
      group: this.#group,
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
      throw new Error('Persisted Portico source does not match its commitment')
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
                  ? 'Source confirmed; Wormhole Portico delivery is in progress'
                  : 'The Portico source transaction reverted',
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
              'Source confirmed; Wormhole Portico delivery is in progress',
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
  ): InternalPorticoQuote {
    this.#pruneQuotes()
    const quote = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !quote ||
      Date.parse(quote.publicQuote.expiresAt) <= Date.now() ||
      quote.sourceAddress.toLowerCase() !== profile.evmAddress.toLowerCase() ||
      quote.destinationAddress.toLowerCase() !== profile.evmAddress.toLowerCase()
    ) {
      throw new Error('The Portico quote expired; request a fresh quote')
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
