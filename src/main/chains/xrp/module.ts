import {
  defineChainCapabilities,
  type ChainAdapterContext,
  type ChainDescriptor,
  type ChainModule
} from '../foundation/adapter'
import { XrpAdapter } from './adapter'
import {
  XRP_CHAIN_ID,
  XRP_NETWORKS,
  type XrpAdapterTypeMap,
  type XrpNetworkConfig,
  type XrpNetworkId
} from './types'

export const XRP_DESCRIPTOR: ChainDescriptor = Object.freeze({
  chainId: XRP_CHAIN_ID,
  displayName: 'XRP Ledger',
  networkIds: Object.freeze(Object.keys(XRP_NETWORKS) as XrpNetworkId[]),
  capabilities: defineChainCapabilities([
    'derivePublicAccount',
    'validateAddress',
    'refreshBalances',
    'refreshHistory',
    'getReceiveAddress',
    'previewSend',
    'previewSweep',
    'broadcastPrepared'
  ])
})

export function createXrpChainModule(options: {
  networks?: Readonly<Record<XrpNetworkId, XrpNetworkConfig>>
} = {}): ChainModule<XrpAdapterTypeMap> {
  return Object.freeze({
    descriptor: XRP_DESCRIPTOR,
    create(context: ChainAdapterContext) {
      return new XrpAdapter({
        context,
        descriptor: XRP_DESCRIPTOR,
        networks: options.networks
      })
    }
  })
}

export const chainModule = createXrpChainModule()
