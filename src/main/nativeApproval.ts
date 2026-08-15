import {
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent
} from 'electron'

export async function requireNativeApproval(
  event: IpcMainInvokeEvent,
  options: {
    title: string
    message: string
    detail: string
    confirmLabel: string
  }
): Promise<void> {
  const parent = BrowserWindow.fromWebContents(event.sender)
  if (!parent || parent.isDestroyed()) {
    throw new Error('Sensitive action requires the active ARX window')
  }
  const result = await dialog.showMessageBox(parent, {
    type: 'warning',
    title: options.title,
    message: options.message,
    detail: options.detail,
    buttons: ['Cancel', options.confirmLabel],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    normalizeAccessKeys: false
  })
  if (result.response !== 1) {
    throw new Error('Sensitive action cancelled')
  }
}
