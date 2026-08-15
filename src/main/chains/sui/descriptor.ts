import type { ChainDescriptor } from '../foundation/adapter'
import { defineChainCapabilities } from '../foundation/adapter'
import {
  SUI_CHAIN_ID,
  SUI_NETWORK_IDS
} from './constants'

export const SUI_DESCRIPTOR: ChainDescriptor = {
  chainId: SUI_CHAIN_ID,
  displayName: 'Sui',
  networkIds: SUI_NETWORK_IDS,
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
