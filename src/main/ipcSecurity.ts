import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'

const trustedRendererUrls = new WeakMap<BrowserWindow, string>()

function comparableRendererUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    url.hash = ''
    return url.toString()
  } catch {
    return undefined
  }
}

/** Bind privileged IPC to the exact renderer entry loaded by this window. */
export function registerTrustedMainWindowIpcSender(
  window: BrowserWindow,
  rendererUrl: string
): void {
  const url = new URL(rendererUrl)
  if (!['file:', 'http:', 'https:'].includes(url.protocol)) {
    throw new Error('The trusted ARX renderer URL is invalid')
  }
  if (url.username || url.password) {
    throw new Error('The trusted ARX renderer URL cannot contain credentials')
  }
  trustedRendererUrls.set(window, comparableRendererUrl(url.toString())!)
}

export function assertMainFrameIpcSender(
  event: IpcMainEvent | IpcMainInvokeEvent
): BrowserWindow {
  const parent = BrowserWindow.fromWebContents(event.sender)
  const expectedUrl = parent ? trustedRendererUrls.get(parent) : undefined
  const senderUrl = event.sender.isDestroyed()
    ? ''
    : comparableRendererUrl(event.sender.getURL())
  const senderFrame = event.senderFrame
  const frameUrl = comparableRendererUrl(senderFrame?.url ?? '')
  if (
    !parent ||
    event.sender.isDestroyed() ||
    senderFrame !== event.sender.mainFrame ||
    !expectedUrl ||
    senderUrl !== expectedUrl ||
    frameUrl !== expectedUrl
  ) {
    throw new Error('Rejected IPC request from an untrusted renderer')
  }
  return parent
}
