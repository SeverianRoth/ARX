import type { NetworkTransport } from '../network/transport'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  MAYACHAIN_EVM_SOURCE_NETWORKS,
  MAYACHAIN_EVM_SOURCE_PAIRS,
  MAYACHAIN_SUPPORTED_NETWORKS,
  getMayachainUnderlyingEvmAsset,
  resolveMayachainAsset,
  type MayachainAsset
} from './mayachainConfig'
import { MayachainRuntime } from './mayachainRuntime'
import { createMayachainSettlementTracker } from './mayachainSettlementTracker'
import { reconcileFreshThresholdQuote } from './thorchainValidation'
import {
  mayachainDurationEstimate,
  parseMayachainInputAmount,
  reconcileMayachainQuotes
} from './mayachainValidation'
import {
  adjustMayachainDestinationQuote,
  postProcessMayachainZcashDestination,
  resolveMayachainDestinationAddress
} from './mayachainZcashDestination'
import {
  ThorchainEvmRouteAdapter,
  type ThresholdEvmRouteConfiguration
} from './thorchainEvmRouteAdapter'
import type { SwapWalletAccess } from './swapWalletAccess'

function networkPairs(): ReadonlySet<string> {
  return new Set(
    [...MAYACHAIN_EVM_SOURCE_NETWORKS].flatMap((source) =>
      [...MAYACHAIN_SUPPORTED_NETWORKS].flatMap((destination) =>
        source === destination ? [] : [`${source}->${destination}`]
      )
    )
  )
}

export function createMayachainEvmRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore,
  evmTransactions: EvmTransactionCoordinator,
  runtime: MayachainRuntime,
  walletAccess: SwapWalletAccess
): ThorchainEvmRouteAdapter {
  const settlement = createMayachainSettlementTracker(transport, store, runtime)
  const resolveAsset: ThresholdEvmRouteConfiguration['resolveAsset'] = async (
    profile,
    optionId
  ) => {
    const [catalog, pools] = await Promise.all([
      optionId.startsWith('custom-')
        ? store.getAssetCatalog(profile.id)
        : Promise.resolve(undefined),
      runtime.availablePoolAssets()
    ])
    return resolveMayachainAsset(optionId, catalog, pools)
  }
  const configuration: ThresholdEvmRouteConfiguration = {
    providerId: 'mayachain',
    protocol: 'mayachain-swap',
    label: 'MayaChain',
    recoveryKind: 'mayachain-inbound',
    supportedPairs: MAYACHAIN_EVM_SOURCE_PAIRS,
    supportedNetworkIds: MAYACHAIN_SUPPORTED_NETWORKS,
    supportedNetworkPairs: networkPairs(),
    runtime,
    settlement,
    resolveAsset,
    async supportsResolvedPair(_profile, sourceAsset, destinationAsset) {
      return sourceAsset.networkId !== destinationAsset.networkId
    },
    async resolveDestinationAddress({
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
    async postProcessCompleted(profile, seed, completed) {
      return postProcessMayachainZcashDestination({
        settlement,
        walletAccess,
        profile,
        seed,
        completed
      })
    },
    getUnderlyingEvmAsset: getMayachainUnderlyingEvmAsset,
    async quote(input) {
      const sourceAsset = input.sourceAsset as MayachainAsset & {
        readonly sourceKind: 'evm'
      }
      const destinationAsset = input.destinationAsset as MayachainAsset
      const runtimeInput = {
        ...input,
        sourceAsset,
        destinationAsset,
        sourceAddress: input.refundAddress
      }
      return reconcileFreshThresholdQuote({
        readSnapshots: () => runtime.quote(runtimeInput),
        reconcile: (snapshots) =>
          reconcileMayachainQuotes({
            snapshots,
            ...input,
            sourceAsset,
            destinationAsset
          })
      })
    },
    parseInputAmount: parseMayachainInputAmount,
    durationEstimate: mayachainDurationEstimate
  }
  return new ThorchainEvmRouteAdapter(
    transport,
    store,
    evmTransactions,
    runtime,
    walletAccess,
    configuration
  )
}
