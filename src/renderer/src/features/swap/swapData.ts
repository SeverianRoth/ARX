import type {
  SwapAssetOptionId,
  SwapHistoryItem,
  SwapProviderId
} from '../../../../shared/wallet'
import type { AssetId, WalletAsset } from '../wallet/types'
import pancakeswapProviderArtwork from '../../assets/pancakeswap-mark.svg'
import stargateProviderArtwork from '../../assets/stargate-mark.svg'
import thorchainProviderArtwork from '../../assets/thorchain-mark.svg'
import mayachainProviderArtwork from '../../assets/mayachain-mark.svg'
import wormholeProviderArtwork from '../../assets/wormhole-mark-white.svg'
import { uniswapProviderArtwork } from './providerArtwork'
import {
  mayanProviderArtwork,
  orcaProviderArtwork,
  raydiumProviderArtwork
} from './additionalProviderArtwork'

export interface SwapAssetOption {
  id: SwapAssetOptionId
  assetId: AssetId
  symbol: string
  name: string
  networkId: string
  networkName: string
  networkTicker: string
  networkColor: string
  decimals: number
  balance: number
  price: number
  logoDataUrl?: string
  brandIcon?: 'gram'
}

export interface SwapAssetSelectionResolution {
  asset: SwapAssetOption
  pendingPersistedId: SwapAssetOptionId | null
}

export type ProviderSort = 'recommended' | 'gas' | 'duration' | 'received'

export const DEFAULT_SWAP_AMOUNT = ''

export interface SwapProvider {
  id: SwapProviderId
  name: string
  mark: string
  markColor: string
  artwork?: string
}

export const swapAssets: SwapAssetOption[] = [
  {
    id: 'btc-bitcoin',
    assetId: 'btc',
    symbol: 'BTC',
    name: 'Bitcoin',
    networkId: 'bitcoin-taproot',
    networkName: 'Bitcoin',
    networkTicker: 'BTC',
    networkColor: '#f7931a',
    decimals: 8,
    balance: 0,
    price: 0
  },
  {
    id: 'eth-ethereum',
    assetId: 'eth',
    symbol: 'ETH',
    name: 'Ethereum',
    networkId: 'ethereum',
    networkName: 'Ethereum',
    networkTicker: 'ETH',
    networkColor: '#8c8cdb',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'eth-optimism',
    assetId: 'eth',
    symbol: 'ETH',
    name: 'Ethereum',
    networkId: 'optimism',
    networkName: 'Optimism',
    networkTicker: 'OP',
    networkColor: '#ff0420',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'eth-base',
    assetId: 'eth',
    symbol: 'ETH',
    name: 'Ethereum',
    networkId: 'base',
    networkName: 'Base',
    networkTicker: 'BASE',
    networkColor: '#0052ff',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'eth-arbitrum',
    assetId: 'eth',
    symbol: 'ETH',
    name: 'Ethereum',
    networkId: 'arbitrum',
    networkName: 'Arbitrum One',
    networkTicker: 'ARB1',
    networkColor: '#28a0f0',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'pol-polygon',
    assetId: 'pol',
    symbol: 'POL',
    name: 'POL',
    networkId: 'polygon',
    networkName: 'Polygon',
    networkTicker: 'POL',
    networkColor: '#8247e5',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'avax-avalanche',
    assetId: 'avax',
    symbol: 'AVAX',
    name: 'Avalanche',
    networkId: 'avalanche',
    networkName: 'Avalanche C-Chain',
    networkTicker: 'AVAX',
    networkColor: '#e84142',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'hype-hyperevm',
    assetId: 'hype',
    symbol: 'HYPE',
    name: 'Hyperliquid',
    networkId: 'hyperevm',
    networkName: 'HyperEVM',
    networkTicker: 'HYPE',
    networkColor: '#50e3c2',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'xpl-plasma',
    assetId: 'xpl',
    symbol: 'XPL',
    name: 'Plasma',
    networkId: 'plasma',
    networkName: 'Plasma Mainnet Beta',
    networkTicker: 'XPL',
    networkColor: '#ededed',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'mon-monad',
    assetId: 'mon',
    symbol: 'MON',
    name: 'Monad',
    networkId: 'monad',
    networkName: 'Monad',
    networkTicker: 'MON',
    networkColor: '#836ef9',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-ethereum',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'ethereum',
    networkName: 'Ethereum',
    networkTicker: 'ETH',
    networkColor: '#8c8cdb',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-tron',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'tron-mainnet',
    networkName: 'Tron',
    networkTicker: 'TRX',
    networkColor: '#ff0013',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-solana',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'solana',
    networkName: 'Solana',
    networkTicker: 'SOL',
    networkColor: '#14f195',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-arbitrum',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'arbitrum',
    networkName: 'Arbitrum One',
    networkTicker: 'ARB1',
    networkColor: '#28a0f0',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-polygon',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'polygon',
    networkName: 'Polygon',
    networkTicker: 'POL',
    networkColor: '#8247e5',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-base',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'base',
    networkName: 'Base',
    networkTicker: 'BASE',
    networkColor: '#0052ff',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-optimism',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'optimism',
    networkName: 'Optimism',
    networkTicker: 'OP',
    networkColor: '#ff0420',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-bsc',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'bsc',
    networkName: 'BNB Smart Chain',
    networkTicker: 'BSC',
    networkColor: '#f3ba2f',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-avalanche',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'avalanche',
    networkName: 'Avalanche C-Chain',
    networkTicker: 'AVAX',
    networkColor: '#e84142',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdt-plasma',
    assetId: 'usdt',
    symbol: 'USDT',
    name: 'Tether USD',
    networkId: 'plasma',
    networkName: 'Plasma Mainnet Beta',
    networkTicker: 'XPL',
    networkColor: '#ededed',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-ethereum',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'ethereum',
    networkName: 'Ethereum',
    networkTicker: 'ETH',
    networkColor: '#8c8cdb',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-base',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'base',
    networkName: 'Base',
    networkTicker: 'BASE',
    networkColor: '#0052ff',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-solana',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'solana',
    networkName: 'Solana',
    networkTicker: 'SOL',
    networkColor: '#14f195',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-arbitrum',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'arbitrum',
    networkName: 'Arbitrum One',
    networkTicker: 'ARB1',
    networkColor: '#28a0f0',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-polygon',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'polygon',
    networkName: 'Polygon',
    networkTicker: 'POL',
    networkColor: '#8247e5',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-bsc',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'bsc',
    networkName: 'BNB Smart Chain',
    networkTicker: 'BSC',
    networkColor: '#f3ba2f',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-avalanche',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'avalanche',
    networkName: 'Avalanche C-Chain',
    networkTicker: 'AVAX',
    networkColor: '#e84142',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-optimism',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'optimism',
    networkName: 'OP Mainnet',
    networkTicker: 'OP',
    networkColor: '#ff0420',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-hyperevm',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'hyperevm',
    networkName: 'HyperEVM',
    networkTicker: 'HYPE',
    networkColor: '#50e3c2',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'usdc-monad',
    assetId: 'usdc',
    symbol: 'USDC',
    name: 'USD Coin',
    networkId: 'monad',
    networkName: 'Monad',
    networkTicker: 'MON',
    networkColor: '#836ef9',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'dai-ethereum',
    assetId: 'dai',
    symbol: 'DAI',
    name: 'Dai',
    networkId: 'ethereum',
    networkName: 'Ethereum',
    networkTicker: 'ETH',
    networkColor: '#8c8cdb',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'dai-base',
    assetId: 'dai',
    symbol: 'DAI',
    name: 'Dai',
    networkId: 'base',
    networkName: 'Base',
    networkTicker: 'BASE',
    networkColor: '#0052ff',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'dai-polygon',
    assetId: 'dai',
    symbol: 'DAI',
    name: 'Dai',
    networkId: 'polygon',
    networkName: 'Polygon',
    networkTicker: 'POL',
    networkColor: '#8247e5',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'dai-bsc',
    assetId: 'dai',
    symbol: 'DAI',
    name: 'Dai',
    networkId: 'bsc',
    networkName: 'BNB Smart Chain',
    networkTicker: 'BSC',
    networkColor: '#f3ba2f',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'sol-solana',
    assetId: 'sol',
    symbol: 'SOL',
    name: 'Solana',
    networkId: 'solana',
    networkName: 'Solana',
    networkTicker: 'SOL',
    networkColor: '#14f195',
    decimals: 9,
    balance: 0,
    price: 0
  },
  {
    id: 'bnb-bsc',
    assetId: 'bnb',
    symbol: 'BNB',
    name: 'BNB',
    networkId: 'bsc',
    networkName: 'BNB Smart Chain',
    networkTicker: 'BSC',
    networkColor: '#f3ba2f',
    decimals: 18,
    balance: 0,
    price: 0
  },
  {
    id: 'trx-tron',
    assetId: 'trx',
    symbol: 'TRX',
    name: 'TRON',
    networkId: 'tron-mainnet',
    networkName: 'Tron',
    networkTicker: 'TRX',
    networkColor: '#ef0027',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'ton-ton',
    assetId: 'ton',
    symbol: 'GRAM',
    name: 'Gram',
    networkId: 'ton-mainnet',
    networkName: 'TON',
    networkTicker: 'TON',
    networkColor: '#30a1f5',
    decimals: 9,
    balance: 0,
    price: 0
  },
  {
    id: 'xrp-xrp',
    assetId: 'xrp',
    symbol: 'XRP',
    name: 'XRP',
    networkId: 'xrp-mainnet',
    networkName: 'XRP Ledger',
    networkTicker: 'XRP',
    networkColor: '#ededed',
    decimals: 6,
    balance: 0,
    price: 0
  },
  {
    id: 'sui-sui',
    assetId: 'sui',
    symbol: 'SUI',
    name: 'Sui',
    networkId: 'sui-mainnet',
    networkName: 'Sui',
    networkTicker: 'SUI',
    networkColor: '#6fbcf0',
    decimals: 9,
    balance: 0,
    price: 0
  },
  {
    id: 'xlm-stellar',
    assetId: 'xlm',
    symbol: 'XLM',
    name: 'Stellar',
    networkId: 'stellar-mainnet',
    networkName: 'Stellar',
    networkTicker: 'XLM',
    networkColor: '#ededed',
    decimals: 7,
    balance: 0,
    price: 0
  },
  {
    id: 'apt-aptos',
    assetId: 'apt',
    symbol: 'APT',
    name: 'Aptos',
    networkId: 'aptos-mainnet',
    networkName: 'Aptos',
    networkTicker: 'APT',
    networkColor: '#ededed',
    decimals: 8,
    balance: 0,
    price: 0
  },
  {
    id: 'rune-thorchain',
    assetId: 'rune',
    symbol: 'RUNE',
    name: 'THORChain',
    networkId: 'thorchain-mainnet',
    networkName: 'THORChain',
    networkTicker: 'RUNE',
    networkColor: '#00cc9b',
    decimals: 8,
    balance: 0,
    price: 0
  },
  {
    id: 'cacao-mayachain',
    assetId: 'cacao',
    symbol: 'CACAO',
    name: 'Maya Protocol',
    networkId: 'mayachain-mainnet',
    networkName: 'MAYAChain',
    networkTicker: 'CACAO',
    networkColor: '#f5b942',
    decimals: 10,
    balance: 0,
    price: 0
  },
  {
    id: 'doge-dogecoin',
    assetId: 'doge',
    symbol: 'DOGE',
    name: 'Dogecoin',
    networkId: 'dogecoin-mainnet',
    networkName: 'Dogecoin',
    networkTicker: 'DOGE',
    networkColor: '#c2a633',
    decimals: 8,
    balance: 0,
    price: 0
  },
  {
    id: 'ltc-litecoin',
    assetId: 'ltc',
    symbol: 'LTC',
    name: 'Litecoin',
    networkId: 'litecoin-mainnet',
    networkName: 'Litecoin',
    networkTicker: 'LTC',
    networkColor: '#345d9d',
    decimals: 8,
    balance: 0,
    price: 0
  },
  {
    id: 'bch-bitcoin-cash',
    assetId: 'bch',
    symbol: 'BCH',
    name: 'Bitcoin Cash',
    networkId: 'bitcoin-cash-mainnet',
    networkName: 'Bitcoin Cash',
    networkTicker: 'BCH',
    networkColor: '#0ac18e',
    decimals: 8,
    balance: 0,
    price: 0
  },
  {
    id: 'xmr-monero',
    assetId: 'xmr',
    symbol: 'XMR',
    name: 'Monero',
    networkId: 'monero-mainnet',
    networkName: 'Monero',
    networkTicker: 'XMR',
    networkColor: '#ff6600',
    decimals: 12,
    balance: 0,
    price: 0
  },
  {
    id: 'zec-zcash',
    assetId: 'zec',
    symbol: 'ZEC',
    name: 'Zcash Shielded',
    networkId: 'zcash-mainnet',
    networkName: 'Zcash Shielded',
    networkTicker: 'ZEC',
    networkColor: '#f4b728',
    decimals: 8,
    balance: 0,
    price: 0
  },
  {
    id: 'zec-unshielded-zcash',
    assetId: 'zec-unshielded',
    symbol: 'ZEC',
    name: 'Zcash Unshielded',
    networkId: 'zcash-mainnet',
    networkName: 'Zcash Unshielded',
    networkTicker: 'ZEC',
    networkColor: '#f4b728',
    decimals: 8,
    balance: 0,
    price: 0
  }
]

const NETWORK_TICKERS: Readonly<Record<string, string>> = Object.freeze({
  ethereum: 'ETH',
  bsc: 'BSC',
  base: 'BASE',
  arbitrum: 'ARB1',
  polygon: 'POL',
  avalanche: 'AVAX',
  optimism: 'OP',
  hyperevm: 'HYPE',
  plasma: 'XPL',
  monad: 'MON',
  solana: 'SOL',
  'tron-mainnet': 'TRX',
  'ton-mainnet': 'TON',
  'xrp-mainnet': 'XRP',
  'sui-mainnet': 'SUI',
  'stellar-mainnet': 'XLM',
  'aptos-mainnet': 'APT',
  'thorchain-mainnet': 'RUNE',
  'mayachain-mainnet': 'CACAO'
})

export function walletSwapAssets(
  walletAssets: readonly WalletAsset[]
): SwapAssetOption[] {
  const builtInOptions = swapAssets.flatMap((option) => {
    const walletAsset = walletAssets.find((asset) => asset.id === option.assetId)
    const walletNetwork = walletAsset?.networks.find(
      (network) => network.id === option.networkId
    )
    if (!walletAsset || !walletNetwork) return []
    return [{
      ...option,
      balance: walletNetwork.balance,
      price: walletAsset.price
    }]
  })
  const customOptions = walletAssets.flatMap((asset) => {
    if (!asset.custom) return []
    return asset.networks.map((network) => ({
      id: asset.id as SwapAssetOptionId,
      assetId: asset.id,
      symbol: asset.symbol,
      name: asset.name,
      networkId: network.id,
      networkName: network.name,
      networkTicker:
        NETWORK_TICKERS[network.id] ??
        network.name.replace(/[^a-z0-9]/giu, '').slice(0, 8).toUpperCase(),
      networkColor: asset.accent,
      decimals: asset.custom!.decimals,
      balance: network.balance,
      price: asset.price,
      ...(asset.custom!.logoDataUrl
        ? { logoDataUrl: asset.custom!.logoDataUrl }
        : {}),
      ...(asset.custom!.metadata.displayBrand === 'gram'
        ? { brandIcon: 'gram' as const }
        : {})
    } satisfies SwapAssetOption))
  })
  return [...builtInOptions, ...customOptions]
}

function requiredSwapFallback(
  assets: readonly SwapAssetOption[],
  fallbackIndex: number
): SwapAssetOption {
  const fallback = assets[fallbackIndex] ?? assets[0]
  if (!fallback) throw new Error('The swap asset catalog is empty')
  return fallback
}

/**
 * Applies persisted selection once. If a persisted custom token has not been
 * hydrated into the catalog yet, retain only that missing identity for a later
 * catalog refresh. A selection that was already found must never be replayed.
 */
export function hydrateSwapAssetSelection(
  assets: readonly SwapAssetOption[],
  persistedId: SwapAssetOptionId,
  fallbackIndex: number
): SwapAssetSelectionResolution {
  const persisted = assets.find((asset) => asset.id === persistedId)
  return {
    asset: persisted ?? requiredSwapFallback(assets, fallbackIndex),
    pendingPersistedId: persisted ? null : persistedId
  }
}

/** Refreshes live balance/price fields without changing the selected pair. */
export function refreshSwapAssetSelection(
  assets: readonly SwapAssetOption[],
  currentId: SwapAssetOptionId,
  pendingPersistedId: SwapAssetOptionId | null,
  fallbackIndex: number
): SwapAssetSelectionResolution {
  const pending = pendingPersistedId
    ? assets.find((asset) => asset.id === pendingPersistedId)
    : undefined
  if (pending) return { asset: pending, pendingPersistedId: null }
  return {
    asset:
      assets.find((asset) => asset.id === currentId) ??
      requiredSwapFallback(assets, fallbackIndex),
    pendingPersistedId
  }
}

export const swapProviders: SwapProvider[] = [
  {
    id: 'uniswap',
    name: 'Uniswap',
    mark: 'UNI',
    markColor: '#ff4dba',
    artwork: uniswapProviderArtwork
  },
  {
    id: 'pancakeswap',
    name: 'PancakeSwap V3',
    mark: 'CAKE',
    markColor: '#d1884f',
    artwork: pancakeswapProviderArtwork
  },
  {
    id: 'raydium',
    name: 'Raydium',
    mark: 'RAY',
    markColor: '#5ac4be',
    artwork: raydiumProviderArtwork
  },
  {
    id: 'orca',
    name: 'Orca',
    mark: 'ORCA',
    markColor: '#ffd15c',
    artwork: orcaProviderArtwork
  },
  {
    id: 'mayan-swift',
    name: 'Mayan Swift',
    mark: 'M',
    markColor: '#8f7cff',
    artwork: mayanProviderArtwork
  },
  {
    id: 'mayan-mctp',
    name: 'Mayan MCTP',
    mark: 'M',
    markColor: '#8f7cff',
    artwork: mayanProviderArtwork
  },
  {
    id: 'wormhole-wtt',
    name: 'Wormhole Token Transfer',
    mark: 'W',
    markColor: '#c1bbf6',
    artwork: wormholeProviderArtwork
  },
  {
    id: 'wormhole-ntt',
    name: 'Wormhole NTT',
    mark: 'W',
    markColor: '#c1bbf6',
    artwork: wormholeProviderArtwork
  },
  {
    id: 'stargate',
    name: 'Stargate',
    mark: 'STG',
    markColor: '#9994ff',
    artwork: stargateProviderArtwork
  },
  {
    id: 'layerzero-oft',
    name: 'LayerZero OFT',
    mark: 'LZ',
    markColor: '#ededed'
  },
  {
    id: 'axelar-gmp',
    name: 'Axelar GMP',
    mark: 'AXL',
    markColor: '#ededed'
  },
  {
    id: 'axelar-its',
    name: 'Axelar ITS',
    mark: 'AXL',
    markColor: '#ededed'
  },
  {
    id: 'thorchain',
    name: 'THORChain',
    mark: 'RUNE',
    markColor: '#00ccff',
    artwork: thorchainProviderArtwork
  },
  {
    id: 'mayachain',
    name: 'MAYAChain',
    mark: 'MAYA',
    markColor: '#72ffa1',
    artwork: mayachainProviderArtwork
  },
  {
    id: 'liquidmesh',
    name: 'liquidMesh',
    mark: 'LM',
    markColor: '#38d996'
  },
  {
    id: 'oneinch',
    name: '1inch',
    mark: '1',
    markColor: '#ee516c'
  },
  {
    id: 'zerox',
    name: '0x',
    mark: '0x',
    markColor: '#ededed'
  },
  {
    id: 'okx',
    name: 'OKX DEX',
    mark: 'OK',
    markColor: '#ededed'
  },
  {
    id: 'lifi',
    name: 'LI.FI',
    mark: 'LI',
    markColor: '#bc81ff'
  }
]

export function filterSwapAssets(
  assets: SwapAssetOption[],
  search: string
): SwapAssetOption[] {
  const query = search.trim().toLowerCase()
  if (!query) return assets

  return assets.filter((asset) =>
    [
      asset.symbol,
      asset.name,
      asset.networkName,
      asset.networkTicker
    ].some((value) => value.toLowerCase().includes(query))
  )
}

export function recentSwapAssetOptionIds(
  history: readonly SwapHistoryItem[],
  limit = 6
): SwapAssetOptionId[] {
  if (!Number.isInteger(limit) || limit <= 0) return []
  const recent: SwapAssetOptionId[] = []
  const seen = new Set<SwapAssetOptionId>()
  const eligible = history
    .filter((item) => item.status === 'pending' || item.status === 'confirmed')
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp))

  for (const item of eligible) {
    for (const assetId of [
      item.fromAssetOptionId,
      item.toAssetOptionId
    ] as const) {
      if (seen.has(assetId)) continue
      seen.add(assetId)
      recent.push(assetId)
      if (recent.length >= limit) return recent
    }
  }
  return recent
}

export interface SwapTerminalPresentation {
  message: string | null
  error: string | null
}

export function terminalSwapPresentation(
  terminal: readonly SwapHistoryItem[],
  assets: readonly SwapAssetOption[] = swapAssets
): SwapTerminalPresentation {
  const failed = terminal.find((item) => item.status === 'failed')
  if (failed) {
    return {
      message: null,
      error: failed.statusMessage ?? 'Cross-chain swap failed'
    }
  }

  const confirmed = terminal.filter((item) => item.status === 'confirmed')
  if (confirmed.length > 1) {
    return { message: `${confirmed.length} swaps completed.`, error: null }
  }
  if (confirmed.length === 1) {
    const completed = confirmed[0]
    const destination = assets.find(
      (asset) => asset.id === completed.toAssetOptionId
    )
    const output = completed.amountOut
      ? destination
        ? `${completed.amountOut} ${destination.symbol}`
        : completed.amountOut
      : null
    return {
      message: `Swap completed${output ? `: ${output}` : ''}${destination ? ` received on ${destination.networkName}` : ''}.`,
      error: null
    }
  }

  if (terminal.some((item) => item.status === 'refunded')) {
    return { message: 'Swap refunded to the source wallet.', error: null }
  }
  return { message: null, error: null }
}
