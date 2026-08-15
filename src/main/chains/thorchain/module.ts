import type { ChainAdapterContext, ChainModule } from '../foundation/adapter'
import { ThorMayaNativeAdapter } from '../thorMayaNative/adapter'
import { THORCHAIN_NATIVE_NETWORK } from '../thorMayaNative/config'

export const chainModule: ChainModule = Object.freeze({
  descriptor: Object.freeze({
    chainId: THORCHAIN_NATIVE_NETWORK.chainId,
    displayName: THORCHAIN_NATIVE_NETWORK.displayName,
    networkIds: Object.freeze([THORCHAIN_NATIVE_NETWORK.networkId]),
    capabilities: Object.freeze({
      derivePublicAccount: true,
      validateAddress: true,
      refreshBalances: true,
      refreshHistory: true,
      getReceiveAddress: true,
      previewSend: true,
      previewSweep: false,
      broadcastPrepared: true
    })
  }),
  create(context: ChainAdapterContext) {
    return new ThorMayaNativeAdapter(context, THORCHAIN_NATIVE_NETWORK)
  }
})
