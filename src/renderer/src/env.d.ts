/// <reference types="vite/client" />

import type { ARXWalletApi } from '../../shared/wallet'
import type { ARXProxyApi } from '../../shared/proxy'
import type {
  ARXAnonymousPrivacyApi,
  ARXPrivateTransferApi
} from '../../shared/privacy'
import type { ARXWalletConnectApi } from '../../shared/walletConnect'
import type { ARXAppUpdateApi } from '../../shared/update'
import type { ARXNotificationApi } from '../../shared/notifications'

interface ARXWindowControls {
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  isMaximized: () => Promise<boolean>
  isFullScreen: () => Promise<boolean>
  isControlsRevealActive: () => Promise<boolean>
  onMaximizedState: (callback: (maximized: boolean) => void) => () => void
  onFullScreenState: (callback: (fullScreen: boolean) => void) => () => void
  onControlsRevealState: (callback: (active: boolean) => void) => () => void
}

declare global {
  interface Window {
    arxWindow: ARXWindowControls
    arxUpdate: ARXAppUpdateApi
    arxNotifications: ARXNotificationApi
    arxWallet: ARXWalletApi
    arxAnonymous: ARXAnonymousPrivacyApi
    arxPrivateTransfer: ARXPrivateTransferApi
    arxProxy: ARXProxyApi
    arxWalletConnect: ARXWalletConnectApi
  }
}

export {}
