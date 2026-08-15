import { describe, expect, it } from 'vitest'

import { mnemonicToSeed } from '../src/main/wallet/derivation'
import { SessionSigningKeyStore } from '../src/main/wallet/signingKeyStore'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('session signing-key derivation boundary', () => {
  it.each([
    {
      family: 'bitcoin' as const,
      networkId: 'bitcoin-taproot',
      canonicalPath: "m/86'/0'/0'/0/0",
      wrongPath: "m/86'/0'/0'/0/1",
      options: { addressType: 'taproot', change: 0, index: 0 }
    },
    {
      family: 'evm' as const,
      networkId: 'ethereum',
      canonicalPath: "m/44'/60'/0'/0/0",
      wrongPath: "m/44'/60'/0'/0/1",
      options: { addressIndex: 0 }
    },
    {
      family: 'solana' as const,
      networkId: 'solana',
      canonicalPath: "m/44'/501'/0'/0'",
      wrongPath: "m/44'/501'/1'/0'",
      options: {}
    }
  ])(
    'binds $family signer requests to their canonical derivation path',
    async ({ family, networkId, canonicalPath, wrongPath, options }) => {
      const seed = mnemonicToSeed(STANDARD_MNEMONIC)
      const keys = new SessionSigningKeyStore()
      const key = keys.addVault(family, seed, 0)
      try {
        const canonical = await keys.derivePublicAccount({
          chainId: family,
          networkId,
          engine: family === 'evm' ? 'ethers-v6' : 'chain-native',
          key,
          derivationPath: canonicalPath,
          options
        })
        expect(canonical.derivationPath).toBe(canonicalPath)

        await expect(
          keys.derivePublicAccount({
            chainId: family,
            networkId,
            engine: family === 'evm' ? 'ethers-v6' : 'chain-native',
            key,
            derivationPath: wrongPath,
            options
          })
        ).rejects.toMatchObject({ code: 'verification_failed' })
      } finally {
        keys.disposeAll()
      }
    }
  )

  it('rejects derivation indices beyond the BIP32 child-key range', () => {
    const keys = new SessionSigningKeyStore()
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    expect(() => keys.addVault('evm', seed, 0x8000_0000)).toThrow(
      /account index is invalid/iu
    )
    expect(seed.every((byte) => byte === 0)).toBe(true)
  })
})
