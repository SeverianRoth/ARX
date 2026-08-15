import type { NetworkTransport } from '../network/transport'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { CircleCctpEvmRouteAdapter } from './circleCctpEvmRouteAdapter'
import { CircleCctpSolanaRouteAdapter } from './circleCctpSolanaRouteAdapter'
import { CompositeCrossChainRouteAdapter } from './compositeCrossChainRouteAdapter'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'

/** One Circle provider identity with platform-specific source builders. */
export function createCircleCctpRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore
): CrossChainRouteAdapter {
  return new CompositeCrossChainRouteAdapter('circle-cctp', [
    new CircleCctpEvmRouteAdapter(transport, store),
    new CircleCctpSolanaRouteAdapter(transport, store)
  ])
}
