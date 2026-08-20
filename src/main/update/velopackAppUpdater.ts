import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { app } from 'electron'
import {
  UpdateManager,
  type UpdateInfo,
  type VelopackAsset
} from 'velopack'

import {
  AppUpdateService,
  type AppUpdateCandidate,
  type AppUpdaterPort
} from './appUpdateService'
import { isInstalledUpdateBuild } from './updateEligibility'

interface VelopackCandidate extends AppUpdateCandidate {
  readonly opaque: UpdateInfo | VelopackAsset
}

// Velopack validates feed hashes, but this build does not yet pin and verify a
// publisher signature rooted outside that same mutable feed. Installed updates
// therefore remain fail-closed instead of treating feed-controlled hashes as
// release authenticity.
export const TRUSTED_UPDATE_SIGNATURES_ENFORCED = false

export function parseRuntimeUpdateFeedUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('ARX update configuration has no feed URL')
  }

  const parsed = new URL(value.trim())
  const loopbackHost = ['127.0.0.1', 'localhost', '[::1]'].includes(
    parsed.hostname
  )
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && loopbackHost)
  ) {
    throw new Error(
      'ARX update feed must use HTTPS, except loopback HTTP during development'
    )
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      'ARX update feed cannot contain credentials, a query, or a fragment'
    )
  }

  return parsed.toString().replace(/\/$/u, '')
}

function readUpdateFeedUrl(configurationPath: string): string {
  const configuration = readFileSync(configurationPath, 'utf8')
  const rawUrl = /^url:\s*(\S+)\s*$/mu.exec(configuration)?.[1]
  return parseRuntimeUpdateFeedUrl(rawUrl)
}

export function createVelopackUpdaterPort(
  manager: UpdateManager
): AppUpdaterPort {
  return {
    getPendingUpdate: async () => {
      const pending = manager.getUpdatePendingRestart()
      return pending
        ? { version: pending.Version, opaque: pending }
        : null
    },
    checkForUpdates: async () => {
      const update = await manager.checkForUpdatesAsync()
      return update
        ? {
            version: update.TargetFullRelease.Version,
            opaque: update
          }
        : null
    },
    downloadUpdate: async (candidate, onProgress) => {
      await manager.downloadUpdateAsync(
        candidate.opaque as UpdateInfo,
        onProgress
      )
    },
    waitExitThenApplyUpdate: async (candidate) => {
      manager.waitExitThenApplyUpdate(
        (candidate as VelopackCandidate).opaque,
        true,
        true
      )
    }
  }
}

function disabledUpdaterPort(): AppUpdaterPort {
  const disabled = async (): Promise<never> => {
    throw new Error('ARX installed updates are disabled for this build')
  }
  return {
    getPendingUpdate: disabled,
    checkForUpdates: disabled,
    downloadUpdate: disabled,
    waitExitThenApplyUpdate: disabled
  }
}

export function createVelopackAppUpdateService(): AppUpdateService {
  const configurationPath = join(process.resourcesPath, 'app-update.yml')
  let enabled = isInstalledUpdateBuild({
    isPackaged: app.isPackaged,
    platform: process.platform,
    portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE,
    hasUpdateConfiguration: existsSync(configurationPath),
    hasTrustedReleaseVerifier: TRUSTED_UPDATE_SIGNATURES_ENFORCED
  })
  let updater = disabledUpdaterPort()

  if (enabled) {
    try {
      const manager = new UpdateManager(readUpdateFeedUrl(configurationPath))
      if (manager.isPortable()) {
        enabled = false
      } else {
        updater = createVelopackUpdaterPort(manager)
      }
    } catch (error: unknown) {
      enabled = false
      console.error('[update] Velopack install boundary is unavailable', error)
    }
  }

  return new AppUpdateService({
    updater,
    currentVersion: app.getVersion(),
    enabled,
    quitApplication: () => app.quit()
  })
}
