import { describe, expect, it } from 'vitest'

import { isInstalledUpdateBuild } from '../src/main/update/updateEligibility'
import { isReadyToRestartForUpdate } from '../src/renderer/src/features/update/updatePresentation'
import type { ARXAppUpdateState } from '../src/shared/update'

function state(phase: ARXAppUpdateState['phase']): ARXAppUpdateState {
  return {
    phase,
    currentVersion: '0.1.0',
    availableVersion: phase === 'ready' ? '0.1.1' : null,
    downloadPercent: phase === 'ready' ? 100 : null
  }
}

describe('ARX update eligibility and presentation', () => {
  it('enables updates only for an installed packaged Windows build with config', () => {
    expect(
      isInstalledUpdateBuild({
        isPackaged: true,
        platform: 'win32',
        hasUpdateConfiguration: true,
        hasTrustedReleaseVerifier: true
      })
    ).toBe(true)
    expect(
      isInstalledUpdateBuild({
        isPackaged: true,
        platform: 'win32',
        portableExecutableFile: 'D:\\ARX Portable.exe',
        hasUpdateConfiguration: true,
        hasTrustedReleaseVerifier: true
      })
    ).toBe(false)
    expect(
      isInstalledUpdateBuild({
        isPackaged: false,
        platform: 'win32',
        hasUpdateConfiguration: true,
        hasTrustedReleaseVerifier: true
      })
    ).toBe(false)
    expect(
      isInstalledUpdateBuild({
        isPackaged: true,
        platform: 'win32',
        hasUpdateConfiguration: false,
        hasTrustedReleaseVerifier: true
      })
    ).toBe(false)
    expect(
      isInstalledUpdateBuild({
        isPackaged: true,
        platform: 'win32',
        hasUpdateConfiguration: true,
        hasTrustedReleaseVerifier: false
      })
    ).toBe(false)
  })

  it('shows the header action only after the package is ready', () => {
    expect(isReadyToRestartForUpdate(null)).toBe(false)
    expect(isReadyToRestartForUpdate(state('checking'))).toBe(false)
    expect(isReadyToRestartForUpdate(state('downloading'))).toBe(false)
    expect(isReadyToRestartForUpdate(state('ready'))).toBe(true)
  })
})
