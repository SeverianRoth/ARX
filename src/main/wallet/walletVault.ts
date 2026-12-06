import {
  createHash,
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes
} from 'node:crypto'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { argon2idAsync } from '@noble/hashes/argon2.js'
import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

import {
  BTC_ADDRESS_TYPES,
  WALLET_PASSWORD_MAXIMUM_CHARACTERS,
  WALLET_PASSWORD_MINIMUM_CHARACTERS,
  type WalletPublicProfile
} from '../../shared/wallet'
import { parseAnonymousRailgunWalletState } from '../privacy/railgunIdentity'
import { deriveRailgunKeys, readEncryptedRailgunJSON } from '../privacy/railgunStorage'
import { mnemonicToEntropyBytes, normalizeMnemonic, validateMnemonic } from './derivation'
import { walletPublicProfileSchema } from './publicStateStore'

const VAULT_VERSION = 1
const AES_KEY_BYTES = 32
const AES_NONCE_BYTES = 12
const AES_TAG_BYTES = 16
const MAX_VAULT_FILE_BYTES = 1024 * 1024
const LEGACY_DEVICE_PAYLOAD_DOMAIN = 'fort-wallet-vault'
export const DEFAULT_ARGON2ID_PARAMETERS = {
  memoryKiB: 65_536,
  passes: 3,
  parallelism: 4,
  tagLength: AES_KEY_BYTES
} as const

export interface DeviceKeyUnwrapResult {
  key: Buffer
  shouldRewrap?: boolean
}

export interface DeviceKeyProtector {
  wrapKey: (key: Buffer) => Promise<string>
  unwrapKey: (wrappedKey: string) => Promise<DeviceKeyUnwrapResult>
}

export interface Argon2idParameters {
  memoryKiB: number
  passes: number
  parallelism: number
  tagLength: number
}

export interface WalletVaultMetadata {
  version: 1
  mode: 'device' | 'password'
  profile: WalletPublicProfile
  createdAt: string
  updatedAt: string
}

interface EncryptedBox {
  algorithm: 'aes-256-gcm'
  nonce: string
  ciphertext: string
  tag: string
}

interface DeviceWrappedKey {
  kind: 'electron-safe-storage'
  ciphertext: string
}

interface PasswordWrappedKey extends EncryptedBox {
  kind: 'argon2id'
  salt: string
  parameters: Argon2idParameters
}

interface DeviceVault extends WalletVaultMetadata {
  mode: 'device'
  payload: EncryptedBox
  wrappedKey: DeviceWrappedKey
}

interface PasswordVault extends WalletVaultMetadata {
  mode: 'password'
  recoveryBox?: EncryptedBox
  payload: EncryptedBox
  wrappedKey: PasswordWrappedKey
}

type WalletVault = DeviceVault | PasswordVault

const base64Schema = z
  .string()
  .min(4)
  .max(16_384)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u)

const encryptedBoxSchema = z
  .object({
    algorithm: z.literal('aes-256-gcm'),
    nonce: base64Schema,
    ciphertext: base64Schema,
    tag: base64Schema
  })
  .strict()

const argon2idParametersSchema = z
  .object({
    memoryKiB: z.number().int().min(8_192).max(262_144),
    passes: z.number().int().min(1).max(6),
    parallelism: z.number().int().min(1).max(8),
    tagLength: z.literal(AES_KEY_BYTES)
  })
  .strict()

const commonVaultSchema = z.object({
  version: z.literal(VAULT_VERSION),
  profile: walletPublicProfileSchema,
  payload: encryptedBoxSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
})

const deviceVaultSchema = commonVaultSchema
  .extend({
    mode: z.literal('device'),
    wrappedKey: z
      .object({
        kind: z.literal('electron-safe-storage'),
        ciphertext: base64Schema
      })
      .strict()
  })
  .strict()

const passwordVaultSchema = commonVaultSchema
  .extend({
    mode: z.literal('password'),
    recoveryBox: encryptedBoxSchema.optional(),
    wrappedKey: encryptedBoxSchema
      .extend({
        kind: z.literal('argon2id'),
        salt: base64Schema,
        parameters: argon2idParametersSchema
      })
      .strict()
  })
  .strict()

const walletVaultSchema = z.discriminatedUnion('mode', [
  deviceVaultSchema,
  passwordVaultSchema
])

const legacyVaultPayloadSchema = z
  .object({
    version: z.literal(1),
    mnemonic: z.string().min(1).max(2_000)
  })
  .strict()

const splitIdentityVaultPayloadSchema = z
  .object({
    version: z.literal(2),
    mnemonic: z.string().min(1).max(2_000),
    privacyMnemonic: z.string().min(1).max(2_000),
    privacyProfileId: z.string().regex(/^[a-f0-9]{24}$/u)
  })
  .strict()

const vaultPayloadSchema = z.discriminatedUnion('version', [
  legacyVaultPayloadSchema,
  splitIdentityVaultPayloadSchema
])

export interface WalletVaultSecrets {
  /** Recovery phrase for the public wallet profile authenticated by metadata. */
  mnemonic: string
  /** Stable 0zk identity. Legacy payloads intentionally fall back to mnemonic. */
  privacyMnemonic?: string
  /** Original Anonymous public profile ID retained as the private storage salt. */
  privacyProfileId?: string
}

function decodeBase64(value: string, expectedLength?: number): Buffer {
  const decoded = Buffer.from(value, 'base64')
  if (
    decoded.length === 0 ||
    decoded.toString('base64') !== value ||
    (expectedLength !== undefined && decoded.length !== expectedLength)
  ) {
    decoded.fill(0)
    throw new Error('Wallet vault contains an invalid encrypted field')
  }
  return decoded
}

function canonicalMnemonic(mnemonic: string): string {
  const normalized = normalizeMnemonic(mnemonic)
  if (!validateMnemonic(normalized)) {
    throw new Error('Wallet vault contains an invalid BIP39 recovery phrase')
  }
  return normalized
}

function anonymousRecoveryKey(
  mnemonic: string,
  privacyMnemonic: string,
  profileId: string
): Buffer {
  const publicEntropy = mnemonicToEntropyBytes(mnemonic)
  const privacyEntropy = mnemonicToEntropyBytes(privacyMnemonic)
  try {
    return Buffer.from(hkdfSync(
      'sha256', privacyEntropy, publicEntropy,
      'arx:anonymous-password-recovery:v1:' + profileId, AES_KEY_BYTES
    ))
  } finally {
    publicEntropy.fill(0)
    privacyEntropy.fill(0)
  }
}

function wrapAnonymousRecoveryKey(
  secrets: WalletVaultSecrets,
  profile: WalletPublicProfile,
  key: Buffer
): EncryptedBox | undefined {
  if (!secrets.privacyMnemonic) return undefined
  const recoveryKey = anonymousRecoveryKey(secrets.mnemonic, secrets.privacyMnemonic, profile.id)
  try {
    return encryptBox(key, recoveryKey, payloadAssociatedData(profile))
  } finally {
    recoveryKey.fill(0)
  }
}

function payloadAssociatedData(profile: WalletPublicProfile): Buffer {
  return payloadAssociatedDataForDomain(profile, 'arx-wallet-vault')
}

function payloadAssociatedDataForDomain(
  profile: WalletPublicProfile,
  domain: 'arx-wallet-vault' | 'fort-wallet-vault'
): Buffer {
  const canonicalProfile = JSON.stringify({
    version: profile.version,
    id: profile.id,
    accountIndex: profile.accountIndex,
    createdAt: profile.createdAt,
    ...(profile.moneroBirthday
      ? { moneroBirthday: profile.moneroBirthday }
      : {}),
    evmAddress: profile.evmAddress,
    solanaAddress: profile.solanaAddress,
    bitcoin: BTC_ADDRESS_TYPES.map((addressType) => ({
      addressType,
      accountPath: profile.bitcoin[addressType].accountPath,
      xpub: profile.bitcoin[addressType].xpub,
      receiveIndex: profile.bitcoin[addressType].receiveIndex
    }))
  })
  const profileDigest = createHash('sha256')
    .update(canonicalProfile)
    .digest('hex')
  return Buffer.from(
    `${domain}:${VAULT_VERSION}:payload:${profileDigest}`,
    'utf8'
  )
}

function legacyDevicePayloadAssociatedData(
  profile: WalletPublicProfile
): Buffer {
  return payloadAssociatedDataForDomain(
    profile,
    LEGACY_DEVICE_PAYLOAD_DOMAIN
  )
}

function passwordWrapAssociatedData(
  profileId: string,
  parameters: Argon2idParameters,
  salt: string
): Buffer {
  return Buffer.from(
    [
      'arx-wallet-vault',
      VAULT_VERSION,
      'password-wrap',
      profileId,
      parameters.memoryKiB,
      parameters.passes,
      parameters.parallelism,
      parameters.tagLength,
      salt
    ].join(':'),
    'utf8'
  )
}

function encryptBox(
  plaintext: Buffer,
  key: Buffer,
  associatedData: Buffer
): EncryptedBox {
  const nonce = randomBytes(AES_NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, {
    authTagLength: AES_TAG_BYTES
  })
  cipher.setAAD(associatedData)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    algorithm: 'aes-256-gcm',
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64')
  }
}

function decryptBox(
  encrypted: EncryptedBox,
  key: Buffer,
  associatedData: Buffer
): Buffer {
  const nonce = decodeBase64(encrypted.nonce, AES_NONCE_BYTES)
  const ciphertext = decodeBase64(encrypted.ciphertext)
  const tag = decodeBase64(encrypted.tag, AES_TAG_BYTES)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, {
      authTagLength: AES_TAG_BYTES
    })
    decipher.setAAD(associatedData)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } finally {
    nonce.fill(0)
    ciphertext.fill(0)
    tag.fill(0)
  }
}

export async function deriveArgon2idKey(
  password: string,
  salt: Buffer,
  parameters: Argon2idParameters,
  profileId: string
): Promise<Buffer> {
  const message = Buffer.from(password, 'utf8')
  const associatedData = Buffer.from(
    `arx-wallet-vault:${VAULT_VERSION}:argon2id:${profileId}`,
    'utf8'
  )
  let derivedKey: Uint8Array | undefined
  try {
    derivedKey = await argon2idAsync(message, salt, {
      version: 0x13,
      m: parameters.memoryKiB,
      t: parameters.passes,
      p: parameters.parallelism,
      dkLen: parameters.tagLength,
      personalization: associatedData,
      maxmem: parameters.memoryKiB * 1024,
      asyncTick: 10
    })
    return Buffer.from(derivedKey)
  } finally {
    message.fill(0)
    associatedData.fill(0)
    derivedKey?.fill(0)
  }
}

function cloneMetadata(vault: WalletVault): WalletVaultMetadata {
  return {
    version: VAULT_VERSION,
    mode: vault.mode,
    profile: structuredClone(vault.profile),
    createdAt: vault.createdAt,
    updatedAt: vault.updatedAt
  }
}

function normalizePasswordLength(password: string): number {
  return Array.from(password).length
}

export function validateNewWalletPassword(password: string): void {
  const length = normalizePasswordLength(password)
  if (length < WALLET_PASSWORD_MINIMUM_CHARACTERS) {
    throw new Error(
      `Password must contain at least ${WALLET_PASSWORD_MINIMUM_CHARACTERS} characters`
    )
  }
  if (length > WALLET_PASSWORD_MAXIMUM_CHARACTERS) {
    throw new Error(
      `Password cannot exceed ${WALLET_PASSWORD_MAXIMUM_CHARACTERS} characters`
    )
  }
}

export class WalletVaultStore {
  readonly #filePath: string
  readonly #deviceProtector: DeviceKeyProtector
  readonly #argon2idParameters: Argon2idParameters
  #writeQueue: Promise<void> = Promise.resolve()
  #operationQueue: Promise<void> = Promise.resolve()
  #metadataCache:
    | {
        readonly mtimeMs: number
        readonly size: number
        readonly metadata: WalletVaultMetadata
      }
    | null = null

  constructor(
    filePath: string,
    deviceProtector: DeviceKeyProtector,
    argon2idParameters: Argon2idParameters = DEFAULT_ARGON2ID_PARAMETERS
  ) {
    this.#filePath = filePath
    this.#deviceProtector = deviceProtector
    this.#argon2idParameters = argon2idParametersSchema.parse(argon2idParameters)
  }

  async getMetadata(): Promise<WalletVaultMetadata | null> {
    return this.#withExclusive(async () => {
      try {
        const file = await stat(this.#filePath)
        if (!file.isFile() || file.size > MAX_VAULT_FILE_BYTES) {
          this.#metadataCache = null
          throw new Error(
            'Encrypted wallet vault exceeds the safe file-size limit'
          )
        }
        if (
          this.#metadataCache &&
          this.#metadataCache.mtimeMs === file.mtimeMs &&
          this.#metadataCache.size === file.size
        ) {
          return structuredClone(this.#metadataCache.metadata)
        }
        const vault = await this.#readOptional()
        if (!vault) {
          this.#metadataCache = null
          return null
        }
        const metadata = cloneMetadata(vault)
        this.#metadataCache = {
          mtimeMs: file.mtimeMs,
          size: file.size,
          metadata: structuredClone(metadata)
        }
        return metadata
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        ) {
          this.#metadataCache = null
          return null
        }
        this.#metadataCache = null
        throw new Error('ARX wallet vault is invalid or unreadable', {
          cause: error
        })
      }
    })
  }

  async createDeviceVault(
    mnemonic: string,
    profile: WalletPublicProfile,
    privacyMnemonic?: string
  ): Promise<void> {
    await this.#withExclusive(async () => {
      if (await this.#readOptional()) {
        throw new Error('An encrypted wallet vault already exists')
      }
      await this.#replaceVault(
        {
          mnemonic,
          ...(privacyMnemonic
            ? { privacyMnemonic, privacyProfileId: profile.id }
            : {})
        },
        profile,
        'device'
      )
    })
  }

  async unlockDevice(): Promise<string> {
    return (await this.unlockDeviceSecrets()).mnemonic
  }

  async unlockDeviceSecrets(): Promise<WalletVaultSecrets> {
    return this.#withExclusive(async () => {
      const vault = await this.#readRequired()
      if (vault.mode !== 'device') {
        throw new Error('This wallet requires its password')
      }

      let key: Buffer | null = null
      try {
        const unwrapped = await this.#deviceProtector.unwrapKey(
          vault.wrappedKey.ciphertext
        )
        key = unwrapped.key
        const secrets = this.#decryptSecrets(vault, key)
        if (unwrapped.shouldRewrap) {
          const ciphertext = await this.#deviceProtector.wrapKey(key)
          await this.#write({
            ...vault,
            updatedAt: new Date().toISOString(),
            wrappedKey: {
              kind: 'electron-safe-storage',
              ciphertext
            }
          })
        }
        return secrets
      } catch (error) {
        throw new Error('Windows could not unlock the ARX wallet vault', {
          cause: error
        })
      } finally {
        key?.fill(0)
      }
    })
  }

  async unlockPassword(password: string): Promise<string> {
    return (await this.unlockPasswordSecrets(password)).mnemonic
  }

  async unlockPasswordSecrets(password: string): Promise<WalletVaultSecrets> {
    return this.#withExclusive(async () => {
      const vault = await this.#readRequired()
      if (vault.mode !== 'password') {
        throw new Error('This wallet does not have a password')
      }
      let key: Buffer | null = null
      try {
        key = await this.#unwrapPasswordKey(vault, password)
        const secrets = this.#decryptSecrets(vault, key)
        if (!vault.recoveryBox && secrets.privacyMnemonic) {
          await this.#write({
            ...vault,
            recoveryBox: wrapAnonymousRecoveryKey(secrets, vault.profile, key)
          })
        }
        return secrets
      } catch (error) {
        throw new Error('Incorrect password or damaged wallet vault', {
          cause: error
        })
      } finally {
        key?.fill(0)
      }
    })
  }

  async revealMnemonic(password?: string): Promise<string> {
    return (await this.revealSecrets(password)).mnemonic
  }

  async revealPrivacyMnemonic(password?: string): Promise<string> {
    const secrets = await this.revealSecrets(password)
    return secrets.privacyMnemonic ?? secrets.mnemonic
  }

  async revealSecrets(password?: string): Promise<WalletVaultSecrets> {
    const metadata = await this.getMetadata()
    if (!metadata) throw new Error('Encrypted wallet vault is missing')
    if (metadata.mode === 'password') {
      if (!password) throw new Error('Enter the wallet password to reveal the seed')
      return this.unlockPasswordSecrets(password)
    }
    return this.unlockDeviceSecrets()
  }

  async enablePassword(password: string): Promise<void> {
    validateNewWalletPassword(password)
    await this.#withExclusive(async () => {
      const vault = await this.#readRequired()
      if (vault.mode !== 'device') {
        throw new Error('A wallet password is already enabled')
      }

      let key: Buffer | null = null
      try {
        key = (await this.#deviceProtector.unwrapKey(vault.wrappedKey.ciphertext)).key
        const secrets = this.#decryptSecrets(vault, key)
        // Rotate the data key and re-encrypt the payload under the current ARX
        // AAD so legacy device vaults migrate cleanly and prior DPAPI backups
        // cannot decrypt the password-protected vault.
        await this.#replaceVault(
          secrets,
          vault.profile,
          'password',
          password,
          vault.createdAt
        )
      } finally {
        key?.fill(0)
      }
    })
  }

  async changePassword(
    currentPassword: string,
    newPassword: string
  ): Promise<WalletVaultSecrets> {
    validateNewWalletPassword(newPassword)
    return this.#withExclusive(async () => {
      const vault = await this.#readRequired()
      if (vault.mode !== 'password') {
        throw new Error('This wallet does not have a password')
      }

      let key: Buffer | null = null
      let secrets: WalletVaultSecrets
      try {
        key = await this.#unwrapPasswordKey(vault, currentPassword)
        secrets = this.#decryptSecrets(vault, key)
      } catch (error) {
        key?.fill(0)
        throw new Error('Current password is incorrect', { cause: error })
      }
      try {
        await this.#replaceVault(
          secrets,
          vault.profile,
          'password',
          newPassword,
          vault.createdAt
        )
        return secrets
      } finally {
        key.fill(0)
      }
    })
  }

  async disablePassword(currentPassword: string): Promise<void> {
    await this.#withExclusive(async () => {
      const vault = await this.#readRequired()
      if (vault.mode !== 'password') {
        throw new Error('This wallet does not have a password')
      }

      let key: Buffer | null = null
      let secrets: WalletVaultSecrets
      try {
        key = await this.#unwrapPasswordKey(vault, currentPassword)
        secrets = this.#decryptSecrets(vault, key)
      } catch (error) {
        key?.fill(0)
        throw new Error('Current password is incorrect', { cause: error })
      }
      try {
        await this.#replaceVault(
          secrets,
          vault.profile,
          'device',
          undefined,
          vault.createdAt
        )
      } finally {
        key.fill(0)
      }
    })
  }

  async recoverWithMnemonic(
    mnemonic: string,
    profile: WalletPublicProfile,
    password?: string
  ): Promise<void> {
    if (password !== undefined) validateNewWalletPassword(password)
    await this.#withExclusive(() =>
      this.#replaceVault(
        { mnemonic }, profile, password === undefined ? 'device' : 'password', password
      )
    )
  }

  async recoverAnonymousPassword(
    mnemonic: string,
    privacyMnemonic: string,
    profile: WalletPublicProfile,
    derivedPrivacyProfileId: string,
    verifiedSessionPrivacyId: string | undefined,
    password?: string
  ): Promise<string> {
    if (password !== undefined) validateNewWalletPassword(password)
    return this.#withExclusive(async () => {
      const vault = await this.#readRequired()
      if (vault.mode !== 'password' || vault.profile.id !== profile.id) {
        throw new Error('Anonymous wallet changed during recovery')
      }
      let privacyProfileId: string
      if (vault.recoveryBox) {
        const recoveryKey = anonymousRecoveryKey(mnemonic, privacyMnemonic, vault.profile.id)
        let key: Buffer | undefined
        try {
          key = decryptBox(vault.recoveryBox, recoveryKey, payloadAssociatedData(vault.profile))
          const secrets = this.#decryptSecrets(vault, key)
          if (
            secrets.mnemonic !== mnemonic ||
            secrets.privacyMnemonic !== privacyMnemonic ||
            !secrets.privacyProfileId
          ) {
            throw new Error('Recovery identity mismatch')
          }
          privacyProfileId = secrets.privacyProfileId
        } catch {
          throw new Error('The backup phrases do not match this Anonymous wallet')
        } finally {
          recoveryKey.fill(0)
          key?.fill(0)
        }
      } else if (verifiedSessionPrivacyId) {
        privacyProfileId = verifiedSessionPrivacyId
      } else if (mnemonic === privacyMnemonic &&
        Buffer.byteLength(vault.payload.ciphertext, 'base64') ===
          Buffer.byteLength(JSON.stringify({ version: 1, mnemonic }))) {
        // Pre-split vaults have exactly one phrase. A split payload with the
        // verified public phrase is always longer, even before a public rotation.
        privacyProfileId = vault.profile.id
      } else {
        const entropy = mnemonicToEntropyBytes(privacyMnemonic)
        const keys = deriveRailgunKeys(entropy, derivedPrivacyProfileId)
        entropy.fill(0)
        try {
          const value = await readEncryptedRailgunJSON<unknown>(
            join(dirname(this.#filePath), 'railgun', 'state.json.enc'), keys.stateKey, 'wallet-state'
          )
          if (!value) {
            throw new Error('This older vault needs one password unlock or its original 0zk wallet state to verify the backup phrases')
          }
          privacyProfileId = parseAnonymousRailgunWalletState(value, derivedPrivacyProfileId).profileId
        } finally {
          keys.wipe()
        }
      }
      await this.#replaceVault(
        { mnemonic, privacyMnemonic, privacyProfileId },
        vault.profile,
        password === undefined ? 'device' : 'password',
        password,
        vault.createdAt
      )
      return privacyProfileId
    })
  }

  async replaceDeviceVaultWithCommit(
    mnemonic: string,
    profile: WalletPublicProfile,
    commit: () => Promise<void>
  ): Promise<void> {
    await this.#withExclusive(async () => {
      const previousVault = await this.#readRequired()
      await this.#replaceVault({ mnemonic }, profile, 'device')
      try {
        await commit()
      } catch (commitError) {
        try {
          await this.#write(previousVault)
        } catch (rollbackError) {
          throw new AggregateError(
            [commitError, rollbackError],
            'Wallet replacement failed and ARX could not restore the previous encrypted vault'
          )
        }
        throw commitError
      }
    })
  }

  /**
   * Replaces only the public identity while preserving the original 0zk
   * phrase. A legacy one-phrase Anonymous vault is upgraded by treating its
   * existing phrase as the permanent privacy phrase before the public phrase
   * changes. Password mode and its password are preserved.
   */
  async replacePublicMnemonicWithCommit(
    mnemonic: string,
    profile: WalletPublicProfile,
    password: string | undefined,
    commit: () => Promise<void>
  ): Promise<void> {
    await this.#withExclusive(async () => {
      const previousVault = await this.#readRequired()
      let key: Buffer | null = null
      try {
        if (previousVault.mode === 'device') {
          key = (
            await this.#deviceProtector.unwrapKey(
              previousVault.wrappedKey.ciphertext
            )
          ).key
        } else {
          if (!password) {
            throw new Error(
              'Enter the wallet password to create a new Anonymous public wallet'
            )
          }
          try {
            key = await this.#unwrapPasswordKey(previousVault, password)
          } catch (error) {
            throw new Error('Current password is incorrect', { cause: error })
          }
        }

        const previousSecrets = this.#decryptSecrets(previousVault, key)
        await this.#replaceVault(
          {
            mnemonic,
            privacyMnemonic:
              previousSecrets.privacyMnemonic ?? previousSecrets.mnemonic,
            privacyProfileId:
              previousSecrets.privacyProfileId ?? previousVault.profile.id
          },
          profile,
          previousVault.mode,
          password,
          previousVault.createdAt
        )
        try {
          await commit()
        } catch (commitError) {
          try {
            await this.#write(previousVault)
          } catch (rollbackError) {
            throw new AggregateError(
              [commitError, rollbackError],
              'Anonymous public-wallet replacement failed and ARX could not restore the previous encrypted vault'
            )
          }
          throw commitError
        }
      } finally {
        key?.fill(0)
      }
    })
  }

  async #replaceVault(
    secrets: WalletVaultSecrets,
    profile: WalletPublicProfile,
    mode: 'device' | 'password',
    password?: string,
    createdAt?: string
  ): Promise<void> {
    const key = randomBytes(AES_KEY_BYTES)
    try {
      await this.#replaceVaultWithKey(
        secrets,
        profile,
        mode,
        key,
        createdAt,
        password
      )
    } finally {
      key.fill(0)
    }
  }

  async #replaceVaultWithKey(
    secrets: WalletVaultSecrets,
    profile: WalletPublicProfile,
    mode: 'device' | 'password',
    key: Buffer,
    createdAt?: string,
    password?: string
  ): Promise<void> {
    const normalizedMnemonic = canonicalMnemonic(secrets.mnemonic)
    const normalizedPrivacyMnemonic = secrets.privacyMnemonic
      ? canonicalMnemonic(secrets.privacyMnemonic)
      : undefined
    if (
      normalizedPrivacyMnemonic &&
      !/^[a-f0-9]{24}$/u.test(secrets.privacyProfileId ?? '')
    ) {
      throw new Error('Anonymous 0zk profile identity is invalid')
    }
    const plaintext = Buffer.from(
      JSON.stringify(
        normalizedPrivacyMnemonic
          ? {
              version: 2,
              mnemonic: normalizedMnemonic,
              privacyMnemonic: normalizedPrivacyMnemonic,
              privacyProfileId: secrets.privacyProfileId
            }
          : { version: 1, mnemonic: normalizedMnemonic }
      ),
      'utf8'
    )
    try {
      const payload = encryptBox(
        plaintext,
        key,
        payloadAssociatedData(profile)
      )
      const now = new Date().toISOString()
      const common = {
        version: 1 as const,
        profile: structuredClone(profile),
        payload,
        createdAt: createdAt ?? now,
        updatedAt: now
      }
      const vault: WalletVault =
        mode === 'device'
          ? {
              ...common,
              mode,
              wrappedKey: {
                kind: 'electron-safe-storage',
                ciphertext: await this.#deviceProtector.wrapKey(key)
              }
            }
          : {
              ...common,
              mode,
              recoveryBox: wrapAnonymousRecoveryKey(secrets, profile, key),
              wrappedKey: await this.#wrapPasswordKey(
                key,
                password ?? '',
                profile.id
              )
            }
      await this.#write(vault)
    } finally {
      plaintext.fill(0)
    }
  }

  async #wrapPasswordKey(
    key: Buffer,
    password: string,
    profileId: string
  ): Promise<PasswordWrappedKey> {
    const salt = randomBytes(16)
    const saltString = salt.toString('base64')
    let derivedKey: Buffer | null = null
    try {
      derivedKey = await deriveArgon2idKey(
        password,
        salt,
        this.#argon2idParameters,
        profileId
      )
      const encrypted = encryptBox(
        key,
        derivedKey,
        passwordWrapAssociatedData(
          profileId,
          this.#argon2idParameters,
          saltString
        )
      )
      return {
        kind: 'argon2id',
        salt: saltString,
        parameters: { ...this.#argon2idParameters },
        ...encrypted
      }
    } finally {
      salt.fill(0)
      derivedKey?.fill(0)
    }
  }

  async #unwrapPasswordKey(
    vault: PasswordVault,
    password: string
  ): Promise<Buffer> {
    const salt = decodeBase64(vault.wrappedKey.salt, 16)
    let derivedKey: Buffer | null = null
    try {
      derivedKey = await deriveArgon2idKey(
        password,
        salt,
        vault.wrappedKey.parameters,
        vault.profile.id
      )
      const key = decryptBox(
        vault.wrappedKey,
        derivedKey,
        passwordWrapAssociatedData(
          vault.profile.id,
          vault.wrappedKey.parameters,
          vault.wrappedKey.salt
        )
      )
      if (key.length !== AES_KEY_BYTES) {
        key.fill(0)
        throw new Error('Wallet vault key has an invalid length')
      }
      return key
    } finally {
      salt.fill(0)
      derivedKey?.fill(0)
    }
  }

  #decryptSecrets(vault: WalletVault, key: Buffer): WalletVaultSecrets {
    const plaintext = this.#decryptPayload(vault, key)
    try {
      const payload = vaultPayloadSchema.parse(
        JSON.parse(plaintext.toString('utf8'))
      )
      const mnemonic = canonicalMnemonic(payload.mnemonic)
      return payload.version === 2
        ? {
            mnemonic,
            privacyMnemonic: canonicalMnemonic(payload.privacyMnemonic),
            privacyProfileId: payload.privacyProfileId
          }
        : { mnemonic }
    } finally {
      plaintext.fill(0)
    }
  }

  #authenticatePayload(vault: WalletVault, key: Buffer): void {
    const plaintext = this.#decryptPayload(vault, key)
    try {
      const payload = vaultPayloadSchema.parse(
        JSON.parse(plaintext.toString('utf8'))
      )
      canonicalMnemonic(payload.mnemonic)
      if (payload.version === 2) canonicalMnemonic(payload.privacyMnemonic)
    } finally {
      plaintext.fill(0)
    }
  }

  #decryptPayload(vault: WalletVault, key: Buffer): Buffer {
    try {
      return decryptBox(
        vault.payload,
        key,
        payloadAssociatedData(vault.profile)
      )
    } catch (currentError) {
      if (vault.mode !== 'device') throw currentError

      // Device vaults created by the pre-ARX prototype used the same DPAPI
      // wrapping, AES-256-GCM envelope, and complete-profile digest under the
      // former local namespace. This narrow fallback is read-only compatibility
      // for those already-created vaults. New vaults always use the ARX domain,
      // and the engine still verifies the decrypted seed against every public
      // profile field before accepting a session.
      try {
        return decryptBox(
          vault.payload,
          key,
          legacyDevicePayloadAssociatedData(vault.profile)
        )
      } catch (legacyError) {
        throw new AggregateError(
          [currentError, legacyError],
          'Wallet payload authentication failed'
        )
      }
    }
  }

  async #readOptional(): Promise<WalletVault | null> {
    try {
      const file = await stat(this.#filePath)
      if (!file.isFile() || file.size > MAX_VAULT_FILE_BYTES) {
        throw new Error('Encrypted wallet vault exceeds the safe file-size limit')
      }
      const serialized = await readFile(this.#filePath, 'utf8')
      if (Buffer.byteLength(serialized, 'utf8') > MAX_VAULT_FILE_BYTES) {
        throw new Error('Encrypted wallet vault exceeds the safe file-size limit')
      }
      return walletVaultSchema.parse(JSON.parse(serialized)) as WalletVault
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return null
      }
      throw new Error('ARX wallet vault is invalid or unreadable', {
        cause: error
      })
    }
  }

  async #readRequired(): Promise<WalletVault> {
    const vault = await this.#readOptional()
    if (!vault) throw new Error('Encrypted wallet vault is missing')
    return vault
  }

  async #write(vault: WalletVault): Promise<void> {
    const validated = walletVaultSchema.parse(vault)
    const serialized = `${JSON.stringify(validated, null, 2)}\n`
    const operation = this.#writeQueue.then(async () => {
      await mkdir(dirname(this.#filePath), {
        recursive: true,
        mode: 0o700
      })
      await writeFileAtomic(this.#filePath, serialized, {
        encoding: 'utf8',
        mode: 0o600
      })
      const file = await stat(this.#filePath)
      this.#metadataCache = {
        mtimeMs: file.mtimeMs,
        size: file.size,
        metadata: cloneMetadata(validated as WalletVault)
      }
    })
    this.#writeQueue = operation.then(
      () => undefined,
      () => undefined
    )
    await operation
  }

  #withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operationQueue.then(operation)
    this.#operationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}
