import { EndpointId } from '@layerzerolabs/lz-definitions'
import { contracts } from '@stargatefinance/stg-evm-sdk-v2/deployed'
import { getAddress, Interface, type InterfaceAbi } from 'ethers'

import type {
  EvmWalletNetworkId,
  SwapAssetOptionId,
  WalletNetworkId
} from '../../shared/wallet'
import type { EthereumSwapAsset } from './ethereumSwapConfig'
import { EVM_SWAP_ASSETS } from './evmSwapConfig'

export type StargateV2AssetGroup = 'native-eth' | 'usdc' | 'usdt'

interface StargateNetworkDefinition {
  readonly networkId: EvmWalletNetworkId
  readonly deploymentName: string
  readonly endpointId: number
}

export interface StargateV2Deployment {
  readonly group: StargateV2AssetGroup
  readonly networkId: StargateNetworkDefinition['networkId']
  readonly deploymentName: string
  readonly endpointId: number
  readonly poolAddress: string
  readonly tokenMessagingAddress: string
  readonly feeLibAddress: string
  readonly wrapperAddress: string
  readonly poolInterface: Interface
  readonly tokenMessagingInterface: Interface
  readonly wrapperInterface: Interface
}

const NETWORKS = Object.freeze({
  ethereum: Object.freeze({
    networkId: 'ethereum',
    deploymentName: 'ethereum-mainnet',
    endpointId: EndpointId.ETHEREUM_V2_MAINNET
  }),
  bsc: Object.freeze({
    networkId: 'bsc',
    deploymentName: 'bsc-mainnet',
    endpointId: EndpointId.BSC_V2_MAINNET
  }),
  base: Object.freeze({
    networkId: 'base',
    deploymentName: 'base-mainnet',
    endpointId: EndpointId.BASE_V2_MAINNET
  }),
  arbitrum: Object.freeze({
    networkId: 'arbitrum',
    deploymentName: 'arbitrum-mainnet',
    endpointId: EndpointId.ARBITRUM_V2_MAINNET
  }),
  polygon: Object.freeze({
    networkId: 'polygon',
    deploymentName: 'polygon-mainnet',
    endpointId: EndpointId.POLYGON_V2_MAINNET
  }),
  avalanche: Object.freeze({
    networkId: 'avalanche',
    deploymentName: 'avalanche-mainnet',
    endpointId: EndpointId.AVALANCHE_V2_MAINNET
  }),
  optimism: Object.freeze({
    networkId: 'optimism',
    deploymentName: 'optimism-mainnet',
    endpointId: EndpointId.OPTIMISM_V2_MAINNET
  })
} as const satisfies Partial<
  Record<EvmWalletNetworkId, StargateNetworkDefinition>
>)

const GROUP_CONTRACTS = Object.freeze({
  'native-eth': Object.freeze({
    pool: 'StargatePoolNative',
    feeLib: 'FeeLibV1ETH'
  }),
  usdc: Object.freeze({
    pool: 'StargatePoolUSDC',
    feeLib: 'FeeLibV1USDC'
  }),
  usdt: Object.freeze({
    pool: 'StargatePoolUSDT',
    feeLib: 'FeeLibV1USDT'
  })
} as const satisfies Record<
  StargateV2AssetGroup,
  { readonly pool: string; readonly feeLib: string }
>)

function upstreamContract(name: string): NonNullable<(typeof contracts)[string]> {
  const contract = contracts[name]
  if (!contract) throw new Error(`Stargate SDK omitted ${name}`)
  return contract
}

function upstreamAddress(name: string, deploymentName: string): string | undefined {
  const address = upstreamContract(name).addresses[deploymentName]
  return address ? getAddress(address) : undefined
}

function upstreamAbi(name: string, deploymentName: string): InterfaceAbi | undefined {
  return upstreamContract(name).abis[deploymentName]
}

function deploymentFor(
  network: StargateNetworkDefinition,
  group: StargateV2AssetGroup
): StargateV2Deployment | undefined {
  const names = GROUP_CONTRACTS[group]
  const poolAddress = upstreamAddress(names.pool, network.deploymentName)
  const tokenMessagingAddress = upstreamAddress(
    'TokenMessaging',
    network.deploymentName
  )
  const feeLibAddress = upstreamAddress(names.feeLib, network.deploymentName)
  const wrapperAddress = upstreamAddress('OFTWrapper', network.deploymentName)
  const poolAbi = upstreamAbi(names.pool, network.deploymentName)
  const tokenMessagingAbi = upstreamAbi(
    'TokenMessaging',
    network.deploymentName
  )
  const wrapperAbi = upstreamAbi('OFTWrapper', network.deploymentName)
  if (
    !poolAddress ||
    !tokenMessagingAddress ||
    !feeLibAddress ||
    !wrapperAddress ||
    !poolAbi ||
    !tokenMessagingAbi ||
    !wrapperAbi
  ) {
    return undefined
  }
  return Object.freeze({
    group,
    networkId: network.networkId,
    deploymentName: network.deploymentName,
    endpointId: network.endpointId,
    poolAddress,
    tokenMessagingAddress,
    feeLibAddress,
    wrapperAddress,
    poolInterface: new Interface(poolAbi),
    tokenMessagingInterface: new Interface(tokenMessagingAbi),
    wrapperInterface: new Interface(wrapperAbi)
  })
}

const deployments = new Map<string, StargateV2Deployment>()
for (const network of Object.values(NETWORKS)) {
  for (const group of Object.keys(GROUP_CONTRACTS) as StargateV2AssetGroup[]) {
    const deployment = deploymentFor(network, group)
    if (deployment) deployments.set(`${network.networkId}:${group}`, deployment)
  }
}

export const STARGATE_V2_DEPLOYMENTS: ReadonlyMap<
  string,
  StargateV2Deployment
> = deployments

export function stargateV2GroupForAsset(
  asset: EthereumSwapAsset
): StargateV2AssetGroup | undefined {
  if (asset.native && asset.symbol === 'ETH') return 'native-eth'
  if (!asset.native && asset.symbol === 'USDC') return 'usdc'
  if (!asset.native && asset.symbol === 'USDT') return 'usdt'
  return undefined
}

export function getStargateV2Deployment(
  asset: EthereumSwapAsset
): StargateV2Deployment | undefined {
  const group = stargateV2GroupForAsset(asset)
  return group
    ? STARGATE_V2_DEPLOYMENTS.get(`${asset.networkId}:${group}`)
    : undefined
}

export function getStargateV2DeploymentByNetwork(
  networkId: WalletNetworkId,
  group: StargateV2AssetGroup
): StargateV2Deployment | undefined {
  return STARGATE_V2_DEPLOYMENTS.get(`${networkId}:${group}`)
}

export function stargateV2PairKey(
  source: Pick<EthereumSwapAsset, 'optionId'>,
  destination: Pick<EthereumSwapAsset, 'optionId'>
): string {
  return `${source.optionId}->${destination.optionId}`
}

export const STARGATE_V2_ASSETS: readonly EthereumSwapAsset[] = Object.freeze(
  EVM_SWAP_ASSETS.filter(
    (asset) => getStargateV2Deployment(asset) !== undefined
  )
)

export const STARGATE_V2_PAIRS: ReadonlySet<string> = new Set(
  STARGATE_V2_ASSETS.flatMap((source) =>
    STARGATE_V2_ASSETS.flatMap((destination) =>
      source.networkId !== destination.networkId &&
      stargateV2GroupForAsset(source) === stargateV2GroupForAsset(destination)
        ? [stargateV2PairKey(source, destination)]
        : []
    )
  )
)

export const STARGATE_V2_NETWORKS: ReadonlySet<WalletNetworkId> = new Set(
  STARGATE_V2_ASSETS.map((asset) => asset.networkId)
)

export function getStargateV2Asset(
  optionId: SwapAssetOptionId
): EthereumSwapAsset | undefined {
  return STARGATE_V2_ASSETS.find((asset) => asset.optionId === optionId)
}
