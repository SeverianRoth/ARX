import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, screen, session } from 'electron'
import { ProxyService } from './network/proxyService'
import { GostProxyGateway } from './network/gostProxyGateway'
import { ElectronProxySecretProtector } from './network/proxySecretProtector'
import { registerProxyIpc } from './network/proxyIpc'
import { registerWalletIpc } from './wallet/ipc'
import { AgentWalletBridgeServer } from './wallet/agentBridge'
import { WalletProfileManager } from './wallet/profileManager'
import {
  createWalletRuntime,
  walletProfileDataDirectory
} from './wallet/runtimeFactory'
import {
  assertMainFrameIpcSender,
  isTrustedRendererPermission,
  registerTrustedMainWindowIpcSender
} from './ipcSecurity'
import {
  createWalletCoreAdapterBridge,
  PinnedWalletCoreBridge
} from './chains/foundation/walletCore'
import { WasmWalletCoreHost } from './chains/foundation/wasmWalletCoreHost'
import { PrivacyWalletBridge } from './chains/foundation/privacyWallet'
import { MoneroWalletRpcHost } from './chains/monero/walletRpcHost'
import { ZcashWalletHost } from './chains/zcash/walletHost'
import { AnonymousRailgunService } from './privacy/anonymousRailgunService'
import { registerAnonymousRailgunIpc } from './privacy/anonymousRailgunIpc'
import { resolveRailgunRuntimeDirectory } from './privacy/railgunRuntime'
import { AnonymousFundingCoordinator } from './privacy/anonymousFundingCoordinator'
import { AnonymousPrivateOperationCoordinator } from './privacy/anonymousPrivateOperationCoordinator'
import { registerPrivateTransferIpc } from './privacy/privateTransferIpc'
import { withEvmProvider } from './wallet/evmRpc'
import { EVM_NETWORKS } from './wallet/networkConfig'
import { ElectronDeviceKeyProtector } from './wallet/electronDeviceKeyProtector'
import { WalletConnectSecureStorage } from './walletConnect/walletConnectStorage'
import { WalletConnectService } from './walletConnect/walletConnectService'
import { registerWalletConnectIpc } from './walletConnect/walletConnectIpc'
import { createVelopackAppUpdateService } from './update/velopackAppUpdater'
import { registerAppUpdateIpc } from './update/appUpdateIpc'
import type { AppUpdateService } from './update/appUpdateService'
import {
  resolveARXApplicationPaths,
  resolveARXRuntimeDataPaths,
  type ARXApplicationPaths
} from './applicationPaths'
import { WINDOWS_APP_USER_MODEL_ID } from './applicationIdentity'
import { NotificationService } from './notifications/notificationService'
import { ElectronNotificationPresenter } from './notifications/electronNotificationPresenter'
import { registerNotificationIpc } from './notifications/notificationIpc'

const defaultUserDataPath = app.getPath('userData')
const runtimeDataPaths = resolveARXRuntimeDataPaths({
  defaultUserData: defaultUserDataPath,
  portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE
})
if (runtimeDataPaths.portable) {
  app.setPath('userData', runtimeDataPaths.userData)
}

function hasExplicitIsolatedUserDataDir(): boolean {
  return process.argv.some((arg) => arg.startsWith('--user-data-dir='))
}

function isSafePackagedStartupSmokeCapture(): boolean {
  const capturePath = process.env.ARX_CAPTURE_PATH?.trim()
  if (!capturePath) return false
  if (!app.isPackaged) return true
  if (!hasExplicitIsolatedUserDataDir()) return false
  const activeUserData = resolve(app.getPath('userData'))
  // Never allow packaged capture mode against a profile that already holds a vault.
  if (existsSync(join(activeUserData, 'wallet-vault.json'))) return false
  const allowedCaptureRoot = dirname(activeUserData)
  const rel = relative(allowedCaptureRoot, resolve(capturePath))
  return rel.length > 0 && !rel.startsWith('..') && !rel.includes(':')
}

const isCaptureRun = isSafePackagedStartupSmokeCapture()
const isDevCaptureAutomation = isCaptureRun && !app.isPackaged
const isAgentBridgeEnabled = process.env.ARX_ENABLE_AGENT_BRIDGE === '1'
const WINDOW_CONTROLS_HEIGHT = 38
const WINDOW_CONTROLS_WIDTH = 138
const NATIVE_REVEAL_INTERVAL_MS = 50
let walletProfiles: WalletProfileManager | null = null
let agentWalletBridge: AgentWalletBridgeServer | null = null
let walletCoreBridge: PinnedWalletCoreBridge | null = null
let privacyWalletBridge: PrivacyWalletBridge | null = null
let anonymousRailgunService: AnonymousRailgunService | null = null
let anonymousFundingCoordinator: AnonymousFundingCoordinator | null = null
let anonymousPrivateOperationCoordinator:
  | AnonymousPrivateOperationCoordinator
  | null = null
let walletConnectService: WalletConnectService | null = null
let appUpdateService: AppUpdateService | null = null
let proxyService: ProxyService | null = null
let quitCleanupStarted = false
let quitCleanupComplete = false

app.commandLine.appendSwitch(
  'disable-features',
  'DnsPrefetching,NetworkPrediction'
)

const singleInstanceLockAcquired =
  isCaptureRun || app.requestSingleInstanceLock()
if (!singleInstanceLockAcquired) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const existing = BrowserWindow.getAllWindows().find(
      (candidate) => !candidate.isDestroyed()
    )
    if (!existing) return
    if (existing.isMinimized()) existing.restore()
    if (!existing.isVisible()) existing.show()
    existing.focus()
  })
}

function windowFromEvent(event: Electron.IpcMainEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender)
}

function isCursorInNativeRevealZone(window: BrowserWindow): boolean {
  if (
    process.platform !== 'win32' ||
    !window.isVisible() ||
    window.isMinimized() ||
    window.isMaximized() ||
    window.isFullScreen()
  ) {
    return false
  }

  const bounds = window.getBounds()
  const cursor = screen.getCursorScreenPoint()

  return (
    cursor.x >= bounds.x + bounds.width - WINDOW_CONTROLS_WIDTH &&
    cursor.x < bounds.x + bounds.width &&
    cursor.y >= bounds.y - 1 &&
    cursor.y <= bounds.y + WINDOW_CONTROLS_HEIGHT
  )
}

function registerWindowControls(): void {
  ipcMain.on('window:minimize', (event) => {
    assertMainFrameIpcSender(event)
    windowFromEvent(event)?.minimize()
  })

  ipcMain.on('window:toggle-maximize', (event) => {
    assertMainFrameIpcSender(event)
    const window = windowFromEvent(event)
    if (!window) return

    if (window.isMaximized()) {
      window.unmaximize()
    } else {
      window.maximize()
    }
  })

  ipcMain.on('window:close', (event) => {
    assertMainFrameIpcSender(event)
    windowFromEvent(event)?.close()
  })

  ipcMain.handle('window:is-maximized', (event) => {
    assertMainFrameIpcSender(event)
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false
  })

  ipcMain.handle('window:is-full-screen', (event) => {
    assertMainFrameIpcSender(event)
    return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false
  })

  ipcMain.handle('window:is-controls-reveal-active', (event) => {
    assertMainFrameIpcSender(event)
    const window = BrowserWindow.fromWebContents(event.sender)
    return window ? isCursorInNativeRevealZone(window) : false
  })

}

async function prepareWindowCapture(
  mainWindow: BrowserWindow,
  captureTab: string | undefined
): Promise<void> {
  if (
    captureTab === 'experience-simple-info' ||
    captureTab === 'experience-privacy-info' ||
    captureTab === 'experience-simple' ||
    captureTab === 'experience-privacy'
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    const mode = captureTab.includes('privacy') ? 'Privacy focused' : 'Simple'
    if (captureTab.endsWith('-info')) {
      const expanded = await mainWindow.webContents.executeJavaScript(`
        (() => {
          const label = ${JSON.stringify(mode)}
          const toggle = [...document.querySelectorAll('button')].find(
            (candidate) =>
              candidate.textContent?.trim() ===
              'What does ' + label + ' include?'
          )
          toggle?.click()
          return Boolean(toggle)
        })()
      `)
      if (!expanded) throw new Error(`${mode} explanation is unavailable`)
      await new Promise((resolve) => setTimeout(resolve, 250))
      return
    }

    const selected = await mainWindow.webContents.executeJavaScript(`
      (() => {
        const label = ${JSON.stringify(mode)}
        const choice = [...document.querySelectorAll('button')].find(
          (candidate) =>
            candidate.querySelector('strong')?.textContent?.trim() === label
        )
        choice?.click()
        return Boolean(choice)
      })()
    `)
    if (!selected) throw new Error(`${mode} choice is unavailable`)
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    const result = await mainWindow.webContents.executeJavaScript(`
      (() => ({
        dialogTitle: document.querySelector('[role="dialog"] h1')?.textContent,
        visibleAssets: [...document.querySelectorAll('[data-wallet-asset-id]')]
          .map((element) => element.getAttribute('data-wallet-asset-id')),
        profileSwitcherVisible: Boolean(
          document.querySelector('[aria-label="Wallet profile"]')
        )
      }))()
    `)
    console.log(`[capture] ${mode} result ${JSON.stringify(result)}`)
    return
  }
  if (captureTab === 'notifications' || captureTab === 'notification-settings') {
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    const bellClicked = await mainWindow.webContents.executeJavaScript(`
      (() => {
        if (document.querySelector('[aria-label="ARX notifications"]')) {
          return true
        }
        const bell = [...document.querySelectorAll('button')].find(
          (candidate) => candidate.getAttribute('aria-label')?.startsWith('Notifications')
        )
        bell?.click()
        return Boolean(bell)
      })()
    `)
    if (!bellClicked) throw new Error('Notification capture could not find the bell')
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (captureTab === 'notification-settings') {
      await mainWindow.webContents.executeJavaScript(`
        (() => {
          if (
            document.querySelector('[aria-label="Back to notifications"]')
          ) return
          const settings = document.querySelector(
            'button[aria-label="Notification settings"]'
          )
          settings?.click()
        })()
      `)
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const panelInfo = await mainWindow.webContents.executeJavaScript(`
      (() => {
        const panel = document.querySelector('[aria-label="ARX notifications"]')
        if (!panel) return null
        // A never-shown capture window can leave a newly mounted CSS animation
        // at its zero-opacity first frame. Disable only this capture animation;
        // the visible product still uses the normal menu transition.
        panel.style.animation = 'none'
        const rect = panel.getBoundingClientRect()
        const style = getComputedStyle(panel)
        return {
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height
          },
          display: style.display,
          visibility: style.visibility,
          opacity: style.opacity,
          zIndex: style.zIndex
        }
      })()
    `)
    if (!panelInfo) {
      throw new Error('Notification capture could not open the bell panel')
    }
    console.log(`[capture] notification panel ${JSON.stringify(panelInfo)}`)
    return
  }
  if (captureTab === 'swap') {
    await mainWindow.webContents.executeJavaScript(`
      (() => {
        const button = [...document.querySelectorAll('button')].find(
          (candidate) => candidate.textContent?.trim() === 'Swap'
        )
        button?.click()
      })()
    `)
    const requestedWait = Number.parseInt(
      process.env.ARX_CAPTURE_WAIT_MS ?? '5000',
      10
    )
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(Math.max(requestedWait, 500), 15_000))
    )
    return
  }
  if (
    captureTab !== 'settings' &&
    captureTab !== 'setup-password' &&
    captureTab !== 'restore-wallet'
  ) {
    return
  }

  await new Promise((resolve) => setTimeout(resolve, 1_200))
  await mainWindow.webContents.executeJavaScript(`
    (() => {
      const settings = document.querySelector(
        'button[aria-label="Open settings"]'
      )
      settings?.click()
    })()
  `)
  await new Promise((resolve) => setTimeout(resolve, 250))
  if (captureTab === 'setup-password') {
    await mainWindow.webContents.executeJavaScript(`
      (() => {
        const setup = [...document.querySelectorAll('button')].find(
          (candidate) => candidate.textContent?.trim() === 'Set up password'
        )
        setup?.click()
      })()
    `)
    await new Promise((resolve) => setTimeout(resolve, 250))
  } else if (captureTab === 'restore-wallet') {
    await mainWindow.webContents.executeJavaScript(`
      (() => {
        const restore = [...document.querySelectorAll('button')].find(
          (candidate) =>
            candidate.textContent?.trim() === 'Restore existing wallet'
        )
        restore?.click()
      })()
    `)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

async function settleCaptureAnimations(mainWindow: BrowserWindow): Promise<void> {
  await mainWindow.webContents.executeJavaScript(`
    document.getAnimations().forEach((animation) => {
      try {
        animation.finish()
      } catch {
        // Finishing is best-effort for headless visual verification.
      }
    })
    new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    })
  `)
}

function createWindow(applicationPaths: ARXApplicationPaths): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1040,
    minHeight: 700,
    show: !isCaptureRun,
    frame: false,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    title: 'ARX',
    icon: applicationPaths.icon,
    webPreferences: {
      preload: applicationPaths.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged,
      backgroundThrottling: !isCaptureRun
    }
  })

  mainWindow.setMenuBarVisibility(false)
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())
  mainWindow.webContents.on('will-redirect', (event) => event.preventDefault())
  mainWindow.webContents.on('will-attach-webview', (event) =>
    event.preventDefault()
  )

  const captureTab = isDevCaptureAutomation
    ? process.env.ARX_CAPTURE_TAB
    : undefined
  const developmentRendererUrl = app.isPackaged
    ? undefined
    : process.env.ELECTRON_RENDERER_URL
  const localRendererUrl = pathToFileURL(applicationPaths.renderer)
  if (isDevCaptureAutomation && captureTab) {
    localRendererUrl.searchParams.set('arx-capture', captureTab)
  }
  const rendererUrl = developmentRendererUrl ?? localRendererUrl.toString()
  registerTrustedMainWindowIpcSender(mainWindow, rendererUrl)

  let nativeRevealTimer: ReturnType<typeof setInterval> | null = null
  let nativeRevealActive = false

  const emitNativeRevealState = (active: boolean): void => {
    if (nativeRevealActive === active) return

    nativeRevealActive = active
    if (!mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window:controls-reveal-state', active)
    }
  }

  const sampleNativeRevealState = (): void => {
    emitNativeRevealState(isCursorInNativeRevealZone(mainWindow))
  }

  const stopNativeRevealTracking = (): void => {
    if (nativeRevealTimer !== null) {
      clearInterval(nativeRevealTimer)
      nativeRevealTimer = null
    }
    emitNativeRevealState(false)
  }

  const syncNativeRevealTracking = (): void => {
    const shouldTrack =
      process.platform === 'win32' &&
      mainWindow.isVisible() &&
      mainWindow.isFocused() &&
      !mainWindow.isMinimized() &&
      !mainWindow.isMaximized() &&
      !mainWindow.isFullScreen()

    if (!shouldTrack) {
      stopNativeRevealTracking()
      return
    }

    if (nativeRevealTimer === null) {
      nativeRevealTimer = setInterval(sampleNativeRevealState, NATIVE_REVEAL_INTERVAL_MS)
    }
    sampleNativeRevealState()
  }

  const emitMaximizedState = (): void => {
    if (!mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(
        'window:maximized-state',
        mainWindow.isMaximized()
      )
    }
    syncNativeRevealTracking()
  }

  const emitFullScreenState = (): void => {
    if (!mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(
        'window:full-screen-state',
        mainWindow.isFullScreen()
      )
    }
    syncNativeRevealTracking()
  }

  mainWindow.on('maximize', emitMaximizedState)
  mainWindow.on('unmaximize', emitMaximizedState)
  mainWindow.on('enter-full-screen', emitFullScreenState)
  mainWindow.on('leave-full-screen', emitFullScreenState)
  mainWindow.on('show', syncNativeRevealTracking)
  mainWindow.on('focus', syncNativeRevealTracking)
  mainWindow.on('restore', syncNativeRevealTracking)
  mainWindow.on('blur', stopNativeRevealTracking)
  mainWindow.on('minimize', stopNativeRevealTracking)
  mainWindow.on('hide', stopNativeRevealTracking)
  mainWindow.on('closed', () => {
    if (nativeRevealTimer !== null) {
      clearInterval(nativeRevealTimer)
      nativeRevealTimer = null
    }
  })

  if (isCaptureRun) {
    mainWindow.webContents.on('console-message', (details) => {
      console.log(
        `[renderer:${details.level}] ${details.message} (${details.sourceId}:${details.lineNumber})`
      )
    })
    mainWindow.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, validatedUrl) => {
        console.error(
          `[renderer:load-failed] ${errorCode} ${errorDescription} ${validatedUrl}`
        )
      }
    )
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      console.error(`[renderer:gone] ${details.reason} (${details.exitCode})`)
    })
  }

  mainWindow.webContents.once('did-finish-load', syncNativeRevealTracking)

  if (isCaptureRun) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void (async () => {
          const capturePath = process.env.ARX_CAPTURE_PATH
          if (!capturePath) return
          if (isDevCaptureAutomation) {
            await prepareWindowCapture(
              mainWindow,
              process.env.ARX_CAPTURE_TAB
            )
            await settleCaptureAnimations(mainWindow)
          } else {
            await new Promise((resolve) => setTimeout(resolve, 600))
          }
          mainWindow.webContents.invalidate()
          await new Promise((resolve) => setTimeout(resolve, 100))
          await mkdir(dirname(capturePath), { recursive: true })
          const image = await mainWindow.webContents.capturePage()
          await writeFile(capturePath, image.toPNG())
          app.quit()
        })().catch((error: unknown) => {
          console.error(
            `[capture] ${error instanceof Error ? error.message : 'Capture failed'}`
          )
          app.exit(1)
        })
      }, 900)
    })
  }

  if (developmentRendererUrl) {
    void mainWindow.loadURL(developmentRendererUrl)
  } else {
    void mainWindow.loadFile(
      applicationPaths.renderer,
      isDevCaptureAutomation && captureTab
        ? { search: `arx-capture=${encodeURIComponent(captureTab)}` }
        : undefined
    )
  }

  return mainWindow
}

app.whenReady().then(async () => {
  if (!singleInstanceLockAcquired) return

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      callback(isTrustedRendererPermission(webContents, permission, details))
    }
  )
  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, _requestingOrigin, details) =>
      isTrustedRendererPermission(webContents, permission, details)
  )
  if (app.isPackaged) {
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: ['file://*/*'] },
      (details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [
              "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
            ]
          }
        })
      }
    )
  }

  const applicationPaths = resolveARXApplicationPaths(app.getAppPath())
  app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)
  registerWindowControls()
  const notificationService = new NotificationService({
    statePath: join(app.getPath('userData'), 'notifications-v1.json'),
    presenter: new ElectronNotificationPresenter({
      enabled: !isCaptureRun,
      icon: applicationPaths.icon,
      focusApplication: () => {
        const window = BrowserWindow.getAllWindows().find(
          (candidate) => !candidate.isDestroyed()
        )
        if (!window) return
        if (window.isMinimized()) window.restore()
        if (!window.isVisible()) window.show()
        window.focus()
      }
    })
  })
  const localWalletCoreBridge = new PinnedWalletCoreBridge(
    new WasmWalletCoreHost()
  )
  const proxyRuntimeDirectory = app.isPackaged
    ? join(process.resourcesPath, 'native', 'proxy')
    : join(app.getAppPath(), '.tmp', 'native-stage', 'proxy')
  const localProxyService = new ProxyService(
    session.defaultSession,
    join(app.getPath('userData'), 'network-policy.json'),
    {
      gateway: new GostProxyGateway({
        executablePath: join(proxyRuntimeDirectory, 'gost.exe'),
        manifestPath: app.isPackaged
          ? join(proxyRuntimeDirectory, 'manifest.json')
          : join(
              app.getAppPath(),
              'resources',
              'native',
              'proxy',
              'manifest.json'
            )
      }),
      secretProtector: new ElectronProxySecretProtector()
    }
  )
  const moneroRuntimeDirectory = app.isPackaged
    ? join(process.resourcesPath, 'native', 'monero')
    : join(app.getAppPath(), '.tmp', 'native-stage', 'monero')
  const zcashRuntimeDirectory = app.isPackaged
    ? join(process.resourcesPath, 'native', 'zcash')
    : join(app.getAppPath(), '.tmp', 'native-stage', 'zcash')
  const localPrivacyWalletBridge = new PrivacyWalletBridge([
    new MoneroWalletRpcHost({
      manifestPath: app.isPackaged
        ? join(moneroRuntimeDirectory, 'manifest.json')
        : join(
            app.getAppPath(),
            'resources',
            'native',
            'monero',
            'manifest.json'
          ),
      runtimeDirectory: moneroRuntimeDirectory,
      walletDirectory: join(app.getPath('userData'), 'native-wallets', 'monero'),
      getProxyStatus: () => localProxyService.getStatus(),
      fetch: localProxyService.fetch.bind(localProxyService)
    }),
    new ZcashWalletHost({
      manifestPath: app.isPackaged
        ? join(zcashRuntimeDirectory, 'manifest.json')
        : join(
            app.getAppPath(),
            'resources',
            'native',
            'zcash',
            'manifest.json'
          ),
      runtimeDirectory: zcashRuntimeDirectory,
      stateDirectory: join(app.getPath('userData'), 'native-wallets', 'zcash'),
      getProxyStatus: () => localProxyService.getStatus()
    })
  ])

  // Initialize independent subsystems concurrently to cut cold-startup latency.
  await Promise.all([
    notificationService.initialize(),
    localWalletCoreBridge.initialize(),
    localProxyService.initialize(),
    localPrivacyWalletBridge.initialize()
  ])
  walletCoreBridge = localWalletCoreBridge
  proxyService = localProxyService
  privacyWalletBridge = localPrivacyWalletBridge
  registerNotificationIpc(notificationService)
  registerProxyIpc(localProxyService)

  const localAppUpdateService = createVelopackAppUpdateService({
    isDirectNetworkAllowed: () => {
      const status = localProxyService.getStatus()
      return status.ready && status.mode === 'direct'
    }
  })
  appUpdateService = localAppUpdateService
  registerAppUpdateIpc(localAppUpdateService)
  localAppUpdateService.onState((state) => {
    void notificationService.observeUpdateState(state).catch(
      (error: unknown) => {
        console.error('[notifications] Update notification failed', error)
      }
    )
  })
  const walletCoreAdapterBridge = createWalletCoreAdapterBridge(
    localWalletCoreBridge
  )
  const runtimeOptions = {
    proxyService: localProxyService,
    walletCoreBridge: localWalletCoreBridge,
    walletCoreAdapterBridge,
    privacyWalletBridge: localPrivacyWalletBridge
  }
  const anonymousDataDirectory = walletProfileDataDirectory(
    app.getPath('userData'),
    'anonymous'
  )
  const profiles = new WalletProfileManager({
    main: createWalletRuntime({
      ...runtimeOptions,
      profile: 'main',
      // Preserve every existing Main file at its original location.
      dataDirectory: walletProfileDataDirectory(
        app.getPath('userData'),
        'main'
      )
    }),
    agent: createWalletRuntime({
      ...runtimeOptions,
      profile: 'agent',
      dataDirectory: walletProfileDataDirectory(
        app.getPath('userData'),
        'agent'
      )
    }),
    anonymous: createWalletRuntime({
      ...runtimeOptions,
      profile: 'anonymous',
      dataDirectory: anonymousDataDirectory
    }),
    selectionPath: join(app.getPath('userData'), 'profile-selection.json')
  })
  await profiles.initialize()
  if ((await profiles.getProfileState()).privacyUpgradePending) {
    // A prior Simple build may already have created Anonymous before this
    // upgrade existed. Revoke its saved Direct route before any background
    // WalletConnect, funding, or private-operation service can start.
    await localProxyService.requireSelection()
  }
  walletProfiles = profiles
  const localWalletConnectService = new WalletConnectService({
    profiles,
    proxyService: localProxyService,
    storage: new WalletConnectSecureStorage(
      join(
        app.getPath('userData'),
        'walletconnect',
        'walletconnect-storage-v1.json'
      ),
      new ElectronDeviceKeyProtector()
    )
  })
  walletConnectService = localWalletConnectService
  const railgunService = new AnonymousRailgunService({
    anonymousEngine: profiles.getEngine('anonymous'),
    proxyService: localProxyService,
    runtimeDirectory: resolveRailgunRuntimeDirectory({
      packaged: app.isPackaged,
      applicationPath: app.getAppPath(),
      resourcesPath: process.resourcesPath
    }),
    anonymousDataDirectory,
    workerEntryPath: applicationPaths.railgunWorker
  })
  anonymousRailgunService = railgunService
  profiles.registerProfileVisibilityListener((profile, visible) => {
    if (profile === 'anonymous' && !visible) return railgunService.stop()
  })
  const fundingCoordinator = new AnonymousFundingCoordinator({
    mainEngine: profiles.getEngine('main'),
    agentEngine: profiles.getEngine('agent'),
    anonymousEngine: profiles.getEngine('anonymous'),
    anonymousService: railgunService,
    providerAccess: {
      run: (operation) =>
        withEvmProvider(EVM_NETWORKS.ethereum, localProxyService, operation)
    },
    anonymousDataDirectory,
    onOperationChanged: async (operation) => {
      await notificationService.observeFundingOperation(operation)
    }
  })
  anonymousFundingCoordinator = fundingCoordinator
  const privateOperationCoordinator = new AnonymousPrivateOperationCoordinator({
    anonymousEngine: profiles.getEngine('anonymous'),
    publicEngines: {
      main: profiles.getEngine('main'),
      agent: profiles.getEngine('agent'),
      anonymous: profiles.getEngine('anonymous')
    },
    service: railgunService,
    proxyService: localProxyService,
    railgunDirectory: join(anonymousDataDirectory, 'railgun'),
    onOperationChanged: async (operation) => {
      await notificationService.observePrivateOperation(operation)
    }
  })
  anonymousPrivateOperationCoordinator = privateOperationCoordinator
  await Promise.all([
    localWalletConnectService.initialize(),
    fundingCoordinator.initialize(),
    privateOperationCoordinator.initialize()
  ])
  if (isAgentBridgeEnabled) {
    const bridge = new AgentWalletBridgeServer(
      {
        agent: profiles.getEngine('agent'),
        anonymous: profiles.getEngine('anonymous')
      },
      join(app.getPath('userData'), 'agent-bridge.json'),
      {
        getStatus: () => railgunService.getStatus(),
        refreshBalances: () => railgunService.refreshBalances(),
        getPrivateHistory: () => railgunService.getPrivateHistory(),
        getWithdrawalActivity: () => railgunService.getWithdrawalActivity(),
        previewFunding: (request) =>
          fundingCoordinator.previewFundedTest(request),
        authorizeFunding: (operationId) =>
          fundingCoordinator.authorize(operationId, 'agent', 'funded-test'),
        listFundingOperations: async () =>
          (await fundingCoordinator.listOperations()).filter(
            (operation) =>
              operation.authorizationScope === 'funded-test' &&
              operation.sourceProfile === 'agent'
          ),
        previewPrivateSwap: (request) =>
          privateOperationCoordinator.previewPrivateSwap(request, 'agent-bridge'),
        previewPrivateTransfer: (request) =>
          privateOperationCoordinator.previewPrivateTransfer(
            request,
            'agent-bridge'
          ),
        previewUnshield: (request) =>
          privateOperationCoordinator.previewUnshield(request, 'agent-bridge'),
        authorizePrivate: (operationId) =>
          privateOperationCoordinator.authorize(
            operationId,
            'anonymous',
            'agent-bridge'
          ),
        listPrivateOperations: () =>
          privateOperationCoordinator.listOperations('anonymous', 'agent-bridge')
      },
      {
        isProfileEnabled: (profile) => profiles.isProfileVisible(profile)
      }
    )
    await bridge.start()
    agentWalletBridge = bridge
  }
  registerWalletIpc(profiles, notificationService)
  registerWalletConnectIpc(localWalletConnectService)
  registerAnonymousRailgunIpc(
    profiles,
    railgunService,
    privateOperationCoordinator
  )
  registerPrivateTransferIpc(profiles, fundingCoordinator)
  createWindow(applicationPaths)
  // Do not add update I/O to the critical startup path. The first check is
  // scheduled only after the wallet window has been created.
  localAppUpdateService.startAutomaticChecks()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(applicationPaths)
    }
  })
}).catch((error: unknown) => {
  console.error(
    '[startup] ARX failed closed before creating its wallet window',
    error
  )
  app.exit(1)
})

app.on('before-quit', (event) => {
  appUpdateService?.stopAutomaticChecks()
  if (quitCleanupComplete) return
  event.preventDefault()
  if (quitCleanupStarted) return
  quitCleanupStarted = true
  const currentWalletProfiles = walletProfiles
  walletProfiles = null
  const currentAgentWalletBridge = agentWalletBridge
  agentWalletBridge = null
  const currentWalletCoreBridge = walletCoreBridge
  walletCoreBridge = null
  const currentPrivacyWalletBridge = privacyWalletBridge
  privacyWalletBridge = null
  const currentAnonymousRailgunService = anonymousRailgunService
  anonymousRailgunService = null
  const currentAnonymousFundingCoordinator = anonymousFundingCoordinator
  anonymousFundingCoordinator = null
  const currentAnonymousPrivateOperationCoordinator =
    anonymousPrivateOperationCoordinator
  anonymousPrivateOperationCoordinator = null
  const currentWalletConnectService = walletConnectService
  walletConnectService = null
  const currentProxyService = proxyService
  proxyService = null
  void (async () => {
    try {
      if (currentWalletConnectService) {
        await currentWalletConnectService.dispose()
      }
      if (currentAgentWalletBridge) await currentAgentWalletBridge.close()
      if (currentAnonymousFundingCoordinator) {
        await currentAnonymousFundingCoordinator.dispose()
      }
      if (currentAnonymousPrivateOperationCoordinator) {
        await currentAnonymousPrivateOperationCoordinator.dispose()
      }
      if (currentAnonymousRailgunService) {
        await currentAnonymousRailgunService.dispose()
      }
      if (currentWalletProfiles) {
        await currentWalletProfiles.disposeAndWaitForPrivacyWallet()
      }
      await Promise.allSettled([
        ...(currentWalletCoreBridge
          ? [currentWalletCoreBridge.dispose()]
          : []),
        ...(currentPrivacyWalletBridge
          ? [currentPrivacyWalletBridge.dispose()]
          : []),
        ...(currentProxyService ? [currentProxyService.dispose()] : [])
      ])
    } finally {
      quitCleanupComplete = true
      app.quit()
    }
  })()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
