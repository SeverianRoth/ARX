import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.1.2',
    quit: vi.fn()
  }
}))

vi.mock('velopack', () => ({
  UpdateManager: class {}
}))

import {
  createVelopackUpdaterPort,
  isOfficialUpdateFeedUrl,
  OFFICIAL_UPDATE_FEED_URL,
  parseRuntimeUpdateFeedUrl
} from '../src/main/update/velopackAppUpdater'
import type {
  UpdateInfo,
  UpdateManager,
  VelopackAsset
} from 'velopack'

function asset(version: string): VelopackAsset {
  return {
    PackageId: 'app.arx.wallet',
    Version: version,
    Type: 'Full',
    FileName: `ARX-${version}-full.nupkg`,
    SHA1: '1'.repeat(40),
    SHA256: '2'.repeat(64),
    Size: 100,
    NotesMarkdown: '',
    NotesHtml: ''
  }
}

describe('Velopack installed update adapter', () => {
  const manager = {
    getUpdatePendingRestart: vi.fn(),
    checkForUpdatesAsync: vi.fn(),
    downloadUpdateAsync: vi.fn(),
    waitExitThenApplyUpdate: vi.fn()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    manager.getUpdatePendingRestart.mockReturnValue(null)
    manager.checkForUpdatesAsync.mockResolvedValue(null)
    manager.downloadUpdateAsync.mockResolvedValue(undefined)
  })

  it('permits production HTTPS and loopback-only development HTTP feeds', () => {
    expect(
      parseRuntimeUpdateFeedUrl(' https://updates.example.com/windows/ ')
    ).toBe('https://updates.example.com/windows')
    expect(parseRuntimeUpdateFeedUrl('http://127.0.0.1:3000/')).toBe(
      'http://127.0.0.1:3000'
    )
    expect(parseRuntimeUpdateFeedUrl('http://localhost:3000/windows/')).toBe(
      'http://localhost:3000/windows'
    )
  })

  it('enables installed updates only for the repository release feed', () => {
    expect(OFFICIAL_UPDATE_FEED_URL).toBe(
      'https://github.com/SeverianRoth/ARX/releases/latest/download'
    )
    expect(isOfficialUpdateFeedUrl(`${OFFICIAL_UPDATE_FEED_URL}/`)).toBe(true)
    expect(isOfficialUpdateFeedUrl('https://updates.example.com/windows')).toBe(
      false
    )
    expect(isOfficialUpdateFeedUrl('http://127.0.0.1:3000')).toBe(false)
  })

  it.each([
    undefined,
    '',
    'http://updates.example.com/windows',
    'http://localhost.example.com:3000/windows',
    'ftp://127.0.0.1:3000/windows',
    'https://user:secret@updates.example.com/windows',
    'https://updates.example.com/windows?channel=win',
    'https://updates.example.com/windows#win'
  ])('rejects an unsafe runtime feed value: %s', (value) => {
    expect(() => parseRuntimeUpdateFeedUrl(value)).toThrow()
  })

  it('keeps the native update token in the main process', async () => {
    const full = asset('0.1.3')
    const update: UpdateInfo = {
      TargetFullRelease: full,
      DeltasToTarget: [],
      IsDowngrade: false
    }
    manager.checkForUpdatesAsync.mockResolvedValue(update)
    const port = createVelopackUpdaterPort(manager as unknown as UpdateManager)

    const candidate = await port.checkForUpdates()
    expect(candidate).toEqual({ version: '0.1.3', opaque: update })
    const progress = vi.fn()
    await port.downloadUpdate(candidate!, progress)
    expect(manager.downloadUpdateAsync).toHaveBeenCalledWith(update, progress)
  })

  it('applies only the exact locally prepared asset in silent restart mode', async () => {
    const pending = asset('0.1.3')
    manager.getUpdatePendingRestart.mockReturnValue(pending)
    const port = createVelopackUpdaterPort(manager as unknown as UpdateManager)

    const candidate = await port.getPendingUpdate()
    expect(candidate).toEqual({ version: '0.1.3', opaque: pending })
    await port.waitExitThenApplyUpdate(candidate!)
    expect(manager.waitExitThenApplyUpdate).toHaveBeenCalledWith(
      pending,
      true,
      true
    )
  })
})
