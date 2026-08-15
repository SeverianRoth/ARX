import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const require = createRequire(import.meta.url)
const { getMakeNsisPath } = require(
  'app-builder-lib/out/toolsets/windows'
)

if (process.platform !== 'win32') {
  throw new Error('The ARX setup bootstrap must be compiled on Windows')
}

const [velopackSetupValue, outputValue, version] = process.argv.slice(2)
if (!velopackSetupValue || !outputValue || !/^\d+\.\d+\.\d+$/u.test(version)) {
  throw new Error(
    'Usage: build-velopack-bootstrap.mjs <Velopack Setup.exe> <output.exe> <x.y.z>'
  )
}

const velopackSetup = resolve(velopackSetupValue)
const output = resolve(outputValue)
const script = resolve('scripts/windows-installer/arx-velopack-bootstrap.nsi')
const icon = resolve('icons/arx.ico')
for (const requiredPath of [velopackSetup, script, icon]) {
  if (!existsSync(requiredPath)) {
    throw new Error(`Required bootstrap input is missing: ${requiredPath}`)
  }
}

const nsis = await getMakeNsisPath(undefined, undefined)
if (!/nsis-3\.0\.4\.1/iu.test(nsis.path)) {
  throw new Error(`Unexpected NSIS compiler boundary: ${nsis.path}`)
}

const result = spawnSync(
  nsis.path,
  [
    '/NOCD',
    `/DVELOPACK_SETUP=${velopackSetup}`,
    `/DOUTPUT_FILE=${output}`,
    `/DPRODUCT_ICON=${icon}`,
    `/DPRODUCT_VERSION=${version}`,
    script
  ],
  {
    cwd: process.cwd(),
    env: { ...process.env, ...nsis.env },
    stdio: 'inherit',
    windowsHide: true
  }
)

if (result.error) throw result.error
if (result.status !== 0) {
  throw new Error(`NSIS bootstrap compilation failed: ${result.status}`)
}
if (!existsSync(output)) {
  throw new Error(`NSIS did not create the expected bootstrap: ${output}`)
}
