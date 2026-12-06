import { ChainAdapterError } from '../foundation/errors'
import {
  XRP_ISSUED_ATOMIC_DECIMALS,
  XRP_NATIVE_ASSET_ID,
  XRP_NETWORKS,
  XRP_RLUSD_CURRENCY,
  type XrpIssuedAsset,
  type XrpNetworkConfig
} from './types'
import { decodeXrpAddress } from './address'

const DECIMAL_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/u
const MAX_DECIMAL_EXPONENT = 96
const MAX_ISSUED_ATOMIC =
  (10n ** 16n - 1n) * 10n ** BigInt(XRP_ISSUED_ATOMIC_DECIMALS + 80)
const STANDARD_CURRENCY_CHARACTERS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789?!@#$%^&*<>(){}[]|'

function pow10(exponent: number): bigint {
  if (!Number.isSafeInteger(exponent) || exponent < 0 || exponent > 200) {
    throw new ChainAdapterError('invalid_amount', 'The decimal exponent is out of range')
  }
  return 10n ** BigInt(exponent)
}

export function parseUnsignedAtomic(value: string, label = 'Amount'): bigint {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} must be a non-negative base-unit integer`
    )
  }
  return BigInt(value)
}

export function issuedDecimalToAtomic(value: string): bigint {
  const match = DECIMAL_PATTERN.exec(value)
  if (!match) {
    throw new ChainAdapterError(
      'verification_failed',
      'The XRP Ledger returned a malformed issued-currency amount'
    )
  }
  const sign = match[1] === '-' ? -1n : 1n
  const integer = match[2] ?? '0'
  const fraction = match[3] ?? match[4] ?? ''
  const exponent = Number(match[5] ?? '0')
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_DECIMAL_EXPONENT) {
    throw new ChainAdapterError(
      'verification_failed',
      'The issued-currency exponent is outside the XRPL range'
    )
  }
  const digits = `${integer}${fraction}`.replace(/^0+/u, '') || '0'
  const shift = XRP_ISSUED_ATOMIC_DECIMALS + exponent - fraction.length
  let magnitude = BigInt(digits)
  if (shift >= 0) {
    magnitude *= pow10(shift)
  } else {
    const divisor = pow10(-shift)
    if (magnitude % divisor !== 0n) {
      throw new ChainAdapterError(
        'verification_failed',
        'The issued-currency amount cannot be represented exactly by ARX'
      )
    }
    magnitude /= divisor
  }
  assertIssuedAtomicRange(magnitude, 'verification_failed')
  return sign * magnitude
}

export function issuedAtomicToDecimal(value: string | bigint): string {
  const atomic = typeof value === 'bigint' ? value : parseUnsignedAtomic(value)
  if (atomic === 0n) return '0'
  const negative = atomic < 0n
  const magnitudeValue = negative ? -atomic : atomic
  assertIssuedAtomicRange(magnitudeValue, 'invalid_amount')
  const magnitude = magnitudeValue.toString()
  const scale = XRP_ISSUED_ATOMIC_DECIMALS
  const expanded =
    magnitude.length > scale
      ? `${magnitude.slice(0, magnitude.length - scale)}.${magnitude.slice(
          magnitude.length - scale
        )}`
      : `0.${'0'.repeat(scale - magnitude.length)}${magnitude}`
  const canonical = expanded.replace(/\.0+$/u, '').replace(/(\.\d*?)0+$/u, '$1')
  const significant = canonical
    .replace('.', '')
    .replace(/^0+/u, '')
    .replace(/0+$/u, '')
  if (significant.length > 16) {
    throw new ChainAdapterError(
      'invalid_amount',
      'XRPL issued-currency amounts support at most 16 significant digits'
    )
  }
  return `${negative ? '-' : ''}${canonical}`
}

function assertIssuedAtomicRange(
  magnitude: bigint,
  code: 'invalid_amount' | 'verification_failed'
): void {
  if (magnitude > MAX_ISSUED_ATOMIC) {
    throw new ChainAdapterError(
      code,
      'The issued-currency amount exceeds the XRP Ledger numeric range'
    )
  }
  if (magnitude === 0n) return
  const digits = magnitude.toString()
  const trailingZeros = digits.length - digits.replace(/0+$/u, '').length
  if (digits.length - trailingZeros > 16) {
    throw new ChainAdapterError(
      code,
      'XRPL issued-currency amounts support at most 16 significant digits'
    )
  }
}

export function canonicalizeIssuedAtomic(
  value: bigint,
  rounding: 'down' | 'up'
): bigint {
  if (value < 0n) {
    throw new ChainAdapterError(
      'invalid_amount',
      'Issued-currency payment amounts must be non-negative'
    )
  }
  if (value === 0n) return 0n
  const digits = value.toString()
  const trailingZeros = digits.length - digits.replace(/0+$/u, '').length
  const significantDigits = digits.length - trailingZeros
  if (significantDigits <= 16) return value
  const quantum = pow10(trailingZeros + significantDigits - 16)
  return rounding === 'up'
    ? ceilDivide(value, quantum) * quantum
    : (value / quantum) * quantum
}

function ceilDivide(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator
}

export function normalizeIssuedCurrency(currency: string): string {
  if (/^[A-Fa-f0-9]{40}$/u.test(currency)) {
    const normalized = currency.toUpperCase()
    if (/^0{40}$/u.test(normalized)) {
      throw new ChainAdapterError(
        'invalid_request',
        'The all-zero XRP Ledger currency code is reserved'
      )
    }
    if (normalized === '0000000000000000000000005852500000000000') {
      throw new ChainAdapterError(
        'invalid_request',
        'The standard XRP currency encoding is reserved'
      )
    }
    return normalized
  }
  if (
    currency.length !== 3 ||
    [...currency].some((character) => !STANDARD_CURRENCY_CHARACTERS.includes(character)) ||
    currency === 'XRP'
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Issued XRP Ledger assets require a valid case-sensitive 3-character or 40-hex currency code'
    )
  }
  return currency
}

export function currencyDisplaySymbol(currency: string): string {
  if (currency.length === 3) return currency
  if (/^[A-F0-9]{40}$/u.test(currency)) {
    const bytes = Buffer.from(currency, 'hex')
    const text = bytes.subarray(0, bytes.indexOf(0) === -1 ? bytes.length : bytes.indexOf(0))
    const decoded = text.toString('ascii')
    if (/^[\x20-\x7e]{1,20}$/u.test(decoded)) return decoded
  }
  return currency
}

export function issuedAssetId(currency: string, issuer: string): string {
  return `xrp:issued:${currency}:${issuer}`
}

export function createIssuedAsset(options: {
  currency: string
  issuer: string
  network: XrpNetworkConfig
  symbol?: string
  name?: string
  allowUnverifiedRlusd?: boolean
}): XrpIssuedAsset {
  const currency = normalizeIssuedCurrency(options.currency)
  const issuer = decodeXrpAddress(options.issuer, options.network)
  if (issuer.format !== 'classic') {
    throw new ChainAdapterError(
      'invalid_request',
      'Issued-asset metadata requires a classic issuer address'
    )
  }
  const claimsRlusd =
    options.symbol?.toUpperCase() === 'RLUSD' ||
    options.name?.toUpperCase().includes('RIPPLE USD') === true ||
    currencyDisplaySymbol(currency).toUpperCase() === 'RLUSD'
  const exactRlusd =
    currency === XRP_RLUSD_CURRENCY && issuer.classicAddress === options.network.rlusdIssuer
  if (claimsRlusd && !exactRlusd) {
    if (!options.allowUnverifiedRlusd) {
      throw new ChainAdapterError(
        'verification_failed',
        'RLUSD metadata does not match Ripple\'s official currency and issuer'
      )
    }
    return Object.freeze({
      assetId: issuedAssetId(currency, issuer.classicAddress),
      currency,
      issuer: issuer.classicAddress,
      symbol: currency,
      name: undefined,
      verifiedRlusd: false
    })
  }
  return Object.freeze({
    assetId: issuedAssetId(currency, issuer.classicAddress),
    currency,
    issuer: issuer.classicAddress,
    symbol: exactRlusd ? 'RLUSD' : options.symbol ?? currencyDisplaySymbol(currency),
    name: exactRlusd ? 'Ripple USD' : options.name,
    verifiedRlusd: exactRlusd
  })
}

export function rlusdAsset(networkId: keyof typeof XRP_NETWORKS): XrpIssuedAsset {
  const network = XRP_NETWORKS[networkId]
  return createIssuedAsset({
    currency: XRP_RLUSD_CURRENCY,
    issuer: network.rlusdIssuer,
    network,
    symbol: 'RLUSD',
    name: 'Ripple USD'
  })
}

export function parseAssetId(
  assetId: string,
  network: XrpNetworkConfig
): { kind: 'native' } | ({ kind: 'issued' } & XrpIssuedAsset) {
  if (assetId === XRP_NATIVE_ASSET_ID) return { kind: 'native' }
  if (assetId === 'xrp:rlusd') return { kind: 'issued', ...rlusdAsset(network.id) }
  const match = /^xrp:issued:([^:]+):(r[^:]+)$/u.exec(assetId)
  if (!match) {
    throw new ChainAdapterError('unsupported', `Unsupported XRP Ledger asset ${assetId}`)
  }
  return {
    kind: 'issued',
    ...createIssuedAsset({ currency: match[1], issuer: match[2], network })
  }
}
