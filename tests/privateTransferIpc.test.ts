import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ARX_IPC } from '../src/shared/ipc'
import type { AnonymousFundingCoordinator } from '../src/main/privacy/anonymousFundingCoordinator'
import type { AnonymousPrivateOperationCoordinator } from '../src/main/privacy/anonymousPrivateOperationCoordinator'
import type { AnonymousRailgunService } from '../src/main/privacy/anonymousRailgunService'
import type { WalletProfileManager } from '../src/main/wallet/profileManager'

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  return {
    handlers,
    handle: vi.fn(
      (channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener)
      }
    )
  }
})

vi.mock('electron', () => ({
  ipcMain: { handle: electron.handle }
}))

const ipcSecurity = vi.hoisted(() => ({
  assertMainFrameIpcSender: vi.fn()
}))

vi.mock('../src/main/ipcSecurity', () => ipcSecurity)

import { registerAnonymousRailgunIpc } from '../src/main/privacy/anonymousRailgunIpc'
import { registerPrivateTransferIpc } from '../src/main/privacy/privateTransferIpc'

const EVENT = { sender: {} }
const PREVIEW_ID = '019f7c61-a6ec-72ec-8ffc-018d7f89d2ef'

function handler(channel: string): (...args: unknown[]) => unknown {
  const registered = electron.handlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler ${channel}`)
  return registered
}

function profiles(
  activeProfile: 'main' | 'agent' | 'anonymous',
  anonymousVisible = true
) {
  return {
    getProfileState: vi.fn(async () => ({ activeProfile })),
    isProfileVisible: vi.fn((profile: string) =>
      profile === 'anonymous' ? anonymousVisible : true
    )
  } as unknown as WalletProfileManager
}

function coordinatorWith(overrides: Record<string, unknown>) {
  return overrides as unknown as AnonymousFundingCoordinator
}

function privateOperationsWith(overrides: Record<string, unknown>) {
  return overrides as unknown as AnonymousPrivateOperationCoordinator
}

describe('Private Transfer IPC boundaries', () => {
  beforeEach(() => {
    electron.handlers.clear()
    electron.handle.mockClear()
    ipcSecurity.assertMainFrameIpcSender.mockClear()
  })

  it.each(['main', 'agent'] as const)(
    'binds preview and authorization to the active %s profile',
    async (activeProfile) => {
      const previewUser = vi.fn(async () => ({ id: PREVIEW_ID }))
      const authorize = vi.fn(async () => ({ id: PREVIEW_ID }))
      const coordinator = coordinatorWith({
        previewUser,
        authorize,
        listOperations: vi.fn(async () => [])
      })
      registerPrivateTransferIpc(profiles(activeProfile), coordinator)

      const request = { sourceAsset: 'usdt', sourceAmount: '10' }
      await expect(
        handler(ARX_IPC.privateTransferPreview)(EVENT, request)
      ).resolves.toMatchObject({ id: PREVIEW_ID })
      await expect(
        handler(ARX_IPC.privateTransferAuthorize)(EVENT, PREVIEW_ID)
      ).resolves.toMatchObject({ id: PREVIEW_ID })

      expect(previewUser).toHaveBeenCalledWith(activeProfile, request)
      expect(authorize).toHaveBeenCalledWith(PREVIEW_ID, activeProfile, 'user')
      expect(ipcSecurity.assertMainFrameIpcSender).toHaveBeenCalledTimes(2)
    }
  )

  it('binds Anonymous public shielding to the independent Anonymous public wallet', async () => {
    const previewUser = vi.fn(async () => ({ id: PREVIEW_ID }))
    const authorize = vi.fn(async () => ({ id: PREVIEW_ID }))
    const coordinator = coordinatorWith({
      previewUser,
      authorize,
      listOperations: vi.fn(async () => [])
    })
    registerPrivateTransferIpc(profiles('anonymous'), coordinator)

    const request = {
      sourceAsset: 'eth',
      sourceAmount: '0.01',
      targetAsset: '0zk-weth'
    }
    await expect(
      handler(ARX_IPC.privateTransferPreview)(EVENT, request)
    ).resolves.toMatchObject({ id: PREVIEW_ID })
    await expect(
      handler(ARX_IPC.privateTransferAuthorize)(EVENT, PREVIEW_ID)
    ).resolves.toMatchObject({ id: PREVIEW_ID })

    expect(previewUser).toHaveBeenCalledWith('anonymous', request)
    expect(authorize).toHaveBeenCalledWith(PREVIEW_ID, 'anonymous', 'user')
  })

  it('does not expose the Agent-only funded experiment or any unshield method', () => {
    const coordinator = coordinatorWith({
      previewUser: vi.fn(),
      authorize: vi.fn(),
      listOperations: vi.fn()
    })
    registerPrivateTransferIpc(profiles('agent'), coordinator)

    expect([...electron.handlers.keys()].sort()).toEqual(
      [
        ARX_IPC.privateTransferAuthorize,
        ARX_IPC.privateTransferOperations,
        ARX_IPC.privateTransferPreview
      ].sort()
    )
    expect(
      [...electron.handlers.keys()].some((channel) =>
        /funded|unshield|withdraw/ui.test(channel)
      )
    ).toBe(false)
  })

  it('shares 0zk state while binding actions and Out to the active wallet context', async () => {
    const getStatus = vi.fn(async () => ({ phase: 'ready' }))
    const refreshBalances = vi.fn(async () => ({ phase: 'ready' }))
    const getWithdrawalActivity = vi.fn(async () => undefined)
    const getPrivateHistory = vi.fn(async () => [])
    const service = {
      getStatus,
      refreshBalances,
      getWithdrawalActivity,
      getPrivateHistory
    } as unknown as AnonymousRailgunService
    const previewPrivateSwap = vi.fn(async () => ({ id: 'private-swap' }))
    const previewPrivateTransfer = vi.fn(async () => ({ id: 'private-send' }))
    const previewUnshield = vi.fn(async () => ({ id: 'unshield' }))
    const authorize = vi.fn(async () => ({ id: 'authorized' }))
    const listOperations = vi.fn(async () => [])
    const privateOperations = privateOperationsWith({
      previewPrivateSwap,
      previewPrivateTransfer,
      previewUnshield,
      authorize,
      listOperations
    })

    registerAnonymousRailgunIpc(profiles('agent'), service, privateOperations)
    await expect(
      handler(ARX_IPC.anonymousPrivacyStatus)(EVENT)
    ).resolves.toMatchObject({ phase: 'ready' })
    await expect(
      handler(ARX_IPC.anonymousPrivacyRefresh)(EVENT)
    ).resolves.toMatchObject({ phase: 'ready' })
    await expect(
      handler(ARX_IPC.anonymousWithdrawalActivity)(EVENT, '0zk-weth')
    ).resolves.toBeUndefined()
    await expect(
      handler(ARX_IPC.anonymousPrivateHistory)(EVENT)
    ).resolves.toEqual([])
    await expect(
      handler(ARX_IPC.anonymousPrivateSwapPreview)(EVENT, {
        inputAsset: '0zk-weth',
        amount: '0.001'
      })
    ).resolves.toMatchObject({ id: 'private-swap' })
    await expect(
      handler(ARX_IPC.anonymousPrivateTransferPreview)(EVENT, {
        recipientRailgunAddress: '0zk-recipient',
        asset: '0zk-weth',
        amount: '0.001'
      })
    ).resolves.toMatchObject({ id: 'private-send' })
    await expect(
      handler(ARX_IPC.anonymousUnshieldPreview)(EVENT, {
        kind: 'weth-to-native-eth',
        netOutput: '0.0005'
      })
    ).resolves.toMatchObject({ id: 'unshield' })
    await expect(
      handler(ARX_IPC.anonymousUnshieldPreview)(EVENT, {
        kind: 'usdt-to-native-eth',
        amount: '5'
      })
    ).resolves.toMatchObject({ id: 'unshield' })
    await expect(
      handler(ARX_IPC.anonymousPrivateOperationAuthorize)(EVENT, PREVIEW_ID)
    ).resolves.toMatchObject({ id: 'authorized' })
    await expect(
      handler(ARX_IPC.anonymousPrivateOperations)(EVENT)
    ).resolves.toEqual([])
    expect(getStatus).toHaveBeenCalledTimes(1)
    expect(refreshBalances).toHaveBeenCalledTimes(1)
    expect(getWithdrawalActivity).toHaveBeenCalledTimes(1)
    expect(getPrivateHistory).toHaveBeenCalledTimes(1)
    expect(getWithdrawalActivity).toHaveBeenCalledWith('0zk-weth')
    expect(previewPrivateSwap).toHaveBeenCalledWith({
      inputAsset: '0zk-weth',
      amount: '0.001',
      walletContextProfile: 'agent'
    })
    expect(previewPrivateTransfer).toHaveBeenCalledWith({
      recipientRailgunAddress: '0zk-recipient',
      asset: '0zk-weth',
      amount: '0.001',
      walletContextProfile: 'agent'
    })
    expect(previewUnshield).toHaveBeenCalledWith({
      kind: 'weth-to-native-eth',
      netOutput: '0.0005',
      destinationProfile: 'agent'
    })
    expect(previewUnshield).toHaveBeenCalledWith({
      kind: 'usdt-to-native-eth',
      amount: '5',
      destinationProfile: 'agent'
    })
    expect(authorize).toHaveBeenCalledWith(PREVIEW_ID, 'agent')
    expect(listOperations).toHaveBeenCalledTimes(1)
  })

  it('does not start or refresh the private balance runtime while Anonymous is hidden', async () => {
    const getStatus = vi.fn()
    const refreshBalances = vi.fn()
    const getPrivateHistory = vi.fn()
    const service = {
      getStatus,
      refreshBalances,
      getPrivateHistory
    } as unknown as AnonymousRailgunService
    registerAnonymousRailgunIpc(
      profiles('main', false),
      service,
      privateOperationsWith({})
    )

    await expect(
      handler(ARX_IPC.anonymousPrivacyStatus)(EVENT)
    ).resolves.toMatchObject({ initialized: false, balancesLoaded: false })
    await expect(
      handler(ARX_IPC.anonymousPrivacyRefresh)(EVENT)
    ).rejects.toThrow('Show Anonymous wallet')
    await expect(
      handler(ARX_IPC.anonymousPrivateHistory)(EVENT)
    ).rejects.toThrow('Show Anonymous wallet')
    expect(getStatus).not.toHaveBeenCalled()
    expect(refreshBalances).not.toHaveBeenCalled()
    expect(getPrivateHistory).not.toHaveBeenCalled()
  })

  it('rejects malformed Anonymous private-operation IPC payloads', async () => {
    const previewPrivateSwap = vi.fn()
    const previewPrivateTransfer = vi.fn()
    const previewUnshield = vi.fn()
    const authorize = vi.fn()
    const privateOperations = privateOperationsWith({
      previewPrivateSwap,
      previewPrivateTransfer,
      previewUnshield,
      authorize,
      listOperations: vi.fn(async () => [])
    })
    const service = {} as AnonymousRailgunService
    registerAnonymousRailgunIpc(
      profiles('anonymous'),
      service,
      privateOperations
    )

    await expect(
      handler(ARX_IPC.anonymousPrivateSwapPreview)(EVENT, { amountUsdt: 2.5 })
    ).rejects.toThrow('Private swap preview request is invalid')
    await expect(
      handler(ARX_IPC.anonymousPrivateTransferPreview)(EVENT, {
        recipientRailgunAddress: '0zk-recipient'
      })
    ).rejects.toThrow('Private transfer preview request is invalid')
    await expect(
      handler(ARX_IPC.anonymousUnshieldPreview)(EVENT, {
        kind: 'public-send',
        netOutput: '1'
      })
    ).rejects.toThrow('Unshield preview request is invalid')
    await expect(
      handler(ARX_IPC.anonymousUnshieldPreview)(EVENT, {
        kind: 'usdt-to-native-eth',
        netOutput: '1'
      })
    ).rejects.toThrow('Unshield preview request is invalid')
    await expect(
      handler(ARX_IPC.anonymousUnshieldPreview)(EVENT, {
        kind: 'usdt',
        amount: '1',
        netOutput: '1'
      })
    ).rejects.toThrow('Unshield preview request is invalid')
    await expect(
      handler(ARX_IPC.anonymousPrivateOperationAuthorize)(EVENT, 42)
    ).rejects.toThrow('Private operation identity is invalid')

    expect(previewPrivateSwap).not.toHaveBeenCalled()
    expect(previewPrivateTransfer).not.toHaveBeenCalled()
    expect(previewUnshield).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
  })
})
