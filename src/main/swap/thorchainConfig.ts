import type {
  EvmWalletNetworkId,
  SwapAssetOptionId,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import { deriveBtcAddressFromXpub } from '../wallet/derivation'
import type { EthereumSwapAsset } from './ethereumSwapConfig'
import { getEvmSwapAsset } from './evmSwapConfig'

export const THORCHAIN_DECIMALS = 8
export const THORCHAIN_QUOTE_TTL_SAFETY_SECONDS = 45
export const THORCHAIN_MAX_NODE_HEIGHT_DRIFT = 3
export const THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS = 25

/** XChainJS 3.1.2's maintained public THORNode endpoint. */
export const THORCHAIN_NODE_ENDPOINTS = Object.freeze([
  'https://gateway.liquify.com/chain/thorchain_api'
] as const)

export type ThorchainChain =
  | 'THOR'
  | 'MAYA'
  | 'ARB'
  | 'AVAX'
  | 'BASE'
  | 'BCH'
  | 'BSC'
  | 'BTC'
  | 'DOGE'
  | 'ETH'
  | 'LTC'
  | 'SOL'
  | 'TRON'
  | 'XRP'
  | 'ZEC'

export interface ThorchainAsset {
  readonly optionId: SwapAssetOptionId
  readonly networkId: WalletNetworkId
  readonly chain: ThorchainChain
  readonly poolAsset: string
  readonly symbol: string
  readonly decimals: number
  readonly native: boolean
  /** Native protocol settlement asset; it has no separate liquidity pool. */
  readonly protocolSettlement?: true
  /** Official compact memo identity returned by the quote endpoint. */
  readonly memoShortCode?: string
  readonly tokenAddress?: string
  /** Exact EVM identity for protocol adapters that admit catalog assets. */
  readonly underlyingEvmAsset?: EthereumSwapAsset
  readonly sourceKind:
    | 'evm'
    | 'bitcoin'
    | 'solana'
    | 'utxo-product'
    | 'tron'
    | 'xrp'
    | 'zcash'
    | 'protocol-native'
  readonly destinationAssetForm: 'native' | 'issuer-native'
}

const EVM_CHAIN_BY_NETWORK: Readonly<
  Partial<Record<EvmWalletNetworkId, ThorchainChain>>
> = Object.freeze({
  ethereum: 'ETH',
  bsc: 'BSC',
  base: 'BASE',
  avalanche: 'AVAX'
})

function evmAsset(
  optionId: SwapAssetOptionId,
  poolSymbol: string
): ThorchainAsset {
  const asset = getEvmSwapAsset(optionId)
  if (!asset) {
    throw new Error(`THORChain asset ${optionId} is not a configured EVM asset`)
  }
  const chain = EVM_CHAIN_BY_NETWORK[asset.networkId]
  if (!chain) {
    throw new Error(`THORChain has no admitted EVM chain for ${optionId}`)
  }
  return Object.freeze({
    optionId,
    networkId: asset.networkId,
    chain,
    poolAsset: asset.native
      ? `${chain}.${poolSymbol}`
      : `${chain}.${poolSymbol}-${asset.address.toUpperCase()}`,
    symbol: asset.symbol,
    decimals: asset.decimals,
    native: asset.native,
    ...(asset.native ? {} : { tokenAddress: asset.address }),
    sourceKind: 'evm',
    destinationAssetForm: asset.native ? 'native' : 'issuer-native'
  })
}

export const THORCHAIN_ASSETS: readonly ThorchainAsset[] = Object.freeze([
  Object.freeze({
    optionId: 'rune-thorchain',
    networkId: 'thorchain-mainnet',
    chain: 'THOR',
    poolAsset: 'THOR.RUNE',
    symbol: 'RUNE',
    decimals: 8,
    native: true,
    protocolSettlement: true,
    memoShortCode: 'r',
    sourceKind: 'protocol-native',
    destinationAssetForm: 'native'
  }),
  Object.freeze({
    optionId: 'btc-bitcoin',
    networkId: 'bitcoin-taproot',
    chain: 'BTC',
    poolAsset: 'BTC.BTC',
    symbol: 'BTC',
    decimals: 8,
    native: true,
    sourceKind: 'bitcoin',
    destinationAssetForm: 'native'
  }),
  Object.freeze({
    optionId: 'bch-bitcoin-cash',
    networkId: 'bitcoin-cash-mainnet',
    chain: 'BCH',
    poolAsset: 'BCH.BCH',
    symbol: 'BCH',
    decimals: 8,
    native: true,
    sourceKind: 'utxo-product',
    destinationAssetForm: 'native'
  }),
  Object.freeze({
    optionId: 'doge-dogecoin',
    networkId: 'dogecoin-mainnet',
    chain: 'DOGE',
    poolAsset: 'DOGE.DOGE',
    symbol: 'DOGE',
    decimals: 8,
    native: true,
    sourceKind: 'utxo-product',
    destinationAssetForm: 'native'
  }),
  Object.freeze({
    optionId: 'ltc-litecoin',
    networkId: 'litecoin-mainnet',
    chain: 'LTC',
    poolAsset: 'LTC.LTC',
    symbol: 'LTC',
    decimals: 8,
    native: true,
    sourceKind: 'utxo-product',
    destinationAssetForm: 'native'
  }),
  Object.freeze({
    optionId: 'zec-unshielded-zcash',
    networkId: 'zcash-mainnet',
    chain: 'ZEC',
    poolAsset: 'ZEC.ZEC',
    symbol: 'ZEC',
    decimals: 8,
    native: true,
    sourceKind: 'zcash',
    destinationAssetForm: 'native'
  }),
  evmAsset('eth-ethereum', 'ETH'),
  evmAsset('usdt-ethereum', 'USDT'),
  evmAsset('usdc-ethereum', 'USDC'),
  evmAsset('dai-ethereum', 'DAI'),
  evmAsset('bnb-bsc', 'BNB'),
  evmAsset('usdt-bsc', 'USDT'),
  evmAsset('usdc-bsc', 'USDC'),
  evmAsset('eth-base', 'ETH'),
  evmAsset('usdc-base', 'USDC'),
  evmAsset('avax-avalanche', 'AVAX'),
  evmAsset('usdt-avalanche', 'USDT'),
  evmAsset('usdc-avalanche', 'USDC'),
  Object.freeze({
    optionId: 'sol-solana',
    networkId: 'solana',
    chain: 'SOL',
    poolAsset: 'SOL.SOL',
    symbol: 'SOL',
    decimals: 9,
    native: true,
    sourceKind: 'solana',
    destinationAssetForm: 'native'
  }),
  Object.freeze({
    optionId: 'trx-tron',
    networkId: 'tron-mainnet',
    chain: 'TRON',
    poolAsset: 'TRON.TRX',
    symbol: 'TRX',
    decimals: 6,
    native: true,
    sourceKind: 'tron',
    destinationAssetForm: 'native'
  }),
  Object.freeze({
    optionId: 'usdt-tron',
    networkId: 'tron-mainnet',
    chain: 'TRON',
    poolAsset: 'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T',
    symbol: 'USDT',
    decimals: 6,
    native: false,
    tokenAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    sourceKind: 'tron',
    destinationAssetForm: 'issuer-native'
  }),
  Object.freeze({
    optionId: 'xrp-xrp',
    networkId: 'xrp-mainnet',
    chain: 'XRP',
    poolAsset: 'XRP.XRP',
    symbol: 'XRP',
    decimals: 6,
    native: true,
    sourceKind: 'xrp',
    destinationAssetForm: 'native'
  })
])

const ASSET_BY_OPTION = new Map(
  THORCHAIN_ASSETS.map((asset) => [asset.optionId, asset])
)

export function getThorchainAsset(
  optionId: SwapAssetOptionId
): ThorchainAsset | undefined {
  return ASSET_BY_OPTION.get(optionId)
}

export function getThorchainEvmAsset(
  optionId: SwapAssetOptionId
): (ThorchainAsset & { readonly sourceKind: 'evm' }) | undefined {
  const asset = getThorchainAsset(optionId)
  return asset?.sourceKind === 'evm'
    ? (asset as ThorchainAsset & { readonly sourceKind: 'evm' })
    : undefined
}

export function getThorchainSolanaAsset(
  optionId: SwapAssetOptionId
): (ThorchainAsset & { readonly sourceKind: 'solana' }) | undefined {
  const asset = getThorchainAsset(optionId)
  return asset?.sourceKind === 'solana'
    ? (asset as ThorchainAsset & { readonly sourceKind: 'solana' })
    : undefined
}

export function getThorchainBitcoinAsset(
  optionId: SwapAssetOptionId
): (ThorchainAsset & { readonly sourceKind: 'bitcoin' }) | undefined {
  const asset = getThorchainAsset(optionId)
  return asset?.sourceKind === 'bitcoin'
    ? (asset as ThorchainAsset & { readonly sourceKind: 'bitcoin' })
    : undefined
}

export function getThorchainProductAsset(
  optionId: SwapAssetOptionId
):
  | (ThorchainAsset & {
      readonly sourceKind: 'utxo-product' | 'tron' | 'xrp' | 'zcash'
    })
  | undefined {
  const asset = getThorchainAsset(optionId)
  return asset && ['utxo-product', 'tron', 'xrp', 'zcash'].includes(asset.sourceKind)
    ? (asset as ThorchainAsset & {
        readonly sourceKind: 'utxo-product' | 'tron' | 'xrp' | 'zcash'
      })
    : undefined
}

export function getThorchainUnderlyingEvmAsset(
  asset: ThorchainAsset
): EthereumSwapAsset | undefined {
  return asset.sourceKind === 'evm'
    ? asset.underlyingEvmAsset ?? getEvmSwapAsset(asset.optionId)
    : undefined
}

export function thorchainPairKey(
  source: Pick<ThorchainAsset, 'optionId'>,
  destination: Pick<ThorchainAsset, 'optionId'>
): string {
  return `${source.optionId}->${destination.optionId}`
}

/**
 * THORChain memos use `:` as a field separator. Bitcoin Cash CashAddr's
 * optional human-readable `bitcoincash:` prefix is therefore omitted on the
 * protocol wire while ARX keeps the canonical prefixed address in Wallet UI.
 */
export function thorchainProtocolAddress(
  chain: ThorchainChain,
  address: string
): string {
  if (chain !== 'BCH') return address
  return address.toLowerCase().startsWith('bitcoincash:')
    ? address.slice('bitcoincash:'.length)
    : address
}

export function sameThorchainAddress(
  chain: ThorchainChain,
  left: string,
  right: string
): boolean {
  if (['ETH', 'ARB', 'BSC', 'BASE', 'AVAX'].includes(chain)) {
    return left.toLowerCase() === right.toLowerCase()
  }
  if (chain === 'BCH') {
    return (
      thorchainProtocolAddress(chain, left).toLowerCase() ===
      thorchainProtocolAddress(chain, right).toLowerCase()
    )
  }
  return left === right
}

export const THORCHAIN_EVM_SOURCE_PAIRS: ReadonlySet<string> = new Set(
  THORCHAIN_ASSETS.flatMap((source) =>
    source.sourceKind !== 'evm'
      ? []
      : THORCHAIN_ASSETS.flatMap((destination) =>
          source.networkId !== destination.networkId
            ? [thorchainPairKey(source, destination)]
            : []
        )
  )
)

export const THORCHAIN_EVM_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(
    THORCHAIN_ASSETS.filter((asset) => asset.sourceKind === 'evm').map(
      (asset) => asset.networkId
    )
  )

export const THORCHAIN_SUPPORTED_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(THORCHAIN_ASSETS.map((asset) => asset.networkId))

export const THORCHAIN_SOLANA_SOURCE_PAIRS: ReadonlySet<string> = new Set(
  THORCHAIN_ASSETS.flatMap((source) =>
    source.sourceKind !== 'solana'
      ? []
      : THORCHAIN_ASSETS.flatMap((destination) =>
          source.networkId !== destination.networkId
            ? [thorchainPairKey(source, destination)]
            : []
        )
  )
)

export const THORCHAIN_SOLANA_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(['solana'])

export const THORCHAIN_BITCOIN_SOURCE_PAIRS: ReadonlySet<string> = new Set(
  THORCHAIN_ASSETS.flatMap((source) =>
    source.sourceKind !== 'bitcoin'
      ? []
      : THORCHAIN_ASSETS.flatMap((destination) =>
          source.networkId !== destination.networkId
            ? [thorchainPairKey(source, destination)]
            : []
        )
  )
)

export const THORCHAIN_BITCOIN_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(['bitcoin-taproot'])

export const THORCHAIN_NATIVE_SOURCE_PAIRS: ReadonlySet<string> = new Set(
  THORCHAIN_ASSETS.flatMap((source) =>
    source.sourceKind !== 'protocol-native'
      ? []
      : THORCHAIN_ASSETS.flatMap((destination) =>
          source.networkId !== destination.networkId
            ? [thorchainPairKey(source, destination)]
            : []
        )
  )
)

export const THORCHAIN_NATIVE_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(['thorchain-mainnet'])

export const THORCHAIN_PRODUCT_SOURCE_PAIRS: ReadonlySet<string> = new Set(
  THORCHAIN_ASSETS.flatMap((source) =>
    !['utxo-product', 'tron', 'xrp', 'zcash'].includes(source.sourceKind)
      ? []
      : THORCHAIN_ASSETS.flatMap((destination) =>
          source.networkId !== destination.networkId
            ? [thorchainPairKey(source, destination)]
            : []
        )
  )
)

export const THORCHAIN_PRODUCT_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(
    THORCHAIN_ASSETS.filter((asset) =>
      ['utxo-product', 'tron', 'xrp', 'zcash'].includes(asset.sourceKind)
    ).map((asset) => asset.networkId)
  )

export function thorchainProfileAddress(
  profile: WalletPublicProfile,
  asset: ThorchainAsset
): string {
  if (asset.sourceKind === 'evm' || EVM_CHAIN_BY_NETWORK[asset.networkId as EvmWalletNetworkId]) {
    return profile.evmAddress
  }
  if (asset.chain === 'BTC') {
    return deriveBtcAddressFromXpub(
      profile.bitcoin.taproot,
      0,
      profile.bitcoin.taproot.receiveIndex
    )
  }
  if (asset.chain === 'SOL') return profile.solanaAddress
  throw new Error(`ARX cannot derive a ${asset.chain} address from this profile`)
}
