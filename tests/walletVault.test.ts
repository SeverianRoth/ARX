import * as nodeCrypto from 'node:crypto'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import {
  deriveArgon2idKey,
  type DeviceKeyProtector,
  validateNewWalletPassword,
  WalletVaultStore
} from '../src/main/wallet/walletVault'

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const OTHER_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
const PASSWORD = 'Vault-Password-7!ARX'

class TestDeviceKeyProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    return key.toString('base64')
  }

  async unwrapKey(wrappedKey: string): Promise<{ key: Buffer }> {
    return { key: Buffer.from(wrappedKey, 'base64') }
  }
}

async function createVault(): Promise<{
  filePath: string
  vault: WalletVaultStore
}> {
  const directory = await mkdtemp(join(tmpdir(), 'arx-vault-'))
  const filePath = join(directory, 'wallet-vault.json')
  return {
    filePath,
    vault: new WalletVaultStore(
      filePath,
      new TestDeviceKeyProtector(),
      {
        memoryKiB: 8_192,
        passes: 1,
        parallelism: 1,
        tagLength: 32
      }
    )
  }
}

function getProfile() {
  const seed = mnemonicToSeed(MNEMONIC)
  try {
    return derivePublicProfile(seed, {
      createdAt: '2026-01-01T00:00:00.000Z'
    })
  } finally {
    seed.fill(0)
  }
}

function getProfileForMnemonic(mnemonic: string, accountIndex = 0) {
  const seed = mnemonicToSeed(mnemonic)
  try {
    return derivePublicProfile(seed, {
      accountIndex,
      createdAt: '2026-08-11T00:00:00.000Z'
    })
  } finally {
    seed.fill(0)
  }
}

async function writeLegacyDeviceVault(
  filePath: string,
  profile = getProfile()
): Promise<void> {
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const plaintext = Buffer.from(
    JSON.stringify({ version: 1, mnemonic: MNEMONIC }),
    'utf8'
  )
  const canonicalProfile = JSON.stringify({
    version: profile.version,
    id: profile.id,
    accountIndex: profile.accountIndex,
    createdAt: profile.createdAt,
    evmAddress: profile.evmAddress,
    solanaAddress: profile.solanaAddress,
    bitcoin: ['taproot', 'nativeSegwit', 'nestedSegwit', 'legacy'].map(
      (addressType) => ({
        addressType,
        accountPath:
          profile.bitcoin[addressType as keyof typeof profile.bitcoin].accountPath,
        xpub: profile.bitcoin[addressType as keyof typeof profile.bitcoin].xpub,
        receiveIndex:
          profile.bitcoin[addressType as keyof typeof profile.bitcoin].receiveIndex
      })
    )
  })
  const profileDigest = createHash('sha256')
    .update(canonicalProfile)
    .digest('hex')
  const associatedData = Buffer.from(
    `fort-wallet-vault:1:payload:${profileDigest}`,
    'utf8'
  )
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {
      authTagLength: 16
    })
    cipher.setAAD(associatedData)
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final()
    ])
    const tag = cipher.getAuthTag()
    const timestamp = '2026-01-01T00:00:00.000Z'
    await writeFile(
      filePath,
      `${JSON.stringify(
        {
          version: 1,
          profile,
          payload: {
            algorithm: 'aes-256-gcm',
            nonce: nonce.toString('base64'),
            ciphertext: ciphertext.toString('base64'),
            tag: tag.toString('base64')
          },
          createdAt: timestamp,
          updatedAt: timestamp,
          mode: 'device',
          wrappedKey: {
            kind: 'electron-safe-storage',
            ciphertext: key.toString('base64')
          }
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    ciphertext.fill(0)
    tag.fill(0)
  } finally {
    key.fill(0)
    nonce.fill(0)
    plaintext.fill(0)
    associatedData.fill(0)
  }
}

describe('wallet vault cryptographic envelope', () => {
  it('matches a fixed Argon2id vector and Node crypto when available', async () => {
    const salt = Buffer.from('0123456789abcdef', 'utf8')
    const parameters = {
      memoryKiB: 8_192,
      passes: 1,
      parallelism: 1,
      tagLength: 32
    }
    const key = await deriveArgon2idKey(
      'test-password',
      salt,
      parameters,
      'profile-test'
    )
    const associatedData = Buffer.from(
      'arx-wallet-vault:1:argon2id:profile-test',
      'utf8'
    )
    // Node added its Argon2 API after the Node 22 runtime currently pinned for
    // ARX builds. Keep the fixed external vector mandatory on every runtime,
    // and perform the independent native comparison whenever that API exists.
    const native =
      typeof nodeCrypto.argon2Sync === 'function'
        ? nodeCrypto.argon2Sync('argon2id', {
            message: Buffer.from('test-password', 'utf8'),
            nonce: salt,
            parallelism: parameters.parallelism,
            tagLength: parameters.tagLength,
            memory: parameters.memoryKiB,
            passes: parameters.passes,
            associatedData
          })
        : undefined
    try {
      expect(key.toString('hex')).toBe(
        '8e63caffce288289738b725e32e8bcf3a9e5df375bc976f2be649653f4f38c7f'
      )
      if (native) expect(key).toEqual(native)
    } finally {
      key.fill(0)
      native?.fill(0)
      associatedData.fill(0)
      salt.fill(0)
    }
  })

  it('never serializes the mnemonic and authenticates the encrypted payload', async () => {
    const { filePath, vault } = await createVault()
    await vault.createDeviceVault(MNEMONIC, getProfile())

    const serialized = await readFile(filePath, 'utf8')
    expect(serialized).not.toContain(MNEMONIC)
    expect(serialized).not.toContain('abandon abandon')
    expect(await vault.unlockDevice()).toBe(MNEMONIC)
  })

  it('upgrades a legacy one-phrase vault by preserving that phrase as 0zk during public rotation', async () => {
    const { filePath, vault } = await createVault()
    const originalProfile = getProfileForMnemonic(MNEMONIC, 3)
    await vault.createDeviceVault(MNEMONIC, originalProfile)
    const replacementProfile = getProfileForMnemonic(OTHER_MNEMONIC)

    await vault.replacePublicMnemonicWithCommit(
      OTHER_MNEMONIC,
      replacementProfile,
      undefined,
      async () => undefined
    )

    expect(await vault.unlockDeviceSecrets()).toEqual({
      mnemonic: OTHER_MNEMONIC,
      privacyMnemonic: MNEMONIC,
      privacyProfileId: originalProfile.id
    })
    expect(await vault.revealPrivacyMnemonic()).toBe(MNEMONIC)
    const serialized = await readFile(filePath, 'utf8')
    expect(serialized).not.toContain(MNEMONIC)
    expect(serialized).not.toContain(OTHER_MNEMONIC)
  })

  it('preserves password mode and rolls back a failed split-identity replacement', async () => {
    const { vault } = await createVault()
    await vault.createDeviceVault(MNEMONIC, getProfile(), MNEMONIC)
    await vault.enablePassword(PASSWORD)
    const replacementProfile = getProfileForMnemonic(OTHER_MNEMONIC)

    await expect(
      vault.replacePublicMnemonicWithCommit(
        OTHER_MNEMONIC,
        replacementProfile,
        'incorrect-password',
        async () => undefined
      )
    ).rejects.toThrow(/password/iu)
    expect(await vault.unlockPasswordSecrets(PASSWORD)).toEqual({
      mnemonic: MNEMONIC,
      privacyMnemonic: MNEMONIC,
      privacyProfileId: getProfile().id
    })

    await expect(
      vault.replacePublicMnemonicWithCommit(
        OTHER_MNEMONIC,
        replacementProfile,
        PASSWORD,
        async () => {
          throw new Error('simulated public-state failure')
        }
      )
    ).rejects.toThrow(/simulated public-state failure/iu)
    expect(await vault.unlockPasswordSecrets(PASSWORD)).toEqual({
      mnemonic: MNEMONIC,
      privacyMnemonic: MNEMONIC,
      privacyProfileId: getProfile().id
    })

    await vault.replacePublicMnemonicWithCommit(
      OTHER_MNEMONIC,
      replacementProfile,
      PASSWORD,
      async () => undefined
    )
    expect((await vault.getMetadata())?.mode).toBe('password')
    expect(await vault.unlockPasswordSecrets(PASSWORD)).toEqual({
      mnemonic: OTHER_MNEMONIC,
      privacyMnemonic: MNEMONIC,
      privacyProfileId: getProfile().id
    })
  })

  it('authenticates pre-ARX device vaults without weakening new vault writes', async () => {
    const legacy = await createVault()
    await writeLegacyDeviceVault(legacy.filePath)
    expect(await legacy.vault.unlockDevice()).toBe(MNEMONIC)

    const legacyDocument = JSON.parse(
      await readFile(legacy.filePath, 'utf8')
    ) as { profile: { id: string } }
    legacyDocument.profile.id = '0'.repeat(24)
    await writeFile(
      legacy.filePath,
      `${JSON.stringify(legacyDocument, null, 2)}\n`,
      'utf8'
    )
    await expect(legacy.vault.unlockDevice()).rejects.toThrow(/could not unlock/iu)

    const current = await createVault()
    await current.vault.createDeviceVault(MNEMONIC, getProfile())
    const serialized = await readFile(current.filePath, 'utf8')
    expect(serialized).not.toContain('fort-wallet-vault')
    expect(await current.vault.unlockDevice()).toBe(MNEMONIC)
  })

  it('removes the device wrapping path when password protection is enabled', async () => {
    const { filePath, vault } = await createVault()
    await vault.createDeviceVault(MNEMONIC, getProfile())
    await vault.enablePassword(PASSWORD)

    const serialized = await readFile(filePath, 'utf8')
    expect(serialized).toContain('"mode": "password"')
    expect(serialized).not.toContain('electron-safe-storage')
    await expect(vault.unlockPassword('not-the-password')).rejects.toThrow(
      /incorrect password/iu
    )
    expect(await vault.unlockPassword(PASSWORD)).toBe(MNEMONIC)
  })

  it('rejects an oversized vault before parsing its contents', async () => {
    const { filePath, vault } = await createVault()
    await writeFile(filePath, 'x'.repeat(1024 * 1024 + 1), 'utf8')

    await expect(vault.getMetadata()).rejects.toThrow(
      /wallet vault is invalid or unreadable/iu
    )
  })

  it.each(['nonce', 'ciphertext', 'tag'] as const)(
    'rejects payload %s tampering',
    async (field) => {
      const { filePath, vault } = await createVault()
      await vault.createDeviceVault(MNEMONIC, getProfile())
      const document = JSON.parse(await readFile(filePath, 'utf8')) as {
        payload: Record<'nonce' | 'ciphertext' | 'tag', string>
      }
      const bytes = Buffer.from(document.payload[field], 'base64')
      bytes[0] ^= 1
      document.payload[field] = bytes.toString('base64')
      bytes.fill(0)
      await writeFile(filePath, `${JSON.stringify(document, null, 2)}\n`, 'utf8')

      await expect(vault.unlockDevice()).rejects.toThrow(/could not unlock/iu)
    }
  )

  it('binds the encrypted payload to the complete public profile', async () => {
    const { filePath, vault } = await createVault()
    await vault.createDeviceVault(MNEMONIC, getProfile())
    const document = JSON.parse(await readFile(filePath, 'utf8')) as {
      profile: {
        evmAddress: string
        bitcoin: { taproot: { receiveIndex: number } }
      }
    }
    document.profile.evmAddress = '0x0000000000000000000000000000000000000001'
    await writeFile(filePath, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    await expect(vault.unlockDevice()).rejects.toThrow(/could not unlock/iu)

    document.profile.evmAddress = getProfile().evmAddress
    document.profile.bitcoin.taproot.receiveIndex = 1
    await writeFile(filePath, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    await expect(vault.unlockDevice()).rejects.toThrow(/could not unlock/iu)
  })

  it('migrates a legacy fort-wallet-vault device vault cleanly when enabling a password', async () => {
    const { filePath, vault } = await createVault()
    await writeLegacyDeviceVault(filePath)
    expect(await vault.unlockDevice()).toBe(MNEMONIC)

    await vault.enablePassword(PASSWORD)
    expect(await vault.unlockPassword(PASSWORD)).toBe(MNEMONIC)
  })

  it('rotates the data key and re-encrypts the seed payload on password transitions', async () => {
    const { filePath, vault } = await createVault()
    await vault.createDeviceVault(MNEMONIC, getProfile())
    const original = JSON.parse(await readFile(filePath, 'utf8')) as {
      payload: unknown
      wrappedKey: unknown
    }

    await vault.enablePassword(PASSWORD)
    const passwordProtected = JSON.parse(
      await readFile(filePath, 'utf8')
    ) as {
      payload: unknown
      wrappedKey: unknown
    }
    expect(passwordProtected.payload).not.toEqual(original.payload)
    expect(passwordProtected.wrappedKey).not.toEqual(original.wrappedKey)

    await vault.changePassword(PASSWORD, 'Changed-Vault-Password')
    const changed = JSON.parse(await readFile(filePath, 'utf8')) as {
      payload: unknown
      wrappedKey: unknown
    }
    expect(changed.payload).not.toEqual(passwordProtected.payload)
    expect(changed.wrappedKey).not.toEqual(passwordProtected.wrappedKey)
    await expect(vault.unlockPassword(PASSWORD)).rejects.toThrow(
      /incorrect password/iu
    )
    expect(await vault.unlockPassword('Changed-Vault-Password')).toBe(MNEMONIC)

    await vault.disablePassword('Changed-Vault-Password')
    const deviceProtected = JSON.parse(
      await readFile(filePath, 'utf8')
    ) as {
      mode: string
      payload: unknown
      wrappedKey: unknown
    }
    expect(deviceProtected.mode).toBe('device')
    expect(deviceProtected.payload).not.toEqual(changed.payload)
    expect(deviceProtected.wrappedKey).not.toEqual(changed.wrappedKey)
    expect(await vault.unlockDevice()).toBe(MNEMONIC)
  })

  it('canonicalizes valid recovery input and rejects invalid phrases at storage', async () => {
    const { vault } = await createVault()
    const noisy =
      ' ABANDON abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon ABOUT '
    await vault.createDeviceVault(noisy, getProfile())
    expect(await vault.unlockDevice()).toBe(MNEMONIC)

    const second = await createVault()
    await expect(
      second.vault.createDeviceVault('not a recovery phrase', getProfile())
    ).rejects.toThrow(/invalid BIP39/iu)
  })

  it('requires eight characters without composition rules', () => {
    expect(() => validateNewWalletPassword('12345678')).not.toThrow()
    expect(() => validateNewWalletPassword('abcdefgh')).not.toThrow()
    expect(() => validateNewWalletPassword('!!!!!!!!')).not.toThrow()
    expect(() => validateNewWalletPassword('🔒🔒🔒🔒🔒🔒🔒🔒')).not.toThrow()
    expect(() => validateNewWalletPassword('1234567')).toThrow(/8/u)
  })
})
