import type { NetworkId, WalletAsset } from './types'

export function getAggregateBalance(asset: WalletAsset): number {
  return asset.networks.reduce((total, network) => total + network.balance, 0)
}

export function getAssetFiatBalance(asset: WalletAsset): number {
  return asset.networks.reduce(
    (total, network) =>
      total + getNetworkFiatBalance(network.id, network.balance, asset.price),
    0
  )
}

export function getPortfolioFiatBalance(assets: WalletAsset[]): number {
  return assets.reduce((total, asset) => total + getAssetFiatBalance(asset), 0)
}

export function getNetworkFiatBalance(
  _networkId: NetworkId,
  balance: number,
  price: number
): number {
  return balance * price
}

export function resolvePreferredNetwork(asset: WalletAsset): string {
  if (
    asset.lastUsedNetwork &&
    asset.networks.some((network) => network.id === asset.lastUsedNetwork)
  ) {
    return asset.lastUsedNetwork
  }

  const richestNetwork = asset.networks.reduce(
    (richest, network) => (network.balance > richest.balance ? network : richest),
    asset.networks[0]
  )

  if (richestNetwork && richestNetwork.balance > 0) {
    return richestNetwork.id
  }

  return asset.defaultNetwork
}
