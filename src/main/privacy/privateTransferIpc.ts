import { ipcMain } from 'electron'
import { z } from 'zod'

import type { AnonymousFundingSourceProfile } from '../../shared/privacy'
import { ARX_IPC } from '../../shared/ipc'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type { WalletProfileManager } from '../wallet/profileManager'
import type { AnonymousFundingCoordinator } from './anonymousFundingCoordinator'

const privateTransferPreviewSchema = z
  .object({
    sourceAsset: z.enum(['eth', 'usdt']),
    sourceAmount: z.string().trim().min(1).max(64),
    targetAsset: z.enum(['0zk-usdt', '0zk-weth']).optional()
  })
  .strict()

const previewIdSchema = z.string().trim().min(1).max(160)

async function activePublicSource(
  profiles: WalletProfileManager
): Promise<AnonymousFundingSourceProfile> {
  const state = await profiles.getProfileState()
  return state.activeProfile
}

export function registerPrivateTransferIpc(
  profiles: WalletProfileManager,
  coordinator: AnonymousFundingCoordinator
): void {
  ipcMain.handle(
    ARX_IPC.privateTransferPreview,
    async (event, request: unknown) => {
      assertMainFrameIpcSender(event)
      const parsed = privateTransferPreviewSchema.safeParse(request)
      if (!parsed.success) {
        throw new Error('Private transfer preview request is invalid')
      }
      return coordinator.previewUser(
        await activePublicSource(profiles),
        parsed.data
      )
    }
  )

  ipcMain.handle(
    ARX_IPC.privateTransferAuthorize,
    async (event, previewId: unknown) => {
      assertMainFrameIpcSender(event)
      const parsed = previewIdSchema.safeParse(previewId)
      if (!parsed.success) {
        throw new Error('Shield preview ID is invalid')
      }
      return coordinator.authorize(
        parsed.data,
        await activePublicSource(profiles),
        'user'
      )
    }
  )

  ipcMain.handle(ARX_IPC.privateTransferOperations, async (event) => {
    assertMainFrameIpcSender(event)
    return coordinator.listOperations()
  })
}
