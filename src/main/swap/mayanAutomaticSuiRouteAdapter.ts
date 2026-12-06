import { createHash, randomUUID } from 'node:crypto'

import {
  addBridgeLockedFeeMoveCalls,
  addBridgeWithFeeMoveCalls,
  addInitOrderMoveCalls,
  addresses as mayanAddresses,
  fetchMayanSuiPackageId,
  generateFetchQuoteUrlAndBody,
  getWormholeChainIdByName,
  nativeAddressToHexString,
  type ComposableSuiMoveCallsOptions,
  type QuoteType,
  type SuiFunctionParameter
} from '@mayanfinance/swap-sdk'
import { Transaction, TransactionDataBuilder } from '@mysten/sui/transactions'
import { normalizeSuiAddress } from '@mysten/sui/utils'
import { formatUnits } from 'ethers'
import { z } from 'zod'

import type {
  CrossChainSwapProviderId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import { ARX_SWAP_FEE_BASIS_POINTS } from '../../shared/arxFees'
import { createChainTransport } from '../chains/foundation/transport'
import { createSuiRpcClient } from '../chains/sui/rpc'
import {
  calculateSuiTransactionDigest,
  verifySuiSerializedSignature
} from '../chains/sui/transaction'
import {
  normalizeAccountAddress,
  normalizeCoinType
} from '../chains/sui/validation'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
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
  assertMayanSolanaReferrerReady,
  mayanEnforceableMinimumAtomic,
  mayanArxFeeDisclosure,
  mayanArxReferrerAddress,
  mayanFailureMessage,
  mayanFormattedRate,
  mayanProtocolFor,
  mayanProtocolLabel,
  mayanProviderFeeBps,
  mayanQuoteDeadlineMs,
  mayanQuoteOptions,
  mayanQuoteWireIsExact,
  mayanTrustModel,
  parseMayanAutomaticQuoteEnvelope,
  validateMayanAutomaticQuote,
  type MayanAutomaticRoutePolicy,
  type ValidatedMayanQuote
} from './mayanAutomaticEvmRouteAdapter'
import {
  MAYAN_PRICE_API,
  MAYAN_SWAP_SDK_WIRE_VERSION
} from './mayanSwiftConfig'
import {
  MayanSettlementTracker,
  mayanTransactionExplorerUrl
} from './mayanSettlementTracker'
import {
  SwapWalletAccess,
  type SwapWalletKeyMaterial
} from './swapWalletAccess'

const QUOTE_TTL_MS = 90_000
const DEADLINE_SAFETY_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000
const SUI_SOURCE_GAS_FALLBACK_MIST = 20_000_000n
const MAX_PROVIDER_TRANSACTION_LENGTH = 1_000_000

const SUI_POLICY = Object.freeze({
  providerId: 'mayan-mctp' as const,
  quoteTypes: ['MCTP'] as readonly QuoteType[],
  sourceAsset: (asset: MayanAutomaticAsset) =>
    asset.networkId === 'sui-mainnet'
}) satisfies MayanAutomaticRoutePolicy

const suiArgumentSchema = z.union([
  z
    .object({
      $kind: z.literal('Result').optional(),
      Result: z.number().int().nonnegative().max(65_535)
    })
    .passthrough(),
  z
    .object({
      $kind: z.literal('NestedResult').optional(),
      NestedResult: z.tuple([
        z.number().int().nonnegative().max(65_535),
        z.number().int().nonnegative().max(65_535)
      ])
    })
    .passthrough()
])

const suiSwapEnvelopeSchema = z
  .object({
    tx: z.string().min(2).max(MAX_PROVIDER_TRANSACTION_LENGTH),
    outCoin: suiArgumentSchema,
    whFeeCoin: suiArgumentSchema.optional()
  })
  // Mayan may add response metadata without changing the official transaction
  // payload. Validate and consume only the fields ARX commits to; harmless new
  // fields must not make an otherwise valid automatic route disappear.
  .passthrough()

const signedSuiSourceSchema = z
  .object({
    version: z.literal(1),
    transactionBase64: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u)
      .max(1_500_000),
    signatureBase64: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u)
      .max(512),
    walletPreparedCommitment: z.string().regex(/^0x[a-fA-F0-9]{64}$/u)
  })
  .strict()

interface InternalSuiQuote {
  readonly publicQuote: SwapQuote
  readonly protocolQuote: ValidatedMayanQuote
  readonly sourceAsset: MayanAutomaticAsset
  readonly destinationAsset: MayanAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
}

function destinationAssetForm(
  asset: MayanAutomaticAsset
): NonNullable<SwapQuote['crossChainRoute']>['destinationAssetForm'] {
  if (asset.native) return 'native'
  if (asset.canonicality === 'issuer-native') return 'issuer-native'
  return 'protocol-wrapped'
}

function suiExecutionProtection(): NonNullable<SwapQuote['executionProtection']> {
  return {
    mode: 'public-mempool',
    label: 'Sui public RPC · no private orderflow relay',
    failClosed: false
  }
}

function calculateSuiRouteCommitment(input: {
  readonly providerId: CrossChainSwapProviderId
  readonly sourceNetworkId: string
  readonly destinationNetworkId: string
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly fromAssetOptionId: string
  readonly toAssetOptionId: string
  readonly amountInAtomic: string
  readonly amountOutMinimumAtomic: string
  readonly quoteDeadline: string
  readonly providerQuoteId: string
}): string {
  return `0x${createHash('sha256')
    .update(
      JSON.stringify([
        'arx-mayan-sui-route-v1',
        input.providerId,
        input.sourceNetworkId,
        input.destinationNetworkId,
        normalizeSuiAddress(input.sourceAddress),
        input.destinationAddress,
        input.fromAssetOptionId,
        input.toAssetOptionId,
        input.amountInAtomic,
        input.amountOutMinimumAtomic,
        input.quoteDeadline,
        input.providerQuoteId
      ])
    )
    .digest('hex')}`
}

function operationCommitment(
  operation: UnifiedCrossChainSwapOperation
): string {
  return calculateSuiRouteCommitment({
    providerId: operation.providerId,
    sourceNetworkId: operation.sourceNetworkId,
    destinationNetworkId: operation.destinationNetworkId,
    sourceAddress: operation.sourceAddress,
    destinationAddress: operation.destinationAddress,
    fromAssetOptionId: operation.fromAssetOptionId,
    toAssetOptionId: operation.toAssetOptionId,
    amountInAtomic: operation.amountInAtomic,
    amountOutMinimumAtomic: operation.amountOutMinimumAtomic,
    quoteDeadline: operation.quoteDeadline,
    providerQuoteId: operation.providerQuoteId
  })
}

function requireSuiMctpFields(quote: ValidatedMayanQuote): void {
  if (
    quote.type !== 'MCTP' ||
    quote.fromChain !== 'sui' ||
    !quote.fromToken.verifiedAddress ||
    !quote.mctpInputContract ||
    !quote.mctpVerifiedInputAddress ||
    !quote.mctpInputTreasury ||
    quote.minMiddleAmount === undefined ||
    typeof quote.redeemRelayerFee !== 'number' ||
    !Number.isFinite(quote.redeemRelayerFee) ||
    typeof quote.hasAuction !== 'boolean'
  ) {
    throw new Error('Mayan returned an incomplete Sui MCTP route')
  }
}

function asSuiFunctionParameter(
  value: z.infer<typeof suiArgumentSchema>
): SuiFunctionParameter {
  const parsed = suiArgumentSchema.parse(value)
  return { result: parsed } as unknown as SuiFunctionParameter
}

async function fetchSuiSourceSwap(input: {
  readonly transport: NetworkTransport
  readonly quote: ValidatedMayanQuote
  readonly sourceAddress: string
}): Promise<z.infer<typeof suiSwapEnvelopeSchema>> {
  const { quote } = input
  const response = await input.transport.fetch(
    `${mayanAddresses.PRICE_URL}/get-swap/sui`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        amountIn64: quote.effectiveAmountIn64,
        inputCoinType: quote.fromToken.contract,
        middleCoinType: quote.mctpInputContract,
        userWallet: input.sourceAddress,
        withWhFee: quote.hasAuction || quote.cheaperChain !== 'sui',
        referrerAddress: null,
        inputCoin: null,
        transaction: null,
        slippageBps: quote.slippageBps,
        chainName: quote.fromChain,
        sdkVersion: MAYAN_SWAP_SDK_WIRE_VERSION
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }
  )
  const body: unknown = await response.json()
  if (!response.ok) {
    throw new Error(
      mayanFailureMessage(body, quote.fromToken.symbol) ??
        'Mayan could not construct the Sui source swap'
    )
  }
  return suiSwapEnvelopeSchema.parse(body)
}

/**
 * SDK 15.2.0 builds all Mayan Move calls, but its indirect Sui branch calls
 * /get-swap/sui through cross-fetch. ARX injects that one request through the
 * mandatory proxy and then uses the SDK's exported protocol builders unchanged.
 */
async function buildMayanSuiTransaction(input: {
  readonly transport: NetworkTransport
  readonly quote: ValidatedMayanQuote
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly client: ReturnType<typeof createSuiRpcClient>
}): Promise<{ readonly transaction: Transaction; readonly packageId: string }> {
  requireSuiMctpFields(input.quote)
  const [packageId, feeManagerPackageId, sourceSwap] = await Promise.all([
    fetchMayanSuiPackageId(mayanAddresses.SUI_MCTP_STATE, input.client),
    input.quote.hasAuction
      ? fetchMayanSuiPackageId(
          mayanAddresses.SUI_MCTP_FEE_MANAGER_STATE,
          input.client
        )
      : Promise.resolve(null),
    fetchSuiSourceSwap({
      transport: input.transport,
      quote: input.quote,
      sourceAddress: input.sourceAddress
    })
  ])
  const transaction = Transaction.from(sourceSwap.tx)
  const options: ComposableSuiMoveCallsOptions = {
    builtTransaction: transaction,
    inputCoin: asSuiFunctionParameter(sourceSwap.outCoin),
    ...(sourceSwap.whFeeCoin
      ? { whFeeCoin: asSuiFunctionParameter(sourceSwap.whFeeCoin) }
      : {})
  }
  if (input.quote.hasAuction) {
    if (!feeManagerPackageId) {
      throw new Error('Mayan omitted its current Sui fee-manager package')
    }
    await addInitOrderMoveCalls(
      input.quote,
      input.sourceAddress,
      input.destinationAddress,
      mayanArxReferrerAddress(input.quote),
      packageId,
      feeManagerPackageId,
      input.client,
      options
    )
  } else if (input.quote.cheaperChain === 'sui') {
    await addBridgeLockedFeeMoveCalls(
      input.quote,
      input.sourceAddress,
      input.destinationAddress,
      packageId,
      input.client,
      options
    )
  } else {
    await addBridgeWithFeeMoveCalls(
      input.quote,
      input.sourceAddress,
      input.destinationAddress,
      packageId,
      null,
      input.client,
      options
    )
  }
  transaction.moveCall({
    package: packageId,
    module: 'init_order',
    function: 'log_initialize_mctp',
    typeArguments: [input.quote.fromToken.contract],
    arguments: [
      transaction.pure.u64(BigInt(input.quote.effectiveAmountIn64)),
      transaction.object(input.quote.fromToken.verifiedAddress!),
      transaction.pure.vector('u8', [])
    ]
  })
  transaction.moveCall({
    package: mayanAddresses.SUI_LOGGER_PACKAGE_ID,
    module: 'referrer_logger',
    function: 'log_referrer',
    arguments: [
      transaction.pure.address(
        nativeAddressToHexString(
          mayanArxReferrerAddress(input.quote),
          getWormholeChainIdByName(input.quote.toChain)
        )
      ),
      transaction.pure.u8(ARX_SWAP_FEE_BASIS_POINTS)
    ]
  })
  transaction.setSender(normalizeAccountAddress(input.sourceAddress))
  return { transaction, packageId: normalizeAccountAddress(packageId) }
}

function validateBuiltMayanSuiTransaction(input: {
  readonly bytes: Uint8Array
  readonly sourceAddress: string
  readonly sourceCoinType: string
  readonly packageId: string
}): void {
  const data = TransactionDataBuilder.fromBytes(input.bytes)
  if (
    !data.sender ||
    normalizeAccountAddress(data.sender) !==
      normalizeAccountAddress(input.sourceAddress) ||
    data.commands.some(
      (command) =>
        command.$kind === 'Publish' ||
        command.$kind === 'Upgrade' ||
        command.$kind === 'TransferObjects'
    )
  ) {
    throw new Error('Mayan built an unsafe Sui programmable transaction')
  }
  const expectedPackage = normalizeAccountAddress(input.packageId)
  const expectedCoin = normalizeCoinType(input.sourceCoinType)
  const logs = data.commands.filter(
    (command) =>
      command.$kind === 'MoveCall' &&
      normalizeAccountAddress(command.MoveCall.package) === expectedPackage &&
      command.MoveCall.module === 'init_order' &&
      command.MoveCall.function === 'log_initialize_mctp' &&
      command.MoveCall.typeArguments.length === 1 &&
      normalizeCoinType(command.MoveCall.typeArguments[0]) === expectedCoin
  )
  if (logs.length !== 1) {
    throw new Error('Mayan Sui transaction omitted its exact MCTP order log')
  }
}

function encodeSignedSuiSource(input: {
  readonly transactionBytes: Uint8Array
  readonly signatureBase64: string
  readonly walletPreparedCommitment: string
}): string {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      transactionBase64: Buffer.from(input.transactionBytes).toString('base64'),
      signatureBase64: input.signatureBase64,
      walletPreparedCommitment: input.walletPreparedCommitment
    })
  ).toString('base64')
}

function decodeSignedSuiSource(encoded: string): {
  readonly transactionBytes: Uint8Array
  readonly signatureBytes: Uint8Array
} {
  const parsed = signedSuiSourceSchema.parse(
    JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  )
  return {
    transactionBytes: Buffer.from(parsed.transactionBase64, 'base64'),
    signatureBytes: Buffer.from(parsed.signatureBase64, 'base64')
  }
}

let suiExecutionTail = Promise.resolve()

async function runSuiExclusive<T>(operation: () => Promise<T>): Promise<T> {
  const previous = suiExecutionTail
  let release: () => void = () => undefined
  suiExecutionTail = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

export class MayanAutomaticSuiRouteAdapter
  implements CrossChainRouteAdapter
{
  readonly providerId = 'mayan-mctp' as const
  readonly supportedPairs = mayanCrossChainPairs({
    source: SUI_POLICY.sourceAsset
  })
  readonly supportedNetworkIds = mayanNetworkSet(this.supportedPairs)
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #walletAccess: SwapWalletAccess
  readonly #settlementTracker: MayanSettlementTracker
  readonly #quotes = new Map<string, InternalSuiQuote>()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    transactionService?: TransactionService
  ) {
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
      sourceAsset.networkId !== 'sui-mainnet' ||
      sourceAsset.networkId === destinationAsset.networkId ||
      !this.supportedPairs.has(
        `${sourceAsset.optionId}->${destinationAsset.optionId}`
      ) ||
      (request.providerId !== undefined && request.providerId !== this.providerId)
    ) {
      throw new Error('mayan-mctp does not support this Sui route')
    }
    if (!keyMaterial) {
      throw new Error('Unlock ARX to quote a Sui source route')
    }
    if (
      !Number.isInteger(request.slippage.basisPoints) ||
      request.slippage.basisPoints < 1 ||
      request.slippage.basisPoints > 5_000
    ) {
      throw new Error('Slippage must be between 0.01% and 50%')
    }
    const amountInAtomic = parseDecimalUnits(request.amount, sourceAsset.decimals)
    const sourceAddress = await this.#walletAccess.address(
      profile,
      'sui-mainnet',
      keyMaterial
    )
    const destinationAddress = mayanAddressForProfile(
      profile,
      destinationAsset.networkId
    )
    const options = mayanQuoteOptions(SUI_POLICY)
    const { url, body } = generateFetchQuoteUrlAndBody(
      {
        amountIn64: amountInAtomic.toString(),
        fromToken: sourceAsset.quoteToken,
        fromChain: 'sui',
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
      options
    )
    if (url !== MAYAN_PRICE_API || !mayanQuoteWireIsExact(body, SUI_POLICY)) {
      throw new Error('Pinned Mayan Sui quote transport does not match the SDK')
    }
    const response = await this.#transport.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const responseBody: unknown = await response.json()
    if (!response.ok) {
      throw new Error(
        mayanFailureMessage(responseBody, sourceAsset.symbol) ??
          'Mayan could not quote this Sui route'
      )
    }
    const candidates = parseMayanAutomaticQuoteEnvelope(responseBody).flatMap(
      (candidate) => {
        try {
          const quote = validateMayanAutomaticQuote(
            candidate,
            SUI_POLICY,
            sourceAsset,
            destinationAsset,
            amountInAtomic
          )
          requireSuiMctpFields(quote)
          return [quote]
        } catch {
          return []
        }
      }
    )
    if (candidates.length === 0) {
      throw new Error('Mayan MCTP returned no Sui route for this pair and amount')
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
    const protocolQuote = candidates[0]
    await assertMayanSolanaReferrerReady(
      protocolQuote,
      sourceAsset,
      createSolanaConnection(this.#transport, 'solana')
    )
    const minimumAtomic = mayanEnforceableMinimumAtomic(protocolQuote)
    const quoteDeadline = new Date(
      mayanQuoteDeadlineMs(protocolQuote)
    ).toISOString()
    const expiresAtMs = Math.min(
      Date.now() + QUOTE_TTL_MS,
      mayanQuoteDeadlineMs(protocolQuote) - DEADLINE_SAFETY_MS
    )
    if (expiresAtMs <= Date.now()) {
      throw new Error('Mayan Sui route expired while ARX verified it')
    }
    const preparedCommitment = calculateSuiRouteCommitment({
      providerId: this.providerId,
      sourceNetworkId: sourceAsset.networkId,
      destinationNetworkId: destinationAsset.networkId,
      sourceAddress,
      destinationAddress,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountInAtomic: amountInAtomic.toString(),
      amountOutMinimumAtomic: minimumAtomic.toString(),
      quoteDeadline,
      providerQuoteId: protocolQuote.quoteId
    })
    const routeRent = BigInt(protocolQuote.rentCost ?? '0')
    const estimatedTotal = SUI_SOURCE_GAS_FALLBACK_MIST + routeRent
    const id = randomUUID()
    const publicQuote: SwapQuote = {
      id,
      providerId: this.providerId,
      networkId: sourceAsset.networkId,
      destinationNetworkId: destinationAsset.networkId,
      executionKind: 'cross-chain',
      crossChainRoute: {
        protocol: mayanProtocolFor(protocolQuote),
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
      amountOutMinimum: formatUnits(
        minimumAtomic,
        destinationAsset.decimals
      ),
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
      preparedCommitment,
      executionProtection: suiExecutionProtection(),
      freshnessProtection: {
        mode: 'minimum-output-and-cancellation',
        label: 'Minimum output plus expiring Mayan order',
        onchainDeadline: true
      },
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: formatUnits(amountInAtomic, sourceAsset.decimals),
        swapFeeNative: formatUnits(SUI_SOURCE_GAS_FALLBACK_MIST, 9),
        networkFeeNative: formatUnits(SUI_SOURCE_GAS_FALLBACK_MIST, 9),
        ...(routeRent > 0n
          ? { routeAccountRentNative: formatUnits(routeRent, 9) }
          : {}),
        totalFeeNative: formatUnits(estimatedTotal, 9),
        feeEstimateComplete: false,
        feeWarning:
          'Conservative Sui gas cap; exact gas and storage rebate are dry-run before signing',
        nativeSymbol: 'SUI'
      },
      estimatedDurationSeconds: {
        minimum: Math.max(1, Math.floor(protocolQuote.etaSeconds / 2)),
        maximum: Math.max(3, protocolQuote.etaSeconds * 3)
      },
      blockNumber: 0,
      expiresAt: new Date(expiresAtMs).toISOString()
    }
    this.#quotes.set(id, {
      publicQuote,
      protocolQuote,
      sourceAsset,
      destinationAsset,
      sourceAddress,
      destinationAddress
    })
    return structuredClone(publicQuote)
  }

  execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string,
    entropy?: Buffer
  ): Promise<SwapTransactionResult> {
    return runSuiExclusive(async () => {
      try {
        if (!entropy) throw new Error('Unlock ARX to sign the Sui source route')
        await this.#recoverOperationsUnlocked(profile)
        const unresolved = (
          await this.#store.getCrossChainOperations(profile.id)
        ).find(
          (operation) =>
            operation.version === 2 &&
            operation.sourceNetworkId === 'sui-mainnet' &&
            !['completed', 'refunded', 'failed'].includes(operation.status)
        )
        if (unresolved) {
          throw new Error(
            'A previous Sui cross-chain swap is unresolved; ARX will not submit another'
          )
        }
        const internal = this.#consumeQuote(profile, quoteId)
        const keyMaterial = { seed, entropy }
        const sourceAddress = await this.#walletAccess.address(
          profile,
          'sui-mainnet',
          keyMaterial
        )
        if (
          normalizeAccountAddress(sourceAddress) !==
            normalizeAccountAddress(internal.sourceAddress) ||
          mayanAddressForProfile(
            profile,
            internal.destinationAsset.networkId
          ).toLowerCase() !== internal.destinationAddress.toLowerCase()
        ) {
          throw new Error('The Mayan Sui quote belongs to a different wallet')
        }
        const client = createSuiRpcClient(
          createChainTransport(this.#transport),
          'sui-mainnet'
        )
        const built = await buildMayanSuiTransaction({
          transport: this.#transport,
          quote: internal.protocolQuote,
          sourceAddress: internal.sourceAddress,
          destinationAddress: internal.destinationAddress,
          client
        })
        const transactionBytes = await built.transaction.build({ client })
        validateBuiltMayanSuiTransaction({
          bytes: transactionBytes,
          sourceAddress: internal.sourceAddress,
          sourceCoinType: internal.sourceAsset.canonicalToken,
          packageId: built.packageId
        })
        const routeCommitment = calculateSuiRouteCommitment({
          providerId: this.providerId,
          sourceNetworkId: internal.sourceAsset.networkId,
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
          providerQuoteId: internal.protocolQuote.quoteId
        })
        if (routeCommitment !== internal.publicQuote.preparedCommitment) {
          throw new Error('Mayan Sui route changed after quoting')
        }
        let signedOperation: UnifiedCrossChainSwapOperation | undefined
        const result = await this.#walletAccess.broadcastSuiProtocolTransaction({
          profile,
          material: keyMaterial,
          draft: {
            transactionBytes,
            sourceAddress: internal.sourceAddress,
            destinationAddress: internal.destinationAddress,
            sourceCoinType: internal.sourceAsset.canonicalToken,
            sourceDecimals: internal.sourceAsset.decimals,
            amountAtomic: internal.protocolQuote.effectiveAmountIn64,
            expiresAtMs: Math.min(
              Date.parse(internal.publicQuote.expiresAt),
              mayanQuoteDeadlineMs(internal.protocolQuote)
            ),
            protocolCommitment: routeCommitment,
            warnings: [
              'Cross-chain settlement completes automatically after the Sui source confirms'
            ]
          },
          validatePreview: (preview) => {
            if (
              normalizeAccountAddress(preview.from) !==
                normalizeAccountAddress(internal.sourceAddress) ||
              preview.to !== internal.destinationAddress ||
              parseDecimalUnits(preview.amount, internal.sourceAsset.decimals) !==
                BigInt(internal.protocolQuote.effectiveAmountIn64)
            ) {
              throw new Error('Sui signer preview does not match the Mayan route')
            }
          },
          beforeBroadcast: async (checkpoint) => {
            const txHash = calculateSuiTransactionDigest(transactionBytes)
            if (checkpoint.transactionId !== txHash) {
              throw new Error('Sui signer returned the wrong Mayan digest')
            }
            const now = new Date().toISOString()
            signedOperation = {
              version: 2,
              id: quoteId,
              profileId: profile.id,
              providerId: this.providerId,
              protocol: mayanProtocolFor(internal.protocolQuote),
              status: 'source-signed',
              sourceNetworkId: 'sui-mainnet',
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
              preparedCommitment: routeCommitment,
              authorizationTransactions: [],
              sourceTransaction: {
                format: 'chain-native-reference',
                txHash,
                rawTransaction: encodeSignedSuiSource({
                  transactionBytes,
                  signatureBase64: checkpoint.signedTransactionBase64,
                  walletPreparedCommitment: checkpoint.preparedCommitment
                }),
                expiresAt: internal.publicQuote.expiresAt
              },
              recovery: {
                kind: 'mayan-explorer',
                primaryId: txHash
              },
              statusMessage:
                'Signed Mayan Sui source transaction is ready for broadcast',
              createdAt: now,
              updatedAt: now
            }
            await this.#settlementTracker.persist(signedOperation)
          }
        })
        if (!signedOperation || result.txid !== signedOperation.sourceTransaction.txHash) {
          throw new Error('Sui broadcast returned the wrong Mayan digest')
        }
        const settling: UnifiedCrossChainSwapOperation = {
          ...signedOperation,
          status: 'settling',
          statusMessage: 'Sui source confirmed; Mayan settlement is in progress',
          updatedAt: new Date().toISOString()
        }
        await this.#settlementTracker.persist(settling)
        const tracked = await this.#settlementTracker
          .track(settling)
          .catch(() => settling)
        return {
          txHash: result.txid,
          status: 'confirmed',
          explorerUrl: mayanTransactionExplorerUrl('sui-mainnet', result.txid),
          ...(tracked.destinationTxHash
            ? {
                destinationTxHash: tracked.destinationTxHash,
                destinationExplorerUrl: tracked.destinationExplorerUrl
              }
            : {})
        }
      } finally {
        seed.fill(0)
        entropy?.fill(0)
      }
    })
  }

  async getHistory(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    await runSuiExclusive(() => this.#recoverOperationsUnlocked(profile))
    return this.#settlementTracker.history(profile, this.providerId)
  }

  dispose(): void {
    this.#quotes.clear()
  }

  #consumeQuote(
    profile: WalletPublicProfile,
    quoteId: string
  ): InternalSuiQuote {
    this.#pruneQuotes()
    const internal = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !internal ||
      Date.parse(internal.publicQuote.expiresAt) <= Date.now() ||
      mayanAddressForProfile(
        profile,
        internal.destinationAsset.networkId
      ).toLowerCase() !== internal.destinationAddress.toLowerCase()
    ) {
      throw new Error('The Mayan Sui quote expired; request a fresh quote')
    }
    return internal
  }

  async #submitOrReconcile(
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    if (operationCommitment(initial) !== initial.preparedCommitment) {
      throw new Error('Persisted Mayan Sui route commitment is invalid')
    }
    const source = decodeSignedSuiSource(initial.sourceTransaction.rawTransaction)
    const txHash = calculateSuiTransactionDigest(source.transactionBytes)
    if (txHash !== initial.sourceTransaction.txHash) {
      throw new Error('Persisted Mayan Sui transaction digest is invalid')
    }
    const signature = await verifySuiSerializedSignature(
      source.transactionBytes,
      source.signatureBytes,
      initial.sourceAddress
    )
    const client = createSuiRpcClient(
      createChainTransport(this.#transport),
      'sui-mainnet'
    )
    let observed:
      | Awaited<ReturnType<typeof client.getTransaction>>
      | undefined
    try {
      observed = await client.getTransaction({
        digest: txHash,
        include: { effects: true }
      })
    } catch {
      observed = undefined
    }
    if (!observed) {
      if (
        initial.sourceTransaction.expiresAt &&
        Date.parse(initial.sourceTransaction.expiresAt) <= Date.now()
      ) {
        const failed: UnifiedCrossChainSwapOperation = {
          ...initial,
          status: 'failed',
          statusMessage: 'Signed Mayan Sui source transaction expired',
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString()
        }
        await this.#settlementTracker.persist(failed)
        return failed
      }
      try {
        observed = await client.executeTransaction({
          transaction: source.transactionBytes,
          signatures: [signature],
          include: { effects: true }
        })
      } catch (error) {
        try {
          observed = await client.getTransaction({
            digest: txHash,
            include: { effects: true }
          })
        } catch {
          throw error
        }
      }
    }
    const transaction = (
      observed.$kind === 'Transaction'
        ? observed.Transaction
        : observed.FailedTransaction
    ) as unknown as {
      readonly digest: string
      readonly effects?: { readonly status: { readonly success: boolean } }
    }
    if (transaction.digest !== txHash || !transaction.effects?.status.success) {
      const failed: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'failed',
        statusMessage: 'Mayan Sui source transaction failed on-chain',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.#settlementTracker.persist(failed)
      return failed
    }
    const settling: UnifiedCrossChainSwapOperation = {
      ...initial,
      status: 'settling',
      statusMessage: 'Sui source confirmed; Mayan settlement is in progress',
      updatedAt: new Date().toISOString()
    }
    await this.#settlementTracker.persist(settling)
    return this.#settlementTracker.track(settling).catch(() => settling)
  }

  async #recoverOperationsUnlocked(profile: WalletPublicProfile): Promise<void> {
    const operations = (
      await this.#store.getCrossChainOperations(profile.id)
    ).filter(
      (operation): operation is UnifiedCrossChainSwapOperation =>
        operation.version === 2 &&
        operation.providerId === this.providerId &&
        operation.sourceNetworkId === 'sui-mainnet'
    )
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
          await this.#submitOrReconcile(operation)
        }
      } catch {
        // Exact signed bytes remain durable for the next recovery poll.
      }
    }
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

export function createMayanAutomaticSuiRouteAdapters(
  transport: NetworkTransport,
  store: PublicStateStore,
  transactionService?: TransactionService
): readonly CrossChainRouteAdapter[] {
  return [
    new MayanAutomaticSuiRouteAdapter(
      transport,
      store,
      transactionService
    )
  ]
}
