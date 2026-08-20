import type {
  CustomAssetDefinition,
  WalletAssetKey,
  WalletNetworkKey
} from '../../../../shared/assets'

export type AssetId = WalletAssetKey
export type NetworkId = WalletNetworkKey

export type TransactionDirection = 'received' | 'sent' | 'self'

export interface WalletTransaction {
  id: string
  txid?: string
  direction: TransactionDirection
  amount: number
  fiatAmount: number
  counterparty: string
  timestamp: string
  status: 'confirmed' | 'pending' | 'failed' | 'replaced'
  replaceable?: boolean
}

export interface NetworkBalance {
  id: NetworkId
  name: string
  balance: number
  feeBalance?: {
    symbol: string
    balance: number
  }
  /** Catalog entry used when this network is a profile-added asset or chain. */
  customAsset?: CustomAssetDefinition
  transactions: WalletTransaction[]
}

export interface WalletAsset {
  id: AssetId
  symbol: string
  name: string
  price: number
  dayChange: number
  accent: string
  defaultNetwork: NetworkId
  lastUsedNetwork?: NetworkId
  networks: NetworkBalance[]
  chart: number[]
  custom?: CustomAssetDefinition
}

export type AssetSort = 'default' | 'balance'
