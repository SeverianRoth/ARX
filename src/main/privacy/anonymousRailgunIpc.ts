import { ipcMain } from 'electron'
import { z } from 'zod'

import { ARX_IPC } from '../../shared/ipc'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type { WalletProfileManager } from '../wallet/profileManager'
import type { AnonymousRailgunService } from './anonymousRailgunService'
import type { AnonymousPrivateOperationCoordinator } from './anonymousPrivateOperationCoordinator'
import { emptyAnonymousRailgunStatus } from './railgunProtocol'

const privateAssetSchema = z.enum(['0zk-usdt', '0zk-weth'])
const amountSchema = z.string().trim().min(1).max(64)
const railgunAddressSchema = z.string().trim().min(1).max(256)
const operationIdSchema = z.string().trim().min(8).max(160)

const privateSwapPreviewSchema = z
  .object({
    inputAsset: privateAssetSchema.optional(),
    amount: amountSchema.optional(),
    amountUsdt: amountSchema.optional()
  })
  .strict()
  .refine(
    (value) => value.amount !== undefined || value.amountUsdt !== undefined
  )

const privateTransferPreviewSchema = z
  .object({
    recipientRailgunAddress: railgunAddressSchema,
    asset: privateAssetSchema.optional(),
    amount: amountSchema.optional(),
    amountUsdt: amountSchema.optional()
  })
  .strict()
  .refine(
    (value) => value.amount !== undefined || value.amountUsdt !== undefined
  )

const unshieldPreviewSchema = z
  .object({
    kind: z.enum(['usdt', 'weth-to-native-eth', 'usdt-to-native-eth']),
    netOutput: amountSchema.optional(),
    amount: amountSchema.optional()
  })
  .strict()
  .refine((value) => {
    const hasNetOutput = value.netOutput !== undefined
    const hasAmount = value.amount !== undefined
    if (hasNetOutput === hasAmount) return false
    if (value.kind === 'usdt-to-native-eth' && !hasAmount) return false
    return true
  })

function anonymousUiVisible(profiles: WalletProfileManager): boolean {
  return profiles.isProfileVisible('anonymous')
}

function assertAnonymousUiVisible(profiles: WalletProfileManager): void {
  if (!anonymousUiVisible(profiles)) {
    throw new Error('Show Anonymous wallet before checking private balances')
  }
}

async function activeWalletContext(
  profiles: WalletProfileManager
): Promise<'main' | 'agent' | 'anonymous'> {
  const state = await profiles.getProfileState()
  return state.activeProfile
}

export function registerAnonymousRailgunIpc(
  profiles: WalletProfileManager,
  service: AnonymousRailgunService,
  privateOperations: AnonymousPrivateOperationCoordinator
): void {
  ipcMain.handle(ARX_IPC.anonymousPrivacyStatus, async (event) => {
    assertMainFrameIpcSender(event)
    if (!anonymousUiVisible(profiles)) return emptyAnonymousRailgunStatus()
    return service.getStatus()
  })

  ipcMain.handle(ARX_IPC.anonymousPrivacyRefresh, async (event) => {
    assertMainFrameIpcSender(event)
    assertAnonymousUiVisible(profiles)
    return service.refreshBalances()
  })

  ipcMain.handle(ARX_IPC.anonymousPrivateHistory, async (event) => {
    assertMainFrameIpcSender(event)
    assertAnonymousUiVisible(profiles)
    return service.getPrivateHistory()
  })

  ipcMain.handle(
    ARX_IPC.anonymousWithdrawalActivity,
    async (event, requestedAsset: unknown) => {
      assertMainFrameIpcSender(event)
      assertAnonymousUiVisible(profiles)
      const parsed = privateAssetSchema.optional().safeParse(requestedAsset)
      if (!parsed.success) {
        throw new Error('Withdrawal activity asset is invalid')
      }
      return service.getWithdrawalActivity(parsed.data)
    }
  )

  ipcMain.handle(
    ARX_IPC.anonymousPrivateSwapPreview,
    async (event, request: unknown) => {
      assertMainFrameIpcSender(event)
      const walletContextProfile = await activeWalletContext(profiles)
      const parsed = privateSwapPreviewSchema.safeParse(request)
      if (!parsed.success) {
        throw new Error('Private swap preview request is invalid')
      }
      const { inputAsset, amount, amountUsdt } = parsed.data
      return privateOperations.previewPrivateSwap({
        inputAsset,
        amount: amount ?? amountUsdt!,
        walletContextProfile
      })
    }
  )

  ipcMain.handle(
    ARX_IPC.anonymousPrivateTransferPreview,
    async (event, request: unknown) => {
      assertMainFrameIpcSender(event)
      const walletContextProfile = await activeWalletContext(profiles)
      const parsed = privateTransferPreviewSchema.safeParse(request)
      if (!parsed.success) {
        throw new Error('Private transfer preview request is invalid')
      }
      const { recipientRailgunAddress, asset, amount, amountUsdt } = parsed.data
      return privateOperations.previewPrivateTransfer({
        recipientRailgunAddress,
        asset,
        amount: amount ?? amountUsdt!,
        walletContextProfile
      })
    }
  )

  ipcMain.handle(
    ARX_IPC.anonymousUnshieldPreview,
    async (event, request: unknown) => {
      assertMainFrameIpcSender(event)
      const destinationProfile = await activeWalletContext(profiles)
      const parsed = unshieldPreviewSchema.safeParse(request)
      if (!parsed.success) {
        throw new Error('Unshield preview request is invalid')
      }
      const { kind, amount, netOutput } = parsed.data
      return privateOperations.previewUnshield({
        kind,
        ...(amount !== undefined ? { amount } : { netOutput: netOutput! }),
        destinationProfile
      })
    }
  )

  ipcMain.handle(
    ARX_IPC.anonymousPrivateOperationAuthorize,
    async (event, operationId: unknown) => {
      assertMainFrameIpcSender(event)
      const walletContextProfile = await activeWalletContext(profiles)
      const parsed = operationIdSchema.safeParse(operationId)
      if (!parsed.success) {
        throw new Error('Private operation identity is invalid')
      }
      return privateOperations.authorize(parsed.data, walletContextProfile)
    }
  )

  ipcMain.handle(ARX_IPC.anonymousPrivateOperations, async (event) => {
    assertMainFrameIpcSender(event)
    return privateOperations.listOperations(await activeWalletContext(profiles))
  })
}
