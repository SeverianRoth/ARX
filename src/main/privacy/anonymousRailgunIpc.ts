import { ipcMain } from 'electron'

import { ARX_IPC } from '../../shared/ipc'
import type { AnonymousShieldOutKind } from '../../shared/privacy'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import type { WalletProfileManager } from '../wallet/profileManager'
import type { AnonymousRailgunService } from './anonymousRailgunService'
import type { AnonymousPrivateOperationCoordinator } from './anonymousPrivateOperationCoordinator'
import { emptyAnonymousRailgunStatus } from './railgunProtocol'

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
    async (event, requestedAsset) => {
      assertMainFrameIpcSender(event)
      if (
        requestedAsset !== undefined &&
        !['0zk-usdt', '0zk-weth'].includes(String(requestedAsset))
      ) {
        throw new Error('Withdrawal activity asset is invalid')
      }
      return service.getWithdrawalActivity(
        requestedAsset as '0zk-usdt' | '0zk-weth' | undefined
      )
    }
  )

  ipcMain.handle(ARX_IPC.anonymousPrivateSwapPreview, async (event, request) => {
    assertMainFrameIpcSender(event)
    const walletContextProfile = await activeWalletContext(profiles)
    const inputAsset = request && typeof request === 'object'
      ? Reflect.get(request, 'inputAsset')
      : undefined
    if (
      !request ||
      typeof request !== 'object' ||
      (inputAsset !== undefined &&
        !['0zk-usdt', '0zk-weth'].includes(String(inputAsset))) ||
      typeof (Reflect.get(request, 'amount') ??
        Reflect.get(request, 'amountUsdt')) !== 'string'
    ) {
      throw new Error('Private swap preview request is invalid')
    }
    return privateOperations.previewPrivateSwap({
      inputAsset: inputAsset as
        | '0zk-usdt'
        | '0zk-weth'
        | undefined,
      amount: (Reflect.get(request, 'amount') ??
        Reflect.get(request, 'amountUsdt')) as string,
      walletContextProfile
    })
  })

  ipcMain.handle(
    ARX_IPC.anonymousPrivateTransferPreview,
    async (event, request) => {
      assertMainFrameIpcSender(event)
      const walletContextProfile = await activeWalletContext(profiles)
      const recipientRailgunAddress = request && typeof request === 'object'
        ? Reflect.get(request, 'recipientRailgunAddress')
        : undefined
      const amount = request && typeof request === 'object'
        ? Reflect.get(request, 'amount') ?? Reflect.get(request, 'amountUsdt')
        : undefined
      const asset = request && typeof request === 'object'
        ? Reflect.get(request, 'asset')
        : undefined
      if (
        typeof recipientRailgunAddress !== 'string' ||
        typeof amount !== 'string' ||
        (asset !== undefined &&
          !['0zk-usdt', '0zk-weth'].includes(String(asset)))
      ) {
        throw new Error('Private transfer preview request is invalid')
      }
      return privateOperations.previewPrivateTransfer({
        recipientRailgunAddress,
        asset: asset as
          | '0zk-usdt'
          | '0zk-weth'
          | undefined,
        amount,
        walletContextProfile
      })
    }
  )

  ipcMain.handle(ARX_IPC.anonymousUnshieldPreview, async (event, request) => {
    assertMainFrameIpcSender(event)
    const destinationProfile = await activeWalletContext(profiles)
    const kind = request && typeof request === 'object'
      ? Reflect.get(request, 'kind')
      : undefined
    const netOutput = request && typeof request === 'object'
      ? Reflect.get(request, 'netOutput')
      : undefined
    const amount = request && typeof request === 'object'
      ? Reflect.get(request, 'amount')
      : undefined
    const usdtToNativeEth = kind === 'usdt-to-native-eth'
    const hasNetOutput = typeof netOutput === 'string'
    const hasAmount = typeof amount === 'string'
    if (
      !['usdt', 'weth-to-native-eth', 'usdt-to-native-eth'].includes(String(kind)) ||
      hasNetOutput === hasAmount ||
      (usdtToNativeEth && !hasAmount)
    ) {
      throw new Error('Unshield preview request is invalid')
    }
    return privateOperations.previewUnshield({
      kind: kind as AnonymousShieldOutKind,
      ...(hasAmount
        ? { amount: amount as string }
        : { netOutput: netOutput as string }),
      destinationProfile
    })
  })

  ipcMain.handle(
    ARX_IPC.anonymousPrivateOperationAuthorize,
    async (event, operationId) => {
      assertMainFrameIpcSender(event)
      const walletContextProfile = await activeWalletContext(profiles)
      if (typeof operationId !== 'string') {
        throw new Error('Private operation identity is invalid')
      }
      return privateOperations.authorize(operationId, walletContextProfile)
    }
  )

  ipcMain.handle(ARX_IPC.anonymousPrivateOperations, async (event) => {
    assertMainFrameIpcSender(event)
    return privateOperations.listOperations(await activeWalletContext(profiles))
  })
}
