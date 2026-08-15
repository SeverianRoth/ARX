import { describe, expect, it } from 'vitest'

import type {
  PrivacyWalletAddressValidation,
  PrivacyWalletBalanceResult,
  PrivacyWalletBroadcastResult,
  PrivacyWalletFinalizedResult,
  PrivacyWalletHandshake,
  PrivacyWalletHistoryResult,
  PrivacyWalletHost,
  PrivacyWalletOpenRequest,
  PrivacyWalletPreparedResult,
  PrivacyWalletSession
} from '../src/main/chains/foundation/privacyWallet'
import { PrivacyWalletBridge } from '../src/main/chains/foundation/privacyWallet'
import { SensitiveBytes } from '../src/main/chains/foundation/walletCore'

const NOW = '2030-03-17T17:46:40.000Z'
const TXID = 'ab'.repeat(32)

class FakePrivacyHost implements PrivacyWalletHost {
  readonly chainId = 'monero' as const
  readonly events: string[] = []
  readonly publicKey = Uint8Array.of(2, 3, 4)
  readonly sessionMetadata: Record<string, string> = { source: 'fake' }
  readonly resultMetadata: Record<string, string> = { boundary: 'host' }
  openCalls = 0
  seedReference: Uint8Array | undefined
  seedSnapshot: Uint8Array | undefined
  sessionOverride: Partial<PrivacyWalletSession> = {}
  handshakeOverride: Partial<PrivacyWalletHandshake> = {}
  balanceOverride: Partial<PrivacyWalletBalanceResult> = {}
  historyOverride: Partial<PrivacyWalletHistoryResult> = {}
  preparedOverride: Partial<PrivacyWalletPreparedResult> = {}
  broadcastOverride: Partial<PrivacyWalletBroadcastResult> = {}
  preparedPayload: Uint8Array | undefined
  finalizeInput: Uint8Array | undefined
  finalizeOutput: Uint8Array | undefined
  broadcastInput: Uint8Array | undefined
  closeGate: Promise<void> | undefined

  async handshake(): Promise<PrivacyWalletHandshake> {
    return {
      protocolVersion: 1,
      chainId: 'monero',
      engine: 'monero-wallet-rpc',
      engineVersion: '0.18.5.1',
      engineCommit: '4f92268d7c16741cfb41e5bbe2aa46cc260a9ea5',
      hostMode: 'sidecar',
      networkAccess: 'proxy-only',
      supportedNetworks: ['monero-mainnet'],
      ...this.handshakeOverride
    }
  }

  async openSession(
    request: PrivacyWalletOpenRequest
  ): Promise<PrivacyWalletSession> {
    this.openCalls += 1
    this.seedReference = request.seed
    this.seedSnapshot = Uint8Array.from(request.seed)
    return {
      sessionId: 'monero:session',
      chainId: 'monero',
      networkId: request.networkId,
      address: '4fake-primary-address',
      publicKey: this.publicKey,
      metadata: this.sessionMetadata,
      ...this.sessionOverride
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.closeGate
    this.events.push(`close:${sessionId}`)
  }

  async validateAddress(
    _networkId: string,
    address: string
  ): Promise<PrivacyWalletAddressValidation> {
    return {
      valid: true,
      normalizedAddress: address,
      metadata: this.resultMetadata
    }
  }

  async refreshBalance(
    _sessionId: string
  ): Promise<PrivacyWalletBalanceResult> {
    return {
      amountAtomic: '2000000000000',
      unlockedAtomic: '1900000000000',
      observedAt: NOW,
      blockReference: '1234',
      metadata: this.resultMetadata,
      ...this.balanceOverride
    }
  }

  async refreshHistory(
    _sessionId: string,
    _request: { cursor?: string; limit?: number }
  ): Promise<PrivacyWalletHistoryResult> {
    return {
      items: [
        {
          transactionId: TXID.toUpperCase(),
          status: 'confirmed',
          direction: 'received',
          amountAtomic: '42',
          blockReference: '1233',
          timestamp: NOW,
          metadata: this.resultMetadata
        }
      ],
      complete: true,
      observedAt: NOW,
      ...this.historyOverride
    }
  }

  async getReceiveAddress(): Promise<{
    address: string
    metadata?: Record<string, string>
  }> {
    return { address: '8fake-subaddress', metadata: this.resultMetadata }
  }

  async prepareSend(
    _sessionId: string,
    request: { to: string; amountAtomic: string; memo?: string }
  ): Promise<PrivacyWalletPreparedResult> {
    this.preparedPayload = Uint8Array.of(1, 2, 3)
    return {
      payload: this.preparedPayload,
      payloadFormat: 'monero-pending-tx-metadata-v1',
      signedFormat: 'monero-pending-tx-metadata-v1',
      transactionId: TXID,
      amountAtomic: request.amountAtomic,
      feeAtomic: '1000',
      expiresAtMs: Date.parse(NOW) + 60_000,
      warnings: ['Private transfer'],
      metadata: this.resultMetadata,
      ...this.preparedOverride
    }
  }

  async finalizePrepared(
    _sessionId: string,
    request: {
      payload: Uint8Array
      payloadFormat: string
      signedFormat: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletFinalizedResult> {
    this.finalizeInput = request.payload
    this.finalizeOutput = Uint8Array.of(9, 8, 7)
    return {
      encoded: this.finalizeOutput,
      format: request.signedFormat,
      transactionId: request.expectedTransactionId
    }
  }

  async broadcast(
    _sessionId: string,
    request: {
      encoded: Uint8Array
      format: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletBroadcastResult> {
    this.broadcastInput = request.encoded
    return {
      transactionId: request.expectedTransactionId,
      acceptedAt: NOW,
      metadata: this.resultMetadata,
      ...this.broadcastOverride
    }
  }

  async dispose(): Promise<void> {
    this.events.push('dispose')
  }
}

async function opened(): Promise<{
  host: FakePrivacyHost
  bridge: PrivacyWalletBridge
  seed: SensitiveBytes
  session: PrivacyWalletSession
}> {
  const host = new FakePrivacyHost()
  const bridge = new PrivacyWalletBridge([host])
  await bridge.initialize()
  const seed = new SensitiveBytes(Uint8Array.from({ length: 64 }, () => 7))
  const session = await bridge.openLease({
    leaseId: 'vault:monero:test',
    chainId: 'monero',
    networkId: 'monero-mainnet',
    profileId: 'test-profile',
    accountIndex: 0,
    seed
  })
  return { host, bridge, seed, session }
}

describe('privacy wallet foundation', () => {
  it('commits handshakes atomically and rejects duplicate or forged hosts', async () => {
    const duplicate = new FakePrivacyHost()
    expect(
      () => new PrivacyWalletBridge([duplicate, new FakePrivacyHost()])
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }))

    const first = new FakePrivacyHost()
    const invalidBase = new FakePrivacyHost()
    Object.defineProperty(invalidBase, 'chainId', { value: 'zcash' })
    invalidBase.handshakeOverride = {
      chainId: 'zcash',
      supportedNetworks: 'not-an-array' as unknown as readonly string[]
    }
    const invalid = invalidBase as unknown as PrivacyWalletHost
    const bridge = new PrivacyWalletBridge([first, invalid])
    await expect(bridge.initialize()).rejects.toMatchObject({
      code: 'verification_failed'
    })
    const seed = new SensitiveBytes(Uint8Array.from({ length: 64 }, () => 1))
    await expect(
      bridge.openLease({
        leaseId: 'vault:monero:uncommitted',
        chainId: 'monero',
        networkId: 'monero-mainnet',
        profileId: 'test-profile',
        accountIndex: 0,
        seed
      })
    ).rejects.toMatchObject({ code: 'signer_unavailable' })
    seed.dispose()
    await bridge.dispose()
  })

  it('binds one opaque lease, wipes the transient seed, and clones session data', async () => {
    const { host, bridge, seed, session } = await opened()
    try {
      expect(host.seedSnapshot).toEqual(
        Uint8Array.from({ length: 64 }, () => 7)
      )
      expect(host.seedReference).toEqual(new Uint8Array(64))
      host.publicKey.fill(0)
      host.sessionMetadata.source = 'mutated'
      expect(session.publicKey).toEqual(Uint8Array.of(2, 3, 4))
      expect(session.metadata).toEqual({ source: 'fake' })

      await expect(
        bridge.openLease({
          leaseId: 'vault:monero:test',
          chainId: 'monero',
          networkId: 'monero-mainnet',
          profileId: 'test-profile',
          accountIndex: 0,
          seed
        })
      ).rejects.toMatchObject({ code: 'verification_failed' })
      expect(host.openCalls).toBe(1)
    } finally {
      seed.dispose()
      await bridge.dispose()
    }
  })

  it('clones and wipes every prepared/finalized/broadcast byte boundary', async () => {
    const { host, bridge, seed } = await opened()
    const adapter = bridge.adapterBridge()
    const originalPayload = Uint8Array.of(4, 5, 6)
    const originalEncoded = Uint8Array.of(7, 8, 9)
    try {
      const prepared = await adapter.prepareSend('vault:monero:test', {
        to: '4fake-destination',
        amountAtomic: '500000000000'
      })
      expect(prepared.payload).toEqual(Uint8Array.of(1, 2, 3))
      expect(host.preparedPayload).toEqual(new Uint8Array(3))
      host.resultMetadata.boundary = 'mutated'
      expect(prepared.metadata).toEqual({ boundary: 'host' })

      const finalized = await bridge.finalizePrepared('vault:monero:test', {
        payload: originalPayload,
        payloadFormat: prepared.payloadFormat,
        signedFormat: prepared.signedFormat,
        expectedTransactionId: TXID
      })
      expect(originalPayload).toEqual(Uint8Array.of(4, 5, 6))
      expect(host.finalizeInput).toEqual(new Uint8Array(3))
      expect(host.finalizeOutput).toEqual(new Uint8Array(3))
      expect(finalized.encoded).toEqual(Uint8Array.of(9, 8, 7))

      const broadcast = await adapter.broadcast('vault:monero:test', {
        encoded: originalEncoded,
        format: finalized.format,
        expectedTransactionId: TXID
      })
      expect(originalEncoded).toEqual(Uint8Array.of(7, 8, 9))
      expect(host.broadcastInput).toEqual(new Uint8Array(3))
      expect(broadcast).toMatchObject({
        transactionId: TXID,
        acceptedAt: NOW
      })
    } finally {
      originalPayload.fill(0)
      originalEncoded.fill(0)
      seed.dispose()
      await bridge.dispose()
    }
  })

  it('rejects malformed native values before adapters can consume them', async () => {
    const { host, bridge, seed } = await opened()
    const adapter = bridge.adapterBridge()
    try {
      host.balanceOverride.amountAtomic = '18446744073709551616'
      await expect(
        adapter.refreshBalance('vault:monero:test')
      ).rejects.toMatchObject({ code: 'invalid_amount' })
      host.balanceOverride = {}

      host.historyOverride.items = [
        {
          transactionId: 'not-a-transaction',
          status: 'confirmed',
          direction: 'received',
          amountAtomic: '1'
        }
      ]
      await expect(
        adapter.refreshHistory('vault:monero:test', { limit: 10 })
      ).rejects.toMatchObject({ code: 'verification_failed' })
      host.historyOverride.items = [
        null as unknown as PrivacyWalletHistoryResult['items'][number]
      ]
      await expect(
        adapter.refreshHistory('vault:monero:test', { limit: 10 })
      ).rejects.toMatchObject({ code: 'verification_failed' })
      host.historyOverride = {}

      host.preparedOverride.amountAtomic = '2'
      await expect(
        adapter.prepareSend('vault:monero:test', {
          to: '4fake-destination',
          amountAtomic: '1'
        })
      ).rejects.toMatchObject({ code: 'verification_failed' })
      expect(host.preparedPayload).toEqual(new Uint8Array(3))
      host.preparedOverride = {}

      host.broadcastOverride.transactionId = 'cd'.repeat(32)
      await expect(
        adapter.broadcast('vault:monero:test', {
          encoded: Uint8Array.of(1),
          format: 'monero-pending-tx-metadata-v1',
          expectedTransactionId: TXID
        })
      ).rejects.toMatchObject({ code: 'verification_failed' })
      expect(host.broadcastInput).toEqual(new Uint8Array(1))
    } finally {
      seed.dispose()
      await bridge.dispose()
    }
  })

  it('closes every lease before disposing its native host', async () => {
    const { host, bridge, seed } = await opened()
    seed.dispose()
    await bridge.dispose()
    expect(host.events).toEqual(['close:monero:session', 'dispose'])
    await expect(
      bridge.adapterBridge().refreshBalance('vault:monero:test')
    ).rejects.toMatchObject({ code: 'signer_unavailable' })
  })

  it('waits for an already-released native lease before host disposal', async () => {
    const { host, bridge, seed } = await opened()
    let finishClose: (() => void) | undefined
    host.closeGate = new Promise<void>((resolve) => {
      finishClose = resolve
    })
    const releasing = bridge.releaseLease('vault:monero:test')
    const disposing = bridge.dispose()
    await Promise.resolve()
    expect(host.events).toEqual([])
    finishClose?.()
    await Promise.all([releasing, disposing])
    expect(host.events).toEqual(['close:monero:session', 'dispose'])
    seed.dispose()
  })
})
