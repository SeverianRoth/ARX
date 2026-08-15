import {
  defineChainCapabilities,
  type ChainDescriptor
} from '../foundation/adapter'
import { SOLANA_NETWORK_IDS } from '../../../shared/wallet'

export const SOLANA_CHAIN_DESCRIPTOR: ChainDescriptor = {
  chainId: 'solana',
  displayName: 'Solana',
  networkIds: [...SOLANA_NETWORK_IDS],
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
