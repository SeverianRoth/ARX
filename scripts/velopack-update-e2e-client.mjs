import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { UpdateManager } from 'velopack'

if (process.platform !== 'win32') {
  throw new Error('Velopack update E2E must run with Windows-native node.exe')
}

const [mode, rootValue, feedUrl, currentVersion, targetVersion, evidenceValue] =
  process.argv.slice(2)
if (
  !['prepare', 'apply'].includes(mode) ||
  !rootValue ||
  !feedUrl ||
  !currentVersion ||
  !targetVersion ||
  !evidenceValue
) {
  throw new Error(
    'Usage: velopack-update-e2e-client.mjs <prepare|apply> <root> <feed> <current> <target> <evidence.json>'
  )
}

const root = resolve(rootValue)
const evidencePath = resolve(evidenceValue)
const manager = new UpdateManager(feedUrl, undefined, {
  RootAppDir: root,
  UpdateExePath: join(root, 'Update.exe'),
  PackagesDir: join(root, 'packages'),
  ManifestPath: join(root, 'current', 'sq.version'),
  CurrentBinaryDir: join(root, 'current'),
  IsPortable: false
})

if (manager.getAppId() !== 'app.arx.wallet.update-e2e') {
  throw new Error(`Unexpected installed app ID: ${manager.getAppId()}`)
}
if (manager.getCurrentVersion() !== currentVersion) {
  throw new Error(
    `Unexpected installed version: ${manager.getCurrentVersion()}`
  )
}
if (manager.isPortable()) {
  throw new Error('The isolated installed-update test resolved as portable')
}

if (mode === 'prepare') {
  await Promise.all([
    writeFile(join(root, 'preserved-root-sentinel.txt'), 'preserve', 'utf8'),
    writeFile(
      join(root, 'current', 'replace-current-sentinel.txt'),
      'replace',
      'utf8'
    )
  ])
  const update = await manager.checkForUpdatesAsync()
  if (!update || update.TargetFullRelease.Version !== targetVersion) {
    throw new Error(`Expected update ${targetVersion} was not offered`)
  }
  if (
    update.BaseRelease?.Version !== currentVersion ||
    update.DeltasToTarget.length === 0
  ) {
    throw new Error(
      `The ${currentVersion} to ${targetVersion} delta path was not offered`
    )
  }
  let progress = 0
  await manager.downloadUpdateAsync(update, (nextProgress) => {
    progress = nextProgress
  })
  const pending = manager.getUpdatePendingRestart()
  if (!pending || pending.Version !== targetVersion) {
    throw new Error(`Downloaded update ${targetVersion} was not prepared`)
  }
  await writeFile(
    evidencePath,
    JSON.stringify(
      {
        mode,
        currentVersion: manager.getCurrentVersion(),
        targetVersion,
        deltaFiles: update.DeltasToTarget.map((asset) => asset.FileName),
        pendingVersion: pending.Version,
        progress
      },
      null,
      2
    ),
    'utf8'
  )
  process.exit(0)
}

const pending = manager.getUpdatePendingRestart()
if (!pending || pending.Version !== targetVersion) {
  throw new Error(`No prepared ${targetVersion} update is ready to apply`)
}
manager.waitExitThenApplyUpdate(pending, true, false)
await writeFile(
  evidencePath,
  JSON.stringify(
    {
      mode,
      currentVersion: manager.getCurrentVersion(),
      pendingVersion: pending.Version,
      silent: true,
      restart: false
    },
    null,
    2
  ),
  'utf8'
)
