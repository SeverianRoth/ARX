import { BrowserWindow, ipcMain } from 'electron'
import { z } from 'zod'

import { ARX_IPC } from '../../shared/ipc'
import { ARX_NOTIFICATION_KINDS } from '../../shared/notifications'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type { NotificationService } from './notificationService'

const notificationKindSchema = z.enum(ARX_NOTIFICATION_KINDS)
const notificationIdSchema = z.string().uuid()
const preferenceSchema = z
  .object({
    kind: notificationKindSchema,
    enabled: z.boolean()
  })
  .strict()

export function registerNotificationIpc(
  service: NotificationService
): () => void {
  ipcMain.handle(ARX_IPC.notificationsState, (event) => {
    assertMainFrameIpcSender(event)
    return service.getState()
  })
  ipcMain.handle(
    ARX_IPC.notificationsSetPreference,
    (event, request: unknown) => {
      assertMainFrameIpcSender(event)
      const parsed = preferenceSchema.parse(request)
      return service.setPreference(parsed.kind, parsed.enabled)
    }
  )
  ipcMain.handle(ARX_IPC.notificationsMarkRead, (event, id: unknown) => {
    assertMainFrameIpcSender(event)
    return service.markRead(notificationIdSchema.parse(id))
  })
  ipcMain.handle(ARX_IPC.notificationsMarkAllRead, (event) => {
    assertMainFrameIpcSender(event)
    return service.markAllRead()
  })
  ipcMain.handle(ARX_IPC.notificationsDismiss, (event, id: unknown) => {
    assertMainFrameIpcSender(event)
    return service.dismiss(notificationIdSchema.parse(id))
  })
  ipcMain.handle(ARX_IPC.notificationsClear, (event) => {
    assertMainFrameIpcSender(event)
    return service.clear()
  })

  return service.onState((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(ARX_IPC.notificationsStateChanged, state)
      }
    }
  })
}
