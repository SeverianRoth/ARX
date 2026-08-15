import type { SwapAssetOptionId } from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  getMayachainUnderlyingEvmAsset,
  resolveMayachainAsset,
  sameMayachainAddress
} from './mayachainConfig'
import type { MayachainRuntime } from './mayachainRuntime'
import { formatMayachainOutput } from './mayachainValidation'
import {
  ThorchainSettlementTracker,
  type ThresholdSettlementContext
} from './thorchainSettlementTracker'

export function createMayachainSettlementTracker(
  transport: NetworkTransport,
  store: PublicStateStore,
  runtime: MayachainRuntime
): ThorchainSettlementTracker {
  const context: ThresholdSettlementContext = {
    providerId: 'mayachain',
    protocol: 'mayachain-swap',
    label: 'MayaChain',
    async resolveAsset(profileId: string, optionId: SwapAssetOptionId) {
      const [catalog, pools] = await Promise.all([
        optionId.startsWith('custom-')
          ? store.getAssetCatalog(profileId)
          : Promise.resolve(undefined),
        runtime.availablePoolAssets()
      ])
      return resolveMayachainAsset(optionId, catalog, pools)
    },
    getUnderlyingEvmAsset: getMayachainUnderlyingEvmAsset,
    sameAddress: sameMayachainAddress,
    formatOutput: formatMayachainOutput
  }
  return new ThorchainSettlementTracker(transport, store, runtime, context)
}
