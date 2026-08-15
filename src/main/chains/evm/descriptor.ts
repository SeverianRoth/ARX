import {
  defineChainCapabilities,
  type ChainDescriptor
} from '../foundation/adapter'
import { EVM_WALLET_NETWORK_IDS } from '../../../shared/wallet'

export const EVM_CHAIN_DESCRIPTOR: ChainDescriptor = {
  chainId: 'evm',
  displayName: 'EVM',
  networkIds: EVM_WALLET_NETWORK_IDS,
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
