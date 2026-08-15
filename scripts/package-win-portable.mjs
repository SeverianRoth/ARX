import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

if (process.platform !== 'win32') {
  throw new Error(
    'ARX portable packaging must run with Windows-native node.exe'
  )
}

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
    resolve('scripts/package-win-portable-hidden.ps1')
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
  throw new Error(`ARX portable packaging failed with exit code ${result.status}`)
}
