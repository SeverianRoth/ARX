import type {
  BtcAddressType,
  UtxoProductNetworkId,
  WalletAssetId,
  WalletTransactionPreview,
  WalletCoreProductNetworkId,
  WalletNetworkId,
  WalletPublicProfile
} from '../../shared/wallet'
import {
  BTC_ADDRESS_TYPE_NETWORK_IDS,
  isEvmWalletNetworkId,
  WALLET_CORE_PRODUCT_NETWORK_IDS
} from '../../shared/wallet'
import type { TransactionService } from '../wallet/transactions'
import type { WalletSignedTransactionCheckpoint } from '../wallet/transactions'
import type { SuiProtocolTransactionDraft } from '../wallet/transactions'
import { deriveBtcAddressFromXpub } from '../wallet/derivation'
import { parseDecimalUnits } from '../wallet/amounts'

export interface SwapWalletKeyMaterial {
  readonly seed: Buffer
  readonly entropy: Buffer
}

export function cloneSwapWalletKeyMaterial(
  material: SwapWalletKeyMaterial
): SwapWalletKeyMaterial {
  return {
    seed: Buffer.from(material.seed),
    entropy: Buffer.from(material.entropy)
  }
}

export function wipeSwapWalletKeyMaterial(
  material: SwapWalletKeyMaterial | undefined
): void {
  material?.seed.fill(0)
  material?.entropy.fill(0)
}

const UTXO_PRODUCT_NETWORKS = new Set<WalletNetworkId>([
  'dogecoin-mainnet',
  'litecoin-mainnet',
  'bitcoin-cash-mainnet'
])

const BITCOIN_ACCOUNT_NETWORKS = new Set<WalletNetworkId>(
  Object.values(BTC_ADDRESS_TYPE_NETWORK_IDS) as Array<
    (typeof BTC_ADDRESS_TYPE_NETWORK_IDS)[BtcAddressType]
  >
)

const WALLET_CORE_NETWORKS = new Set<WalletNetworkId>(
  WALLET_CORE_PRODUCT_NETWORK_IDS
)

/**
 * Narrow adapter over the already-audited wallet transaction service. Swap
 * providers request only a public address or one native transfer; they never
 * receive vault objects, recovery entropy, or private keys.
 */
export class SwapWalletAccess {
  readonly #transactions?: TransactionService

  constructor(transactions?: TransactionService) {
    this.#transactions = transactions
  }

  get available(): boolean {
    return this.#transactions !== undefined
  }

  async address(
    profile: WalletPublicProfile,
    networkId: WalletNetworkId,
    material?: SwapWalletKeyMaterial
  ): Promise<string> {
    if (isEvmWalletNetworkId(networkId)) return profile.evmAddress
    if (networkId === 'solana') return profile.solanaAddress
    if (BITCOIN_ACCOUNT_NETWORKS.has(networkId)) {
      const account = profile.bitcoin.taproot
      return deriveBtcAddressFromXpub(
        account,
        0,
        account.receiveIndex
      )
    }
    if (!this.#transactions || !material) {
      throw new Error('Unlock ARX to derive this swap address')
    }
    if (networkId === 'zcash-mainnet') {
      return (
        await this.#transactions.derivePrivacyProductPublicAccount(
          profile,
          Buffer.from(material.seed),
          networkId
        )
      ).address
    }
    if (UTXO_PRODUCT_NETWORKS.has(networkId)) {
      return (
        await this.#transactions.deriveUtxoProductPublicAccount(
          profile,
          Buffer.from(material.seed),
          networkId as UtxoProductNetworkId
        )
      ).address
    }
    if (networkId === 'tron-mainnet') {
      return (
        await this.#transactions.deriveTronPublicAccount(
          profile,
          Buffer.from(material.entropy),
          networkId
        )
      ).address
    }
    if (WALLET_CORE_NETWORKS.has(networkId)) {
      return (
        await this.#transactions.deriveWalletCoreProductPublicAccount(
          profile,
          Buffer.from(material.entropy),
          networkId as WalletCoreProductNetworkId
        )
      ).address
    }
    throw new Error(`ARX cannot derive a ${networkId} swap address`)
  }

  async thorchainAddress(
    profile: WalletPublicProfile,
    networkId: WalletNetworkId,
    material?: SwapWalletKeyMaterial
  ): Promise<string> {
    return networkId === 'zcash-mainnet'
      ? this.zcashTransparentFallbackAddress(profile, material)
      : this.address(profile, networkId, material)
  }

  async zcashTransparentFallbackAddress(
    profile: WalletPublicProfile,
    material?: SwapWalletKeyMaterial
  ): Promise<string> {
    if (!this.#transactions || !material) {
      throw new Error('Unlock ARX to derive the Zcash fallback receiver')
    }
    return this.#transactions.deriveZcashTransparentFallbackAddress(
      profile,
      Buffer.from(material.seed)
    )
  }

  async zcashShieldedSwapAddress(
    profile: WalletPublicProfile,
    material?: SwapWalletKeyMaterial
  ): Promise<string> {
    if (!this.#transactions || !material) {
      throw new Error('Unlock ARX to derive the shielded Zcash swap receiver')
    }
    const address = await this.#transactions.deriveZcashSaplingSwapAddress(
      profile,
      Buffer.from(material.seed)
    )
    if (!/^zs1[0-9a-z]+$/u.test(address)) {
      throw new Error('ARX did not derive a native Sapling swap receiver')
    }
    return address
  }

  async estimateZcashSend(input: {
    profile: WalletPublicProfile
    material?: SwapWalletKeyMaterial
    to: string
    amount: string
    memo?: string
    memoRecipient?: string
  }): Promise<{ feeAtomic: string; maximumAmountAtomic: string }> {
    if (!this.#transactions || !input.material) {
      throw new Error('Unlock ARX to calculate the Zcash network fee')
    }
    return this.#transactions.estimateZcashSend(
      input.profile,
      Buffer.from(input.material.seed),
      {
        to: input.to, amount: input.amount,
        ...(input.memo !== undefined ? { memo: input.memo } : {}),
        ...(input.memoRecipient !== undefined ? { memoRecipient: input.memoRecipient } : {})
      }
    )
  }

  async zcashTransactionStatus(
    profile: WalletPublicProfile,
    seed: Buffer,
    transactionId: string,
    scanTransactionId?: string
  ): Promise<'pending' | 'confirmed' | 'failed' | undefined> {
    if (!this.#transactions) {
      seed.fill(0)
      throw new Error('The wallet transaction service is unavailable')
    }
    return this.#transactions.getZcashTransactionStatus(
      profile,
      seed,
      transactionId,
      scanTransactionId
    )
  }

  async broadcastZcashTransparentShield(input: {
    readonly profile: WalletPublicProfile
    readonly seed: Buffer
    readonly scanTransactionId: string
    readonly beforeBroadcast?: (
      checkpoint: WalletSignedTransactionCheckpoint,
      preview: Readonly<WalletTransactionPreview>
    ) => Promise<void> | void
  }): Promise<{
    readonly txid: string
    readonly amountAtomic: string
    readonly feeAtomic: string
  }> {
    if (!this.#transactions) {
      input.seed.fill(0)
      throw new Error('The wallet transaction service is unavailable')
    }
    const preview = await this.#transactions.previewZcashTransparentShield(
      input.profile,
      input.seed,
      input.scanTransactionId
    )
    try {
      const result = await this.#transactions.confirm(
        preview.id,
        (checkpoint) => input.beforeBroadcast?.(checkpoint, preview)
      )
      return {
        txid: result.txid,
        amountAtomic: parseDecimalUnits(preview.amount, 8).toString(),
        feeAtomic: parseDecimalUnits(preview.feeAmount, 8).toString()
      }
    } catch (error) {
      this.#transactions.cancel(preview.id)
      throw error
    }
  }

  async broadcastNativeTransfer(input: {
    readonly profile: WalletPublicProfile
    readonly material: SwapWalletKeyMaterial
    readonly networkId: WalletNetworkId
    readonly assetId: WalletAssetId
    readonly to: string
    readonly amount: string
    readonly memo?: string
    readonly memoRecipient?: string
    readonly rawMemoHex?: string
    readonly feeRateAtomicPerVbyte?: string
    readonly protocolDeposit?: boolean
    readonly validatePreview?: (
      preview: Readonly<WalletTransactionPreview>
    ) => Promise<void> | void
    readonly beforeBroadcast?: (
      checkpoint: WalletSignedTransactionCheckpoint
    ) => Promise<void> | void
  }): Promise<{ readonly txid: string; readonly feeAmount: string; readonly feeSymbol: string }> {
    if (!this.#transactions) {
      throw new Error('The wallet transaction service is unavailable')
    }
    let preview
    if (input.networkId === 'zcash-mainnet') {
      if (input.assetId !== 'zec' && input.assetId !== 'zec-unshielded') {
        throw new Error('Only native ZEC can fund this swap')
      }
      preview = await this.#transactions.previewPrivacyProductSend(
        input.profile,
        Buffer.from(input.material.seed),
        {
          networkId: input.networkId,
          assetId: input.assetId,
          to: input.to,
          amount: input.amount,
          ...(input.memo ? { memo: input.memo } : {}),
          ...(input.memoRecipient
            ? { memoRecipient: input.memoRecipient }
            : {})
        }
      )
    } else if (UTXO_PRODUCT_NETWORKS.has(input.networkId)) {
      if (!['doge', 'ltc', 'bch'].includes(input.assetId)) {
        throw new Error('Only the native UTXO asset can fund this swap')
      }
      preview = await this.#transactions.previewUtxoProductSend(
        input.profile,
        Buffer.from(input.material.seed),
        {
          networkId: input.networkId as UtxoProductNetworkId,
          assetId: input.assetId as Extract<WalletAssetId, 'doge' | 'ltc' | 'bch'>,
          to: input.to,
          amount: input.amount,
          ...(input.memo ? { memo: input.memo } : {}),
          ...(input.feeRateAtomicPerVbyte
            ? { feeRateAtomicPerVbyte: input.feeRateAtomicPerVbyte }
            : {})
        }
      )
    } else if (input.networkId === 'tron-mainnet') {
      if (!['trx', 'usdt'].includes(input.assetId)) {
        throw new Error('Only TRX or issuer-native USDT can fund this swap')
      }
      preview = await this.#transactions.previewTronWalletSend(
        input.profile,
        Buffer.from(input.material.entropy),
        {
          networkId: input.networkId,
          assetId: input.assetId as 'trx' | 'usdt',
          to: input.to,
          amount: input.amount,
          ...(input.memo ? { memo: input.memo } : {}),
          ...(input.rawMemoHex ? { rawMemoHex: input.rawMemoHex } : {})
        }
      )
    } else if (WALLET_CORE_NETWORKS.has(input.networkId)) {
      preview = await this.#transactions.previewWalletCoreProductSend(
        input.profile,
        Buffer.from(input.material.entropy),
        {
          networkId: input.networkId as WalletCoreProductNetworkId,
          assetId: input.assetId,
          to: input.to,
          amount: input.amount,
          ...(input.memo ? { memo: input.memo } : {}),
          ...(input.protocolDeposit ? { protocolDeposit: true } : {})
        }
      )
    } else {
      throw new Error(`${input.networkId} is not a product-native swap source`)
    }
    try {
      await input.validatePreview?.(preview)
      const result = await this.#transactions.confirm(
        preview.id,
        input.beforeBroadcast
      )
      return {
        txid: result.txid,
        feeAmount: preview.feeAmount,
        feeSymbol: preview.feeSymbol
      }
    } catch (error) {
      this.#transactions.cancel(preview.id)
      throw error
    }
  }

  async broadcastSuiProtocolTransaction(input: {
    readonly profile: WalletPublicProfile
    readonly material: SwapWalletKeyMaterial
    readonly draft: SuiProtocolTransactionDraft
    readonly validatePreview?: (
      preview: Readonly<WalletTransactionPreview>
    ) => Promise<void> | void
    readonly beforeBroadcast?: (
      checkpoint: WalletSignedTransactionCheckpoint
    ) => Promise<void> | void
  }): Promise<{
    readonly txid: string
    readonly feeAmount: string
    readonly feeSymbol: string
  }> {
    if (!this.#transactions) {
      throw new Error('The wallet transaction service is unavailable')
    }
    const preview = await this.#transactions.previewSuiProtocolTransaction(
      input.profile,
      Buffer.from(input.material.entropy),
      input.draft
    )
    try {
      await input.validatePreview?.(preview)
      const result = await this.#transactions.confirm(
        preview.id,
        input.beforeBroadcast
      )
      return {
        txid: result.txid,
        feeAmount: preview.feeAmount,
        feeSymbol: preview.feeSymbol
      }
    } catch (error) {
      this.#transactions.cancel(preview.id)
      throw error
    }
  }
}
