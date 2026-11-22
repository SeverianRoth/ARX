import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ARX_IPC } from '../src/shared/ipc'
import type { WalletEngine } from '../src/main/wallet/engine'
import type { WalletProfileManager } from '../src/main/wallet/profileManager'

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  return {
    handlers,
    handle: vi.fn(
      (channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener)
      }
    ),
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
    showSaveDialog: vi.fn(),
    openExternal: vi.fn()
  }
})

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: electron.fromWebContents },
  dialog: {
    showSaveDialog: electron.showSaveDialog
  },
  ipcMain: { handle: electron.handle },
  shell: { openExternal: electron.openExternal }
}))

vi.mock('../src/main/ipcSecurity', () => ({
  assertMainFrameIpcSender: vi.fn()
}))

import { registerWalletIpc } from '../src/main/wallet/ipc'

const PREVIEW_ID = '019fb847-c5f8-7a71-9b9a-13ab1316414f'
const EVENT = { sender: {} }

function handler(channel: string): (...args: unknown[]) => unknown {
  const registered = electron.handlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler ${channel}`)
  return registered
}

function engineWith(overrides: Record<string, unknown>): WalletEngine {
  return overrides as unknown as WalletEngine
}

describe('wallet IPC authorization boundary', () => {
  beforeEach(() => {
    electron.handlers.clear()
    electron.handle.mockClear()
    electron.fromWebContents.mockClear()
    electron.showSaveDialog.mockReset()
    electron.openExternal.mockReset()
  })

  it('attributes a delayed Main refresh to its initiating profile after switching to Agent', async () => {
    let active: 'main' | 'agent' = 'main'
    const snapshot = { updatedAt: new Date().toISOString(), networks: [], market: [] }
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const main = engineWith({
      getStatus: async () => { await pending; return { profile: { id: 'main-id' } } },
      refreshPortfolio: async () => { await pending; return snapshot },
      getSwapHistory: async () => []
    })
    const observeWalletSnapshot = vi.fn(async () => undefined)
    registerWalletIpc({
      getActiveEngine: () => main, getActiveProfileKind: () => active
    } as unknown as WalletProfileManager, {
      observeWalletSnapshot, observeSwapHistory: vi.fn(async () => undefined)
    } as unknown as NonNullable<Parameters<typeof registerWalletIpc>[1]>)
    const request = handler(ARX_IPC.walletRefreshPortfolio)(EVENT, {})
    active = 'agent'
    finish()
    await request
    expect(observeWalletSnapshot).toHaveBeenCalledWith(
      { kind: 'main', id: 'main-id' }, snapshot, { historyRequested: true })
  })

  it('uses the styled ARX review as the only transaction confirmation surface', async () => {
    const confirmTransaction = vi.fn(async () => ({ txid: `0x${'ab'.repeat(32)}` }))
    const getTransactionAuthorization = vi.fn(() => ({
      id: PREVIEW_ID,
      operation: 'send',
      assetId: 'usdt',
      networkId: 'bsc',
      from: '0x000000000000000000000000000000000000dEaD',
      to: '0x2222222222222222222222222222222222222222',
      amount: '5',
      feeAmount: '0.001',
      feeSymbol: 'BNB',
      expiresAt: '2030-01-01T00:00:00.000Z',
      warnings: []
    }))
    const engine = engineWith({
      getTransactionAuthorization,
      confirmTransaction
    })
    registerWalletIpc(engine)

    await expect(
      handler(ARX_IPC.walletConfirmTransaction)(EVENT, PREVIEW_ID)
    ).resolves.toMatchObject({ txid: expect.stringMatching(/^0x/u) })
    expect(getTransactionAuthorization).toHaveBeenCalledWith(PREVIEW_ID)
    expect(confirmTransaction).toHaveBeenCalledWith(PREVIEW_ID)
  })

  it('admits only a boolean send-max request and preserves it at the engine boundary', async () => {
    const previewSend = vi.fn(async () => ({ id: PREVIEW_ID }))
    const engine = engineWith({ previewSend })
    registerWalletIpc(engine)
    const draft = {
      assetId: 'eth',
      networkId: 'ethereum',
      to: '0x000000000000000000000000000000000000dEaD',
      amount: '0.001',
      sendMax: true
    }

    await expect(
      handler(ARX_IPC.walletPreviewSend)(EVENT, draft)
    ).resolves.toMatchObject({ id: PREVIEW_ID })
    expect(previewSend).toHaveBeenCalledWith(draft)

    expect(() =>
      handler(ARX_IPC.walletPreviewSend)(EVENT, {
        ...draft,
        sendMax: 'true'
      })
    ).toThrow()
    expect(previewSend).toHaveBeenCalledTimes(1)
  })

  it('strictly validates custom EVM chain creation and deletion requests', async () => {
    const addCustomEvmNetwork = vi.fn(async (request: unknown) => ({ request }))
    const removeCustomEvmNetwork = vi.fn(async (request: unknown) => ({ request }))
    const engine = engineWith({
      addCustomEvmNetwork,
      removeCustomEvmNetwork
    })
    registerWalletIpc(engine)
    const request = {
      name: 'Example Rollup',
      rpcUrl: 'https://rpc.example.com',
      chainId: 12_345,
      nativeSymbol: 'ETH',
      explorerUrl: 'https://explorer.example.com'
    }

    await expect(
      handler(ARX_IPC.walletAddCustomEvmNetwork)(EVENT, request)
    ).resolves.toEqual({ request })
    expect(addCustomEvmNetwork).toHaveBeenCalledWith(request)
    expect(() =>
      handler(ARX_IPC.walletAddCustomEvmNetwork)(EVENT, {
        ...request,
        rpcUrl: 'https://rpc.example.com/private-key'
      })
    ).toThrow()
    expect(() =>
      handler(ARX_IPC.walletAddCustomEvmNetwork)(EVENT, {
        ...request,
        unexpected: true
      })
    ).toThrow()

    const removal = {
      networkId: 'custom-evm-0123456789abcdef01234567'
    }
    await expect(
      handler(ARX_IPC.walletRemoveCustomEvmNetwork)(EVENT, removal)
    ).resolves.toEqual({ request: removal })
    expect(removeCustomEvmNetwork).toHaveBeenCalledWith(removal)
    expect(() =>
      handler(ARX_IPC.walletRemoveCustomEvmNetwork)(EVENT, {
        networkId: 'ethereum'
      })
    ).toThrow()
  })

  it('rejects an unknown or expired preview before signing without opening Windows UI', async () => {
    const confirmTransaction = vi.fn()
    const engine = engineWith({
      getTransactionAuthorization: vi.fn(() => {
        throw new Error('The transaction preview expired; build a fresh preview')
      }),
      confirmTransaction
    })
    registerWalletIpc(engine)

    await expect(
      handler(ARX_IPC.walletConfirmTransaction)(EVENT, PREVIEW_ID)
    ).rejects.toThrow('expired')
    expect(confirmTransaction).not.toHaveBeenCalled()
  })

  it('releases a recovery phrase only after the renderer-owned ARX review', async () => {
    const backupSeed = vi.fn(async () => ({
      mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    }))
    const engine = engineWith({ backupSeed })
    registerWalletIpc(engine)

    await expect(
      handler(ARX_IPC.walletBackupSeed)(EVENT, '')
    ).resolves.toMatchObject({ mnemonic: expect.any(String) })
    expect(backupSeed).toHaveBeenCalledWith(undefined)
  })

  it('does not layer a native dialog over the renderer private-key review', async () => {
    const exported = {
      assetId: 'eth',
      networkId: 'ethereum',
      privateKey: `0x${'11'.repeat(32)}`
    }
    const exportPrivateKey = vi.fn(async () => exported)
    const engine = engineWith({ exportPrivateKey })
    registerWalletIpc(engine)

    await expect(
      handler(ARX_IPC.walletExportPrivateKey)(EVENT, {
        assetId: 'eth',
        networkId: 'ethereum'
      })
    ).resolves.toEqual(exported)
    expect(exportPrivateKey).toHaveBeenCalledWith({
      assetId: 'eth',
      networkId: 'ethereum'
    })
  })

  it('executes the retained quote from the styled Swap button without a second native prompt', async () => {
    const executeSwap = vi.fn(async () => ({
      txHash: `0x${'cd'.repeat(32)}`,
      status: 'confirmed' as const,
      explorerUrl: `https://etherscan.io/tx/0x${'cd'.repeat(32)}`,
      blockNumber: 1
    }))
    const engine = engineWith({ executeSwap })
    registerWalletIpc(engine)

    await expect(
      handler(ARX_IPC.swapExecute)(EVENT, PREVIEW_ID)
    ).resolves.toMatchObject({ status: 'confirmed' })
    expect(executeSwap).toHaveBeenCalledWith(PREVIEW_ID)
  })

  it('admits Anonymous profile switching but excludes it from linked-wallet lookup', async () => {
    const switchProfile = vi.fn(async (profile: string) => ({
      activeProfile: profile
    }))
    const getLinkedProfileReceiveAddress = vi.fn()
    const profiles = {
      getActiveEngine: vi.fn(() => engineWith({})),
      getProfileState: vi.fn(),
      switchProfile,
      getLinkedProfileReceiveAddress
    } as unknown as WalletProfileManager
    registerWalletIpc(profiles)

    await expect(
      handler(ARX_IPC.walletSwitchProfile)(EVENT, 'anonymous')
    ).resolves.toMatchObject({ activeProfile: 'anonymous' })
    expect(switchProfile).toHaveBeenCalledWith('anonymous')

    expect(() =>
      handler(ARX_IPC.walletLinkedProfileReceiveAddress)(EVENT, {
        profile: 'anonymous',
        assetId: 'eth',
        networkId: 'ethereum'
      })
    ).toThrow()
    expect(getLinkedProfileReceiveAddress).not.toHaveBeenCalled()
  })

  it('validates onboarding, optional wallet creation, and profile visibility at IPC', async () => {
    const configureExperience = vi.fn(async (mode: string) => ({
      experienceMode: mode
    }))
    const createAgentWallet = vi.fn(async () => ({ activeProfile: 'main' }))
    const createAnonymousWallet = vi.fn(async () => ({ activeProfile: 'main' }))
    const completePrivacyUpgrade = vi.fn(async () => ({
      activeProfile: 'main'
    }))
    const setProfileVisibility = vi.fn(
      async (profile: string, visible: boolean) => ({ profile, visible })
    )
    const profiles = {
      getActiveEngine: vi.fn(() => engineWith({})),
      configureExperience,
      createAgentWallet,
      createAnonymousWallet,
      completePrivacyUpgrade,
      setProfileVisibility
    } as unknown as WalletProfileManager
    registerWalletIpc(profiles)

    await expect(
      handler(ARX_IPC.walletConfigureExperience)(EVENT, 'simple')
    ).resolves.toEqual({ experienceMode: 'simple' })
    expect(configureExperience).toHaveBeenCalledWith('simple')
    expect(() =>
      handler(ARX_IPC.walletConfigureExperience)(EVENT, 'advanced')
    ).toThrow()

    await expect(
      handler(ARX_IPC.walletCreateAgent)(EVENT)
    ).resolves.toMatchObject({ activeProfile: 'main' })
    expect(createAgentWallet).toHaveBeenCalledOnce()

    await expect(
      handler(ARX_IPC.walletCreateAnonymous)(EVENT)
    ).resolves.toMatchObject({ activeProfile: 'main' })
    expect(createAnonymousWallet).toHaveBeenCalledOnce()

    await expect(
      handler(ARX_IPC.walletCompletePrivacyUpgrade)(EVENT)
    ).resolves.toMatchObject({ activeProfile: 'main' })
    expect(completePrivacyUpgrade).toHaveBeenCalledOnce()

    await expect(
      handler(ARX_IPC.walletSetProfileVisibility)(EVENT, {
        profile: 'anonymous',
        visible: false
      })
    ).resolves.toEqual({ profile: 'anonymous', visible: false })
    expect(setProfileVisibility).toHaveBeenCalledWith('anonymous', false)
    expect(() =>
      handler(ARX_IPC.walletSetProfileVisibility)(EVENT, {
        profile: 'main',
        visible: false
      })
    ).toThrow()
  })

  it('keeps split-identity backup and public rotation structurally scoped to Anonymous', async () => {
    const backupAnonymousSeed = vi.fn(async (kind: string) => ({
      mnemonic: `${kind}-fixture-phrase`
    }))
    const createNewAnonymousPublicWallet = vi.fn(async () => ({
      status: { hasProfile: true }
    }))
    const profiles = {
      getActiveEngine: vi.fn(() => engineWith({})),
      getProfileState: vi.fn(),
      switchProfile: vi.fn(),
      getLinkedProfileReceiveAddress: vi.fn(),
      backupAnonymousSeed,
      createNewAnonymousPublicWallet
    } as unknown as WalletProfileManager
    registerWalletIpc(profiles)

    await expect(
      handler(ARX_IPC.walletBackupAnonymousSeed)(EVENT, '0zk', '')
    ).resolves.toEqual({ mnemonic: '0zk-fixture-phrase' })
    expect(backupAnonymousSeed).toHaveBeenCalledWith('0zk', undefined)
    await expect(
      handler(ARX_IPC.walletBackupAnonymousSeed)(EVENT, 'main', '')
    ).rejects.toThrow()

    await expect(
      handler(ARX_IPC.walletCreateNewAnonymousPublicWallet)(EVENT, '')
    ).resolves.toMatchObject({ status: { hasProfile: true } })
    expect(createNewAnonymousPublicWallet).toHaveBeenCalledWith(undefined)
  })
})
