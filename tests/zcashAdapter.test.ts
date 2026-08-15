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
import type { ZcashPublicAccount } from '../src/main/chains/zcash/types'
import { createWalletChainRegistry } from '../src/main/wallet/chainRuntimeRegistry'
import { TransactionService } from '../src/main/wallet/transactions'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'

const NOW = 1_900_000_000_000
const TXID = 'a'.repeat(64)
const PRIMARY_ADDRESS = 'u1arxprimaryorchardaddress'
const TRANSPARENT_ADDRESS = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs'
const RECIPIENT = 'u1arxrecipientorchardaddress'
const TRANSPARENT_RECIPIENT = 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh'

class FakeZcashHost implements PrivacyWalletHost {
  readonly chainId = 'zcash' as const
  readonly active = new Set<string>()
  readonly opened: PrivacyWalletOpenRequest[] = []
  readonly closed: string[] = []
  readonly finalized: Array<{
    sessionId: string
    payload: number[]
    expectedTransactionId: string
  }> = []
  readonly broadcasts: Array<{
    sessionId: string
    encoded: number[]
    expectedTransactionId: string
  }> = []
  disposed = false
  preparedAmountOverride: string | undefined
  lastPreparedPayload: Uint8Array | undefined

  async handshake(): Promise<PrivacyWalletHandshake> {
    return {
      protocolVersion: 1,
      chainId: 'zcash',
      engine: 'zingolib',
      engineVersion: '5.0.0',
      engineCommit: 'aa7e8e861de76c388f23fcf4acb96a6fc8a5ce5a',
      hostMode: 'sidecar',
      networkAccess: 'proxy-only',
      supportedNetworks: ['zcash-mainnet']
    }
  }

  async openSession(
    request: PrivacyWalletOpenRequest
  ): Promise<PrivacyWalletSession> {
    const sessionId = `session:${request.leaseId}`
    this.opened.push({ ...request, seed: Uint8Array.from(request.seed) })
    this.active.add(sessionId)
    return {
      sessionId,
      chainId: 'zcash',
      networkId: request.networkId,
      address: PRIMARY_ADDRESS,
      metadata: {
        pool: 'orchard',
        transparentFallbackAddress: TRANSPARENT_ADDRESS
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.requireSession(sessionId)
    this.active.delete(sessionId)
    this.closed.push(sessionId)
  }

  async validateAddress(
    networkId: string,
    address: string,
    receiverPolicy: 'shielded' | 'transparent' = 'shielded'
  ): Promise<PrivacyWalletAddressValidation> {
    const validPrefix = receiverPolicy === 'transparent' ? 't1' : 'u1'
    return address.startsWith(validPrefix) && networkId === 'zcash-mainnet'
      ? {
          valid: true,
          normalizedAddress: address,
          metadata: { receivers: ['orchard'] }
        }
      : { valid: false, reason: 'Wrong Zcash network' }
  }

  async refreshBalance(sessionId: string): Promise<PrivacyWalletBalanceResult> {
    this.requireSession(sessionId)
    return {
      amountAtomic: '123456789',
      unlockedAtomic: '123450000',
      shieldedAtomic: '120000000',
      shieldedUnlockedAtomic: '119993211',
      transparentAtomic: '3456789',
      transparentUnlockedAtomic: '3456789',
      observedAt: new Date(NOW).toISOString(),
      blockReference: '2500000',
      metadata: { scannedHeight: 2_500_000 }
    }
  }

  async refreshHistory(
    sessionId: string,
    request: { cursor?: string; limit?: number }
  ): Promise<PrivacyWalletHistoryResult> {
    this.requireSession(sessionId)
    expect(request).toEqual({ cursor: 'page:1', limit: 25 })
    return {
      items: [
        {
          transactionId: TXID,
          status: 'confirmed',
          direction: 'received',
          amountAtomic: '50000000',
          counterparty: 'shielded',
          blockReference: '2499999',
          timestamp: new Date(NOW - 60_000).toISOString(),
          metadata: { pool: 'orchard', poolsReceived: ['Orchard'] }
        },
        {
          transactionId: 'b'.repeat(64),
          status: 'confirmed',
          direction: 'self',
          amountAtomic: '3456789',
          counterparty: 'Self',
          blockReference: '2499998',
          timestamp: new Date(NOW - 120_000).toISOString(),
          metadata: {
            poolsSentFrom: ['Transparent'],
            poolsReceived: ['Ironwood']
          }
        }
      ],
      nextCursor: 'page:2',
      complete: false,
      observedAt: new Date(NOW).toISOString()
    }
  }

  async getReceiveAddress(
    sessionId: string,
    addressIndex = 0,
    receiverPolicy: 'shielded' | 'transparent' = 'shielded'
  ): Promise<{ address: string; metadata?: Record<string, string | number> }> {
    this.requireSession(sessionId)
    if (receiverPolicy === 'transparent') {
      return {
        address: TRANSPARENT_ADDRESS,
        metadata: { pool: 'transparent', addressIndex: 0 }
      }
    }
    return {
      address: `${PRIMARY_ADDRESS}:${addressIndex}`,
      metadata: { pool: 'orchard', addressIndex }
    }
  }

  async getTransparentAddress(
    sessionId: string
  ): Promise<{ address: string; metadata?: Record<string, string | number> }> {
    this.requireSession(sessionId)
    return { address: TRANSPARENT_ADDRESS, metadata: { pool: 'transparent' } }
  }

  async prepareSend(
    sessionId: string,
    request: { to: string; amountAtomic: string; memo?: string }
  ): Promise<PrivacyWalletPreparedResult> {
    this.requireSession(sessionId)
    expect(request.to).toBe(RECIPIENT)
    const payload = Uint8Array.of(1, 2, 3, 4)
    this.lastPreparedPayload = payload
    return {
      payload,
      payloadFormat: 'zcash-sidecar-preview-token-v1',
      signedFormat: 'zcash-sidecar-finalized-token-v1',
      transactionId: TXID,
      amountAtomic: this.preparedAmountOverride ?? request.amountAtomic,
      feeAtomic: '10000',
      expiresAtMs: NOW + 60_000,
      warnings: ['Shielded transaction']
    }
  }

  async prepareShield(sessionId: string): Promise<PrivacyWalletPreparedResult> {
    this.requireSession(sessionId)
    return this.poolTransferResult('1098500', '15000', 'Shield Zcash')
  }

  async prepareTransparentSend(
    sessionId: string,
    request: { to: string; amountAtomic: string }
  ): Promise<PrivacyWalletPreparedResult> {
    this.requireSession(sessionId)
    expect(request.to).toBe(TRANSPARENT_RECIPIENT)
    return {
      ...this.poolTransferResult(
        request.amountAtomic,
        '15000',
        'Transparent-source transaction'
      ),
      metadata: {
        sourceAddress: TRANSPARENT_ADDRESS,
        sourcePool: 'transparent'
      }
    }
  }

  async prepareUnshield(sessionId: string): Promise<PrivacyWalletPreparedResult> {
    this.requireSession(sessionId)
    return this.poolTransferResult('119985000', '15000', 'Unshield Zcash')
  }

  async finalizePrepared(
    sessionId: string,
    request: {
      payload: Uint8Array
      payloadFormat: string
      signedFormat: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletFinalizedResult> {
    this.requireSession(sessionId)
    expect(request.payloadFormat).toBe('zcash-sidecar-preview-token-v1')
    expect(request.signedFormat).toBe('zcash-sidecar-finalized-token-v1')
    this.finalized.push({
      sessionId,
      payload: [...request.payload],
      expectedTransactionId: request.expectedTransactionId
    })
    return {
      encoded: Uint8Array.of(9, 8, 7),
      format: request.signedFormat,
      transactionId: request.expectedTransactionId
    }
  }

  async broadcast(
    sessionId: string,
    request: {
      encoded: Uint8Array
      format: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletBroadcastResult> {
    this.requireSession(sessionId)
    expect(request.format).toBe('zcash-sidecar-finalized-token-v1')
    this.broadcasts.push({
      sessionId,
      encoded: [...request.encoded],
      expectedTransactionId: request.expectedTransactionId
    })
    return {
      transactionId: request.expectedTransactionId,
      acceptedAt: new Date(NOW + 1_000).toISOString(),
      metadata: { relay: 'proxy-only-mainnet' }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.active.clear()
  }

  private requireSession(sessionId: string): void {
    if (!this.active.has(sessionId)) throw new Error('Fake session is closed')
  }

  private poolTransferResult(
    amountAtomic: string,
    feeAtomic: string,
    warning: string
  ): PrivacyWalletPreparedResult {
    const payload = Uint8Array.of(5, 6, 7, 8)
    this.lastPreparedPayload = payload
    return {
      payload,
      payloadFormat: 'zcash-sidecar-preview-token-v1',
      signedFormat: 'zcash-sidecar-finalized-token-v1',
      transactionId: TXID,
      amountAtomic,
      feeAtomic,
      expiresAtMs: NOW + 60_000,
      warnings: [warning]
    }
  }
}

async function productHarness(): Promise<{
  host: FakeZcashHost
  bridge: PrivacyWalletBridge
  service: TransactionService
}> {
  const host = new FakeZcashHost()
  const bridge = new PrivacyWalletBridge([host])
  await bridge.initialize()
  const service = new TransactionService(
    BLOCKED_NETWORK_TRANSPORT,
    () => NOW,
    undefined,
    undefined,
    bridge
  )
  await service.initialize()
  return { host, bridge, service }
}

describe('Zcash adapter and product integration', () => {
  it('runs the opaque mainnet preview, finalize, and host-broadcast lifecycle once', async () => {
    const { host, bridge, service } = await productHarness()
    const seed = Buffer.alloc(64, 7)
    try {
      const preview = await service.previewPrivacyProductSend(
        { id: 'test-profile', accountIndex: 2 },
        seed,
        {
          networkId: 'zcash-mainnet',
          assetId: 'zec',
          to: RECIPIENT,
          amount: '1.23456789'
        }
      )
      expect([...seed]).toEqual(new Array(64).fill(0))
      expect(host.opened).toHaveLength(1)
      expect(host.opened[0]).toMatchObject({
        chainId: 'zcash',
        networkId: 'zcash-mainnet',
        profileId: 'test-profile',
        accountIndex: 2
      })
      expect([...host.opened[0].seed]).toEqual(new Array(64).fill(7))
      host.opened[0].seed.fill(0)
      expect(preview).toMatchObject({
        operation: 'send',
        assetId: 'zec',
        networkId: 'zcash-mainnet',
        from: PRIMARY_ADDRESS,
        to: RECIPIENT,
        amount: '1.23456789',
        feeAmount: '0.0001',
        feeSymbol: 'ZEC',
        warnings: ['Shielded transaction']
      })

      await expect(service.confirm(preview.id)).resolves.toEqual({ txid: TXID })
      expect(host.finalized).toEqual([
        {
          sessionId: expect.stringMatching(/^session:vault:zcash:/u),
          payload: [1, 2, 3, 4],
          expectedTransactionId: TXID
        }
      ])
      expect(host.broadcasts).toEqual([
        {
          sessionId: host.finalized[0].sessionId,
          encoded: [9, 8, 7],
          expectedTransactionId: TXID
        }
      ])
      expect(host.closed).toEqual([host.finalized[0].sessionId])
      await expect(service.confirm(preview.id)).rejects.toMatchObject({
        code: 'preview_already_used'
      })
      expect(host.broadcasts).toHaveLength(1)
    } finally {
      seed.fill(0)
      service.dispose()
      await bridge.dispose()
    }
  })

  it('maps native balance, history, validation, and diversified receiving data', async () => {
    const { host, bridge, service } = await productHarness()
    const seed = Buffer.alloc(64, 11)
    const lease = await service.acquirePrivacyProductAccountLease(
      { id: 'read-profile', accountIndex: 3 },
      seed,
      'zcash-mainnet'
    )
    const registry = await createWalletChainRegistry(
      BLOCKED_NETWORK_TRANSPORT,
      service.accountDeriver,
      () => NOW,
      undefined,
      bridge.adapterBridge()
    )
    try {
      expect([...seed]).toEqual(new Array(64).fill(0))
      expect(lease.account).toMatchObject({
        chainId: 'zcash',
        networkId: 'zcash-mainnet',
        address: PRIMARY_ADDRESS,
        derivationPath: "m/32'/133'/3'",
        metadata: {
          recoveryScheme: 'bip39-seed-zip32-unified-v1',
          receiveAddressMode: 'ironwood-unified-address'
        }
      })
      const adapter = await registry.getAdapter('zcash')
      await expect(
        adapter.validateAddress({
          networkId: 'zcash-mainnet',
          address: RECIPIENT
        })
      ).resolves.toMatchObject({
        valid: true,
        normalizedAddress: RECIPIENT,
        networkId: 'zcash-mainnet'
      })
      await expect(
        adapter.validateAddress({
          networkId: 'zcash-mainnet',
          address: TRANSPARENT_RECIPIENT,
          options: { receiverPolicy: 'transparent' }
        })
      ).resolves.toMatchObject({
        valid: true,
        normalizedAddress: TRANSPARENT_RECIPIENT,
        networkId: 'zcash-mainnet'
      })
      await expect(
        adapter.refreshBalances({
          networkId: 'zcash-mainnet',
          account: lease.account
        })
      ).resolves.toMatchObject({
        chainId: 'zcash',
        balances: [
          {
            assetId: 'zec',
            symbol: 'ZEC',
            decimals: 8,
            amountAtomic: '120000000',
            metadata: {
              confirmedAtomic: '119993211',
              balanceDomain: 'shielded',
              scannedHeight: 2_500_000
            }
          },
          {
            assetId: 'zec-unshielded',
            symbol: 'ZEC',
            decimals: 8,
            amountAtomic: '3456789',
            metadata: {
              confirmedAtomic: '3456789',
              balanceDomain: 'transparent',
              scannedHeight: 2_500_000
            }
          }
        ]
      })
      await expect(
        adapter.refreshHistory({
          networkId: 'zcash-mainnet',
          account: lease.account,
          cursor: 'page:1',
          limit: 25
        })
      ).resolves.toMatchObject({
        nextCursor: 'page:2',
        complete: false,
        items: [
          {
            transactionId: TXID,
            assetId: 'zec',
            direction: 'received',
            amountAtomic: '50000000',
            metadata: { pool: 'orchard', balanceDomain: 'shielded' }
          },
          {
            transactionId: 'b'.repeat(64),
            assetId: 'zec-unshielded',
            direction: 'sent',
            amountAtomic: '3456789',
            counterparty: 'Zcash Shielded'
          },
          {
            transactionId: 'b'.repeat(64),
            assetId: 'zec',
            direction: 'received',
            amountAtomic: '3456789',
            counterparty: 'Zcash Unshielded'
          }
        ]
      })
      await expect(
        adapter.getReceiveAddress({
          networkId: 'zcash-mainnet',
          account: lease.account,
          addressIndex: 7
        })
      ).resolves.toMatchObject({
        address: `${PRIMARY_ADDRESS}:7`,
        metadata: { pool: 'orchard', addressIndex: 7 }
      })
      await expect(
        adapter.getReceiveAddress({
          networkId: 'zcash-mainnet',
          account: lease.account,
          addressIndex: 7,
          options: { receiverPolicy: 'transparent' }
        })
      ).resolves.toMatchObject({
        address: TRANSPARENT_ADDRESS,
        metadata: { pool: 'transparent' }
      })

      await expect(
        adapter.refreshBalances({
          networkId: 'zcash-mainnet',
          account: {
            ...lease.account,
            networkId: 'invalid-zcash-network'
          } as unknown as ZcashPublicAccount
        })
      ).rejects.toMatchObject({ code: 'verification_failed' })
      await expect(
        adapter.previewSweep({
          networkId: 'zcash-mainnet',
          destinationAccount: lease.account,
          sourceKey: { id: 'imported', kind: 'imported-session' },
          assetId: 'zec'
        })
      ).rejects.toMatchObject({ code: 'unsupported' })
    } finally {
      service.releasePrivacyProductAccountLease(lease)
      await registry.dispose()
      service.dispose()
      await bridge.dispose()
      expect(host.disposed).toBe(true)
    }
  })

  it('builds transparent sends plus exact all-funds Shield and Unshield previews', async () => {
    const { host, bridge, service } = await productHarness()
    try {
      const transparentSeed = Buffer.alloc(64, 17)
      const transparent = await service.previewPrivacyProductSend(
        { id: 'transparent-profile', accountIndex: 0 },
        transparentSeed,
        {
          networkId: 'zcash-mainnet',
          assetId: 'zec-unshielded',
          to: TRANSPARENT_RECIPIENT,
          amount: '0.00123'
        }
      )
      expect([...transparentSeed]).toEqual(new Array(64).fill(0))
      expect(transparent).toMatchObject({
        assetId: 'zec-unshielded',
        from: TRANSPARENT_ADDRESS,
        to: TRANSPARENT_RECIPIENT,
        amount: '0.00123',
        feeAmount: '0.00015',
        warnings: ['Transparent-source transaction']
      })
      service.cancel(transparent.id)

      const shieldSeed = Buffer.alloc(64, 18)
      const shield = await service.previewZcashPoolTransfer(
        { id: 'shield-profile', accountIndex: 0 },
        shieldSeed,
        'shield'
      )
      expect([...shieldSeed]).toEqual(new Array(64).fill(0))
      expect(shield).toMatchObject({
        assetId: 'zec-unshielded',
        from: TRANSPARENT_ADDRESS,
        to: PRIMARY_ADDRESS,
        amount: '0.010985',
        feeAmount: '0.00015',
        warnings: ['Shield Zcash']
      })
      service.cancel(shield.id)

      const unshieldSeed = Buffer.alloc(64, 19)
      const unshield = await service.previewZcashPoolTransfer(
        { id: 'unshield-profile', accountIndex: 0 },
        unshieldSeed,
        'unshield'
      )
      expect([...unshieldSeed]).toEqual(new Array(64).fill(0))
      expect(unshield).toMatchObject({
        assetId: 'zec',
        from: PRIMARY_ADDRESS,
        to: TRANSPARENT_ADDRESS,
        amount: '1.19985',
        feeAmount: '0.00015',
        warnings: ['Unshield Zcash']
      })
      service.cancel(unshield.id)
    } finally {
      service.dispose()
      await bridge.dispose()
      expect(host.disposed).toBe(true)
    }
  })

  it('cancels without finalizing and wipes a mismatched native preview payload', async () => {
    const first = await productHarness()
    const seed = Buffer.alloc(64, 13)
    try {
      const preview = await first.service.previewPrivacyProductSend(
        { id: 'cancel-profile', accountIndex: 0 },
        seed,
        {
          networkId: 'zcash-mainnet',
          assetId: 'zec',
          to: RECIPIENT,
          amount: '0.5'
        }
      )
      first.service.cancel(preview.id)
      await expect(first.service.confirm(preview.id)).rejects.toMatchObject({
        code: 'preview_already_used'
      })
      expect(first.host.finalized).toHaveLength(0)
      expect(first.host.broadcasts).toHaveLength(0)
      expect(first.host.closed).toHaveLength(1)
    } finally {
      seed.fill(0)
      first.service.dispose()
      await first.bridge.dispose()
    }

    const second = await productHarness()
    const mismatchedSeed = Buffer.alloc(64, 17)
    second.host.preparedAmountOverride = '2'
    try {
      await expect(
        second.service.previewPrivacyProductSend(
          { id: 'mismatch-profile', accountIndex: 0 },
          mismatchedSeed,
          {
            networkId: 'zcash-mainnet',
            assetId: 'zec',
            to: RECIPIENT,
            amount: '1'
          }
        )
      ).rejects.toMatchObject({ code: 'verification_failed' })
      expect(second.host.lastPreparedPayload).toEqual(Uint8Array.of(0, 0, 0, 0))
      expect(second.host.finalized).toHaveLength(0)
      expect(second.host.broadcasts).toHaveLength(0)
    } finally {
      mismatchedSeed.fill(0)
      second.service.dispose()
      await second.bridge.dispose()
    }
  })
})
