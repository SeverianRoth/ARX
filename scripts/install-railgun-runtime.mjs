import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectDirectory = resolve(scriptDirectory, '..')
const runtimeDirectory = join(projectDirectory, 'resources', 'railgun-runtime')
const npmCliCandidates = [
  process.env.npm_execpath,
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
]
const npmCliPath = npmCliCandidates
  .filter((candidate) => typeof candidate === 'string' && candidate.length > 0)
  .map((candidate) =>
    isAbsolute(candidate) ? candidate : resolve(projectDirectory, candidate)
  )
  .find((candidate) => existsSync(candidate))

if (!existsSync(join(runtimeDirectory, 'package-lock.json'))) {
  throw new Error('The pinned RAILGUN runtime package lock is missing')
}
if (!npmCliPath) {
  throw new Error(
    'Unable to locate npm-cli.js; run this installer through npm with the same native Node.js runtime'
  )
}

const result = spawnSync(
  process.execPath,
  [
    npmCliPath,
    'ci',
    '--legacy-peer-deps',
    '--ignore-scripts',
    '--prefer-offline',
    '--no-audit',
    '--no-fund'
  ],
  {
    cwd: runtimeDirectory,
    env: {
      ...process.env,
      npm_config_update_notifier: 'false'
    },
    shell: false,
    stdio: 'inherit',
    windowsHide: true
  }
)

if (result.error) throw result.error
if (result.status !== 0) {
  throw new Error(
    `Pinned RAILGUN runtime installation failed with exit code ${result.status ?? 'unknown'}`
  )
}

const integrityResult = spawnSync(
  process.execPath,
  [join(scriptDirectory, 'generate-railgun-runtime-integrity.mjs')],
  {
    cwd: projectDirectory,
    env: process.env,
    shell: false,
    stdio: 'inherit',
    windowsHide: true
  }
)

if (integrityResult.error) throw integrityResult.error
if (integrityResult.status !== 0) {
  throw new Error(
    `RAILGUN runtime integrity normalization failed with exit code ${integrityResult.status ?? 'unknown'}`
  )
}
