/**
 * ARX product-fee policy.
 *
 * These are fixed developer treasury destinations. They must never be
 * replaced with an active user's profile addresses: doing so would refund the
 * fee to the user instead of collecting it. The private 0zk destination is
 * deliberately scoped to RAILGUN public shielding only.
 */
export const ARX_SWAP_FEE_BASIS_POINTS = 20 as const
export const ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS = 50 as const
export const ARX_FEE_BASIS_POINTS_DENOMINATOR = 10_000n

/**
 * THORChain/MAYAChain affiliate fields do not fit inside the standard
 * 80-byte memo carrier used by Bitcoin-family source transactions. Keep those
 * four source families executable without a product fee; every other source
 * retains the ordinary 20-bps native affiliate payout.
 */
export function arxThorMayaAffiliateBasisPoints(
  sourceKind: string
): 0 | typeof ARX_SWAP_FEE_BASIS_POINTS {
  return sourceKind === 'bitcoin' || sourceKind === 'utxo-product'
    ? 0
    : ARX_SWAP_FEE_BASIS_POINTS
}

export const ARX_PUBLIC_TREASURY_ADDRESSES = Object.freeze({
  evm: '0x42d0257861dA6e7076774ce9Ca3D6B2f16C010a3',
  solana: '72yaoUovVNjTdHp5BwfLh8yVufcisWg22MUPNtF3Tdna',
  sui: '0xedc62f370d38f3572b64d1ea8223a41ac35b0bd5c4323fc58593415dd4956f8a',
  bitcoin: 'bc1pnnr45naylwwnpa2ntwhnstz9u0u68n6eng7u5xlfp3skqc3yjujsxa74ld',
  thorchain: 'thor1sv63qslfrmu7z3572jg85gjxu25n86fdyj65mk',
  mayachain: 'maya1sv63qslfrmu7z3572jg85gjxu25n86fdy9ycdx'
} as const)

/** Address family consumed by Mayan's official referrer-address selector. */
export const ARX_MAYAN_REFERRER_ADDRESSES = Object.freeze({
  evm: ARX_PUBLIC_TREASURY_ADDRESSES.evm,
  solana: ARX_PUBLIC_TREASURY_ADDRESSES.solana,
  sui: ARX_PUBLIC_TREASURY_ADDRESSES.sui
} as const)

/** Only RAILGUN shielding fees may use this private treasury. */
export const ARX_RAILGUN_TREASURY_ADDRESS =
  '0zk1qy99jl2mgq607mekjhs09vul23wxtmkg2yc6y6f99ytppwpzr4e3erv7j6fe3z53l7yu7ffj6gc76q72jpqucgs7vyh6z63dkugl5uyumvjwaw9jsn90qw36kvm' as const

export function proportionalFeeAtomic(
  grossAmount: bigint,
  basisPoints: number
): bigint {
  if (grossAmount <= 0n) throw new Error('Fee principal must be positive')
  if (
    !Number.isInteger(basisPoints) ||
    basisPoints <= 0 ||
    basisPoints >= Number(ARX_FEE_BASIS_POINTS_DENOMINATOR)
  ) {
    throw new Error('Fee basis points are outside the admitted range')
  }
  return (
    grossAmount * BigInt(basisPoints)
  ) / ARX_FEE_BASIS_POINTS_DENOMINATOR
}

export function splitProportionalFeeAtomic(
  grossAmount: bigint,
  basisPoints: number
): { readonly feeAmount: bigint; readonly netAmount: bigint } {
  const feeAmount = proportionalFeeAtomic(grossAmount, basisPoints)
  const netAmount = grossAmount - feeAmount
  if (feeAmount <= 0n || netAmount <= 0n) {
    throw new Error('Amount is too small for the configured ARX fee')
  }
  return { feeAmount, netAmount }
}
