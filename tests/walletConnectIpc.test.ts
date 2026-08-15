import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ARX_IPC } from '../src/shared/ipc'
import type { WalletConnectService } from '../src/main/walletConnect/walletConnectService'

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

vi.mock('../src/main/ipcSecurity', () => ({
  assertMainFrameIpcSender: vi.fn()
}))

vi.mock('../src/main/nativeApproval', () => ({
  requireNativeApproval: vi.fn()
}))

import { registerWalletConnectIpc } from '../src/main/walletConnect/walletConnectIpc'

const EVENT = { sender: {} }

function handler(channel: string): (...args: unknown[]) => unknown {
  const registered = electron.handlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler ${channel}`)
  return registered
}

describe('WalletConnect IPC boundary', () => {
  beforeEach(() => {
    electron.handlers.clear()
    electron.handle.mockClear()
  })

  it('validates pairing URIs, request IDs, and topics before the service', async () => {
    const service = {
      getState: vi.fn(),
      pair: vi.fn(),
      approveProposal: vi.fn(),
      rejectProposal: vi.fn(),
      approveRequest: vi.fn(),
      rejectRequest: vi.fn(),
      disconnectSession: vi.fn()
    } as unknown as WalletConnectService
    registerWalletConnectIpc(service)

    await expect(
      handler(ARX_IPC.walletConnectPair)(EVENT, '')
    ).rejects.toThrow()
    await expect(
      handler(ARX_IPC.walletConnectApproveRequest)(EVENT, -1)
    ).rejects.toThrow()
    await expect(
      handler(ARX_IPC.walletConnectDisconnectSession)(EVENT, 'not-a-topic')
    ).rejects.toThrow()
    expect(service.pair).not.toHaveBeenCalled()
    expect(service.approveRequest).not.toHaveBeenCalled()
    expect(service.disconnectSession).not.toHaveBeenCalled()

    const uri = `wc:${'ab'.repeat(32)}@2?relay-protocol=irn&symKey=${'cd'.repeat(32)}`
    handler(ARX_IPC.walletConnectPair)(EVENT, uri)
    expect(service.pair).toHaveBeenCalledWith(uri)
  })
})
