import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { ChainPublicAccount } from '../src/main/chains/foundation/adapter'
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
import type { TransactionService } from '../src/main/wallet/transactions'
import {
  WALLET_CORE_PRODUCT_NETWORKS,
  getWalletCoreProductNetwork
} from '../src/main/wallet/walletCoreProductNetworks'
import {
  type DeviceKeyProtector,
  WalletVaultStore
} from '../src/main/wallet/walletVault'
import { walletAssets } from '../src/renderer/src/features/wallet/assets'
import type {
  WalletAssetId,
  WalletCoreProductNetworkId,
  WalletPortfolioSnapshot,
  WalletPublicProfile,
  WalletRefreshRequest,
  WalletSendDraft,
  WalletTransactionPreview
} from '../src/shared/wallet'

const TEST_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
const PRODUCT_ASSETS = [
  'ton',
  'xrp',
  'sui',
  'xlm',
  'apt',
  'rune',
  'cacao'
] as const

class TestDeviceKeyProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    return key.toString('base64')
  }

  async unwrapKey(wrappedKey: string): Promise<{ key: Buffer }> {
    return { key: Buffer.from(wrappedKey, 'base64') }
  }
}

function publicAccount(networkId: WalletCoreProductNetworkId): ChainPublicAccount {
  const network = getWalletCoreProductNetwork(networkId)
  const address = `public-${networkId}`
  return {
    chainId: network.chainId,
    networkId,
    accountId: `${network.chainId}:${networkId}:${address}`,
    address,
    derivationPath: network.derivationPath(0),
    metadata: { accountIndex: 0, addressIndex: 0 }
  }
}

class StubPortfolio {
  refreshOverrides: WalletAccountOverrides | undefined

  async initialize(): Promise<void> {}

  async getReceiveAddress(
    _profile: WalletPublicProfile,
    networkId: WalletCoreProductNetworkId,
    accountOverride?: ChainPublicAccount
  ) {
    if (!accountOverride) throw new Error('Product account override is required')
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
  readonly derived: WalletCoreProductNetworkId[] = []
  readonly previews: WalletSendDraft[] = []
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

  async deriveWalletCoreProductPublicAccount(
    _profile: Pick<WalletPublicProfile, 'accountIndex'>,
    entropy: Buffer,
    networkId: WalletCoreProductNetworkId
  ): Promise<ChainPublicAccount> {
    this.derived.push(networkId)
    entropy.fill(0)
    return publicAccount(networkId)
  }

  async previewWalletCoreProductSend(
    _profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    entropy: Buffer,
    draft: WalletSendDraft & { networkId: WalletCoreProductNetworkId }
  ): Promise<WalletTransactionPreview> {
    this.previews.push(draft)
    entropy.fill(0)
    const network = getWalletCoreProductNetwork(draft.networkId)
    return {
      id: `00000000-0000-4000-8000-${String(this.previews.length).padStart(12, '0')}`,
      operation: 'send',
      assetId: draft.assetId,
      networkId: draft.networkId,
      from: `public-${draft.networkId}`,
      to: draft.to,
      amount: draft.amount,
      feeAmount: '0.1',
      feeSymbol: network.feeSymbol,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      warnings: []
    }
  }

  async previewSend(): Promise<never> {
    this.legacyPreviewCalled = true
    throw new Error('Legacy preview must not handle product networks')
  }

  async previewSweep(): Promise<never> {
    this.legacySweepCalled = true
    throw new Error('Legacy sweep must not handle product networks')
  }

  dispose(): void {}
}

describe('Wallet Core product-chain wiring', () => {
  it('maps each native asset to exactly its reviewed mainnet adapter', () => {
    expect(Object.keys(WALLET_CORE_PRODUCT_NETWORKS)).toHaveLength(7)
    expect(getWalletCoreProductNetwork('ton-mainnet').feeSymbol).toBe('GRAM')
    for (const assetId of PRODUCT_ASSETS) {
      const asset = walletAssets.find((candidate) => candidate.id === assetId)
      expect(asset?.networks).toHaveLength(1)
      for (const network of asset?.networks ?? []) {
        const config = getWalletCoreProductNetwork(
          network.id as WalletCoreProductNetworkId
        )
        expect(config.walletAssetId).toBe(assetId)
        expect(walletAdapterAssetId(assetId, config.networkId)).toBe(
          config.adapterAssetId
        )
        expect(walletBalanceAssetIds(assetId, config.networkId)).toEqual([
          config.adapterAssetId
        ])
      }
    }
  })

  it('routes receive, refresh, and send through opaque entropy-derived accounts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-product-engine-'))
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

    for (const config of Object.values(WALLET_CORE_PRODUCT_NETWORKS)) {
      const receive = await engine.getReceiveAddress({
        assetId: config.walletAssetId,
        networkId: config.networkId
      })
      expect(receive).toEqual({
        assetId: config.walletAssetId,
        networkId: config.networkId,
        address: `public-${config.networkId}`
      })
      expect(receive).not.toHaveProperty('derivationPath')

      const preview = await engine.previewSend({
        assetId: config.walletAssetId,
        networkId: config.networkId,
        to: `destination-${config.networkId}`,
        amount: '1.25'
      })
      expect(preview).toMatchObject({
        assetId: config.walletAssetId,
        networkId: config.networkId,
        feeSymbol: config.feeSymbol
      })

      await expect(
        engine.exportPrivateKey({
          assetId: config.walletAssetId,
          networkId: config.networkId
        })
      ).rejects.toThrow(/Wallet Core export boundary/u)
      await expect(
        engine.previewSweep({
          assetId: config.walletAssetId,
          networkId: config.networkId,
          sourceSecret: 'never-parsed'
        })
      ).rejects.toThrow(/verified Wallet Core signer boundary/u)
    }

    await engine.refreshPortfolio({
      assetIds: [...PRODUCT_ASSETS] as WalletAssetId[]
    })
    for (const networkId of Object.keys(
      WALLET_CORE_PRODUCT_NETWORKS
    ) as WalletCoreProductNetworkId[]) {
      expect(portfolio.refreshOverrides?.[networkId]).toMatchObject({
        networkId,
        address: `public-${networkId}`
      })
    }
    expect(transactions.legacyPreviewCalled).toBe(false)
    expect(transactions.legacySweepCalled).toBe(false)
    expect(transactions.previews).toHaveLength(7)
    expect(transactions.derived).toHaveLength(14)
    engine.dispose()
  })
})
