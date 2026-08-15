import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AppUpdateService,
  type AppUpdateCandidate,
  type AppUpdaterPort
} from '../src/main/update/appUpdateService'

class FakeUpdater implements AppUpdaterPort {
  pending: AppUpdateCandidate | null = null
  available: AppUpdateCandidate | null = null
  checkError: Error | null = null
  pendingCalls = 0
  checkCalls = 0
  downloadCalls: AppUpdateCandidate[] = []
  applyCalls: AppUpdateCandidate[] = []

  async getPendingUpdate(): Promise<AppUpdateCandidate | null> {
    this.pendingCalls += 1
    return this.pending
  }

  async checkForUpdates(): Promise<AppUpdateCandidate | null> {
    this.checkCalls += 1
    if (this.checkError) throw this.checkError
    return this.available
  }

  async downloadUpdate(
    update: AppUpdateCandidate,
    onProgress: (percent: number) => void
  ): Promise<void> {
    this.downloadCalls.push(update)
    onProgress(42.75)
    this.pending = update
  }

  async waitExitThenApplyUpdate(update: AppUpdateCandidate): Promise<void> {
    this.applyCalls.push(update)
  }
}

function candidate(version: string): AppUpdateCandidate {
  return { version, opaque: { version } }
}

function serviceFor(
  updater: FakeUpdater,
  enabled = true,
  quitApplication = vi.fn()
): { service: AppUpdateService; quitApplication: ReturnType<typeof vi.fn> } {
  return {
    service: new AppUpdateService({
      updater,
      enabled,
      currentVersion: '0.1.0',
      initialDelayMs: 60_000,
      checkIntervalMs: 60_000,
      logger: { info: vi.fn(), error: vi.fn() },
      quitApplication
    }),
    quitApplication
  }
}

const runningServices: AppUpdateService[] = []

afterEach(() => {
  for (const service of runningServices) service.stopAutomaticChecks()
  runningServices.length = 0
})

describe('installed ARX updates', () => {
  it('stays disabled for unsupported builds and never contacts a feed', async () => {
    const updater = new FakeUpdater()
    const { service } = serviceFor(updater, false)
    service.startAutomaticChecks()

    expect(service.getState().phase).toBe('disabled')
    expect(await service.checkForUpdates()).toMatchObject({ phase: 'disabled' })
    expect(updater.pendingCalls).toBe(0)
    expect(updater.checkCalls).toBe(0)
  })

  it('downloads, prepares, and exposes readiness only after verification', async () => {
    const updater = new FakeUpdater()
    updater.available = candidate('0.1.1')
    const { service } = serviceFor(updater)
    runningServices.push(service)
    const phases: string[] = []
    service.onState((state) => phases.push(state.phase))
    service.startAutomaticChecks()

    expect(await service.checkForUpdates()).toEqual({
      phase: 'ready',
      currentVersion: '0.1.0',
      availableVersion: '0.1.1',
      downloadPercent: 100
    })
    expect(updater.downloadCalls).toHaveLength(1)
    expect(phases).toContain('checking')
    expect(phases).toContain('downloading')
    expect(phases.at(-1)).toBe('ready')
  })

  it('restores an already prepared update without downloading it again', async () => {
    const updater = new FakeUpdater()
    updater.pending = candidate('0.1.1')
    const { service } = serviceFor(updater)

    expect(await service.checkForUpdates()).toMatchObject({
      phase: 'ready',
      availableVersion: '0.1.1'
    })
    expect(updater.checkCalls).toBe(0)
    expect(updater.downloadCalls).toHaveLength(0)
  })

  it('applies only after the ready action and then requests one clean quit', async () => {
    const updater = new FakeUpdater()
    updater.pending = candidate('0.2.0')
    const { service, quitApplication } = serviceFor(updater)
    runningServices.push(service)
    service.startAutomaticChecks()

    await expect(service.restartAndInstall()).rejects.toThrow(
      'No verified ARX update is ready to install'
    )
    await service.checkForUpdates()
    expect(updater.applyCalls).toHaveLength(0)

    expect((await service.restartAndInstall()).phase).toBe('installing')
    expect(updater.applyCalls).toEqual([updater.pending])
    expect(quitApplication).toHaveBeenCalledTimes(1)
  })

  it('never applies a prepared update merely because checks stop or ARX closes', async () => {
    const updater = new FakeUpdater()
    updater.pending = candidate('0.1.1')
    const { service, quitApplication } = serviceFor(updater)
    runningServices.push(service)
    service.startAutomaticChecks()
    await service.checkForUpdates()

    service.stopAutomaticChecks()
    expect(updater.applyCalls).toHaveLength(0)
    expect(quitApplication).not.toHaveBeenCalled()
  })

  it('recovers from a failed check on the next scheduled or manual check', async () => {
    const updater = new FakeUpdater()
    updater.checkError = new Error('offline')
    const { service } = serviceFor(updater)
    runningServices.push(service)
    service.startAutomaticChecks()

    expect((await service.checkForUpdates()).phase).toBe('error')
    updater.checkError = null
    expect((await service.checkForUpdates()).phase).toBe('idle')
    expect(updater.checkCalls).toBe(2)
  })
})
