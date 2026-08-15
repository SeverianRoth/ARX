import type {
  WalletAssetId,
  WalletCoreProductNetworkId,
  WalletTransactionPreview
} from '../../shared/wallet'
import {
  GRAM_SYMBOL,
  TON_CHAIN_ID,
  TON_COIN_TYPE,
  TON_DECIMALS,
  TON_NATIVE_ASSET_ID,
  tonDerivationPath
} from '../chains/ton/constants'
import {
  XRP_CHAIN_ID,
  XRP_COIN_TYPE,
  XRP_DROPS_DECIMALS,
  XRP_NATIVE_ASSET_ID,
  xrpDerivationPath
} from '../chains/xrp/types'
import {
  SUI_CHAIN_ID,
  SUI_COIN_TYPE,
  SUI_COIN_TYPE_NUMBER,
  SUI_DECIMALS,
  suiDerivationPath
} from '../chains/sui/constants'
import {
  STELLAR_CHAIN_ID,
  STELLAR_COIN_TYPE,
  STELLAR_DECIMALS,
  STELLAR_NATIVE_ASSET_ID,
  stellarDerivationPath
} from '../chains/stellar/network'
import {
  APTOS_CHAIN_ID,
  APTOS_COIN_TYPE_NUMBER,
  APTOS_NATIVE_ASSET_ID,
  APTOS_NATIVE_DECIMALS
} from '../chains/aptos/constants'
import { aptosDerivationPath } from '../chains/aptos/codec'
import {
  MAYACHAIN_CHAIN_ID,
  MAYACHAIN_DECIMALS,
  MAYACHAIN_NATIVE_ASSET_ID,
  MAYACHAIN_NETWORK_ID,
  THORCHAIN_CHAIN_ID,
  THORCHAIN_COIN_TYPE,
  THORCHAIN_DECIMALS,
  THORCHAIN_NATIVE_ASSET_ID,
  THORCHAIN_NETWORK_ID,
  thorMayaDerivationPath
} from '../chains/thorMayaNative/config'

export interface WalletCoreProductNetworkConfig {
  readonly networkId: WalletCoreProductNetworkId
  readonly chainId: string
  readonly coinType: number
  readonly walletAssetId: WalletAssetId
  readonly adapterAssetId: string
  readonly decimals: number
  readonly feeSymbol: WalletTransactionPreview['feeSymbol']
  readonly derivationPath: (accountIndex: number) => string
}

function network(
  config: WalletCoreProductNetworkConfig
): WalletCoreProductNetworkConfig {
  return Object.freeze(config)
}

export const WALLET_CORE_PRODUCT_NETWORKS: Readonly<
  Record<WalletCoreProductNetworkId, WalletCoreProductNetworkConfig>
> = Object.freeze({
  'ton-mainnet': network({
    networkId: 'ton-mainnet',
    chainId: TON_CHAIN_ID,
    coinType: TON_COIN_TYPE,
    walletAssetId: 'ton',
    adapterAssetId: TON_NATIVE_ASSET_ID,
    decimals: TON_DECIMALS,
    feeSymbol: GRAM_SYMBOL,
    derivationPath: (accountIndex) =>
      tonDerivationPath('ton-mainnet', accountIndex)
  }),
  'xrp-mainnet': network({
    networkId: 'xrp-mainnet',
    chainId: XRP_CHAIN_ID,
    coinType: XRP_COIN_TYPE,
    walletAssetId: 'xrp',
    adapterAssetId: XRP_NATIVE_ASSET_ID,
    decimals: XRP_DROPS_DECIMALS,
    feeSymbol: 'XRP',
    derivationPath: (accountIndex) =>
      xrpDerivationPath('xrp-mainnet', accountIndex)
  }),
  'sui-mainnet': network({
    networkId: 'sui-mainnet',
    chainId: SUI_CHAIN_ID,
    coinType: SUI_COIN_TYPE_NUMBER,
    walletAssetId: 'sui',
    adapterAssetId: SUI_COIN_TYPE,
    decimals: SUI_DECIMALS,
    feeSymbol: 'SUI',
    derivationPath: suiDerivationPath
  }),
  'stellar-mainnet': network({
    networkId: 'stellar-mainnet',
    chainId: STELLAR_CHAIN_ID,
    coinType: STELLAR_COIN_TYPE,
    walletAssetId: 'xlm',
    adapterAssetId: STELLAR_NATIVE_ASSET_ID,
    decimals: STELLAR_DECIMALS,
    feeSymbol: 'XLM',
    derivationPath: stellarDerivationPath
  }),
  'aptos-mainnet': network({
    networkId: 'aptos-mainnet',
    chainId: APTOS_CHAIN_ID,
    coinType: APTOS_COIN_TYPE_NUMBER,
    walletAssetId: 'apt',
    adapterAssetId: APTOS_NATIVE_ASSET_ID,
    decimals: APTOS_NATIVE_DECIMALS,
    feeSymbol: 'APT',
    derivationPath: aptosDerivationPath
  }),
  'thorchain-mainnet': network({
    networkId: THORCHAIN_NETWORK_ID,
    chainId: THORCHAIN_CHAIN_ID,
    coinType: THORCHAIN_COIN_TYPE,
    walletAssetId: 'rune',
    adapterAssetId: THORCHAIN_NATIVE_ASSET_ID,
    decimals: THORCHAIN_DECIMALS,
    feeSymbol: 'RUNE',
    derivationPath: thorMayaDerivationPath
  }),
  'mayachain-mainnet': network({
    networkId: MAYACHAIN_NETWORK_ID,
    chainId: MAYACHAIN_CHAIN_ID,
    coinType: THORCHAIN_COIN_TYPE,
    walletAssetId: 'cacao',
    adapterAssetId: MAYACHAIN_NATIVE_ASSET_ID,
    decimals: MAYACHAIN_DECIMALS,
    feeSymbol: 'CACAO',
    derivationPath: thorMayaDerivationPath
  })
})

export function getWalletCoreProductNetwork(
  networkId: WalletCoreProductNetworkId
): WalletCoreProductNetworkConfig {
  return WALLET_CORE_PRODUCT_NETWORKS[networkId]
}

export function walletCoreProductNetworksForAsset(
  assetId: WalletAssetId
): WalletCoreProductNetworkId[] {
  return Object.values(WALLET_CORE_PRODUCT_NETWORKS)
    .filter((networkConfig) => networkConfig.walletAssetId === assetId)
    .map((networkConfig) => networkConfig.networkId)
}
