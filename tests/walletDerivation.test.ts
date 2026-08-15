import { describe, expect, it } from 'vitest'

import {
  deriveBtcAddressFromXpub,
  deriveEvmAddress,
  derivePublicProfile,
  deriveSolanaKeypair,
  generateMnemonic,
  getInitialBtcAddresses,
  mnemonicToSeed,
  normalizeMnemonic,
  validateMnemonic
} from '../src/main/wallet/derivation'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('wallet derivation', () => {
  it('generates and validates a BIP39 mnemonic', () => {
    const mnemonic = generateMnemonic()

    expect(mnemonic.split(' ')).toHaveLength(12)
    expect(validateMnemonic(mnemonic)).toBe(true)
    expect(validateMnemonic('not a valid recovery phrase')).toBe(false)
  })

  it('accepts every standard BIP39 entropy size and rejects ambiguous sizes', () => {
    const expectedWordCounts = new Map([
      [128, 12],
      [160, 15],
      [192, 18],
      [224, 21],
      [256, 24]
    ])
    for (const [strength, words] of expectedWordCounts) {
      const mnemonic = generateMnemonic(strength)
      expect(mnemonic.split(' ')).toHaveLength(words)
      expect(validateMnemonic(mnemonic)).toBe(true)
    }
    expect(() => generateMnemonic(129)).toThrow(/entropy strength/iu)
    expect(() => generateMnemonic(0)).toThrow(/entropy strength/iu)
  })

  it('canonicalizes recovery input and matches the official BIP39 seed vector', () => {
    const noisyMnemonic =
      '  ABANDON\tABANDON  ABANDON abandon abandon abandon abandon abandon abandon abandon abandon ABOUT  '
    expect(normalizeMnemonic(noisyMnemonic)).toBe(STANDARD_MNEMONIC)
    const seed = mnemonicToSeed(noisyMnemonic)
    try {
      expect(seed.toString('hex')).toBe(
        '5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4'
      )
    } finally {
      seed.fill(0)
    }
  })

  it('rejects out-of-range child and account indices before derivation', () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    try {
      expect(() => deriveEvmAddress(seed, 0x8000_0000)).toThrow(
        /between 0 and/iu
      )
      expect(() => deriveSolanaKeypair(seed, -1)).toThrow(/between 0 and/iu)
      expect(() =>
        derivePublicProfile(seed, { accountIndex: 0x8000_0000 })
      ).toThrow(/between 0 and/iu)
    } finally {
      seed.fill(0)
    }
  })

  it('matches the official BIP86 first receiving address vector', () => {
    const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC), {
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    const addresses = getInitialBtcAddresses(profile)

    expect(addresses.taproot).toBe(
      'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'
    )
    expect(addresses.nativeSegwit).toBe(
      'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
    )
    expect(addresses.nestedSegwit).toBe('37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf')
    expect(addresses.legacy).toBe('1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA')
  })

  it('derives public child addresses from the stored account xpub', () => {
    const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC))

    expect(deriveBtcAddressFromXpub(profile.bitcoin.taproot, 0, 1)).toBe(
      'bc1p4qhjn9zdvkux4e44uhx8tc55attvtyu358kutcqkudyccelu0was9fqzwh'
    )
    expect(deriveBtcAddressFromXpub(profile.bitcoin.taproot, 1, 0)).toBe(
      'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7'
    )
  })

  it('derives standard EVM and Solana accounts deterministically', () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const solana = deriveSolanaKeypair(seed)
    try {
      expect(deriveEvmAddress(seed)).toBe(
        '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
      )
      expect(solana.publicKey.toBase58()).toBe(
        'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
      )
    } finally {
      solana.secretKey.fill(0)
      seed.fill(0)
    }
  })

  it('keeps the same public profile identity across restores', () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const first = derivePublicProfile(seed, {
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    const restored = derivePublicProfile(seed, {
      createdAt: '2027-01-01T00:00:00.000Z'
    })

    expect(restored.id).toBe(first.id)
    seed.fill(0)
  })
})
