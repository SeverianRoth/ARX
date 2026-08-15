import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { UtxoPublicAccount } from '../src/main/chains/utxo/types'
import { WalletEngine } from '../src/main/wallet/engine'
import type {
  PortfolioService,
  WalletAccountOverrides
} from '../src/main/wallet/portfolio'
import {
  walletAdapterAssetId,
  walletBalanceAssetIds
} from '../src/main/wallet/portfolio'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type {
  TransactionService,
  UtxoProductAccountLease
} from '../src/main/wallet/transactions'
import {
  getUtxoProductNetwork,
  UTXO_PRODUCT_NETWORKS
} from '../src/main/wallet/utxoProductNetworks'
import {
  type DeviceKeyProtector,
  WalletVaultStore
} from '../src/main/wallet/walletVault'
import { walletAssets } from '../src/renderer/src/features/wallet/assets'
import { shouldShowImmediatePending } from '../src/renderer/src/features/wallet/transactionPolicy'
import type {
  UtxoProductNetworkId,
  WalletPortfolioSnapshot,
  WalletPublicProfile,
  WalletRefreshRequest,
  WalletSendDraft,
  WalletSweepDraft,
  WalletTransactionPreview
} from '../src/shared/wallet'
import { UTXO_PRODUCT_NETWORK_TARGETS } from '../src/shared/wallet'

const TEST_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
const PRODUCT_ASSETS = ['doge', 'ltc', 'bch'] as const

class TestDeviceKeyProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    return key.toString('base64')
  }

  async unwrapKey(wrappedKey: string): Promise<{ key: Buffer }> {
    return { key: Buffer.from(wrappedKey, 'base64') }
  }
}

function publicAccount(networkId: UtxoProductNetworkId): UtxoPublicAccount {
  const config = getUtxoProductNetwork(networkId)
  const key = {
    id: `lease-${networkId}`,
    kind: 'vault-profile' as const
  }
  return {
    chainId: config.chainId,
    networkId,
    accountId: `${config.chainId}:${networkId}:0`,
    address: `public-${networkId}`,
    derivationPath: config.definition.derivationPath(
      networkId,
      config.addressType,
      0,
      0,
      0
    ),
    publicKey: `02${'11'.repeat(32)}`,
    signingKey: key,
    accountIndex: 0,
    addressIndex: 0,
    addressType: config.addressType,
    metadata: { accountIndex: 0, addressIndex: 0 }
  }
}

class StubPortfolio {
  refreshOverrides: WalletAccountOverrides | undefined

  async initialize(): Promise<void> {}

  async getReceiveAddress(
    _profile: WalletPublicProfile,
    networkId: UtxoProductNetworkId,
    accountOverride?: UtxoPublicAccount
  ) {
    if (!accountOverride) throw new Error('UTXO account lease is required')
    return {
      chainId: accountOverride.chainId,
      networkId,
      accountId: accountOverride.accountId,
      address: accountOverride.address
    }
  }

  async refresh(
    _profile: WalletPublicProfile,
    _request: WalletRefreshRequest,
    accountOverrides: WalletAccountOverrides
  ): Promise<WalletPortfolioSnapshot> {
    this.refreshOverrides = accountOverrides
    return { updatedAt: new Date(0).toISOString(), market: [], networks: [] }
  }

  dispose(): void {}
}

class StubTransactions {
  readonly acquired: UtxoProductNetworkId[] = []
  readonly released: UtxoProductNetworkId[] = []
  readonly previews: WalletSendDraft[] = []
  readonly sweeps: WalletSweepDraft[] = []
  legacyPreviewCalled = false
  legacySweepCalled = false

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

  async acquireUtxoProductAccountLease(
    _profile: Pick<WalletPublicProfile, 'accountIndex'>,
    seed: Buffer,
    networkId: UtxoProductNetworkId
  ): Promise<UtxoProductAccountLease> {
    this.acquired.push(networkId)
    seed.fill(0)
    const account = publicAccount(networkId)
    return { account, key: account.signingKey }
  }

  releaseUtxoProductAccountLease(lease: UtxoProductAccountLease): void {
    this.released.push(lease.account.networkId as UtxoProductNetworkId)
  }

  async previewUtxoProductSend(
    _profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    seed: Buffer,
    draft: WalletSendDraft & { networkId: UtxoProductNetworkId }
  ): Promise<WalletTransactionPreview> {
    this.previews.push(draft)
    seed.fill(0)
    const config = getUtxoProductNetwork(draft.networkId)
    return {
      id: `00000000-0000-4000-8000-${String(this.previews.length).padStart(12, '0')}`,
      operation: 'send',
      assetId: draft.assetId,
      networkId: draft.networkId,
      from: `public-${draft.networkId}`,
      to: draft.to,
      amount: draft.amount,
      feeAmount: '0.001',
      feeSymbol: config.feeSymbol,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      warnings: []
    }
  }

  async previewUtxoProductSweep(
    _profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    seed: Buffer,
    draft: WalletSweepDraft & { networkId: UtxoProductNetworkId }
  ): Promise<WalletTransactionPreview> {
    this.sweeps.push(draft)
    seed.fill(0)
    const config = getUtxoProductNetwork(draft.networkId)
    return {
      id: `10000000-0000-4000-8000-${String(this.sweeps.length).padStart(12, '0')}`,
      operation: 'sweep',
      assetId: draft.assetId,
      networkId: draft.networkId,
      from: `imported-${draft.networkId}`,
      to: `public-${draft.networkId}`,
      amount: '1.25',
      feeAmount: '0.001',
      feeSymbol: config.feeSymbol,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      warnings: []
    }
  }

  async previewSend(): Promise<never> {
    this.legacyPreviewCalled = true
    throw new Error('Legacy preview must not handle UTXO product networks')
  }

  async previewSweep(): Promise<never> {
    this.legacySweepCalled = true
    throw new Error('Legacy sweep must not handle UTXO product networks')
  }

  dispose(): void {}
}

describe('Dogecoin, Litecoin, and Bitcoin Cash product wiring', () => {
  it('maps each asset to its reviewed mainnet adapter', () => {
    expect(Object.keys(UTXO_PRODUCT_NETWORKS)).toHaveLength(3)
    expect(
      UTXO_PRODUCT_NETWORK_TARGETS.map((target) => target.networkId).sort()
    ).toEqual(Object.keys(UTXO_PRODUCT_NETWORKS).sort())
    for (const assetId of PRODUCT_ASSETS) {
      const asset = walletAssets.find((candidate) => candidate.id === assetId)
      expect(asset?.networks).toHaveLength(1)
      for (const network of asset?.networks ?? []) {
        const config = getUtxoProductNetwork(
          network.id as UtxoProductNetworkId
        )
        expect(config.walletAssetId).toBe(assetId)
        expect(walletAdapterAssetId(assetId, config.networkId)).toBe(
          config.adapterAssetId
        )
        expect(walletBalanceAssetIds(assetId, config.networkId)).toEqual([
          config.adapterAssetId
        ])
        expect(
          UTXO_PRODUCT_NETWORK_TARGETS.find(
            (target) => target.networkId === config.networkId
          )?.assetId
        ).toBe(assetId)
        expect(shouldShowImmediatePending(config.networkId)).toBe(true)
      }
    }
  })

  it('routes receive, refresh, and send through live opaque UTXO leases', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-utxo-product-engine-'))
    const portfolio = new StubPortfolio()
    const transactions = new StubTransactions()
    const engine = new WalletEngine(
      new PublicStateStore(join(directory, 'state.json')),
      new WalletVaultStore(
        join(directory, 'wallet-vault.json'),
        new TestDeviceKeyProtector(),
        { memoryKiB: 8_192, passes: 1, parallelism: 1, tagLength: 32 }
      ),
      portfolio as unknown as PortfolioService,
      transactions as unknown as TransactionService,
      async (account) => account.receiveIndex
    )
    await engine.restoreWallet(TEST_MNEMONIC)

    for (const config of Object.values(UTXO_PRODUCT_NETWORKS)) {
      await expect(
        engine.getReceiveAddress({
          assetId: config.walletAssetId,
          networkId: config.networkId
        })
      ).resolves.toEqual({
        assetId: config.walletAssetId,
        networkId: config.networkId,
        address: `public-${config.networkId}`
      })
      await expect(
        engine.previewSend({
          assetId: config.walletAssetId,
          networkId: config.networkId,
          to: `destination-${config.networkId}`,
          amount: '1.25'
        })
      ).resolves.toMatchObject({
        assetId: config.walletAssetId,
        networkId: config.networkId,
        feeSymbol: config.feeSymbol
      })
      await expect(
        engine.exportPrivateKey({
          assetId: config.walletAssetId,
          networkId: config.networkId
        })
      ).rejects.toThrow(/opaque UTXO/u)
      await expect(
        engine.previewSweep({
          assetId: config.walletAssetId,
          networkId: config.networkId,
          sourceSecret: 'never-parsed'
        })
      ).resolves.toMatchObject({
        operation: 'sweep',
        assetId: config.walletAssetId,
        networkId: config.networkId,
        feeSymbol: config.feeSymbol
      })
    }

    await engine.refreshPortfolio({ assetIds: [...PRODUCT_ASSETS] })
    for (const networkId of Object.keys(
      UTXO_PRODUCT_NETWORKS
    ) as UtxoProductNetworkId[]) {
      expect(portfolio.refreshOverrides?.[networkId]).toMatchObject({
        networkId,
        address: `public-${networkId}`
      })
    }
    expect(transactions.legacyPreviewCalled).toBe(false)
    expect(transactions.legacySweepCalled).toBe(false)
    expect(transactions.previews).toHaveLength(3)
    expect(transactions.sweeps).toHaveLength(3)
    expect(transactions.acquired).toHaveLength(6)
    expect(transactions.released).toHaveLength(6)
    engine.dispose()
  })
})
