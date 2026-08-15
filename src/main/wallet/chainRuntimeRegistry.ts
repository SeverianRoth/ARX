import type {
  ChainAccountDeriver,
  ChainAdapterContext
} from '../chains/foundation/adapter'
import { createChainTransport } from '../chains/foundation/transport'
import type { WalletCoreAdapterBridge } from '../chains/foundation/walletCore'
import type { PrivacyWalletAdapterBridge } from '../chains/foundation/privacyWallet'
import { createBundledChainRegistry } from '../chains/modules'
import type { NetworkTransport } from '../network/transport'

/** Main-process composition point for request-scoped and registered adapters. */
export function createWalletChainAdapterContext(
  transport: NetworkTransport,
  deriver: ChainAccountDeriver,
  now: () => number = Date.now,
  walletCore?: WalletCoreAdapterBridge,
  privacyWallet?: PrivacyWalletAdapterBridge
): ChainAdapterContext {
  return Object.freeze({
    transport: createChainTransport(transport),
    deriver,
    walletCore,
    privacyWallet,
    now
  })
}

/** Main-process composition point; chain adapters never construct transports. */
export function createWalletChainRegistry(
  transport: NetworkTransport,
  deriver: ChainAccountDeriver,
  now: () => number = Date.now,
  walletCore?: WalletCoreAdapterBridge,
  privacyWallet?: PrivacyWalletAdapterBridge
) {
  return createBundledChainRegistry(
    createWalletChainAdapterContext(
      transport,
      deriver,
      now,
      walletCore,
      privacyWallet
    )
  )
}
