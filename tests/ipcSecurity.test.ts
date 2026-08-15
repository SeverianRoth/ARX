import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  fromWebContents: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: electron.fromWebContents }
}))

import {
  assertMainFrameIpcSender,
  registerTrustedMainWindowIpcSender
} from '../src/main/ipcSecurity'

function fixture(url: string): {
  window: Electron.BrowserWindow
  event: Electron.IpcMainInvokeEvent
} {
  const window = {} as Electron.BrowserWindow
  const frame = { url }
  const sender = {
    isDestroyed: () => false,
    getURL: () => url,
    mainFrame: frame
  }
  electron.fromWebContents.mockReturnValue(window)
  return {
    window,
    event: { sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent
  }
}

describe('privileged Electron IPC origin binding', () => {
  it('accepts only the registered main-frame renderer entry', () => {
    const { window, event } = fixture(
      'file:///D:/ARX/resources/app.asar/out/renderer/index.html'
    )
    registerTrustedMainWindowIpcSender(
      window,
      'file:///D:/ARX/resources/app.asar/out/renderer/index.html'
    )

    expect(assertMainFrameIpcSender(event)).toBe(window)

    ;(event.sender as unknown as { getURL: () => string }).getURL = () =>
      'https://attacker.example/'
    expect(() => assertMainFrameIpcSender(event)).toThrow(/untrusted renderer/u)
  })

  it('rejects an unregistered window, a subframe, and a changed query', () => {
    const unregistered = fixture('file:///D:/ARX/out/renderer/index.html')
    expect(() => assertMainFrameIpcSender(unregistered.event)).toThrow(
      /untrusted renderer/u
    )

    const registered = fixture(
      'file:///D:/ARX/out/renderer/index.html?arx-capture=wallet'
    )
    registerTrustedMainWindowIpcSender(
      registered.window,
      'file:///D:/ARX/out/renderer/index.html?arx-capture=wallet'
    )
    ;(registered.event.senderFrame as unknown as { url: string }).url =
      'file:///D:/ARX/out/renderer/index.html?arx-capture=other'
    expect(() => assertMainFrameIpcSender(registered.event)).toThrow(
      /untrusted renderer/u
    )

    const subframe = { url: registered.event.sender.getURL() }
    ;(registered.event as unknown as { senderFrame: unknown }).senderFrame = subframe
    expect(() => assertMainFrameIpcSender(registered.event)).toThrow(
      /untrusted renderer/u
    )
  })

  it('does not honor the development renderer override in packaged builds', async () => {
    const source = await readFile(
      join(process.cwd(), 'src', 'main', 'index.ts'),
      'utf8'
    )
    expect(source).toMatch(
      /const developmentRendererUrl = app\.isPackaged\s*\? undefined\s*:\s*process\.env\.ELECTRON_RENDERER_URL/u
    )
    expect(source).toContain(
      'registerTrustedMainWindowIpcSender(mainWindow, rendererUrl)'
    )
  })
})
