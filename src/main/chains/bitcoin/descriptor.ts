import { BTC_ADDRESS_TYPE_NETWORK_IDS } from '../../../shared/wallet'
import {
  defineChainCapabilities,
  type ChainDescriptor
} from '../foundation/adapter'

export const BITCOIN_CHAIN_DESCRIPTOR: ChainDescriptor = {
  chainId: 'bitcoin',
  displayName: 'Bitcoin',
  networkIds: [...Object.values(BTC_ADDRESS_TYPE_NETWORK_IDS)],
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
}
