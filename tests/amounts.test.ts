import { describe, expect, it } from 'vitest'

import {
  formatDecimalUnits,
  parseDecimalUnits,
  parseNonnegativeDecimalUnits
} from '../src/main/wallet/amounts'

describe('exact decimal amount conversion', () => {
  it('converts token amounts without floating-point arithmetic', () => {
    expect(parseDecimalUnits('1.000001', 6)).toBe(1_000_001n)
    expect(formatDecimalUnits(1_000_001n, 6)).toBe('1.000001')
    expect(parseDecimalUnits('0.00000001', 8)).toBe(1n)
  })

  it('rejects exponent notation, zero, and excess precision', () => {
    expect(() => parseDecimalUnits('1e3', 18)).toThrow()
    expect(() => parseDecimalUnits('0', 18)).toThrow()
    expect(() => parseDecimalUnits('0.0000001', 6)).toThrow()
  })

  it('keeps zero balances exact without allowing zero send amounts', () => {
    expect(parseNonnegativeDecimalUnits('0', 18)).toBe(0n)
    expect(parseNonnegativeDecimalUnits('0.000000', 6)).toBe(0n)
    expect(() => parseNonnegativeDecimalUnits('-1', 18)).toThrow()
  })
})
