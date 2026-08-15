import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const require = createRequire(import.meta.url)
const { resolveUpdateFeedUrl } = require('./update-feed-config.cjs')

if (process.platform !== 'win32') {
  throw new Error(
    'ARX setup packaging must run with Windows-native node.exe/npm.cmd'
  )
}

const updateFeedUrl = resolveUpdateFeedUrl(process.env.ARX_UPDATE_FEED_URL)

const result = spawnSync(
  'powershell.exe',
  [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    resolve('scripts/package-win-setup-hidden.ps1'),
    '-UpdateFeedUrl',
    updateFeedUrl
  ],
  {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
    windowsHide: true
  }
)

if (result.error) throw result.error
if (result.status !== 0) {
  throw new Error(`ARX setup packaging failed with exit code ${result.status}`)
}
