import {
  EVM_WALLET_NETWORK_IDS,
  type EvmWalletNetworkId,
  type WalletAssetId,
  type WalletNetworkId
} from './wallet'

export const CUSTOM_ASSET_BUILTIN_NETWORK_IDS = [
  ...EVM_WALLET_NETWORK_IDS,
  'solana',
  'tron-mainnet',
  'ton-mainnet',
  'sui-mainnet',
  'aptos-mainnet',
  'stellar-mainnet',
  'xrp-mainnet'
] as const satisfies readonly WalletNetworkId[]

export type CustomAssetBuiltinNetworkId =
  (typeof CUSTOM_ASSET_BUILTIN_NETWORK_IDS)[number]

export const CUSTOM_ASSET_PROTOCOLS = [
  'evm-native',
  'evm-erc20',
  'solana-spl',
  'tron-trc20',
  'ton-jetton',
  'sui-coin',
  'aptos-coin',
  'aptos-fa',
  'stellar-issued',
  'xrp-issued'
] as const

export type CustomAssetProtocol = (typeof CUSTOM_ASSET_PROTOCOLS)[number]
export type CustomAssetId = `custom-${string}`
export type CustomEvmNetworkId = `custom-evm-${string}`
export type WalletAssetKey = WalletAssetId | CustomAssetId
export type WalletNetworkKey = WalletNetworkId | CustomEvmNetworkId

export interface CustomEvmNetworkInput {
  name: string
  rpcUrl: string
  chainId: number
  nativeSymbol: string
  explorerUrl: string
}

export interface CustomEvmNetworkDefinition extends CustomEvmNetworkInput {
  id: CustomEvmNetworkId
  supportsEip1559: boolean
  createdAt: string
}

export type AddCustomEvmNetworkRequest = CustomEvmNetworkInput

export interface RemoveCustomEvmNetworkRequest {
  networkId: CustomEvmNetworkId
}

/**
 * A custom EVM network whose native currency is ETH belongs under the existing
 * ETH wallet row instead of creating a second indistinguishable ETH coin.
 */
export function customEvmNativeHostAssetId(
  nativeSymbol: string
): Extract<WalletAssetId, 'eth'> | undefined {
  return nativeSymbol.trim().toUpperCase() === 'ETH' ? 'eth' : undefined
}

interface CustomAssetDefinitionBase {
  id: CustomAssetId
  protocol: CustomAssetProtocol
  networkId: WalletNetworkKey
  networkName: string
  environment: 'mainnet' | 'custom'
  /** Canonical identifier consumed by the chain adapter. */
  adapterAssetId: string
  name: string
  symbol: string
  decimals: number
  accent: string
  /** Proxy-fetched, size-bounded Trust Wallet Assets PNG. */
  logoDataUrl?: string
  createdAt: string
}

export interface CustomAssetDefinition extends CustomAssetDefinitionBase {
  metadata: Readonly<Record<string, string>>
}

export interface WalletAssetCatalog {
  version: 1
  profileId?: string
  hiddenAssetIds: WalletAssetKey[]
  customAssets: CustomAssetDefinition[]
  customEvmNetworks: CustomEvmNetworkDefinition[]
}

export type AddCustomAssetRequest =
  | {
      protocol: 'evm-erc20'
      network:
        | {
            kind: 'builtin'
            networkId: EvmWalletNetworkId
          }
        | {
            kind: 'custom'
            definition: CustomEvmNetworkInput
          }
      contractAddress: string
    }
  | {
      protocol: 'solana-spl'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'solana'
      >
      mintAddress: string
      name: string
      symbol: string
    }
  | {
      protocol: 'tron-trc20'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'tron-mainnet'
      >
      contractAddress: string
    }
  | {
      protocol: 'ton-jetton'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'ton-mainnet'
      >
      masterAddress: string
      name: string
      symbol: string
      decimals: number
    }
  | {
      protocol: 'sui-coin'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'sui-mainnet'
      >
      coinType: string
    }
  | {
      protocol: 'aptos-coin'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'aptos-mainnet'
      >
      coinType: string
    }
  | {
      protocol: 'aptos-fa'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'aptos-mainnet'
      >
      metadataAddress: string
    }
  | {
      protocol: 'stellar-issued'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'stellar-mainnet'
      >
      assetCode: string
      issuer: string
    }
  | {
      protocol: 'xrp-issued'
      networkId: Extract<
        CustomAssetBuiltinNetworkId,
        'xrp-mainnet'
      >
      currencyCode: string
      issuer: string
    }

export interface SetAssetVisibilityRequest {
  assetId: WalletAssetKey
  visible: boolean
}

export interface RemoveCustomAssetRequest {
  assetId: CustomAssetId
}
