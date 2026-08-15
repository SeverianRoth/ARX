import type { MoneroNetworkId } from './types'

export interface MoneroNetworkConfig {
  id: MoneroNetworkId
  nettype: 'mainnet'
  daemonAddress: string
  broadcastEnabled: boolean
}

/**
 * Mainnet follows Cake Wallet's pinned v6.1.2 default node.
 * monero-wallet-rpc receives an explicit SOCKS5 URI, so daemon DNS resolution
 * remains inside ARX's verified proxy boundary.
 * It is an untrusted remote node and is always reached through SOCKS5.
 */
export const MONERO_NETWORKS: Readonly<
  Record<MoneroNetworkId, MoneroNetworkConfig>
> = Object.freeze({
  'monero-mainnet': Object.freeze({
    id: 'monero-mainnet',
    nettype: 'mainnet',
    daemonAddress: 'https://xmr-node.cakewallet.com:18081',
    broadcastEnabled: true
  })
})

export function getMoneroNetwork(networkId: string): MoneroNetworkConfig {
  const network = MONERO_NETWORKS[networkId as MoneroNetworkId]
  if (!network) throw new Error(`${networkId} is not a supported Monero network`)
  return network
}
