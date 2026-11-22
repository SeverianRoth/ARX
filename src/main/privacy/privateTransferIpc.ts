import { ipcMain } from 'electron'

import type { AnonymousFundingSourceProfile } from '../../shared/privacy'
import { ARX_IPC } from '../../shared/ipc'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type { WalletProfileManager } from '../wallet/profileManager'
import type { AnonymousFundingCoordinator } from './anonymousFundingCoordinator'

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
  ipcMain.handle(ARX_IPC.privateTransferPreview, async (event, request) => {
    assertMainFrameIpcSender(event)
    return coordinator.previewUser(await activePublicSource(profiles), request)
  })

  ipcMain.handle(ARX_IPC.privateTransferAuthorize, async (event, previewId) => {
    assertMainFrameIpcSender(event)
    if (typeof previewId !== 'string') {
      throw new Error('Shield preview ID is invalid')
    }
    return coordinator.authorize(
      previewId,
      await activePublicSource(profiles),
      'user'
    )
  })

  ipcMain.handle(ARX_IPC.privateTransferOperations, async (event) => {
    assertMainFrameIpcSender(event)
    return coordinator.listOperations()
  })
}
