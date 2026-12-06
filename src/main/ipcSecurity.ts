import {
  BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'

const trustedRendererUrls = new WeakMap<BrowserWindow, string>()
const registeredRendererUrls = new Set<string>()

const ALLOWED_RENDERER_PERMISSIONS = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'deprecated-sync-clipboard-read'
])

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
  const comparable = comparableRendererUrl(url.toString())!
  trustedRendererUrls.set(window, comparable)
  registeredRendererUrls.add(comparable)
}

export function isTrustedRendererPermission(
  webContents: WebContents | null,
  permission: string,
  details?: {
    readonly isMainFrame?: boolean
    readonly requestingUrl?: string
  }
): boolean {
  if (!ALLOWED_RENDERER_PERMISSIONS.has(permission)) return false
  if (details?.isMainFrame === false) return false
  const requestedUrl = details?.requestingUrl
    ? comparableRendererUrl(details.requestingUrl)
    : undefined
  if (details?.requestingUrl && !requestedUrl) return false
  if (!webContents) {
    return Boolean(requestedUrl && registeredRendererUrls.has(requestedUrl))
  }
  if (webContents.isDestroyed()) return false
  const parent = BrowserWindow.fromWebContents(webContents)
  const expectedUrl = parent ? trustedRendererUrls.get(parent) : undefined
  if (!expectedUrl) return false
  const currentUrl = comparableRendererUrl(webContents.getURL())
  if (currentUrl !== expectedUrl) return false
  if (
    requestedUrl &&
    requestedUrl !== expectedUrl &&
    !(expectedUrl.startsWith('file:///') && requestedUrl === 'file:///')
  ) {
    return false
  }
  return true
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
