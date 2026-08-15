import type { EvmWalletNetworkId } from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { BscPancakeAdapter } from './bscPancakeAdapter'
import { BSC_DIRECT_SWAP_RUNTIME } from './bscSwapService'
import {
  ETHEREUM_DIRECT_SWAP_RUNTIME,
  EthereumSwapService,
  type DirectEvmSwapRuntime
} from './ethereumSwapService'
import type { EthereumSwapVenueAdapter } from './ethereumSwapTypes'
import { EthereumUniswapAdapter } from './ethereumUniswapAdapter'
import { getEvmSwapAssetsForNetwork } from './evmSwapConfig'
import {
  PUBLIC_DIRECT_EVM_SWAP_NETWORK_IDS,
  PUBLIC_DIRECT_EVM_SWAP_RUNTIMES
} from './directEvmSwapRuntimes'
import { getPancakeSdkDeployment } from './pancakeSdkConfig'
import { getUniswapSdkDeployment } from './uniswapSdkConfig'

export const DIRECT_EVM_SWAP_NETWORK_IDS: readonly EvmWalletNetworkId[] =
  Object.freeze([
    'ethereum',
    'bsc',
    ...PUBLIC_DIRECT_EVM_SWAP_NETWORK_IDS.filter(
      (networkId) => networkId !== 'hyperevm' && networkId !== 'plasma'
    )
  ])

export function getDirectEvmSwapRuntime(
  networkId: EvmWalletNetworkId
): DirectEvmSwapRuntime {
  if (networkId === 'ethereum') return ETHEREUM_DIRECT_SWAP_RUNTIME
  if (networkId === 'bsc') return BSC_DIRECT_SWAP_RUNTIME
  const runtime = PUBLIC_DIRECT_EVM_SWAP_RUNTIMES[networkId]
  if (!runtime) {
    throw new Error(`No EVM transaction runtime is configured for ${networkId}`)
  }
  return runtime
}

function adaptersFor(
  networkId: EvmWalletNetworkId
): readonly EthereumSwapVenueAdapter[] {
  const assets = getEvmSwapAssetsForNetwork(networkId)
  const adapters: EthereumSwapVenueAdapter[] = []
  const uniswap = getUniswapSdkDeployment(networkId)
  if (uniswap) {
    adapters.push(new EthereumUniswapAdapter(uniswap, assets))
  }
  const pancake = getPancakeSdkDeployment(networkId)
  if (pancake) {
    adapters.push(new BscPancakeAdapter(pancake, assets))
  }
  if (adapters.length === 0) {
    throw new Error(`No admitted direct swap adapter for ${networkId}`)
  }
  return Object.freeze(adapters)
}

export function createDirectEvmSwapServices(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator
): ReadonlyMap<EvmWalletNetworkId, EthereumSwapService> {
  const services = new Map<EvmWalletNetworkId, EthereumSwapService>()
  for (const networkId of DIRECT_EVM_SWAP_NETWORK_IDS) {
    services.set(
      networkId,
      new EthereumSwapService(
        transport,
        store,
        adaptersFor(networkId),
        evmTransactions,
        undefined,
        getDirectEvmSwapRuntime(networkId)
      )
    )
  }
  return services
}
