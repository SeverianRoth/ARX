import {
  createCipheriv,
  createDecipheriv,
  randomBytes
} from 'node:crypto'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { IKeyValueStorage } from '@walletconnect/keyvaluestorage'
import {
  safeJsonParse,
  safeJsonStringify
} from '@walletconnect/safe-json'
import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

import type { DeviceKeyProtector } from '../wallet/walletVault'

const AES_KEY_BYTES = 32
const AES_NONCE_BYTES = 12
const AES_TAG_BYTES = 16
const STORAGE_AAD = Buffer.from('arx-walletconnect-storage-v1', 'utf8')
const MAX_STORAGE_BYTES = 24 * 1024 * 1024
const MAX_STORAGE_ENTRY_BYTES = 4 * 1024 * 1024
const MAX_STORAGE_ENTRIES = 4_096

const base64Schema = z
  .string()
  .min(4)
  .max(MAX_STORAGE_BYTES * 2)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u)

const storageSchema = z
  .object({
    version: z.literal(1),
    wrappedKey: base64Schema,
    payload: z
      .object({
        algorithm: z.literal('aes-256-gcm'),
        nonce: base64Schema,
        ciphertext: base64Schema,
        tag: base64Schema
      })
      .strict()
  })
  .strict()

interface PersistedStorage {
  version: 1
  wrappedKey: string
  payload: {
    algorithm: 'aes-256-gcm'
    nonce: string
    ciphertext: string
    tag: string
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  )
}

function decodeBase64(value: string, label: string): Buffer {
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length === 0 || decoded.toString('base64') !== value) {
    decoded.fill(0)
    throw new Error(`WalletConnect ${label} is invalid`)
  }
  return decoded
}

function cloneValue<T>(value: T): T {
  return structuredClone(value)
}

function assertStorageEntry(key: string, value: unknown): void {
  if (!key || key.length > 2_048) {
    throw new Error('WalletConnect storage key is invalid')
  }
  const serialized = safeJsonStringify(value)
  if (
    typeof serialized !== 'string' ||
    Buffer.byteLength(serialized, 'utf8') > MAX_STORAGE_ENTRY_BYTES
  ) {
    throw new Error('WalletConnect storage entry is too large')
  }
}

/**
 * WalletKit's official Node storage is plaintext. ARX supplies this compatible
 * storage adapter so pairing symmetric keys and session state are encrypted by
 * a random AES-256-GCM key that is itself wrapped by Windows protected storage.
 */
export class WalletConnectSecureStorage implements IKeyValueStorage {
  readonly #filePath: string
  readonly #protector: DeviceKeyProtector
  readonly #values = new Map<string, unknown>()
  #key: Buffer | null = null
  #wrappedKey: string | null = null
  #initialization: Promise<void> | null = null
  #mutation: Promise<void> = Promise.resolve()

  constructor(filePath: string, protector: DeviceKeyProtector) {
    this.#filePath = filePath
    this.#protector = protector
  }

  async getKeys(): Promise<string[]> {
    await this.#initialize()
    await this.#mutation
    return [...this.#values.keys()]
  }

  async getEntries<T = unknown>(): Promise<[string, T][]> {
    await this.#initialize()
    await this.#mutation
    return [...this.#values.entries()].map(([key, value]) => [
      key,
      cloneValue(value as T)
    ])
  }

  async getItem<T = unknown>(key: string): Promise<T | undefined> {
    await this.#initialize()
    await this.#mutation
    const value = this.#values.get(key)
    return value === undefined ? undefined : cloneValue(value as T)
  }

  async setItem<T = unknown>(key: string, value: T): Promise<void> {
    assertStorageEntry(key, value)
    const cloned = cloneValue(value)
    await this.#initialize()
    await this.#mutate(async () => {
      if (!this.#values.has(key) && this.#values.size >= MAX_STORAGE_ENTRIES) {
        throw new Error('WalletConnect storage has too many entries')
      }
      const hadPrevious = this.#values.has(key)
      const previous = this.#values.get(key)
      this.#values.set(key, cloned)
      try {
        await this.#persist()
      } catch (error) {
        if (hadPrevious) this.#values.set(key, previous)
        else this.#values.delete(key)
        throw error
      }
    })
  }

  async removeItem(key: string): Promise<void> {
    await this.#initialize()
    await this.#mutate(async () => {
      if (!this.#values.has(key)) return
      const previous = this.#values.get(key)
      this.#values.delete(key)
      try {
        await this.#persist()
      } catch (error) {
        this.#values.set(key, previous)
        throw error
      }
    })
  }

  dispose(): void {
    this.#key?.fill(0)
    this.#key = null
    this.#wrappedKey = null
    this.#initialization = null
    this.#values.clear()
  }

  async #initialize(): Promise<void> {
    if (!this.#initialization) {
      const pending = this.#load().catch((error: unknown) => {
        if (this.#initialization === pending) {
          this.#initialization = null
        }
        throw error
      })
      this.#initialization = pending
    }
    return this.#initialization
  }

  async #load(): Promise<void> {
    this.#values.clear()
    try {
      const file = await stat(this.#filePath)
      if (!file.isFile() || file.size > MAX_STORAGE_BYTES) {
        throw new Error('WalletConnect encrypted storage is too large')
      }
      const serialized = await readFile(this.#filePath, 'utf8')
      if (Buffer.byteLength(serialized, 'utf8') > MAX_STORAGE_BYTES) {
        throw new Error('WalletConnect encrypted storage is too large')
      }
      const persisted = storageSchema.parse(JSON.parse(serialized))
      const unwrapped = await this.#protector.unwrapKey(persisted.wrappedKey)
      const key = unwrapped.key
      if (key.length !== AES_KEY_BYTES) {
        key.fill(0)
        throw new Error('WalletConnect storage key has the wrong size')
      }
      try {
        const plaintext = this.#decrypt(persisted, key)
        try {
          const decoded = safeJsonParse(plaintext.toString('utf8'))
          if (
            typeof decoded !== 'object' ||
            decoded === null ||
            Array.isArray(decoded) ||
            Object.getPrototypeOf(decoded) !== Object.prototype
          ) {
            throw new Error('WalletConnect encrypted storage payload is invalid')
          }
          const entries = Object.entries(decoded)
          if (entries.length > MAX_STORAGE_ENTRIES) {
            throw new Error('WalletConnect storage has too many entries')
          }
          for (const [entryKey, value] of entries) {
            assertStorageEntry(entryKey, value)
            this.#values.set(entryKey, value)
          }
        } finally {
          plaintext.fill(0)
        }
        this.#key = key
        this.#wrappedKey = unwrapped.shouldRewrap
          ? await this.#protector.wrapKey(key)
          : persisted.wrappedKey
        if (unwrapped.shouldRewrap) await this.#persist()
      } catch (error) {
        key.fill(0)
        throw error
      }
    } catch (error) {
      if (!isMissing(error)) {
        throw new Error('WalletConnect encrypted storage is unreadable', {
          cause: error
        })
      }
      const key = randomBytes(AES_KEY_BYTES)
      try {
        this.#wrappedKey = await this.#protector.wrapKey(key)
        this.#key = key
      } catch (error) {
        key.fill(0)
        throw error
      }
    }
  }

  #decrypt(persisted: PersistedStorage, key: Buffer): Buffer {
    const nonce = decodeBase64(persisted.payload.nonce, 'nonce')
    const ciphertext = decodeBase64(
      persisted.payload.ciphertext,
      'ciphertext'
    )
    const tag = decodeBase64(persisted.payload.tag, 'authentication tag')
    try {
      if (nonce.length !== AES_NONCE_BYTES || tag.length !== AES_TAG_BYTES) {
        throw new Error('WalletConnect encrypted storage parameters are invalid')
      }
      const decipher = createDecipheriv('aes-256-gcm', key, nonce)
      decipher.setAAD(STORAGE_AAD)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } finally {
      nonce.fill(0)
      ciphertext.fill(0)
      tag.fill(0)
    }
  }

  async #persist(): Promise<void> {
    const key = this.#key
    const wrappedKey = this.#wrappedKey
    if (!key || !wrappedKey) {
      throw new Error('WalletConnect encrypted storage is not initialized')
    }
    const plaintext = Buffer.from(
      safeJsonStringify(Object.fromEntries(this.#values)),
      'utf8'
    )
    if (plaintext.length > MAX_STORAGE_BYTES) {
      plaintext.fill(0)
      throw new Error('WalletConnect encrypted storage is too large')
    }
    const nonce = randomBytes(AES_NONCE_BYTES)
    try {
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(STORAGE_AAD)
      const ciphertext = Buffer.concat([
        cipher.update(plaintext),
        cipher.final()
      ])
      const tag = cipher.getAuthTag()
      try {
        const persisted = storageSchema.parse({
          version: 1,
          wrappedKey,
          payload: {
            algorithm: 'aes-256-gcm',
            nonce: nonce.toString('base64'),
            ciphertext: ciphertext.toString('base64'),
            tag: tag.toString('base64')
          }
        })
        await mkdir(dirname(this.#filePath), {
          recursive: true,
          mode: 0o700
        })
        await writeFileAtomic(
          this.#filePath,
          `${JSON.stringify(persisted, null, 2)}\n`,
          { encoding: 'utf8', mode: 0o600 }
        )
      } finally {
        ciphertext.fill(0)
        tag.fill(0)
      }
    } finally {
      plaintext.fill(0)
      nonce.fill(0)
    }
  }

  async #mutate(operation: () => Promise<void>): Promise<void> {
    const next = this.#mutation.then(operation, operation)
    this.#mutation = next.catch(() => undefined)
    await next
  }
}
