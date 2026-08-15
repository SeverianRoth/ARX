import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load as loadYaml } from 'js-yaml'

const require = createRequire(import.meta.url)
const { requireUpdateFeedUrl } = require('./update-feed-config.cjs')
const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '..')
const distDirectory = join(projectRoot, 'dist')
const releaseDirectory = join(projectRoot, 'dist-update', 'win')
const packageDocument = JSON.parse(
  await readFile(join(projectRoot, 'package.json'), 'utf8')
)
const packageVersion = requiredString(packageDocument.version, 'package version')
const expectedFeedUrl = requireUpdateFeedUrl(process.argv[2])

function parseDocument(source, description) {
  const parsed = loadYaml(source)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${description} is not a YAML mapping`)
  }
  return parsed
}

function requiredString(value, description) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${description} is missing`)
  }
  return value
}

function safeChildPath(directory, relativePath, description) {
  const path = resolve(directory, relativePath)
  if (!path.startsWith(resolve(directory) + sep)) {
    throw new Error(`${description} escapes its release directory`)
  }
  return path
}

async function sha256Hex(path) {
  const hash = createHash('sha256')
  await new Promise((resolveStream, rejectStream) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', rejectStream)
    stream.on('end', resolveStream)
  })
  return hash.digest('hex').toUpperCase()
}

async function assertPortableExecutable(path, description) {
  const file = await readFile(path)
  if (file.length < 2 || file[0] !== 0x4d || file[1] !== 0x5a) {
    throw new Error(`${description} is not a Windows PE executable`)
  }
}

function readZipEntry(archivePath, entryPath) {
  if (process.platform !== 'win32') {
    throw new Error('Release verification must use Windows-native node.exe')
  }
  const tarPath = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  const result = spawnSync(tarPath, ['-xOf', archivePath, entryPath], {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `Cannot read ${entryPath} from ${basename(archivePath)}: ${result.stderr}`
    )
  }
  return result.stdout.replace(/^\uFEFF/u, '')
}

const releasesPath = join(releaseDirectory, 'releases.win.json')
const releases = JSON.parse(await readFile(releasesPath, 'utf8'))
if (!Array.isArray(releases.Assets)) {
  throw new Error('releases.win.json has no Assets array')
}
const fullAsset = releases.Assets.find(
  (asset) => asset?.Version === packageVersion && asset?.Type === 'Full'
)
if (!fullAsset) {
  throw new Error(`No full Velopack release exists for ARX ${packageVersion}`)
}
if (fullAsset.PackageId !== 'app.arx.wallet') {
  throw new Error(`Unexpected Velopack package ID: ${fullAsset.PackageId}`)
}
const packageFileName = requiredString(
  fullAsset.FileName,
  'Velopack full-package file name'
)
const packagePath = safeChildPath(
  releaseDirectory,
  packageFileName,
  'Velopack full package'
)
const packageStat = await stat(packagePath)
if (fullAsset.Size !== packageStat.size) {
  throw new Error(
    `Velopack package size mismatch: metadata=${fullAsset.Size} actual=${packageStat.size}`
  )
}
const packageSha256 = await sha256Hex(packagePath)
if (packageSha256 !== fullAsset.SHA256) {
  throw new Error('Velopack package SHA-256 does not match releases.win.json')
}

const hasPreviousFullRelease = releases.Assets.some(
  (asset) => asset?.Type === 'Full' && asset?.Version !== packageVersion
)
const deltaAsset = releases.Assets.find(
  (asset) => asset?.Version === packageVersion && asset?.Type === 'Delta'
)
if (hasPreviousFullRelease && !deltaAsset) {
  throw new Error(`ARX ${packageVersion} has no delta from its retained release`)
}
let deltaSummary = null
if (deltaAsset) {
  const deltaFileName = requiredString(
    deltaAsset.FileName,
    'Velopack delta-package file name'
  )
  const deltaPath = safeChildPath(
    releaseDirectory,
    deltaFileName,
    'Velopack delta package'
  )
  const deltaStat = await stat(deltaPath)
  if (deltaAsset.Size !== deltaStat.size) {
    throw new Error(
      `Velopack delta size mismatch: metadata=${deltaAsset.Size} actual=${deltaStat.size}`
    )
  }
  const deltaSha256 = await sha256Hex(deltaPath)
  if (deltaSha256 !== deltaAsset.SHA256) {
    throw new Error('Velopack delta SHA-256 does not match releases.win.json')
  }
  deltaSummary = {
    file: deltaFileName,
    bytes: deltaStat.size,
    sha256: deltaSha256
  }
}

const versionMetadata = readZipEntry(packagePath, 'lib/app/sq.version')
for (const [tag, expected] of [
  ['id', 'app.arx.wallet'],
  ['version', packageVersion],
  ['channel', 'win'],
  ['mainExe', 'ARX.exe'],
  ['shortcutAumid', 'app.arx.wallet']
]) {
  if (!versionMetadata.includes(`<${tag}>${expected}</${tag}>`)) {
    throw new Error(`sq.version does not pin ${tag}=${expected}`)
  }
}

const assetsPath = join(releaseDirectory, 'assets.win.json')
const releaseAssets = JSON.parse(await readFile(assetsPath, 'utf8'))
if (!Array.isArray(releaseAssets)) {
  throw new Error('assets.win.json is not an array')
}
for (const expectedAsset of [
  ['Installer', 'app.arx.wallet-win-Setup.exe'],
  ['Portable', 'app.arx.wallet-win-Portable.zip'],
  ['Full', packageFileName]
]) {
  const [type, relativeFileName] = expectedAsset
  if (
    !releaseAssets.some(
      (asset) =>
        asset?.Type === type && asset?.RelativeFileName === relativeFileName
    )
  ) {
    throw new Error(`assets.win.json is missing ${type} ${relativeFileName}`)
  }
}

const officialSetupPath = join(
  releaseDirectory,
  'app.arx.wallet-win-Setup.exe'
)
const publicSetupPath = join(distDirectory, `ARX Setup ${packageVersion}.exe`)
await assertPortableExecutable(officialSetupPath, 'Velopack setup')
await assertPortableExecutable(publicSetupPath, 'ARX location-selecting setup')
const [officialSetupStat, publicSetupStat] = await Promise.all([
  stat(officialSetupPath),
  stat(publicSetupPath)
])
if (publicSetupStat.size <= officialSetupStat.size) {
  throw new Error('ARX setup does not contain the official Velopack installer')
}

const appUpdatePath = join(
  distDirectory,
  'win-unpacked',
  'resources',
  'app-update.yml'
)
const appUpdate = parseDocument(
  await readFile(appUpdatePath, 'utf8'),
  'app-update.yml'
)
if (appUpdate.provider !== 'generic' || appUpdate.url !== expectedFeedUrl) {
  throw new Error(
    `Packaged update feed mismatch: ${String(appUpdate.provider)} ${String(appUpdate.url)}`
  )
}

await stat(
  join(
    distDirectory,
    'win-unpacked',
    'resources',
    'licenses',
    'VELOPACK_MIT.txt'
  )
)
await stat(
  join(
    distDirectory,
    'win-unpacked',
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'velopack',
    'lib',
    'native',
    'velopack_nodeffi_win_x64_msvc.node'
  )
)

if (
  existsSync(join(releaseDirectory, 'latest.yml')) ||
  existsSync(
    join(
      distDirectory,
      'win-unpacked',
      'resources',
      'licenses',
      'ELECTRON_UPDATER_MIT.txt'
    )
  )
) {
  throw new Error('Legacy electron-updater artifacts remain in the release')
}

console.log(
  JSON.stringify(
    {
      setup: basename(publicSetupPath),
      setupBytes: publicSetupStat.size,
      officialVelopackSetupBytes: officialSetupStat.size,
      package: packageFileName,
      packageBytes: packageStat.size,
      packageSha256,
      delta: deltaSummary,
      feed: expectedFeedUrl,
      releaseManifest: basename(releasesPath)
    },
    null,
    2
  )
)
