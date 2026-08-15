import { join } from 'node:path'

import type { OperationalWalletProfileKind } from '../../shared/wallet'
import type {
  WalletCoreAdapterBridge,
  PinnedWalletCoreBridge
} from '../chains/foundation/walletCore'
import type { PrivacyWalletBridge } from '../chains/foundation/privacyWallet'
import type { ProxyService } from '../network/proxyService'
import { SwapService } from '../swap/swapService'
import { discoverNextBitcoinReceiveIndex } from './bitcoinReceive'
import { CustomAssetInspector } from './customAssets'
import { ElectrumClient } from './electrum'
import { ElectronDeviceKeyProtector } from './electronDeviceKeyProtector'
import { WalletEngine } from './engine'
import { EvmTransactionCoordinator } from './evmTransactionCoordinator'
import { PortfolioService } from './portfolio'
import { PortfolioCacheStore } from './portfolioCacheStore'
import { PublicStateStore } from './publicStateStore'
import { TransactionService } from './transactions'
import { WalletVaultStore } from './walletVault'

export interface CreateWalletRuntimeOptions {
  dataDirectory: string
  profile: OperationalWalletProfileKind
  proxyService: ProxyService
  walletCoreBridge: PinnedWalletCoreBridge
  walletCoreAdapterBridge: WalletCoreAdapterBridge
  privacyWalletBridge: PrivacyWalletBridge
}

export function walletProfileDataDirectory(
  userDataDirectory: string,
  profile: OperationalWalletProfileKind
): string {
  return profile === 'main'
    ? userDataDirectory
    : join(userDataDirectory, 'profiles', profile)
}

/**
 * Project-owned composition wrapper around ARX's existing wallet engine. Main,
 * Agent, and Anonymous use the exact same audited public chain, signing, swap,
 * proxy, and cache paths. Anonymous alone enables the stable second secret
 * role consumed by the official RAILGUN integration.
 */
export function createWalletRuntime(
  options: CreateWalletRuntimeOptions
): WalletEngine {
  const store = new PublicStateStore(
    join(options.dataDirectory, 'public-state.json')
  )
  const vault = new WalletVaultStore(
    join(options.dataDirectory, 'wallet-vault.json'),
    new ElectronDeviceKeyProtector()
  )
  const evmTransactions = new EvmTransactionCoordinator()
  const transactions = new TransactionService(
    options.proxyService,
    Date.now,
    options.walletCoreBridge,
    store,
    options.privacyWalletBridge,
    evmTransactions
  )

  return new WalletEngine(
    store,
    vault,
    new PortfolioService(
      options.proxyService,
      options.walletCoreAdapterBridge,
      transactions.accountDeriver,
      options.privacyWalletBridge.adapterBridge()
    ),
    transactions,
    (account) =>
      discoverNextBitcoinReceiveIndex(
        account,
        new ElectrumClient(options.proxyService)
      ),
    new SwapService(
      options.proxyService,
      store,
      evmTransactions,
      transactions
    ),
    new CustomAssetInspector(options.proxyService),
    new PortfolioCacheStore(
      join(options.dataDirectory, 'portfolio-cache-v1.json')
    ),
    evmTransactions,
    {
      preservePrivacyIdentity: options.profile === 'anonymous'
    }
  )
}
