import {
  defineChainCapabilities,
  type ChainAdapterContext,
  type ChainModule
} from '../foundation/adapter'
import {
  APTOS_CHAIN_ID,
  APTOS_OFFICIAL_NETWORKS
} from './constants'
import type { AptosAdapterTypeMap } from './types'

const descriptor = Object.freeze({
  chainId: APTOS_CHAIN_ID,
  displayName: 'Aptos',
  networkIds: Object.freeze(
    APTOS_OFFICIAL_NETWORKS.map((network) => network.networkId)
  ),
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

export const chainModule: ChainModule<AptosAdapterTypeMap> = Object.freeze({
  descriptor,
  async create(context: ChainAdapterContext) {
    const { AptosChainAdapter } = await import('./adapter')
    return new AptosChainAdapter(context, APTOS_OFFICIAL_NETWORKS)
  }
})
