import { describe, expect, it } from 'vitest'

import {
  ARX_MAYAN_REFERRER_ADDRESSES,
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  ARX_SWAP_FEE_BASIS_POINTS,
  proportionalFeeAtomic,
  splitProportionalFeeAtomic
} from '../src/shared/arxFees'

describe('ARX fee policy', () => {
  it('keeps public swap treasuries separate from the private shield treasury', () => {
    expect(ARX_SWAP_FEE_BASIS_POINTS).toBe(20)
    expect(ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS).toBe(50)
    expect(Object.values(ARX_PUBLIC_TREASURY_ADDRESSES)).not.toContain(
      ARX_RAILGUN_TREASURY_ADDRESS
    )
    expect(
      Object.values(ARX_PUBLIC_TREASURY_ADDRESSES).some((address) =>
        address.startsWith('0zk')
      )
    ).toBe(false)
    expect(ARX_RAILGUN_TREASURY_ADDRESS.startsWith('0zk')).toBe(true)
    expect(ARX_PUBLIC_TREASURY_ADDRESSES.thorchain).toBe(
      'thor1sv63qslfrmu7z3572jg85gjxu25n86fdyj65mk'
    )
    expect(ARX_PUBLIC_TREASURY_ADDRESSES.mayachain).toBe(
      'maya1sv63qslfrmu7z3572jg85gjxu25n86fdy9ycdx'
    )
    expect(ARX_MAYAN_REFERRER_ADDRESSES).toEqual({
      evm: ARX_PUBLIC_TREASURY_ADDRESSES.evm,
      solana: ARX_PUBLIC_TREASURY_ADDRESSES.solana,
      sui: ARX_PUBLIC_TREASURY_ADDRESSES.sui
    })
  })

  it('uses uncapped integer basis-point splits', () => {
    expect(proportionalFeeAtomic(1_000_000n, 20)).toBe(2_000n)
    expect(splitProportionalFeeAtomic(1_000_000n, 50)).toEqual({
      feeAmount: 5_000n,
      netAmount: 995_000n
    })
    expect(proportionalFeeAtomic(10n ** 18n, 20)).toBe(2n * 10n ** 15n)
  })
})
