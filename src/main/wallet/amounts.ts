export function parseNonnegativeDecimalUnits(
  value: string,
  decimals: number
): bigint {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 30) {
    throw new Error('Invalid asset decimal precision')
  }

  const normalized = value.trim()
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(normalized)) {
    throw new Error('Enter a non-negative decimal amount without exponent notation')
  }

  const [whole, fraction = ''] = normalized.split('.')
  if (fraction.length > decimals) {
    throw new Error(`Amount has more than ${decimals} decimal places`)
  }
  const units = BigInt(`${whole}${fraction.padEnd(decimals, '0')}`)
  return units
}

export function parseDecimalUnits(value: string, decimals: number): bigint {
  const units = parseNonnegativeDecimalUnits(value, decimals)
  if (units <= 0n) throw new Error('Amount must be greater than zero')
  return units
}

export function formatDecimalUnits(value: bigint, decimals: number): string {
  const negative = value < 0n
  const absolute = negative ? -value : value
  if (decimals === 0) return `${negative ? '-' : ''}${absolute.toString()}`

  const padded = absolute.toString().padStart(decimals + 1, '0')
  const whole = padded.slice(0, -decimals)
  const fraction = padded.slice(-decimals).replace(/0+$/u, '')
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}
