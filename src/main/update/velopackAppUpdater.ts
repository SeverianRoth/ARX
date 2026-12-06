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

export function parseRuntimeUpdateFeedUrl(
  value: unknown,
  options?: { readonly allowLoopbackHttp?: boolean }
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('ARX update configuration has no feed URL')
  }

  const parsed = new URL(value.trim())
  const allowLoopbackHttp = options?.allowLoopbackHttp ?? true
  const loopbackHost = ['127.0.0.1', 'localhost', '[::1]'].includes(
    parsed.hostname
  )
  if (
    parsed.protocol !== 'https:' &&
    !(allowLoopbackHttp && parsed.protocol === 'http:' && loopbackHost)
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

function readUpdateFeedUrl(
  configurationPath: string,
  allowLoopbackHttp: boolean
): string {
  const configuration = readFileSync(configurationPath, 'utf8')
  const match = /^url:\s*(.+?)\s*$/mu.exec(configuration)
  let rawUrl = match?.[1]?.trim()
  if (
    rawUrl &&
    ((rawUrl.startsWith('"') && rawUrl.endsWith('"')) ||
      (rawUrl.startsWith("'") && rawUrl.endsWith("'")))
  ) {
    rawUrl = rawUrl.slice(1, -1)
  }
  return parseRuntimeUpdateFeedUrl(rawUrl, { allowLoopbackHttp })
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

export function createVelopackAppUpdateService(options?: {
  readonly isDirectNetworkAllowed?: () => boolean
}): AppUpdateService {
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
      const feedUrl = readUpdateFeedUrl(configurationPath, !app.isPackaged)
      const manager = new UpdateManager(feedUrl)
      if (manager.isPortable()) {
        enabled = false
      } else {
        const inner = createVelopackUpdaterPort(manager)
        // Velopack's native downloader does not honor ARX's local SOCKS5 proxy
        // boundary. Fail closed whenever direct network access is not allowed.
        const assertDirectAllowed = (): void => {
          if (options?.isDirectNetworkAllowed && !options.isDirectNetworkAllowed()) {
            throw new Error(
              'Automatic updates are paused while ARX proxy-only routing is active'
            )
          }
        }
        updater = {
          getPendingUpdate: () => inner.getPendingUpdate(),
          checkForUpdates: async () => {
            assertDirectAllowed()
            return await inner.checkForUpdates()
          },
          downloadUpdate: async (candidate, onProgress) => {
            assertDirectAllowed()
            return await inner.downloadUpdate(candidate, onProgress)
          },
          waitExitThenApplyUpdate: (candidate) =>
            inner.waitExitThenApplyUpdate(candidate)
        }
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
