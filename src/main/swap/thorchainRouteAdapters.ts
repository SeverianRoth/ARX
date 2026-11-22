import type { NetworkTransport } from '../network/transport'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { TransactionService } from '../wallet/transactions'
import { CompositeCrossChainRouteAdapter } from './compositeCrossChainRouteAdapter'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { ThorchainBitcoinRouteAdapter } from './thorchainBitcoinRouteAdapter'
import { ThorchainEvmRouteAdapter } from './thorchainEvmRouteAdapter'
import { ThorchainRuntime } from './thorchainRuntime'
import { ThorchainSolanaRouteAdapter } from './thorchainSolanaRouteAdapter'
import { ThorchainProductRouteAdapter } from './thorchainProductRouteAdapter'
import { SwapWalletAccess } from './swapWalletAccess'
import {
  getThorchainAsset,
  THORCHAIN_NATIVE_SOURCE_PAIRS,
  THORCHAIN_NATIVE_SOURCE_NETWORKS,
  THORCHAIN_SUPPORTED_NETWORKS
} from './thorchainConfig'
import { ThorchainSettlementTracker } from './thorchainSettlementTracker'
import {
  reconcileFreshThresholdQuote,
  reconcileThorchainQuotes,
  thorchainDurationEstimate
} from './thorchainValidation'
import { ThorMayaNativeRouteAdapter } from './thorMayaNativeRouteAdapter'
import { THORCHAIN_NATIVE_NETWORK } from '../chains/thorMayaNative/config'

function nativeNetworkPairs(): ReadonlySet<string> {
  return new Set(
    [...THORCHAIN_NATIVE_SOURCE_NETWORKS].flatMap((source) =>
      [...THORCHAIN_SUPPORTED_NETWORKS].flatMap((destination) =>
        source === destination ? [] : [`${source}->${destination}`]
      )
    )
  )
}

export function createThorchainRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator,
  transactions?: TransactionService
): CrossChainRouteAdapter {
  const runtime = new ThorchainRuntime(undefined, transport)
  const walletAccess = new SwapWalletAccess(transactions)
  const delegates: CrossChainRouteAdapter[] = [
    new ThorchainBitcoinRouteAdapter(transport, store, runtime, walletAccess),
    new ThorchainEvmRouteAdapter(
      transport,
      store,
      evmTransactions,
      runtime,
      walletAccess
    ),
    new ThorchainSolanaRouteAdapter(transport, store, runtime, walletAccess)
  ]
  if (transactions) {
    const nativeSource = getThorchainAsset('rune-thorchain')
    if (!nativeSource?.protocolSettlement) {
      throw new Error('THORChain native RUNE asset configuration is missing')
    }
    delegates.push(
      new ThorchainProductRouteAdapter(
        transport,
        store,
        runtime,
        walletAccess
      ),
      new ThorMayaNativeRouteAdapter(store, walletAccess, {
        providerId: 'thorchain',
        protocol: 'thorchain-swap',
        label: 'THORChain',
        recoveryKind: 'thorchain-inbound',
        sourceAsset: nativeSource as typeof nativeSource & {
          readonly protocolSettlement: true
        },
        sourceWalletAssetId: 'rune',
        nativeFeeAtomic: BigInt(
          THORCHAIN_NATIVE_NETWORK.defaultNativeFeeAtomic
        ),
        depositGasLimit: BigInt(THORCHAIN_NATIVE_NETWORK.depositGasLimit),
        supportedPairs: THORCHAIN_NATIVE_SOURCE_PAIRS,
        supportedNetworkIds: THORCHAIN_SUPPORTED_NETWORKS,
        supportedNetworkPairs: nativeNetworkPairs(),
        minimumDurationSeconds: 30,
        settlement: new ThorchainSettlementTracker(
          transport,
          store,
          runtime
        ),
        async resolveAsset(_profile, optionId) {
          return getThorchainAsset(optionId)
        },
        async resolveDestinationAddress({
          profile,
          destinationAsset,
          keyMaterial
        }) {
          return walletAccess.thorchainAddress(
            profile,
            destinationAsset.networkId,
            keyMaterial
          )
        },
        async quote(input) {
          const runtimeInput = {
            sourceAsset: input.sourceAsset,
            destinationAsset: input.destinationAsset,
            amountThorAtomic: input.amountProtocolAtomic,
            destinationAddress: input.destinationAddress,
            refundAddress: input.refundAddress,
            liquidityToleranceBasisPoints: input.liquidityToleranceBasisPoints
          }
          return reconcileFreshThresholdQuote({
            readSnapshots: () => runtime.quote(runtimeInput),
            reconcile: (snapshots) =>
              reconcileThorchainQuotes({
                snapshots,
                sourceAsset: input.sourceAsset,
                destinationAsset: input.destinationAsset,
                amountThorAtomic: input.amountProtocolAtomic,
                destinationAddress: input.destinationAddress,
                refundAddress: input.refundAddress
              })
          })
        },
        durationEstimate: thorchainDurationEstimate
      })
    )
  }
  return new CompositeCrossChainRouteAdapter('thorchain', delegates)
}
