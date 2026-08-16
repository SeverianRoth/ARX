import { describe, expect, it, vi } from 'vitest'

import type { ProxyService } from '../src/main/network/proxyService'
import { AnonymousRailgunService } from '../src/main/privacy/anonymousRailgunService'
import {
  emptyAnonymousRailgunStatus,
  RAILGUN_ETHEREUM_RPC_URLS
} from '../src/main/privacy/railgunProtocol'
import type { RailgunWorkerClient } from '../src/main/privacy/railgunWorkerClient'
import type { WalletEngine } from '../src/main/wallet/engine'

function walletEngine(): WalletEngine {
  return {
    getStatus: vi.fn(async () => ({
      unlocked: true,
      profile: { id: 'rotated-public-profile' }
    })),
    getPrivacySessionEntropy: vi.fn(() => new Uint8Array(32).fill(7)),
    getPrivacyProfileId: vi.fn(() => 'anonymous-test-profile'),
    registerSessionDisposer: vi.fn(() => vi.fn())
  } as unknown as WalletEngine
}

function proxyService(): ProxyService {
  return {
    getStatus: vi.fn(() => ({
      mode: 'proxy',
      configured: true,
      ready: true,
      endpoint: { protocol: 'socks5', host: '127.0.0.1', port: 1080 }
    }))
  } as unknown as ProxyService
}

function status(
  phase: 'scanning' | 'ready' | 'error',
  initialized: boolean
) {
  return {
    ...emptyAnonymousRailgunStatus(phase),
    initialized,
    networkReady: phase === 'ready',
    scan: {
      utxoProgress: phase === 'scanning' ? 0.1 : phase === 'ready' ? 1 : 0,
      txidProgress: phase === 'ready' ? 1 : 0,
      utxoStatus: phase === 'ready' ? 'Complete' : 'Updated',
      txidStatus: phase === 'ready' ? 'Complete' : undefined
    },
    ...(phase === 'error' ? { error: 'synthetic initialization failure' } : {})
  }
}

describe('AnonymousRailgunService worker lifecycle', () => {
  it('distinguishes unloaded balances from a zero cached balance', () => {
    expect(emptyAnonymousRailgunStatus()).toMatchObject({
      balancesLoaded: false,
      balances: { spendable: '0' }
    })
  })

  it('returns cached scan status without waiting for the complete first sync', async () => {
    let onStatus: (value: ReturnType<typeof status>) => void = () => undefined
    let finishInitialization: (value: ReturnType<typeof status>) => void = () =>
      undefined
    const pendingInitialization = new Promise<ReturnType<typeof status>>(
      (resolve) => {
        finishInitialization = resolve
      }
    )
    const initialize = vi.fn(async () => {
      const scanning = status('scanning', true)
      onStatus(scanning)
      return pendingInitialization
    })
    const reset = vi.fn(async () => undefined)
    const dispose = vi.fn(async () => undefined)
    let constructed = 0
    let constructedRpcUrls: readonly string[] = []
    class FakeWorkerClient {
      readonly isUsable = true

      constructor(options: {
        onStatus(value: ReturnType<typeof status>): void
        rpcUrls: readonly string[]
      }) {
        constructed += 1
        onStatus = options.onStatus
        constructedRpcUrls = options.rpcUrls
      }

      initialize = initialize
      reset = reset
      dispose = dispose
    }
    const service = new AnonymousRailgunService({
      anonymousEngine: walletEngine(),
      proxyService: proxyService(),
      runtimeDirectory: 'D:\\railgun-runtime',
      anonymousDataDirectory: 'D:\\anonymous-data',
      workerEntryPath: 'D:\\application\\out\\main\\railgun-worker.js',
      workerClientFactory:
        FakeWorkerClient as unknown as typeof RailgunWorkerClient
    })
    try {
      await expect(service.getStatus()).resolves.toMatchObject({
        phase: 'scanning',
        initialized: true,
        scan: { utxoProgress: 0.1 }
      })
      await expect(service.getStatus()).resolves.toMatchObject({
        phase: 'scanning'
      })
      expect(constructed).toBe(1)
      expect(constructedRpcUrls).toBe(RAILGUN_ETHEREUM_RPC_URLS)
      expect(initialize).toHaveBeenCalledOnce()
      expect(initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          profileId: 'anonymous-test-profile',
          rpcUrls: RAILGUN_ETHEREUM_RPC_URLS
        })
      )
      expect(reset).not.toHaveBeenCalled()
      const ready = status('ready', true)
      onStatus(ready)
      finishInitialization(ready)
      await vi.waitFor(() => expect(initialize).toHaveResolved())
    } finally {
      await service.dispose()
    }
  })

  it('cools down automatic retries and lets an explicit refresh retry immediately', async () => {
    let onStatus: (value: ReturnType<typeof status>) => void = () => undefined
    const initialize = vi
      .fn()
      .mockImplementationOnce(async () => {
        onStatus(status('error', false))
        throw new Error('synthetic initialization failure')
      })
      .mockImplementationOnce(async () => {
        const ready = status('ready', true)
        onStatus(ready)
        return ready
      })
    const reset = vi.fn(async () => undefined)
    const dispose = vi.fn(async () => undefined)
    const refreshBalances = vi.fn(async () => status('ready', true))
    let constructed = 0
    class FakeWorkerClient {
      readonly isUsable = true

      constructor(options: { onStatus(value: ReturnType<typeof status>): void }) {
        constructed += 1
        onStatus = options.onStatus
      }

      initialize = initialize
      refreshBalances = refreshBalances
      reset = reset
      dispose = dispose
    }
    const service = new AnonymousRailgunService({
      anonymousEngine: walletEngine(),
      proxyService: proxyService(),
      runtimeDirectory: 'D:\\railgun-runtime',
      anonymousDataDirectory: 'D:\\anonymous-data',
      workerEntryPath: 'D:\\application\\out\\main\\railgun-worker.js',
      workerClientFactory:
        FakeWorkerClient as unknown as typeof RailgunWorkerClient
    })
    try {
      await expect(service.getStatus()).resolves.toMatchObject({ phase: 'error' })
      await expect(service.getStatus()).resolves.toMatchObject({
        phase: 'error'
      })
      expect(initialize).toHaveBeenCalledOnce()
      await expect(service.refreshBalances()).resolves.toMatchObject({
        phase: 'ready',
        networkReady: true
      })
      expect(constructed).toBe(2)
      expect(initialize).toHaveBeenCalledTimes(2)
      expect(refreshBalances).toHaveBeenCalledOnce()
      expect(reset).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledOnce()
    } finally {
      await service.dispose()
    }
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('replaces a worker that became unusable after a command failure', async () => {
    let constructed = 0
    const clients: Array<{ usable: boolean }> = []
    const dispose = vi.fn(async () => undefined)
    class FakeWorkerClient {
      readonly state = { usable: true }
      readonly onStatus: (value: ReturnType<typeof status>) => void

      constructor(options: { onStatus(value: ReturnType<typeof status>): void }) {
        constructed += 1
        clients.push(this.state)
        this.onStatus = options.onStatus
      }

      get isUsable(): boolean {
        return this.state.usable
      }

      initialize = vi.fn(async () => {
        const ready = status('ready', true)
        this.onStatus(ready)
        return ready
      })
      refreshBalances = vi.fn(async () => {
        this.state.usable = false
        throw new Error('synthetic worker timeout')
      })
      dispose = dispose
    }
    const service = new AnonymousRailgunService({
      anonymousEngine: walletEngine(),
      proxyService: proxyService(),
      runtimeDirectory: 'D:\\railgun-runtime',
      anonymousDataDirectory: 'D:\\anonymous-data',
      workerEntryPath: 'D:\\application\\out\\main\\railgun-worker.js',
      workerClientFactory:
        FakeWorkerClient as unknown as typeof RailgunWorkerClient
    })
    try {
      await service.ensureStarted()
      await expect(service.refreshBalances()).rejects.toThrow(
        'synthetic worker timeout'
      )
      expect(dispose).toHaveBeenCalledOnce()
      await service.ensureStarted()
      expect(constructed).toBe(2)
      expect(clients).toHaveLength(2)
    } finally {
      await service.dispose()
    }
  })
})
