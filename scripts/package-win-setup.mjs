import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

if (process.platform !== 'win32') {
  throw new Error(
    'ARX setup packaging must run with Windows-native node.exe/npm.cmd'
  )
}

const updateFeedUrl = process.env.ARX_UPDATE_FEED_URL?.trim()
if (!updateFeedUrl) {
  throw new Error('ARX_UPDATE_FEED_URL is required for setup packaging')
}

// Windows PowerShell needs its own built-in modules when launched from PowerShell 7.
const windowsPowerShellEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')
)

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
    env: windowsPowerShellEnv,
    stdio: 'inherit',
    windowsHide: true
  }
)

if (result.error) throw result.error
if (result.status !== 0) {
  throw new Error(`ARX setup packaging failed with exit code ${result.status}`)
}
