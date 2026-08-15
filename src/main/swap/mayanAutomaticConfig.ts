import { ZeroAddress } from 'ethers'
import type { ChainName } from '@mayanfinance/swap-sdk'

import type {
  EvmWalletNetworkId,
  SwapAssetOptionId,
  WalletAssetId,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { EvmTokenConfig } from '../wallet/evmNetworks'
import { SUI_COIN_TYPE } from '../chains/sui/constants'
import { EVM_SWAP_ASSETS } from './evmSwapConfig'
import type { EthereumSwapAsset } from './ethereumSwapConfig'
import {
  SOLANA_SWAP_ASSETS,
  type SolanaSwapAsset
} from './solanaSwapConfig'

export const MAYAN_MAINNET_EVM_NETWORKS = Object.freeze({
  ethereum: 'ethereum',
  bsc: 'bsc',
  base: 'base',
  arbitrum: 'arbitrum',
  polygon: 'polygon',
  avalanche: 'avalanche',
  optimism: 'optimism',
  hyperevm: 'hyperevm',
  monad: 'monad'
} as const satisfies Partial<Record<EvmWalletNetworkId, ChainName>>)

export type MayanAutomaticNetworkId =
  | keyof typeof MAYAN_MAINNET_EVM_NETWORKS
  | 'solana'
  | 'sui-mainnet'

export function isMayanAutomaticEvmNetworkId(
  value: string
): value is keyof typeof MAYAN_MAINNET_EVM_NETWORKS {
  return Object.prototype.hasOwnProperty.call(MAYAN_MAINNET_EVM_NETWORKS, value)
}

export interface MayanAutomaticAsset {
  readonly optionId: SwapAssetOptionId
  readonly networkId: MayanAutomaticNetworkId
  readonly chainName: ChainName
  readonly chainId: number
  readonly symbol: string
  readonly decimals: number
  readonly quoteToken: string
  readonly canonicalToken: string
  readonly native: boolean
  readonly standard: 'native' | 'erc20' | 'spl' | 'suicoin'
  readonly canonicality?: EvmTokenConfig['canonicality'] | 'issuer-native'
}

function evmCanonicality(
  asset: EthereumSwapAsset
): EvmTokenConfig['canonicality'] | undefined {
  if (asset.native) return undefined
  return EVM_NETWORKS[asset.networkId].tokens[
    asset.assetId as WalletAssetId
  ]?.canonicality
}

const evmAssets: readonly MayanAutomaticAsset[] = EVM_SWAP_ASSETS.flatMap(
  (asset) => {
    const chainName = MAYAN_MAINNET_EVM_NETWORKS[
      asset.networkId as keyof typeof MAYAN_MAINNET_EVM_NETWORKS
    ]
    if (!chainName) return []
    return [
      Object.freeze({
        optionId: asset.optionId,
        networkId: asset.networkId as keyof typeof MAYAN_MAINNET_EVM_NETWORKS,
        chainName,
        chainId: EVM_NETWORKS[asset.networkId].chainId,
        symbol: asset.symbol,
        decimals: asset.decimals,
        quoteToken: asset.native ? ZeroAddress : asset.address,
        canonicalToken: asset.native ? ZeroAddress : asset.address,
        native: asset.native,
        standard: asset.native ? ('native' as const) : ('erc20' as const),
        ...(evmCanonicality(asset)
          ? { canonicality: evmCanonicality(asset)! }
          : {})
      })
    ]
  }
)

const solanaAssets: readonly MayanAutomaticAsset[] = SOLANA_SWAP_ASSETS.map(
  (asset: SolanaSwapAsset) =>
    Object.freeze({
      optionId: asset.optionId,
      networkId: 'solana' as const,
      chainName: 'solana' as const,
      chainId: 1,
      symbol: asset.symbol,
      decimals: asset.decimals,
      quoteToken: asset.native ? ZeroAddress : asset.mint.toBase58(),
      canonicalToken: asset.mint.toBase58(),
      native: asset.native,
      standard: asset.native ? ('native' as const) : ('spl' as const),
      ...(asset.assetId === 'usdc'
        ? { canonicality: 'issuer-native' as const }
        : {})
    })
)

const suiAssets: readonly MayanAutomaticAsset[] = Object.freeze([
  Object.freeze({
    optionId: 'sui-sui' as const,
    networkId: 'sui-mainnet' as const,
    chainName: 'sui' as const,
    chainId: 1_999,
    symbol: 'SUI',
    decimals: 9,
    quoteToken: SUI_COIN_TYPE,
    canonicalToken: SUI_COIN_TYPE,
    native: true,
    standard: 'suicoin' as const
  })
])

export const MAYAN_AUTOMATIC_ASSETS: readonly MayanAutomaticAsset[] =
  Object.freeze([...evmAssets, ...solanaAssets, ...suiAssets])

export function getMayanAutomaticAsset(
  optionId: SwapAssetOptionId
): MayanAutomaticAsset | undefined {
  return MAYAN_AUTOMATIC_ASSETS.find((asset) => asset.optionId === optionId)
}

export function mayanAddressForProfile(
  profile: WalletPublicProfile,
  networkId: MayanAutomaticNetworkId
): string {
  if (networkId === 'solana') return profile.solanaAddress
  if (isMayanAutomaticEvmNetworkId(networkId)) return profile.evmAddress
  throw new Error('Sui addresses require the opaque wallet derivation boundary')
}

export function mayanPairKey(
  from: Pick<MayanAutomaticAsset, 'optionId'>,
  to: Pick<MayanAutomaticAsset, 'optionId'>
): string {
  return `${from.optionId}->${to.optionId}`
}

export function mayanCrossChainPairs(input: {
  readonly source: (asset: MayanAutomaticAsset) => boolean
  readonly destination?: (asset: MayanAutomaticAsset) => boolean
}): ReadonlySet<string> {
  const pairs = new Set<string>()
  for (const from of MAYAN_AUTOMATIC_ASSETS.filter(input.source)) {
    for (const to of MAYAN_AUTOMATIC_ASSETS.filter(
      input.destination ?? (() => true)
    )) {
      if (from.networkId !== to.networkId) pairs.add(mayanPairKey(from, to))
    }
  }
  return pairs
}

export function mayanNetworkSet(
  pairs: ReadonlySet<string>
): ReadonlySet<WalletNetworkId> {
  const optionNetwork = new Map(
    MAYAN_AUTOMATIC_ASSETS.map((asset) => [asset.optionId, asset.networkId])
  )
  const networks = new Set<WalletNetworkId>()
  for (const pair of pairs) {
    const [from, to] = pair.split('->') as [SwapAssetOptionId, SwapAssetOptionId]
    const fromNetwork = optionNetwork.get(from)
    const toNetwork = optionNetwork.get(to)
    if (fromNetwork) networks.add(fromNetwork)
    if (toNetwork) networks.add(toNetwork)
  }
  return networks
}
