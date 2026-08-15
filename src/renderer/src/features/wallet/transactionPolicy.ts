import {
  isEvmWalletNetworkId,
  isTronWalletNetworkId,
  isUtxoProductNetworkId,
  type WalletNetworkId
} from '../../../../shared/wallet'
import type { WalletNetworkKey } from '../../../../shared/assets'

/** Networks whose accepted send must appear before an indexer can observe it. */
export function shouldShowImmediatePending(
  networkId: WalletNetworkKey
): boolean {
  if (networkId.startsWith('custom-evm-')) return true
  const builtInNetworkId = networkId as WalletNetworkId
  return (
    isEvmWalletNetworkId(builtInNetworkId) ||
    isTronWalletNetworkId(builtInNetworkId) ||
    builtInNetworkId === 'xrp-mainnet' ||
    builtInNetworkId === 'solana' ||
    isUtxoProductNetworkId(builtInNetworkId)
  )
}
