import type {
  WalletAssetId,
  WalletExperienceMode
} from '../../../../shared/wallet'

// Zingolib's initial shielded scan is intentionally on-demand for hidden ZEC.
// Running it during an unrelated wallet session can consume several CPU cores
// for minutes even though its result is not visible.
const DEFERRED_HIDDEN_ASSET_IDS = new Set<WalletAssetId>([
  'zec',
  'zec-unshielded'
])

export function selectBackgroundHiddenAssetIds(
  assetIds: readonly WalletAssetId[],
  experienceMode?: WalletExperienceMode | null
): WalletAssetId[] {
  if (experienceMode === 'simple') return []
  return assetIds.filter((assetId) => !DEFERRED_HIDDEN_ASSET_IDS.has(assetId))
}

export function selectDeferredVisibleAssetIds(
  assetIds: readonly WalletAssetId[]
): WalletAssetId[] {
  return assetIds.filter((assetId) => DEFERRED_HIDDEN_ASSET_IDS.has(assetId))
}

export function shouldRetryMoneroSync(
  visibleAssetIds: readonly WalletAssetId[],
  moneroSyncing: boolean
): boolean {
  return moneroSyncing && visibleAssetIds.includes('xmr')
}
