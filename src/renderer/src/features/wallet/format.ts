export function formatCurrency(value: number, maximumFractionDigits = 2): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits,
    minimumFractionDigits: Math.min(2, maximumFractionDigits)
  }).format(value)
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
    symbol === 'BTC'
      ? 8
      : symbol === 'SOL'
        ? 9
        : symbol === 'XMR'
          ? 12
          : 12
  const absolute = Math.abs(value)
  const significantFractionDigits =
    absolute > 0 && absolute < 1
      ? Math.floor(-Math.log10(absolute)) + 3
      : baseFractionDigits
  const maximumFractionDigits = Math.min(
    atomicFractionDigits,
    Math.max(baseFractionDigits, significantFractionDigits)
  )

  return new Intl.NumberFormat('en-US', {
    maximumFractionDigits,
    minimumFractionDigits: 0
  }).format(value)
}

export function formatTransactionDate(timestamp: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(new Date(timestamp))
}
