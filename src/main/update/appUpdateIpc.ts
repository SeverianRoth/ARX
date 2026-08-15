import { BrowserWindow, ipcMain } from 'electron'

import { ARX_IPC } from '../../shared/ipc'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type { AppUpdateService } from './appUpdateService'

export function registerAppUpdateIpc(service: AppUpdateService): () => void {
  ipcMain.handle(ARX_IPC.appUpdateState, (event) => {
    assertMainFrameIpcSender(event)
    return service.getState()
  })
  ipcMain.handle(ARX_IPC.appUpdateRestartAndInstall, (event) => {
    assertMainFrameIpcSender(event)
    return service.restartAndInstall()
  })

  return service.onState((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(ARX_IPC.appUpdateStateChanged, state)
      }
    }
  })
}
