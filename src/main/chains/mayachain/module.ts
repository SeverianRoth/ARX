import type { ChainAdapterContext, ChainModule } from '../foundation/adapter'
import { ThorMayaNativeAdapter } from '../thorMayaNative/adapter'
import { MAYACHAIN_NATIVE_NETWORK } from '../thorMayaNative/config'

export const chainModule: ChainModule = Object.freeze({
  descriptor: Object.freeze({
    chainId: MAYACHAIN_NATIVE_NETWORK.chainId,
    displayName: MAYACHAIN_NATIVE_NETWORK.displayName,
    networkIds: Object.freeze([MAYACHAIN_NATIVE_NETWORK.networkId]),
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
    return new ThorMayaNativeAdapter(context, MAYACHAIN_NATIVE_NETWORK)
  }
})
