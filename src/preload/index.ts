import { contextBridge, ipcRenderer } from 'electron'
import { ARX_IPC } from '../shared/ipc'
import type { ARXProxyApi } from '../shared/proxy'
import type {
  ARXAnonymousPrivacyApi,
  ARXPrivateTransferApi
} from '../shared/privacy'
import type { ARXWalletApi } from '../shared/wallet'
import type { ARXWalletConnectApi } from '../shared/walletConnect'
import type { ARXAppUpdateApi, ARXAppUpdateState } from '../shared/update'
import type {
  ARXNotificationApi,
  ARXNotificationState
} from '../shared/notifications'

const arxWindow = {
  minimize: (): void => ipcRenderer.send('window:minimize'),
  toggleMaximize: (): void => ipcRenderer.send('window:toggle-maximize'),
  close: (): void => ipcRenderer.send('window:close'),
  isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:is-maximized'),
  isFullScreen: (): Promise<boolean> => ipcRenderer.invoke('window:is-full-screen'),
  isControlsRevealActive: (): Promise<boolean> =>
    ipcRenderer.invoke('window:is-controls-reveal-active'),
  onMaximizedState: (callback: (maximized: boolean) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, maximized: boolean): void => {
      callback(maximized)
    }

    ipcRenderer.on('window:maximized-state', listener)
    return () => ipcRenderer.removeListener('window:maximized-state', listener)
  },
  onFullScreenState: (callback: (fullScreen: boolean) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, fullScreen: boolean): void => {
      callback(fullScreen)
    }

    ipcRenderer.on('window:full-screen-state', listener)
    return () => ipcRenderer.removeListener('window:full-screen-state', listener)
  },
  onControlsRevealState: (callback: (active: boolean) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, active: boolean): void => {
      callback(active)
    }

    ipcRenderer.on('window:controls-reveal-state', listener)
    return () => ipcRenderer.removeListener('window:controls-reveal-state', listener)
  }
}

contextBridge.exposeInMainWorld('arxWindow', arxWindow)

const arxUpdate: ARXAppUpdateApi = {
  getState: () => ipcRenderer.invoke(ARX_IPC.appUpdateState),
  restartAndInstall: () =>
    ipcRenderer.invoke(ARX_IPC.appUpdateRestartAndInstall),
  onState: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: ARXAppUpdateState
    ): void => callback(state)
    ipcRenderer.on(ARX_IPC.appUpdateStateChanged, listener)
    return () =>
      ipcRenderer.removeListener(ARX_IPC.appUpdateStateChanged, listener)
  }
}

contextBridge.exposeInMainWorld('arxUpdate', arxUpdate)

const arxNotifications: ARXNotificationApi = {
  getState: () => ipcRenderer.invoke(ARX_IPC.notificationsState),
  setPreference: (kind, enabled) =>
    ipcRenderer.invoke(ARX_IPC.notificationsSetPreference, { kind, enabled }),
  markRead: (id) => ipcRenderer.invoke(ARX_IPC.notificationsMarkRead, id),
  markAllRead: () => ipcRenderer.invoke(ARX_IPC.notificationsMarkAllRead),
  dismiss: (id) => ipcRenderer.invoke(ARX_IPC.notificationsDismiss, id),
  clear: () => ipcRenderer.invoke(ARX_IPC.notificationsClear),
  onState: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: ARXNotificationState
    ): void => callback(state)
    ipcRenderer.on(ARX_IPC.notificationsStateChanged, listener)
    return () =>
      ipcRenderer.removeListener(ARX_IPC.notificationsStateChanged, listener)
  }
}

contextBridge.exposeInMainWorld('arxNotifications', arxNotifications)

const arxWallet: ARXWalletApi = {
  getProfileState: () => ipcRenderer.invoke(ARX_IPC.walletProfileState),
  configureExperience: (mode) =>
    ipcRenderer.invoke(ARX_IPC.walletConfigureExperience, mode),
  switchProfile: (profile) =>
    ipcRenderer.invoke(ARX_IPC.walletSwitchProfile, profile),
  createAgentWallet: () => ipcRenderer.invoke(ARX_IPC.walletCreateAgent),
  createAnonymousWallet: () =>
    ipcRenderer.invoke(ARX_IPC.walletCreateAnonymous),
  completePrivacyUpgrade: () =>
    ipcRenderer.invoke(ARX_IPC.walletCompletePrivacyUpgrade),
  setProfileVisibility: (profile, visible) =>
    ipcRenderer.invoke(ARX_IPC.walletSetProfileVisibility, {
      profile,
      visible
    }),
  getLinkedProfileReceiveAddress: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletLinkedProfileReceiveAddress, request),
  getStatus: () => ipcRenderer.invoke(ARX_IPC.walletStatus),
  createWallet: () => ipcRenderer.invoke(ARX_IPC.walletCreate),
  restoreWallet: (mnemonic) =>
    ipcRenderer.invoke(ARX_IPC.walletRestore, mnemonic),
  replaceWallet: (mnemonic, password) =>
    ipcRenderer.invoke(ARX_IPC.walletReplace, mnemonic, password),
  unlockWallet: (request) => ipcRenderer.invoke(ARX_IPC.walletUnlock, request),
  lockWallet: () => ipcRenderer.invoke(ARX_IPC.walletLock),
  backupSeed: (password) =>
    ipcRenderer.invoke(ARX_IPC.walletBackupSeed, password),
  backupAnonymousSeed: (kind, password) =>
    ipcRenderer.invoke(ARX_IPC.walletBackupAnonymousSeed, kind, password),
  createNewAnonymousPublicWallet: (password) =>
    ipcRenderer.invoke(
      ARX_IPC.walletCreateNewAnonymousPublicWallet,
      password
    ),
  setUpPassword: (password) =>
    ipcRenderer.invoke(ARX_IPC.walletSetUpPassword, password),
  changePassword: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletChangePassword, request),
  disablePassword: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletDisablePassword, request),
  getReceiveAddress: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletReceiveAddress, request),
  refreshPortfolio: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletRefreshPortfolio, request),
  getCachedPortfolio: () =>
    ipcRenderer.invoke(ARX_IPC.walletGetCachedPortfolio),
  refreshCustomAsset: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletRefreshCustomAsset, request),
  validateRecipient: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletValidateRecipient, request),
  previewSend: (draft) => ipcRenderer.invoke(ARX_IPC.walletPreviewSend, draft),
  previewZcashPoolTransfer: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletPreviewZcashPoolTransfer, request),
  previewCustomAssetSend: (draft) =>
    ipcRenderer.invoke(ARX_IPC.walletPreviewCustomAssetSend, draft),
  previewSweep: (draft) => ipcRenderer.invoke(ARX_IPC.walletPreviewSweep, draft),
  confirmTransaction: (previewId) =>
    ipcRenderer.invoke(ARX_IPC.walletConfirmTransaction, previewId),
  cancelTransaction: (previewId) =>
    ipcRenderer.invoke(ARX_IPC.walletCancelTransaction, previewId),
  previewEvmPendingTransactionAction: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletPreviewEvmPendingAction, request),
  openTransactionExplorer: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletOpenTransactionExplorer, request),
  exportPrivateKey: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletExportPrivateKey, request),
  exportBitcoinXpub: (addressType) =>
    ipcRenderer.invoke(ARX_IPC.walletExportBitcoinXpub, addressType),
  saveTransactionExport: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletSaveTransactionExport, request),
  getAssetCatalog: () => ipcRenderer.invoke(ARX_IPC.walletGetAssetCatalog),
  addCustomEvmNetwork: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletAddCustomEvmNetwork, request),
  removeCustomEvmNetwork: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletRemoveCustomEvmNetwork, request),
  addCustomAsset: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletAddCustomAsset, request),
  removeCustomAsset: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletRemoveCustomAsset, request),
  setAssetVisibility: (request) =>
    ipcRenderer.invoke(ARX_IPC.walletSetAssetVisibility, request),
  getSwapSettings: () => ipcRenderer.invoke(ARX_IPC.swapGetSettings),
  updateSwapSettings: (patch) =>
    ipcRenderer.invoke(ARX_IPC.swapUpdateSettings, patch),
  getSwapCapabilities: () => ipcRenderer.invoke(ARX_IPC.swapGetCapabilities),
  getSwapQuote: (request) => ipcRenderer.invoke(ARX_IPC.swapGetQuote, request),
  executeSwap: (quoteId) => ipcRenderer.invoke(ARX_IPC.swapExecute, quoteId),
  getSwapHistory: () => ipcRenderer.invoke(ARX_IPC.swapGetHistory)
}

contextBridge.exposeInMainWorld('arxWallet', arxWallet)

const arxAnonymous: ARXAnonymousPrivacyApi = {
  getStatus: () => ipcRenderer.invoke(ARX_IPC.anonymousPrivacyStatus),
  refresh: () => ipcRenderer.invoke(ARX_IPC.anonymousPrivacyRefresh),
  getPrivateHistory: () =>
    ipcRenderer.invoke(ARX_IPC.anonymousPrivateHistory),
  getWithdrawalActivity: (asset) =>
    ipcRenderer.invoke(ARX_IPC.anonymousWithdrawalActivity, asset),
  previewPrivateSwap: (request) =>
    ipcRenderer.invoke(ARX_IPC.anonymousPrivateSwapPreview, request),
  previewPrivateTransfer: (request) =>
    ipcRenderer.invoke(ARX_IPC.anonymousPrivateTransferPreview, request),
  previewUnshield: (request) =>
    ipcRenderer.invoke(ARX_IPC.anonymousUnshieldPreview, request),
  authorizePrivateOperation: (operationId) =>
    ipcRenderer.invoke(
      ARX_IPC.anonymousPrivateOperationAuthorize,
      operationId
    ),
  listPrivateOperations: () =>
    ipcRenderer.invoke(ARX_IPC.anonymousPrivateOperations)
}

contextBridge.exposeInMainWorld('arxAnonymous', arxAnonymous)

const arxPrivateTransfer: ARXPrivateTransferApi = {
  preview: (request) =>
    ipcRenderer.invoke(ARX_IPC.privateTransferPreview, request),
  authorize: (previewId) =>
    ipcRenderer.invoke(ARX_IPC.privateTransferAuthorize, previewId),
  listOperations: () =>
    ipcRenderer.invoke(ARX_IPC.privateTransferOperations)
}

contextBridge.exposeInMainWorld('arxPrivateTransfer', arxPrivateTransfer)

const arxProxy: ARXProxyApi = {
  getStatus: () => ipcRenderer.invoke(ARX_IPC.proxyStatus),
  requireSelection: () => ipcRenderer.invoke(ARX_IPC.proxyRequireSelection),
  configureAndCheck: (configuration) =>
    ipcRenderer.invoke(ARX_IPC.proxyConfigureAndCheck, configuration),
  useSystemNetwork: (mode) =>
    ipcRenderer.invoke(ARX_IPC.proxyUseSystemNetwork, mode)
}

contextBridge.exposeInMainWorld('arxProxy', arxProxy)

const arxWalletConnect: ARXWalletConnectApi = {
  getState: () => ipcRenderer.invoke(ARX_IPC.walletConnectState),
  pair: (uri) => ipcRenderer.invoke(ARX_IPC.walletConnectPair, uri),
  approveProposal: (id) =>
    ipcRenderer.invoke(ARX_IPC.walletConnectApproveProposal, id),
  rejectProposal: (id) =>
    ipcRenderer.invoke(ARX_IPC.walletConnectRejectProposal, id),
  approveRequest: (id, expectedPreviewId) =>
    ipcRenderer.invoke(
      ARX_IPC.walletConnectApproveRequest,
      id,
      expectedPreviewId
    ),
  rejectRequest: (id) =>
    ipcRenderer.invoke(ARX_IPC.walletConnectRejectRequest, id),
  disconnectSession: (topic) =>
    ipcRenderer.invoke(ARX_IPC.walletConnectDisconnectSession, topic)
}

contextBridge.exposeInMainWorld('arxWalletConnect', arxWalletConnect)
