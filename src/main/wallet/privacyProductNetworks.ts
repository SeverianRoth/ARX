import type {
  PrivacyWalletNetworkId,
  WalletAssetId
} from '../../shared/wallet'

import type { PrivacyChainId } from '../chains/foundation/privacyWallet'

export interface PrivacyProductNetworkConfig {
  readonly id: PrivacyWalletNetworkId
  readonly chainId: PrivacyChainId
  readonly walletAssetId: Extract<WalletAssetId, 'xmr' | 'zec'>
  readonly walletAssetIds: readonly Extract<
    WalletAssetId,
    'xmr' | 'zec' | 'zec-unshielded'
  >[]
  readonly adapterAssetId: 'xmr' | 'zec'
  readonly coinType: 128 | 133
  readonly decimals: 8 | 12
  readonly feeSymbol: 'XMR' | 'ZEC'
  readonly derivationPath: (accountIndex: number) => string
}

function accountIndex(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0x7fff_ffff) {
    throw new Error('Privacy-wallet account index is invalid')
  }
  return value
}

export const PRIVACY_PRODUCT_NETWORKS: Readonly<
  Record<PrivacyWalletNetworkId, PrivacyProductNetworkConfig>
> = Object.freeze({
  'monero-mainnet': Object.freeze({
    id: 'monero-mainnet',
    chainId: 'monero',
    walletAssetId: 'xmr',
    walletAssetIds: ['xmr'] as const,
    adapterAssetId: 'xmr',
    coinType: 128,
    decimals: 12,
    feeSymbol: 'XMR',
    derivationPath: (index: number) => `m/44'/128'/${accountIndex(index)}'/0/0`
  }),
  'zcash-mainnet': Object.freeze({
    id: 'zcash-mainnet',
    chainId: 'zcash',
    walletAssetId: 'zec',
    walletAssetIds: ['zec', 'zec-unshielded'] as const,
    adapterAssetId: 'zec',
    coinType: 133,
    decimals: 8,
    feeSymbol: 'ZEC',
    derivationPath: (index: number) => `m/32'/133'/${accountIndex(index)}'`
  })
})

export function getPrivacyProductNetwork(
  networkId: PrivacyWalletNetworkId
): PrivacyProductNetworkConfig {
  return PRIVACY_PRODUCT_NETWORKS[networkId]
}

export function privacyProductNetworksForAsset(
  assetId: WalletAssetId
): PrivacyWalletNetworkId[] {
  return Object.values(PRIVACY_PRODUCT_NETWORKS)
    .filter((network) => network.walletAssetIds.includes(
      assetId as Extract<WalletAssetId, 'xmr' | 'zec' | 'zec-unshielded'>
    ))
    .map((network) => network.id)
}

export function privacyProductNetworkSupportsAsset(
  network: PrivacyProductNetworkConfig,
  assetId: WalletAssetId
): boolean {
  return network.walletAssetIds.includes(
    assetId as Extract<WalletAssetId, 'xmr' | 'zec' | 'zec-unshielded'>
  )
}
