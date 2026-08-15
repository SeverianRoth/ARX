import { ipcMain } from 'electron'
import { z } from 'zod'

import { ARX_IPC } from '../../shared/ipc'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import { requireNativeApproval } from '../nativeApproval'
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
      const parsedId = idSchema.parse(id)
      const proposal = (await service.getState()).proposals.find(
        (candidate) => candidate.id === parsedId
      )
      if (!proposal) throw new Error('WalletConnect proposal is unavailable')
      await requireNativeApproval(event, {
        title: 'Connect WalletConnect dApp',
        message: `Connect ${proposal.peer.name || 'this dApp'} to ${proposal.profileLabel}?`,
        detail: `${proposal.peer.originVerified ? 'Verified origin' : 'Claimed origin (unverified)'}: ${proposal.peer.origin}\nAccount: ${proposal.account}\nChains: ${proposal.chains.join(', ')}`,
        confirmLabel: 'Connect dApp'
      })
      return service.approveProposal(parsedId)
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
      const parsedId = idSchema.parse(id)
      const parsedPreviewId = previewIdSchema.parse(expectedPreviewId)
      const request = (await service.getState()).requests.find(
        (candidate) => candidate.id === parsedId
      )
      if (!request) throw new Error('WalletConnect request is unavailable')
      const reviewBinding =
        request.kind === 'transaction'
          ? `\nReviewed preview: ${parsedPreviewId ?? 'missing'}`
          : request.kind === 'typed-data'
            ? `\nEIP-712 digest: ${request.typedData.payloadHash}`
            : request.kind === 'personal-sign'
              ? `\nPayload SHA-256: ${request.message.payloadHash}`
              : `\nTarget chain: ${request.target.chainId}`
      await requireNativeApproval(event, {
        title: 'Approve WalletConnect request',
        message: `Approve ${request.method} on ${request.networkName}?`,
        detail: `${request.peer.originVerified ? 'Verified origin' : 'Claimed origin (unverified)'}: ${request.peer.origin}\nAccount: ${request.account}${reviewBinding}`,
        confirmLabel: 'Approve request'
      })
      return service.approveRequest(parsedId, parsedPreviewId)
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
