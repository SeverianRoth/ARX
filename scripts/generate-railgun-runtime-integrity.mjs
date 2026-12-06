import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { applyRailgunRuntimePatches } from './patch-railgun-runtime.mjs'

const projectDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const runtimeDirectory = join(projectDirectory, 'resources', 'railgun-runtime')
const manifestPath = join(runtimeDirectory, 'integrity.json')
const HASH_WORKERS = 8
const PACKAGING_STRIPPED_METADATA_BASENAMES = new Set([
  '.DS_Store',
  '.gitkeep'
])
const PACKAGING_STRIPPED_NODE_MODULE_SUFFIXES = [
  '.map',
  '.d.ts',
  '.d.mts',
  '.d.cts'
]
let strippedMetadataFiles = 0

function shouldStripRailgunNodeModuleFile(relativePath, name) {
  if (PACKAGING_STRIPPED_METADATA_BASENAMES.has(name)) return true
  if (!relativePath.startsWith('node_modules/')) return false
  return PACKAGING_STRIPPED_NODE_MODULE_SUFFIXES.some((suffix) =>
    name.endsWith(suffix)
  )
}

await applyRailgunRuntimePatches()

async function sha256File(filePath) {
  const hash = createHash('sha256')
  await new Promise((resolveHash, rejectHash) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.once('error', rejectHash)
    stream.once('end', resolveHash)
  })
  return hash.digest('hex')
}

async function collectFiles(directory, relativeDirectory = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
  const files = []
  for (const entry of entries) {
    const relativePath = relativeDirectory
      ? posix.join(relativeDirectory, entry.name)
      : entry.name
    if (relativePath === 'integrity.json') continue
    const absolutePath = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(`RAILGUN runtime contains a symbolic link: ${relativePath}`)
    }
    if (
      entry.isFile() &&
      shouldStripRailgunNodeModuleFile(relativePath, entry.name)
    ) {
      await unlink(absolutePath)
      strippedMetadataFiles += 1
      continue
    }
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(absolutePath, relativePath)))
      continue
    }
    if (!entry.isFile()) {
      throw new Error(`RAILGUN runtime contains a special file: ${relativePath}`)
    }
    const metadata = await lstat(absolutePath)
    files.push({ path: relativePath, absolutePath, size: metadata.size })
  }
  return files
}

const files = (await collectFiles(runtimeDirectory)).sort((left, right) =>
  left.path.localeCompare(right.path, 'en')
)
const manifestEntries = new Array(files.length)
let nextIndex = 0
await Promise.all(
  Array.from({ length: Math.min(HASH_WORKERS, files.length) }, async () => {
    while (nextIndex < files.length) {
      const index = nextIndex
      nextIndex += 1
      const file = files[index]
      manifestEntries[index] = {
        path: file.path,
        size: file.size,
        sha256: await sha256File(file.absolutePath)
      }
    }
  })
)

const serialized = `${JSON.stringify(
  {
    schemaVersion: 1,
    algorithm: 'sha256',
    files: manifestEntries
  },
  null,
  2
)}\n`
await writeFile(manifestPath, serialized, { encoding: 'utf8', mode: 0o600 })
const digest = createHash('sha256').update(serialized, 'utf8').digest('hex')
console.log(`RAILGUN_RUNTIME_INTEGRITY_SHA256=${digest}`)
console.log(`RAILGUN_RUNTIME_INTEGRITY_FILES=${manifestEntries.length}`)
console.log(
  `RAILGUN_RUNTIME_STRIPPED_METADATA_FILES=${strippedMetadataFiles}`
)
