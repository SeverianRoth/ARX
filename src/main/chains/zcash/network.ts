import type { ZcashNetworkId } from './stateStore'

export interface ZcashNetworkConfig {
  readonly id: ZcashNetworkId
  readonly indexerUri: string
  readonly broadcastEnabled: boolean
}

export const ZCASH_NETWORK_IDS = [
  'zcash-mainnet'
] as const satisfies readonly ZcashNetworkId[]

export const ZCASH_NETWORKS: Readonly<
  Record<ZcashNetworkId, ZcashNetworkConfig>
> = Object.freeze({
  'zcash-mainnet': Object.freeze({
    id: 'zcash-mainnet',
    indexerUri: 'https://zec.rocks:443',
    broadcastEnabled: true
  })
})

export function getZcashNetwork(networkId: string): ZcashNetworkConfig {
  const network = ZCASH_NETWORKS[networkId as ZcashNetworkId]
  if (!network) throw new Error(`${networkId} is not a supported Zcash network`)
  return network
}
