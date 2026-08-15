import { ipcMain } from 'electron'

import { ARX_IPC } from '../../shared/ipc'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type {
  ARXProxyConfiguration,
  ARXSystemNetworkMode
} from '../../shared/proxy'
import {
  parseProxyConfiguration,
  parseSystemNetworkMode,
  ProxyService
} from './proxyService'

export function registerProxyIpc(proxy: ProxyService): void {
  ipcMain.handle(ARX_IPC.proxyStatus, (event) => {
    assertMainFrameIpcSender(event)
    return proxy.getStatus()
  })
  ipcMain.handle(ARX_IPC.proxyRequireSelection, async (event) => {
    assertMainFrameIpcSender(event)
    return {
      status: await proxy.requireSelection()
    }
  })
  ipcMain.handle(
    ARX_IPC.proxyConfigureAndCheck,
    async (event, configuration: unknown) => {
      assertMainFrameIpcSender(event)
      const parsed = parseProxyConfiguration(
        configuration
      ) as ARXProxyConfiguration
      return {
        status: await proxy.configureAndCheck(parsed)
      }
    }
  )
  ipcMain.handle(
    ARX_IPC.proxyUseSystemNetwork,
    async (event, mode: unknown) => {
      assertMainFrameIpcSender(event)
      const parsed = parseSystemNetworkMode(mode) as ARXSystemNetworkMode
      return {
        status: await proxy.useSystemNetwork(parsed)
      }
    }
  )
}
