import type { NetworkTransport } from '../network/transport'
import { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  getBlockRazorPendingNonce,
  isBlockRazorTransactionKnown,
  submitBlockRazorRawTransaction,
  withBlockRazorProvider
} from './blockRazor'
import { BscPancakeAdapter } from './bscPancakeAdapter'
import { BSC_SWAP_DEPLOYMENT, getBscSwapAsset } from './bscSwapConfig'
import {
  EthereumSwapService,
  type DirectEvmSwapRuntime
} from './ethereumSwapService'

export const BSC_DIRECT_SWAP_RUNTIME: DirectEvmSwapRuntime = Object.freeze({
  networkId: 'bsc',
  chainId: BSC_SWAP_DEPLOYMENT.chainId,
  network: EVM_NETWORKS.bsc,
  nativeSymbol: 'BNB',
  displayName: 'BNB Smart Chain',
  defaultProviderId: 'pancakeswap',
  quoteTtlMs: BSC_SWAP_DEPLOYMENT.quoteTtlMs,
  transactionDeadlineSeconds: BSC_SWAP_DEPLOYMENT.transactionDeadlineSeconds,
  getAsset: getBscSwapAsset,
  executionProtection: Object.freeze({
    mode: 'blockrazor-fullprivacy',
    label: 'BlockRazor full privacy · relay fallback undocumented',
    failClosed: false
  }),
  durationFallback: { minimum: 2, maximum: 8 },
  minimumBlockSeconds: 1,
  maximumBlockSeconds: 5,
  transactionEnvelope: 'legacy',
  withPrivateProvider: withBlockRazorProvider,
  getPendingNonce: getBlockRazorPendingNonce,
  submitRawTransaction: submitBlockRazorRawTransaction,
  isTransactionKnown: isBlockRazorTransactionKnown
})

export class BscSwapService extends EthereumSwapService {
  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    evmTransactions = new EvmTransactionCoordinator()
  ) {
    super(
      transport,
      store,
      [new BscPancakeAdapter()],
      evmTransactions,
      undefined,
      BSC_DIRECT_SWAP_RUNTIME
    )
  }
}
