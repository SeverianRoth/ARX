import type { NetworkTransport } from '../network/transport'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { ChainlinkCcipEvmRouteAdapter } from './chainlinkCcipEvmRouteAdapter'
import { ChainlinkCcipSolanaRouteAdapter } from './chainlinkCcipSolanaRouteAdapter'
import { CompositeCrossChainRouteAdapter } from './compositeCrossChainRouteAdapter'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'

export function createChainlinkCcipRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator
): CrossChainRouteAdapter {
  return new CompositeCrossChainRouteAdapter('chainlink-ccip', [
    new ChainlinkCcipEvmRouteAdapter(transport, store, evmTransactions),
    new ChainlinkCcipSolanaRouteAdapter(transport, store)
  ])
}
