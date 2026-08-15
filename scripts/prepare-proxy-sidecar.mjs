import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '..')
const manifestPath = join(
  projectRoot,
  'resources',
  'native',
  'proxy',
  'manifest.json'
)
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
const cacheDirectory = join(projectRoot, '.tmp', 'native-cache')
const stageDirectory = join(projectRoot, '.tmp', 'native-stage', 'proxy')
const archivePath = join(cacheDirectory, manifest.archive.fileName)
const executablePath = join(stageDirectory, 'gost.exe')

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function verifyFile(path, expected, label) {
  const actual = sha256(await readFile(path))
  if (actual !== expected) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expected}, got ${actual}`)
  }
}

async function download(url, destination) {
  const temporary = `${destination}.download-${process.pid}`
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`Download failed with HTTP ${response.status}: ${url}`)
  }
  await writeFile(temporary, Buffer.from(await response.arrayBuffer()), {
    flag: 'wx'
  })
  await verifyFile(temporary, manifest.archive.sha256, basename(destination))
  await rename(temporary, destination)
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

await mkdir(cacheDirectory, { recursive: true })
await mkdir(stageDirectory, { recursive: true })
if (!existsSync(archivePath)) await download(manifest.archive.url, archivePath)
await verifyFile(
  archivePath,
  manifest.archive.sha256,
  manifest.archive.fileName
)

if (!existsSync(executablePath)) {
  if (process.platform !== 'win32') {
    throw new Error('The ARX Windows proxy sidecar must be staged with Windows Node')
  }
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const extractionDirectory = join(
    projectRoot,
    '.tmp',
    'native-extract',
    `proxy-${process.pid}`
  )
  await mkdir(extractionDirectory, { recursive: true })
  await run(join(systemRoot, 'System32', 'tar.exe'), [
    '-xf',
    archivePath,
    '-C',
    extractionDirectory
  ])
  await copyFile(join(extractionDirectory, 'gost.exe'), executablePath)
}

await verifyFile(executablePath, manifest.files['gost.exe'], 'gost.exe')
console.log(`Prepared GOST ${manifest.version} sidecar in ${stageDirectory}`)
