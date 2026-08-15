import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { ChainPublicAccount } from '../src/main/chains/foundation/adapter'
import type { PortfolioService, WalletAccountOverrides } from '../src/main/wallet/portfolio'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type { TransactionService } from '../src/main/wallet/transactions'
import { WalletEngine } from '../src/main/wallet/engine'
import {
  type DeviceKeyProtector,
  WalletVaultStore
} from '../src/main/wallet/walletVault'
import type {
  WalletPortfolioSnapshot,
  WalletPublicProfile,
  WalletRefreshRequest,
  WalletSendDraft,
  WalletTransactionPreview,
  TronWalletNetworkId
} from '../src/shared/wallet'

const TEST_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
const TRON_ADDRESS = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH'

class TestDeviceKeyProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    return key.toString('base64')
  }

  async unwrapKey(wrappedKey: string): Promise<{ key: Buffer }> {
    return { key: Buffer.from(wrappedKey, 'base64') }
  }
}

function tronAccount(networkId: TronWalletNetworkId): ChainPublicAccount {
  return {
    chainId: 'tron',
    networkId,
    accountId: `tron:${networkId}:${TRON_ADDRESS}`,
    address: TRON_ADDRESS,
    derivationPath: "m/44'/195'/0'/0/0",
    metadata: {
      hexAddress: '41c8599111f29c1e1e061265b4af93ea1f274ad78a',
      accountIndex: 0,
      addressIndex: 0
    }
  }
}

class StubPortfolio {
  readonly receiveOverrides: WalletAccountOverrides = {}
  refreshOverrides: WalletAccountOverrides | undefined

  async initialize(): Promise<void> {}

  async getReceiveAddress(
    _profile: WalletPublicProfile,
    networkId: string,
    accountOverride?: ChainPublicAccount
  ) {
    this.receiveOverrides[networkId as TronWalletNetworkId] = accountOverride
    return {
      chainId: 'tron',
      networkId,
      accountId: accountOverride?.accountId ?? '',
      address: accountOverride?.address ?? ''
    }
  }

  async refresh(
    _profile: WalletPublicProfile,
    _request: WalletRefreshRequest,
    accountOverrides: WalletAccountOverrides
  ): Promise<WalletPortfolioSnapshot> {
    this.refreshOverrides = accountOverrides
    return {
      updatedAt: '2030-01-01T00:00:00.000Z',
      market: [],
      networks: []
    }
  }

  dispose(): void {}
}

class StubTransactions {
  readonly derivationEntropies: Buffer[] = []
  readonly productDrafts: WalletSendDraft[] = []
  legacyPreviewCalled = false
  sweepCalled = false

  async initialize(): Promise<void> {}

  async reconcileEvmTransactions(): Promise<void> {}

  async reconcileTronTransactions(): Promise<void> {}

  async reconcileXrpTransactions(): Promise<void> {}

  async getEvmWalletActivity(): Promise<[]> {
    return []
  }

  async getTronWalletActivity(): Promise<[]> {
    return []
  }

  async deriveTronPublicAccount(
    _profile: Pick<WalletPublicProfile, 'accountIndex'>,
    entropy: Buffer,
    networkId: TronWalletNetworkId
  ): Promise<ChainPublicAccount> {
    this.derivationEntropies.push(Buffer.from(entropy))
    entropy.fill(0)
    return tronAccount(networkId)
  }

  async previewTronWalletSend(
    _profile: Pick<WalletPublicProfile, 'accountIndex'>,
    entropy: Buffer,
    draft: WalletSendDraft
  ): Promise<WalletTransactionPreview> {
    this.productDrafts.push(draft)
    entropy.fill(0)
    return {
      id: '00000000-0000-4000-8000-000000000002',
      operation: 'send',
      assetId: draft.assetId,
      networkId: draft.networkId,
      from: TRON_ADDRESS,
      to: draft.to,
      amount: draft.amount,
      feeAmount: '6',
      feeSymbol: 'TRX',
      expiresAt: '2030-01-01T00:00:00.000Z',
      warnings: []
    }
  }

  async previewSend(): Promise<never> {
    this.legacyPreviewCalled = true
    throw new Error('Legacy preview must not handle TRON')
  }

  async previewSweep(): Promise<never> {
    this.sweepCalled = true
    throw new Error('Legacy sweep must not handle TRON')
  }

  dispose(): void {}
}

describe('TRON WalletEngine routing', () => {
  it('uses opaque TRON derivation for receive, refresh, and send without EVM fallthrough', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-tron-engine-'))
    const portfolio = new StubPortfolio()
    const transactions = new StubTransactions()
    const engine = new WalletEngine(
      new PublicStateStore(join(directory, 'state.json')),
      new WalletVaultStore(
        join(directory, 'wallet-vault.json'),
        new TestDeviceKeyProtector(),
        {
          memoryKiB: 8_192,
          passes: 1,
          parallelism: 1,
          tagLength: 32
        }
      ),
      portfolio as unknown as PortfolioService,
      transactions as unknown as TransactionService,
      async (account) => account.receiveIndex
    )

    await engine.restoreWallet(TEST_MNEMONIC)

    for (const assetId of ['usdt', 'trx'] as const) {
      const networkId = 'tron-mainnet' as const
      const receive = await engine.getReceiveAddress({ assetId, networkId })
      expect(receive).toEqual({ assetId, networkId, address: TRON_ADDRESS })
      expect(receive).not.toHaveProperty('derivationPath')
      expect(portfolio.receiveOverrides[networkId]).toMatchObject({
        chainId: 'tron',
        networkId,
        address: TRON_ADDRESS
      })
    }

    await engine.refreshPortfolio({ assetIds: ['usdt', 'trx'] })
    expect(portfolio.refreshOverrides?.['tron-mainnet']).toMatchObject({
      chainId: 'tron',
      address: TRON_ADDRESS
    })
    for (const assetId of ['usdt', 'trx'] as const) {
      const networkId = 'tron-mainnet' as const
      const preview = await engine.previewSend({
        assetId,
        networkId,
        to: 'TDestination',
        amount: '2.5'
      })
      expect(preview).toMatchObject({ assetId, networkId, feeSymbol: 'TRX' })
    }
    expect(transactions.productDrafts).toEqual([
      {
        assetId: 'usdt',
        networkId: 'tron-mainnet',
        to: 'TDestination',
        amount: '2.5'
      },
      {
        assetId: 'trx',
        networkId: 'tron-mainnet',
        to: 'TDestination',
        amount: '2.5'
      }
    ])
    expect(transactions.legacyPreviewCalled).toBe(false)
    expect(transactions.derivationEntropies).toHaveLength(3)
    expect(
      transactions.derivationEntropies.every((entropy) =>
        entropy.some((byte) => byte !== 0)
      )
    ).toBe(true)

    for (const assetId of ['usdt', 'trx'] as const) {
      const networkId = 'tron-mainnet' as const
      await expect(
        engine.exportPrivateKey({ assetId, networkId })
      ).rejects.toThrow(/TRON private-key export is not available/u)
      await expect(
        engine.previewSweep({
          assetId,
          networkId,
          sourceSecret: 'never-parsed'
        })
      ).rejects.toThrow(/Move funds for TRON is disabled/u)
    }
    expect(transactions.sweepCalled).toBe(false)

    engine.dispose()
  })
})
