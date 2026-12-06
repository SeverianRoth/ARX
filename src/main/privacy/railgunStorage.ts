import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes
} from 'node:crypto'
import { access, mkdir, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import { lock } from 'proper-lockfile'
import writeFileAtomic from 'write-file-atomic'

const RAILGUN_STORAGE_VERSION = 1
const AES_KEY_BYTES = 32
const AES_NONCE_BYTES = 12
const AES_TAG_BYTES = 16
const MAX_ENCRYPTED_JSON_BYTES = 16 * 1024 * 1024
const WINDOWS_FS_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const WINDOWS_FS_RETRY_ATTEMPTS = 8

async function retryWindowsTransientFs<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      const code =
        error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
      if (
        process.platform !== 'win32' ||
        typeof code !== 'string' ||
        !WINDOWS_FS_RETRY_CODES.has(code) ||
        attempt >= WINDOWS_FS_RETRY_ATTEMPTS
      ) {
        throw error
      }
      await new Promise<void>((resolveDelay) =>
        setTimeout(resolveDelay, attempt * 15)
      )
    }
  }
}

interface EncryptedRailgunEnvelope {
  readonly version: 1
  readonly algorithm: 'aes-256-gcm'
  readonly nonce: string
  readonly ciphertext: string
  readonly tag: string
}

const journalWrites = new Map<string, Promise<void>>()

/** Serialize the complete encrypted read/modify/write across instances and processes. */
export async function withRailgunFileMutation(
  filePath: string,
  entropy: Uint8Array,
  mutate: (entropyCopy: Uint8Array) => Promise<void>
): Promise<void> {
  const path = resolve(filePath)
  const copy = Uint8Array.from(entropy)
  const previous = journalWrites.get(path) ?? Promise.resolve()
  const operation = previous.catch(() => undefined).then(async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const release = await lock(path, {
      realpath: false,
      retries: { retries: 50, minTimeout: 20, maxTimeout: 300, randomize: true }
    })
    try {
      await mutate(copy)
    } finally {
      await release()
    }
  })
  journalWrites.set(path, operation)
  try {
    await operation
  } finally {
    copy.fill(0)
    if (journalWrites.get(path) === operation) journalWrites.delete(path)
  }
}

export interface RailgunDerivedKeys {
  readonly databaseEncryptionKey: string
  readonly stateKey: Buffer
  readonly journalKey: Buffer
  wipe(): void
}

export interface RailgunArtifactStoreLike {
  readonly get: (path: string) => Promise<string | Buffer | null>
  readonly store: (
    directory: string,
    path: string,
    item: string | Uint8Array
  ) => Promise<void>
  readonly exists: (path: string) => Promise<boolean>
}

export interface RailgunArtifactStoreConstructor {
  new (
    get: RailgunArtifactStoreLike['get'],
    store: RailgunArtifactStoreLike['store'],
    exists: RailgunArtifactStoreLike['exists']
  ): RailgunArtifactStoreLike
}

function railgunHkdf(
  entropy: Uint8Array,
  profileId: string,
  purpose: string
): Buffer {
  if (entropy.byteLength < 16 || entropy.byteLength > 64) {
    throw new Error('Anonymous recovery entropy has an invalid length')
  }
  if (!/^[a-zA-Z0-9:_-]{8,160}$/u.test(profileId)) {
    throw new Error('Anonymous profile identity is invalid')
  }
  const salt = createHash('sha256')
    .update(`arx-anonymous-railgun:v${RAILGUN_STORAGE_VERSION}:${profileId}`)
    .digest()
  try {
    return Buffer.from(
      hkdfSync(
        'sha256',
        entropy,
        salt,
        `arx-anonymous-railgun:${purpose}`,
        AES_KEY_BYTES
      )
    )
  } finally {
    salt.fill(0)
  }
}

export function deriveRailgunKeys(
  entropy: Uint8Array,
  profileId: string
): RailgunDerivedKeys {
  const databaseKey = railgunHkdf(entropy, profileId, 'engine-database')
  const stateKey = railgunHkdf(entropy, profileId, 'state')
  const journalKey = railgunHkdf(entropy, profileId, 'operation-journal')
  const databaseEncryptionKey = databaseKey.toString('hex')
  databaseKey.fill(0)
  let wiped = false
  return {
    databaseEncryptionKey,
    stateKey,
    journalKey,
    wipe(): void {
      if (wiped) return
      wiped = true
      stateKey.fill(0)
      journalKey.fill(0)
    }
  }
}

function associatedData(domain: string): Buffer {
  return Buffer.from(
    `arx-anonymous-railgun:v${RAILGUN_STORAGE_VERSION}:${domain}`,
    'utf8'
  )
}

function decodeBase64(value: string, length?: number): Buffer {
  const decoded = Buffer.from(value, 'base64')
  if (
    decoded.byteLength === 0 ||
    decoded.toString('base64') !== value ||
    (length !== undefined && decoded.byteLength !== length)
  ) {
    decoded.fill(0)
    throw new Error('Anonymous RAILGUN storage contains an invalid field')
  }
  return decoded
}

function parseEnvelope(value: unknown): EncryptedRailgunEnvelope {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Reflect.get(value, 'version') !== RAILGUN_STORAGE_VERSION ||
    Reflect.get(value, 'algorithm') !== 'aes-256-gcm' ||
    typeof Reflect.get(value, 'nonce') !== 'string' ||
    typeof Reflect.get(value, 'ciphertext') !== 'string' ||
    typeof Reflect.get(value, 'tag') !== 'string'
  ) {
    throw new Error('Anonymous RAILGUN storage envelope is invalid')
  }
  return value as EncryptedRailgunEnvelope
}

export async function writeEncryptedRailgunJSON(
  filePath: string,
  key: Buffer,
  domain: string,
  value: unknown
): Promise<void> {
  if (key.byteLength !== AES_KEY_BYTES) {
    throw new Error('Anonymous RAILGUN storage key has an invalid length')
  }
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8')
  if (plaintext.byteLength > MAX_ENCRYPTED_JSON_BYTES) {
    plaintext.fill(0)
    throw new Error('Anonymous RAILGUN storage record is too large')
  }
  const nonce = randomBytes(AES_NONCE_BYTES)
  const aad = associatedData(domain)
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {
      authTagLength: AES_TAG_BYTES
    })
    cipher.setAAD(aad)
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final()
    ])
    const tag = cipher.getAuthTag()
    const envelope: EncryptedRailgunEnvelope = {
      version: RAILGUN_STORAGE_VERSION,
      algorithm: 'aes-256-gcm',
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: tag.toString('base64')
    }
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    const serializedEnvelope = `${JSON.stringify(envelope, null, 2)}\n`
    await retryWindowsTransientFs(() =>
      writeFileAtomic(filePath, serializedEnvelope, {
        encoding: 'utf8',
        mode: 0o600
      })
    )
    ciphertext.fill(0)
    tag.fill(0)
  } finally {
    plaintext.fill(0)
    nonce.fill(0)
    aad.fill(0)
  }
}

export async function readEncryptedRailgunJSON<T>(
  filePath: string,
  key: Buffer,
  domain: string
): Promise<T | undefined> {
  let serialized: string
  try {
    serialized = await retryWindowsTransientFs(() =>
      readFile(filePath, {
        encoding: 'utf8',
        flag: 'r'
      })
    )
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      Reflect.get(error, 'code') === 'ENOENT'
    ) {
      return undefined
    }
    throw error
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_ENCRYPTED_JSON_BYTES * 2) {
    throw new Error('Anonymous RAILGUN storage envelope is too large')
  }
  const envelope = parseEnvelope(JSON.parse(serialized))
  const nonce = decodeBase64(envelope.nonce, AES_NONCE_BYTES)
  const ciphertext = decodeBase64(envelope.ciphertext)
  const tag = decodeBase64(envelope.tag, AES_TAG_BYTES)
  const aad = associatedData(domain)
  let plaintext: Buffer | undefined
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, {
      authTagLength: AES_TAG_BYTES
    })
    decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final()
    ])
    return JSON.parse(plaintext.toString('utf8')) as T
  } catch (error) {
    throw new Error('Anonymous RAILGUN storage could not be authenticated', {
      cause: error
    })
  } finally {
    nonce.fill(0)
    ciphertext.fill(0)
    tag.fill(0)
    aad.fill(0)
    plaintext?.fill(0)
  }
}

export function resolveRailgunArtifactPath(
  artifactRoot: string,
  artifactPath: string
): string {
  if (
    artifactPath.length === 0 ||
    artifactPath.length > 512 ||
    artifactPath.includes('\\') ||
    artifactPath.includes('\0') ||
    isAbsolute(artifactPath)
  ) {
    throw new Error('RAILGUN artifact path is invalid')
  }
  const segments = artifactPath.split('/')
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === '.' ||
        segment === '..' ||
        segment.includes(':')
    )
  ) {
    throw new Error('RAILGUN artifact path escapes its persistent store')
  }
  const root = resolve(artifactRoot)
  const candidate = resolve(root, ...segments)
  const relativePath = relative(root, candidate)
  if (
    relativePath.length === 0 ||
    relativePath.startsWith('..') ||
    isAbsolute(relativePath)
  ) {
    throw new Error('RAILGUN artifact path escapes its persistent store')
  }
  return candidate
}

export function createPersistentRailgunArtifactStore(
  ArtifactStore: RailgunArtifactStoreConstructor,
  artifactRoot: string
): RailgunArtifactStoreLike {
  const get = async (artifactPath: string): Promise<Buffer> =>
    readFile(resolveRailgunArtifactPath(artifactRoot, artifactPath))
  const store = async (
    directory: string,
    artifactPath: string,
    item: string | Uint8Array
  ): Promise<void> => {
    const directoryPath = resolveRailgunArtifactPath(artifactRoot, directory)
    const filePath = resolveRailgunArtifactPath(artifactRoot, artifactPath)
    if (!filePath.startsWith(`${directoryPath}${process.platform === 'win32' ? '\\' : '/'}`)) {
      throw new Error('RAILGUN artifact file does not match its directory')
    }
    await mkdir(directoryPath, { recursive: true, mode: 0o700 })
    await writeFileAtomic(
      filePath,
      typeof item === 'string' ? item : Buffer.from(item),
      { mode: 0o600 }
    )
  }
  const exists = async (artifactPath: string): Promise<boolean> => {
    try {
      await access(resolveRailgunArtifactPath(artifactRoot, artifactPath))
      return true
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        Reflect.get(error, 'code') === 'ENOENT'
      ) {
        return false
      }
      throw error
    }
  }
  return new ArtifactStore(get, store, exists)
}
