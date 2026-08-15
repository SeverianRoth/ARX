import type {
  SolanaWalletNetworkId,
  WalletAssetId
} from '../../shared/wallet'

export { EVM_NETWORKS } from './evmNetworks'
export type { EvmNetworkConfig, EvmTokenConfig } from './evmNetworks'

export interface SolanaTokenConfig {
  mint: string
  decimals: number
}

// Current credential-free mainnet endpoint documented by Solana. It is a
// rate-limited public service, so solanaRpc.ts serializes expensive discovery
// reads and honors bounded Retry-After responses through the injected proxy.
export const SOLANA_RPC_URL = 'https://api.mainnet.solana.com'

export const SOLANA_RPC_URLS: Readonly<
  Record<SolanaWalletNetworkId, string>
> = Object.freeze({
  solana: SOLANA_RPC_URL
})

export const SOLANA_TOKENS: Partial<Record<WalletAssetId, SolanaTokenConfig>> = {
  usdt: {
    mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    decimals: 6
  },
  usdc: {
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    decimals: 6
  }
}

export function getSolanaTokenConfig(
  networkId: SolanaWalletNetworkId,
  assetId: WalletAssetId
): SolanaTokenConfig | undefined {
  void networkId
  return SOLANA_TOKENS[assetId]
}

export const COINGECKO_IDS: Record<WalletAssetId, string> = {
  btc: 'bitcoin',
  eth: 'ethereum',
  usdt: 'tether',
  usdc: 'usd-coin',
  dai: 'dai',
  sol: 'solana',
  bnb: 'binancecoin',
  pol: 'polygon-ecosystem-token',
  avax: 'avalanche-2',
  hype: 'hyperliquid',
  xpl: 'plasma',
  mon: 'monad',
  trx: 'tron',
  ton: 'the-open-network',
  xrp: 'ripple',
  sui: 'sui',
  xlm: 'stellar',
  apt: 'aptos',
  rune: 'thorchain',
  cacao: 'cacao',
  doge: 'dogecoin',
  ltc: 'litecoin',
  bch: 'bitcoin-cash',
  xmr: 'monero',
  zec: 'zcash',
  'zec-unshielded': 'zcash'
}
