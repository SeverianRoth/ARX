import { describe, expect, it, vi } from 'vitest'

import { verifyWalletCoreDifferentialCases } from '../src/main/chains/foundation/testing/walletCoreDifferential'

import {
  createWalletCoreAdapterBridge,
  PinnedWalletCoreBridge,
  SensitiveBytes,
  SidecarWalletCoreHost,
  WALLET_CORE_OPERATIONS,
  WALLET_CORE_REFERENCE,
  type WalletCoreChannel,
  type WalletCoreHandshake,
  type WalletCoreHostRequest,
  type WalletCoreHostResponse
} from '../src/main/chains/foundation/walletCore'

function handshake(
  overrides: Partial<WalletCoreHandshake> = {}
): WalletCoreHandshake {
  return {
    protocolVersion: 1,
    walletCoreVersion: WALLET_CORE_REFERENCE.version,
    walletCoreCommit: WALLET_CORE_REFERENCE.commit,
    hostMode: 'sidecar',
    networkAccess: false,
    supportedOperations: WALLET_CORE_OPERATIONS,
    ...overrides
  }
}

function successfulResponse(
  request: WalletCoreHostRequest
): WalletCoreHostResponse {
  const base = {
    protocolVersion: 1 as const,
    requestId: request.requestId,
    operation: request.operation,
    ok: true as const
  }
  switch (request.operation) {
    case 'derive-public-account':
      return {
        ...base,
        result: {
          address: 'test-address',
          publicKey: Uint8Array.of(2, 3, 4),
          publicKeyType: 1
        }
      }
    case 'validate-address':
      return { ...base, result: { valid: request.address === 'test-address' } }
    case 'sign-digest-with-derived-key':
      return {
        ...base,
        result: {
          signature: Uint8Array.of(5, 6),
          publicKey: Uint8Array.of(2, 3, 4),
          publicKeyType: 1
        }
      }
    default:
      return { ...base, result: { payload: Uint8Array.of(8, 9) } }
  }
}

describe('pinned Wallet Core native/sidecar boundary', () => {
  it('accepts the exact pinned local host and wipes transient secret copies', async () => {
    let retainedSecret: Uint8Array | undefined
    let retainedDigest: Uint8Array | undefined
    const close = vi.fn()
    const channel: WalletCoreChannel = {
      handshake: async () => handshake(),
      invoke: async (request) => {
        if (request.operation === 'derive-public-account') {
          retainedSecret = request.entropy
          expect([...request.entropy]).toEqual(new Array(32).fill(7))
        }
        if (request.operation === 'sign') retainedSecret = request.signingInput
        if (request.operation === 'sign-digest-with-derived-key') {
          retainedSecret = request.entropy
          retainedDigest = request.digest
        }
        return successfulResponse(request)
      },
      close
    }
    const bridge = new PinnedWalletCoreBridge(
      new SidecarWalletCoreHost(channel)
    )
    const entropy = new SensitiveBytes(new Uint8Array(32).fill(7))

    expect(JSON.stringify({ entropy })).toBe('{"entropy":"[REDACTED]"}')
    await bridge.initialize()
    await expect(
      bridge.derivePublicAccount({
        coinType: 195,
        derivationPath: "m/44'/195'/0'/0/0",
        entropy
      })
    ).resolves.toEqual({
      address: 'test-address',
      publicKey: Uint8Array.of(2, 3, 4),
      publicKeyType: 1
    })
    expect(retainedSecret && [...retainedSecret]).toEqual(new Array(32).fill(0))

    const signingInput = new SensitiveBytes(Uint8Array.of(1, 2, 3))
    await expect(bridge.sign({ coinType: 195, signingInput })).resolves.toEqual(
      Uint8Array.of(8, 9)
    )
    expect(retainedSecret && [...retainedSecret]).toEqual([0, 0, 0])

    await expect(
      bridge.signDigestWithDerivedKey({
        coinType: 195,
        derivationPath: "m/44'/195'/0'/0/0",
        entropy,
        digest: Uint8Array.of(4, 5, 6)
      })
    ).resolves.toEqual({
      signature: Uint8Array.of(5, 6),
      publicKey: Uint8Array.of(2, 3, 4),
      publicKeyType: 1
    })
    expect(retainedSecret && [...retainedSecret]).toEqual(new Array(32).fill(0))
    expect(retainedDigest && [...retainedDigest]).toEqual([0, 0, 0])

    const adapterBridge = createWalletCoreAdapterBridge(bridge)
    expect(Object.isFrozen(adapterBridge)).toBe(true)
    expect(adapterBridge).not.toHaveProperty('derivePublicAccount')
    expect(adapterBridge).not.toHaveProperty('sign')
    expect(adapterBridge).not.toHaveProperty('signDigestWithDerivedKey')
    await expect(
      adapterBridge.validateAddress({ coinType: 195, address: 'test-address' })
    ).resolves.toBe(true)

    entropy.dispose()
    signingInput.dispose()
    await bridge.dispose()
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects revision drift before any host operation', async () => {
    const invoke = vi.fn()
    const channel: WalletCoreChannel = {
      handshake: async () =>
        handshake({ walletCoreCommit: '0000000000000000000000000000000000000000' }),
      invoke,
      close: () => undefined
    }
    const bridge = new PinnedWalletCoreBridge(
      new SidecarWalletCoreHost(channel)
    )

    await expect(bridge.initialize()).rejects.toMatchObject({
      code: 'signer_unavailable'
    })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('rejects duplicate operation claims in the host handshake', async () => {
    const invoke = vi.fn()
    const channel: WalletCoreChannel = {
      handshake: async () =>
        handshake({
          supportedOperations: ['validate-address', 'validate-address']
        }),
      invoke,
      close: () => undefined
    }
    const bridge = new PinnedWalletCoreBridge(
      new SidecarWalletCoreHost(channel)
    )

    await expect(bridge.initialize()).rejects.toMatchObject({
      code: 'signer_unavailable'
    })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('rejects unsupported operations and mismatched response envelopes', async () => {
    const unsupportedChannel: WalletCoreChannel = {
      handshake: async () =>
        handshake({ supportedOperations: ['validate-address'] }),
      invoke: async (request) => successfulResponse(request),
      close: () => undefined
    }
    const unsupported = new PinnedWalletCoreBridge(
      new SidecarWalletCoreHost(unsupportedChannel)
    )
    await unsupported.initialize()
    await expect(
      unsupported.plan({ coinType: 0, signingInput: Uint8Array.of(1) })
    ).rejects.toMatchObject({ code: 'unsupported' })

    const mismatchChannel: WalletCoreChannel = {
      handshake: async () => handshake(),
      invoke: async (request) => ({
        ...successfulResponse(request),
        requestId: 'wrong-request-id'
      }),
      close: () => undefined
    }
    const mismatch = new PinnedWalletCoreBridge(
      new SidecarWalletCoreHost(mismatchChannel)
    )
    await mismatch.initialize()
    await expect(
      mismatch.validateAddress({ coinType: 0, address: 'test-address' })
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })

  it('compares pinned-host, ARX, and expected outputs without exposing vector data', async () => {
    await expect(
      verifyWalletCoreDifferentialCases({
        cases: [
          {
            name: 'public-address-vector',
            expected: Uint8Array.of(1, 2, 3),
            runWalletCore: () => Uint8Array.of(1, 2, 3),
            runArx: () => Uint8Array.of(1, 2, 3)
          }
        ]
      })
    ).resolves.toEqual([
      {
        name: 'public-address-vector',
        walletCoreDeterministic: true,
        arxDeterministic: true,
        outputsMatch: true,
        matchedExpected: true
      }
    ])
  })
})
