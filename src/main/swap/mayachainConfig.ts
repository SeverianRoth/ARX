import type {
  EvmWalletNetworkId,
  SwapAssetOptionId,
  WalletNetworkId
} from '../../shared/wallet'
import type { WalletAssetCatalog } from '../../shared/assets'
import { resolveEvmSwapAsset } from './evmSwapConfig'
import type { EthereumSwapAsset } from './ethereumSwapConfig'
import type { ThorchainAsset } from './thorchainConfig'

export const MAYACHAIN_DECIMALS = 8
export const MAYACHAIN_QUOTE_TTL_SAFETY_SECONDS = 45
export const MAYACHAIN_MAX_NODE_HEIGHT_DRIFT = 3
export const MAYACHAIN_MAX_QUOTE_DIVERGENCE_BPS = 25
/** ZIP-317 estimate for a usual one-note shielded Maya deposit. */
export const MAYACHAIN_ZCASH_SOURCE_FEE_ESTIMATE_ATOMIC = 15_000n
/** Legacy recovery estimate for operations created before direct shielded payouts. */
export const MAYACHAIN_ZCASH_AUTO_SHIELD_FEE_ESTIMATE_ATOMIC = 15_000n

/** Maintained XChainJS defaults, operated independently by Maya and Liquify. */
export const MAYACHAIN_NODE_ENDPOINTS = Object.freeze([
  'https://mayanode.mayachain.info',
  'https://api-maya.liquify.com'
] as const)

export type MayachainAsset = ThorchainAsset

const EVM_CHAIN_BY_NETWORK: Readonly<
  Partial<Record<EvmWalletNetworkId, 'ETH' | 'ARB'>>
> = Object.freeze({
  ethereum: 'ETH',
  arbitrum: 'ARB'
})

function evmAsset(
  optionId: SwapAssetOptionId,
  poolAsset: string
): MayachainAsset {
  const underlying = resolveEvmSwapAsset(optionId)
  if (!underlying) {
    throw new Error(`MayaChain asset ${optionId} is not a configured EVM asset`)
  }
  const chain = EVM_CHAIN_BY_NETWORK[underlying.networkId]
  if (!chain) {
    throw new Error(`MayaChain has no admitted EVM chain for ${optionId}`)
  }
  return Object.freeze({
    optionId,
    networkId: underlying.networkId,
    chain,
    poolAsset,
    symbol: underlying.symbol,
    decimals: underlying.decimals,
    native: underlying.native,
    ...(underlying.native ? {} : { tokenAddress: underlying.address }),
    underlyingEvmAsset: underlying,
    sourceKind: 'evm',
    destinationAssetForm: underlying.native ? 'native' : 'issuer-native'
  })
}

/** Built-in ARX assets whose exact contracts currently have Available pools. */
export const MAYACHAIN_BUILTIN_ASSETS: readonly MayachainAsset[] = Object.freeze([
  Object.freeze({
    optionId: 'cacao-mayachain',
    networkId: 'mayachain-mainnet',
    chain: 'MAYA',
    poolAsset: 'MAYA.CACAO',
    symbol: 'CACAO',
    decimals: 10,
    native: true,
    protocolSettlement: true,
    memoShortCode: 'c',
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
  evmAsset('eth-ethereum', 'ETH.ETH'),
  evmAsset(
    'usdc-ethereum',
    'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'
  ),
  evmAsset(
    'usdt-ethereum',
    'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7'
  ),
  evmAsset('eth-arbitrum', 'ARB.ETH'),
  evmAsset(
    'usdc-arbitrum',
    'ARB.USDC-0XAF88D065E77C8CC2239327C5EDB3A432268E5831'
  ),
  evmAsset(
    'usdt-arbitrum',
    'ARB.USDT-0XFD086BC7CD5C481DCC9C85EBE478A1C0B69FCBB9'
  ),
  Object.freeze({
    optionId: 'zec-zcash',
    networkId: 'zcash-mainnet',
    chain: 'ZEC',
    poolAsset: 'ZEC.ZEC',
    symbol: 'ZEC',
    decimals: 8,
    native: true,
    sourceKind: 'zcash',
    destinationAssetForm: 'native'
  })
])

const BUILTIN_BY_OPTION = new Map(
  MAYACHAIN_BUILTIN_ASSETS.map((asset) => [asset.optionId, asset])
)

/** Official MAYANode native-asset memo abbreviations. */
const MAYACHAIN_SHORT_CODE_BY_POOL = Object.freeze({
  'ARB.ETH': 'a',
  'BTC.BTC': 'b',
  'ETH.ETH': 'e',
  'ZEC.ZEC': 'z'
} satisfies Readonly<Record<string, string>>)

export function mayachainAssetShortCode(
  poolAsset: string
): string | undefined {
  return MAYACHAIN_SHORT_CODE_BY_POOL[
    poolAsset.toUpperCase() as keyof typeof MAYACHAIN_SHORT_CODE_BY_POOL
  ]
}

function customEvmMayachainAsset(
  optionId: SwapAssetOptionId,
  catalog: WalletAssetCatalog,
  availablePoolAssets: ReadonlySet<string>
): MayachainAsset | undefined {
  const underlying = resolveEvmSwapAsset(optionId, catalog)
  if (!underlying || underlying.native) return undefined
  const chain = EVM_CHAIN_BY_NETWORK[underlying.networkId]
  if (!chain) return undefined
  const suffix = `-${underlying.address.toUpperCase()}`
  const matches = [...availablePoolAssets].filter(
    (poolAsset) =>
      poolAsset.toUpperCase().startsWith(`${chain}.`) &&
      poolAsset.toUpperCase().endsWith(suffix)
  )
  if (matches.length !== 1) return undefined
  return Object.freeze({
    optionId,
    networkId: underlying.networkId,
    chain,
    poolAsset: matches[0],
    symbol: underlying.symbol,
    decimals: underlying.decimals,
    native: false,
    tokenAddress: underlying.address,
    underlyingEvmAsset: underlying,
    sourceKind: 'evm',
    destinationAssetForm: 'issuer-native'
  })
}

export function resolveMayachainAsset(
  optionId: SwapAssetOptionId,
  catalog?: WalletAssetCatalog,
  availablePoolAssets?: ReadonlySet<string>
): MayachainAsset | undefined {
  const builtIn = BUILTIN_BY_OPTION.get(optionId)
  if (builtIn) {
    return builtIn.protocolSettlement ||
      !availablePoolAssets ||
      availablePoolAssets.has(builtIn.poolAsset.toUpperCase())
      ? builtIn
      : undefined
  }
  return catalog && availablePoolAssets
    ? customEvmMayachainAsset(optionId, catalog, availablePoolAssets)
    : undefined
}

export function getMayachainUnderlyingEvmAsset(
  asset: MayachainAsset
): EthereumSwapAsset | undefined {
  return asset.sourceKind === 'evm' ? asset.underlyingEvmAsset : undefined
}

export function mayachainPairKey(
  source: Pick<MayachainAsset, 'optionId'>,
  destination: Pick<MayachainAsset, 'optionId'>
): string {
  return `${source.optionId}->${destination.optionId}`
}

function sourcePairs(kind: MayachainAsset['sourceKind']): ReadonlySet<string> {
  return new Set(
    MAYACHAIN_BUILTIN_ASSETS.flatMap((source) =>
      source.sourceKind !== kind
        ? []
        : MAYACHAIN_BUILTIN_ASSETS.flatMap((destination) =>
            source.networkId !== destination.networkId &&
            // A Unified Zcash address does not fit Bitcoin's 80-byte memo.
            // Direct shielded ZEC is therefore admitted from ZEC and EVM
            // sources, while BTC -> ZEC requires a future MAYAName alias.
            !(kind === 'bitcoin' && destination.chain === 'ZEC')
              ? [mayachainPairKey(source, destination)]
              : []
          )
    )
  )
}

export const MAYACHAIN_EVM_SOURCE_PAIRS = sourcePairs('evm')
export const MAYACHAIN_BITCOIN_SOURCE_PAIRS = sourcePairs('bitcoin')
export const MAYACHAIN_ZCASH_SOURCE_PAIRS = sourcePairs('zcash')
export const MAYACHAIN_NATIVE_SOURCE_PAIRS = sourcePairs('protocol-native')

export const MAYACHAIN_SUPPORTED_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(MAYACHAIN_BUILTIN_ASSETS.map((asset) => asset.networkId))

export const MAYACHAIN_EVM_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(
    MAYACHAIN_BUILTIN_ASSETS.filter(
      (asset) => asset.sourceKind === 'evm'
    ).map((asset) => asset.networkId)
  )

export const MAYACHAIN_BITCOIN_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(['bitcoin-taproot'])

export const MAYACHAIN_ZCASH_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(['zcash-mainnet'])

export const MAYACHAIN_NATIVE_SOURCE_NETWORKS: ReadonlySet<WalletNetworkId> =
  new Set(['mayachain-mainnet'])

export function mayachainProtocolAddress(
  _chain: MayachainAsset['chain'],
  address: string
): string {
  return address
}

export function sameMayachainAddress(
  chain: MayachainAsset['chain'],
  left: string,
  right: string
): boolean {
  return ['ETH', 'ARB'].includes(chain)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}
