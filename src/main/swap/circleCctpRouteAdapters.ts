import type { NetworkTransport } from '../network/transport'
import { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { CircleCctpEvmRouteAdapter } from './circleCctpEvmRouteAdapter'
import { CircleCctpSolanaRouteAdapter } from './circleCctpSolanaRouteAdapter'
import { CompositeCrossChainRouteAdapter } from './compositeCrossChainRouteAdapter'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'

/** One Circle provider identity with platform-specific source builders. */
export function createCircleCctpRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions = new EvmTransactionCoordinator()
): CrossChainRouteAdapter {
  return new CompositeCrossChainRouteAdapter('circle-cctp', [
    new CircleCctpEvmRouteAdapter(transport, store, evmTransactions),
    new CircleCctpSolanaRouteAdapter(transport, store)
  ])
}

