import { describe, expect, it } from 'vitest'

import type {
  PrivacyWalletHost,
  PrivacyWalletOpenRequest
} from '../src/main/chains/foundation/privacyWallet'
import { PrivacyWalletBridge } from '../src/main/chains/foundation/privacyWallet'
import type { MoneroPublicAccount } from '../src/main/chains/monero/types'
import { MONERO_NETWORKS } from '../src/main/chains/monero/network'
import { createWalletChainRegistry } from '../src/main/wallet/chainRuntimeRegistry'
import { derivePublicProfile } from '../src/main/wallet/derivation'
import { PortfolioService } from '../src/main/wallet/portfolio'
import { TransactionService } from '../src/main/wallet/transactions'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'

const NOW = 1_900_000_000_000
const TXID = 'cd'.repeat(32)
const ADDRESS = `5${'1'.repeat(94)}`
const RECIPIENT = `7${'2'.repeat(94)}`

class FakeMoneroHost implements PrivacyWalletHost {
  readonly chainId = 'monero' as const
  readonly sessions = new Set<string>()
  readonly closed: string[] = []
  finalized = 0
  broadcasted = 0
  preparedPayload: Uint8Array | undefined
  opened: PrivacyWalletOpenRequest | undefined
  failHistory = false
  readonly receiveIndexes: Array<number | undefined> = []

  async handshake() {
    return {
      protocolVersion: 1 as const,
      chainId: 'monero' as const,
      engine: 'monero-wallet-rpc',
      engineVersion: '0.18.5.1',
      engineCommit: '4f92268d7c16741cfb41e5bbe2aa46cc260a9ea5',
      hostMode: 'sidecar' as const,
      networkAccess: 'proxy-only' as const,
      supportedNetworks: ['monero-mainnet']
    }
  }

  async openSession(request: PrivacyWalletOpenRequest) {
    this.opened = request
    const sessionId = `monero:${request.leaseId}`
    this.sessions.add(sessionId)
    return {
      sessionId,
      chainId: 'monero' as const,
      networkId: request.networkId,
      address: ADDRESS,
      metadata: { recoveryScheme: 'cake-bip39-monero-v1' }
    }
  }

  async closeSession(sessionId: string) {
    this.sessions.delete(sessionId)
    this.closed.push(sessionId)
  }

  async validateAddress(networkId: string, address: string) {
    const valid = networkId === 'monero-mainnet' && address === RECIPIENT
    return {
      valid,
      ...(valid ? { normalizedAddress: address } : {}),
      ...(!valid ? { reason: 'Wrong Monero network' } : {}),
      metadata: { nettype: 'mainnet' }
    }
  }

  async refreshBalance(sessionId: string) {
    this.require(sessionId)
    return {
      amountAtomic: '2500000000000',
      unlockedAtomic: '2400000000000',
      observedAt: new Date(NOW).toISOString(),
      blockReference: '1900000',
      metadata: { blocksToUnlock: '0' }
    }
  }

  async refreshHistory(sessionId: string) {
    this.require(sessionId)
    if (this.failHistory) throw new Error('simulated Monero history outage')
    return {
      items: [
        {
          transactionId: TXID,
          status: 'confirmed' as const,
          direction: 'sent' as const,
          amountAtomic: '100000000000',
          counterparty: RECIPIENT,
          blockReference: '1899999',
          timestamp: new Date(NOW - 60_000).toISOString(),
          metadata: { feeAtomic: '10000000' }
        }
      ],
      complete: true,
      observedAt: new Date(NOW).toISOString()
    }
  }

  async getReceiveAddress(sessionId: string, addressIndex?: number) {
    this.require(sessionId)
    this.receiveIndexes.push(addressIndex)
    const resolvedIndex = addressIndex ?? 1
    return {
      address: `${ADDRESS.slice(0, 90)}${String(resolvedIndex).padStart(5, '1')}`,
      metadata: { subaddressIndex: resolvedIndex }
    }
  }

  async prepareSend(
    sessionId: string,
    request: { to: string; amountAtomic: string; memo?: string }
  ) {
    this.require(sessionId)
    expect(request.to).toBe(RECIPIENT)
    this.preparedPayload = Uint8Array.of(1, 3, 3, 7)
    return {
      payload: this.preparedPayload,
      payloadFormat: 'monero-pending-tx-metadata-v1',
      signedFormat: 'monero-pending-tx-metadata-v1',
      transactionId: TXID,
      amountAtomic: request.amountAtomic,
      feeAtomic: '25000000',
      expiresAtMs: NOW + 60_000,
      warnings: ['Untrusted remote node']
    }
  }

  async finalizePrepared(
    sessionId: string,
    request: {
      payload: Uint8Array
      payloadFormat: string
      signedFormat: string
      expectedTransactionId: string
    }
  ) {
    this.require(sessionId)
    this.finalized += 1
    return {
      encoded: Uint8Array.from(request.payload),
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
  ) {
    this.require(sessionId)
    expect(request.encoded).toEqual(Uint8Array.of(1, 3, 3, 7))
    this.broadcasted += 1
    return {
      transactionId: request.expectedTransactionId,
      acceptedAt: new Date(NOW + 1_000).toISOString(),
      metadata: { daemon: 'untrusted-proxy-only' }
    }
  }

  async dispose() {
    this.sessions.clear()
  }

  private require(sessionId: string) {
    if (!this.sessions.has(sessionId)) throw new Error('Fake session is closed')
  }
}

async function harness() {
  const host = new FakeMoneroHost()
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

describe('Monero adapter and product integration', () => {
  it('admits the reviewed proxy-only Monero mainnet relay path', () => {
    expect(MONERO_NETWORKS['monero-mainnet']).toMatchObject({
      nettype: 'mainnet',
      broadcastEnabled: true
    })
  })

  it('maps the opaque Monero lease across balances, history, and subaddresses', async () => {
    const { host, bridge, service } = await harness()
    const seed = Buffer.alloc(64, 21)
    const lease = await service.acquirePrivacyProductAccountLease(
      {
        id: 'monero-profile',
        accountIndex: 4,
        moneroBirthday: '2029-01-01T00:00:00.000Z'
      },
      seed,
      'monero-mainnet'
    )
    const registry = await createWalletChainRegistry(
      BLOCKED_NETWORK_TRANSPORT,
      service.accountDeriver,
      () => NOW,
      undefined,
      bridge.adapterBridge()
    )
    try {
      expect(seed).toEqual(Buffer.alloc(64))
      expect(host.opened?.scanPolicy).toEqual({
        kind: 'generated',
        birthday: '2029-01-01T00:00:00.000Z'
      })
      expect(lease.account).toMatchObject({
        chainId: 'monero',
        networkId: 'monero-mainnet',
        address: ADDRESS,
        derivationPath: "m/44'/128'/4'/0/0",
        metadata: {
          recoveryScheme: 'cake-bip39-monero-v1',
          receiveAddressMode: 'subaddress'
        }
      })
      const adapter = await registry.getAdapter('monero')
      await expect(
        adapter.refreshBalances({
          networkId: 'monero-mainnet',
          account: lease.account
        })
      ).resolves.toMatchObject({
        balances: [
          {
            assetId: 'xmr',
            symbol: 'XMR',
            decimals: 12,
            amountAtomic: '2500000000000',
            metadata: { unlockedAtomic: '2400000000000' }
          }
        ]
      })
      await expect(
        adapter.refreshHistory({
          networkId: 'monero-mainnet',
          account: lease.account
        })
      ).resolves.toMatchObject({
        complete: true,
        items: [
          {
            transactionId: TXID,
            assetId: 'xmr',
            direction: 'sent',
            counterparty: RECIPIENT
          }
        ]
      })
      await expect(
        adapter.getReceiveAddress({
          networkId: 'monero-mainnet',
          account: lease.account,
          addressIndex: 8
        })
      ).resolves.toMatchObject({ metadata: { subaddressIndex: 8 } })
      await expect(
        adapter.getReceiveAddress({
          networkId: 'monero-mainnet',
          account: lease.account
        })
      ).resolves.toMatchObject({ metadata: { subaddressIndex: 1 } })
      expect(host.receiveIndexes).toEqual([8, undefined])
      await expect(
        adapter.refreshBalances({
          networkId: 'monero-mainnet',
          account: {
            ...lease.account,
            networkId: 'invalid-monero-network'
          } as unknown as MoneroPublicAccount
        })
      ).rejects.toMatchObject({ code: 'verification_failed' })
      expect(host.broadcasted).toBe(0)
    } finally {
      service.releasePrivacyProductAccountLease(lease)
      await registry.dispose()
      service.dispose()
      await bridge.dispose()
    }
  })

  it('keeps a verified Monero balance when transaction history is unavailable', async () => {
    const { host, bridge, service } = await harness()
    host.failHistory = true
    const profileSeed = Buffer.alloc(64, 29)
    const profile = derivePublicProfile(profileSeed, {
      createdAt: '2029-01-01T00:00:00.000Z',
      moneroBirthday: '2029-01-01T00:00:00.000Z'
    })
    profileSeed.fill(0)
    const leaseSeed = Buffer.alloc(64, 31)
    const lease = await service.acquirePrivacyProductAccountLease(
      profile,
      leaseSeed,
      'monero-mainnet'
    )
    const portfolio = new PortfolioService(
      BLOCKED_NETWORK_TRANSPORT,
      undefined,
      service.accountDeriver,
      bridge.adapterBridge()
    )
    try {
      await portfolio.initialize()
      await expect(
        portfolio.refresh(
          profile,
          {
            assetIds: ['xmr'],
            networkIds: ['monero-mainnet'],
            includeMarket: false,
            includeHistory: true
          },
          { 'monero-mainnet': lease.account }
        )
      ).resolves.toMatchObject({
        networks: [
          {
            assetId: 'xmr',
            networkId: 'monero-mainnet',
            balance: '2.5',
            activity: [],
            activityComplete: false
          }
        ]
      })
    } finally {
      portfolio.dispose()
      service.releasePrivacyProductAccountLease(lease)
      service.dispose()
      await bridge.dispose()
    }
  })

  it('formats 12-decimal previews and closes the lease after one confirmation', async () => {
    const { host, bridge, service } = await harness()
    const seed = Buffer.alloc(64, 23)
    try {
      const preview = await service.previewPrivacyProductSend(
        { id: 'monero-send-profile', accountIndex: 0 },
        seed,
        {
          networkId: 'monero-mainnet',
          assetId: 'xmr',
          to: RECIPIENT,
          amount: '0.123456789012'
        }
      )
      expect(seed).toEqual(Buffer.alloc(64))
      expect(host.preparedPayload).toEqual(new Uint8Array(4))
      expect(preview).toMatchObject({
        assetId: 'xmr',
        networkId: 'monero-mainnet',
        amount: '0.123456789012',
        feeAmount: '0.000025',
        feeSymbol: 'XMR'
      })
      await expect(service.confirm(preview.id)).resolves.toEqual({ txid: TXID })
      expect(host.finalized).toBe(1)
      expect(host.broadcasted).toBe(1)
      expect(host.closed).toHaveLength(1)
      await expect(service.confirm(preview.id)).rejects.toMatchObject({
        code: 'preview_already_used'
      })
      expect(host.broadcasted).toBe(1)
    } finally {
      seed.fill(0)
      service.dispose()
      await bridge.dispose()
    }
  })
})
