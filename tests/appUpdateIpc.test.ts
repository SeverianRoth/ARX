import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ARX_IPC } from '../src/shared/ipc'
import type { AppUpdateService } from '../src/main/update/appUpdateService'

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const send = vi.fn()
  return {
    handlers,
    send,
    handle: vi.fn(
      (channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener)
      }
    ),
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send }
      }
    ])
  }
})

vi.mock('electron', () => ({
  ipcMain: { handle: electron.handle },
  BrowserWindow: { getAllWindows: electron.getAllWindows }
}))

const ipcSecurity = vi.hoisted(() => ({
  assertMainFrameIpcSender: vi.fn()
}))

vi.mock('../src/main/ipcSecurity', () => ipcSecurity)

import { registerAppUpdateIpc } from '../src/main/update/appUpdateIpc'

const EVENT = { sender: {} }

function handler(channel: string): (...args: unknown[]) => unknown {
  const registered = electron.handlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler ${channel}`)
  return registered
}

describe('ARX app-update IPC boundary', () => {
  beforeEach(() => {
    electron.handlers.clear()
    electron.handle.mockClear()
    electron.send.mockClear()
    ipcSecurity.assertMainFrameIpcSender.mockClear()
  })

  it('exposes state and the fixed restart-install action to the main frame', async () => {
    let listener: ((state: unknown) => void) | undefined
    const state = {
      phase: 'ready',
      currentVersion: '0.1.0',
      availableVersion: '0.1.1',
      downloadPercent: 100
    } as const
    const service = {
      getState: vi.fn(() => state),
      restartAndInstall: vi.fn(async () => ({ ...state, phase: 'installing' })),
      onState: vi.fn((next: (state: unknown) => void) => {
        listener = next
        return vi.fn()
      })
    } as unknown as AppUpdateService

    registerAppUpdateIpc(service)
    expect(handler(ARX_IPC.appUpdateState)(EVENT)).toEqual(state)
    await expect(
      handler(ARX_IPC.appUpdateRestartAndInstall)(EVENT)
    ).resolves.toMatchObject({
      phase: 'installing'
    })
    expect(ipcSecurity.assertMainFrameIpcSender).toHaveBeenCalledTimes(2)

    listener?.(state)
    expect(electron.send).toHaveBeenCalledWith(
      ARX_IPC.appUpdateStateChanged,
      state
    )
  })
})
