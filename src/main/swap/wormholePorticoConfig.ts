import { contracts, type Chain } from '@wormhole-foundation/sdk-base'
import { getAddress } from 'ethers'

import type {
  CrossChainSwapProtocolId,
  CrossChainSwapProviderId
} from '../../shared/wallet'
import {
  isWormholeAutomaticEvmNetwork,
  wormholeCrossChainPairs,
  wormholeNetworkSet,
  type WormholeAutomaticAsset
} from './wormholeAutomaticConfig'

export type WormholePorticoGroup = 'eth' | 'usdt'

const PORTICO_CHAINS: ReadonlySet<Chain> = new Set<Chain>(
  contracts.porticoContractChains.get('Mainnet') ?? []
)

export function wormholePorticoGroupForAsset(
  asset: WormholeAutomaticAsset
): WormholePorticoGroup | undefined {
  if (
    !isWormholeAutomaticEvmNetwork(asset.networkId) ||
    !PORTICO_CHAINS.has(asset.chain)
  ) {
    return undefined
  }
  if (asset.native && asset.symbol === 'ETH') return 'eth'
  if (!asset.native && asset.symbol === 'USDT') return 'usdt'
  return undefined
}

export function wormholePorticoProviderId(
  group: WormholePorticoGroup
): Extract<
  CrossChainSwapProviderId,
  'wormhole-eth-bridge' | 'wormhole-usdt-bridge'
> {
  return group === 'eth'
    ? 'wormhole-eth-bridge'
    : 'wormhole-usdt-bridge'
}

export function wormholePorticoProtocolId(
  group: WormholePorticoGroup
): Extract<
  CrossChainSwapProtocolId,
  'wormhole-eth-bridge' | 'wormhole-usdt-bridge'
> {
  return group === 'eth'
    ? 'wormhole-eth-bridge'
    : 'wormhole-usdt-bridge'
}

export function wormholePorticoLabel(group: WormholePorticoGroup): string {
  return group === 'eth' ? 'Wormhole ETH Bridge' : 'Wormhole USDT Bridge'
}

export function wormholePorticoAddress(
  chain: Chain,
  group: WormholePorticoGroup
): string {
  const deployment = contracts.portico.get('Mainnet', chain)
  if (!deployment?.porticoUniswap) {
    throw new Error(`Wormhole Portico is not deployed on ${chain}`)
  }
  const address =
    group === 'usdt'
      ? deployment.porticoPancakeSwap ?? deployment.porticoUniswap
      : deployment.porticoUniswap
  return getAddress(address)
}

export function wormholePorticoPairs(group: WormholePorticoGroup): {
  readonly pairs: ReadonlySet<string>
  readonly networks: ReturnType<typeof wormholeNetworkSet>
} {
  const pairs = wormholeCrossChainPairs({
    source: (asset) => wormholePorticoGroupForAsset(asset) === group,
    destination: (asset) => wormholePorticoGroupForAsset(asset) === group,
    pair: (source, destination) =>
      wormholePorticoGroupForAsset(source) === group &&
      wormholePorticoGroupForAsset(destination) === group
  })
  return { pairs, networks: wormholeNetworkSet(pairs) }
}
