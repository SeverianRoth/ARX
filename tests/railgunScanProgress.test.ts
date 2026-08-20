import { describe, expect, it } from 'vitest'

import { normalizedRailgunScanProgress } from '../src/main/privacy/railgunProtocol'

describe('RAILGUN scan progress normalization', () => {
  it('keeps the coarse official QuickSync and batched TXID stream monotonic', () => {
    const reports = [0.1, 0.8654573170731708, 0.931, 0.21]
    const observed = reports.reduce<number[]>((values, report) => {
      values.push(
        normalizedRailgunScanProgress(
          values.at(-1) ?? 0,
          'Updated',
          report
        )
      )
      return values
    }, [])

    expect(observed).toEqual([0.1, 0.8654573170731708, 0.931, 0.931])
    expect(
      normalizedRailgunScanProgress(observed.at(-1) ?? 0, 'Complete', undefined)
    ).toBe(1)
  })

  it('ignores missing, invalid, and out-of-range regressions', () => {
    expect(normalizedRailgunScanProgress(0.4, 'Updated', undefined)).toBe(0.4)
    expect(normalizedRailgunScanProgress(0.4, 'Updated', Number.NaN)).toBe(0.4)
    expect(normalizedRailgunScanProgress(0.4, 'Updated', -1)).toBe(0.4)
    expect(normalizedRailgunScanProgress(0.4, 'Updated', 3)).toBe(1)
  })
})
