import type { NetworkTransport } from '../network/transport'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import type { TransactionService } from '../wallet/transactions'
import { CompositeCrossChainRouteAdapter } from './compositeCrossChainRouteAdapter'
import type { CrossChainRouteAdapter } from './crossChainRouteCoordinator'
import { createMayachainBitcoinRouteAdapter } from './mayachainBitcoinRouteAdapter'
import { createMayachainEvmRouteAdapter } from './mayachainEvmRouteAdapter'
import { MayachainRuntime } from './mayachainRuntime'
import { MayachainZcashRouteAdapter } from './mayachainZcashRouteAdapter'
import { SwapWalletAccess } from './swapWalletAccess'
import {
  MAYACHAIN_NATIVE_SOURCE_PAIRS,
  MAYACHAIN_NATIVE_SOURCE_NETWORKS,
  MAYACHAIN_SUPPORTED_NETWORKS,
  resolveMayachainAsset,
  type MayachainAsset
} from './mayachainConfig'
import { createMayachainSettlementTracker } from './mayachainSettlementTracker'
import {
  mayachainDurationEstimate,
  reconcileMayachainQuotes
} from './mayachainValidation'
import {
  adjustMayachainDestinationQuote,
  postProcessMayachainZcashDestination,
  resolveMayachainDestinationAddress
} from './mayachainZcashDestination'
import { ThorMayaNativeRouteAdapter } from './thorMayaNativeRouteAdapter'
import { MAYACHAIN_NATIVE_NETWORK } from '../chains/thorMayaNative/config'
import { reconcileFreshThresholdQuote } from './thorchainValidation'

function nativeNetworkPairs(): ReadonlySet<string> {
  return new Set(
    [...MAYACHAIN_NATIVE_SOURCE_NETWORKS].flatMap((source) =>
      [...MAYACHAIN_SUPPORTED_NETWORKS].flatMap((destination) =>
        source === destination ? [] : [`${source}->${destination}`]
      )
    )
  )
}

export function createMayachainRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator,
  transactions?: TransactionService
): CrossChainRouteAdapter {
  const runtime = new MayachainRuntime(undefined, transport)
  const walletAccess = new SwapWalletAccess(transactions)
  const delegates: CrossChainRouteAdapter[] = [
    createMayachainBitcoinRouteAdapter(
      transport,
      store,
      runtime,
      walletAccess
    ),
    createMayachainEvmRouteAdapter(
      transport,
      store,
      evmTransactions,
      runtime,
      walletAccess
    )
  ]
  if (transactions) {
    const nativeSource = resolveMayachainAsset('cacao-mayachain')
    if (!nativeSource?.protocolSettlement) {
      throw new Error('MayaChain native CACAO asset configuration is missing')
    }
    const nativeSettlement = createMayachainSettlementTracker(
      transport,
      store,
      runtime
    )
    delegates.push(
      new MayachainZcashRouteAdapter(
        transport,
        store,
        runtime,
        walletAccess
      ),
      new ThorMayaNativeRouteAdapter(store, walletAccess, {
        providerId: 'mayachain',
        protocol: 'mayachain-swap',
        label: 'MayaChain',
        recoveryKind: 'mayachain-inbound',
        sourceAsset: nativeSource as typeof nativeSource & {
          readonly protocolSettlement: true
        },
        sourceWalletAssetId: 'cacao',
        nativeFeeAtomic: BigInt(
          MAYACHAIN_NATIVE_NETWORK.defaultNativeFeeAtomic
        ),
        depositGasLimit: BigInt(MAYACHAIN_NATIVE_NETWORK.depositGasLimit),
        supportedPairs: MAYACHAIN_NATIVE_SOURCE_PAIRS,
        supportedNetworkIds: MAYACHAIN_SUPPORTED_NETWORKS,
        supportedNetworkPairs: nativeNetworkPairs(),
        minimumDurationSeconds: 30,
        settlement: nativeSettlement,
        async resolveAsset(profile, optionId) {
          const [catalog, pools] = await Promise.all([
            optionId.startsWith('custom-')
              ? store.getAssetCatalog(profile.id)
              : Promise.resolve(undefined),
            runtime.availablePoolAssets()
          ])
          return resolveMayachainAsset(optionId, catalog, pools)
        },
        resolveDestinationAddress({
          profile,
          destinationAsset,
          keyMaterial
        }) {
          return resolveMayachainDestinationAddress({
            walletAccess,
            profile,
            destinationAsset: destinationAsset as MayachainAsset,
            keyMaterial
          })
        },
        adjustDestinationQuote(input) {
          return adjustMayachainDestinationQuote({
            ...input,
            destinationAsset: input.destinationAsset as MayachainAsset
          })
        },
        postProcessCompleted(profile, seed, completed) {
          return postProcessMayachainZcashDestination({
            settlement: nativeSettlement,
            walletAccess,
            profile,
            seed,
            completed
          })
        },
        async quote(input) {
          const sourceAsset = input.sourceAsset as MayachainAsset
          const destinationAsset = input.destinationAsset as MayachainAsset
          const runtimeInput = {
            sourceAsset,
            destinationAsset,
            amountThorAtomic: input.amountProtocolAtomic,
            destinationAddress: input.destinationAddress,
            refundAddress: input.refundAddress,
            sourceAddress: input.refundAddress,
            liquidityToleranceBasisPoints: input.liquidityToleranceBasisPoints
          }
          return reconcileFreshThresholdQuote({
            readSnapshots: () => runtime.quote(runtimeInput),
            reconcile: (snapshots) =>
              reconcileMayachainQuotes({
                snapshots,
                sourceAsset,
                destinationAsset,
                amountThorAtomic: input.amountProtocolAtomic,
                destinationAddress: input.destinationAddress,
                refundAddress: input.refundAddress
              })
          })
        },
        durationEstimate: mayachainDurationEstimate
      })
    )
  }
  return new CompositeCrossChainRouteAdapter('mayachain', delegates)
}
