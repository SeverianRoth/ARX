import type { NetworkTransport } from '../network/transport'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  MAYACHAIN_BITCOIN_SOURCE_NETWORKS,
  MAYACHAIN_BITCOIN_SOURCE_PAIRS,
  MAYACHAIN_SUPPORTED_NETWORKS,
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
  ThorchainBitcoinRouteAdapter,
  type ThresholdBitcoinRouteConfiguration
} from './thorchainBitcoinRouteAdapter'
import type { SwapWalletAccess } from './swapWalletAccess'

function networkPairs(): ReadonlySet<string> {
  return new Set(
    [...MAYACHAIN_BITCOIN_SOURCE_NETWORKS].flatMap((source) =>
      [...MAYACHAIN_SUPPORTED_NETWORKS].flatMap((destination) =>
        source === destination || destination === 'zcash-mainnet'
          ? []
          : [`${source}->${destination}`]
      )
    )
  )
}

export function createMayachainBitcoinRouteAdapter(
  transport: NetworkTransport,
  store: PublicStateStore,
  runtime: MayachainRuntime,
  walletAccess: SwapWalletAccess
): ThorchainBitcoinRouteAdapter {
  const settlement = createMayachainSettlementTracker(transport, store, runtime)
  const resolveAsset: ThresholdBitcoinRouteConfiguration['resolveAsset'] =
    async (profile, optionId) => {
      const [catalog, pools] = await Promise.all([
        optionId.startsWith('custom-')
          ? store.getAssetCatalog(profile.id)
          : Promise.resolve(undefined),
        runtime.availablePoolAssets()
      ])
      return resolveMayachainAsset(optionId, catalog, pools)
    }
  const configuration: ThresholdBitcoinRouteConfiguration = {
    providerId: 'mayachain',
    protocol: 'mayachain-swap',
    label: 'MayaChain',
    recoveryKind: 'mayachain-inbound',
    supportedPairs: MAYACHAIN_BITCOIN_SOURCE_PAIRS,
    supportedNetworkIds: MAYACHAIN_SUPPORTED_NETWORKS,
    supportedNetworkPairs: networkPairs(),
    runtime,
    settlement,
    resolveAsset,
    async supportsResolvedPair(_profile, sourceAsset, destinationAsset) {
      return (
        sourceAsset.networkId !== destinationAsset.networkId &&
        destinationAsset.chain !== 'ZEC'
      )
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
    async quote({ refundAddress, ...input }) {
      const sourceAsset = input.sourceAsset as MayachainAsset & {
        readonly sourceKind: 'bitcoin'
      }
      const destinationAsset = input.destinationAsset as MayachainAsset
      const runtimeInput = {
        ...input,
        sourceAsset,
        destinationAsset,
        sourceAddress: refundAddress
      }
      return reconcileFreshThresholdQuote({
        readSnapshots: () => runtime.quote(runtimeInput),
        reconcile: (snapshots) =>
          reconcileMayachainQuotes({
            snapshots,
            ...input,
            sourceAsset,
            destinationAsset,
            refundAddress,
            affiliateBasisPoints: 0
          })
      })
    },
    parseInputAmount: parseMayachainInputAmount,
    durationEstimate: mayachainDurationEstimate
  }
  return new ThorchainBitcoinRouteAdapter(
    transport,
    store,
    runtime,
    walletAccess,
    configuration
  )
}
