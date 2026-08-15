import {
  DEPLOYER_ADDRESSES as PANCAKE_V3_DEPLOYERS,
  FACTORY_ADDRESSES as PANCAKE_V3_FACTORIES
} from '@pancakeswap/v3-sdk'
import { getAddress } from 'ethers'

import type { EvmWalletNetworkId } from '../../shared/wallet'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import { BSC_SWAP_DEPLOYMENT } from './bscSwapConfig'
import type { PinnedEthereumContract } from './ethereumSwapConfig'
import { getEvmSwapAssetsForNetwork } from './evmSwapConfig'

export type PancakeNetworkId = Extract<
  EvmWalletNetworkId,
  'ethereum' | 'bsc' | 'base' | 'arbitrum' | 'monad'
>

export interface PancakeSdkDeployment {
  readonly id: string
  readonly networkId: PancakeNetworkId
  readonly chainId: number
  readonly wrappedNative: string
  readonly v3Factory: PinnedEthereumContract
  readonly v3Deployer: PinnedEthereumContract
  readonly v3Router: PinnedEthereumContract
  readonly v3QuoterV2: PinnedEthereumContract
  readonly v3FeeTiers: readonly [100, 500, 2_500, 10_000]
  readonly quoteTtlMs: number
  readonly transactionDeadlineSeconds: number
  readonly references: {
    readonly v3Sdk: '3.10.0'
    readonly smartRouter: '7.6.0-address-and-abi-port'
  }
}

const SMART_ROUTER_BY_CHAIN = Object.freeze({
  1: '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4',
  56: '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4',
  143: '0x21114915Ac6d5A2e156931e20B20b038dEd0Be7C',
  8453: '0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86',
  42161: '0x32226588378236Fd0c7c4053999F88aC0e5cAc77'
} as const)

const V3_QUOTER = getAddress(
  '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997'
)
const NETWORKS: readonly PancakeNetworkId[] = Object.freeze([
  'ethereum',
  'bsc',
  'base',
  'arbitrum',
  'monad'
])

function officialContract(
  address: string,
  source: string,
  runtimeCodeHash?: string
): PinnedEthereumContract {
  return Object.freeze({
    address: getAddress(address.toLowerCase()),
    source,
    ...(runtimeCodeHash ? { runtimeCodeHash } : {})
  })
}

function deployment(networkId: PancakeNetworkId): PancakeSdkDeployment {
  const chainId = EVM_NETWORKS[networkId].chainId
  const v3Deployer = (
    PANCAKE_V3_DEPLOYERS as Record<number, string | undefined>
  )[chainId]
  if (!v3Deployer) {
    throw new Error(
      `The official PancakeSwap SDK has no ${networkId} V3 deployer deployment`
    )
  }
  if (networkId === 'bsc') {
    return Object.freeze({
      id: BSC_SWAP_DEPLOYMENT.id,
      networkId,
      chainId: BSC_SWAP_DEPLOYMENT.chainId,
      wrappedNative: BSC_SWAP_DEPLOYMENT.wrappedNative,
      v3Factory: BSC_SWAP_DEPLOYMENT.v3Factory,
      v3Deployer: officialContract(
        v3Deployer,
        '@pancakeswap/v3-sdk deployer deployment map'
      ),
      v3Router: BSC_SWAP_DEPLOYMENT.v3Router,
      v3QuoterV2: BSC_SWAP_DEPLOYMENT.v3QuoterV2,
      v3FeeTiers: BSC_SWAP_DEPLOYMENT.v3FeeTiers,
      quoteTtlMs: BSC_SWAP_DEPLOYMENT.quoteTtlMs,
      transactionDeadlineSeconds:
        BSC_SWAP_DEPLOYMENT.transactionDeadlineSeconds,
      references: Object.freeze({
        v3Sdk: '3.10.0' as const,
        smartRouter: '7.6.0-address-and-abi-port' as const
      })
    })
  }
  const v3Factory = (
    PANCAKE_V3_FACTORIES as Record<number, string | undefined>
  )[chainId]
  const v3Router = SMART_ROUTER_BY_CHAIN[
    chainId as keyof typeof SMART_ROUTER_BY_CHAIN
  ]
  if (!v3Factory || !v3Router) {
    throw new Error(
      `The official PancakeSwap SDK has no complete ${networkId} V3 deployment`
    )
  }
  const native = getEvmSwapAssetsForNetwork(networkId).find(
    (asset) => asset.native
  )
  if (!native) throw new Error(`No native swap asset for ${networkId}`)
  return Object.freeze({
    id: `${networkId}-pancakeswap-sdk-v3`,
    networkId,
    chainId,
    wrappedNative: native.address,
    v3Factory: officialContract(
      v3Factory,
      '@pancakeswap/v3-sdk factory deployment map'
    ),
    v3Deployer: officialContract(
      v3Deployer,
      '@pancakeswap/v3-sdk deployer deployment map'
    ),
    v3Router: officialContract(
      v3Router,
      'PancakeSwap Smart Router official deployment map'
    ),
    v3QuoterV2: officialContract(
      V3_QUOTER,
      'PancakeSwap V3 QuoterV2 official deployment map'
    ),
    v3FeeTiers: Object.freeze([100, 500, 2_500, 10_000] as const),
    quoteTtlMs: 60_000,
    transactionDeadlineSeconds: 120,
    references: Object.freeze({
      v3Sdk: '3.10.0' as const,
      smartRouter: '7.6.0-address-and-abi-port' as const
    })
  })
}

export const PANCAKE_SDK_DEPLOYMENTS: Readonly<
  Record<PancakeNetworkId, PancakeSdkDeployment>
> = Object.freeze(
  Object.fromEntries(
    NETWORKS.map((networkId) => [networkId, deployment(networkId)])
  ) as Record<PancakeNetworkId, PancakeSdkDeployment>
)

export function getPancakeSdkDeployment(
  networkId: EvmWalletNetworkId
): PancakeSdkDeployment | undefined {
  return PANCAKE_SDK_DEPLOYMENTS[networkId as PancakeNetworkId]
}
