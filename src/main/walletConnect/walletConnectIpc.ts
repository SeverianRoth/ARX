import { ipcMain } from 'electron'
import { z } from 'zod'

import { ARX_IPC } from '../../shared/ipc'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type { WalletConnectService } from './walletConnectService'

const idSchema = z.number().int().nonnegative().safe()
const previewIdSchema = z.string().uuid().optional()
const pairingUriSchema = z.string().trim().min(1).max(4_096)
const topicSchema = z.string().regex(/^[a-fA-F0-9]{64}$/u)

export function registerWalletConnectIpc(service: WalletConnectService): void {
  ipcMain.handle(ARX_IPC.walletConnectState, async (event) => {
    assertMainFrameIpcSender(event)
    return service.getState()
  })
  ipcMain.handle(ARX_IPC.walletConnectPair, async (event, uri: unknown) => {
    assertMainFrameIpcSender(event)
    return service.pair(pairingUriSchema.parse(uri))
  })
  ipcMain.handle(
    ARX_IPC.walletConnectApproveProposal,
    async (event, id: unknown) => {
      assertMainFrameIpcSender(event)
      return service.approveProposal(idSchema.parse(id))
    }
  )
  ipcMain.handle(
    ARX_IPC.walletConnectRejectProposal,
    async (event, id: unknown) => {
      assertMainFrameIpcSender(event)
      return service.rejectProposal(idSchema.parse(id))
    }
  )
  ipcMain.handle(
    ARX_IPC.walletConnectApproveRequest,
    async (event, id: unknown, expectedPreviewId: unknown) => {
      assertMainFrameIpcSender(event)
      return service.approveRequest(
        idSchema.parse(id),
        previewIdSchema.parse(expectedPreviewId)
      )
    }
  )
  ipcMain.handle(
    ARX_IPC.walletConnectRejectRequest,
    async (event, id: unknown) => {
      assertMainFrameIpcSender(event)
      return service.rejectRequest(idSchema.parse(id))
    }
  )
  ipcMain.handle(
    ARX_IPC.walletConnectDisconnectSession,
    async (event, topic: unknown) => {
      assertMainFrameIpcSender(event)
      return service.disconnectSession(topicSchema.parse(topic))
    }
  )
}
