import type {
  WalletAssetKey,
  WalletNetworkKey
} from '../../../../shared/assets'
import type {
  SwapAssetOptionId,
  SwapHistoryItem,
  SwapTransactionResult
} from '../../../../shared/wallet'
import type { SwapAssetOption } from './swapData'

export const POST_SWAP_BALANCE_REFRESH_DELAYS_MS = [
  0,
  2_500,
  8_000,
  30_000,
  120_000
] as const
export const SWAP_SETTLEMENT_POLL_INTERVAL_MS = 5_000

export interface SwapBalanceTarget {
  assetId: WalletAssetKey
  networkId: WalletNetworkKey
}

export interface SwapBalanceRefreshNotice {
  profileId: string
  txHash: string
  status: SwapTransactionResult['status']
  targets: SwapBalanceTarget[]
}

export function resolveSwapBalanceTargets(
  assets: readonly SwapAssetOption[],
  fromAssetOptionId: SwapAssetOptionId,
  toAssetOptionId: SwapAssetOptionId
): SwapBalanceTarget[] {
  const targets: SwapBalanceTarget[] = []
  const seen = new Set<string>()

  for (const optionId of [fromAssetOptionId, toAssetOptionId]) {
    const asset = assets.find((candidate) => candidate.id === optionId)
    if (!asset) continue
    const key = `${asset.assetId}:${asset.networkId}`
    if (seen.has(key)) continue
    seen.add(key)
    targets.push({
      assetId: asset.assetId,
      networkId: asset.networkId as WalletNetworkKey
    })
  }

  return targets
}

export function findSwapHistoryTransaction(
  history: readonly SwapHistoryItem[],
  txHash: string
): SwapHistoryItem | undefined {
  const normalized = txHash.toLowerCase()
  return history.find((item) => item.txHash.toLowerCase() === normalized)
}

export function snapshotSwapHistoryStatuses(
  history: readonly SwapHistoryItem[]
): ReadonlyMap<string, SwapHistoryItem['status']> {
  return new Map(history.map((item) => [item.id, item.status]))
}

export function newlyTerminalSwapHistory(
  history: readonly SwapHistoryItem[],
  previous: ReadonlyMap<string, SwapHistoryItem['status']> | null
): SwapHistoryItem[] {
  if (!previous) return []
  return history.filter(
    (item) =>
      item.status !== 'pending' && previous.get(item.id) !== item.status
  )
}
