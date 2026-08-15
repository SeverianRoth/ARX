import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes
} from 'node:crypto'
import { lstat, mkdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

import writeFileAtomic from 'write-file-atomic'

export const ZCASH_STATE_MAX_BYTES = 384 * 1024 * 1024

const ENVELOPE_MAGIC = Buffer.from('ARXZEC01', 'ascii')
const AES_KEY_BYTES = 32
const AES_NONCE_BYTES = 12
const AES_TAG_BYTES = 16
const ENVELOPE_HEADER_BYTES =
  ENVELOPE_MAGIC.byteLength + AES_NONCE_BYTES + AES_TAG_BYTES
const STATE_KEY_INFO = 'ARX Zcash encrypted Zingo state v1'

export type ZcashNetworkId = 'zcash-mainnet'

export interface ZcashStateContext {
  profileId: string
  networkId: ZcashNetworkId
  accountIndex: number
  /** Isolates a bounded scan used to recover one confirmed transparent payout. */
  scanTransactionId?: string
}

export interface ZcashStateStoreOptions {
  maxStateBytes?: number
}

function assertContext(context: ZcashStateContext): void {
  if (
    !/^[a-f0-9]{24}$/u.test(context.profileId) ||
    context.networkId !== 'zcash-mainnet' ||
    !Number.isSafeInteger(context.accountIndex) ||
    context.accountIndex < 0 ||
    context.accountIndex > 0x7fff_ffff ||
    (context.scanTransactionId !== undefined &&
      !/^[a-fA-F0-9]{64}$/u.test(context.scanTransactionId))
  ) {
    throw new Error('Zcash state context is invalid')
  }
}

function assertSecret(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.byteLength !== 64) {
    throw new Error('Zcash state encryption requires 64-byte key material')
  }
}

function contextMaterial(context: ZcashStateContext): Buffer {
  assertContext(context)
  const fields = [
    'arx-zcash-state',
    '1',
    context.profileId,
    context.networkId,
    String(context.accountIndex)
  ]
  if (context.scanTransactionId) {
    fields.push('transaction', context.scanTransactionId.toLowerCase())
  }
  return Buffer.from(
    fields.join('\0'),
    'utf8'
  )
}

function deriveStateKey(secret: Uint8Array, associatedData: Buffer): Buffer {
  assertSecret(secret)
  const salt = createHash('sha256').update(associatedData).digest()
  const info = Buffer.from(STATE_KEY_INFO, 'utf8')
  try {
    return Buffer.from(
      hkdfSync('sha256', secret, salt, info, AES_KEY_BYTES)
    )
  } finally {
    salt.fill(0)
    info.fill(0)
  }
}

export function zcashStateFileName(context: ZcashStateContext): string {
  const material = contextMaterial(context)
  try {
    return `${createHash('sha256').update(material).digest('hex')}.zecstate`
  } finally {
    material.fill(0)
  }
}

/** Derives a Zcash-only in-memory state secret without retaining the root seed. */
export function deriveZcashStateSecret(
  context: ZcashStateContext,
  bip39Seed: Uint8Array
): Buffer {
  if (!(bip39Seed instanceof Uint8Array) || bip39Seed.byteLength !== 64) {
    throw new Error('Zcash state secret derivation requires a 64-byte BIP39 seed')
  }
  const material = contextMaterial(context)
  const salt = createHash('sha256').update(material).digest()
  const info = Buffer.from('ARX Zcash state lease secret v1', 'utf8')
  try {
    return Buffer.from(hkdfSync('sha512', bip39Seed, salt, info, 64))
  } finally {
    material.fill(0)
    salt.fill(0)
    info.fill(0)
  }
}

function isMissingFile(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  )
}

/**
 * Persists Zingo's spend-capable wallet state only inside a context-bound
 * AES-256-GCM envelope. The BIP39 seed is an in-call key source and is never
 * retained by this class.
 */
export class ZcashStateStore {
  readonly #directory: string
  readonly #maxStateBytes: number
  #writeQueue: Promise<void> = Promise.resolve()

  constructor(directory: string, options: ZcashStateStoreOptions = {}) {
    if (!directory) throw new Error('Zcash state directory is required')
    const maximum = options.maxStateBytes ?? ZCASH_STATE_MAX_BYTES
    if (!Number.isSafeInteger(maximum) || maximum < 1) {
      throw new Error('Zcash state size limit is invalid')
    }
    this.#directory = directory
    this.#maxStateBytes = maximum
  }

  filePath(context: ZcashStateContext): string {
    return join(this.#directory, zcashStateFileName(context))
  }

  async read(
    context: ZcashStateContext,
    secret: Uint8Array
  ): Promise<Buffer | null> {
    assertSecret(secret)
    const path = this.filePath(context)
    let metadata
    try {
      metadata = await lstat(path)
    } catch (error) {
      if (isMissingFile(error)) return null
      throw new Error('ARX could not inspect encrypted Zcash state', {
        cause: error
      })
    }
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size <= ENVELOPE_HEADER_BYTES ||
      metadata.size > ENVELOPE_HEADER_BYTES + this.#maxStateBytes
    ) {
      throw new Error('Encrypted Zcash state has an invalid file boundary')
    }

    const envelope = await readFile(path)
    let associatedData: Buffer | undefined
    let key: Buffer | undefined
    try {
      if (
        envelope.byteLength !== metadata.size ||
        !envelope.subarray(0, ENVELOPE_MAGIC.byteLength).equals(ENVELOPE_MAGIC)
      ) {
        throw new Error('Encrypted Zcash state has an invalid envelope')
      }
      const nonceOffset = ENVELOPE_MAGIC.byteLength
      const tagOffset = nonceOffset + AES_NONCE_BYTES
      const ciphertextOffset = tagOffset + AES_TAG_BYTES
      const nonce = envelope.subarray(nonceOffset, tagOffset)
      const tag = envelope.subarray(tagOffset, ciphertextOffset)
      const ciphertext = envelope.subarray(ciphertextOffset)
      if (
        nonce.byteLength !== AES_NONCE_BYTES ||
        tag.byteLength !== AES_TAG_BYTES ||
        ciphertext.byteLength < 1 ||
        ciphertext.byteLength > this.#maxStateBytes
      ) {
        throw new Error('Encrypted Zcash state has an invalid envelope')
      }
      associatedData = contextMaterial(context)
      key = deriveStateKey(secret, associatedData)
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, {
        authTagLength: AES_TAG_BYTES
      })
      decipher.setAAD(associatedData)
      decipher.setAuthTag(tag)
      const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final()
      ])
      if (
        plaintext.byteLength < 1 ||
        plaintext.byteLength > this.#maxStateBytes
      ) {
        plaintext.fill(0)
        throw new Error('Encrypted Zcash state has an invalid plaintext boundary')
      }
      return plaintext
    } catch (error) {
      throw new Error(
        'Encrypted Zcash state failed authentication or belongs to another wallet',
        { cause: error }
      )
    } finally {
      associatedData?.fill(0)
      key?.fill(0)
      envelope.fill(0)
    }
  }

  write(
    context: ZcashStateContext,
    secret: Uint8Array,
    state: Uint8Array
  ): Promise<void> {
    assertSecret(secret)
    if (
      !(state instanceof Uint8Array) ||
      state.byteLength < 1 ||
      state.byteLength > this.#maxStateBytes
    ) {
      throw new Error('Zcash wallet state is outside the encrypted storage boundary')
    }
    const ownedSecret = Buffer.from(secret)
    const ownedState = Buffer.from(state)
    const pending = this.#writeQueue.then(() =>
      this.#write(context, ownedSecret, ownedState)
    )
    this.#writeQueue = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }

  /**
   * Installs seed-recovered state without destroying the prior encrypted
   * envelope. The old envelope remains beside the active file so a native
   * serialization defect can be investigated or recovered later.
   */
  replacePreservingExisting(
    context: ZcashStateContext,
    secret: Uint8Array,
    state: Uint8Array
  ): Promise<boolean> {
    assertSecret(secret)
    if (
      !(state instanceof Uint8Array) ||
      state.byteLength < 1 ||
      state.byteLength > this.#maxStateBytes
    ) {
      throw new Error('Zcash wallet state is outside the encrypted storage boundary')
    }
    const ownedSecret = Buffer.from(secret)
    const ownedState = Buffer.from(state)
    const pending = this.#writeQueue.then(() =>
      this.#replacePreservingExisting(context, ownedSecret, ownedState)
    )
    this.#writeQueue = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }

  async #replacePreservingExisting(
    context: ZcashStateContext,
    secret: Buffer,
    state: Buffer
  ): Promise<boolean> {
    const path = this.filePath(context)
    let backupPath: string | undefined
    let suffix: Buffer | undefined
    try {
      let metadata
      try {
        metadata = await lstat(path)
      } catch (error) {
        if (!isMissingFile(error)) throw error
      }
      if (metadata) {
        if (!metadata.isFile() || metadata.isSymbolicLink()) {
          throw new Error('Encrypted Zcash state has an invalid file boundary')
        }
        suffix = randomBytes(12)
        backupPath = `${path}.recovery-${suffix.toString('hex')}`
        await rename(path, backupPath)
      }
      try {
        await this.#write(context, secret, state)
      } catch (error) {
        if (backupPath) {
          await rename(backupPath, path).catch(() => undefined)
        }
        throw error
      }
      return backupPath !== undefined
    } catch (error) {
      secret.fill(0)
      state.fill(0)
      throw new Error('ARX could not install recovered encrypted Zcash state', {
        cause: error
      })
    } finally {
      suffix?.fill(0)
    }
  }

  async #write(
    context: ZcashStateContext,
    secret: Buffer,
    state: Buffer
  ): Promise<void> {
    let associatedData: Buffer | undefined
    let key: Buffer | undefined
    let nonce: Buffer | undefined
    let ciphertext: Buffer | undefined
    let tag: Buffer | undefined
    let envelope: Buffer | undefined
    try {
      associatedData = contextMaterial(context)
      key = deriveStateKey(secret, associatedData)
      nonce = randomBytes(AES_NONCE_BYTES)
      const cipher = createCipheriv('aes-256-gcm', key, nonce, {
        authTagLength: AES_TAG_BYTES
      })
      cipher.setAAD(associatedData)
      ciphertext = Buffer.concat([cipher.update(state), cipher.final()])
      tag = cipher.getAuthTag()
      envelope = Buffer.concat([
        ENVELOPE_MAGIC,
        nonce,
        tag,
        ciphertext
      ])
      await mkdir(this.#directory, { recursive: true, mode: 0o700 })
      await writeFileAtomic(this.filePath(context), envelope, {
        encoding: undefined,
        fsync: true,
        mode: 0o600
      })
    } catch (error) {
      throw new Error('ARX could not persist encrypted Zcash state', {
        cause: error
      })
    } finally {
      secret.fill(0)
      state.fill(0)
      associatedData?.fill(0)
      key?.fill(0)
      nonce?.fill(0)
      ciphertext?.fill(0)
      tag?.fill(0)
      envelope?.fill(0)
    }
  }
}
