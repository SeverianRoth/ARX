import { defineChainCapabilities } from '../foundation/adapter'

import {
  TON_CHAIN_ID,
  TON_NETWORK_IDS
} from './constants'

export const TON_DESCRIPTOR = Object.freeze({
  chainId: TON_CHAIN_ID,
  displayName: 'TON',
  networkIds: Object.freeze([...TON_NETWORK_IDS]),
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
