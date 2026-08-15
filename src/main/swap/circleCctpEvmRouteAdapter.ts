import { createHash, randomUUID } from 'node:crypto'

import {
  amount,
  deserializeLayout,
  toChainId
} from '@wormhole-foundation/sdk-base'
import {
  canonicalAddress,
  relayInstructionsLayout,
  signedQuoteLayout,
  toUniversal
} from '@wormhole-foundation/sdk-definitions'
import {
  formatUnits,
  getAddress,
  hexlify,
  Interface,
  Transaction,
  Wallet,
  ZeroHash,
  type JsonRpcProvider,
  type TransactionRequest
} from 'ethers'

import type {
  CrossChainSwapProtocolId,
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
import { withEvmProvider } from '../wallet/evmRpc'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  CircleV2FinalityThreshold,
  cctpV2FastExecutorRoute,
  cctpV2StandardExecutorRoute,
  circleV2Domains,
  registerArxCctpExecutorPlatforms,
  shimContractsV2
} from './cctpExecutorUpstream'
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
  wormholeCrossChainPairs,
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
const MAX_CCTP_FAST_FEE_BPS = 25
const MAX_CCTP_FEE_BPS = 100
const MAX_EXECUTOR_NATIVE_FEE = 10n ** 17n
const MAX_DESTINATION_GAS_LIMIT = 2_000_000n
const SOURCE_GAS_FALLBACK = 850_000n

const CCTP_DEPOSIT = new Interface([
  'function depositForBurn(uint256 amount,uint16 destinationChain,uint32 destinationDomain,bytes32 mintRecipient,address burnToken,bytes32 destinationCaller,uint256 maxFee,uint32 minFinalityThreshold,(address refundAddress,bytes signedQuote,bytes instructions) executorArgs,(uint256 transferTokenFee,uint256 nativeTokenFee,address payee) feeArgs) payable returns (uint64 nonce)'
])
const ERC20_APPROVAL = new Interface([
  'function approve(address spender,uint256 amount) returns (bool)'
])

const CCTP_STANDARD_CLASS = cctpV2StandardExecutorRoute()
const CCTP_MAINNET_CHAINS = new Set(
  CCTP_STANDARD_CLASS.supportedChains('Mainnet')
)

type CctpRouteClass = ReturnType<typeof cctpV2StandardExecutorRoute>
type CctpRoute = InstanceType<CctpRouteClass>
export type CctpProtocolQuote = Extract<
  Awaited<ReturnType<CctpRoute['quote']>>,
  { success: true }
>
type CctpQuote = CctpProtocolQuote
type CctpProtocol = Extract<
  CrossChainSwapProtocolId,
  'circle-cctp-v2-standard' | 'circle-cctp-v2-fast'
>

interface CctpVariant {
  readonly protocol: CctpProtocol
  readonly label: string
  readonly Route: CctpRouteClass
}

interface CctpEvmCandidate {
  readonly protocol: CctpProtocol
  readonly label: string
  readonly protocolQuote: CctpQuote
  readonly sourceTransaction: TransactionRequest
  readonly approvalSpender: string
  readonly expectedMintRecipient: string
  readonly amountOutAtomic: bigint
  readonly providerFeeBasisPoints: number
  readonly sourceGas: bigint
  readonly sourceGasFallback: boolean
  readonly totalAuthorizationGas: bigint
  readonly approvalRequired: boolean
  readonly resetRequired: boolean
  readonly currentAllowance: bigint
  readonly gasPrice: bigint | null
  readonly blockNumber: number
  readonly providerQuoteId: string
}

interface InternalCctpEvmQuote extends CctpEvmCandidate {
  readonly publicQuote: SwapQuote
  readonly sourceAsset: WormholeAutomaticAsset & {
    readonly networkId: Exclude<WormholeAutomaticAsset['networkId'], 'solana'>
  }
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
}

function normalizedToken(value: string): string {
  return /^0x[a-fA-F0-9]{40}$/u.test(value) ? value.toLowerCase() : value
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

function canonicalTransaction(transaction: TransactionRequest): {
  readonly to: string
  readonly data: string
  readonly value: string
} {
  if (!transaction.to) throw new Error('CCTP source transaction has no target')
  const data = String(transaction.data ?? '0x')
  if (!/^0x(?:[a-fA-F0-9]{2})*$/u.test(data)) {
    throw new Error('CCTP source transaction has invalid calldata')
  }
  return {
    to: getAddress(String(transaction.to)),
    data: data.toLowerCase(),
    value: BigInt(transaction.value ?? 0).toString()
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

function feeBasisPoints(amountIn: bigint, amountOut: bigint): number {
  if (amountOut >= amountIn) return 0
  return Number(
    ((amountIn - amountOut) * 10_000n + amountIn - 1n) / amountIn
  )
}

function cctpIssuerUsdc(asset: WormholeAutomaticAsset): boolean {
  return (
    asset.symbol === 'USDC' &&
    asset.canonicality === 'issuer-native' &&
    !asset.native &&
    CCTP_MAINNET_CHAINS.has(asset.chain)
  )
}

export async function estimateCctpEvmSourceGas(
  provider: Pick<JsonRpcProvider, 'estimateGas'>,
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
    // A quote remains useful before the wallet is funded. The exact execution
    // path re-checks balance, allowance, simulation, and gas before signing.
    return { gas: SOURCE_GAS_FALLBACK, fallback: true }
  }
}

function cctpShim(chain: WormholeAutomaticAsset['chain']): string {
  const deployment = (
    shimContractsV2.Mainnet as Partial<Record<string, string>>
  )[chain]
  if (!deployment) throw new Error(`Circle CCTP v2 is not deployed on ${chain}`)
  return getAddress(deployment)
}

function cctpDomain(chain: WormholeAutomaticAsset['chain']): number {
  const domain = (
    circleV2Domains.Mainnet as Partial<Record<string, number>>
  )[chain]
  if (domain === undefined) {
    throw new Error(`Circle CCTP v2 has no domain for ${chain}`)
  }
  return domain
}

function expectedFinality(protocol: CctpProtocol): number {
  return protocol === 'circle-cctp-v2-fast'
    ? CircleV2FinalityThreshold.CONFIRMED
    : CircleV2FinalityThreshold.FINALIZED
}

function bytes32For(
  chain: WormholeAutomaticAsset['chain'],
  address: string
): string {
  return hexlify(toUniversal(chain, address).toUint8Array()).toLowerCase()
}

function relayPolicy(input: {
  readonly bytes: Uint8Array
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly destinationAddress: string
}): void {
  const decoded = deserializeLayout(relayInstructionsLayout, input.bytes)
  if (decoded.requests.length < 1 || decoded.requests.length > 2) {
    throw new Error('CCTP relay instructions have an unexpected shape')
  }
  const gas = decoded.requests.filter(
    (entry) => entry.request.type === 'GasInstruction'
  )
  const drops = decoded.requests.filter(
    (entry) => entry.request.type === 'GasDropOffInstruction'
  )
  if (gas.length !== 1 || drops.length > 1) {
    throw new Error('CCTP relay instructions contain an unsupported request')
  }
  const gasRequest = gas[0].request
  if (
    gasRequest.type !== 'GasInstruction' ||
    gasRequest.gasLimit <= 0n ||
    gasRequest.gasLimit > MAX_DESTINATION_GAS_LIMIT
  ) {
    throw new Error('CCTP destination gas request exceeds ARX policy')
  }
  const destinationNativeDecimals =
    input.destinationAsset.networkId === 'solana' ? 9 : 18
  const maxMessageValue = 10n ** BigInt(destinationNativeDecimals - 1)
  if (gasRequest.msgValue < 0n || gasRequest.msgValue > maxMessageValue) {
    throw new Error('CCTP destination message value exceeds ARX policy')
  }
  if (drops.length === 1) {
    const drop = drops[0].request
    if (
      drop.type !== 'GasDropOffInstruction' ||
      drop.dropOff !== 0n ||
      !drop.recipient.equals(
        toUniversal(
          input.destinationAsset.chain,
          input.destinationAddress
        )
      )
    ) {
      throw new Error('CCTP included an unrequested native-gas drop-off')
    }
  }
}

export function calculateCctpEvmPreparedCommitment(input: {
  readonly protocol: CctpProtocol
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly expectedMintRecipient: string
  readonly amountInAtomic: string
  readonly amountOutMinimumAtomic: string
  readonly quoteDeadline: string
  readonly transaction: TransactionRequest
}): string {
  const canonical = JSON.stringify({
    provider: 'circle-cctp',
    protocol: input.protocol,
    sourceNetworkId: input.sourceAsset.networkId,
    destinationNetworkId: input.destinationAsset.networkId,
    sourceAddress: input.sourceAddress.toLowerCase(),
    destinationAddress: input.destinationAddress,
    expectedMintRecipient: input.expectedMintRecipient.toLowerCase(),
    fromAssetOptionId: input.sourceAsset.optionId,
    toAssetOptionId: input.destinationAsset.optionId,
    amountInAtomic: input.amountInAtomic,
    amountOutMinimumAtomic: input.amountOutMinimumAtomic,
    quoteDeadline: input.quoteDeadline,
    transaction: canonicalTransaction(input.transaction)
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

export function validateCctpEvmSourceTransaction(input: {
  readonly transaction: TransactionRequest
  readonly protocol: CctpProtocol
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly expectedMintRecipient: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly quoteDeadline: string
  readonly protocolQuote?: CctpQuote
}): { readonly approvalSpender: string; readonly providerQuoteId: string } {
  if (
    !isWormholeAutomaticEvmNetwork(input.sourceAsset.networkId) ||
    !cctpIssuerUsdc(input.sourceAsset) ||
    !cctpIssuerUsdc(input.destinationAsset)
  ) {
    throw new Error('CCTP EVM validator received a non-canonical USDC route')
  }
  const transaction = canonicalTransaction(input.transaction)
  const shim = cctpShim(input.sourceAsset.chain)
  if (transaction.to.toLowerCase() !== shim.toLowerCase()) {
    throw new Error('CCTP source targets an unpinned shim contract')
  }
  const parsed = CCTP_DEPOSIT.parseTransaction({
    data: transaction.data,
    value: BigInt(transaction.value)
  })
  if (!parsed || parsed.name !== 'depositForBurn') {
    throw new Error('CCTP source calldata is not recognized')
  }
  const executorArgs = parsed.args[8] as readonly unknown[]
  const feeArgs = parsed.args[9] as readonly unknown[]
  const signedQuoteBytes = String(executorArgs[1])
  const relayInstructionBytes = String(executorArgs[2])
  const signedQuote = deserializeLayout(
    signedQuoteLayout,
    Buffer.from(signedQuoteBytes.slice(2), 'hex')
  )
  const deadline = new Date(input.quoteDeadline)
  if (!Number.isFinite(deadline.getTime())) {
    throw new Error('CCTP quote has an invalid deadline')
  }
  const expectedMaxFee =
    input.protocol === 'circle-cctp-v2-fast'
      ? input.amountInAtomic - input.amountOutMinimumAtomic
      : 0n
  if (
    input.amountOutMinimumAtomic <= 0n ||
    input.amountOutMinimumAtomic > input.amountInAtomic ||
    feeBasisPoints(input.amountInAtomic, input.amountOutMinimumAtomic) >
      MAX_CCTP_FEE_BPS ||
    BigInt(parsed.args[0]) !== input.amountInAtomic ||
    Number(parsed.args[1]) !== toChainId(input.destinationAsset.chain) ||
    Number(parsed.args[2]) !== cctpDomain(input.destinationAsset.chain) ||
    String(parsed.args[3]).toLowerCase() !==
      input.expectedMintRecipient.toLowerCase() ||
    getAddress(String(parsed.args[4])) !== getAddress(input.sourceAsset.token) ||
    String(parsed.args[5]).toLowerCase() !== ZeroHash.toLowerCase() ||
    BigInt(parsed.args[6]) !== expectedMaxFee ||
    Number(parsed.args[7]) !== expectedFinality(input.protocol) ||
    getAddress(String(executorArgs[0])) !== getAddress(input.sourceAddress) ||
    BigInt(String(feeArgs[0])) !== 0n ||
    BigInt(String(feeArgs[1])) !== 0n ||
    getAddress(String(feeArgs[2])) !== getAddress(input.sourceAddress) ||
    signedQuote.quote.srcChain !== toChainId(input.sourceAsset.chain) ||
    signedQuote.quote.dstChain !== toChainId(input.destinationAsset.chain) ||
    signedQuote.quote.expiryTime.getTime() !== deadline.getTime()
  ) {
    throw new Error('CCTP source intent does not match the reviewed route')
  }
  if (!/^0x(?:[a-fA-F0-9]{2})+$/u.test(relayInstructionBytes)) {
    throw new Error('CCTP relay instruction encoding is invalid')
  }
  relayPolicy({
    bytes: Buffer.from(relayInstructionBytes.slice(2), 'hex'),
    sourceAsset: input.sourceAsset,
    destinationAsset: input.destinationAsset,
    destinationAddress: input.destinationAddress
  })
  const nativeValue = BigInt(transaction.value)
  if (nativeValue < 0n || nativeValue > MAX_EXECUTOR_NATIVE_FEE) {
    throw new Error('CCTP Executor native fee exceeds ARX policy')
  }
  if (input.protocolQuote) {
    const details = input.protocolQuote.details
    if (
      !details ||
      details.transferTokenFee !== 0n ||
      details.nativeTokenFee !== 0n ||
      details.referrer !== undefined ||
      details.remainingAmount !== input.amountInAtomic ||
      details.fastTransferMaxFee !== expectedMaxFee ||
      details.minFinalityThreshold !== expectedFinality(input.protocol) ||
      details.estimatedCost !== nativeValue ||
      details.expiryTime.getTime() !== deadline.getTime() ||
      hexlify(details.signedQuote).toLowerCase() !==
        signedQuoteBytes.toLowerCase() ||
      hexlify(details.relayInstructions).toLowerCase() !==
        relayInstructionBytes.toLowerCase()
    ) {
      throw new Error('CCTP source does not match the signed Executor quote')
    }
  }
  return {
    approvalSpender: shim,
    providerQuoteId: `0x${createHash('sha256')
      .update(Buffer.from(signedQuoteBytes.slice(2), 'hex'))
      .digest('hex')}`
  }
}

function extractCctpEvmTransactions(input: {
  readonly built: Awaited<ReturnType<CctpRoute['buildInitiateTransactions']>>
  readonly protocol: CctpProtocol
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly expectedMintRecipient: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly quoteDeadline: string
  readonly protocolQuote: CctpQuote
}): {
  readonly sourceTransaction: TransactionRequest
  readonly approvalSpender: string
  readonly providerQuoteId: string
} {
  const approvals = input.built.filter((transaction) =>
    transaction.description.toLowerCase().includes('approve')
  )
  const sources = input.built.filter(
    (transaction) => !transaction.description.toLowerCase().includes('approve')
  )
  if (approvals.length > 1 || sources.length !== 1) {
    throw new Error('CCTP SDK built an unexpected EVM transaction batch')
  }
  const sourceTransaction = sources[0].transaction as TransactionRequest
  const validated = validateCctpEvmSourceTransaction({
    transaction: sourceTransaction,
    protocol: input.protocol,
    sourceAsset: input.sourceAsset,
    destinationAsset: input.destinationAsset,
    sourceAddress: input.sourceAddress,
    destinationAddress: input.destinationAddress,
    expectedMintRecipient: input.expectedMintRecipient,
    amountInAtomic: input.amountInAtomic,
    amountOutMinimumAtomic: input.amountOutMinimumAtomic,
    quoteDeadline: input.quoteDeadline,
    protocolQuote: input.protocolQuote
  })
  if (approvals.length === 1) {
    const approval = approvals[0].transaction as TransactionRequest
    if (
      !approval.to ||
      getAddress(String(approval.to)) !== getAddress(input.sourceAsset.token)
    ) {
      throw new Error('CCTP SDK approval targets the wrong token')
    }
    const parsed = ERC20_APPROVAL.parseTransaction({
      data: String(approval.data ?? '0x'),
      value: approval.value ?? 0
    })
    if (
      !parsed ||
      parsed.name !== 'approve' ||
      getAddress(String(parsed.args.spender)) !== validated.approvalSpender ||
      BigInt(parsed.args.amount) !== input.amountInAtomic
    ) {
      throw new Error('CCTP SDK approval is not exact')
    }
  }
  return {
    sourceTransaction,
    ...validated
  }
}

async function expectedMintRecipient(
  bound: BoundWormholeRequest,
  destinationAsset: WormholeAutomaticAsset
): Promise<string> {
  if (destinationAsset.networkId !== 'solana') {
    return bytes32For(destinationAsset.chain, bound.destinationAddress.address.toString())
  }
  const tokenAccount = await bound.request.toChain.getTokenAccount(
    bound.destinationAddress.address,
    toUniversal('Solana', destinationAsset.token)
  )
  return bytes32For('Solana', tokenAccount.address.toString())
}

function selectCandidate(
  candidates: readonly CctpEvmCandidate[]
): CctpEvmCandidate {
  const fast = candidates.find(
    (candidate) => candidate.protocol === 'circle-cctp-v2-fast'
  )
  const standard = candidates.find(
    (candidate) => candidate.protocol === 'circle-cctp-v2-standard'
  )
  if (
    fast &&
    (!standard ||
      (fast.providerFeeBasisPoints <= MAX_CCTP_FAST_FEE_BPS &&
        (fast.protocolQuote.eta ?? Number.MAX_SAFE_INTEGER) * 3 <
          (standard.protocolQuote.eta ?? 0)))
  ) {
    return fast
  }
  return standard ?? fast ?? (() => { throw new Error('CCTP returned no route') })()
}

export class CircleCctpEvmRouteAdapter implements CrossChainRouteAdapter {
  readonly providerId = 'circle-cctp' as const
  // The official Executor capability and signed-quote endpoints are the
  // quote-time authority. Advertise only issuer-native USDC lanes that the
  // pinned CCTP route class supports; an unavailable lane still fails closed.
  readonly supportedPairs = wormholeCrossChainPairs({
    source: (asset) =>
      isWormholeAutomaticEvmNetwork(asset.networkId) && cctpIssuerUsdc(asset),
    destination: cctpIssuerUsdc
  })
  readonly supportedNetworkIds = wormholeNetworkSet(this.supportedPairs)
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #settlement: WormholeSettlementTracker
  readonly #variants: readonly CctpVariant[]
  readonly #quotes = new Map<string, InternalCctpEvmQuote>()

  constructor(transport: NetworkTransport, store: PublicStateStore) {
    this.#transport = transport
    this.#store = store
    this.#settlement = new WormholeSettlementTracker(transport, store)
    registerArxCctpExecutorPlatforms()
    const config = {
      transferTokenFee: 0n,
      nativeTokenFee: 0n,
      executor: {
        getCapabilities: async (network: string) => {
          if (network !== 'Mainnet') {
            throw new Error('ARX CCTP routes are pinned to Mainnet')
          }
          return (await getWormholeSdkRuntime(transport)).getExecutorCapabilities()
        }
      }
    }
    this.#variants = Object.freeze([
      Object.freeze({
        protocol: 'circle-cctp-v2-fast' as const,
        label: 'Circle CCTP v2 Fast',
        Route: cctpV2FastExecutorRoute(config as never)
      }),
      Object.freeze({
        protocol: 'circle-cctp-v2-standard' as const,
        label: 'Circle CCTP v2 Standard',
        Route: cctpV2StandardExecutorRoute(config as never)
      })
    ])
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
      !cctpIssuerUsdc(sourceAsset) ||
      !cctpIssuerUsdc(destinationAsset) ||
      !this.supportedPairs.has(`${sourceAsset.optionId}->${destinationAsset.optionId}`) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('Circle CCTP does not support this route')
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
        const mintRecipient = await expectedMintRecipient(bound, destinationAsset)
        const attempts = await Promise.allSettled(
          this.#variants.map((variant) =>
            this.#quoteVariant({
              variant,
              bound,
              sourceAsset,
              destinationAsset,
              sourceAddress,
              destinationAddress,
              expectedMintRecipient: mintRecipient,
              amountInAtomic,
              amount: request.amount
            })
          )
        )
        const candidates = attempts.flatMap((attempt) =>
          attempt.status === 'fulfilled' ? [attempt.value] : []
        )
        if (candidates.length === 0) {
          const failure = attempts.find(
            (attempt): attempt is PromiseRejectedResult =>
              attempt.status === 'rejected'
          )
          if (failure?.reason instanceof Error) throw failure.reason
          throw new Error('Circle CCTP returned no automatic route')
        }
        const selected = selectCandidate(candidates)
        const expiresAtMs = Math.min(
          Date.now() + QUOTE_TTL_MS,
          selected.protocolQuote.expires!.getTime() - DEADLINE_SAFETY_MS
        )
        if (expiresAtMs <= Date.now()) {
          throw new Error('CCTP quote expired while ARX verified it')
        }
        const quoteDeadline = selected.protocolQuote.expires!.toISOString()
        const commitment = calculateCctpEvmPreparedCommitment({
          protocol: selected.protocol,
          sourceAsset,
          destinationAsset,
          sourceAddress,
          destinationAddress,
          expectedMintRecipient: mintRecipient,
          amountInAtomic: amountInAtomic.toString(),
          amountOutMinimumAtomic: selected.amountOutAtomic.toString(),
          quoteDeadline,
          transaction: selected.sourceTransaction
        })
        const quoteId = randomUUID()
        const runtime = getDirectEvmSwapRuntime(
          sourceAsset.networkId as Exclude<
            WormholeAutomaticAsset['networkId'],
            'solana'
          >
        )
        const totalGas = selected.sourceGas + selected.totalAuthorizationGas
        const protocolNative = BigInt(selected.sourceTransaction.value ?? 0)
        const etaSeconds = Math.max(
          1,
          Math.ceil((selected.protocolQuote.eta ?? 180_000) / 1_000)
        )
        const publicQuote: SwapQuote = {
          id: quoteId,
          providerId: this.providerId,
          networkId: sourceAsset.networkId,
          destinationNetworkId: destinationAsset.networkId,
          executionKind: 'cross-chain',
          crossChainRoute: {
            protocol: selected.protocol,
            label: selected.label,
            destinationAssetForm: 'issuer-native',
            automaticCompletion: true,
            trustModel: 'issuer-attested'
          },
          chainId: runtime.chainId,
          fromAssetOptionId: sourceAsset.optionId,
          toAssetOptionId: destinationAsset.optionId,
          amountIn: formatUnits(amountInAtomic, sourceAsset.decimals),
          amountOut: formatUnits(
            selected.amountOutAtomic,
            destinationAsset.decimals
          ),
          amountOutMinimum: formatUnits(
            selected.amountOutAtomic,
            destinationAsset.decimals
          ),
          rate: formatRate(
            amountInAtomic,
            sourceAsset.decimals,
            selected.amountOutAtomic,
            destinationAsset.decimals
          ),
          route: [],
          effectiveSlippageBasisPoints: 0,
          autoSuggestedSlippageBasisPoints: 0,
          providerFeeBasisPoints: selected.providerFeeBasisPoints,
          preparedCommitment: commitment,
          executionProtection: runtime.executionProtection,
          freshnessProtection: {
            mode: 'onchain-deadline',
            label: 'Circle burn limits plus Executor-signed expiry',
            onchainDeadline: true
          },
          gas: {
            approvalRequired: selected.approvalRequired,
            resetRequired: selected.resetRequired,
            currentAllowance: formatUnits(
              selected.currentAllowance,
              sourceAsset.decimals
            ),
            swapGasLimit: selected.sourceGas.toString(),
            swapFeeNative: selected.gasPrice
              ? formatUnits(selected.sourceGas * selected.gasPrice, 18)
              : undefined,
            networkFeeNative: selected.gasPrice
              ? formatUnits(totalGas * selected.gasPrice, 18)
              : undefined,
            protocolFeeNative: formatUnits(protocolNative, 18),
            totalGasLimit: totalGas.toString(),
            totalFeeNative: selected.gasPrice
              ? formatUnits(totalGas * selected.gasPrice + protocolNative, 18)
              : undefined,
            feeEstimateComplete:
              !selected.sourceGasFallback &&
              runtime.network.fees.previewCoverage === 'maximum-total',
            ...(selected.sourceGasFallback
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
          blockNumber: selected.blockNumber,
          expiresAt: new Date(expiresAtMs).toISOString()
        }
        const internal: InternalCctpEvmQuote = {
          ...selected,
          publicQuote,
          sourceAsset: sourceAsset as InternalCctpEvmQuote['sourceAsset'],
          destinationAsset,
          sourceAddress,
          destinationAddress
        }
        this.#quotes.set(quoteId, internal)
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
        throw new Error('The CCTP route belongs to a different wallet')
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
          const amountOutMinimumAtomic = parseDecimalUnits(
            internal.publicQuote.amountOutMinimum,
            internal.destinationAsset.decimals
          )
          const commitment = calculateCctpEvmPreparedCommitment({
            protocol: internal.protocol,
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            expectedMintRecipient: internal.expectedMintRecipient,
            amountInAtomic: amountInAtomic.toString(),
            amountOutMinimumAtomic: amountOutMinimumAtomic.toString(),
            quoteDeadline: internal.protocolQuote.expires!.toISOString(),
            transaction: internal.sourceTransaction
          })
          if (commitment !== internal.publicQuote.preparedCommitment) {
            throw new Error('The CCTP source changed after review; quote again')
          }
          validateCctpEvmSourceTransaction({
            transaction: internal.sourceTransaction,
            protocol: internal.protocol,
            sourceAsset: internal.sourceAsset,
            destinationAsset: internal.destinationAsset,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            expectedMintRecipient: internal.expectedMintRecipient,
            amountInAtomic,
            amountOutMinimumAtomic,
            quoteDeadline: internal.protocolQuote.expires!.toISOString(),
            protocolQuote: internal.protocolQuote
          })
          const authorization = await planExactErc20Authorization(publicProvider, {
            tokenAddress: internal.sourceAsset.token,
            owner: internal.sourceAddress,
            spender: internal.approvalSpender,
            desiredAllowance: amountInAtomic
          })
          const signed = await signEvmCrossChainBatch({
            runtime,
            publicProvider,
            privateProvider,
            signer: signer.connect(publicProvider),
            authorizations: authorization.intents,
            sourceTransaction: internal.sourceTransaction,
            sourceExpiresAt: internal.protocolQuote.expires!.toISOString()
          })
          const now = new Date().toISOString()
          const operation: UnifiedCrossChainSwapOperation = {
            version: 2,
            id: quoteId,
            profileId: profile.id,
            providerId: this.providerId,
            protocol: internal.protocol,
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
            amountOutMinimumAtomic: amountOutMinimumAtomic.toString(),
            providerQuoteId: internal.providerQuoteId,
            quoteDeadline: internal.protocolQuote.expires!.toISOString(),
            preparedCommitment: commitment,
            authorizationTransactions: signed.authorizationTransactions,
            ...(signed.approvalCleanupTransactions.length
              ? { approvalCleanupTransactions: signed.approvalCleanupTransactions }
              : {}),
            sourceTransaction: signed.sourceTransaction,
            recovery: {
              kind: 'circle-attestation',
              primaryId: signed.sourceTransaction.txHash
            },
            statusMessage: 'Signed Circle CCTP source transaction is ready',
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
                    'USDC burn confirmed; Circle attestation and automatic mint are in progress',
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
              ['source-confirmed', 'settling', 'completed'].includes(
                reconciled.status
              )
                ? 'confirmed'
                : 'submitted',
            explorerUrl: wormholeTransactionExplorerUrl(
              internal.sourceAsset.networkId,
              reconciled.sourceTransaction.txHash
            ),
            ...(reconciled.sourceBlockNumber !== undefined
              ? { blockNumber: reconciled.sourceBlockNumber }
              : {}),
            ...(reconciled.destinationTxHash
              ? {
                  destinationTxHash: reconciled.destinationTxHash,
                  destinationExplorerUrl: reconciled.destinationExplorerUrl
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
    return this.#settlement.history(profile, this.providerId)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  async #quoteVariant(input: {
    readonly variant: CctpVariant
    readonly bound: BoundWormholeRequest
    readonly sourceAsset: WormholeAutomaticAsset
    readonly destinationAsset: WormholeAutomaticAsset
    readonly sourceAddress: string
    readonly destinationAddress: string
    readonly expectedMintRecipient: string
    readonly amountInAtomic: bigint
    readonly amount: string
  }): Promise<CctpEvmCandidate> {
    const destinations = await input.variant.Route.supportedDestinationTokens(
      input.bound.sourceToken,
      input.bound.request.fromChain,
      input.bound.request.toChain
    )
    if (
      !destinations.some((destination) =>
        exactToken(destination, input.bound.destinationToken)
      )
    ) {
      throw new Error(`${input.variant.label} does not deliver the selected USDC`)
    }
    const route = new input.variant.Route(input.bound.wh)
    const validated = await route.validate(input.bound.request, {
      amount: input.amount,
      options: { nativeGas: 0 }
    })
    if (!validated.valid) throw validated.error
    const protocolQuote = await route.quote(
      input.bound.request,
      validated.params as Parameters<CctpRoute['quote']>[1]
    )
    if (!protocolQuote.success) throw protocolQuote.error
    if (
      protocolQuote.warnings?.length ||
      !exactToken(protocolQuote.sourceToken.token, input.bound.sourceToken) ||
      !exactToken(
        protocolQuote.destinationToken.token,
        input.bound.destinationToken
      ) ||
      amount.units(protocolQuote.sourceToken.amount) !== input.amountInAtomic ||
      !protocolQuote.expires ||
      !protocolQuote.details
    ) {
      throw new Error(`${input.variant.label} quote falls outside ARX policy`)
    }
    const amountOutAtomic = amount.units(protocolQuote.destinationToken.amount)
    const providerFee = feeBasisPoints(input.amountInAtomic, amountOutAtomic)
    if (
      amountOutAtomic <= 0n ||
      amountOutAtomic > input.amountInAtomic ||
      providerFee > MAX_CCTP_FEE_BPS
    ) {
      throw new Error(`${input.variant.label} fee exceeds ARX policy`)
    }
    const quoteDeadline = protocolQuote.expires.toISOString()
    const built = await route.buildInitiateTransactions(
      input.bound.request,
      input.bound.sourceAddress,
      input.bound.destinationAddress,
      protocolQuote
    )
    const extracted = extractCctpEvmTransactions({
      built,
      protocol: input.variant.protocol,
      sourceAsset: input.sourceAsset,
      destinationAsset: input.destinationAsset,
      sourceAddress: input.sourceAddress,
      destinationAddress: input.destinationAddress,
      expectedMintRecipient: input.expectedMintRecipient,
      amountInAtomic: input.amountInAtomic,
      amountOutMinimumAtomic: amountOutAtomic,
      quoteDeadline,
      protocolQuote
    })
    const provider = (await input.bound.request.fromChain.getRpc()) as JsonRpcProvider
    const authorization = await planExactErc20Authorization(provider, {
      tokenAddress: input.sourceAsset.token,
      owner: input.sourceAddress,
      spender: extracted.approvalSpender,
      desiredAllowance: input.amountInAtomic
    })
    const [sourceGas, feeData, blockNumber] = await Promise.all([
      estimateCctpEvmSourceGas(
        provider,
        input.sourceAddress,
        extracted.sourceTransaction
      ),
      provider.getFeeData(),
      provider.getBlockNumber()
    ])
    return {
      protocol: input.variant.protocol,
      label: input.variant.label,
      protocolQuote,
      sourceTransaction: extracted.sourceTransaction,
      approvalSpender: extracted.approvalSpender,
      expectedMintRecipient: input.expectedMintRecipient,
      amountOutAtomic,
      providerFeeBasisPoints: providerFee,
      sourceGas: sourceGas.gas,
      sourceGasFallback: sourceGas.fallback,
      totalAuthorizationGas: authorization.totalGasLimit,
      approvalRequired: authorization.approvalRequired,
      resetRequired: authorization.resetRequired,
      currentAllowance: authorization.currentAllowance,
      gasPrice: feeData.maxFeePerGas ?? feeData.gasPrice,
      blockNumber,
      providerQuoteId: extracted.providerQuoteId
    }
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
    if (
      !sourceAsset ||
      !destinationAsset ||
      (operation.protocol !== 'circle-cctp-v2-standard' &&
        operation.protocol !== 'circle-cctp-v2-fast')
    ) {
      throw new Error('Persisted CCTP operation names an invalid route')
    }
    const parsed = CCTP_DEPOSIT.parseTransaction({
      data: transaction.data,
      value: transaction.value
    })
    if (!parsed) throw new Error('Persisted CCTP source is not recognized')
    const mintRecipient = String(parsed.args[3])
    validateCctpEvmSourceTransaction({
      transaction: {
        to: transaction.to,
        data: transaction.data,
        value: transaction.value,
        chainId: transaction.chainId,
        from: transaction.from
      },
      protocol: operation.protocol,
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      expectedMintRecipient: mintRecipient,
      amountInAtomic: BigInt(operation.amountInAtomic),
      amountOutMinimumAtomic: BigInt(operation.amountOutMinimumAtomic),
      quoteDeadline: operation.quoteDeadline
    })
    const commitment = calculateCctpEvmPreparedCommitment({
      protocol: operation.protocol,
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      expectedMintRecipient: mintRecipient,
      amountInAtomic: operation.amountInAtomic,
      amountOutMinimumAtomic: operation.amountOutMinimumAtomic,
      quoteDeadline: operation.quoteDeadline,
      transaction
    })
    if (commitment !== operation.preparedCommitment) {
      throw new Error('Persisted CCTP source does not match its commitment')
    }
  }

  async #recoverOperations(profile: WalletPublicProfile): Promise<void> {
    const operations = (
      await this.#store.getCrossChainOperations(profile.id)
    ).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        operation.sourceNetworkId !== 'solana'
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
                  ? 'USDC burn confirmed; automatic destination mint is in progress'
                  : 'The CCTP source transaction reverted',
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
              'USDC burn confirmed; automatic destination mint is in progress',
            updatedAt: new Date().toISOString()
          }
          await this.#settlement.persist(current)
        }
        if (current.status === 'settling') await this.#settlement.track(current)
      } catch {
        // Signed bytes and the Circle attestation identity remain durable.
      }
    }
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalCctpEvmQuote {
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
      throw new Error('The CCTP quote expired; request a fresh quote')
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
