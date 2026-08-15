import { describe, expect, it, vi } from 'vitest'

import type {
  ChainAdapter,
  ChainAdapterContext,
  ChainDescriptor,
  ChainModule
} from '../src/main/chains/foundation/adapter'
import {
  assertAdapterCapability,
  BLOCKED_CHAIN_ACCOUNT_DERIVER,
  createChainAccountDeriver,
  defineChainCapabilities
} from '../src/main/chains/foundation/adapter'
import {
  CHAIN_OPERATIONS,
  ChainAdapterError
} from '../src/main/chains/foundation/errors'
import { createPreparedTransaction } from '../src/main/chains/foundation/preparedTransaction'
import {
  ChainRegistry,
  registerDiscoveredChainModules
} from '../src/main/chains/foundation/registry'
import { createDeterministicFakeTransport } from '../src/main/chains/foundation/testing/fakeTransport'
import { createBundledChainRegistry } from '../src/main/chains/modules'

function descriptor(chainId: string, networkId: string): ChainDescriptor {
  return {
    chainId,
    displayName: chainId.toUpperCase(),
    networkIds: [networkId],
    capabilities: defineChainCapabilities(CHAIN_OPERATIONS)
  }
}

function adapterFor(
  moduleDescriptor: ChainDescriptor,
  context: ChainAdapterContext
): ChainAdapter {
  return {
    descriptor: moduleDescriptor,
    async derivePublicAccount(request) {
      return {
        chainId: moduleDescriptor.chainId,
        networkId: request.networkId,
        accountId: `${moduleDescriptor.chainId}:0`,
        address: `${moduleDescriptor.chainId}-address`
      }
    },
    async validateAddress(request) {
      return {
        valid: request.address.endsWith('-address'),
        normalizedAddress: request.address.toLowerCase(),
        networkId: request.networkId
      }
    },
    async refreshBalances(request) {
      return {
        chainId: moduleDescriptor.chainId,
        networkId: request.networkId,
        accountId: request.account.accountId,
        observedAt: new Date(context.now()).toISOString(),
        balances: []
      }
    },
    async refreshHistory(request) {
      return {
        chainId: moduleDescriptor.chainId,
        networkId: request.networkId,
        accountId: request.account.accountId,
        observedAt: new Date(context.now()).toISOString(),
        items: [],
        complete: true
      }
    },
    async getReceiveAddress(request) {
      return {
        chainId: moduleDescriptor.chainId,
        networkId: request.networkId,
        accountId: request.account.accountId,
        address: request.account.address
      }
    },
    async previewSend(request) {
      return createPreparedTransaction({
        chainId: moduleDescriptor.chainId,
        networkId: request.networkId,
        operation: 'send',
        createdAtMs: context.now(),
        expiresAtMs: context.now() + 60_000,
        intent: {
          from: request.account.address,
          to: request.to,
          assetId: request.assetId,
          amountAtomic: request.amountAtomic,
          warnings: []
        },
        signing: {
          engine: 'chain-native',
          format: 'test',
          signedFormat: 'test-signed',
          key: { id: request.account.accountId, kind: 'vault-profile' },
          payload: Uint8Array.of(1)
        },
        chainData: {}
      })
    },
    async previewSweep(request) {
      return createPreparedTransaction({
        chainId: moduleDescriptor.chainId,
        networkId: request.networkId,
        operation: 'sweep',
        createdAtMs: context.now(),
        expiresAtMs: context.now() + 60_000,
        intent: {
          from: 'source',
          to: request.destinationAccount.address,
          assetId: request.assetId,
          amountAtomic: '1',
          warnings: []
        },
        signing: {
          engine: 'chain-native',
          format: 'test',
          signedFormat: 'test-signed',
          key: request.sourceKey,
          payload: Uint8Array.of(1)
        },
        chainData: {}
      })
    },
    async broadcastPrepared(transaction) {
      return {
        transactionId: transaction.signed.transactionId ?? 'test-transaction',
        acceptedAt: new Date(context.now()).toISOString(),
        endpointClass: 'rpc'
      }
    }
  }
}

function moduleFor(chainId: string, networkId: string): ChainModule {
  const moduleDescriptor = descriptor(chainId, networkId)
  return {
    descriptor: moduleDescriptor,
    create: (context) => adapterFor(moduleDescriptor, context)
  }
}

describe('chain adapter foundation', () => {
  it('discovers independent modules deterministically and caches each adapter', async () => {
    const fake = createDeterministicFakeTransport()
    const registry = new ChainRegistry({
      transport: fake.transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => 1_700_000_000_000
    })
    const alpha = moduleFor('alpha', 'alpha-testnet')
    const beta = moduleFor('beta', 'beta-testnet')
    const alphaCreate = vi.spyOn(alpha, 'create')

    await registerDiscoveredChainModules(registry, {
      './beta/module.ts': async () => ({ chainModule: beta }),
      './alpha/module.ts': async () => ({ chainModule: alpha })
    })

    expect(registry.descriptors.map((item) => item.chainId)).toEqual([
      'alpha',
      'beta'
    ])
    expect(registry.chainIdForNetwork('beta-testnet')).toBe('beta')
    expect(await registry.getAdapter('alpha')).toBe(
      await registry.getAdapter('alpha')
    )
    expect(alphaCreate).toHaveBeenCalledTimes(1)
    await registry.dispose()
  })

  it(
    'expands the stable per-chain module glob without a central manifest',
    async () => {
      const registry = await createBundledChainRegistry({
        transport: createDeterministicFakeTransport().transport,
        deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
        now: Date.now
      })
      expect(Array.isArray(registry.descriptors)).toBe(true)
      await registry.dispose()
    },
    30_000
  )

  it('rejects duplicate network ownership without a central switch', () => {
    const registry = new ChainRegistry({
      transport: createDeterministicFakeTransport().transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: Date.now
    })
    registry.register(moduleFor('alpha', 'shared-testnet'))
    expect(() => registry.register(moduleFor('beta', 'shared-testnet'))).toThrow(
      /already owned/u
    )
  })

  it('disposes an adapter that fails descriptor verification', async () => {
    const context: ChainAdapterContext = {
      transport: createDeterministicFakeTransport().transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: Date.now
    }
    const moduleDescriptor = descriptor('alpha', 'alpha-testnet')
    const mismatchedAdapter = adapterFor(
      descriptor('beta', 'beta-testnet'),
      context
    )
    const dispose = vi.fn()
    mismatchedAdapter.dispose = dispose
    const registry = new ChainRegistry(context)
    registry.register({
      descriptor: moduleDescriptor,
      create: () => mismatchedAdapter
    })

    await expect(registry.getAdapter('alpha')).rejects.toMatchObject({
      code: 'verification_failed'
    })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('rejects a forged transport or deriver at the registry boundary', () => {
    const transport = createDeterministicFakeTransport().transport
    expect(
      () =>
        new ChainRegistry({
          transport: {} as ChainAdapterContext['transport'],
          deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
          now: Date.now
        })
    ).toThrowError(expect.objectContaining({ code: 'network_policy_violation' }))
    expect(
      () =>
        new ChainRegistry({
          transport,
          deriver: {} as ChainAdapterContext['deriver'],
          now: Date.now
        })
    ).toThrowError(expect.objectContaining({ code: 'signer_unavailable' }))
  })

  it('derives public data through an opaque main-process key reference', async () => {
    const publicKey = Uint8Array.of(2, 3, 4)
    const deriver = createChainAccountDeriver({
      async derivePublicAccount(request) {
        expect(request.key).toEqual({ id: 'profile:0', kind: 'vault-profile' })
        expect(request).not.toHaveProperty('seed')
        return {
          address: 'public-address',
          publicKey,
          derivationPath: request.derivationPath
        }
      }
    })
    const result = await deriver.derivePublicAccount({
      chainId: 'alpha',
      networkId: 'alpha-testnet',
      engine: 'wallet-core',
      key: { id: 'profile:0', kind: 'vault-profile' },
      derivationPath: "m/44'/1'/0'/0/0",
      coinType: 1
    })
    publicKey.fill(0)
    expect(result).toEqual({
      address: 'public-address',
      publicKey: Uint8Array.of(2, 3, 4),
      derivationPath: "m/44'/1'/0'/0/0"
    })
    expect(Object.isFrozen(deriver)).toBe(true)
  })

  it('exposes stable capability and public error categories only', () => {
    const disabled = {
      ...descriptor('alpha', 'alpha-testnet'),
      capabilities: defineChainCapabilities(['validateAddress'])
    }
    expect(() => assertAdapterCapability(disabled, 'previewSweep')).toThrowError(
      expect.objectContaining({ code: 'unsupported' })
    )

    const cause = new Error('private diagnostic')
    const error = new ChainAdapterError('network_unavailable', 'RPC unavailable', {
      chainId: 'alpha',
      networkId: 'alpha-testnet',
      operation: 'refreshBalances',
      cause
    })
    expect(error.diagnostic).toContain('private diagnostic')
    expect(error.toPublicError()).toEqual({
      code: 'network_unavailable',
      message: 'RPC unavailable',
      retryable: true,
      chainId: 'alpha',
      networkId: 'alpha-testnet',
      operation: 'refreshBalances'
    })
    expect(error.toPublicError()).not.toHaveProperty('diagnostic')
    expect(error.toPublicError()).not.toHaveProperty('cause')
  })
})
