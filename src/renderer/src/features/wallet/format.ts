const currencyFormatters = new Map<number, Intl.NumberFormat>()
const tokenFormatters = new Map<number, Intl.NumberFormat>()
const transactionDateFormatter = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
})

function getCurrencyFormatter(maximumFractionDigits: number): Intl.NumberFormat {
  const digits = Math.max(0, Math.min(20, Math.trunc(maximumFractionDigits)))
  let formatter = currencyFormatters.get(digits)
  if (!formatter) {
    formatter = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: digits,
      minimumFractionDigits: Math.min(2, digits)
    })
    currencyFormatters.set(digits, formatter)
  }
  return formatter
}

function getTokenFormatter(maximumFractionDigits: number): Intl.NumberFormat {
  const digits = Math.max(0, Math.min(20, Math.trunc(maximumFractionDigits)))
  let formatter = tokenFormatters.get(digits)
  if (!formatter) {
    formatter = new Intl.NumberFormat('en-US', {
      maximumFractionDigits: digits,
      minimumFractionDigits: 0
    })
    tokenFormatters.set(digits, formatter)
  }
  return formatter
}

export function formatPlainDecimal(
  value: number,
  maximumFractionDigits?: number
): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  const raw = String(value)
  let plain = raw
  if (/[eE]/u.test(raw)) {
    const [mantissa, exponentText] = raw.toLowerCase().split('e')
    const exponent = Number.parseInt(exponentText, 10)
    const [whole, fraction = ''] = mantissa.split('.')
    const digits = whole + fraction
    const decimalPosition = whole.length + exponent
    if (decimalPosition <= 0) {
      plain = `0.${'0'.repeat(-decimalPosition)}${digits}`
    } else if (decimalPosition >= digits.length) {
      plain = `${digits}${'0'.repeat(decimalPosition - digits.length)}`
    } else {
      plain = `${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`
    }
  }
  if (maximumFractionDigits === undefined) {
    return plain.replace(/(?:\.0+|(\.\d+?)0+)$/u, '$1')
  }
  const digits = Math.max(0, Math.trunc(maximumFractionDigits))
  const [whole, fraction = ''] = plain.split('.')
  if (digits === 0) return whole
  const truncated = fraction.slice(0, digits)
  if (!truncated) return whole
  return `${whole}.${truncated}`.replace(/(?:\.0+|(\.\d+?)0+)$/u, '$1')
}

export function formatCurrency(value: number, maximumFractionDigits = 2): string {
  return getCurrencyFormatter(maximumFractionDigits).format(value)
}

export function formatFeeCurrency(value: number): string {
  if (!Number.isFinite(value) || value < 0) return 'Unavailable'
  return formatCurrency(value, value > 0 && value < 1 ? 5 : 2)
}

export function formatDecimalCeiling(
  value: string,
  fractionDigits = 5
): string {
  if (!/^\d+(?:\.\d+)?$/u.test(value) || fractionDigits < 0) return value

  const [whole, fraction = ''] = value.split('.')
  if (fractionDigits === 0) {
    return (BigInt(whole) + (/[1-9]/u.test(fraction) ? 1n : 0n)).toString()
  }

  const scale = 10n ** BigInt(fractionDigits)
  const visibleFraction = fraction.slice(0, fractionDigits).padEnd(fractionDigits, '0')
  const hiddenFraction = fraction.slice(fractionDigits)
  let scaled = BigInt(whole) * scale + BigInt(visibleFraction)
  if (/[1-9]/u.test(hiddenFraction)) scaled += 1n

  const roundedWhole = scaled / scale
  const roundedFraction = (scaled % scale)
    .toString()
    .padStart(fractionDigits, '0')
  return `${roundedWhole}.${roundedFraction}`
}

export function formatTokenAmount(value: number, symbol: string): string {
  const baseFractionDigits =
    symbol === 'BTC' ? 6 : symbol === 'ETH' ? 4 : symbol === 'SOL' || symbol === 'BNB' ? 3 : 2
  const atomicFractionDigits =
    symbol === 'BTC' ? 8 : symbol === 'SOL' ? 9 : 12
  const absolute = Math.abs(value)
  const significantFractionDigits =
    absolute > 0 && absolute < 1
      ? Math.floor(-Math.log10(absolute)) + 3
      : baseFractionDigits
  const maximumFractionDigits = Math.min(
    atomicFractionDigits,
    Math.max(baseFractionDigits, significantFractionDigits)
  )

  return getTokenFormatter(maximumFractionDigits).format(value)
}

export function formatTransactionDate(timestamp: string): string {
  const parsed = new Date(timestamp)
  if (!Number.isFinite(parsed.getTime())) return '—'
  return transactionDateFormatter.format(parsed)
}
