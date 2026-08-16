import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const unpackedRoot = resolve(
  process.argv[2] ?? join(projectRoot, 'dist', 'win-unpacked')
)
const applicationAsar = join(unpackedRoot, 'resources', 'app.asar')
const runtimeRoot = join(unpackedRoot, 'resources', 'r')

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

async function collectRuntimeFiles(directory, relativeDirectory = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
  const files = []
  for (const entry of entries) {
    const relativePath = relativeDirectory
      ? posix.join(relativeDirectory, entry.name)
      : entry.name
    if (relativePath === 'integrity.json') continue
    const absolutePath = join(directory, entry.name)
    assert.equal(
      entry.isSymbolicLink(),
      false,
      `Packaged RAILGUN runtime contains a symbolic link: ${relativePath}`
    )
    if (entry.isDirectory()) {
      files.push(...(await collectRuntimeFiles(absolutePath, relativePath)))
      continue
    }
    assert.equal(
      entry.isFile(),
      true,
      `Packaged RAILGUN runtime contains a special file: ${relativePath}`
    )
    files.push({ path: relativePath, absolutePath })
  }
  return files
}

async function verifyRuntimeIntegrity(mainBundle) {
  const serialized = await readFile(join(runtimeRoot, 'integrity.json'))
  const manifestDigest = createHash('sha256').update(serialized).digest('hex')
  assert.ok(
    mainBundle.includes(manifestDigest),
    'Packaged main bundle does not pin its RAILGUN runtime manifest'
  )
  const manifest = JSON.parse(serialized.toString('utf8'))
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.algorithm, 'sha256')
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0)

  const actualFiles = (await collectRuntimeFiles(runtimeRoot)).sort(
    (left, right) => left.path.localeCompare(right.path, 'en')
  )
  assert.equal(
    actualFiles.length,
    manifest.files.length,
    'Packaged RAILGUN runtime file count does not match its manifest'
  )
  for (let index = 0; index < actualFiles.length; index += 1) {
    const actual = actualFiles[index]
    const expected = manifest.files[index]
    assert.equal(
      actual.path,
      expected.path,
      `Packaged RAILGUN runtime path mismatch at index ${index}`
    )
  }

  const hashWorkers = 8
  let nextIndex = 0
  await Promise.all(
    Array.from(
      { length: Math.min(hashWorkers, actualFiles.length) },
      async () => {
        while (nextIndex < actualFiles.length) {
          const index = nextIndex
          nextIndex += 1
          const actual = actualFiles[index]
          const expected = manifest.files[index]
          const before = await lstat(actual.absolutePath)
          const digest = await sha256File(actual.absolutePath)
          const after = await lstat(actual.absolutePath)
          assert.equal(
            before.isFile() && after.isFile(),
            true,
            `Packaged RAILGUN runtime entry is not a file: ${actual.path}`
          )
          assert.equal(
            before.size,
            expected.size,
            `Packaged RAILGUN runtime size mismatch: ${actual.path}`
          )
          assert.equal(
            after.size,
            expected.size,
            `Packaged RAILGUN runtime changed while hashing: ${actual.path}`
          )
          assert.equal(
            digest,
            expected.sha256,
            `Packaged RAILGUN runtime hash mismatch: ${actual.path}`
          )
        }
      }
    )
  )
}

await access(join(unpackedRoot, 'ARX.exe'))
await access(applicationAsar)

const asarFiles = new Map(
  asar.listPackage(applicationAsar, { isPack: false }).map((archivePath) => [
    archivePath.replace(/^[/\\]/u, '').replaceAll('\\', '/'),
    archivePath
  ])
)
const extractText = (path) => {
  if (!asarFiles.has(path)) throw new Error(`Packaged ASAR is missing ${path}`)
  return asar
    .extractFile(applicationAsar, path.split('/').join(sep))
    .toString('utf8')
}
// The Velopack-first bootstrap leaves most application code in Rollup chunks.
// Audit the complete packaged main-process surface instead of only index.js.
const mainBundle = [...asarFiles.keys()]
  .filter((path) =>
    /^out\/main\/(?:index|chunks\/[^/]+)\.js$/u.test(path)
  )
  .map(extractText)
  .join('\n')
const railgunWorkerBundle = extractText('out/main/railgun-worker.js')
const railgunStorageBundles = [...asarFiles.keys()]
  .filter((path) => /^out\/main\/chunks\/railgunStorage-[^/]+\.js$/u.test(path))
  .map(extractText)
  .join('\n')
const preloadBundle = extractText('out/preload/index.js')
const rendererBundles = [...asarFiles.keys()]
  .filter((path) => /^out\/renderer\/assets\/index-[^/]+\.js$/u.test(path))
  .map(extractText)
  .join('\n')

await verifyRuntimeIntegrity(mainBundle)

for (const removedProviderLabel of [
  'Chainflip',
  'Curve',
  'Aerodrome',
  'PancakeSwap V2'
]) {
  assert.ok(
    !rendererBundles.includes(removedProviderLabel),
    `Packaged renderer still exposes removed provider ${removedProviderLabel}`
  )
}
assert.ok(rendererBundles.includes('PancakeSwap V3'))
assert.ok(rendererBundles.includes('Est. gas cost'))
assert.ok(!rendererBundles.includes('Route cost'))
assert.ok(!rendererBundles.includes('Provider fee'))
assert.ok(!rendererBundles.includes('ARX fee'))
assert.ok(
  rendererBundles.includes(
    'Source wallet balance is too low to execute this swap.'
  )
)
assert.ok(
  mainBundle.includes(
    'The source wallet is not funded for this amount, so swap gas uses a conservative preview and will be re-estimated before signing.'
  )
)
assert.ok(
  mainBundle.includes(
    'Gas cost uses a conservative fallback because exact estimation is unavailable'
  )
)
assert.ok(mainBundle.includes('https://gas-estimate.mayan.finance/v2/evm'))
assert.ok(rendererBundles.includes('Route and progress'))
assert.ok(rendererBundles.includes('Shielding operations'))
assert.ok(rendererBundles.includes('POI availability in'))
assert.ok(!rendererBundles.includes('Recent private actions'))
assert.ok(!rendererBundles.includes('Recent route results'))
assert.ok(!rendererBundles.includes('Active operations'))
assert.ok(rendererBundles.includes('Shared 0zk account'))
assert.ok(rendererBundles.includes('Zcash Shielded'))
assert.ok(
  rendererBundles.includes(
    'Shield this ZEC first, then swap it from Zcash Shielded.'
  )
)
assert.ok(
  rendererBundles.includes(
    'Shield this ZEC before swapping it through MayaChain'
  )
)
assert.ok(rendererBundles.includes('0zk USDT'))
assert.ok(rendererBundles.includes('0zk ETH'))
assert.ok(rendererBundles.includes('Shield out unwraps to native ETH'))
assert.ok(rendererBundles.includes('Shield out'))
assert.ok(rendererBundles.includes('Private send'))
assert.ok(rendererBundles.includes('both paid in 0zk ETH'))
assert.ok(rendererBundles.includes('broadcasterFeeAsset'))
const shieldOutReceiveAssetStart = rendererBundles.indexOf(
  'Shield out receive asset'
)
assert.ok(shieldOutReceiveAssetStart >= 0)
const shieldOutReceiveAssetControl = rendererBundles.slice(
  shieldOutReceiveAssetStart,
  shieldOutReceiveAssetStart + 1_200
)
assert.ok(shieldOutReceiveAssetControl.includes('["usdt", "eth"]'))
assert.ok(shieldOutReceiveAssetControl.includes('"Receive "'))
assert.ok(shieldOutReceiveAssetControl.includes('receiveAsset.toUpperCase()'))
assert.ok(rendererBundles.includes('Total '))
assert.ok(rendererBundles.includes(' to spend'))
assert.ok(!rendererBundles.includes('Back to wallet'))
const privateShieldInLabel = rendererBundles.indexOf('" Shield in"')
const privateActionRowStart = rendererBundles.lastIndexOf(
  'jsxRuntimeExports.jsxs(Actions',
  privateShieldInLabel
)
const privateActionRowEnd = rendererBundles.indexOf(
  'action && /* @__PURE__ */',
  privateActionRowStart
)
assert.ok(
  privateActionRowStart >= 0 && privateActionRowEnd > privateActionRowStart
)
const privateActionRow = rendererBundles.slice(
  privateActionRowStart,
  privateActionRowEnd
)
assert.ok(privateActionRow.includes('ArrowDownToLine'))
assert.ok(privateActionRow.includes('ArrowUpFromLine'))
assert.ok(
  privateActionRow.indexOf('" Shield in"') <
    privateActionRow.indexOf('" Shield out"')
)
assert.ok(
  privateActionRow.indexOf('" Shield out"') <
    privateActionRow.indexOf('" Private send"')
)
assert.ok(!privateActionRow.includes('chooseAction("swap")'))
assert.ok(rendererBundles.includes('Create new Anonymous public wallet'))
assert.ok(rendererBundles.includes('Back up Anonymous public seed'))
assert.ok(rendererBundles.includes('Back up 0zk seed'))
assert.ok(rendererBundles.includes('Create Anonymous and 0zk wallets'))
assert.ok(preloadBundle.includes('arx:proxy:require-selection'))
assert.ok(preloadBundle.includes('arx:wallet:complete-privacy-upgrade'))
assert.ok(mainBundle.includes('privacyUpgradePending'))
assert.ok(mainBundle.includes('dai'))
assert.ok(mainBundle.includes('xmr'))
assert.ok(mainBundle.includes('zec-unshielded'))
assert.ok(rendererBundles.includes('shielded balances stay unchanged'))
assert.ok(rendererBundles.includes('Scanning private balance'))
assert.ok(rendererBundles.includes('Private balance is still scanning'))
assert.ok(rendererBundles.includes('Sync incomplete'))
assert.ok(rendererBundles.includes('balancesLoaded'))
assert.ok(rendererBundles.includes('arxAnonymous.getStatus'))
assert.ok(!rendererBundles.includes('arxAnonymous.refresh'))
assert.ok(!rendererBundles.includes('Private Transfer'))
assert.ok(mainBundle.includes('private-weth-to-usdt'))
assert.ok(mainBundle.includes('private-weth-transfer'))
assert.ok(mainBundle.includes('weth-to-native-eth'))
assert.ok(mainBundle.includes('usdt-to-native-eth'))
assert.ok(mainBundle.includes('get-unshield-amounts'))
assert.ok(mainBundle.includes('estimate-unshield-cost'))
assert.ok(
  mainBundle.includes(
    'Shield-out broadcaster fee did not stabilize inside the entered total'
  )
)
assert.ok(
  mainBundle.includes('cannot pay the fallback broadcaster fee')
)
assert.ok(mainBundle.includes('walletContextProfile'))
assert.ok(mainBundle.includes('Active wallet changed after private review'))
assert.ok(mainBundle.includes('Shield source profile changed after review'))
assert.ok(!mainBundle.includes('Private Transfer source profile changed after review'))
assert.ok(railgunWorkerBundle.includes('balancesLoaded'))
assert.ok(
  railgunWorkerBundle.includes('RAILGUN scan retry delays are invalid')
)
assert.ok(
  railgunWorkerBundle.includes('RAILGUN broadcaster retry schedule is invalid')
)
assert.ok(
  railgunWorkerBundle.includes('RAILGUN broadcaster lifecycle is stopped')
)
assert.ok(railgunWorkerBundle.includes('reviewedBroadcaster'))
assert.ok(mainBundle.includes('reviewedBroadcaster'))
assert.ok(mainBundle.includes('Private settlement observation failed'))
assert.ok(mainBundle.includes('https://public.1rpc.io/eth'))
assert.ok(mainBundle.includes('https://eth-mainnet.g.alchemy.com/public'))
assert.ok(!mainBundle.includes('https://cloudflare-eth.com'))
assert.ok(railgunWorkerBundle.includes('No approved '))
assert.ok(railgunWorkerBundle.includes('WETH'))
assert.ok(railgunWorkerBundle.includes('fallbackFeeTokenAddress'))
assert.ok(mainBundle.includes('waku1.privatepaymaster.com'))
assert.ok(mainBundle.includes('waku2.privatepaymaster.com'))
assert.ok(railgunWorkerBundle.includes('findPreferredBroadcaster'))
assert.ok(railgunWorkerBundle.includes('findBroadcastersForToken'))
assert.ok(railgunWorkerBundle.includes('1100000000000000000n'))
assert.ok(
  mainBundle.includes('broadcaster rejected the private transaction') &&
    mainBundle.includes('gas cost is too high') &&
    mainBundle.includes('fee ratio')
)
assert.ok(railgunWorkerBundle.includes('validateMnemonic'))
assert.ok(
  railgunWorkerBundle.includes(
    'RAILGUN broadcaster quoted an unsupported fee token'
  )
)
assert.ok(railgunWorkerBundle.includes('unexpected unshield fee token'))
assert.ok(railgunStorageBundles.includes('balancesLoaded'))
assert.ok(
  mainBundle.includes(
    'Mayan Swift returned an unsupported Solana middle-token contract'
  )
)
assert.ok(
  mainBundle.includes('Mayan Swift middle-token mint does not match the quote')
)
assert.ok(preloadBundle.includes('getWithdrawalActivity'))
assert.ok(preloadBundle.includes('backupAnonymousSeed'))
assert.ok(preloadBundle.includes('createNewAnonymousPublicWallet'))
assert.ok(mainBundle.includes('privacyProfileId'))
assert.ok(mainBundle.includes('Anonymous 0zk profile identity is unavailable'))
assert.ok(
  !mainBundle.includes(
    'Your 0zk identity and shielded funds will not change.'
  )
)
assert.ok(mainBundle.includes('derive_address'))
assert.ok(mainBundle.includes('stateless-offline'))
assert.ok(mainBundle.includes('stateRecoveredFromSeed'))
assert.ok(mainBundle.includes('.recovery-'))

const expectedRailgunVersions = {
  '@railgun-community/cookbook': '2.12.4',
  '@railgun-community/engine': '9.6.0',
  '@railgun-community/shared-models': '8.0.1',
  '@railgun-community/waku-broadcaster-client-node': '9.1.1',
  '@railgun-community/wallet': '10.9.0'
}
const runtimePackage = JSON.parse(
  await readFile(join(runtimeRoot, 'package.json'), 'utf8')
)
assert.deepEqual(
  Object.fromEntries(
    Object.keys(expectedRailgunVersions).map((name) => [
      name,
      runtimePackage.dependencies[name]
    ])
  ),
  expectedRailgunVersions
)

const runtimeRequire = createRequire(join(runtimeRoot, 'package.json'))
for (const [name, version] of Object.entries(expectedRailgunVersions)) {
  const installedPackage = JSON.parse(
    await readFile(join(runtimeRoot, 'node_modules', name, 'package.json'), 'utf8')
  )
  assert.equal(installedPackage.version, version)
  assert.ok(runtimeRequire(name))
}
const packagedCookbookFee = runtimeRequire(
  join(
    runtimeRoot,
    'node_modules',
    '@railgun-community',
    'cookbook',
    'dist',
    'utils',
    'fee.js'
  )
)
for (const method of [
  'getUnshieldFee',
  'getUnshieldedAmountAfterFee',
  'getAmountToUnshieldForTarget',
  'getShieldFee',
  'getShieldedAmountAfterFee'
]) {
  assert.equal(typeof packagedCookbookFee[method], 'function')
}
const installedSnarkjs = JSON.parse(
  await readFile(join(runtimeRoot, 'node_modules', 'snarkjs', 'package.json'), 'utf8')
)
assert.equal(installedSnarkjs.version, '0.7.1')
assert.equal(typeof runtimeRequire('snarkjs').groth16, 'object')

const temporaryRoot = join(projectRoot, '.tmp')
await mkdir(temporaryRoot, { recursive: true })
const databaseRoot = await mkdtemp(join(temporaryRoot, 'packaged-leveldown-'))
try {
  const leveldown = runtimeRequire('leveldown')
  const database = leveldown(join(databaseRoot, 'db'))
  await new Promise((resolveOpen, rejectOpen) =>
    database.open((error) => (error ? rejectOpen(error) : resolveOpen()))
  )
  await new Promise((resolvePut, rejectPut) =>
    database.put('railgun', 'persistent', (error) =>
      error ? rejectPut(error) : resolvePut()
    )
  )
  const stored = await new Promise((resolveGet, rejectGet) =>
    database.get('railgun', { asBuffer: false }, (error, value) =>
      error || value === undefined
        ? rejectGet(error ?? new Error('Packaged LevelDOWN returned no value'))
        : resolveGet(value)
    )
  )
  assert.equal(stored, 'persistent')
  await new Promise((resolveClose, rejectClose) =>
    database.close((error) =>
      error ? rejectClose(error) : resolveClose()
    )
  )
} finally {
  await rm(databaseRoot, { recursive: true, force: true })
}

console.log(
  'Verified packaged private-wallet UI, exact RAILGUN capsule integrity, official module imports, Cookbook fees, snarkjs, and native LevelDOWN'
)
