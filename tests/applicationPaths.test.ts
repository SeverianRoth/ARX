import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  resolveARXApplicationPaths,
  resolveARXRuntimeDataPaths
} from '../src/main/applicationPaths'

describe('packaged application paths', () => {
  it('resolves cross-output files from the application root, not a main chunk', () => {
    const applicationRoot = join(
      'D:\\',
      'ARX',
      'current',
      'resources',
      'app.asar'
    )

    expect(resolveARXApplicationPaths(applicationRoot)).toEqual({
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
    })
  })

  it('rejects a missing application root', () => {
    expect(() => resolveARXApplicationPaths('  ')).toThrow(
      'application root is unavailable'
    )
  })
})

describe('runtime data paths', () => {
  it('keeps installed builds on Electron default userData', () => {
    expect(
      resolveARXRuntimeDataPaths({
        defaultUserData: 'C:\\Users\\User\\AppData\\Roaming\\ARX'
      })
    ).toEqual({
      userData: 'C:\\Users\\User\\AppData\\Roaming\\ARX',
      portable: false
    })
  })

  it('isolates a portable beside its exact launcher name', () => {
    expect(
      resolveARXRuntimeDataPaths({
        defaultUserData: 'C:\\Users\\User\\AppData\\Roaming\\ARX',
        portableExecutableFile: 'D:\\ARX\\ARX First Run Portable 0.1.18.exe'
      })
    ).toEqual({
      userData: join(
        'D:\\ARX',
        'ARX First Run Portable 0.1.18 Data'
      ),
      portable: true
    })
  })
})
