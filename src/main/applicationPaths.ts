import { basename, dirname, join } from 'node:path'

export interface ARXApplicationPaths {
  readonly icon: string
  readonly preload: string
  readonly renderer: string
  readonly railgunWorker: string
}

export interface ARXRuntimeDataPaths {
  readonly userData: string
  readonly portable: boolean
}

/**
 * Portable builds keep every vault and cache beside the launcher. The selected
 * directory is derived from the full launcher name so a dedicated first-run
 * test artifact cannot open or modify an installed ARX profile.
 */
export function resolveARXRuntimeDataPaths(input: {
  readonly defaultUserData: string
  readonly portableExecutableFile?: string
}): ARXRuntimeDataPaths {
  const portableExecutableFile = input.portableExecutableFile?.trim()
  if (!portableExecutableFile) {
    return {
      userData: input.defaultUserData,
      portable: false
    }
  }
  const launcherName = basename(portableExecutableFile).replace(/\.exe$/iu, '')
  const safeLauncherName = launcherName
    .replaceAll(/[^a-z0-9 ._-]+/giu, '-')
    .trim()
  if (!safeLauncherName) {
    throw new Error('The ARX portable launcher name is invalid')
  }
  return {
    userData: join(
      dirname(portableExecutableFile),
      `${safeLauncherName} Data`
    ),
    portable: true
  }
}

/**
 * Resolve packaged runtime files from Electron's application root. Main code
 * may be emitted into Rollup chunks, so `__dirname` is not a stable application
 * root and must never be used for these cross-output paths.
 */
export function resolveARXApplicationPaths(
  applicationRoot: string
): ARXApplicationPaths {
  if (applicationRoot.trim().length === 0) {
    throw new Error('ARX application root is unavailable')
  }

  return {
    icon: join(
      applicationRoot,
      'icons',
      'png',
      'transparent',
      'arx-mark-white-256.png'
    ),
    preload: join(applicationRoot, 'out', 'preload', 'index.js'),
    renderer: join(applicationRoot, 'out', 'renderer', 'index.html'),
    railgunWorker: join(
      applicationRoot,
      'out',
      'main',
      'railgun-worker.js'
    )
  }
}
