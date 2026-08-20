import {
  customEvmNativeHostAssetId,
  type CustomAssetDefinition
} from '../../../../shared/assets'
import type { NetworkBalance, NetworkId, WalletAsset } from './types'

function network(
  id: NetworkId,
  name: string,
  customAsset?: CustomAssetDefinition
): NetworkBalance {
  return {
    id,
    name,
    balance: 0,
    ...(customAsset ? { customAsset } : {}),
    transactions: []
  }
}

export const walletAssets: WalletAsset[] = [
  {
    id: 'btc',
    symbol: 'BTC',
    name: 'Bitcoin',
    price: 0,
    dayChange: 0,
    accent: '#f7931a',
    defaultNetwork: 'bitcoin-taproot',
    networks: [
      network('bitcoin-taproot', 'Taproot'),
      network('bitcoin-native-segwit', 'Native SegWit'),
      network('bitcoin-nested-segwit', 'Nested SegWit'),
      network('bitcoin-legacy', 'Legacy')
    ],
    chart: []
  },
  {
    id: 'eth',
    symbol: 'ETH',
    name: 'Ethereum',
    price: 0,
    dayChange: 0,
    accent: '#8c8cdb',
    defaultNetwork: 'ethereum',
    networks: [
      network('ethereum', 'Ethereum'),
      network('base', 'Base'),
      network('arbitrum', 'Arbitrum One'),
      network('optimism', 'OP Mainnet')
    ],
    chart: []
  },
  {
    id: 'usdt',
    symbol: 'USDT',
    name: 'Tether',
    price: 0,
    dayChange: 0,
    accent: '#26a17b',
    defaultNetwork: 'ethereum',
    networks: [
      network('ethereum', 'Ethereum'),
      network('tron-mainnet', 'Tron'),
      network('solana', 'Solana'),
      network('bsc', 'BNB Smart Chain'),
      network('base', 'Base'),
      network('arbitrum', 'Arbitrum One'),
      network('polygon', 'Polygon PoS'),
      network('avalanche', 'Avalanche C-Chain'),
      network('optimism', 'OP Mainnet'),
      network('plasma', 'Plasma')
    ],
    chart: []
  },
  {
    id: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    price: 0,
    dayChange: 0,
    accent: '#2775ca',
    defaultNetwork: 'ethereum',
    networks: [
      network('ethereum', 'Ethereum'),
      network('solana', 'Solana'),
      network('bsc', 'BNB Smart Chain'),
      network('base', 'Base'),
      network('arbitrum', 'Arbitrum One'),
      network('polygon', 'Polygon PoS'),
      network('avalanche', 'Avalanche C-Chain'),
      network('optimism', 'OP Mainnet'),
      network('hyperevm', 'HyperEVM'),
      network('monad', 'Monad')
    ],
    chart: []
  },
  {
    id: 'dai',
    symbol: 'DAI',
    name: 'Dai',
    price: 0,
    dayChange: 0,
    accent: '#f5ac37',
    defaultNetwork: 'ethereum',
    networks: [
      network('ethereum', 'Ethereum'),
      network('bsc', 'BNB Smart Chain'),
      network('base', 'Base')
    ],
    chart: []
  },
  {
    id: 'sol',
    symbol: 'SOL',
    name: 'Solana',
    price: 0,
    dayChange: 0,
    accent: '#14f195',
    defaultNetwork: 'solana',
    networks: [network('solana', 'Solana')],
    chart: []
  },
  {
    id: 'bnb',
    symbol: 'BNB',
    name: 'BNB',
    price: 0,
    dayChange: 0,
    accent: '#f3ba2f',
    defaultNetwork: 'bsc',
    networks: [network('bsc', 'BNB Smart Chain')],
    chart: []
  },
  {
    id: 'pol',
    symbol: 'POL',
    name: 'Polygon',
    price: 0,
    dayChange: 0,
    accent: '#8247e5',
    defaultNetwork: 'polygon',
    networks: [network('polygon', 'Polygon PoS')],
    chart: []
  },
  {
    id: 'avax',
    symbol: 'AVAX',
    name: 'Avalanche',
    price: 0,
    dayChange: 0,
    accent: '#e84142',
    defaultNetwork: 'avalanche',
    networks: [network('avalanche', 'Avalanche C-Chain')],
    chart: []
  },
  {
    id: 'hype',
    symbol: 'HYPE',
    name: 'Hyperliquid',
    price: 0,
    dayChange: 0,
    accent: '#97fce4',
    defaultNetwork: 'hyperevm',
    networks: [network('hyperevm', 'HyperEVM')],
    chart: []
  },
  {
    id: 'xpl',
    symbol: 'XPL',
    name: 'Plasma',
    price: 0,
    dayChange: 0,
    accent: '#569f8c',
    defaultNetwork: 'plasma',
    networks: [network('plasma', 'Plasma Mainnet Beta')],
    chart: []
  },
  {
    id: 'mon',
    symbol: 'MON',
    name: 'Monad',
    price: 0,
    dayChange: 0,
    accent: '#836ef9',
    defaultNetwork: 'monad',
    networks: [network('monad', 'Monad Mainnet')],
    chart: []
  },
  {
    id: 'trx',
    symbol: 'TRX',
    name: 'TRON',
    price: 0,
    dayChange: 0,
    accent: '#ef0027',
    defaultNetwork: 'tron-mainnet',
    networks: [network('tron-mainnet', 'Tron')],
    chart: []
  },
  {
    id: 'ton',
    symbol: 'GRAM',
    name: 'Gram',
    price: 0,
    dayChange: 0,
    accent: '#30A1F5',
    defaultNetwork: 'ton-mainnet',
    networks: [network('ton-mainnet', 'TON')],
    chart: []
  },
  {
    id: 'xrp',
    symbol: 'XRP',
    name: 'XRP',
    price: 0,
    dayChange: 0,
    accent: '#f2f2f2',
    defaultNetwork: 'xrp-mainnet',
    networks: [network('xrp-mainnet', 'XRP Ledger')],
    chart: []
  },
  {
    id: 'sui',
    symbol: 'SUI',
    name: 'Sui',
    price: 0,
    dayChange: 0,
    accent: '#6fbcf0',
    defaultNetwork: 'sui-mainnet',
    networks: [network('sui-mainnet', 'Sui')],
    chart: []
  },
  {
    id: 'xlm',
    symbol: 'XLM',
    name: 'Stellar',
    price: 0,
    dayChange: 0,
    accent: '#f2f2f2',
    defaultNetwork: 'stellar-mainnet',
    networks: [network('stellar-mainnet', 'Stellar')],
    chart: []
  },
  {
    id: 'apt',
    symbol: 'APT',
    name: 'Aptos',
    price: 0,
    dayChange: 0,
    accent: '#f2f2f2',
    defaultNetwork: 'aptos-mainnet',
    networks: [network('aptos-mainnet', 'Aptos')],
    chart: []
  },
  {
    id: 'rune',
    symbol: 'RUNE',
    name: 'THORChain',
    price: 0,
    dayChange: 0,
    accent: '#00cc9b',
    defaultNetwork: 'thorchain-mainnet',
    networks: [network('thorchain-mainnet', 'THORChain')],
    chart: []
  },
  {
    id: 'cacao',
    symbol: 'CACAO',
    name: 'Maya Protocol',
    price: 0,
    dayChange: 0,
    accent: '#f5b942',
    defaultNetwork: 'mayachain-mainnet',
    networks: [network('mayachain-mainnet', 'MAYAChain')],
    chart: []
  },
  {
    id: 'doge',
    symbol: 'DOGE',
    name: 'Dogecoin',
    price: 0,
    dayChange: 0,
    accent: '#c2a633',
    defaultNetwork: 'dogecoin-mainnet',
    networks: [network('dogecoin-mainnet', 'Dogecoin')],
    chart: []
  },
  {
    id: 'ltc',
    symbol: 'LTC',
    name: 'Litecoin',
    price: 0,
    dayChange: 0,
    accent: '#345d9d',
    defaultNetwork: 'litecoin-mainnet',
    networks: [network('litecoin-mainnet', 'Litecoin')],
    chart: []
  },
  {
    id: 'bch',
    symbol: 'BCH',
    name: 'Bitcoin Cash',
    price: 0,
    dayChange: 0,
    accent: '#0ac18e',
    defaultNetwork: 'bitcoin-cash-mainnet',
    networks: [network('bitcoin-cash-mainnet', 'Bitcoin Cash')],
    chart: []
  },
  {
    id: 'xmr',
    symbol: 'XMR',
    name: 'Monero',
    price: 0,
    dayChange: 0,
    accent: '#ff6600',
    defaultNetwork: 'monero-mainnet',
    networks: [network('monero-mainnet', 'Monero')],
    chart: []
  },
  {
    id: 'zec',
    symbol: 'ZEC',
    name: 'Zcash Shielded',
    price: 0,
    dayChange: 0,
    accent: '#f4b728',
    defaultNetwork: 'zcash-mainnet',
    networks: [network('zcash-mainnet', 'Zcash Shielded')],
    chart: []
  },
  {
    id: 'zec-unshielded',
    symbol: 'ZEC',
    name: 'Zcash Unshielded',
    price: 0,
    dayChange: 0,
    accent: '#f4b728',
    defaultNetwork: 'zcash-mainnet',
    networks: [network('zcash-mainnet', 'Zcash Unshielded')],
    chart: []
  }
]

export function customAssetToWalletAsset(
  custom: CustomAssetDefinition
): WalletAsset {
  return {
    id: custom.id,
    symbol: custom.symbol,
    name: custom.name,
    price: 0,
    dayChange: 0,
    accent: custom.accent,
    defaultNetwork: custom.networkId,
    networks: [network(custom.networkId, custom.networkName, custom)],
    chart: [],
    custom
  }
}

export function customAssetHostId(
  custom: CustomAssetDefinition
): WalletAsset['id'] | undefined {
  return custom.protocol === 'evm-native'
    ? customEvmNativeHostAssetId(custom.symbol)
    : undefined
}

export function customAssetNetwork(
  custom: CustomAssetDefinition
): NetworkBalance {
  return network(custom.networkId, custom.networkName, custom)
}

export function selectedCustomAsset(
  asset: WalletAsset,
  networkId: NetworkId
): CustomAssetDefinition | undefined {
  return (
    asset.networks.find((network) => network.id === networkId)?.customAsset ??
    (asset.custom?.networkId === networkId ? asset.custom : undefined)
  )
}
