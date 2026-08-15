import { describe, expect, it } from 'vitest'

import {
  createIssuedAsset,
  issuedAtomicToDecimal,
  issuedDecimalToAtomic,
  rlusdAsset
} from '../amounts'
import {
  decodeXrpAddress,
  encodeXrpXAddress,
  parseDestinationTag,
  resolvePaymentDestination
} from '../address'
import {
  XRP_ISSUED_ATOMIC_DECIMALS,
  XRP_NETWORKS,
  XRP_RLUSD_CURRENCY
} from '../types'

const CLASSIC = 'rnBFvgZphmN39GWzUJeUitaP22Fr9be75H'
const MAIN_TAG_12345 = 'X76UnYEMbQfEs3mUqgtjp4zFy9exgThRj7XVZ6UxsdrBptF'
const MAIN_NO_TAG = 'X76UnYEMbQfEs3mUqgtjp4zFy9exgSxWAqcQwu9z2r5d7Tm'

describe('XRP address and destination-tag handling', () => {
  it('matches the pinned Wallet Core classic/X-address vectors', () => {
    expect(decodeXrpAddress(CLASSIC, XRP_NETWORKS['xrp-mainnet'])).toMatchObject({
      format: 'classic',
      classicAddress: CLASSIC,
      tag: undefined
    })
    expect(
      decodeXrpAddress(MAIN_TAG_12345, XRP_NETWORKS['xrp-mainnet'])
    ).toEqual({
      input: MAIN_TAG_12345,
      format: 'x-address',
      classicAddress: CLASSIC,
      tag: 12_345,
      test: false
    })
    expect(
      encodeXrpXAddress(CLASSIC, 12_345, XRP_NETWORKS['xrp-mainnet'])
    ).toBe(MAIN_TAG_12345)
  })

  it('preserves tag zero and rejects ambiguous, conflicting, and malformed tags', () => {
    const zero = encodeXrpXAddress(CLASSIC, 0, XRP_NETWORKS['xrp-mainnet'])
    expect(decodeXrpAddress(zero).tag).toBe(0)
    expect(parseDestinationTag('4294967295')).toBe(4_294_967_295)
    expect(() => parseDestinationTag('4294967296')).toThrowError(
      expect.objectContaining({ code: 'invalid_request' })
    )
    expect(() => parseDestinationTag('1e2')).toThrow()
    expect(() => parseDestinationTag(' 1')).toThrow()
    expect(() =>
      resolvePaymentDestination({
        address: MAIN_TAG_12345,
        memo: '999',
        network: XRP_NETWORKS['xrp-mainnet']
      })
    ).toThrowError(/conflicts/u)
    expect(() =>
      resolvePaymentDestination({
        address: MAIN_NO_TAG,
        memo: '1',
        network: XRP_NETWORKS['xrp-mainnet']
      })
    ).toThrowError(/tagless X-address/u)
    expect(() => decodeXrpAddress(`${CLASSIC}x`)).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
  })
})

describe('XRP issued-asset exact accounting and RLUSD identity', () => {
  it('round-trips the full XRPL exponent range through exact integers', () => {
    const values = ['0', '1', '12.5', '0.000000000000001', '1e-81', '1e20']
    for (const value of values) {
      const atomic = issuedDecimalToAtomic(value)
      expect(issuedDecimalToAtomic(issuedAtomicToDecimal(atomic))).toBe(atomic)
    }
    expect(issuedDecimalToAtomic('1')).toBe(
      10n ** BigInt(XRP_ISSUED_ATOMIC_DECIMALS)
    )
    expect(issuedDecimalToAtomic('-2.5')).toBe(
      -(25n * 10n ** BigInt(XRP_ISSUED_ATOMIC_DECIMALS - 1))
    )
    expect(() =>
      issuedAtomicToDecimal('12345678901234567')
    ).toThrowError(expect.objectContaining({ code: 'invalid_amount' }))
    expect(() => issuedDecimalToAtomic('1e96')).toThrowError(
      expect.objectContaining({ code: 'verification_failed' })
    )
    expect(() => issuedDecimalToAtomic('1.2345678901234567')).toThrowError(
      expect.objectContaining({ code: 'verification_failed' })
    )
  })

  it('accepts only the official network-specific RLUSD currency and issuer', () => {
    const mainnet = rlusdAsset('xrp-mainnet')
    expect(mainnet).toMatchObject({
      currency: XRP_RLUSD_CURRENCY,
      issuer: 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De',
      symbol: 'RLUSD',
      verifiedRlusd: true
    })
    expect(() =>
      createIssuedAsset({
        currency: XRP_RLUSD_CURRENCY,
        issuer: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        network: XRP_NETWORKS['xrp-mainnet']
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
    const lookalike = createIssuedAsset({
      currency: 'USD',
      issuer: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
      network: XRP_NETWORKS['xrp-mainnet']
    })
    expect(lookalike.verifiedRlusd).toBe(false)
    const upper = createIssuedAsset({
      currency: 'USD',
      issuer: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
      network: XRP_NETWORKS['xrp-mainnet']
    })
    const lower = createIssuedAsset({
      currency: 'usd',
      issuer: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
      network: XRP_NETWORKS['xrp-mainnet']
    })
    expect(lower.assetId).not.toBe(upper.assetId)
    expect(() =>
      createIssuedAsset({
        currency: 'XRP',
        issuer: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        network: XRP_NETWORKS['xrp-mainnet']
      })
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }))
  })
})
