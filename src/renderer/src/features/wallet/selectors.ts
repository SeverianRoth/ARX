import { createSelector } from '@reduxjs/toolkit'
import type { CustomAssetId } from '../../../../shared/assets'
import { WALLET_ASSET_IDS, type WalletAssetId } from '../../../../shared/wallet'
import type { RootState } from '../../store'
import type { NetworkId } from './types'
import {
  getPortfolioFiatBalance,
  resolvePreferredNetwork
} from './walletMath'

export type WalletSelectorState = Pick<RootState, 'wallet'>

function isBuiltInAssetId(assetId: string): assetId is WalletAssetId {
  return (WALLET_ASSET_IDS as readonly string[]).includes(assetId)
}

export const selectWalletAssets = (state: WalletSelectorState) =>
  state.wallet.assets
export const selectSelectedAssetId = (state: WalletSelectorState) =>
  state.wallet.selectedAssetId
export const selectSelectedNetworks = (state: WalletSelectorState) =>
  state.wallet.selectedNetworks
export const selectWalletSearch = (state: WalletSelectorState) =>
  state.wallet.search
export const selectWalletSort = (state: WalletSelectorState) =>
  state.wallet.sort
export const selectOnlyWithBalance = (state: WalletSelectorState) =>
  state.wallet.onlyWithBalance
export const selectHiddenAssetIds = (state: WalletSelectorState) =>
  state.wallet.hiddenAssetIds
export const selectAssetCatalogLoaded = (state: WalletSelectorState) =>
  state.wallet.assetCatalogLoaded
export const selectAssetCatalogProfileId = (state: WalletSelectorState) =>
  state.wallet.assetCatalogProfileId
export const selectCustomEvmNetworks = (state: WalletSelectorState) =>
  state.wallet.customEvmNetworks
export const selectRuntimeStatus = (state: WalletSelectorState) =>
  state.wallet.runtimeStatus
export const selectRuntimeLoading = (state: WalletSelectorState) =>
  state.wallet.runtimeLoading
export const selectRuntimeError = (state: WalletSelectorState) =>
  state.wallet.runtimeError
export const selectPortfolioRefreshing = (state: WalletSelectorState) =>
  state.wallet.portfolioRefreshing

export const selectSelectedAsset = createSelector(
  [selectWalletAssets, selectSelectedAssetId],
  (assets, selectedAssetId) =>
    assets.find((candidate) => candidate.id === selectedAssetId) ?? assets[0]
)

export const selectSelectedNetwork = createSelector(
  [selectSelectedAsset, selectSelectedNetworks],
  (asset, selectedNetworks) => {
    const selectedNetworkId =
      selectedNetworks[asset.id] ?? (resolvePreferredNetwork(asset) as NetworkId)
    return (
      asset.networks.find((candidate) => candidate.id === selectedNetworkId) ??
      asset.networks[0]
    )
  }
)

export const selectPortfolioFiatBalance = createSelector(
  [selectWalletAssets],
  (assets) => getPortfolioFiatBalance(assets)
)

export const selectUsdtPrice = createSelector(
  [selectWalletAssets],
  (assets) => assets.find((asset) => asset.id === 'usdt')?.price ?? 0
)

export const selectAssetVisibilityKeys = createSelector(
  [selectWalletAssets, selectHiddenAssetIds],
  (assets, hiddenAssetIds) => {
    const hiddenSet = new Set(hiddenAssetIds)
    const visibleBuiltIn: WalletAssetId[] = []
    const hiddenBuiltIn: WalletAssetId[] = []
    const visibleCustom = new Set<CustomAssetId>()
    const hiddenCustom = new Set<CustomAssetId>()

    for (const asset of assets) {
      const hidden = hiddenSet.has(asset.id)
      if (isBuiltInAssetId(asset.id)) {
        if (hidden) hiddenBuiltIn.push(asset.id)
        else visibleBuiltIn.push(asset.id)
      }
      const targetCustom = hidden ? hiddenCustom : visibleCustom
      if (asset.custom) targetCustom.add(asset.custom.id)
      for (const network of asset.networks) {
        if (network.customAsset) targetCustom.add(network.customAsset.id)
      }
    }

    return {
      visibleBuiltInAssetIdsKey: visibleBuiltIn.join(','),
      hiddenBuiltInAssetIdsKey: hiddenBuiltIn.join(','),
      visibleCustomAssetIdsKey: [...visibleCustom].join(','),
      hiddenCustomAssetIdsKey: [...hiddenCustom].join(',')
    }
  }
)
