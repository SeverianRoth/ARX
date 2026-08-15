import { getAddress } from 'ethers'

import type {
  EvmWalletNetworkId,
  SwapAssetOptionId,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import {
  getWormholeAutomaticAsset,
  type WormholeAutomaticAsset
} from './wormholeAutomaticConfig'

export type ChainlinkCcipNetworkId =
  | Extract<
      EvmWalletNetworkId,
      | 'ethereum'
      | 'base'
      | 'arbitrum'
      | 'avalanche'
      | 'optimism'
      | 'polygon'
    >
  | 'solana'

export interface ChainlinkCcipNetworkConfig {
  readonly networkId: ChainlinkCcipNetworkId
  readonly family: 'evm' | 'solana'
  readonly ccipNetworkName: string
  readonly chainSelector: bigint
  readonly router: string
  readonly tokenAdminRegistry: string
}

/**
 * Official CCIP Directory mainnet snapshot, inspected 2026-08-04. Only
 * networks with an exact issuer-native USDC registration are admitted.
 */
export const CHAINLINK_CCIP_NETWORKS = Object.freeze({
  ethereum: Object.freeze({
    networkId: 'ethereum' as const,
    family: 'evm' as const,
    ccipNetworkName: 'ethereum-mainnet',
    chainSelector: 5_009_297_550_715_157_269n,
    router: getAddress('0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D'),
    tokenAdminRegistry: getAddress(
      '0xb22764f98dD05c789929716D677382Df22C05Cb6'
    )
  }),
  base: Object.freeze({
    networkId: 'base' as const,
    family: 'evm' as const,
    ccipNetworkName: 'ethereum-mainnet-base-1',
    chainSelector: 15_971_525_489_660_198_786n,
    router: getAddress('0x881e3A65B4d4a04dD529061dd0071cf975F58bCD'),
    tokenAdminRegistry: getAddress(
      '0x6f6C373d09C07425BaAE72317863d7F6bb731e37'
    )
  }),
  arbitrum: Object.freeze({
    networkId: 'arbitrum' as const,
    family: 'evm' as const,
    ccipNetworkName: 'ethereum-mainnet-arbitrum-1',
    chainSelector: 4_949_039_107_694_359_620n,
    router: getAddress('0x141fa059441E0ca23ce184B6A78bafD2A517DdE8'),
    tokenAdminRegistry: getAddress(
      '0x39AE1032cF4B334a1Ed41cdD0833bdD7c7E7751E'
    )
  }),
  avalanche: Object.freeze({
    networkId: 'avalanche' as const,
    family: 'evm' as const,
    ccipNetworkName: 'avalanche-mainnet',
    chainSelector: 6_433_500_567_565_415_381n,
    router: getAddress('0xF4c7E640EdA248ef95972845a62bdC74237805dB'),
    tokenAdminRegistry: getAddress(
      '0xc8df5D618c6a59Cc6A311E96a39450381001464F'
    )
  }),
  optimism: Object.freeze({
    networkId: 'optimism' as const,
    family: 'evm' as const,
    ccipNetworkName: 'ethereum-mainnet-optimism-1',
    chainSelector: 3_734_403_246_176_062_136n,
    router: getAddress('0x3206695CaE29952f4b0c22a169725a865bc8Ce0f'),
    tokenAdminRegistry: getAddress(
      '0x657c42abE4CD8aa731Aec322f871B5b90cf6274F'
    )
  }),
  polygon: Object.freeze({
    networkId: 'polygon' as const,
    family: 'evm' as const,
    ccipNetworkName: 'polygon-mainnet',
    chainSelector: 4_051_577_828_743_386_545n,
    router: getAddress('0x849c5ED5a80F5B408Dd4969b78c2C8fdf0565Bfe'),
    tokenAdminRegistry: getAddress(
      '0x00F027eA6D0fb03256A15E9182B2B9227A4931d8'
    )
  }),
  solana: Object.freeze({
    networkId: 'solana' as const,
    family: 'solana' as const,
    ccipNetworkName: 'solana-mainnet',
    chainSelector: 124_615_329_519_749_607n,
    router: 'Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C',
    // Solana implements the registry inside the Router program.
    tokenAdminRegistry: 'Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C'
  })
} as const satisfies Record<
  ChainlinkCcipNetworkId,
  ChainlinkCcipNetworkConfig
>)

const USDC_OPTION_BY_NETWORK = Object.freeze({
  ethereum: 'usdc-ethereum',
  base: 'usdc-base',
  arbitrum: 'usdc-arbitrum',
  avalanche: 'usdc-avalanche',
  optimism: 'usdc-optimism',
  polygon: 'usdc-polygon',
  solana: 'usdc-solana'
} as const satisfies Record<ChainlinkCcipNetworkId, SwapAssetOptionId>)

function exactUsdcAsset(
  networkId: ChainlinkCcipNetworkId
): WormholeAutomaticAsset {
  const asset = getWormholeAutomaticAsset(USDC_OPTION_BY_NETWORK[networkId])
  if (
    !asset ||
    asset.networkId !== networkId ||
    asset.symbol !== 'USDC' ||
    asset.native ||
    asset.canonicality !== 'issuer-native' ||
    asset.decimals !== 6
  ) {
    throw new Error(`CCIP has no exact issuer-native USDC asset on ${networkId}`)
  }
  return asset
}

export const CHAINLINK_CCIP_ASSETS: readonly WormholeAutomaticAsset[] =
  Object.freeze(
    (Object.keys(CHAINLINK_CCIP_NETWORKS) as ChainlinkCcipNetworkId[]).map(
      exactUsdcAsset
    )
  )

// Directed lanes proven through the complete ARX quote path on 2026-08-05.
// Token registration is not route admission: Base's current router/pool does
// not expose these lanes, Polygon has no reciprocal Solana pool config, and
// the Solana-source SDK path requires an existing token account during quote.
const ACTIVE_CCIP_EVM_MESH = Object.freeze([
  'ethereum',
  'arbitrum',
  'avalanche',
  'optimism',
  'polygon'
] as const satisfies readonly ChainlinkCcipNetworkId[])
const ACTIVE_CCIP_SOLANA_DESTINATIONS = Object.freeze([
  'ethereum',
  'arbitrum',
  'avalanche',
  'optimism'
] as const satisfies readonly ChainlinkCcipNetworkId[])

export const CHAINLINK_CCIP_PAIRS: ReadonlySet<string> = Object.freeze(
  new Set([
    ...ACTIVE_CCIP_EVM_MESH.flatMap((source) =>
      ACTIVE_CCIP_EVM_MESH.flatMap((destination) =>
        source === destination
          ? []
          : [
              `${USDC_OPTION_BY_NETWORK[source]}->${USDC_OPTION_BY_NETWORK[destination]}`
            ]
      )
    ),
    ...ACTIVE_CCIP_SOLANA_DESTINATIONS.map(
      (source) =>
        `${USDC_OPTION_BY_NETWORK[source]}->${USDC_OPTION_BY_NETWORK.solana}`
    )
  ])
)

export const CHAINLINK_CCIP_NETWORK_IDS: ReadonlySet<WalletNetworkId> =
  Object.freeze(
    new Set<WalletNetworkId>([
      ...ACTIVE_CCIP_EVM_MESH,
      ...ACTIVE_CCIP_SOLANA_DESTINATIONS,
      'solana'
    ])
  )

export function getChainlinkCcipAsset(
  optionId: SwapAssetOptionId
): WormholeAutomaticAsset | undefined {
  return CHAINLINK_CCIP_ASSETS.find((asset) => asset.optionId === optionId)
}

export function getChainlinkCcipNetwork(
  networkId: WalletNetworkId
): ChainlinkCcipNetworkConfig | undefined {
  return (CHAINLINK_CCIP_NETWORKS as Partial<
    Record<WalletNetworkId, ChainlinkCcipNetworkConfig>
  >)[networkId]
}

export function chainlinkCcipAddressForProfile(
  profile: WalletPublicProfile,
  networkId: ChainlinkCcipNetworkId
): string {
  return networkId === 'solana' ? profile.solanaAddress : profile.evmAddress
}

export function assertChainlinkCcipEvmNetwork(
  networkId: ChainlinkCcipNetworkId
): asserts networkId is Exclude<ChainlinkCcipNetworkId, 'solana'> {
  if (networkId === 'solana' || !(networkId in EVM_NETWORKS)) {
    throw new Error('CCIP source is not an admitted EVM network')
  }
}
