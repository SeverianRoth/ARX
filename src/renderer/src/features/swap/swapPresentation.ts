import type {
  CrossChainSwapProtocolId,
  SwapGasEstimate,
  WalletAssetId,
  SwapQuote
} from '../../../../shared/wallet'
import { isLongSwapRouteDuration } from '../../../../shared/wallet'
import {
  swapRecommendationDurationsAreSimilar,
  swapRecommendationValueDifferenceIsMaterial
} from '../../../../shared/swapRecommendation'

type DestinationAssetForm = NonNullable<
  SwapQuote['crossChainRoute']
>['destinationAssetForm']

export interface SwapNativeFeeAsset {
  assetId: WalletAssetId
  decimals: number
}

const MAX_SHORTCUT_FRACTION_DIGITS = 8
const MAX_SWAP_ERROR_LENGTH = 240
const FIAT_SCORE_PER_UNIT = 10n ** 24n

export function swapErrorMessage(error: unknown, fallback: string): string {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'object' &&
          error !== null &&
          'message' in error &&
          typeof error.message === 'string'
        ? error.message
        : typeof error === 'string'
          ? error
          : fallback
  const message = rawMessage.replace(
    /^Error invoking remote method '[^']+': (?:Error|[A-Za-z_$][\w$]*Error): /u,
    ''
  )
  if (/insufficient (?:funds|balance)/iu.test(message)) {
    return 'Source wallet balance is too low to execute this swap.'
  }
  if (
    /(?:\b429\b|too many requests|rate[- ]limit(?:ed|ing)?)/iu.test(message)
  ) {
    return 'The network data service is rate-limited. Please retry in a few seconds.'
  }
  const withoutRpcPayload = message
    .replace(/\s+\((?:transaction|action|request|info|payload)=.*$/su, '')
    .trim()
  const safeMessage = withoutRpcPayload || fallback
  return safeMessage.length <= MAX_SWAP_ERROR_LENGTH
    ? safeMessage
    : `${safeMessage.slice(0, MAX_SWAP_ERROR_LENGTH - 1)}…`
}

function trimDecimal(value: string): string {
  return value.replace(/(?:\.0+|(\.\d+?)0+)$/u, '$1')
}

/**
 * Percentage shortcuts are convenience inputs, not an accounting boundary.
 * Keep partial-balance choices readable and always round down so a shortcut
 * never selects more than the requested share. The full-balance shortcut
 * retains up to eight decimals, which is accepted by the cross-chain quote
 * protocols while avoiding unusable 18-decimal floating-point tails.
 */
export function roundedSwapFractionAmount(input: {
  balance: number
  fraction: number
  assetDecimals: number
}): string {
  if (
    !Number.isFinite(input.balance) ||
    input.balance <= 0 ||
    !Number.isFinite(input.fraction) ||
    input.fraction <= 0 ||
    input.fraction > 1 ||
    !Number.isInteger(input.assetDecimals) ||
    input.assetDecimals < 0
  ) {
    return '0'
  }

  const rawAmount = input.balance * input.fraction
  const maximumFractionDigits = Math.min(
    input.assetDecimals,
    MAX_SHORTCUT_FRACTION_DIGITS
  )
  const readableFractionDigits =
    input.fraction === 1
      ? maximumFractionDigits
      : rawAmount >= 1
        ? Math.min(maximumFractionDigits, 2)
        : Math.min(
            maximumFractionDigits,
            Math.max(3, Math.ceil(-Math.log10(rawAmount)) + 1)
          )
  const scale = 10 ** readableFractionDigits
  const roundedDown = Math.floor(
    (rawAmount + Number.EPSILON * Math.max(1, rawAmount)) * scale
  ) / scale

  return trimDecimal(roundedDown.toFixed(readableFractionDigits))
}

const SWAP_NATIVE_FEE_ASSETS = {
  BTC: { assetId: 'btc', decimals: 8 },
  BCH: { assetId: 'bch', decimals: 8 },
  DOGE: { assetId: 'doge', decimals: 8 },
  LTC: { assetId: 'ltc', decimals: 8 },
  ETH: { assetId: 'eth', decimals: 18 },
  BNB: { assetId: 'bnb', decimals: 18 },
  SOL: { assetId: 'sol', decimals: 9 },
  SUI: { assetId: 'sui', decimals: 9 },
  TRX: { assetId: 'trx', decimals: 6 },
  XRP: { assetId: 'xrp', decimals: 6 },
  ZEC: { assetId: 'zec', decimals: 8 },
  POL: { assetId: 'pol', decimals: 18 },
  AVAX: { assetId: 'avax', decimals: 18 },
  HYPE: { assetId: 'hype', decimals: 18 },
  XPL: { assetId: 'xpl', decimals: 18 },
  MON: { assetId: 'mon', decimals: 18 },
  RUNE: { assetId: 'rune', decimals: 8 },
  CACAO: { assetId: 'cacao', decimals: 10 }
} as const satisfies Record<
  SwapGasEstimate['nativeSymbol'],
  SwapNativeFeeAsset
>

export function swapNativeFeeAsset(
  nativeSymbol: SwapGasEstimate['nativeSymbol'],
  sourceOptionId?: string
): SwapNativeFeeAsset {
  if (nativeSymbol === 'ZEC' && sourceOptionId === 'zec-unshielded-zcash') {
    return { assetId: 'zec-unshielded', decimals: 8 }
  }
  return SWAP_NATIVE_FEE_ASSETS[nativeSymbol]
}

/** Max reserves fees paid from this asset and honors a wallet-proven limit. */
export function maximumSwapInputAmount(input: {
  balance: number
  assetDecimals: number
  assetId: string
  optionId: string
  quote?: SwapQuote | null
}): string {
  const balanceText = roundedSwapFractionAmount({
    balance: input.balance, fraction: 1, assetDecimals: input.assetDecimals
  })
  const balance = decimalToAtomic(balanceText, input.assetDecimals) ?? 0n
  const quote = input.quote
  let maximum = balance
  if (quote?.fromAssetOptionId === input.optionId) {
    const native = swapNativeFeeAsset(quote.gas.nativeSymbol, input.optionId)
    const walletMaximum = decimalToAtomic(quote.maximumAmountIn, input.assetDecimals)
    if (walletMaximum !== null) {
      maximum = walletMaximum < balance ? walletMaximum : balance
    } else if (native.assetId === input.assetId) {
      const fee = decimalToAtomic(
        quote.gas.totalFeeNative ?? quote.gas.networkFeeNative,
        input.assetDecimals
      ) ?? 0n
      maximum = balance > fee ? balance - fee : 0n
    }
  }
  const scale = 10n ** BigInt(input.assetDecimals)
  return trimDecimal(
    String(maximum / scale) + '.' +
      (maximum % scale).toString().padStart(input.assetDecimals, '0')
  )
}

function decimalToAtomic(value: string | undefined, decimals: number): bigint | null {
  if (!value || !Number.isInteger(decimals) || decimals < 0) return null
  const match = /^(\d+)(?:\.(\d*))?$/u.exec(value)
  if (!match) return null
  const fraction = (match[2] ?? '').slice(0, decimals).padEnd(decimals, '0')
  return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt(fraction || '0')
}

function fiatPriceMicros(value: number): bigint | null {
  if (!Number.isFinite(value) || value <= 0) return null
  return BigInt(Math.round(value * 1_000_000))
}

function normalizeAtomic(value: bigint, decimals: number): bigint {
  const scoreDecimals = 18
  return decimals <= scoreDecimals
    ? value * 10n ** BigInt(scoreDecimals - decimals)
    : value / 10n ** BigInt(decimals - scoreDecimals)
}

export function expectedReceivedFiatScore(input: {
  amountOut: string
  outputPrice: number
  outputDecimals: number
}): bigint | null {
  const expectedOutput = decimalToAtomic(
    input.amountOut,
    input.outputDecimals
  )
  const outputPriceMicros = fiatPriceMicros(input.outputPrice)
  if (expectedOutput === null || outputPriceMicros === null) return null
  return normalizeAtomic(expectedOutput, input.outputDecimals) * outputPriceMicros
}

export function expectedNetFiatScore(input: {
  amountOut: string
  outputPrice: number
  outputDecimals: number
  networkFeeNative?: string
  nativePrice: number
  nativeDecimals: number
}): bigint | null {
  const expectedOutput = expectedReceivedFiatScore(input)
  const networkFee = decimalToAtomic(
    input.networkFeeNative,
    input.nativeDecimals
  )
  const nativePriceMicros = fiatPriceMicros(input.nativePrice)
  if (
    expectedOutput === null ||
    networkFee === null ||
    nativePriceMicros === null
  ) {
    return null
  }

  // Every term must have the same quantity scale before its fiat price is
  // applied. Otherwise a six-decimal stablecoin output cannot be compared with
  // an 18-decimal EVM fee (or with eight-decimal BTC and nine-decimal SOL).
  return (
    expectedOutput -
    normalizeAtomic(networkFee, input.nativeDecimals) * nativePriceMicros
  )
}

export function destinationAssetFormLabel(
  form: DestinationAssetForm
): string {
  switch (form) {
    case 'native':
      return 'native destination token'
    case 'issuer-native':
      return 'issuer-native destination token'
    case 'wormhole-wrapped':
      return 'Wormhole-wrapped destination token'
    case 'protocol-wrapped':
      return 'protocol-wrapped destination token'
  }
}

export function swapDurationLabel(input: {
  minimum: number
  maximum: number
}): string {
  const minimum = Math.max(0, Math.round(input.minimum))
  const maximum = Math.max(minimum, Math.round(input.maximum))
  if (maximum < 120) return `~${minimum}\u2013${maximum} sec`
  if (maximum < 7_200) {
    return `~${Math.max(1, Math.round(minimum / 60))}\u2013${Math.max(
      1,
      Math.round(maximum / 60)
    )} min`
  }
  const hours = (seconds: number): string =>
    Math.max(0.1, seconds / 3_600)
      .toFixed(1)
      .replace(/\.0$/u, '')
  return `~${hours(minimum)}\u2013${hours(maximum)} hr`
}

export function longSwapRouteWarningLabel(input: {
  maximum: number
}): string {
  const maximum = Math.max(0, Math.ceil(input.maximum))
  if (maximum >= 48 * 60 * 60) {
    const days = Math.ceil(maximum / (24 * 60 * 60))
    return `${days} ${days === 1 ? 'day' : 'days'}`
  }
  const hours = Math.max(1, Math.ceil(maximum / (60 * 60)))
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`
}

export interface SwapRecommendationCandidate {
  estimatedDurationSeconds: Pick<
    SwapQuote['estimatedDurationSeconds'],
    'maximum'
  >
  netFiatScore: bigint | null
  /** Output fiat value before separately paid source gas. */
  receivedFiatScore?: bigint | null
  /** Same destination asset for every candidate, normalized to atomic units. */
  receivedAtomic?: bigint | null
}

function compareHigherValue(left: bigint, right: bigint): number {
  if (left === right) return 0
  return left > right ? -1 : 1
}

function compareRecommendationValue(input: {
  left: bigint
  right: bigint
  similarDuration: boolean
  durationComparison: number
  absoluteToleranceCap?: bigint
}): number {
  const valueComparison = compareHigherValue(input.left, input.right)
  if (valueComparison === 0) return input.durationComparison
  if (
    input.similarDuration ||
    swapRecommendationValueDifferenceIsMaterial(
      input.left,
      input.right,
      input.absoluteToleranceCap
    )
  ) {
    return valueComparison
  }
  return input.durationComparison || valueComparison
}

/** Negative means left should be recommended before right. */
export function compareSwapRecommendations(
  left: SwapRecommendationCandidate,
  right: SwapRecommendationCandidate
): number {
  const durationTier =
    Number(isLongSwapRouteDuration(left.estimatedDurationSeconds)) -
    Number(isLongSwapRouteDuration(right.estimatedDurationSeconds))
  if (durationTier !== 0) return durationTier

  const durationComparison =
    left.estimatedDurationSeconds.maximum -
    right.estimatedDurationSeconds.maximum
  const similarDuration = swapRecommendationDurationsAreSimilar(
    left.estimatedDurationSeconds.maximum,
    right.estimatedDurationSeconds.maximum
  )

  if (left.netFiatScore !== null && right.netFiatScore !== null) {
    return compareRecommendationValue({
      left: left.netFiatScore,
      right: right.netFiatScore,
      similarDuration,
      durationComparison,
      absoluteToleranceCap: FIAT_SCORE_PER_UNIT
    })
  }
  const leftReceivedFiat = left.receivedFiatScore ?? null
  const rightReceivedFiat = right.receivedFiatScore ?? null
  if (leftReceivedFiat !== null && rightReceivedFiat !== null) {
    return compareRecommendationValue({
      left: leftReceivedFiat,
      right: rightReceivedFiat,
      similarDuration,
      durationComparison,
      absoluteToleranceCap: FIAT_SCORE_PER_UNIT
    })
  }
  const leftReceived = left.receivedAtomic ?? null
  const rightReceived = right.receivedAtomic ?? null
  if (leftReceived !== null && rightReceived !== null) {
    return compareRecommendationValue({
      left: leftReceived,
      right: rightReceived,
      similarDuration,
      durationComparison
    })
  }
  if (leftReceived === null && rightReceived !== null) return 1
  if (leftReceived !== null && rightReceived === null) return -1
  if (left.netFiatScore === null && right.netFiatScore !== null) return 1
  if (left.netFiatScore !== null && right.netFiatScore === null) return -1
  return durationComparison
}

/**
 * Keeps quoted providers ahead of providers that are still loading while
 * preserving the existing provider order when neither side has a quote yet.
 * React can render that transient state whenever the selected pair changes.
 */
export function compareAvailableSwapRecommendations(
  left: SwapRecommendationCandidate | null,
  right: SwapRecommendationCandidate | null
): number {
  if (left === null || right === null) {
    if (left === null && right === null) return 0
    return left === null ? 1 : -1
  }
  return compareSwapRecommendations(left, right)
}

export function routeAccountRentLabel(
  protocol: CrossChainSwapProtocolId | undefined
): string {
  if (!protocol) return 'Token-account rent deposit'
  if (
    protocol === 'mayan-swift-v2' ||
    protocol === 'mayan-mctp' ||
    protocol === 'mayan-fast-mctp' ||
    protocol === 'mayan-wormhole'
  ) {
    return 'Mayan state-account rent'
  }
  return 'Route account rent'
}

export function includedProtocolFeesLabel(
  fees: SwapQuote['includedProtocolFees']
): string | null {
  if (!fees?.length) return null
  return fees
    .map(
      (fee) =>
        `${fee.label}: ${fee.amount} ${fee.assetSymbol}${
          fee.networkName ? ` on ${fee.networkName}` : ''
        }`
    )
    .join(' \u00b7 ')
}
