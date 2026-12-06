import bs58 from 'bs58'
import nacl from 'tweetnacl'
import {
  getAddress,
  getBytes,
  isHexString,
  TypedDataEncoder,
  Wallet,
  type TypedDataDomain,
  type TypedDataField
} from 'ethers'

import type {
  AddCustomEvmNetworkRequest,
  AddCustomAssetRequest,
  CustomAssetId,
  CustomAssetDefinition,
  CustomEvmNetworkDefinition,
  RemoveCustomAssetRequest,
  RemoveCustomEvmNetworkRequest,
  SetAssetVisibilityRequest,
  WalletAssetCatalog,
  WalletAssetKey,
  WalletNetworkKey
} from '../../shared/assets'
import { customEvmNativeHostAssetId } from '../../shared/assets'
import {
  type BtcPublicAccount,
  BTC_ADDRESS_TYPE_NETWORK_IDS,
  BTC_ADDRESS_TYPES,
  type BtcAddressType,
  type ChangeWalletPasswordRequest,
  type CustomAssetRefreshRequest,
  type CustomAssetSendDraft,
  type DisableWalletPasswordRequest,
  EVM_WALLET_NETWORK_IDS,
  type EvmPendingTransactionActionRequest,
  type RestoreWalletResult,
  type SwapCapabilities,
  type SwapHistoryItem,
  type SwapLocalSettings,
  type SwapQuote,
  type SwapQuoteRequest,
  type SwapTransactionResult,
  type CrossChainSwapOperation,
  type WalletAssetId,
  isPrivacyWalletNetworkId,
  isUtxoProductNetworkId,
  isWalletCoreProductNetworkId,
  isTronWalletNetworkId,
  TRON_WALLET_NETWORK_IDS,
  type WalletExportedSecret,
  type TronWalletNetworkId,
  type WalletCoreProductNetworkId,
  type WalletNetworkId,
  type WalletNetworkSnapshot,
  type WalletActivityItem,
  type WalletBroadcastResult,
  type WalletPortfolioSnapshot,
  type WalletPublicProfile,
  type WalletReceiveAddress,
  type WalletRefreshRequest,
  type WalletRecipientValidationRequest,
  type WalletRecipientValidationResult,
  type WalletRuntimeStatus,
  type WalletUnlockRequest,
  type WalletSendDraft,
  type WalletSweepDraft,
  type WalletTransactionPreview,
  type ZcashPoolTransferDirection
} from '../../shared/wallet'
import { WALLET_ASSET_IDS } from '../../shared/wallet'
import {
  deriveBtcPrivateNode,
  deriveEvmPrivateKey,
  derivePublicProfile,
  deriveSolanaKeypair,
  generateMnemonic,
  mnemonicToEntropyBytes,
  mnemonicToSeed,
  normalizeMnemonic,
  wipeBtcPrivateNode
} from './derivation'
import type { ChainPublicAccount } from '../chains/foundation/adapter'
import { BLOCKED_NETWORK_TRANSPORT } from '../network/transport'
import { discoverNextBitcoinReceiveIndex } from './bitcoinReceive'
import { PublicStateStore } from './publicStateStore'
import { PortfolioCacheStore } from './portfolioCacheStore'
import { EvmTransactionCoordinator } from './evmTransactionCoordinator'
import {
  PortfolioService,
  type WalletAccountOverrides
} from './portfolio'
import {
  TransactionService,
  type PrivacyProductAccountLease,
  type TronWalletSendDraft,
  type UtxoProductAccountLease,
  type WalletSignedTransactionResult
} from './transactions'
import type { EvmWalletConnectTransactionRequest } from './evmTransactions'
import type { PreparedTransactionPreview } from '../chains/foundation/preparedTransaction'
import {
  SwapService,
  type DirectEvmSwapRecovery,
  type WalletSwapService
} from '../swap/swapService'
import { wipeSwapWalletKeyMaterial } from '../swap/swapWalletAccess'
import {
  type WalletVaultMetadata,
  WalletVaultStore
} from './walletVault'
import { getEvmNetworkConfig } from './evmNetworks'
import {
  walletCoreProductNetworksForAsset
} from './walletCoreProductNetworks'
import { utxoProductNetworksForAsset } from './utxoProductNetworks'
import { privacyProductNetworksForAsset } from './privacyProductNetworks'
import {
  applyCurrentAssetBranding,
  CustomAssetInspector,
  ensureCustomEvmNativeAssets,
  trustWalletAssetLogoUrl
} from './customAssets'
import {
  formatDecimalUnits,
  parseNonnegativeDecimalUnits
} from './amounts'

const NETWORK_TO_BTC_ADDRESS_TYPE = Object.fromEntries(
  Object.entries(BTC_ADDRESS_TYPE_NETWORK_IDS).map(([addressType, networkId]) => [
    networkId,
    addressType
  ])
) as Partial<Record<WalletNetworkId, BtcAddressType>>

const AUTOMATIC_SWAP_RECOVERY_RETRY_MS = 60_000

function mergeJournalActivity(
  network: WalletNetworkSnapshot,
  journalActivity: readonly WalletActivityItem[]
): WalletNetworkSnapshot {
  if (journalActivity.length === 0) return network
  const indexedById = new Map(
    network.activity.map((transaction) => [
      transaction.txid.toLowerCase(),
      transaction
    ])
  )
  const resolvedJournalActivity = journalActivity.map((transaction) => {
    const indexed = indexedById.get(transaction.txid.toLowerCase())
    return indexed?.status === 'confirmed' || indexed?.status === 'failed'
      ? indexed
      : transaction
  })
  const journalIds = new Set(
    journalActivity.map((transaction) => transaction.txid.toLowerCase())
  )
  return {
    ...network,
    activity: [
      ...resolvedJournalActivity,
      ...network.activity.filter(
        (transaction) =>
          !journalIds.has(transaction.txid.toLowerCase())
      )
    ].sort((first, second) =>
      (second.timestamp ?? '').localeCompare(first.timestamp ?? '')
    )
  }
}

/**
 * Maya has already finalized these payouts on Zcash before ARX begins the
 * local transparent-to-Ironwood step. Keep that independently reconciled
 * value visible while Zingo catches up. Once the native wallet observes the
 * receipt or a later spend, its balance is authoritative; a past payout must
 * never become a permanent balance floor.
 */
export function mergeKnownMayachainZcashPayouts(
  snapshot: WalletPortfolioSnapshot,
  operations: readonly CrossChainSwapOperation[],
  includeHistory: boolean
): WalletPortfolioSnapshot {
  const payouts = operations.flatMap((operation) => {
    if (
      operation.version !== 2 ||
      operation.providerId !== 'mayachain' ||
      operation.destinationNetworkId !== 'zcash-mainnet' ||
      !operation.destinationTxHash ||
      !operation.amountOutActual ||
      operation.status === 'failed' ||
      operation.status === 'refunded'
    ) {
      return []
    }
    try {
      const shielding = operation.zcashDestinationShielding
      const shieldingVisible =
        (shielding?.status === 'submitted' ||
          shielding?.status === 'confirmed') &&
        Boolean(shielding.transactionId && shielding.amountAtomic)
      const amountAtomic = shieldingVisible
        ? BigInt(shielding!.amountAtomic!)
        : parseNonnegativeDecimalUnits(operation.amountOutActual, 8)
      if (amountAtomic <= 0n) return []
      return [
        {
          operation,
          amountAtomic,
          assetId: shieldingVisible
            ? ('zec' as const)
            : ('zec-unshielded' as const),
          transactionId: shieldingVisible
            ? shielding!.transactionId!
            : operation.destinationTxHash,
          receivedAt: shieldingVisible
            ? shielding!.updatedAt
            : operation.completedAt ?? operation.updatedAt,
          status:
            shielding?.status === 'confirmed'
              ? ('confirmed' as const)
              : shieldingVisible
                ? ('pending' as const)
                : ('confirmed' as const)
        }
      ]
    } catch {
      return []
    }
  })
  if (payouts.length === 0) return snapshot

  const mergeZcashNetwork = (
    network: WalletPortfolioSnapshot['networks'][number]
  ): WalletPortfolioSnapshot['networks'][number] => {
      const networkPayouts = payouts.filter(
        (payout) => payout.assetId === network.assetId
      )
      if (networkPayouts.length === 0) return network
      const activityIds = new Set(
        network.activity.map((item) => item.txid.toLowerCase())
      )
      // The SDK can omit an old receipt after its notes have been spent.
      // Keep synthetic history separate from native evidence, and retire the
      // temporary credit after a later native spend or acknowledged swap.
      const nativeActivity = network.activity.filter(
        (item) => !item.id.startsWith('maya-zec:')
      )
      const nativeActivityIds = new Set(
        nativeActivity.map((item) => item.txid.toLowerCase())
      )
      const laterSwapSpends = operations.filter(
        (operation) =>
          operation.version === 2 &&
          operation.sourceNetworkId === 'zcash-mainnet' &&
          operation.status !== 'source-signed' &&
          (operation.status !== 'failed' || operation.sourceBlockNumber !== undefined)
      )
      const unobserved = networkPayouts.filter(({ transactionId, receivedAt }) => {
        if (nativeActivityIds.has(transactionId.toLowerCase())) return false
        const receivedAtMs = Date.parse(receivedAt)
        const hasLaterNativeSpend = nativeActivity.some(
          (item) =>
            (item.direction === 'sent' || item.direction === 'self') &&
            (item.status === 'pending' || item.status === 'confirmed') &&
            Date.parse(item.timestamp ?? '') > receivedAtMs
        )
        const hasLaterSwapSpend = laterSwapSpends.some(
          (operation) => Date.parse(operation.createdAt) > receivedAtMs
        )
        return !hasLaterNativeSpend && !hasLaterSwapSpend
      })
      const nativeAtomic = (() => {
        try {
          return parseNonnegativeDecimalUnits(network.balance, 8)
        } catch {
          return 0n
        }
      })()
      const unobservedTotal = unobserved.reduce(
        (total, payout) => total + payout.amountAtomic,
        0n
      )
      const balanceAtomic =
        includeHistory && network.activityComplete
          ? nativeAtomic + unobservedTotal
          : nativeAtomic > unobservedTotal
            ? nativeAtomic
            : unobservedTotal
      const syntheticActivity: WalletActivityItem[] = networkPayouts.flatMap(
        ({ operation, amountAtomic, transactionId, status }) =>
          activityIds.has(transactionId.toLowerCase())
            ? []
            : [
                {
                  id: `maya-zec:${operation.id}:${network.assetId}`,
                  txid: transactionId,
                  direction: 'received' as const,
                  amount: formatDecimalUnits(amountAtomic, 8),
                  counterparty:
                    network.assetId === 'zec'
                      ? 'Zcash Unshielded'
                      : 'MayaChain',
                  timestamp:
                    operation.completedAt ?? operation.updatedAt,
                  status
                }
              ]
      )
      const verifiedNetwork = { ...network }
      if (unobservedTotal > 0n) delete verifiedNetwork.error
      return {
        ...verifiedNetwork,
        balance: formatDecimalUnits(balanceAtomic, 8),
        activity: [...syntheticActivity, ...network.activity].sort(
          (left, right) =>
            (right.timestamp ?? '').localeCompare(left.timestamp ?? '')
        )
      }
  }
  const foundAssets = new Set<string>()
  const networks = snapshot.networks.map((network) => {
    if (
      (network.assetId !== 'zec' &&
        network.assetId !== 'zec-unshielded') ||
      network.networkId !== 'zcash-mainnet'
    ) {
      return network
    }
    foundAssets.add(network.assetId)
    return mergeZcashNetwork(network)
  })
  for (const assetId of ['zec', 'zec-unshielded'] as const) {
    if (foundAssets.has(assetId)) continue
    networks.push(
      mergeZcashNetwork({
        assetId,
        networkId: 'zcash-mainnet',
        balance: '0',
        activity: [],
        activityComplete: false,
        updatedAt: snapshot.updatedAt
      })
    )
  }
  return {
    ...snapshot,
    networks
  }
}

const NON_EVM_ASSET_NETWORKS: Partial<
  Record<WalletAssetId, readonly WalletNetworkId[]>
> = {
  btc: [
    ...Object.values(BTC_ADDRESS_TYPE_NETWORK_IDS)
  ],
  usdt: [
    ...TRON_WALLET_NETWORK_IDS,
    'solana'
  ],
  usdc: ['solana'],
  sol: ['solana'],
  trx: [...TRON_WALLET_NETWORK_IDS],
  ton: walletCoreProductNetworksForAsset('ton'),
  xrp: walletCoreProductNetworksForAsset('xrp'),
  sui: walletCoreProductNetworksForAsset('sui'),
  xlm: walletCoreProductNetworksForAsset('xlm'),
  apt: walletCoreProductNetworksForAsset('apt'),
  rune: walletCoreProductNetworksForAsset('rune'),
  cacao: walletCoreProductNetworksForAsset('cacao'),
  doge: utxoProductNetworksForAsset('doge'),
  ltc: utxoProductNetworksForAsset('ltc'),
  bch: utxoProductNetworksForAsset('bch'),
  xmr: privacyProductNetworksForAsset('xmr'),
  zec: privacyProductNetworksForAsset('zec'),
  'zec-unshielded': privacyProductNetworksForAsset('zec-unshielded')
}

type BitcoinReceiveIndexResolver = (
  account: BtcPublicAccount
) => Promise<number>

interface SessionSecrets {
  readonly seed: Buffer
  readonly entropy: Buffer
}

export interface WalletEngineIdentityOptions {
  /** Preserve a second, stable mnemonic for the RAILGUN 0zk identity. */
  preservePrivacyIdentity?: boolean
}

function deriveSessionSecrets(mnemonic: string): SessionSecrets {
  const seed = mnemonicToSeed(mnemonic)
  try {
    return { seed, entropy: mnemonicToEntropyBytes(mnemonic) }
  } catch (error) {
    seed.fill(0)
    throw error
  }
}

function wipeSessionSecrets(secrets: SessionSecrets): void {
  secrets.seed.fill(0)
  secrets.entropy.fill(0)
}

function assertAssetNetwork(
  assetId: WalletAssetId,
  networkId: WalletNetworkId
): void {
  const evmNetwork = (EVM_WALLET_NETWORK_IDS as readonly string[]).includes(
    networkId
  )
    ? getEvmNetworkConfig(networkId)
    : undefined
  const isConfiguredEvmAsset =
    evmNetwork !== undefined &&
    (evmNetwork.nativeAssetId === assetId ||
      evmNetwork.tokens[assetId] !== undefined)
  const isConfiguredNonEvmAsset =
    NON_EVM_ASSET_NETWORKS[assetId]?.includes(networkId) === true

  if (!isConfiguredEvmAsset && !isConfiguredNonEvmAsset) {
    throw new Error(`${assetId.toUpperCase()} is not configured on ${networkId}`)
  }
}

function profilesShareAuthenticatedIdentity(
  left: WalletVaultMetadata['profile'],
  right: WalletVaultMetadata['profile']
): boolean {
  return (
    left.version === right.version &&
    left.id === right.id &&
    left.accountIndex === right.accountIndex &&
    left.createdAt === right.createdAt &&
    left.moneroBirthday === right.moneroBirthday &&
    left.evmAddress.toLowerCase() === right.evmAddress.toLowerCase() &&
    left.solanaAddress === right.solanaAddress &&
    BTC_ADDRESS_TYPES.every(
      (addressType) =>
        left.bitcoin[addressType].addressType ===
          right.bitcoin[addressType].addressType &&
        left.bitcoin[addressType].accountPath ===
          right.bitcoin[addressType].accountPath &&
        left.bitcoin[addressType].xpub === right.bitcoin[addressType].xpub
    )
  )
}

function mergeAuthenticatedProfileState(
  vaultProfile: WalletVaultMetadata['profile'],
  publicProfile?: WalletVaultMetadata['profile']
): WalletVaultMetadata['profile'] {
  if (
    !publicProfile ||
    !profilesShareAuthenticatedIdentity(vaultProfile, publicProfile)
  ) {
    return structuredClone(vaultProfile)
  }
  const profile = structuredClone(vaultProfile)
  for (const addressType of BTC_ADDRESS_TYPES) {
    profile.bitcoin[addressType].receiveIndex =
      publicProfile.bitcoin[addressType].receiveIndex
  }
  return profile
}

export class WalletEngine {
  readonly #store: PublicStateStore
  readonly #vault: WalletVaultStore
  readonly #portfolio: PortfolioService
  readonly #transactions: TransactionService
  readonly #swaps: WalletSwapService
  readonly #customAssets: CustomAssetInspector
  readonly #portfolioCache?: PortfolioCacheStore
  readonly #resolveBitcoinReceiveIndex: BitcoinReceiveIndexResolver
  readonly #evmTransactions: EvmTransactionCoordinator
  readonly #preservePrivacyIdentity: boolean
  readonly #transactionAuthorizations = new Map<
    string,
    {
      preview: WalletTransactionPreview
      owner: 'direct' | 'walletconnect'
    }
  >()
  #authorizationGeneration = 0
  readonly #swapAuthorizations = new Map<string, SwapQuote>()
  readonly #sessionDisposers = new Set<() => void | Promise<void>>()
  readonly #derivedPublicAccounts = new Map<string, ChainPublicAccount>()
  readonly #missingLogoCheckedAt = new Map<string, number>()
  #seed: Buffer | null = null
  #entropy: Buffer | null = null
  #privacySeed: Buffer | null = null
  #privacyEntropy: Buffer | null = null
  #privacyProfileId: string | null = null
  #initialization: Promise<void> | null = null
  #automaticUnlockError: string | undefined
  #automaticRecoveryTimer: ReturnType<typeof setTimeout> | undefined
  #automaticRecoveryRunning = false
  #sessionDisposal: Promise<void> | undefined

  constructor(
    store: PublicStateStore,
    vault: WalletVaultStore,
    portfolio = new PortfolioService(BLOCKED_NETWORK_TRANSPORT),
    transactions = new TransactionService(
      BLOCKED_NETWORK_TRANSPORT,
      Date.now,
      undefined,
      store
    ),
    resolveBitcoinReceiveIndex: BitcoinReceiveIndexResolver =
      discoverNextBitcoinReceiveIndex,
    swaps: WalletSwapService = new SwapService(
      BLOCKED_NETWORK_TRANSPORT,
      store
    ),
    customAssets = new CustomAssetInspector(BLOCKED_NETWORK_TRANSPORT),
    portfolioCache?: PortfolioCacheStore,
    evmTransactions = new EvmTransactionCoordinator(),
    identityOptions: WalletEngineIdentityOptions = {}
  ) {
    this.#store = store
    this.#vault = vault
    this.#portfolio = portfolio
    this.#transactions = transactions
    this.#swaps = swaps
    this.#customAssets = customAssets
    this.#portfolioCache = portfolioCache
    this.#resolveBitcoinReceiveIndex = resolveBitcoinReceiveIndex
    this.#evmTransactions = evmTransactions
    this.#preservePrivacyIdentity =
      identityOptions.preservePrivacyIdentity === true
  }

  initialize(): Promise<void> {
    if (!this.#initialization) {
      this.#initialization = this.#initialize()
    }
    return this.#initialization
  }

  async getStatus(): Promise<WalletRuntimeStatus> {
    await this.initialize()
    const state = await this.#store.getState()
    const vault = await this.#vault.getMetadata()
    const hasProfile = Boolean(state.walletProfile ?? vault?.profile)
    const storageMode = !hasProfile
      ? 'none'
      : vault?.mode ?? 'legacy'
    const statusProfile = vault
      ? mergeAuthenticatedProfileState(vault.profile, state.walletProfile)
      : state.walletProfile
    return {
      hasProfile,
      unlocked:
        this.#seed !== null &&
        this.#entropy !== null &&
        (!this.#preservePrivacyIdentity ||
          (this.#privacySeed !== null && this.#privacyEntropy !== null)),
      storageMode,
      passwordEnabled: storageMode === 'password',
      requiresRecoveryMigration: storageMode === 'legacy',
      automaticUnlockError: this.#automaticUnlockError,
      profile: statusProfile
    }
  }

  async createWallet(): Promise<RestoreWalletResult> {
    await this.initialize()
    const state = await this.#store.getState()
    if (state.walletProfile || (await this.#vault.getMetadata())) {
      throw new Error('A wallet profile already exists')
    }

    const mnemonic = normalizeMnemonic(generateMnemonic())
    const secrets = deriveSessionSecrets(mnemonic)
    const privacySecrets = this.#preservePrivacyIdentity
      ? deriveSessionSecrets(mnemonic)
      : undefined

    try {
      const createdAt = new Date().toISOString()
      const profile = derivePublicProfile(secrets.seed, {
        createdAt,
        moneroBirthday: createdAt
      })
      // The encrypted vault is committed first. If public-state persistence is
      // interrupted, initialization can rebuild it from the vault profile.
      await this.#vault.createDeviceVault(
        mnemonic,
        profile,
        this.#preservePrivacyIdentity ? mnemonic : undefined
      )
      await this.#store.setWalletProfile(profile)
      this.#replaceSessionSecrets(secrets, privacySecrets, profile.id)
      return { status: await this.getStatus() }
    } catch (error) {
      if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
      if (
        privacySecrets &&
        this.#privacySeed !== privacySecrets.seed
      ) {
        wipeSessionSecrets(privacySecrets)
      }
      throw error
    }
  }

  async restoreWallet(mnemonic: string): Promise<RestoreWalletResult> {
    await this.initialize()
    const state = await this.#store.getState()
    const vault = await this.#vault.getMetadata()
    const normalizedMnemonic = normalizeMnemonic(mnemonic)
    const secrets = deriveSessionSecrets(normalizedMnemonic)
    const privacySecrets =
      this.#preservePrivacyIdentity && !vault
        ? deriveSessionSecrets(normalizedMnemonic)
        : undefined

    try {
      const existingProfile =
        vault?.profile ?? state.walletProfile
      const profile = derivePublicProfile(
        secrets.seed,
        existingProfile
          ? {
              createdAt: existingProfile.createdAt,
              accountIndex: existingProfile.accountIndex,
              ...(existingProfile.moneroBirthday
                ? { moneroBirthday: existingProfile.moneroBirthday }
                : {})
            }
          : undefined
      )
      if (
        !vault &&
        state.walletProfile &&
        state.walletProfile.id !== profile.id
      ) {
        throw new Error(
          'A different wallet profile already exists; ARX will not overwrite it'
        )
      }

      if (vault && vault.profile.id !== profile.id) {
        throw new Error(
          'A different encrypted wallet vault already exists; ARX will not overwrite it'
        )
      }
      if (!vault) {
        await this.#vault.createDeviceVault(
          normalizedMnemonic,
          profile,
          this.#preservePrivacyIdentity ? normalizedMnemonic : undefined
        )
      }
      if (!state.walletProfile) {
        await this.#store.setWalletProfile(profile)
      } else if (state.walletProfile.id !== profile.id) {
        await this.#store.replaceWalletProfile(profile)
      } else if (
        vault &&
        !profilesShareAuthenticatedIdentity(vault.profile, state.walletProfile)
      ) {
        throw new Error(
          'ARX public wallet profile does not match its encrypted vault'
        )
      }
      this.#replaceSessionSecrets(
        secrets,
        privacySecrets,
        vault?.profile.id ?? profile.id
      )
      void this.#transactions
        .reconcileEvmTransactions(profile.id)
        .catch(() => undefined)
      return { status: await this.getStatus() }
    } catch (error) {
      if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
      if (
        privacySecrets &&
        this.#privacySeed !== privacySecrets.seed
      ) {
        wipeSessionSecrets(privacySecrets)
      }
      throw error
    }
  }

  async replaceWallet(
    mnemonic: string,
    password?: string
  ): Promise<RestoreWalletResult> {
    if (this.#preservePrivacyIdentity) {
      return this.replacePublicWalletPreservingPrivacy(mnemonic, password)
    }
    await this.initialize()
    this.#requireSeed()
    const currentProfile = await this.#requireProfile()
    const currentVault = await this.#vault.getMetadata()
    if (!currentVault) {
      throw new Error(
        'Secure the current wallet with its recovery phrase before replacing it'
      )
    }

    const normalizedMnemonic = normalizeMnemonic(mnemonic)
    const secrets = deriveSessionSecrets(normalizedMnemonic)
    try {
      const profile = derivePublicProfile(secrets.seed)
      if (profile.id === currentProfile.id) {
        throw new Error('This recovery phrase already belongs to the active wallet')
      }

      await this.#vault.replaceDeviceVaultWithCommit(
        normalizedMnemonic,
        profile,
        async () => {
          await this.#store.replaceWalletProfile(profile)
        }
      )
      // Commit new in-memory secrets immediately once the vault is replaced so
      // a privacy-lease disposal error can never leave the old seed live.
      this.cancelPendingAuthorizations()
      this.#swaps.dispose()
      this.#derivedPublicAccounts.clear()
      this.#automaticUnlockError = undefined
      this.#replaceSessionSecrets(secrets)
      await this.#portfolioCache?.clear().catch(() => undefined)
      await this.#disposeSessionExtensions().catch(() => undefined)
      await this.#transactions.disposeAndWaitForPrivacyWallet().catch(() => undefined)
      return { status: await this.getStatus() }
    } catch (error) {
      if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
      throw error
    }
  }

  async createNewPublicWalletPreservingPrivacy(
    password?: string
  ): Promise<RestoreWalletResult> {
    return this.replacePublicWalletPreservingPrivacy(
      normalizeMnemonic(generateMnemonic()),
      password
    )
  }

  async replacePublicWalletPreservingPrivacy(
    mnemonic: string,
    password?: string
  ): Promise<RestoreWalletResult> {
    if (!this.#preservePrivacyIdentity) {
      throw new Error(
        'Only the Anonymous profile can replace its public wallet independently'
      )
    }
    await this.initialize()
    this.#requireSeed()
    this.#requirePrivacySeed()
    const currentProfile = await this.#requireProfile()
    const currentVault = await this.#vault.getMetadata()
    if (!currentVault) {
      throw new Error(
        'Secure the current Anonymous wallet before replacing its public identity'
      )
    }

    const normalizedMnemonic = normalizeMnemonic(mnemonic)
    const secrets = deriveSessionSecrets(normalizedMnemonic)
    try {
      const createdAt = new Date().toISOString()
      const profile = derivePublicProfile(secrets.seed, {
        createdAt,
        moneroBirthday: createdAt
      })
      if (profile.id === currentProfile.id) {
        throw new Error(
          'This recovery phrase already belongs to the active Anonymous public wallet'
        )
      }

      await this.#vault.replacePublicMnemonicWithCommit(
        normalizedMnemonic,
        profile,
        password,
        async () => {
          await this.#store.replaceWalletProfile(profile)
        }
      )
      // Commit new in-memory secrets immediately once the vault is replaced so
      // a privacy-lease disposal error can never leave the old seed live.
      this.cancelPendingAuthorizations()
      this.#swaps.dispose()
      this.#derivedPublicAccounts.clear()
      this.#automaticUnlockError = undefined
      // No privacy secret is passed here: the existing in-memory 0zk identity
      // remains live and the vault atomically preserved the same phrase.
      this.#replaceSessionSecrets(secrets)
      await this.#portfolioCache?.clear().catch(() => undefined)
      await this.#disposeSessionExtensions().catch(() => undefined)
      await this.#transactions.disposeAndWaitForPrivacyWallet().catch(() => undefined)
      return { status: await this.getStatus() }
    } catch (error) {
      if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
      throw error
    }
  }

  async unlockWallet(request: WalletUnlockRequest): Promise<RestoreWalletResult> {
    await this.initialize()
    const state = await this.#store.getState()
    const vault = await this.#vault.getMetadata()
    const profile = vault?.profile ?? state.walletProfile
    if (!profile) {
      throw new Error('No wallet profile exists to unlock')
    }

    let mnemonic: string
    let privacyMnemonic: string | undefined
    let privacyProfileId: string | undefined
    if (request.method === 'device') {
      if (vault?.mode !== 'device') {
        throw new Error('This wallet cannot be unlocked automatically')
      }
      const vaultSecrets = await this.#vault.unlockDeviceSecrets()
      mnemonic = vaultSecrets.mnemonic
      privacyMnemonic =
        vaultSecrets.privacyMnemonic ?? vaultSecrets.mnemonic
      privacyProfileId = vaultSecrets.privacyProfileId ?? vault.profile.id
      this.#automaticUnlockError = undefined
    } else if (request.method === 'password') {
      if (vault?.mode !== 'password') {
        throw new Error('This wallet does not have a password')
      }
      const vaultSecrets = await this.#vault.unlockPasswordSecrets(
        request.password
      )
      mnemonic = vaultSecrets.mnemonic
      privacyMnemonic =
        vaultSecrets.privacyMnemonic ?? vaultSecrets.mnemonic
      privacyProfileId = vaultSecrets.privacyProfileId ?? vault.profile.id
      this.#automaticUnlockError = undefined
    } else {
      if (vault?.mode === 'password') {
        throw new Error(
          'Use Change password or Disable password to recover a password-protected wallet'
        )
      }
      if (this.#preservePrivacyIdentity && vault) {
        throw new Error(
          'Unlock Anonymous with Windows so ARX can preserve the separate 0zk identity'
        )
      }
      mnemonic = normalizeMnemonic(request.recoveryPhrase)
      if (this.#preservePrivacyIdentity) {
        privacyMnemonic = mnemonic
        privacyProfileId = profile.id
      }
    }

    const secrets = deriveSessionSecrets(mnemonic)
    const privacySecrets = this.#preservePrivacyIdentity
      ? deriveSessionSecrets(privacyMnemonic ?? mnemonic)
      : undefined
    try {
      this.#assertSeedMatchesProfile(secrets.seed, profile)
      if (request.method === 'recovery') {
        if (!vault) {
          await this.#vault.createDeviceVault(
            mnemonic,
            profile,
            this.#preservePrivacyIdentity ? privacyMnemonic : undefined
          )
        } else {
          await this.#vault.recoverWithMnemonic(mnemonic, profile)
        }
      }
      if (vault) {
        await this.#reconcileAuthenticatedVaultProfile(
          vault.profile,
          secrets.seed,
          request.method === 'recovery'
        )
      } else if (!state.walletProfile) {
        await this.#store.setWalletProfile(profile)
      }
      this.#automaticUnlockError = undefined
      this.#replaceSessionSecrets(
        secrets,
        privacySecrets,
        privacyProfileId ?? vault?.profile.id ?? profile.id
      )
      void this.#transactions
        .reconcileEvmTransactions(profile.id)
        .catch(() => undefined)
      return { status: await this.getStatus() }
    } catch (error) {
      if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
      if (
        privacySecrets &&
        this.#privacySeed !== privacySecrets.seed
      ) {
        wipeSessionSecrets(privacySecrets)
      }
      throw error
    }
  }

  async backupSeed(password?: string): Promise<{ mnemonic: string }> {
    await this.initialize()
    // Locking the wallet must also lock recovery-phrase access. The vault may
    // still be device-decryptable on disk, but that is not an authorization to
    // bypass the explicit in-memory wallet session.
    this.#requireSeed()
    const state = await this.#store.getState()
    const vault = await this.#vault.getMetadata()
    const profile = vault?.profile ?? state.walletProfile
    if (!profile) throw new Error('No wallet profile exists')
    const mnemonic = await this.#vault.revealMnemonic(password)
    const verificationSecrets = this.#assertMnemonicMatchesProfile(
      mnemonic,
      profile
    )
    try {
      if (vault) {
        await this.#reconcileAuthenticatedVaultProfile(
          vault.profile,
          verificationSecrets.seed
        )
      }
    } finally {
      wipeSessionSecrets(verificationSecrets)
    }
    return { mnemonic }
  }

  async backupPrivacySeed(password?: string): Promise<{ mnemonic: string }> {
    await this.initialize()
    if (!this.#preservePrivacyIdentity) {
      throw new Error('The active wallet does not have a separate 0zk identity')
    }
    const sessionSeed = this.#requirePrivacySeed()
    const sessionEntropy = this.#requirePrivacyEntropy()
    const mnemonic = await this.#vault.revealPrivacyMnemonic(password)
    const verification = deriveSessionSecrets(mnemonic)
    try {
      if (
        !verification.seed.equals(sessionSeed) ||
        !verification.entropy.equals(sessionEntropy)
      ) {
        throw new Error(
          'The encrypted 0zk recovery phrase does not match the active private identity'
        )
      }
    } finally {
      wipeSessionSecrets(verification)
    }
    return { mnemonic }
  }

  async setUpPassword(password: string): Promise<WalletRuntimeStatus> {
    await this.initialize()
    this.#requireSeed()
    await this.#vault.enablePassword(password)
    return this.getStatus()
  }

  async changePassword(
    request: ChangeWalletPasswordRequest
  ): Promise<WalletRuntimeStatus> {
    await this.initialize()
    const profile = await this.#requireProfile()
    if (request.authorization.method === 'password') {
      const vaultSecrets = await this.#vault.changePassword(
        request.authorization.password,
        request.newPassword
      )
      const secrets = this.#assertMnemonicMatchesProfile(
        vaultSecrets.mnemonic,
        profile
      )
      const privacySecrets = this.#preservePrivacyIdentity
        ? deriveSessionSecrets(
            vaultSecrets.privacyMnemonic ?? vaultSecrets.mnemonic
          )
        : undefined
      try {
        await this.#reconcileAuthenticatedVaultProfile(profile, secrets.seed)
        this.#replaceSessionSecrets(
          secrets,
          privacySecrets,
          vaultSecrets.privacyProfileId ?? profile.id
        )
      } catch (error) {
        if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
        if (
          privacySecrets &&
          this.#privacySeed !== privacySecrets.seed
        ) {
          wipeSessionSecrets(privacySecrets)
        }
        throw error
      }
    } else {
      await this.#recoverPasswordWithBackups(profile, request.authorization, request.newPassword)
    }
    return this.getStatus()
  }

  async disablePassword(
    request: DisableWalletPasswordRequest
  ): Promise<WalletRuntimeStatus> {
    await this.initialize()
    const profile = await this.#requireProfile()
    if (request.authorization.method === 'password') {
      await this.#vault.disablePassword(request.authorization.password)
      const vaultSecrets = await this.#vault.unlockDeviceSecrets()
      const secrets = this.#assertMnemonicMatchesProfile(
        vaultSecrets.mnemonic,
        profile
      )
      const privacySecrets = this.#preservePrivacyIdentity
        ? deriveSessionSecrets(
            vaultSecrets.privacyMnemonic ?? vaultSecrets.mnemonic
          )
        : undefined
      try {
        await this.#reconcileAuthenticatedVaultProfile(profile, secrets.seed)
        this.#replaceSessionSecrets(
          secrets,
          privacySecrets,
          vaultSecrets.privacyProfileId ?? profile.id
        )
      } catch (error) {
        if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
        if (
          privacySecrets &&
          this.#privacySeed !== privacySecrets.seed
        ) {
          wipeSessionSecrets(privacySecrets)
        }
        throw error
      }
    } else {
      await this.#recoverPasswordWithBackups(profile, request.authorization)
    }
    return this.getStatus()
  }

  async #recoverPasswordWithBackups(
    profile: WalletPublicProfile,
    authorization: Extract<ChangeWalletPasswordRequest['authorization'], { method: 'recovery' }>,
    password?: string
  ): Promise<void> {
    const mnemonic = normalizeMnemonic(authorization.recoveryPhrase)
    const secrets = this.#assertMnemonicMatchesProfile(mnemonic, profile)
    let privacySecrets: SessionSecrets | undefined
    try {
      let privacyProfileId: string | undefined
      if (this.#preservePrivacyIdentity) {
        if (!authorization.privacyRecoveryPhrase) {
          throw new Error('Anonymous password recovery requires both the Anonymous public and 0zk backup phrases')
        }
        const privatePhrase = normalizeMnemonic(authorization.privacyRecoveryPhrase)
        privacySecrets = deriveSessionSecrets(privatePhrase)
        if (this.#privacyEntropy && !this.#privacyEntropy.equals(privacySecrets.entropy)) {
          throw new Error('The 0zk backup phrase does not match this Anonymous wallet')
        }
        privacyProfileId = await this.#vault.recoverAnonymousPassword(
          mnemonic, privatePhrase, profile,
          derivePublicProfile(privacySecrets.seed, { accountIndex: profile.accountIndex }).id,
          this.#privacyEntropy ? this.#privacyProfileId ?? undefined : undefined, password
        )
      } else {
        await this.#vault.recoverWithMnemonic(mnemonic, profile, password)
      }
      await this.#reconcileAuthenticatedVaultProfile(profile, secrets.seed, true)
      this.#replaceSessionSecrets(secrets, privacySecrets, privacyProfileId)
    } catch (error) {
      if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
      if (privacySecrets && this.#privacySeed !== privacySecrets.seed) wipeSessionSecrets(privacySecrets)
      throw error
    }
  }

  async lockWallet(): Promise<WalletRuntimeStatus> {
    // Wipe in-memory secrets synchronously before any await so an active
    // privacy lease or disposal failure can never leave master seeds unlocked.
    this.cancelPendingAuthorizations()
    this.#swaps.dispose()
    this.#derivedPublicAccounts.clear()
    this.#clearSessionSecrets()
    try {
      await this.#disposeSessionExtensions().catch(() => undefined)
      await this.#transactions.disposeAndWaitForPrivacyWallet().catch(() => undefined)
    } finally {
      this.#clearSessionSecrets()
    }
    return this.getStatus()
  }

  async getReceiveAddress(request: {
    assetId: WalletAssetId
    networkId: WalletNetworkId
  }): Promise<WalletReceiveAddress> {
    assertAssetNetwork(request.assetId, request.networkId)
    const profile = await this.#requireProfile()

    const btcAddressType = NETWORK_TO_BTC_ADDRESS_TYPE[request.networkId]
    let currentProfile = profile
    if (btcAddressType) {
      const account = profile.bitcoin[btcAddressType]
      let receiveIndex: number
      try {
        receiveIndex = await this.#resolveBitcoinReceiveIndex(account)
      } catch (error) {
        throw new Error(
          'Unable to verify the next unused Bitcoin receive address',
          { cause: error }
        )
      }
      if (receiveIndex !== account.receiveIndex) {
        currentProfile = {
          ...profile,
          bitcoin: {
            ...profile.bitcoin,
            [btcAddressType]: {
              ...account,
              receiveIndex
            }
          }
        }
        await this.#store.setWalletProfile(currentProfile)
      }
    }
    let utxoLease: UtxoProductAccountLease | undefined
    let privacyLease: PrivacyProductAccountLease | undefined
    const accountOverride =
      isTronWalletNetworkId(request.networkId)
      ? await this.#transactions.deriveTronPublicAccount(
          currentProfile,
          this.getSessionEntropy(),
          request.networkId
        )
      : isWalletCoreProductNetworkId(request.networkId)
        ? await this.#transactions.deriveWalletCoreProductPublicAccount(
            currentProfile,
            this.getSessionEntropy(),
            request.networkId
          )
        : isUtxoProductNetworkId(request.networkId)
          ? (utxoLease =
              await this.#transactions.acquireUtxoProductAccountLease(
                currentProfile,
                this.getSessionSeed(),
                request.networkId
              )).account
          : isPrivacyWalletNetworkId(request.networkId)
            ? (privacyLease =
                await this.#transactions.acquirePrivacyProductAccountLease(
                  currentProfile,
                  this.getSessionSeed(),
                  request.networkId
                )).account
          : undefined
    try {
      const receive = await this.#portfolio.getReceiveAddress(
        currentProfile,
        request.networkId,
        accountOverride,
        request.assetId
      )
      return {
        ...request,
        address: receive.address,
        ...(btcAddressType
          ? { addressType: btcAddressType }
          : {})
      }
    } finally {
      if (utxoLease) {
        this.#transactions.releaseUtxoProductAccountLease(utxoLease)
      }
      if (privacyLease) {
        this.#transactions.releasePrivacyProductAccountLease(privacyLease)
      }
    }
  }

  async exportPrivateKey(request: {
    assetId: WalletAssetId
    networkId: WalletNetworkId
    password?: string
  }): Promise<WalletExportedSecret> {
    assertAssetNetwork(request.assetId, request.networkId)
    const vaultMetadata = await this.#vault.getMetadata()
    if (vaultMetadata?.mode === 'password') {
      if (!request.password) {
        throw new Error('Enter the wallet password to export a private key')
      }
      await this.#vault.unlockPasswordSecrets(request.password)
    }
    const seed = this.#requireSeed()
    const profile = await this.#requireProfile()

    const btcAddressType = NETWORK_TO_BTC_ADDRESS_TYPE[request.networkId]
    if (btcAddressType) {
      const node = deriveBtcPrivateNode(
        seed,
        btcAddressType,
        profile.accountIndex,
        0,
        profile.bitcoin[btcAddressType].receiveIndex
      )
      try {
        return {
          assetId: request.assetId,
          networkId: request.networkId,
          format: 'wif',
          value: node.toWIF()
        }
      } finally {
        wipeBtcPrivateNode(node)
      }
    }

    if (request.networkId === 'solana') {
      const keypair = deriveSolanaKeypair(seed, profile.accountIndex)
      try {
        return {
          assetId: request.assetId,
          networkId: request.networkId,
          format: 'base58-secret-key',
          value: bs58.encode(keypair.secretKey)
        }
      } finally {
        keypair.secretKey.fill(0)
      }
    }

    if (isTronWalletNetworkId(request.networkId)) {
      throw new Error(
        'TRON private-key export is not available until the Wallet Core export boundary is independently verified'
      )
    }

    if (isWalletCoreProductNetworkId(request.networkId)) {
      throw new Error(
        `${request.networkId} private-key export is not available until its Wallet Core export boundary is independently verified`
      )
    }

    if (isUtxoProductNetworkId(request.networkId)) {
      throw new Error(
        `${request.networkId} private-key export is not available from the opaque UTXO signing boundary`
      )
    }

    if (isPrivacyWalletNetworkId(request.networkId)) {
      throw new Error(
        `${request.networkId} secret export is available only through the recovery-phrase backup flow`
      )
    }

    const privateKey = deriveEvmPrivateKey(seed)
    try {
      return {
        assetId: request.assetId,
        networkId: request.networkId,
        format: 'hex-private-key',
        value: `0x${privateKey.toString('hex')}`
      }
    } finally {
      privateKey.fill(0)
    }
  }

  async exportBitcoinXpub(addressType: BtcAddressType): Promise<string> {
    if (!BTC_ADDRESS_TYPES.includes(addressType)) {
      throw new Error('Unsupported Bitcoin address type')
    }
    const profile = await this.#requireProfile()
    return profile.bitcoin[addressType].xpub
  }

  async getAssetCatalog(): Promise<WalletAssetCatalog> {
    const profile = await this.#requireProfile()
    const storedCatalog = await this.#store.getAssetCatalog(profile.id)
    const normalizedCatalog = ensureCustomEvmNativeAssets(storedCatalog)
    const catalog =
      normalizedCatalog === storedCatalog
        ? storedCatalog
        : await this.#store.mutateAssetCatalog(profile.id, (current) =>
            ensureCustomEvmNativeAssets(current)
          )
    const brandedAssets = catalog.customAssets.map(applyCurrentAssetBranding)
    const brandingChanged = brandedAssets.some(
      (asset, index) => asset !== catalog.customAssets[index]
    )
    const nowMs = Date.now()
    const MISSING_LOGO_TTL_MS = 60 * 60_000
    const candidates = brandedAssets
      .filter((asset) => {
        if (asset.logoDataUrl || !trustWalletAssetLogoUrl(asset)) return false
        const lastMissed = this.#missingLogoCheckedAt.get(asset.id)
        return (
          lastMissed === undefined || nowMs - lastMissed >= MISSING_LOGO_TTL_MS
        )
      })
      .slice(0, 16)
    if (candidates.length === 0 && !brandingChanged) return catalog

    const enriched = await Promise.all(
      candidates.map((asset) => this.#customAssets.enrichLogo(asset))
    )
    const logos = new Map(
      enriched.flatMap((asset) => {
        if (asset.logoDataUrl) {
          this.#missingLogoCheckedAt.delete(asset.id)
          return [[asset.id, asset.logoDataUrl] as const]
        }
        this.#missingLogoCheckedAt.set(asset.id, nowMs)
        return []
      })
    )
    if (logos.size === 0 && !brandingChanged) return catalog

    return this.#store.mutateAssetCatalog(profile.id, (current) => ({
      ...current,
      customAssets: current.customAssets.map((asset) => {
        const branded = applyCurrentAssetBranding(asset)
        const logoDataUrl = logos.get(branded.id)
        return logoDataUrl && !branded.logoDataUrl
          ? { ...branded, logoDataUrl }
          : branded
      })
    }))
  }

  /**
   * Returns only profile-owned, previously validated custom EVM definitions.
   * WalletConnect consumes this narrow view so a dApp can never supply or
   * replace the RPC endpoint used by ARX.
   */
  async getCustomEvmNetworks(): Promise<CustomEvmNetworkDefinition[]> {
    const profile = await this.#requireProfile()
    const catalog = ensureCustomEvmNativeAssets(
      await this.#store.getAssetCatalog(profile.id)
    )
    return structuredClone(catalog.customEvmNetworks)
  }

  /**
   * Applies a product default to a fresh asset catalog. Interrupted first-run
   * recovery may explicitly replace built-in visibility, but still preserves
   * every custom asset and its visibility state.
   */
  async initializeAssetVisibility(
    visibleAssetIds: readonly WalletAssetId[],
    replaceBuiltInVisibility = false
  ): Promise<WalletAssetCatalog> {
    const profile = await this.#requireProfile()
    const visible = new Set(visibleAssetIds)
    if (
      visible.size === 0 ||
      [...visible].some(
        (assetId) =>
          !(WALLET_ASSET_IDS as readonly WalletAssetId[]).includes(assetId)
      )
    ) {
      throw new Error('Initial wallet asset visibility is invalid')
    }
    return this.#store.mutateAssetCatalog(profile.id, (catalog) => {
      if (
        !replaceBuiltInVisibility &&
        (catalog.hiddenAssetIds.length > 0 ||
          catalog.customAssets.length > 0 ||
          catalog.customEvmNetworks.length > 0)
      ) {
        return catalog
      }
      const hiddenCustomAssets = catalog.hiddenAssetIds.filter(
        (assetId) =>
          !(WALLET_ASSET_IDS as readonly string[]).includes(assetId)
      )
      return {
        ...catalog,
        hiddenAssetIds: [
          ...WALLET_ASSET_IDS.filter((assetId) => !visible.has(assetId)),
          ...hiddenCustomAssets
        ]
      }
    })
  }

  async refreshCustomAsset(
    request: CustomAssetRefreshRequest
  ): Promise<WalletNetworkSnapshot> {
    const profile = await this.#requireProfile()
    const { asset, customNetwork } = await this.#resolveCustomAsset(
      profile.id,
      request.assetId
    )
    let accountOverride
    if (asset.protocol === 'tron-trc20') {
      accountOverride = await this.#transactions.deriveTronPublicAccount(
        profile,
        this.getSessionEntropy(),
        asset.networkId as TronWalletNetworkId
      )
    } else if (
      asset.protocol === 'ton-jetton' ||
      asset.protocol === 'sui-coin' ||
      asset.protocol === 'aptos-coin' ||
      asset.protocol === 'aptos-fa' ||
      asset.protocol === 'stellar-issued' ||
      asset.protocol === 'xrp-issued'
    ) {
      accountOverride =
        await this.#transactions.deriveWalletCoreProductPublicAccount(
          profile,
          this.getSessionEntropy(),
          asset.networkId as WalletCoreProductNetworkId
        )
    }
    if (asset.protocol === 'evm-native' || asset.protocol === 'evm-erc20') {
      await this.#transactions.reconcileEvmTransactions(profile.id)
    }
    const snapshot = await this.#portfolio.refreshCustomAsset(
      profile,
      asset,
      customNetwork,
      accountOverride
    )
    const resolved =
      asset.protocol !== 'evm-native' && asset.protocol !== 'evm-erc20'
        ? snapshot
        : mergeJournalActivity(
            snapshot,
            await this.#transactions.getEvmWalletActivity(
              profile.id,
              asset.id,
              asset.networkId
            )
          )
    await this.#portfolioCache
      ?.merge(profile.id, {
        updatedAt: resolved.updatedAt,
        networks: [resolved],
        market: []
      })
      .catch(() => undefined)
    return resolved
  }

  async getCachedPortfolio(): Promise<WalletPortfolioSnapshot | null> {
    const profile = await this.#requireProfile()
    const cached = (await this.#portfolioCache?.get(profile.id)) ?? null
    if (!cached) return null
    return mergeKnownMayachainZcashPayouts(
      cached,
      await this.#store.getCrossChainOperations(profile.id),
      false
    )
  }

  async validateRecipient(
    request: WalletRecipientValidationRequest
  ): Promise<WalletRecipientValidationResult> {
    const address = request.address.trim()
    if (!address) {
      return {
        valid: false,
        networkId: request.networkId,
        reason: 'Recipient address is required'
      }
    }

    if ((WALLET_ASSET_IDS as readonly string[]).includes(request.assetId)) {
      if (request.networkId.startsWith('custom-evm-')) {
        throw new Error('A built-in asset cannot use a custom EVM network')
      }
      const assetId = request.assetId as WalletAssetId
      const networkId = request.networkId as WalletNetworkId
      assertAssetNetwork(assetId, networkId)
      return this.#transactions.validateRecipient(networkId, address, assetId)
    }

    const profile = await this.#requireProfile()
    const { asset, customNetwork } = await this.#resolveCustomAsset(
      profile.id,
      request.assetId as CustomAssetId
    )
    if (asset.networkId !== request.networkId) {
      throw new Error(
        `${asset.symbol} is configured on ${asset.networkName}, not ${request.networkId}`
      )
    }
    return this.#transactions.validateCustomAssetRecipient(
      asset,
      customNetwork,
      address
    )
  }

  async previewCustomAssetSend(
    draft: CustomAssetSendDraft
  ): Promise<WalletTransactionPreview> {
    const generation = this.#authorizationGeneration
    const profile = await this.#requireProfile()
    const { asset, customNetwork } = await this.#resolveCustomAsset(
      profile.id,
      draft.assetId
    )
    const usesSeed =
      asset.protocol === 'evm-native' ||
      asset.protocol === 'evm-erc20' ||
      asset.protocol === 'solana-spl'
    return this.#rememberTransactionAuthorization(
      generation,
      this.#transactions.previewCustomAssetSend(
        profile,
        usesSeed ? this.getSessionSeed() : this.getSessionEntropy(),
        asset,
        customNetwork,
        draft
      )
    )
  }

  async addCustomAsset(
    request: AddCustomAssetRequest
  ): Promise<WalletAssetCatalog> {
    const profile = await this.#requireProfile()
    const inspected = await this.#customAssets.inspect(request)
    return this.#store.mutateAssetCatalog(profile.id, (storedCatalog) => {
      const catalog = ensureCustomEvmNativeAssets(storedCatalog)
      const duplicate = catalog.customAssets.find(
        (asset) =>
          asset.networkId === inspected.asset.networkId &&
          asset.adapterAssetId === inspected.asset.adapterAssetId
      )
      if (duplicate) {
        throw new Error(
          `${duplicate.symbol} is already added on ${duplicate.networkName}`
        )
      }

      let customEvmNetworks = catalog.customEvmNetworks
      if (inspected.customEvmNetwork) {
        const existing = customEvmNetworks.find(
          (network) => network.id === inspected.customEvmNetwork?.id
        )
        if (
          existing &&
          (existing.chainId !== inspected.customEvmNetwork.chainId ||
            existing.name !== inspected.customEvmNetwork.name ||
            existing.nativeSymbol !== inspected.customEvmNetwork.nativeSymbol ||
            existing.rpcUrl !== inspected.customEvmNetwork.rpcUrl ||
            existing.explorerUrl !== inspected.customEvmNetwork.explorerUrl)
        ) {
          throw new Error(
            `EVM chain ID ${existing.chainId} is already configured with different endpoints`
          )
        }
        if (!existing) {
          customEvmNetworks = [
            ...customEvmNetworks,
            inspected.customEvmNetwork
          ]
        }
      }

      return ensureCustomEvmNativeAssets({
        ...catalog,
        hiddenAssetIds: catalog.hiddenAssetIds.filter(
          (assetId) => assetId !== inspected.asset.id
        ),
        customAssets: [...catalog.customAssets, inspected.asset],
        customEvmNetworks
      })
    })
  }

  async addCustomEvmNetwork(
    request: AddCustomEvmNetworkRequest
  ): Promise<WalletAssetCatalog> {
    const profile = await this.#requireProfile()
    const inspected = await this.#customAssets.inspectEvmNetwork(request)
    return this.#store.mutateAssetCatalog(profile.id, (storedCatalog) => {
      const catalog = ensureCustomEvmNativeAssets(storedCatalog)
      const existing = catalog.customEvmNetworks.find(
        (network) =>
          network.id === inspected.network.id ||
          network.chainId === inspected.network.chainId
      )
      if (existing) {
        throw new Error(
          `${existing.name} (chain ID ${existing.chainId}) is already added`
        )
      }
      const hostAssetId = customEvmNativeHostAssetId(
        inspected.network.nativeSymbol
      )
      return {
        ...catalog,
        hiddenAssetIds: catalog.hiddenAssetIds.filter(
          (assetId) =>
            assetId !== inspected.nativeAsset.id && assetId !== hostAssetId
        ),
        customAssets: [...catalog.customAssets, inspected.nativeAsset],
        customEvmNetworks: [
          ...catalog.customEvmNetworks,
          inspected.network
        ]
      }
    })
  }

  async removeCustomEvmNetwork(
    request: RemoveCustomEvmNetworkRequest
  ): Promise<WalletAssetCatalog> {
    const profile = await this.#requireProfile()
    return this.#store.mutateAssetCatalog(profile.id, (storedCatalog) => {
      const catalog = ensureCustomEvmNativeAssets(storedCatalog)
      const network = catalog.customEvmNetworks.find(
        (candidate) => candidate.id === request.networkId
      )
      if (!network) throw new Error('Custom EVM chain is not in this wallet')
      const attachedTokens = catalog.customAssets.filter(
        (asset) =>
          asset.networkId === network.id && asset.protocol !== 'evm-native'
      )
      if (attachedTokens.length > 0) {
        throw new Error(
          `Remove ${attachedTokens.length === 1 ? attachedTokens[0].symbol : `${attachedTokens.length} custom tokens`} from ${network.name} before deleting the chain`
        )
      }
      const removedAssetIds = new Set(
        catalog.customAssets
          .filter(
            (asset) =>
              asset.networkId === network.id && asset.protocol === 'evm-native'
          )
          .map((asset) => asset.id)
      )
      return {
        ...catalog,
        hiddenAssetIds: catalog.hiddenAssetIds.filter(
          (assetId) => !removedAssetIds.has(assetId as CustomAssetId)
        ),
        customAssets: catalog.customAssets.filter(
          (asset) => asset.networkId !== network.id
        ),
        customEvmNetworks: catalog.customEvmNetworks.filter(
          (candidate) => candidate.id !== network.id
        )
      }
    })
  }

  async removeCustomAsset(
    request: RemoveCustomAssetRequest
  ): Promise<WalletAssetCatalog> {
    const profile = await this.#requireProfile()
    return this.#store.mutateAssetCatalog(profile.id, (catalog) => {
      const removed = catalog.customAssets.find(
        (asset) => asset.id === request.assetId
      )
      if (!removed) throw new Error('Custom asset is not in this wallet')
      if (removed.protocol === 'evm-native') {
        throw new Error('Delete the custom EVM chain instead of its native coin')
      }
      const customAssets = catalog.customAssets.filter(
        (asset) => asset.id !== request.assetId
      )
      return {
        ...catalog,
        hiddenAssetIds: catalog.hiddenAssetIds.filter(
          (assetId) => assetId !== request.assetId
        ),
        customAssets
      }
    })
  }

  async setAssetVisibility(
    request: SetAssetVisibilityRequest
  ): Promise<WalletAssetCatalog> {
    const profile = await this.#requireProfile()
    return this.#store.mutateAssetCatalog(profile.id, (catalog) => {
      const customExists = catalog.customAssets.some(
        (asset) => asset.id === request.assetId
      )
      const builtInExists = (WALLET_ASSET_IDS as readonly string[]).includes(
        request.assetId
      )
      if (!customExists && !builtInExists) {
        throw new Error('Asset is not in this wallet')
      }
      const hidden = new Set(catalog.hiddenAssetIds)
      if (request.visible) {
        hidden.delete(request.assetId)
      } else {
        const totalAssets = WALLET_ASSET_IDS.length + catalog.customAssets.length
        if (hidden.size >= totalAssets - 1 && !hidden.has(request.assetId)) {
          throw new Error('At least one asset must remain visible')
        }
        hidden.add(request.assetId)
      }
      return { ...catalog, hiddenAssetIds: [...hidden] }
    })
  }

  async refreshPortfolio(
    request: WalletRefreshRequest = {}
  ): Promise<WalletPortfolioSnapshot> {
    const profile = await this.#requireProfile()
    const accountOverrides: WalletAccountOverrides = {}
    const wantsNetwork = (networkId: WalletNetworkId): boolean =>
      !request.networkIds ||
      request.networkIds.length === 0 ||
      request.networkIds.includes(networkId)
    const wantsAsset = (assetId: WalletAssetId): boolean =>
      !request.assetIds ||
      request.assetIds.length === 0 ||
      request.assetIds.includes(assetId)
    const shouldRefreshTron =
      (wantsAsset('usdt') || wantsAsset('trx')) &&
      this.#seed !== null &&
      this.#entropy !== null
    if (shouldRefreshTron) {
      for (const networkId of TRON_WALLET_NETWORK_IDS) {
        if (!wantsNetwork(networkId)) continue
        const cacheKey = `${profile.id}:${networkId}`
        const cached = this.#derivedPublicAccounts.get(cacheKey)
        if (cached) {
          accountOverrides[networkId] = cached
          continue
        }
        try {
          const derived = await this.#transactions.deriveTronPublicAccount(
            profile,
            this.getSessionEntropy(),
            networkId
          )
          this.#derivedPublicAccounts.set(cacheKey, derived)
          accountOverrides[networkId] = derived
        } catch {
          // Isolate per-network derivation failure so remaining chains still refresh.
        }
      }
    }
    const utxoLeases: UtxoProductAccountLease[] = []
    const privacyLeases: PrivacyProductAccountLease[] = []
    const openedPrivacyNetworks = new Set<WalletNetworkId>()
    try {
      if (this.#seed !== null && this.#entropy !== null) {
        const selectedAssets =
          request.assetIds && request.assetIds.length > 0
            ? request.assetIds
            : ([
                'ton',
                'xrp',
                'sui',
                'xlm',
                'apt',
                'rune',
                'cacao',
                'doge',
                'ltc',
                'bch',
                'xmr',
                'zec',
                'zec-unshielded'
              ] as const)
        for (const assetId of selectedAssets) {
          for (const networkId of walletCoreProductNetworksForAsset(assetId)) {
            if (!wantsNetwork(networkId)) continue
            const cacheKey = `${profile.id}:${networkId}`
            const cached = this.#derivedPublicAccounts.get(cacheKey)
            if (cached) {
              accountOverrides[networkId] = cached
              continue
            }
            try {
              const derived =
                await this.#transactions.deriveWalletCoreProductPublicAccount(
                  profile,
                  this.getSessionEntropy(),
                  networkId
                )
              this.#derivedPublicAccounts.set(cacheKey, derived)
              accountOverrides[networkId] = derived
            } catch {
              // Isolate single-chain WalletCore failure from the rest of the portfolio.
            }
          }
          for (const networkId of utxoProductNetworksForAsset(assetId)) {
            if (!wantsNetwork(networkId)) continue
            try {
              const lease =
                await this.#transactions.acquireUtxoProductAccountLease(
                  profile,
                  this.getSessionSeed(),
                  networkId
                )
              utxoLeases.push(lease)
              accountOverrides[networkId] = lease.account
            } catch {
              // Isolate UTXO lease failure from other assets.
            }
          }
          for (const networkId of privacyProductNetworksForAsset(assetId)) {
            if (!wantsNetwork(networkId)) continue
            if (openedPrivacyNetworks.has(networkId)) continue
            try {
              const lease =
                await this.#transactions.acquirePrivacyProductAccountLease(
                  profile,
                  this.getSessionSeed(),
                  networkId
                )
              privacyLeases.push(lease)
              openedPrivacyNetworks.add(networkId)
              accountOverrides[networkId] = lease.account
            } catch {
              // Isolate privacy sidecar contention/startup failure from other assets.
            }
          }
        }
      }
      await Promise.all(request.includeHistory === false ? [] : [
        wantsAsset('eth') ||
        wantsAsset('usdt') ||
        wantsAsset('usdc') ||
        wantsAsset('dai') ||
        wantsAsset('bnb') ||
        wantsAsset('pol') ||
        wantsAsset('avax') ||
        wantsAsset('hype') ||
        wantsAsset('xpl') ||
        wantsAsset('mon')
          ? this.#transactions.reconcileEvmTransactions(profile.id)
          : Promise.resolve(),
        wantsAsset('usdt') || wantsAsset('trx')
          ? this.#transactions.reconcileTronTransactions(profile.id)
          : Promise.resolve(),
        wantsAsset('xrp')
          ? this.#transactions.reconcileXrpTransactions(profile.id)
          : Promise.resolve()
      ])
      const snapshot = await this.#portfolio.refresh(
        profile,
        request,
        accountOverrides
      )
      const networks = await Promise.all(
        snapshot.networks.map(async (network) => {
          if (
            network.assetId.startsWith('custom-') ||
            network.networkId.startsWith('custom-evm-')
          ) {
            return network
          }
          const assetId = network.assetId as WalletAssetId
          const networkId = network.networkId as WalletNetworkId
          const journalActivity = getEvmNetworkConfig(networkId)
            ? await this.#transactions.getEvmWalletActivity(
                profile.id,
                assetId,
                networkId
              )
            : isTronWalletNetworkId(networkId) &&
                (assetId === 'trx' || assetId === 'usdt')
              ? await this.#transactions.getTronWalletActivity(
                  profile.id,
                  assetId,
                  networkId
                )
              : networkId === 'xrp-mainnet' &&
                  assetId === 'xrp'
                  ? await this.#transactions.getXrpWalletActivity(
                    profile.id,
                    networkId
                  )
              : []
          if (journalActivity.length === 0) return network
          return mergeJournalActivity(network, journalActivity)
        })
      )
      const resolved = wantsAsset('zec') || wantsAsset('zec-unshielded')
        ? mergeKnownMayachainZcashPayouts(
            { ...snapshot, networks },
            await this.#store.getCrossChainOperations(profile.id),
            request.includeHistory !== false
          )
        : { ...snapshot, networks }
      await this.#portfolioCache
        ?.merge(profile.id, resolved)
        .catch(() => undefined)
      return resolved
    } finally {
      for (const lease of utxoLeases) {
        this.#transactions.releaseUtxoProductAccountLease(lease)
      }
      for (const lease of privacyLeases) {
        this.#transactions.releasePrivacyProductAccountLease(lease)
      }
    }
  }

  async previewSend(draft: WalletSendDraft): Promise<WalletTransactionPreview> {
    const generation = this.#authorizationGeneration
    assertAssetNetwork(draft.assetId, draft.networkId)
    if (isTronWalletNetworkId(draft.networkId)) {
      if (draft.assetId !== 'trx' && draft.assetId !== 'usdt') {
        throw new Error(`${draft.assetId.toUpperCase()} is not configured on TRON`)
      }
      return this.#rememberTransactionAuthorization(
        generation,
        this.#transactions.previewTronWalletSend(
          await this.#requireProfile(),
          this.getSessionEntropy(),
          {
            ...draft,
            networkId: draft.networkId,
            assetId: draft.assetId
          }
        )
      )
    }
    if (isWalletCoreProductNetworkId(draft.networkId)) {
      return this.#rememberTransactionAuthorization(
        generation,
        this.#transactions.previewWalletCoreProductSend(
          await this.#requireProfile(),
          this.getSessionEntropy(),
          {
            ...draft,
            networkId: draft.networkId
          }
        )
      )
    }
    if (isUtxoProductNetworkId(draft.networkId)) {
      return this.#rememberTransactionAuthorization(
        generation,
        this.#transactions.previewUtxoProductSend(
          await this.#requireProfile(),
          this.getSessionSeed(),
          {
            ...draft,
            networkId: draft.networkId,
            assetId: draft.assetId as 'doge' | 'ltc' | 'bch'
          }
        )
      )
    }
    if (isPrivacyWalletNetworkId(draft.networkId)) {
      return this.#rememberTransactionAuthorization(
        generation,
        this.#transactions.previewPrivacyProductSend(
          await this.#requireProfile(),
          this.getSessionSeed(),
          { ...draft, networkId: draft.networkId }
        )
      )
    }
    return this.#rememberTransactionAuthorization(
      generation,
      this.#transactions.previewSend(
        await this.#requireProfile(),
        this.getSessionSeed(),
        draft
      )
    )
  }

  async previewWalletConnectTransaction(
    request: Omit<EvmWalletConnectTransactionRequest, 'signingKey'>,
    customNetwork?: CustomEvmNetworkDefinition
  ): Promise<WalletTransactionPreview> {
    const generation = this.#authorizationGeneration
    return this.#rememberTransactionAuthorization(
      generation,
      this.#transactions.previewWalletConnectTransaction(
        await this.#requireProfile(),
        this.getSessionSeed(),
        request,
        customNetwork
      ),
      'walletconnect'
    )
  }

  async previewWalletConnectSend(
    draft: WalletSendDraft
  ): Promise<WalletTransactionPreview> {
    const preview = await this.previewSend(draft)
    const authorization = this.#transactionAuthorizations.get(preview.id)
    if (!authorization || authorization.owner !== 'direct') {
      this.#transactions.cancel(preview.id)
      throw new Error('WalletConnect send preview lost its authorization binding')
    }
    authorization.owner = 'walletconnect'
    return preview
  }

  async previewWalletConnectSolanaTransaction(request: {
    serializedTransaction: Uint8Array
    expectedSigner: string
    broadcast: boolean
  }): Promise<WalletTransactionPreview> {
    const generation = this.#authorizationGeneration
    return this.#rememberTransactionAuthorization(
      generation,
      this.#transactions.previewWalletConnectSolanaTransaction(
        await this.#requireProfile(),
        this.getSessionSeed(),
        request
      ),
      'walletconnect'
    )
  }

  async signWalletConnectTransaction(
    previewId: string
  ): Promise<WalletSignedTransactionResult> {
    this.#requireSeed()
    this.getTransactionAuthorization(previewId, 'walletconnect')
    this.#transactionAuthorizations.delete(previewId)
    return await this.#transactions.signOnly(previewId)
  }

  async signWalletConnectPersonalMessage(request: {
    address: string
    payload: string
  }): Promise<string> {
    const profile = await this.#requireProfile()
    if (
      getAddress(request.address) !== getAddress(profile.evmAddress)
    ) {
      throw new Error(
        'WalletConnect signing address does not match the bound wallet profile'
      )
    }
    if (Buffer.byteLength(request.payload, 'utf8') > 64 * 1024) {
      throw new Error('WalletConnect message exceeds the 64 KiB signing limit')
    }

    const seed = this.getSessionSeed()
    let privateKey: Buffer | null = null
    try {
      privateKey = deriveEvmPrivateKey(seed)
    } finally {
      seed.fill(0)
    }
    try {
      const signer = new Wallet(`0x${privateKey.toString('hex')}`)
      if (getAddress(signer.address) !== getAddress(profile.evmAddress)) {
        throw new Error('WalletConnect signing key did not match the wallet profile')
      }
      const message =
        isHexString(request.payload) && request.payload.length % 2 === 0
          ? getBytes(request.payload)
          : request.payload
      return await signer.signMessage(message)
    } finally {
      privateKey.fill(0)
    }
  }

  async signWalletConnectSolanaMessage(request: {
    address: string
    payload: Uint8Array
  }): Promise<string> {
    const profile = await this.#requireProfile()
    if (request.address !== profile.solanaAddress) {
      throw new Error(
        'WalletConnect Solana signer does not match the bound wallet profile'
      )
    }
    if (
      !(request.payload instanceof Uint8Array) ||
      request.payload.byteLength === 0 ||
      request.payload.byteLength > 64 * 1024
    ) {
      throw new Error('WalletConnect Solana message exceeds the 64 KiB signing limit')
    }
    const seed = this.getSessionSeed()
    let keypair: ReturnType<typeof deriveSolanaKeypair>
    try {
      keypair = deriveSolanaKeypair(seed, profile.accountIndex)
    } finally {
      seed.fill(0)
    }
    try {
      if (keypair.publicKey.toBase58() !== profile.solanaAddress) {
        throw new Error(
          'WalletConnect Solana signing key did not match the wallet profile'
        )
      }
      return bs58.encode(
        nacl.sign.detached(request.payload, keypair.secretKey)
      )
    } finally {
      keypair.secretKey.fill(0)
    }
  }

  async signWalletConnectTypedData(request: {
    address: string
    expectedChainId: number
    domain: TypedDataDomain
    types: Record<string, TypedDataField[]>
    primaryType: string
    message: Record<string, unknown>
  }): Promise<string> {
    const profile = await this.#requireProfile()
    if (
      getAddress(request.address) !== getAddress(profile.evmAddress)
    ) {
      throw new Error(
        'WalletConnect signing address does not match the bound wallet profile'
      )
    }
    const types = Object.fromEntries(
      Object.entries(request.types).filter(([name]) => name !== 'EIP712Domain')
    )
    const encoder = TypedDataEncoder.from(types)
    if (encoder.primaryType !== request.primaryType) {
      throw new Error('WalletConnect typed-data primary type is inconsistent')
    }
    if (
      request.domain.chainId === undefined ||
      request.domain.chainId === null ||
      BigInt(request.domain.chainId) !== BigInt(request.expectedChainId)
    ) {
      throw new Error(
        'WalletConnect typed-data domain must bind the authorized session chain'
      )
    }
    if (
      Buffer.byteLength(
        JSON.stringify({
          domain: request.domain,
          types,
          primaryType: request.primaryType,
          message: request.message
        }),
        'utf8'
      ) >
      128 * 1024
    ) {
      throw new Error('WalletConnect typed data exceeds the 128 KiB signing limit')
    }

    const seed = this.getSessionSeed()
    let privateKey: Buffer | null = null
    try {
      privateKey = deriveEvmPrivateKey(seed)
    } finally {
      seed.fill(0)
    }
    try {
      const signer = new Wallet(`0x${privateKey.toString('hex')}`)
      if (getAddress(signer.address) !== getAddress(profile.evmAddress)) {
        throw new Error('WalletConnect signing key did not match the wallet profile')
      }
      return await signer.signTypedData(request.domain, types, request.message)
    } finally {
      privateKey.fill(0)
    }
  }

  async previewZcashPoolTransfer(
    direction: ZcashPoolTransferDirection
  ): Promise<WalletTransactionPreview> {
    const generation = this.#authorizationGeneration
    return this.#rememberTransactionAuthorization(
      generation,
      this.#transactions.previewZcashPoolTransfer(
        await this.#requireProfile(),
        this.getSessionSeed(),
        direction
      )
    )
  }

  async previewTronSend(
    draft: TronWalletSendDraft
  ): Promise<PreparedTransactionPreview> {
    return this.#transactions.previewTronSend(
      await this.#requireProfile(),
      this.getSessionEntropy(),
      draft
    )
  }

  async previewSweep(draft: WalletSweepDraft): Promise<WalletTransactionPreview> {
    const generation = this.#authorizationGeneration
    assertAssetNetwork(draft.assetId, draft.networkId)
    if (isTronWalletNetworkId(draft.networkId)) {
      throw new Error(
        'Move funds for TRON is disabled until imported keys use the verified Wallet Core signer boundary'
      )
    }
    if (isWalletCoreProductNetworkId(draft.networkId)) {
      throw new Error(
        `Move funds for ${draft.networkId} is disabled until imported keys use the verified Wallet Core signer boundary`
      )
    }
    if (isUtxoProductNetworkId(draft.networkId)) {
      return this.#rememberTransactionAuthorization(
        generation,
        this.#transactions.previewUtxoProductSweep(
          await this.#requireProfile(),
          this.getSessionSeed(),
          {
            ...draft,
            networkId: draft.networkId
          }
        )
      )
    }
    if (isPrivacyWalletNetworkId(draft.networkId)) {
      throw new Error(
        `Move funds for ${draft.networkId} is disabled; restore the recovery phrase instead`
      )
    }
    return this.#rememberTransactionAuthorization(
      generation,
      this.#transactions.previewSweep(
        await this.#requireProfile(),
        draft
      )
    )
  }

  getTransactionAuthorization(
    previewId: string,
    owner: 'direct' | 'walletconnect' = 'direct'
  ): WalletTransactionPreview {
    this.#requireSeed()
    const authorization = this.#transactionAuthorizations.get(previewId)
    if (!authorization) {
      throw new Error('The transaction preview expired; build a fresh preview')
    }
    if (authorization.owner !== owner) {
      throw new Error('The transaction preview belongs to a different approval channel')
    }
    if (Date.parse(authorization.preview.expiresAt) <= Date.now()) {
      this.#transactionAuthorizations.delete(previewId)
      throw new Error('The transaction preview expired; build a fresh preview')
    }
    return structuredClone(authorization.preview)
  }

  async confirmTransaction(
    previewId: string,
    owner: 'direct' | 'walletconnect' = 'direct'
  ): Promise<WalletBroadcastResult> {
    this.#requireSeed()
    this.getTransactionAuthorization(previewId, owner)
    this.#transactionAuthorizations.delete(previewId)
    return await this.#transactions.confirm(previewId)
  }

  cancelTransaction(
    previewId: string,
    owner: 'direct' | 'walletconnect' = 'direct'
  ): void {
    const authorization = this.#transactionAuthorizations.get(previewId)
    if (authorization && authorization.owner !== owner) return
    this.#transactionAuthorizations.delete(previewId)
    this.#transactions.cancel(previewId)
  }

  /** Discard renderer/MCP previews when the visible wallet profile changes. */
  cancelPendingAuthorizations(): void {
    this.#authorizationGeneration++
    for (const previewId of this.#transactionAuthorizations.keys()) {
      this.#transactions.cancel(previewId)
    }
    this.#transactionAuthorizations.clear()
    this.#swapAuthorizations.clear()
  }

  async previewEvmPendingTransactionAction(
    request: EvmPendingTransactionActionRequest
  ): Promise<WalletTransactionPreview> {
    const generation = this.#authorizationGeneration
    return this.#rememberTransactionAuthorization(
      generation,
      this.#transactions.previewEvmPendingTransactionAction(
        await this.#requireProfile(),
        this.getSessionSeed(),
        request
      )
    )
  }

  async getSwapSettings(): Promise<SwapLocalSettings> {
    const state = await this.#store.getState()
    return state.swapSettings
  }

  async updateSwapSettings(
    patch: Partial<SwapLocalSettings>
  ): Promise<SwapLocalSettings> {
    return this.#store.updateSwapSettings(patch)
  }

  getSwapCapabilities(): SwapCapabilities {
    return this.#swaps.getCapabilities()
  }

  async getSwapQuote(request: SwapQuoteRequest): Promise<SwapQuote> {
    const generation = this.#authorizationGeneration
    const keyMaterial =
      this.#seed && this.#entropy
        ? { seed: this.getSessionSeed(), entropy: this.getSessionEntropy() }
        : undefined
    try {
      const quote = await this.#swaps.quote(
        await this.#requireProfile(),
        request,
        keyMaterial
      )
      if (generation !== this.#authorizationGeneration) {
        throw new Error('Wallet changed while preparing the quote; request a fresh quote')
      }
      for (const [id, previous] of this.#swapAuthorizations) {
        if (Date.parse(previous.expiresAt) <= Date.now()) this.#swapAuthorizations.delete(id)
      }
      this.#swapAuthorizations.set(quote.id, structuredClone(quote))
      return quote
    } finally {
      wipeSwapWalletKeyMaterial(keyMaterial)
    }
  }

  getSwapAuthorization(quoteId: string): SwapQuote {
    this.#requireSeed()
    const quote = this.#swapAuthorizations.get(quoteId)
    if (!quote || Date.parse(quote.expiresAt) <= Date.now()) {
      this.#swapAuthorizations.delete(quoteId)
      throw new Error('The quote expired; request a fresh quote')
    }
    return structuredClone(quote)
  }

  async executeSwap(quoteId: string): Promise<SwapTransactionResult> {
    const profile = await this.#requireProfile()
    this.getSwapAuthorization(quoteId)
    this.#swapAuthorizations.delete(quoteId)
    return this.#swaps.execute(
      profile,
      this.getSessionSeed(),
      quoteId,
      this.getSessionEntropy()
    )
  }

  async getSwapHistory(): Promise<SwapHistoryItem[]> {
    const profile = await this.#requireProfile()
    return this.#seed && this.#entropy
      ? this.#swaps.getHistory(profile, this.getSessionSeed())
      : this.#swaps.getHistory()
  }

  async reconcileEthereumSwap(
    operationId: string
  ): Promise<DirectEvmSwapRecovery> {
    const profile = await this.#requireProfile()
    const seed = this.getSessionSeed()
    const reconcile = this.#swaps.reconcileDirectEvmSwap
    if (!reconcile) {
      seed.fill(0)
      throw new Error('Direct Ethereum swap recovery is unavailable')
    }
    return reconcile.call(
      this.#swaps,
      profile,
      seed,
      'ethereum',
      operationId
    )
  }

  dispose(): void {
    void this.#disposeSessionExtensions()
    this.#portfolio.dispose()
    this.#transactions.dispose()
    this.#swaps.dispose()
    void this.#portfolioCache?.flush().catch(() => undefined)
    this.#clearSessionSecrets()
  }

  async disposeAndWaitForPrivacyWallet(): Promise<void> {
    await this.#disposeSessionExtensions()
    this.#portfolio.dispose()
    await this.#transactions.disposeAndWaitForPrivacyWallet()
    await this.#portfolioCache?.flush().catch(() => undefined)
    this.#swaps.dispose()
    this.#clearSessionSecrets()
  }

  registerSessionDisposer(disposer: () => void | Promise<void>): () => void {
    this.#sessionDisposers.add(disposer)
    return () => {
      this.#sessionDisposers.delete(disposer)
    }
  }

  getSessionSeed(): Buffer {
    return Buffer.from(this.#requireSeed())
  }

  getSessionEntropy(): Buffer {
    return Buffer.from(this.#requireEntropy())
  }

  getPrivacySessionSeed(): Buffer {
    return Buffer.from(this.#requirePrivacySeed())
  }

  getPrivacySessionEntropy(): Buffer {
    return Buffer.from(this.#requirePrivacyEntropy())
  }

  getPrivacyProfileId(): string {
    this.#requirePrivacySeed()
    if (!this.#privacyProfileId) {
      throw new Error('Anonymous 0zk profile identity is unavailable')
    }
    return this.#privacyProfileId
  }

  async runEthereumExclusive<T>(
    operation: (profile: WalletPublicProfile) => Promise<T>
  ): Promise<T> {
    this.#requireSeed()
    const profile = await this.#requireProfile()
    return this.#evmTransactions.runExclusive(
      'ethereum',
      profile.evmAddress,
      () => operation(structuredClone(profile))
    )
  }

  #requireSeed(): Buffer {
    if (!this.#seed || !this.#entropy) {
      throw new Error(
        'Wallet is locked; unlock it before using signing keys'
      )
    }
    return this.#seed
  }

  #requireEntropy(): Buffer {
    if (!this.#seed || !this.#entropy) {
      throw new Error(
        'Wallet is locked; unlock it before using signing keys'
      )
    }
    return this.#entropy
  }

  #requirePrivacySeed(): Buffer {
    if (!this.#privacySeed || !this.#privacyEntropy) {
      throw new Error(
        'Anonymous 0zk identity is locked; unlock it before using private funds'
      )
    }
    return this.#privacySeed
  }

  #requirePrivacyEntropy(): Buffer {
    if (!this.#privacySeed || !this.#privacyEntropy) {
      throw new Error(
        'Anonymous 0zk identity is locked; unlock it before using private funds'
      )
    }
    return this.#privacyEntropy
  }

  #replaceSessionSecrets(
    secrets: SessionSecrets,
    privacySecrets?: SessionSecrets,
    privacyProfileId?: string
  ): void {
    if (
      this.#preservePrivacyIdentity &&
      !privacySecrets &&
      (!this.#privacySeed || !this.#privacyEntropy)
    ) {
      throw new Error('Anonymous 0zk session identity is unavailable')
    }
    const previousSeed = this.#seed
    const previousEntropy = this.#entropy
    const previousPrivacySeed = this.#privacySeed
    const previousPrivacyEntropy = this.#privacyEntropy
    this.#swaps.resumeSession?.()
    this.#seed = secrets.seed
    this.#entropy = secrets.entropy
    if (this.#preservePrivacyIdentity && privacySecrets) {
      this.#privacySeed = privacySecrets.seed
      this.#privacyEntropy = privacySecrets.entropy
      this.#privacyProfileId =
        privacyProfileId ?? derivePublicProfile(privacySecrets.seed).id
    }
    if (previousSeed && previousSeed !== secrets.seed) previousSeed.fill(0)
    if (previousEntropy && previousEntropy !== secrets.entropy) {
      previousEntropy.fill(0)
    }
    if (
      privacySecrets &&
      previousPrivacySeed &&
      previousPrivacySeed !== privacySecrets.seed
    ) {
      previousPrivacySeed.fill(0)
    }
    if (
      privacySecrets &&
      previousPrivacyEntropy &&
      previousPrivacyEntropy !== privacySecrets.entropy
    ) {
      previousPrivacyEntropy.fill(0)
    }
    this.#scheduleAutomaticSwapRecovery()
  }

  #disposeSessionExtensions(): Promise<void> {
    if (this.#sessionDisposal) return this.#sessionDisposal
    const disposers = [...this.#sessionDisposers]
    this.#sessionDisposal = Promise.allSettled(
      disposers.map((dispose) => Promise.resolve().then(dispose))
    )
      .then(() => undefined)
      .finally(() => {
        this.#sessionDisposal = undefined
      })
    return this.#sessionDisposal
  }

  #scheduleAutomaticSwapRecovery(delayMs = 0): void {
    if (this.#automaticRecoveryTimer !== undefined) {
      clearTimeout(this.#automaticRecoveryTimer)
      this.#automaticRecoveryTimer = undefined
    }
    if (!this.#seed || !this.#entropy) return
    this.#automaticRecoveryTimer = setTimeout(() => {
      this.#automaticRecoveryTimer = undefined
      void this.#runAutomaticSwapRecovery()
    }, delayMs)
  }

  async #runAutomaticSwapRecovery(): Promise<void> {
    if (this.#automaticRecoveryRunning || !this.#seed || !this.#entropy) return
    this.#automaticRecoveryRunning = true
    const seed = Buffer.from(this.#seed)
    let retry = false
    const needsRecovery = (operation: CrossChainSwapOperation): boolean => {
      if (operation.version !== 2) return false
      if (
        operation.providerId === 'mayachain' &&
        operation.destinationNetworkId === 'zcash-mainnet'
      ) {
        return (
          !['refunded', 'failed'].includes(operation.status) &&
          operation.zcashDestinationShielding?.status !== 'confirmed'
        )
      }
      return false
    }
    try {
      const profile = await this.#requireProfile()
      const operations = await this.#store.getCrossChainOperations(profile.id)
      if (operations.some(needsRecovery)) {
        const recoverySeed = Buffer.from(seed)
        try {
          await this.#swaps.getHistory(profile, recoverySeed)
        } finally {
          recoverySeed.fill(0)
        }
      }
      retry = (
        await this.#store.getCrossChainOperations(profile.id)
      ).some(needsRecovery)
    } catch {
      retry = true
    } finally {
      seed.fill(0)
      this.#automaticRecoveryRunning = false
      if (retry && this.#seed && this.#entropy) {
        this.#scheduleAutomaticSwapRecovery(
          AUTOMATIC_SWAP_RECOVERY_RETRY_MS
        )
      }
    }
  }

  #clearSessionSecrets(): void {
    // The transaction service has already disposed its previews and leases.
    this.#authorizationGeneration++
    this.#transactionAuthorizations.clear()
    this.#swapAuthorizations.clear()
    if (this.#automaticRecoveryTimer !== undefined) {
      clearTimeout(this.#automaticRecoveryTimer)
      this.#automaticRecoveryTimer = undefined
    }
    this.#seed?.fill(0)
    this.#entropy?.fill(0)
    this.#privacySeed?.fill(0)
    this.#privacyEntropy?.fill(0)
    this.#seed = null
    this.#entropy = null
    this.#privacySeed = null
    this.#privacyEntropy = null
    this.#privacyProfileId = null
  }

  async #rememberTransactionAuthorization(
    generation: number,
    pending: Promise<WalletTransactionPreview>,
    owner: 'direct' | 'walletconnect' = 'direct'
  ): Promise<WalletTransactionPreview> {
    const preview = await pending
    if (generation !== this.#authorizationGeneration) {
      this.#transactions.cancel(preview.id)
      throw new Error('Wallet changed while preparing the transaction; request a fresh preview')
    }
    this.#transactionAuthorizations.set(preview.id, {
      preview: structuredClone(preview),
      owner
    })
    return preview
  }

  async #resolveCustomAsset(
    profileId: string,
    assetId: CustomAssetId
  ): Promise<{
    asset: CustomAssetDefinition
    customNetwork?: CustomEvmNetworkDefinition
  }> {
    const catalog = await this.#store.getAssetCatalog(profileId)
    const asset = catalog.customAssets.find(
      (candidate) => candidate.id === assetId
    )
    if (!asset) throw new Error('Custom asset is not in this wallet profile')
    const customNetwork = asset.networkId.startsWith('custom-evm-')
      ? catalog.customEvmNetworks.find(
          (candidate) => candidate.id === asset.networkId
        )
      : undefined
    if (asset.networkId.startsWith('custom-evm-') && !customNetwork) {
      throw new Error('The custom EVM network definition is unavailable')
    }
    return { asset, customNetwork }
  }

  async #initialize(): Promise<void> {
    await Promise.all([
      this.#portfolio.initialize(),
      this.#transactions.initialize()
    ])
    const vault = await this.#vault.getMetadata()
    if (!vault) return

    if (vault.mode === 'device') {
      try {
        const vaultSecrets = await this.#vault.unlockDeviceSecrets()
        const secrets = this.#assertMnemonicMatchesProfile(
          vaultSecrets.mnemonic,
          vault.profile
        )
        const privacySecrets = this.#preservePrivacyIdentity
          ? deriveSessionSecrets(
              vaultSecrets.privacyMnemonic ?? vaultSecrets.mnemonic
            )
          : undefined
        try {
          await this.#reconcileAuthenticatedVaultProfile(
            vault.profile,
            secrets.seed
          )
          this.#replaceSessionSecrets(
            secrets,
            privacySecrets,
            vaultSecrets.privacyProfileId ?? vault.profile.id
          )
          void this.#transactions
            .reconcileEvmTransactions(vault.profile.id)
            .catch(() => undefined)
          this.#automaticUnlockError = undefined
        } catch (error) {
          if (this.#seed !== secrets.seed) wipeSessionSecrets(secrets)
          if (
            privacySecrets &&
            this.#privacySeed !== privacySecrets.seed
          ) {
            wipeSessionSecrets(privacySecrets)
          }
          throw error
        }
      } catch (error) {
        this.#automaticUnlockError =
          error instanceof Error
            ? error.message
            : 'Windows automatic wallet unlock failed'
      }
    }
  }

  async #requireProfile() {
    const state = await this.#store.getState()
    const vault = await this.#vault.getMetadata()
    const profile = vault
      ? mergeAuthenticatedProfileState(vault.profile, state.walletProfile)
      : state.walletProfile
    if (!profile) throw new Error('No wallet profile exists')
    return profile
  }

  async #reconcileAuthenticatedVaultProfile(
    vaultProfile: WalletVaultMetadata['profile'],
    seed: Buffer,
    repairMismatchedIdentity = false
  ): Promise<void> {
    this.#assertSeedMatchesProfile(seed, vaultProfile)
    const state = await this.#store.getState()
    if (!state.walletProfile) {
      await this.#store.setWalletProfile(vaultProfile)
      return
    }
    if (state.walletProfile.id !== vaultProfile.id) {
      await this.#store.replaceWalletProfile(vaultProfile)
      return
    }
    if (
      !profilesShareAuthenticatedIdentity(
        vaultProfile,
        state.walletProfile
      )
    ) {
      if (repairMismatchedIdentity) {
        await this.#store.replaceWalletProfile(vaultProfile)
        return
      }
      throw new Error(
        'ARX public wallet profile does not match its encrypted vault'
      )
    }
    this.#assertSeedMatchesProfile(seed, state.walletProfile)
  }

  #assertMnemonicMatchesProfile(
    mnemonic: string,
    profile: WalletVaultMetadata['profile']
  ): SessionSecrets {
    const secrets = deriveSessionSecrets(mnemonic)
    try {
      this.#assertSeedMatchesProfile(secrets.seed, profile)
      return secrets
    } catch (error) {
      wipeSessionSecrets(secrets)
      throw error
    }
  }

  #assertSeedMatchesProfile(
    seed: Buffer,
    profile: WalletVaultMetadata['profile']
  ): void {
    const candidate = derivePublicProfile(seed, {
      createdAt: profile.createdAt,
      accountIndex: profile.accountIndex
    })
    const identityMatches =
      candidate.id === profile.id &&
      candidate.evmAddress.toLowerCase() === profile.evmAddress.toLowerCase() &&
      candidate.solanaAddress === profile.solanaAddress &&
      BTC_ADDRESS_TYPES.every(
        (addressType) =>
          candidate.bitcoin[addressType].xpub ===
            profile.bitcoin[addressType].xpub &&
          candidate.bitcoin[addressType].accountPath ===
            profile.bitcoin[addressType].accountPath
      )
    if (!identityMatches) {
      throw new Error('The recovery phrase does not match this wallet')
    }
  }
}
