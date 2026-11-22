import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUICK_SYNC_TIMEOUT_MS = 75_000
const walletPackagePath = join(
  projectDirectory,
  'resources',
  'railgun-runtime',
  'node_modules',
  '@railgun-community',
  'wallet',
  'package.json'
)
const graphQueryPath = join(
  projectDirectory,
  'resources',
  'railgun-runtime',
  'node_modules',
  '@railgun-community',
  'wallet',
  'dist',
  'services',
  'railgun',
  'quick-sync',
  'graph-query.js'
)

async function prepareGraphqlTypeOnlyModules() {
  const directory = join(projectDirectory, 'resources', 'railgun-runtime', 'node_modules', '@graphql-tools', 'utils')
  const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  if (metadata.version !== '12.1.0') return

  // Velopack 1.2.0 cannot generate a delta from the former stubs to zero bytes.
  // A single newline preserves the upstream empty module in both module systems.
  for (const name of ['cjs/executor.js', 'cjs/loaders.js', 'esm/executor.js', 'esm/loaders.js']) {
    const modulePath = join(directory, name)
    if ((await readFile(modulePath)).length === 0) {
      await writeFile(modulePath, '\n', 'utf8')
    }
  }
}

export async function applyRailgunRuntimePatches() {
  await prepareGraphqlTypeOnlyModules()
  const walletPackage = JSON.parse(await readFile(walletPackagePath, 'utf8'))
  if (walletPackage.version !== '10.9.0') {
    throw new Error('RAILGUN Wallet patch requires exact version 10.9.0')
  }

  const original =
    "(query(blockNumber), 20000, new Error('Timeout querying Graph for QuickSync of RAILGUN Events'))"
  const patched =
    `(query(blockNumber), ${QUICK_SYNC_TIMEOUT_MS}, new Error('Timeout querying Graph for QuickSync of RAILGUN Events'))`
  const source = await readFile(graphQueryPath, 'utf8')
  const originalCount = source.split(original).length - 1
  const patchedCount = source.split(patched).length - 1
  if (patchedCount === 1 && originalCount === 0) {
    return { changed: false, timeoutMs: QUICK_SYNC_TIMEOUT_MS }
  }
  if (originalCount !== 1 || patchedCount !== 0) {
    throw new Error('RAILGUN QuickSync timeout patch target is invalid')
  }
  await writeFile(graphQueryPath, source.replace(original, patched), 'utf8')
  return { changed: true, timeoutMs: QUICK_SYNC_TIMEOUT_MS }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await applyRailgunRuntimePatches()
  console.log(
    `RAILGUN_QUICK_SYNC_TIMEOUT_MS=${result.timeoutMs} (${result.changed ? 'patched' : 'already patched'})`
  )
}
