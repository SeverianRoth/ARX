import { describe, expect, it } from 'vitest'

import {
  approvalSimulationSucceeded,
  shouldResetExactApproval
} from '../src/main/swap/uniswapApproval'

describe('Uniswap exact approval strategy', () => {
  it('accepts both standard boolean and USDT-style empty success results', () => {
    expect(approvalSimulationSucceeded('0x')).toBe(true)
    expect(approvalSimulationSucceeded(`0x${'0'.repeat(63)}1`)).toBe(true)
    expect(approvalSimulationSucceeded(`0x${'0'.repeat(64)}`)).toBe(false)
    expect(approvalSimulationSucceeded('not-hex')).toBe(false)
  })

  it('resets only a mismatched non-zero allowance rejected by simulation', () => {
    expect(
      shouldResetExactApproval({
        currentAllowance: 20n,
        desiredAllowance: 10n,
        directApprovalSupported: false
      })
    ).toBe(true)
    expect(
      shouldResetExactApproval({
        currentAllowance: 20n,
        desiredAllowance: 10n,
        directApprovalSupported: true
      })
    ).toBe(false)
    expect(
      shouldResetExactApproval({
        currentAllowance: 0n,
        desiredAllowance: 10n,
        directApprovalSupported: false
      })
    ).toBe(false)
    expect(
      shouldResetExactApproval({
        currentAllowance: 10n,
        desiredAllowance: 10n,
        directApprovalSupported: false
      })
    ).toBe(false)
  })
})
