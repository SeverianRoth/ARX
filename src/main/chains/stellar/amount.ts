import { ChainAdapterError } from '../foundation/errors'

export const STELLAR_INT64_MAX = 9_223_372_036_854_775_807n
export const STELLAR_UINT64_MAX = 18_446_744_073_709_551_615n
const SCALE = 10_000_000n

function amountError(label: string): ChainAdapterError {
  return new ChainAdapterError(
    'invalid_amount',
    `${label} must be an exact non-negative Stellar base-unit integer`
  )
}

export function parseStellarAtomic(
  value: string,
  label = 'Amount',
  options: { positive?: boolean; maximum?: bigint } = {}
): bigint {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) throw amountError(label)
  const parsed = BigInt(value)
  if (options.positive && parsed === 0n) {
    throw new ChainAdapterError('invalid_amount', `${label} must be greater than zero`)
  }
  if (parsed > (options.maximum ?? STELLAR_INT64_MAX)) {
    throw new ChainAdapterError('invalid_amount', `${label} exceeds Stellar's limit`)
  }
  return parsed
}

export function parseStellarUint64(value: string, label: string): bigint {
  return parseStellarAtomic(value, label, { maximum: STELLAR_UINT64_MAX })
}

export function stellarDecimalToAtomic(
  value: string,
  label = 'Stellar amount'
): bigint {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,7}))?$/u.exec(value)
  if (!match) throw amountError(label)
  const fraction = (match[2] ?? '').padEnd(7, '0')
  const atomic = BigInt(match[1]) * SCALE + BigInt(fraction || '0')
  if (atomic > STELLAR_INT64_MAX) {
    throw new ChainAdapterError('verification_failed', `${label} exceeds int64`)
  }
  return atomic
}

export function stellarAtomicToDecimal(
  value: string | bigint,
  options: { trim?: boolean } = {}
): string {
  const atomic =
    typeof value === 'bigint'
      ? value
      : parseStellarAtomic(value, 'Stellar amount', {
          maximum: STELLAR_INT64_MAX
        })
  if (atomic < 0n || atomic > STELLAR_INT64_MAX) {
    throw new ChainAdapterError('invalid_amount', 'Stellar amount is outside int64')
  }
  const whole = atomic / SCALE
  const fraction = (atomic % SCALE).toString().padStart(7, '0')
  if (!options.trim) return `${whole}.${fraction}`
  const trimmed = fraction.replace(/0+$/u, '')
  return trimmed ? `${whole}.${trimmed}` : whole.toString()
}

export function addStellarAmounts(...values: readonly bigint[]): bigint {
  if (values.some((value) => value < 0n)) {
    throw new ChainAdapterError(
      'invalid_amount',
      'Stellar amount components must not be negative'
    )
  }
  const total = values.reduce((sum, value) => sum + value, 0n)
  if (total > STELLAR_INT64_MAX) {
    throw new ChainAdapterError('invalid_amount', 'Stellar amount total exceeds int64')
  }
  return total
}
