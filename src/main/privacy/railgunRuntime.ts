import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, posix, resolve } from 'node:path'

export const RAILGUN_RUNTIME_INTEGRITY_SHA256 =
  'f2ffc77dd3270eb9fffc32d253e624199b7f8461e77741ef07bdd6140d7e13ae'

const RAILGUN_INTEGRITY_MANIFEST = 'integrity.json'
const MAX_RAILGUN_INTEGRITY_MANIFEST_BYTES = 8 * 1024 * 1024
const MAX_RAILGUN_INTEGRITY_FILES = 100_000
const RAILGUN_INTEGRITY_HASH_WORKERS = 8

export const RAILGUN_RUNTIME_PACKAGE_VERSIONS = Object.freeze({
  '@libp2p/websockets': '9.2.16',
  '@railgun-community/cookbook': '2.12.4',
  '@railgun-community/engine': '9.6.0',
  '@railgun-community/shared-models': '8.0.1',
  '@railgun-community/waku-broadcaster-client-node': '9.1.1',
  '@railgun-community/wallet': '10.9.0',
  axios: '1.16.1',
  ethers: '6.14.3',
  leveldown: '6.1.1',
  snarkjs: '0.7.1',
  socks: '2.8.9'
})

export interface RailgunRuntimeLocationOptions {
  readonly packaged: boolean
  readonly applicationPath: string
  readonly resourcesPath: string
}

export interface ValidatedRailgunRuntime {
  readonly directory: string
  readonly require: NodeRequire
  readonly versions: Readonly<Record<string, string>>
}

export interface RailgunCookbookFeeUtilities {
  setRailgunFees(
    networkName: string,
    shieldFeeBasisPoints: bigint,
    unshieldFeeBasisPoints: bigint
  ): void
  getUnshieldFee(networkName: string, amount: bigint): bigint
  getUnshieldedAmountAfterFee(networkName: string, amount: bigint): bigint
  getAmountToUnshieldForTarget(networkName: string, amount: bigint): bigint
  getShieldFee(networkName: string, amount: bigint): bigint
  getShieldedAmountAfterFee(networkName: string, amount: bigint): bigint
}

interface RailgunRuntimeIntegrityEntry {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

interface RailgunRuntimeIntegrityManifest {
  readonly schemaVersion: 1
  readonly algorithm: 'sha256'
  readonly files: readonly RailgunRuntimeIntegrityEntry[]
}

const RAILGUN_COOKBOOK_FEE_METHODS = Object.freeze([
  'getUnshieldFee',
  'getUnshieldedAmountAfterFee',
  'getAmountToUnshieldForTarget',
  'getShieldFee',
  'getShieldedAmountAfterFee'
] as const)

export function loadRailgunCookbookFeeUtilities(
  runtime: ValidatedRailgunRuntime
): RailgunCookbookFeeUtilities {
  // Cookbook 2.12.4 uses these official helpers internally but omits fee.ts
  // from its public root barrel. Load the exact pinned file from the already
  // validated runtime capsule instead of duplicating the protocol math.
  const modulePath = join(
    runtime.directory,
    'node_modules',
    '@railgun-community',
    'cookbook',
    'dist',
    'utils',
    'fee.js'
  )
  const root = runtime.require('@railgun-community/cookbook') as unknown
  const loaded = runtime.require(modulePath) as unknown
  if (
    !root ||
    typeof root !== 'object' ||
    typeof Reflect.get(root, 'setRailgunFees') !== 'function' ||
    !loaded ||
    typeof loaded !== 'object' ||
    RAILGUN_COOKBOOK_FEE_METHODS.some(
      (method) => typeof Reflect.get(loaded, method) !== 'function'
    )
  ) {
    throw new Error('The official RAILGUN Cookbook fee utility is invalid')
  }
  const fee = loaded as Omit<RailgunCookbookFeeUtilities, 'setRailgunFees'>
  return {
    setRailgunFees: Reflect.get(
      root,
      'setRailgunFees'
    ) as RailgunCookbookFeeUtilities['setRailgunFees'],
    getUnshieldFee: fee.getUnshieldFee,
    getUnshieldedAmountAfterFee: fee.getUnshieldedAmountAfterFee,
    getAmountToUnshieldForTarget: fee.getAmountToUnshieldForTarget,
    getShieldFee: fee.getShieldFee,
    getShieldedAmountAfterFee: fee.getShieldedAmountAfterFee
  }
}

export function resolveRailgunRuntimeDirectory(
  options: RailgunRuntimeLocationOptions
): string {
  return options.packaged
    // Keep the packaged capsule path deliberately short. The official
    // Cookbook dependency tree contains valid, deeply nested GraphQL files;
    // a long portable extraction root can otherwise cross the legacy Windows
    // path boundary and leave a package index without one of its siblings.
    ? resolve(options.resourcesPath, 'r')
    : resolve(options.applicationPath, 'resources', 'railgun-runtime')
}

function packageJsonPath(runtimeDirectory: string, packageName?: string): string {
  if (!packageName) return join(runtimeDirectory, 'package.json')
  return join(
    runtimeDirectory,
    'node_modules',
    ...packageName.split('/'),
    'package.json'
  )
}

async function packageVersion(filePath: string): Promise<string> {
  const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof Reflect.get(parsed, 'version') !== 'string'
  ) {
    throw new Error('The isolated RAILGUN runtime contains invalid metadata')
  }
  return Reflect.get(parsed, 'version') as string
}

function parseIntegrityManifest(
  value: unknown
): RailgunRuntimeIntegrityManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The isolated RAILGUN runtime integrity manifest is invalid')
  }
  const manifest = value as Partial<RailgunRuntimeIntegrityManifest>
  if (
    manifest.schemaVersion !== 1 ||
    manifest.algorithm !== 'sha256' ||
    !Array.isArray(manifest.files) ||
    manifest.files.length < 1 ||
    manifest.files.length > MAX_RAILGUN_INTEGRITY_FILES
  ) {
    throw new Error('The isolated RAILGUN runtime integrity manifest is invalid')
  }
  let previousPath = ''
  for (const entry of manifest.files) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.path !== 'string' ||
      entry.path.length < 1 ||
      entry.path.length > 1_024 ||
      entry.path.includes('\\') ||
      entry.path.startsWith('/') ||
      entry.path
        .split('/')
        .some((part: string) => part === '' || part === '.' || part === '..') ||
      entry.path.localeCompare(previousPath, 'en') <= 0 ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(entry.sha256)
    ) {
      throw new Error('The isolated RAILGUN runtime integrity manifest is invalid')
    }
    previousPath = entry.path
  }
  return manifest as RailgunRuntimeIntegrityManifest
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.once('error', rejectHash)
    stream.once('end', resolveHash)
  })
  return hash.digest('hex')
}

interface RuntimeIntegrityFile {
  readonly path: string
  readonly absolutePath: string
}

async function collectRuntimeFiles(
  directory: string,
  relativeDirectory = ''
): Promise<RuntimeIntegrityFile[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
  const files: RuntimeIntegrityFile[] = []
  for (const entry of entries) {
    const relativePath = relativeDirectory
      ? posix.join(relativeDirectory, entry.name)
      : entry.name
    if (relativePath === RAILGUN_INTEGRITY_MANIFEST) continue
    const absolutePath = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error('The isolated RAILGUN runtime contains a symbolic link')
    }
    if (entry.isDirectory()) {
      files.push(...(await collectRuntimeFiles(absolutePath, relativePath)))
      continue
    }
    if (!entry.isFile()) {
      throw new Error('The isolated RAILGUN runtime contains a special file')
    }
    files.push({ path: relativePath, absolutePath })
  }
  return files
}

export async function validateRailgunRuntimeIntegrity(
  runtimeDirectory: string,
  expectedManifestSha256 = RAILGUN_RUNTIME_INTEGRITY_SHA256
): Promise<void> {
  if (!/^[a-f0-9]{64}$/u.test(expectedManifestSha256)) {
    throw new Error('The compiled RAILGUN runtime integrity pin is invalid')
  }
  const manifestPath = join(runtimeDirectory, RAILGUN_INTEGRITY_MANIFEST)
  const before = await lstat(manifestPath)
  if (!before.isFile() || before.size > MAX_RAILGUN_INTEGRITY_MANIFEST_BYTES) {
    throw new Error('The isolated RAILGUN runtime integrity manifest is invalid')
  }
  const serialized = await readFile(manifestPath)
  const after = await lstat(manifestPath)
  if (
    serialized.byteLength !== before.size ||
    after.size !== before.size ||
    after.mtimeMs !== before.mtimeMs ||
    createHash('sha256').update(serialized).digest('hex') !==
      expectedManifestSha256
  ) {
    throw new Error(
      'The isolated RAILGUN runtime integrity manifest failed verification'
    )
  }
  const manifest = parseIntegrityManifest(
    JSON.parse(serialized.toString('utf8')) as unknown
  )
  const files = (await collectRuntimeFiles(runtimeDirectory)).sort(
    (left, right) => left.path.localeCompare(right.path, 'en')
  )
  if (files.length !== manifest.files.length) {
    throw new Error('The isolated RAILGUN runtime file set failed verification')
  }
  for (let index = 0; index < files.length; index += 1) {
    const actual = files[index]
    const expected = manifest.files[index]
    if (actual.path !== expected.path) {
      throw new Error('The isolated RAILGUN runtime file set failed verification')
    }
  }

  let nextIndex = 0
  await Promise.all(
    Array.from(
      { length: Math.min(RAILGUN_INTEGRITY_HASH_WORKERS, files.length) },
      async () => {
        while (nextIndex < files.length) {
          const index = nextIndex
          nextIndex += 1
          const actual = files[index]
          const expected = manifest.files[index]
          const digest = await sha256File(actual.absolutePath)
          const afterFile = await lstat(actual.absolutePath)
          if (
            !afterFile.isFile() ||
            afterFile.size !== expected.size ||
            digest !== expected.sha256
          ) {
            throw new Error(
              'The isolated RAILGUN runtime file integrity check failed'
            )
          }
        }
      }
    )
  )
}

const runtimeIntegrityValidations = new Map<string, Promise<void>>()

export async function validateRailgunRuntimeDirectory(
  runtimeDirectoryValue: string
): Promise<ValidatedRailgunRuntime> {
  if (!isAbsolute(runtimeDirectoryValue)) {
    throw new Error('The isolated RAILGUN runtime path must be absolute')
  }
  const directory = await realpath(runtimeDirectoryValue)
  let integrityValidation = runtimeIntegrityValidations.get(directory)
  if (!integrityValidation) {
    integrityValidation = validateRailgunRuntimeIntegrity(directory)
    runtimeIntegrityValidations.set(directory, integrityValidation)
  }
  try {
    await integrityValidation
  } catch (error) {
    runtimeIntegrityValidations.delete(directory)
    throw error
  }
  const metadataPath = packageJsonPath(directory)
  const runtimeMetadata = JSON.parse(await readFile(metadataPath, 'utf8')) as unknown
  if (
    !runtimeMetadata ||
    typeof runtimeMetadata !== 'object' ||
    Reflect.get(runtimeMetadata, 'name') !== '@arx/railgun-runtime' ||
    Reflect.get(runtimeMetadata, 'private') !== true
  ) {
    throw new Error('The isolated RAILGUN runtime identity is invalid')
  }

  const runtimeRequire = createRequire(metadataPath)
  const versions: Record<string, string> = {}
  for (const [packageName, expectedVersion] of Object.entries(
    RAILGUN_RUNTIME_PACKAGE_VERSIONS
  )) {
    const resolvedMetadataPath = packageJsonPath(directory, packageName)
    const resolvedMetadataRealPath = await realpath(resolvedMetadataPath)
    const expectedRoot = `${directory}${process.platform === 'win32' ? '\\' : '/'}`
    if (!resolvedMetadataRealPath.startsWith(expectedRoot)) {
      throw new Error('A RAILGUN runtime package resolved outside its capsule')
    }
    const actualVersion = await packageVersion(resolvedMetadataRealPath)
    if (actualVersion !== expectedVersion) {
      throw new Error(
        `The isolated RAILGUN runtime has an unexpected ${packageName} version`
      )
    }
    versions[packageName] = actualVersion
  }
  return {
    directory,
    require: runtimeRequire,
    versions: Object.freeze(versions)
  }
}
