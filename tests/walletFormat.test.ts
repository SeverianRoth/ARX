import { describe, expect, it } from 'vitest'

import {
  formatDecimalCeiling,
  formatFeeCurrency
} from '../src/renderer/src/features/wallet/format'

describe('swap fee formatting', () => {
  it('rounds native fees upward to exactly five decimals', () => {
    expect(formatDecimalCeiling('0.000001', 5)).toBe('0.00001')
    expect(formatDecimalCeiling('0.0123400001', 5)).toBe('0.01235')
    expect(formatDecimalCeiling('1.2', 5)).toBe('1.20000')
  })

  it('keeps useful precision for sub-dollar fiat fees', () => {
    expect(formatFeeCurrency(0.004321)).toBe('$0.00432')
    expect(formatFeeCurrency(2.345)).toBe('$2.35')
  })
})
