import {
  defineChainCapabilities,
  type ChainDescriptor
} from '../foundation/adapter'
import {
  STELLAR_CHAIN_ID,
  STELLAR_MAINNET_ID
} from './ids'

export const STELLAR_DESCRIPTOR: ChainDescriptor = Object.freeze({
  chainId: STELLAR_CHAIN_ID,
  displayName: 'Stellar',
  networkIds: Object.freeze([STELLAR_MAINNET_ID]),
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
