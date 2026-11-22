import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ZINGO_REPOSITORY = 'https://github.com/zingolabs/zingolib.git'
const ZINGO_VERSION = '5.0.0'
const ZINGO_COMMIT = 'aa7e8e861de76c388f23fcf4acb96a6fc8a5ce5a'
const RUST_TOOLCHAIN = '1.91'
const WINDOWS_TARGET = 'x86_64-pc-windows-gnu'
const PROTOC_VERSION = '35.0'
const PROTOC_ARCHIVE = `protoc-${PROTOC_VERSION}-linux-x86_64.zip`
const PROTOC_URL =
  `https://github.com/protocolbuffers/protobuf/releases/download/v${PROTOC_VERSION}/${PROTOC_ARCHIVE}`
const PROTOC_ARCHIVE_SHA256 =
  'a45cda0989c17dd950db55f6fbe1e5814c50fda08e87aa422980ac1f89dddbbc'
const SOCKS5_PATCH_SHA256 =
  '4530f3c830f3e68fb3752c105f39bf670760ab9c1a63333cc1bfc20a0976451d'
const BACKEND_VERSION = '0.24.0-rc.1'
const BACKEND_ARCHIVE_SHA256 = 'eb0d78dcc345c36086112886223f6f1d6d224802808f15ac4f3ef144677029a1'
const BACKEND_PATCH_SHA256 = 'f6fee39cd4f6f08f2d4a5d823d344443518c9265b260dd25d56ec29cab77a585'
const WORKSPACE_PATCH_SHA256 =
  'a8285e4f10f2944b3fca18f396909ff7fa1cd8894c343cc0e45cfae11710fea5'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '..')
const temporaryRoot = join(projectRoot, '.tmp')
const linuxBuildRoot = process.env.ARX_ZCASH_BUILD_ROOT
const buildRoot = linuxBuildRoot ? resolve(linuxBuildRoot, 'source') : join(temporaryRoot, 'native-build', 'zcash')
const sourceRoot = join(buildRoot, 'zingolib')
const cargoTargetDirectory = linuxBuildRoot ? resolve(linuxBuildRoot, 'target') : join(temporaryRoot, 'native-target', 'zcash')
const cacheDirectory = join(temporaryRoot, 'native-cache')
const toolsDirectory = join(temporaryRoot, 'tools')
const protocDirectory = join(toolsDirectory, `protoc-${PROTOC_VERSION}`)
const protocArchivePath = join(toolsDirectory, PROTOC_ARCHIVE)
const protocPath = join(protocDirectory, 'bin', 'protoc')
const stageDirectory = join(temporaryRoot, 'native-stage', 'zcash')
const stagedExecutable = join(stageDirectory, 'arx-zcash-sidecar.exe')
const builtExecutable = join(
  cargoTargetDirectory,
  WINDOWS_TARGET,
  'release',
  'arx-zcash-sidecar.exe'
)
const manifestPath = join(
  projectRoot,
  'resources',
  'native',
  'zcash',
  'manifest.json'
)
const socks5PatchPath = join(
  projectRoot,
  'scripts',
  'patches',
  'zingolib-arx-socks5-indexer.patch'
)
const workspacePatchPath = join(
  projectRoot,
  'scripts',
  'patches',
  'zingolib-arx-sidecar-workspace.patch'
)
const sidecarSource = join(projectRoot, 'native', 'zcash-sidecar')
const localReference = resolve(projectRoot, '..', 'zingolib-reference')
const SIDECAR_SOURCE_FILES = ['Cargo.toml', 'src/main.rs']

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function sha256File(path) {
  return sha256(await readFile(path))
}

async function sha256SidecarSource() {
  const hash = createHash('sha256')
  for (const relativePath of SIDECAR_SOURCE_FILES) {
    hash.update(relativePath)
    hash.update(Buffer.from([0]))
    hash.update(await readFile(join(sidecarSource, relativePath)))
    hash.update(Buffer.from([0]))
  }
  return hash.digest('hex')
}

async function verifyFile(path, expected, label) {
  const actual = await sha256File(path)
  if (actual !== expected) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expected}, got ${actual}`)
  }
}

function run(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? projectRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true,
      shell: false
    })
    const stdout = []
    const stderr = []
    if (options.capture) {
      child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)))
      child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)))
    }
    child.once('error', rejectRun)
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveRun(Buffer.concat(stdout).toString('utf8').trim())
        return
      }
      const diagnostic = Buffer.concat(stderr).toString('utf8').trim()
      rejectRun(
        new Error(
          `${command} failed (${signal ?? code})${diagnostic ? `: ${diagnostic}` : ''}`
        )
      )
    })
  })
}

async function downloadVerified(url, destination, expectedSha256) {
  if (existsSync(destination)) {
    await verifyFile(destination, expectedSha256, destination)
    return
  }
  await mkdir(dirname(destination), { recursive: true })
  const temporary = `${destination}.partial`
  await rm(temporary, { force: true })
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`Download failed with HTTP ${response.status}: ${url}`)
  }
  await writeFile(temporary, Buffer.from(await response.arrayBuffer()), {
    flag: 'wx'
  })
  try {
    await verifyFile(temporary, expectedSha256, destination)
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

async function prepareProtoc() {
  await downloadVerified(
    PROTOC_URL,
    protocArchivePath,
    PROTOC_ARCHIVE_SHA256
  )
  if (!existsSync(protocPath)) {
    await rm(protocDirectory, { recursive: true, force: true })
    await mkdir(protocDirectory, { recursive: true })
    await run('unzip', ['-q', protocArchivePath, '-d', protocDirectory])
  }
  await chmod(protocPath, 0o755)
  const version = await run(protocPath, ['--version'], { capture: true })
  if (version !== `libprotoc ${PROTOC_VERSION}`) {
    throw new Error(`Unexpected protoc version: ${version}`)
  }
}

async function hasPinnedLocalReference() {
  if (!existsSync(join(localReference, '.git'))) return false
  try {
    return (
      (await run('git', ['rev-parse', 'HEAD'], {
        cwd: localReference,
        capture: true
      })) === ZINGO_COMMIT
    )
  } catch {
    return false
  }
}

async function prepareSource() {
  await rm(buildRoot, { recursive: true, force: true })
  await mkdir(buildRoot, { recursive: true })
  if (await hasPinnedLocalReference()) {
    await run('git', [
      'clone',
      '--no-hardlinks',
      '--no-checkout',
      localReference,
      sourceRoot
    ])
  } else {
    await run('git', ['init', '--quiet', sourceRoot])
    await run('git', ['remote', 'add', 'origin', ZINGO_REPOSITORY], {
      cwd: sourceRoot
    })
    await run(
      'git',
      ['fetch', '--quiet', '--depth', '1', 'origin', ZINGO_COMMIT],
      { cwd: sourceRoot }
    )
  }
  await run('git', ['checkout', '--quiet', '--detach', ZINGO_COMMIT], {
    cwd: sourceRoot
  })
  const revision = await run('git', ['rev-parse', 'HEAD'], {
    cwd: sourceRoot,
    capture: true
  })
  if (revision !== ZINGO_COMMIT) {
    throw new Error(`Zingo checkout mismatch: expected ${ZINGO_COMMIT}, got ${revision}`)
  }

  await run('git', ['apply', '--check', socks5PatchPath], { cwd: sourceRoot })
  await run('git', ['apply', socks5PatchPath], { cwd: sourceRoot })
  await run('git', ['apply', '--check', workspacePatchPath], { cwd: sourceRoot })
  await run('git', ['apply', workspacePatchPath], { cwd: sourceRoot })
  const backendPatch = join(scriptDirectory, 'patches', 'librustzcash-arx-thorchain-memo.patch')
  await verifyFile(backendPatch, BACKEND_PATCH_SHA256, 'librustzcash THORChain memo patch')
  const backendArchive = join(cacheDirectory, `zcash_client_backend-${BACKEND_VERSION}.crate`)
  await downloadVerified(
    `https://static.crates.io/crates/zcash_client_backend/zcash_client_backend-${BACKEND_VERSION}.crate`,
    backendArchive,
    BACKEND_ARCHIVE_SHA256
  )
  const backendRoot = join(sourceRoot, 'arx-zcash-client-backend')
  await mkdir(backendRoot, { recursive: true })
  await run('tar', ['xzf', backendArchive, '--strip-components=1', '-C', backendRoot])
  await run('git', ['apply', '--check', backendPatch], { cwd: backendRoot })
  await run('git', ['apply', backendPatch], { cwd: backendRoot })
  await cp(sidecarSource, join(sourceRoot, 'arx-zcash-sidecar'), {
    recursive: true,
    force: false,
    errorOnExist: true
  })
  await run('git', ['diff', '--check'], { cwd: sourceRoot })
}

function assertExactObject(value, keys, label) {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')
  ) {
    throw new Error(`${label} is malformed`)
  }
}

async function verifyManifest(executableSha256, sourceSha256) {
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Zcash manifest is missing. Expected executable SHA-256: ${executableSha256}`
    )
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assertExactObject(
    manifest,
    [
      'schemaVersion',
      'name',
      'version',
      'protocolVersion',
      'upstream',
      'patchSha256',
      'sourceSha256',
      'files'
    ],
    'Zcash manifest'
  )
  assertExactObject(manifest.upstream, ['name', 'version', 'commit'], 'Zcash upstream')
  assertExactObject(manifest.files, ['arx-zcash-sidecar.exe'], 'Zcash files')
  if (
    manifest.schemaVersion !== 2 ||
    manifest.name !== 'arx-zcash-sidecar' ||
    manifest.version !== '0.1.0' ||
    manifest.protocolVersion !== 1 ||
    manifest.upstream.name !== 'zingolib' ||
    manifest.upstream.version !== ZINGO_VERSION ||
    manifest.upstream.commit !== ZINGO_COMMIT ||
    manifest.patchSha256 !== SOCKS5_PATCH_SHA256 ||
    manifest.sourceSha256 !== sourceSha256 ||
    manifest.files['arx-zcash-sidecar.exe'] !== executableSha256
  ) {
    throw new Error(
      `Zcash manifest does not match the pinned build (executable SHA-256 ${executableSha256})`
    )
  }
}

const sourceSha256 = await sha256SidecarSource()

if (existsSync(stagedExecutable)) {
  const executableHeader = await readFile(stagedExecutable).then((bytes) =>
    bytes.subarray(0, 2).toString('ascii')
  )
  if (executableHeader !== 'MZ') {
    throw new Error('The staged Zcash sidecar is not a Windows PE executable')
  }
  const executableSha256 = await sha256File(stagedExecutable)
  await verifyManifest(executableSha256, sourceSha256)
  console.log(
    `Reused pinned Zcash ${ZINGO_VERSION} sidecar in ${stageDirectory} (${executableSha256})`
  )
} else {
  if (process.platform !== 'linux') {
    throw new Error(
      'The pinned Zcash Windows GNU sidecar is absent; rebuilding it requires Linux or WSL'
    )
  }

  await mkdir(cacheDirectory, { recursive: true })
  await verifyFile(socks5PatchPath, SOCKS5_PATCH_SHA256, 'Zingo SOCKS5 patch')
  await verifyFile(
    workspacePatchPath,
    WORKSPACE_PATCH_SHA256,
    'Zingo workspace patch'
  )
  await prepareProtoc()
  await run('rustup', [
    'target',
    'add',
    WINDOWS_TARGET,
    '--toolchain',
    RUST_TOOLCHAIN
  ])
  await prepareSource()

  const sourcePathRemaps = [
    [homedir(), '/build-user'],
    [projectRoot, '/arx'],
    [resolve(linuxBuildRoot ?? temporaryRoot), '/arx-native'],
    [resolve(process.env.CARGO_HOME ?? join(homedir(), '.cargo')), '/cargo']
  ].map(([source, destination]) => `--remap-path-prefix=${source}=${destination}`)
  const buildEnvironment = {
    CARGO_TARGET_DIR: cargoTargetDirectory,
    CARGO_INCREMENTAL: '0',
    CARGO_ENCODED_RUSTFLAGS: sourcePathRemaps.join('\x1f'),
    PROTOC: protocPath,
    SOURCE_DATE_EPOCH: '0',
    CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER: 'x86_64-w64-mingw32-gcc'
  }
  await run(
    'cargo',
    [
      `+${RUST_TOOLCHAIN}`,
      'metadata',
      '--locked',
      '--no-deps',
      '--format-version',
      '1'
    ],
    { cwd: sourceRoot, env: buildEnvironment, capture: true }
  )
  await run(
    'cargo',
    [
      `+${RUST_TOOLCHAIN}`,
      'build',
      '--locked',
      '--release',
      '--target',
      WINDOWS_TARGET,
      '-p',
      'arx-zcash-sidecar'
    ],
    { cwd: sourceRoot, env: buildEnvironment }
  )

  if (!existsSync(builtExecutable)) {
    throw new Error(`Cargo did not produce ${builtExecutable}`)
  }
  const executableHeader = await readFile(builtExecutable).then((bytes) =>
    bytes.subarray(0, 2).toString('ascii')
  )
  if (executableHeader !== 'MZ') {
    throw new Error('The Zcash sidecar output is not a Windows PE executable')
  }
  await mkdir(stageDirectory, { recursive: true })
  await copyFile(builtExecutable, stagedExecutable)
  const executableSha256 = await sha256File(stagedExecutable)
  await verifyManifest(executableSha256, sourceSha256)

  console.log(
    `Prepared pinned Zcash ${ZINGO_VERSION} sidecar in ${stageDirectory} (${executableSha256})`
  )
}
