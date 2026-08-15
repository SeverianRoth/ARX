import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDir, '..')
const manifestPath = join(
  projectRoot,
  'resources',
  'native',
  'monero',
  'manifest.json'
)
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
const cacheDir = join(projectRoot, '.tmp', 'native-cache')
const stageDir = join(projectRoot, '.tmp', 'native-stage', 'monero')
const extractDir = join(projectRoot, '.tmp', 'native-extract', 'monero')
const archivePath = join(cacheDir, manifest.archive.fileName)
const rpcPath = join(stageDir, 'monero-wallet-rpc.exe')
const caPath = join(stageDir, 'cacert.pem')

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function verifyFile(path, expected, label) {
  const actual = sha256(await readFile(path))
  if (actual !== expected) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expected}, got ${actual}`)
  }
}

async function download(url, path) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`Download failed with HTTP ${response.status}: ${url}`)
  }
  await writeFile(path, Buffer.from(await response.arrayBuffer()), {
    flag: 'wx'
  })
}

function run(command, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      stdio: 'inherit',
      windowsHide: true
    })
    child.once('error', rejectRun)
    child.once('exit', (code, signal) => {
      if (code === 0) resolveRun()
      else rejectRun(new Error(`${command} failed (${signal ?? code})`))
    })
  })
}

async function extractRpc() {
  await rm(extractDir, { recursive: true, force: true })
  await mkdir(extractDir, { recursive: true })
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    await run(join(systemRoot, 'System32', 'tar.exe'), [
      '-xf',
      archivePath,
      '-C',
      extractDir
    ])
  } else {
    await run('unzip', ['-q', archivePath, '-d', extractDir])
  }

  const rootEntries = await import('node:fs/promises').then(({ readdir }) =>
    readdir(extractDir, { withFileTypes: true })
  )
  const releaseRoot = rootEntries.find((entry) => entry.isDirectory())
  if (!releaseRoot) throw new Error('The Monero archive has no release directory')
  const extractedRpc = join(extractDir, releaseRoot.name, 'monero-wallet-rpc.exe')
  if (!existsSync(extractedRpc)) {
    throw new Error('The Monero archive does not contain monero-wallet-rpc.exe')
  }
  await copyFile(extractedRpc, rpcPath)
  await rm(extractDir, { recursive: true, force: true })
}

await mkdir(stageDir, { recursive: true })

if (!existsSync(rpcPath)) {
  await mkdir(cacheDir, { recursive: true })
  if (!existsSync(archivePath)) await download(manifest.archive.url, archivePath)
  await verifyFile(archivePath, manifest.archive.sha256, basename(archivePath))
  await extractRpc()
}
await verifyFile(
  rpcPath,
  manifest.files['monero-wallet-rpc.exe'],
  'monero-wallet-rpc.exe'
)

const downloadedCaBundle = !existsSync(caPath)
if (downloadedCaBundle) await download(manifest.caBundle.url, caPath)
await verifyFile(caPath, manifest.files['cacert.pem'], 'cacert.pem')

if (downloadedCaBundle) {
  const publishedHash = (await (await fetch(manifest.caBundle.hashUrl)).text())
    .trim()
    .split(/\s+/u)[0]
  if (publishedHash !== manifest.files['cacert.pem']) {
    throw new Error('The published CA bundle hash no longer matches the pinned manifest')
  }
}

console.log(`Prepared Monero ${manifest.version} sidecar in ${stageDir}`)
