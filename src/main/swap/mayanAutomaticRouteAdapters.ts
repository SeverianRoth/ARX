import type { NetworkTransport } from '../network/transport'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { TransactionService } from '../wallet/transactions'
import { CompositeCrossChainRouteAdapter } from './compositeCrossChainRouteAdapter'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { createMayanAutomaticEvmRouteAdapters } from './mayanAutomaticEvmRouteAdapter'
import { createMayanAutomaticSolanaRouteAdapters } from './mayanAutomaticSolanaRouteAdapter'
import { createMayanAutomaticSuiRouteAdapters } from './mayanAutomaticSuiRouteAdapter'

/**
 * Combines the official Mayan EVM and Solana source builders behind the exact
 * protocol identity shown to the user. Platform implementation is not a
 * provider distinction.
 */
export function createMayanAutomaticRouteAdapters(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator,
  transactionService?: TransactionService
): readonly CrossChainRouteAdapter[] {
  const delegates = [
    ...createMayanAutomaticEvmRouteAdapters(
      transport,
      store,
      evmTransactions,
      transactionService
    ),
    ...createMayanAutomaticSolanaRouteAdapters(
      transport,
      store,
      transactionService
    ),
    ...createMayanAutomaticSuiRouteAdapters(
      transport,
      store,
      transactionService
    )
  ]
  return (['mayan-swift', 'mayan-mctp'] as const).map(
    (providerId) =>
      new CompositeCrossChainRouteAdapter(
        providerId,
        delegates.filter((delegate) => delegate.providerId === providerId)
      )
  )
}
