import type { Chain } from '@wormhole-foundation/sdk-connect'
import { ZeroAddress } from 'ethers'

import type {
  SwapAssetOptionId,
  WalletAssetId,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import { EVM_SWAP_ASSETS } from './evmSwapConfig'
import { SOLANA_SWAP_ASSETS } from './solanaSwapConfig'

export const WORMHOLE_MAINNET_CHAINS = Object.freeze({
  ethereum: 'Ethereum',
  bsc: 'Bsc',
  base: 'Base',
  arbitrum: 'Arbitrum',
  polygon: 'Polygon',
  avalanche: 'Avalanche',
  optimism: 'Optimism',
  hyperevm: 'HyperEVM',
  plasma: 'Plasma',
  monad: 'Monad',
  solana: 'Solana'
} as const satisfies Partial<Record<WalletNetworkId, Chain>>)

export type WormholeAutomaticNetworkId =
  keyof typeof WORMHOLE_MAINNET_CHAINS

export interface WormholeAutomaticAsset {
  readonly optionId: SwapAssetOptionId
  readonly networkId: WormholeAutomaticNetworkId
  readonly chain: Chain
  readonly symbol: string
  readonly decimals: number
  /** `native` is the Wormhole SDK native-token sentinel. */
  readonly token: string
  readonly native: boolean
  readonly canonicality?:
    | 'issuer-native'
    | 'canonical-bridge'
    | 'third-party-bridge'
}

const evmAssets: readonly WormholeAutomaticAsset[] = EVM_SWAP_ASSETS.flatMap(
  (asset) => {
    const chain = WORMHOLE_MAINNET_CHAINS[asset.networkId]
    if (!chain) return []
    const token = EVM_NETWORKS[asset.networkId].tokens[
      asset.assetId as WalletAssetId
    ]
    return [
      Object.freeze({
        optionId: asset.optionId,
        networkId: asset.networkId as WormholeAutomaticNetworkId,
        chain,
        symbol: asset.symbol,
        decimals: asset.decimals,
        token: asset.native ? 'native' : asset.address,
        native: asset.native,
        ...(token ? { canonicality: token.canonicality } : {})
      })
    ]
  }
)

const solanaAssets: readonly WormholeAutomaticAsset[] = SOLANA_SWAP_ASSETS.map(
  (asset) =>
    Object.freeze({
      optionId: asset.optionId,
      networkId: 'solana' as const,
      chain: 'Solana' as const,
      symbol: asset.symbol,
      decimals: asset.decimals,
      token: asset.native ? 'native' : asset.mint.toBase58(),
      native: asset.native,
      ...(asset.optionId === 'usdc-solana'
        ? { canonicality: 'issuer-native' as const }
        : asset.optionId === 'usdt-solana'
          ? { canonicality: 'issuer-native' as const }
          : {})
    })
)

export const WORMHOLE_AUTOMATIC_ASSETS: readonly WormholeAutomaticAsset[] =
  Object.freeze([...evmAssets, ...solanaAssets])

export function getWormholeAutomaticAsset(
  optionId: SwapAssetOptionId
): WormholeAutomaticAsset | undefined {
  return WORMHOLE_AUTOMATIC_ASSETS.find((asset) => asset.optionId === optionId)
}

export function wormholeAddressForProfile(
  profile: WalletPublicProfile,
  networkId: WormholeAutomaticNetworkId
): string {
  return networkId === 'solana' ? profile.solanaAddress : profile.evmAddress
}

export function wormholePairKey(
  from: Pick<WormholeAutomaticAsset, 'optionId'>,
  to: Pick<WormholeAutomaticAsset, 'optionId'>
): string {
  return `${from.optionId}->${to.optionId}`
}

export function wormholeCrossChainPairs(input: {
  readonly source?: (asset: WormholeAutomaticAsset) => boolean
  readonly destination?: (asset: WormholeAutomaticAsset) => boolean
  readonly pair?: (
    source: WormholeAutomaticAsset,
    destination: WormholeAutomaticAsset
  ) => boolean
} = {}): ReadonlySet<string> {
  const sourceFilter = input.source ?? (() => true)
  const destinationFilter = input.destination ?? (() => true)
  const pairFilter = input.pair ?? (() => true)
  const pairs = new Set<string>()
  for (const source of WORMHOLE_AUTOMATIC_ASSETS.filter(sourceFilter)) {
    for (const destination of WORMHOLE_AUTOMATIC_ASSETS.filter(
      destinationFilter
    )) {
      if (
        source.networkId !== destination.networkId &&
        pairFilter(source, destination)
      ) {
        pairs.add(wormholePairKey(source, destination))
      }
    }
  }
  return pairs
}

/**
 * Token Bridge is origin-preserving: a token that is not native to the
 * destination is delivered as its Wormhole-wrapped representation. ARX's
 * built-in asset identities currently describe issuer-native, canonical, or
 * explicitly named third-party assets; none describes a Wormhole-wrapped
 * representation. Keep WTT dormant until an exact source -> delivered-token
 * pair is added to both the wallet asset registry and this reviewed allowlist.
 *
 * This is deliberately not inferred from matching symbols. The official SDK's
 * `supportedDestinationTokens` remains the quote-time authority as a second
 * check once an exact pair is admitted here.
 */
export const WORMHOLE_WTT_EXACT_PAIR_KEYS: readonly string[] = Object.freeze([])

export function wormholeWttExactPairs(input: {
  readonly source?: (asset: WormholeAutomaticAsset) => boolean
  readonly destination?: (asset: WormholeAutomaticAsset) => boolean
  readonly pair?: (
    source: WormholeAutomaticAsset,
    destination: WormholeAutomaticAsset
  ) => boolean
} = {}): ReadonlySet<string> {
  const structurallyEligible = wormholeCrossChainPairs(input)
  return new Set(
    WORMHOLE_WTT_EXACT_PAIR_KEYS.filter((pair) =>
      structurallyEligible.has(pair)
    )
  )
}

export function wormholeNetworkSet(
  pairs: ReadonlySet<string>
): ReadonlySet<WalletNetworkId> {
  const byOption = new Map(
    WORMHOLE_AUTOMATIC_ASSETS.map((asset) => [asset.optionId, asset.networkId])
  )
  const networks = new Set<WalletNetworkId>()
  for (const pair of pairs) {
    const [from, to] = pair.split('->') as [SwapAssetOptionId, SwapAssetOptionId]
    const fromNetwork = byOption.get(from)
    const toNetwork = byOption.get(to)
    if (fromNetwork) networks.add(fromNetwork)
    if (toNetwork) networks.add(toNetwork)
  }
  return networks
}

export function isWormholeAutomaticEvmNetwork(
  networkId: WormholeAutomaticNetworkId
): networkId is Exclude<WormholeAutomaticNetworkId, 'solana'> {
  return networkId !== 'solana'
}

export function wormholeTokenAddressForValidation(
  asset: WormholeAutomaticAsset
): string {
  return asset.native ? ZeroAddress : asset.token
}
