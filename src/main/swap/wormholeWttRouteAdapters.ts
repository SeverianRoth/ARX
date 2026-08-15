import type { NetworkTransport } from '../network/transport'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import { CompositeCrossChainRouteAdapter } from './compositeCrossChainRouteAdapter'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { WormholeWttEvmRouteAdapter } from './wormholeWttEvmRouteAdapter'
import { WormholeWttSolanaRouteAdapter } from './wormholeWttSolanaRouteAdapter'

/** One WTT provider identity with independently validated EVM/Solana sources. */
export function createWormholeWttRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator
): CrossChainRouteAdapter {
  return new CompositeCrossChainRouteAdapter('wormhole-wtt', [
    new WormholeWttEvmRouteAdapter(transport, store, evmTransactions),
    new WormholeWttSolanaRouteAdapter(transport, store)
  ])
}
