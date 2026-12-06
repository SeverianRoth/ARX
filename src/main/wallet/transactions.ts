import type {
  AddressValidation,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainAccountDeriver,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  JsonObject,
  SigningKeyReference
} from '../chains/foundation/adapter'
import { createChainAccountDeriver } from '../chains/foundation/adapter'
import { ChainAdapterError } from '../chains/foundation/errors'
import {
  createPreparedTransactionSigner,
  createPreparedTransaction,
  PreparedTransactionStore,
  type PreparedTransaction,
  type PreparedTransactionPreview,
  type VerifiedPreparedTransaction
} from '../chains/foundation/preparedTransaction'
import { TransactionDataBuilder } from '@mysten/sui/transactions'
import {
  normalizeStructTag,
  normalizeSuiAddress,
  normalizeSuiObjectId
} from '@mysten/sui/utils'
import {
  createWalletCoreAdapterBridge,
  SensitiveBytes,
  type WalletCoreBridge
} from '../chains/foundation/walletCore'
import {
  PrivacyWalletBridge,
  type PrivacyWalletScanPolicy,
  type PrivacyWalletSession
} from '../chains/foundation/privacyWallet'
import type { NetworkTransport } from '../network/transport'
import {
  type CustomAssetSendDraft,
  type EvmPendingTransactionActionRequest,
  type WalletActivityItem,
  type WalletBroadcastResult,
  type WalletPublicProfile,
  type WalletSendDraft,
  type WalletSweepDraft,
  type WalletTransactionPreview,
  type ZcashPoolTransferDirection,
  type TronWalletNetworkId,
  type UtxoProductNetworkId,
  type PrivacyWalletNetworkId,
  type WalletAssetId,
  type WalletNetworkId,
  type WalletRecipientValidationResult,
  type WalletCoreProductNetworkId
} from '../../shared/wallet'
import type {
  CustomAssetDefinition,
  CustomEvmNetworkDefinition,
  WalletAssetKey,
  WalletNetworkKey
} from '../../shared/assets'
import type {
  UtxoDeriveRequest,
  UtxoPublicAccount,
  UtxoSendRequest,
  UtxoSweepRequest
} from '../chains/utxo/types'
import { parseDecimalUnits } from './amounts'
import {
  existingChainIdForNetwork,
  toWalletTransactionPreview,
  walletChainAccount,
  type PreviewPresentation
} from './chainAdapterSupport'
import {
  getEvmNetworkConfig,
  getEvmNetworkConfigByChainId,
  isEvmBroadcastEnabled
} from './evmNetworks'
import {
  assertEvmPreparedNonceCurrent,
  createCustomEvmNetworkAdapterOptions,
  createEvmChainAdapter,
  prepareEvmPendingTransactionAction,
  prepareEvmWalletConnectTransaction,
  type EvmWalletConnectTransactionRequest
} from './evmTransactions'
import { EvmTransactionJournal } from './evmTransactionJournal'
import { EvmTransactionCoordinator } from './evmTransactionCoordinator'
import { TronTransactionJournal } from './tronTransactionJournal'
import { XrpTransactionJournal } from './xrpTransactionJournal'
import { PublicStateStore } from './publicStateStore'
import { SOLANA_TOKENS } from './networkConfig'
import {
  prepareSolanaWalletConnectTransaction,
  type SolanaWalletConnectTransactionDraft
} from './solanaTransactions'
import { createWalletChainRegistry } from './chainRuntimeRegistry'
import { SessionSigningKeyStore } from './signingKeyStore'
import {
  TRON_ASSET_TRX,
  TRON_ASSET_USDT,
  TRON_CHAIN_ID,
  TRON_COIN_TYPE,
  type TronPublicAccount
} from '../chains/tron/types'
import {
  getWalletCoreProductNetwork
} from './walletCoreProductNetworks'
import { getUtxoProductNetwork } from './utxoProductNetworks'
import {
  getPrivacyProductNetwork,
  privacyProductNetworkSupportsAsset
} from './privacyProductNetworks'
import type { XrpChainAdapter } from '../chains/xrp/types'
import { createWalletChainAdapterContext } from './chainRuntimeRegistry'
import {
  createConfiguredCustomAssetAdapter,
  customAssetChainId,
  customAssetFeePresentation
} from './customAssetOperations'
import { createCustomEvmNativeAsset } from './customAssets'
import {
  SUI_CHAIN_ID,
  SUI_COIN_TYPE,
  SUI_DECIMALS,
  SUI_MAX_TRANSACTION_COIN_OBJECTS,
  SUI_PREVIEW_TTL_MS,
  SUI_SDK_VERSION,
  SUI_SERIALIZED_SIGNATURE_FORMAT,
  SUI_SYMBOL,
  SUI_TRANSACTION_DATA_FORMAT
} from '../chains/sui/constants'
import { createSuiRpcClient } from '../chains/sui/rpc'
import {
  assertSuiEffectsSucceeded,
  calculateSuiTransactionDigest,
  parseDryRunGas
} from '../chains/sui/transaction'
import type { SuiObjectRef, SuiPreparedData } from '../chains/sui/types'
import { normalizeCoinType } from '../chains/sui/validation'
import { assertFreshSuiObjectRefs } from '../chains/sui/coins'

export interface TronWalletSendDraft {
  readonly networkId: TronWalletNetworkId
  readonly assetId: string
  readonly to: string
  readonly amountAtomic: string
  readonly memo?: string
  readonly rawMemoHex?: string
}

export interface TronWalletProductSendDraft {
  readonly networkId: TronWalletNetworkId
  readonly assetId: 'trx' | 'usdt'
  readonly to: string
  readonly amount: string
  readonly memo?: string
  readonly rawMemoHex?: string
}

export interface WalletCoreProductWalletSendDraft {
  readonly networkId: WalletCoreProductNetworkId
  readonly assetId: WalletAssetId
  readonly to: string
  readonly amount: string
  readonly memo?: string
  /** THOR/MAYA only: build MsgDeposit instead of an ordinary native transfer. */
  readonly protocolDeposit?: boolean
}

export interface SuiProtocolTransactionDraft {
  readonly transactionBytes: Uint8Array
  readonly sourceAddress: string
  /** Logical cross-chain recipient committed by the protocol transaction. */
  readonly destinationAddress: string
  readonly sourceCoinType: string
  readonly sourceDecimals: number
  readonly amountAtomic: string
  readonly expiresAtMs: number
  readonly protocolCommitment: string
  readonly warnings?: readonly string[]
}

export interface UtxoProductWalletSendDraft {
  readonly networkId: UtxoProductNetworkId
  readonly assetId: Extract<WalletAssetId, 'doge' | 'ltc' | 'bch'>
  readonly to: string
  readonly amount: string
  readonly memo?: string
  readonly feeRateAtomicPerVbyte?: string
}

export interface UtxoProductAccountLease {
  readonly account: UtxoPublicAccount
  readonly key: SigningKeyReference
}

export interface WalletSignedTransactionCheckpoint {
  readonly transactionId: string
  readonly signedFormat: string
  readonly signedTransactionBase64: string
  readonly preparedCommitment: string
}

export interface WalletSignedTransactionResult {
  readonly transactionId?: string
  readonly signedFormat: string
  readonly signedTransactionBase64: string
  readonly preparedCommitment: string
}

export interface PrivacyProductAccountLease {
  readonly account: ChainPublicAccount
  readonly key: SigningKeyReference
  readonly session: PrivacyWalletSession
}

type PrivacyProductProfile = Pick<
  WalletPublicProfile,
  'id' | 'accountIndex' | 'createdAt' | 'moneroBirthday'
>

function privacyWalletScanPolicy(
  profile: PrivacyProductProfile,
  networkId: PrivacyWalletNetworkId
): PrivacyWalletScanPolicy {
  if (profile.moneroBirthday) {
    return {
      kind: 'generated',
      birthday: networkId.startsWith('monero-')
        ? profile.moneroBirthday
        : profile.createdAt
    }
  }
  return { kind: 'restored' }
}

function zcashTransparentFallbackAddress(
  session: PrivacyWalletSession
): string {
  const address = session.metadata?.transparentFallbackAddress
  if (
    typeof address !== 'string' ||
    !/^t1[123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]{33}$/u.test(
      address
    )
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The pinned Zcash wallet omitted its transparent fallback receiver'
    )
  }
  return address
}

function suiCoinTypeFromObjectType(value: string | null): string | undefined {
  if (!value) return undefined
  let normalized: string
  try {
    normalized = normalizeStructTag(value)
  } catch {
    return undefined
  }
  const match = /^0x0*2::coin::Coin<(.+)>$/u.exec(normalized)
  if (!match) return undefined
  try {
    return normalizeCoinType(match[1])
  } catch {
    return undefined
  }
}

export function toTronWalletTransactionPreview(
  preview: PreparedTransactionPreview,
  draft: Pick<TronWalletProductSendDraft, 'assetId' | 'networkId'>
): WalletTransactionPreview {
  return {
    ...toWalletTransactionPreview(preview, {
      assetDecimals: 6,
      feeDecimals: 6,
      feeSymbol: 'TRX'
    }),
    assetId: draft.assetId,
    networkId: draft.networkId
  }
}

export function toWalletCoreProductTransactionPreview(
  preview: PreparedTransactionPreview,
  draft: Pick<WalletCoreProductWalletSendDraft, 'assetId' | 'networkId'>
): WalletTransactionPreview {
  const network = getWalletCoreProductNetwork(draft.networkId)
  if (network.walletAssetId !== draft.assetId) {
    throw new Error(
      `${draft.assetId.toUpperCase()} is not configured on ${draft.networkId}`
    )
  }
  return {
    ...toWalletTransactionPreview(preview, {
      assetDecimals: network.decimals,
      feeDecimals: network.decimals,
      feeSymbol: network.feeSymbol
    }),
    assetId: draft.assetId,
    networkId: draft.networkId
  }
}

export function toUtxoProductTransactionPreview(
  preview: PreparedTransactionPreview,
  draft: Pick<UtxoProductWalletSendDraft, 'assetId' | 'networkId'>
): WalletTransactionPreview {
  const network = getUtxoProductNetwork(draft.networkId)
  if (network.walletAssetId !== draft.assetId) {
    throw new Error(
      `${draft.assetId.toUpperCase()} is not configured on ${draft.networkId}`
    )
  }
  return {
    ...toWalletTransactionPreview(preview, {
      assetDecimals: network.decimals,
      feeDecimals: network.decimals,
      feeSymbol: network.feeSymbol
    }),
    assetId: draft.assetId,
    networkId: draft.networkId
  }
}

interface PreviewKeyLease {
  key: SigningKeyReference
  timer: ReturnType<typeof setTimeout>
  profileId?: string
  broadcaster?: (
    transaction: VerifiedPreparedTransaction<JsonObject>
  ) => Promise<BroadcastResult>
  disposeAdapter?: () => Promise<void> | void
  skipJournals?: boolean
  customAsset?: CustomAssetDefinition
  evmLane?: {
    networkId: string
    owner: string
    replacement: boolean
  }
  accountLane?: string
  customEvmNetwork?: CustomEvmNetworkDefinition
}

function assertEvmPreparedSigningPolicy(
  prepared: Readonly<PreparedTransaction>,
  customNetwork?: CustomEvmNetworkDefinition,
  customAsset?: CustomAssetDefinition
): void {
  if (prepared.chainId !== 'evm') return
  if (customAsset) {
    if (
      customAsset.networkId !== prepared.networkId ||
      prepared.intent.assetId.toLowerCase() !==
        customAsset.adapterAssetId.toLowerCase()
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Custom EVM asset identity changed before signing',
        {
          chainId: 'evm',
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }
    if (customAsset.protocol === 'evm-erc20') {
      const contractAddress = customAsset.metadata.contractAddress
      if (
        !contractAddress ||
        customAsset.adapterAssetId.toLowerCase() !==
          `evm:erc20:${contractAddress.toLowerCase()}`
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Custom EVM token identity changed before signing'
        )
      }
    } else if (
      customAsset.protocol !== 'evm-native' ||
      !customNetwork ||
      customNetwork.id !== customAsset.networkId ||
      customAsset.adapterAssetId !== `evm:native:${customNetwork.chainId}` ||
      customAsset.decimals !== 18 ||
      customAsset.symbol !== customNetwork.nativeSymbol
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Custom EVM native asset identity changed before signing'
      )
    }
  }
  if (customNetwork) {
    if (
      customNetwork.id !== prepared.networkId ||
      getEvmNetworkConfigByChainId(customNetwork.chainId)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Custom EVM signing policy no longer matches the reviewed network',
        {
          chainId: 'evm',
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }
    return
  }

  const network = getEvmNetworkConfig(prepared.networkId)
  if (!network || !isEvmBroadcastEnabled(network)) {
    throw new ChainAdapterError(
      'unsupported',
      `Broadcasting on ${network?.name ?? prepared.networkId} is disabled by the ARX network policy`,
      {
        chainId: 'evm',
        networkId: prepared.networkId,
        operation: 'broadcastPrepared'
      }
    )
  }
}

function assetDecimals(draft: Pick<WalletSendDraft, 'assetId' | 'networkId'>): number {
  if (draft.networkId.startsWith('bitcoin-')) return 8
  if (draft.networkId === 'solana') {
    if (draft.assetId === 'sol') return 9
    const token = SOLANA_TOKENS[draft.assetId]
    if (!token) {
      throw new Error(`${draft.assetId.toUpperCase()} is not configured on Solana`)
    }
    return token.decimals
  }
  const network = getEvmNetworkConfig(draft.networkId)
  if (!network || network.walletIntegration !== 'active') {
    throw new Error(`${draft.networkId} is not an integrated EVM network`)
  }
  if (draft.assetId === network.nativeAssetId) return network.nativeDecimals
  const token = network.tokens[draft.assetId]
  if (!token) {
    throw new Error(
      `${draft.assetId.toUpperCase()} is not configured on ${draft.networkId}`
    )
  }
  return token.decimals
}

function presentationFromPrepared(
  transaction: PreparedTransaction
): PreviewPresentation {
  const value = transaction.chainData.presentation
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Prepared transaction presentation metadata is missing')
  }
  const presentation = value as Partial<PreviewPresentation>
  if (
    typeof presentation.assetDecimals !== 'number' ||
    typeof presentation.feeDecimals !== 'number' ||
    typeof presentation.feeSymbol !== 'string'
  ) {
    throw new Error('Prepared transaction presentation metadata is malformed')
  }
  return presentation as PreviewPresentation
}

function toWalletRecipientValidation(
  validation: AddressValidation,
  networkId: WalletNetworkKey
): WalletRecipientValidationResult {
  return {
    valid: validation.valid,
    networkId,
    ...(validation.normalizedAddress
      ? { normalizedAddress: validation.normalizedAddress }
      : {}),
    ...(validation.reason ? { reason: validation.reason } : {})
  }
}

export class TransactionService {
  readonly #now: () => number
  readonly #transport: NetworkTransport
  readonly #keys: SessionSigningKeyStore
  readonly #store: PreparedTransactionStore<JsonObject>
  readonly #registry
  readonly #signer
  readonly #adapterContext: ChainAdapterContext
  readonly #journal?: EvmTransactionJournal
  readonly #tronJournal?: TronTransactionJournal
  readonly #xrpJournal?: XrpTransactionJournal
  readonly #privacyWallet?: PrivacyWalletBridge
  readonly #publicStateStore?: PublicStateStore
  readonly #evmTransactions: EvmTransactionCoordinator
  readonly #leases = new Map<string, PreviewKeyLease>()
  readonly #accountSendQueues = new Map<string, Promise<void>>()
  readonly accountDeriver: ChainAccountDeriver

  constructor(
    transport: NetworkTransport,
    now: () => number = Date.now,
    walletCore?: WalletCoreBridge,
    publicStateStore?: PublicStateStore,
    privacyWallet?: PrivacyWalletBridge,
    evmTransactions = new EvmTransactionCoordinator()
  ) {
    this.#now = now
    this.#transport = transport
    this.#privacyWallet = privacyWallet
    this.#publicStateStore = publicStateStore
    this.#evmTransactions = evmTransactions
    this.#keys = new SessionSigningKeyStore(walletCore, privacyWallet)
    this.#store = new PreparedTransactionStore(now)
    this.accountDeriver = createChainAccountDeriver({
      derivePublicAccount: (request) => this.#keys.derivePublicAccount(request)
    })
    const walletCoreAdapter = walletCore
      ? createWalletCoreAdapterBridge(walletCore)
      : undefined
    this.#adapterContext = createWalletChainAdapterContext(
      transport,
      this.accountDeriver,
      now,
      walletCoreAdapter,
      privacyWallet?.adapterBridge()
    )
    this.#registry = createWalletChainRegistry(
      transport,
      this.accountDeriver,
      now,
      walletCoreAdapter,
      privacyWallet?.adapterBridge()
    )
    this.#signer = createPreparedTransactionSigner<JsonObject>({
      signPrepared: (transaction) => this.#keys.signPrepared(transaction)
    })
    this.#journal = publicStateStore
      ? new EvmTransactionJournal(publicStateStore, transport, now)
      : undefined
    this.#tronJournal = publicStateStore
      ? new TronTransactionJournal(publicStateStore, transport, now)
      : undefined
    this.#xrpJournal = publicStateStore
      ? new XrpTransactionJournal(publicStateStore, now)
      : undefined
  }

  async initialize(): Promise<void> {
    await this.#registry
  }

  async validateRecipient(
    networkId: WalletNetworkId,
    address: string,
    assetId?: WalletAssetId
  ): Promise<WalletRecipientValidationResult> {
    const adapter = await this.#adapter(networkId)
    return toWalletRecipientValidation(
      await adapter.validateAddress({
        networkId,
        address: address.trim(),
        ...(networkId === 'zcash-mainnet'
          ? {
              options: {
                receiverPolicy:
                  assetId === 'zec-unshielded' ? 'transparent' : 'shielded'
              }
            }
          : {})
      }),
      networkId
    )
  }

  async validateCustomAssetRecipient(
    asset: CustomAssetDefinition,
    customNetwork: CustomEvmNetworkDefinition | undefined,
    address: string
  ): Promise<WalletRecipientValidationResult> {
    const configuredAdapter = createConfiguredCustomAssetAdapter(
      this.#adapterContext,
      asset,
      customNetwork
    )
    try {
      const adapter =
        configuredAdapter ??
        (await (await this.#registry).getAdapter(customAssetChainId(asset)))
      return toWalletRecipientValidation(
        await adapter.validateAddress({
          networkId: asset.networkId,
          address: address.trim()
        }),
        asset.networkId
      )
    } finally {
      await configuredAdapter?.dispose?.()
    }
  }

  async previewSend(
    profile: WalletPublicProfile,
    seed: Buffer,
    draft: WalletSendDraft
  ): Promise<WalletTransactionPreview> {
    let key: SigningKeyReference
    let chainId: ReturnType<typeof existingChainIdForNetwork>
    try {
      chainId = existingChainIdForNetwork(draft.networkId)
      if (draft.sendMax && chainId !== 'evm') {
        throw new Error(
          'Send Max is currently available only for EVM native assets and tokens'
        )
      }
      key = this.#keys.addVault(chainId, seed, profile.accountIndex)
    } catch (error) {
      seed.fill(0)
      throw error
    }
    try {
      const adapter = await this.#adapter(draft.networkId)
      const account = walletChainAccount(profile, draft.networkId, key)
      const transaction = await adapter.previewSend({
        networkId: draft.networkId,
        account,
        assetId: draft.assetId,
        to: draft.to,
        amountAtomic: draft.sendMax
          ? '0'
          : parseDecimalUnits(
              draft.amount,
              assetDecimals(draft)
            ).toString(),
        ...(draft.memo ? { memo: draft.memo } : {}),
        ...(draft.sendMax ? { options: { sendMax: true } } : {}),
        signingKey: key
      } as ChainSendRequest & { signingKey: SigningKeyReference })
      this.#assertPrepared(
        transaction,
        chainId,
        draft.networkId,
        'send',
        key
      )
      return this.#register(transaction, key, profile.id)
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  async previewWalletConnectTransaction(
    profile: WalletPublicProfile,
    seed: Buffer,
    request: Omit<EvmWalletConnectTransactionRequest, 'signingKey'>,
    customNetwork?: CustomEvmNetworkDefinition
  ): Promise<WalletTransactionPreview> {
    if (request.from.toLowerCase() !== profile.evmAddress.toLowerCase()) {
      seed.fill(0)
      throw new Error(
        'WalletConnect transaction sender does not match the bound wallet profile'
      )
    }
    const key = this.#keys.addVault('evm', seed, profile.accountIndex)
    let configuredAdapter: ChainAdapter | undefined
    let registered = false
    try {
      if (customNetwork && customNetwork.id !== request.networkId) {
        throw new Error(
          'WalletConnect custom network does not match the reviewed request'
        )
      }
      if (!customNetwork && request.networkId.startsWith('custom-evm-')) {
        throw new Error(
          'WalletConnect custom network definition is unavailable'
        )
      }
      const adapterOptions = customNetwork
        ? createCustomEvmNetworkAdapterOptions(customNetwork)
        : undefined
      const customAsset = customNetwork
        ? createCustomEvmNativeAsset(customNetwork)
        : undefined
      configuredAdapter = customNetwork
        ? createEvmChainAdapter(this.#adapterContext, adapterOptions)
        : undefined
      const transaction = await prepareEvmWalletConnectTransaction(
        this.#adapterContext,
        { ...request, signingKey: key },
        adapterOptions
      )
      this.#assertPrepared(
        transaction,
        'evm',
        request.networkId,
        'send',
        key
      )
      const presentation = presentationFromPrepared(transaction)
      const preview = this.#registerPrepared(
        transaction,
        key,
        profile.id,
        {
          ...(customNetwork ? { customEvmNetwork: customNetwork } : {}),
          ...(customAsset ? { customAsset } : {}),
          ...(configuredAdapter
            ? {
                broadcaster: (verified) =>
                  configuredAdapter!.broadcastPrepared(verified),
                disposeAdapter: () => configuredAdapter!.dispose?.()
              }
            : {})
        }
      )
      registered = true
      try {
        const result = toWalletTransactionPreview(preview, presentation)
        return customAsset
          ? {
              ...result,
              assetId: customAsset.id,
              networkId: customAsset.networkId
            }
          : result
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      if (!registered) {
        this.#keys.dispose(key)
        await configuredAdapter?.dispose?.()
      }
      throw error
    }
  }

  async previewWalletConnectSolanaTransaction(
    profile: WalletPublicProfile,
    seed: Buffer,
    draft: SolanaWalletConnectTransactionDraft
  ): Promise<WalletTransactionPreview> {
    if (draft.expectedSigner !== profile.solanaAddress) {
      seed.fill(0)
      throw new Error(
        'WalletConnect Solana signer does not match the bound wallet profile'
      )
    }
    const key = this.#keys.addVault('solana', seed, profile.accountIndex)
    try {
      const transaction = await prepareSolanaWalletConnectTransaction(
        this.#adapterContext,
        draft,
        key
      )
      this.#assertPrepared(
        transaction,
        'solana',
        'solana',
        'send',
        key
      )
      return this.#register(transaction, key, profile.id)
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  /**
   * Uses the same reviewed adapter/signing boundary as built-in assets while
   * revalidating the profile-bound public catalog against the exact prepared
   * network, adapter asset ID, and token contract before signing.
   */
  async previewCustomAssetSend(
    profile: WalletPublicProfile,
    keyMaterial: Buffer,
    asset: CustomAssetDefinition,
    customNetwork: CustomEvmNetworkDefinition | undefined,
    draft: CustomAssetSendDraft
  ): Promise<WalletTransactionPreview> {
    if (draft.assetId !== asset.id) {
      keyMaterial.fill(0)
      throw new Error('The custom-asset send request does not match the profile catalog')
    }
    const chainId = customAssetChainId(asset)
    if (draft.sendMax && chainId !== 'evm') {
      keyMaterial.fill(0)
      throw new Error(
        'Send Max is currently available only for EVM native assets and tokens'
      )
    }
    let adapter: ChainAdapter | undefined
    let configuredAdapter: ChainAdapter | undefined
    let key: SigningKeyReference | undefined
    let registered = false
    try {
      configuredAdapter = createConfiguredCustomAssetAdapter(
        this.#adapterContext,
        asset,
        customNetwork
      )
      adapter =
        configuredAdapter ??
        (await (await this.#registry).getAdapter(chainId))

      if (chainId === 'evm' || chainId === 'solana') {
        key = this.#keys.addVault(
          chainId,
          keyMaterial,
          profile.accountIndex
        )
      } else if (chainId === TRON_CHAIN_ID) {
        key = this.#addTronVaultKey(profile, keyMaterial)
      } else {
        key = this.#addWalletCoreProductVaultKey(
          profile,
          keyMaterial,
          asset.networkId as WalletCoreProductNetworkId
        )
      }

      const account =
        chainId === 'evm' || chainId === 'solana'
          ? walletChainAccount(
              profile,
              asset.networkId as WalletNetworkId,
              key
            )
          : chainId === TRON_CHAIN_ID
            ? await this.#deriveTronAccount(
                adapter,
                profile,
                asset.networkId as TronWalletNetworkId,
                key
              )
            : await this.#deriveWalletCoreProductAccount(
                adapter,
                profile,
                asset.networkId as WalletCoreProductNetworkId,
                key
              )
      const transaction = await adapter.previewSend({
        networkId: asset.networkId,
        account,
        assetId: asset.adapterAssetId,
        to: draft.to,
        amountAtomic: draft.sendMax
          ? '0'
          : parseDecimalUnits(
              draft.amount,
              asset.decimals
            ).toString(),
        ...(draft.sendMax ? { options: { sendMax: true } } : {}),
        ...(chainId === 'evm' || chainId === 'solana'
          ? { signingKey: key }
          : {})
      } as ChainSendRequest & { signingKey?: SigningKeyReference })
      this.#assertPrepared(
        transaction,
        chainId,
        asset.networkId,
        'send',
        key
      )
      const preview = this.#registerPrepared(
        transaction,
        key,
        profile.id,
        {
          skipJournals: chainId !== 'evm',
          ...(chainId === 'evm' ? { customAsset: asset } : {}),
          ...(customNetwork ? { customEvmNetwork: customNetwork } : {}),
          ...(configuredAdapter
            ? {
                broadcaster: (verified) =>
                  configuredAdapter!.broadcastPrepared(verified),
                disposeAdapter: () => configuredAdapter!.dispose?.()
              }
            : {})
        }
      )
      registered = true
      try {
        const fee = customAssetFeePresentation(asset, customNetwork)
        return {
          ...toWalletTransactionPreview(preview, {
            assetDecimals: asset.decimals,
            ...fee
          }),
          assetId: asset.id,
          networkId: asset.networkId
        }
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      if (!key) keyMaterial.fill(0)
      if (key && !registered) this.#keys.dispose(key)
      if (configuredAdapter && !registered) {
        await configuredAdapter.dispose?.()
      }
      throw error
    }
  }

  /** Entropy is consumed into an opaque key lease and wiped before continuing. */
  async previewTronSend(
    profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    entropy: Buffer,
    draft: TronWalletSendDraft
  ): Promise<PreparedTransactionPreview> {
    const key = this.#addTronVaultKey(profile, entropy)
    try {
      const adapter = await this.#adapter(draft.networkId)
      const account = await this.#deriveTronAccount(
        adapter,
        profile,
        draft.networkId,
        key
      )
      const transaction = await adapter.previewSend({
        networkId: draft.networkId,
        account,
        assetId: draft.assetId,
        to: draft.to,
        amountAtomic: draft.amountAtomic,
        ...(draft.memo ? { memo: draft.memo } : {}),
        ...(draft.rawMemoHex
          ? { options: { rawMemoHex: draft.rawMemoHex } }
          : {})
      })
      this.#assertPrepared(
        transaction,
        TRON_CHAIN_ID,
        draft.networkId,
        'send',
        key
      )
      return this.#registerPrepared(transaction, key, profile.id)
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  async deriveTronPublicAccount(
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    entropy: Buffer,
    networkId: TronWalletNetworkId
  ): Promise<TronPublicAccount> {
    const key = this.#addTronVaultKey(profile, entropy)
    try {
      return await this.#deriveTronAccount(
        await this.#adapter(networkId),
        profile,
        networkId,
        key
      )
    } finally {
      this.#keys.dispose(key)
    }
  }

  async previewTronWalletSend(
    profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    entropy: Buffer,
    draft: TronWalletProductSendDraft
  ): Promise<WalletTransactionPreview> {
    const adapterAssetId =
      draft.assetId === 'trx' ? TRON_ASSET_TRX : TRON_ASSET_USDT
    let amountAtomic: string
    try {
      amountAtomic = parseDecimalUnits(draft.amount, 6).toString()
    } catch (error) {
      entropy.fill(0)
      throw error
    }
    const preview = await this.previewTronSend(profile, entropy, {
      networkId: draft.networkId,
      assetId: adapterAssetId,
      to: draft.to,
      amountAtomic,
      ...(draft.memo ? { memo: draft.memo } : {}),
      ...(draft.rawMemoHex ? { rawMemoHex: draft.rawMemoHex } : {})
    })
    try {
      return toTronWalletTransactionPreview(preview, draft)
    } catch (error) {
      this.cancel(preview.id)
      throw error
    }
  }

  /** Entropy is consumed into one exact coin/path lease and wiped. */
  async deriveWalletCoreProductPublicAccount(
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    entropy: Buffer,
    networkId: WalletCoreProductNetworkId
  ) {
    const key = this.#addWalletCoreProductVaultKey(
      profile,
      entropy,
      networkId
    )
    try {
      return await this.#deriveWalletCoreProductAccount(
        await this.#adapter(networkId),
        profile,
        networkId,
        key
      )
    } finally {
      this.#keys.dispose(key)
    }
  }

  async previewWalletCoreProductSend(
    profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    entropy: Buffer,
    draft: WalletCoreProductWalletSendDraft
  ): Promise<WalletTransactionPreview> {
    const network = getWalletCoreProductNetwork(draft.networkId)
    if (network.walletAssetId !== draft.assetId) {
      entropy.fill(0)
      throw new Error(
        `${draft.assetId.toUpperCase()} is not configured on ${draft.networkId}`
      )
    }
    const key = this.#addWalletCoreProductVaultKey(
      profile,
      entropy,
      draft.networkId
    )
    try {
      const adapter = await this.#adapter(draft.networkId)
      const account = await this.#deriveWalletCoreProductAccount(
        adapter,
        profile,
        draft.networkId,
        key
      )
      const transaction = await adapter.previewSend({
        networkId: draft.networkId,
        account,
        assetId: network.adapterAssetId,
        to: draft.to,
        amountAtomic: parseDecimalUnits(
          draft.amount,
          network.decimals
        ).toString(),
        ...(draft.memo ? { memo: draft.memo } : {}),
        ...(draft.protocolDeposit
          ? { options: { protocolDeposit: true } }
          : {})
      })
      this.#assertPrepared(
        transaction,
        network.chainId,
        draft.networkId,
        'send',
        key
      )
      const preview = this.#registerPrepared(transaction, key, profile.id)
      try {
        return toWalletCoreProductTransactionPreview(preview, draft)
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  /**
   * Commits an already-resolved Sui programmable transaction to ARX's opaque
   * Wallet Core signing lease. This is intentionally narrower than a generic
   * dApp signer: every owned input must be a source/gas coin, the dry-run may
   * debit only the reviewed source amount plus bounded SUI gas, and the exact
   * bytes are single-use through the normal prepared-transaction store.
   */
  async previewSuiProtocolTransaction(
    profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    entropy: Buffer,
    draft: SuiProtocolTransactionDraft
  ): Promise<WalletTransactionPreview> {
    const networkId = 'sui-mainnet' as const
    const key = this.#addWalletCoreProductVaultKey(
      profile,
      entropy,
      networkId
    )
    try {
      if (
        !Number.isSafeInteger(draft.sourceDecimals) ||
        draft.sourceDecimals < 0 ||
        draft.sourceDecimals > 30 ||
        !/^0x[0-9a-f]{64}$/u.test(draft.protocolCommitment) ||
        draft.transactionBytes.byteLength === 0 ||
        draft.transactionBytes.byteLength > 1_000_000
      ) {
        throw new ChainAdapterError(
          'invalid_request',
          'The Sui protocol transaction metadata is invalid'
        )
      }
      const adapter = await this.#adapter(networkId)
      const account = await this.#deriveWalletCoreProductAccount(
        adapter,
        profile,
        networkId,
        key
      )
      const sender = normalizeSuiAddress(draft.sourceAddress)
      if (normalizeSuiAddress(account.address) !== sender) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui protocol transaction belongs to another wallet'
        )
      }
      const amount = BigInt(draft.amountAtomic)
      if (amount <= 0n) {
        throw new ChainAdapterError(
          'invalid_request',
          'The Sui protocol source amount must be positive'
        )
      }
      const sourceCoinType = normalizeCoinType(draft.sourceCoinType)
      const data = TransactionDataBuilder.fromBytes(draft.transactionBytes)
      if (
        !data.sender ||
        normalizeSuiAddress(data.sender) !== sender ||
        !data.gasData.owner ||
        normalizeSuiAddress(data.gasData.owner) !== sender ||
        !data.gasData.payment?.length ||
        data.gasData.budget === null ||
        data.gasData.price === null ||
        data.commands.some(
          (command) => command.$kind === 'Publish' || command.$kind === 'Upgrade'
        )
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The resolved Sui protocol transaction violates the signer policy'
        )
      }
      const gasBudget = BigInt(data.gasData.budget)
      const gasPrice = BigInt(data.gasData.price)
      if (gasBudget <= 0n || gasPrice <= 0n) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui protocol gas policy is invalid'
        )
      }

      const rawRefs = new Map<
        string,
        { objectId: string; version: string; digest: string; role: 'asset' | 'gas' }
      >()
      const addRef = (
        ref: { objectId: string; version: string | number; digest: string },
        role: 'asset' | 'gas'
      ): void => {
        const objectId = normalizeSuiObjectId(ref.objectId)
        const existing = rawRefs.get(objectId)
        rawRefs.set(objectId, {
          objectId,
          version: String(ref.version),
          digest: ref.digest,
          role: existing?.role === 'gas' || role === 'gas' ? 'gas' : 'asset'
        })
      }
      for (const payment of data.gasData.payment) addRef(payment, 'gas')
      for (const input of data.inputs) {
        if (input.$kind === 'FundsWithdrawal') {
          throw new ChainAdapterError(
            'verification_failed',
            'Sui protocol transactions may not withdraw address balances'
          )
        }
        if (input.$kind !== 'Object') continue
        if (input.Object.$kind === 'ImmOrOwnedObject') {
          addRef(input.Object.ImmOrOwnedObject, 'asset')
        } else if (input.Object.$kind === 'Receiving') {
          throw new ChainAdapterError(
            'verification_failed',
            'Sui protocol transactions may not consume receiving objects'
          )
        }
      }
      if (
        rawRefs.size === 0 ||
        rawRefs.size > SUI_MAX_TRANSACTION_COIN_OBJECTS
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui protocol transaction has an invalid owned-object set'
        )
      }
      const client = createSuiRpcClient(this.#adapterContext.transport, networkId)
      const { objects } = await client.getObjects({
        objectIds: [...rawRefs.keys()]
      })
      if (!Array.isArray(objects) || objects.length !== rawRefs.size) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui node omitted a protocol transaction input'
        )
      }
      const objectRefs: SuiObjectRef[] = []
      for (const object of objects) {
        if (object instanceof Error) {
          throw new ChainAdapterError(
            'stale_state',
            'A Sui protocol transaction input is no longer available'
          )
        }
        const objectId = normalizeSuiObjectId(object.objectId)
        const expected = rawRefs.get(objectId)
        const coinType = suiCoinTypeFromObjectType(object.type)
        if (
          !expected ||
          !coinType ||
          (coinType !== sourceCoinType && coinType !== SUI_COIN_TYPE) ||
          object.version !== expected.version ||
          object.digest !== expected.digest
        ) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Sui protocol transaction consumes an unreviewed owned object'
          )
        }
        objectRefs.push({
          ...expected,
          balance: '0',
          coinType
        })
      }
      await assertFreshSuiObjectRefs(client, sender, objectRefs)
      const simulation = await client.simulateTransaction({
        transaction: draft.transactionBytes,
        include: { effects: true, balanceChanges: true }
      })
      const simulated =
        simulation.$kind === 'Transaction'
          ? simulation.Transaction
          : simulation.FailedTransaction
      if (!simulated.effects) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui protocol simulation omitted execution effects'
        )
      }
      assertSuiEffectsSucceeded(simulated.effects, 'dry-run')
      const dryRunGas = parseDryRunGas(simulation, gasPrice)
      if (BigInt(dryRunGas.safeBudget) > gasBudget) {
        throw new ChainAdapterError(
          'fee_unavailable',
          'The Sui protocol transaction gas budget is below its dry-run bound'
        )
      }
      let sourceDebit = 0n
      let suiDebit = 0n
      for (const change of simulated.balanceChanges ?? []) {
        if (
          normalizeSuiAddress(change.address) !== sender ||
          BigInt(change.amount) >= 0n
        ) {
          continue
        }
        const coinType = normalizeCoinType(change.coinType)
        const debit = -BigInt(change.amount)
        if (coinType === sourceCoinType) sourceDebit += debit
        else if (coinType === SUI_COIN_TYPE) suiDebit += debit
        else {
          throw new ChainAdapterError(
            'verification_failed',
            'The Sui protocol transaction debits an unreviewed coin balance'
          )
        }
      }
      if (
        (sourceCoinType === SUI_COIN_TYPE &&
          (sourceDebit < amount || sourceDebit > amount + gasBudget)) ||
        (sourceCoinType !== SUI_COIN_TYPE &&
          (sourceDebit !== amount || suiDebit > gasBudget))
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui protocol dry-run does not match the reviewed source amount'
        )
      }

      const now = this.#now()
      const expiresAtMs = Math.min(
        draft.expiresAtMs,
        now + SUI_PREVIEW_TTL_MS
      )
      if (expiresAtMs <= now) {
        throw new ChainAdapterError('preview_expired', 'The Sui protocol quote expired')
      }
      const transaction = createPreparedTransaction<SuiPreparedData>({
        chainId: SUI_CHAIN_ID,
        networkId,
        operation: 'send',
        createdAtMs: now,
        expiresAtMs,
        intent: {
          from: sender,
          to: draft.destinationAddress,
          assetId: sourceCoinType,
          amountAtomic: amount.toString(),
          fee: {
            assetId: SUI_COIN_TYPE,
            amountAtomic: gasBudget.toString(),
            maximum: true
          },
          warnings: [...(draft.warnings ?? [])]
        },
        signing: {
          engine: 'wallet-core',
          format: SUI_TRANSACTION_DATA_FORMAT,
          signedFormat: SUI_SERIALIZED_SIGNATURE_FORMAT,
          key,
          payload: Uint8Array.from(draft.transactionBytes)
        },
        chainData: {
          transactionDigest: calculateSuiTransactionDigest(
            draft.transactionBytes
          ),
          objectRefs,
          gasPrice: gasPrice.toString(),
          gasBudget: gasBudget.toString(),
          devInspectGas: dryRunGas,
          dryRunGas,
          staleRebuilds: 0,
          amountSemantics: 'protocol-exact-input',
          sdkVersion: SUI_SDK_VERSION,
          protocolCommitment: draft.protocolCommitment
        }
      })
      this.#assertPrepared(transaction, SUI_CHAIN_ID, networkId, 'send', key)
      const preview = this.#registerPrepared(transaction, key, profile.id)
      try {
        return toWalletTransactionPreview(preview, {
          assetDecimals: draft.sourceDecimals,
          feeDecimals: SUI_DECIMALS,
          feeSymbol: SUI_SYMBOL
        })
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  /** Seed is consumed into a network-scoped opaque BIP32 lease and wiped. */
  async deriveUtxoProductPublicAccount(
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    seed: Buffer,
    networkId: UtxoProductNetworkId
  ): Promise<UtxoPublicAccount> {
    const lease = await this.acquireUtxoProductAccountLease(
      profile,
      seed,
      networkId
    )
    try {
      return lease.account
    } finally {
      this.releaseUtxoProductAccountLease(lease)
    }
  }

  async acquireUtxoProductAccountLease(
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    seed: Buffer,
    networkId: UtxoProductNetworkId
  ): Promise<UtxoProductAccountLease> {
    const key = this.#addUtxoProductVaultKey(profile, seed, networkId)
    try {
      const account = await this.#deriveUtxoProductAccount(
        await this.#adapter(networkId),
        profile,
        networkId,
        key
      )
      return Object.freeze({ account, key })
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  releaseUtxoProductAccountLease(lease: UtxoProductAccountLease): void {
    this.#keys.dispose(lease.key)
  }

  async previewUtxoProductSend(
    profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    seed: Buffer,
    draft: UtxoProductWalletSendDraft
  ): Promise<WalletTransactionPreview> {
    const network = getUtxoProductNetwork(draft.networkId)
    if (network.walletAssetId !== draft.assetId) {
      seed.fill(0)
      throw new Error(
        `${draft.assetId.toUpperCase()} is not configured on ${draft.networkId}`
      )
    }
    const key = this.#addUtxoProductVaultKey(
      profile,
      seed,
      draft.networkId
    )
    try {
      const adapter = await this.#adapter(draft.networkId)
      const account = await this.#deriveUtxoProductAccount(
        adapter,
        profile,
        draft.networkId,
        key
      )
      const transaction = await adapter.previewSend({
        networkId: draft.networkId,
        account,
        assetId: network.adapterAssetId,
        to: draft.to,
        amountAtomic: parseDecimalUnits(draft.amount, 8).toString(),
        ...(draft.memo ? { memo: draft.memo } : {}),
        ...(draft.feeRateAtomicPerVbyte
          ? { feeRateAtomicPerVbyte: draft.feeRateAtomicPerVbyte }
          : {}),
        ...(network.endpoint ? { endpoint: network.endpoint } : {}),
        fallbackEndpoints: network.fallbackEndpoints,
        ...(network.esploraUrl ? { esploraUrl: network.esploraUrl } : {}),
        confirmedOnly: true
      } as UtxoSendRequest)
      this.#assertPrepared(
        transaction,
        network.chainId,
        draft.networkId,
        'send',
        key
      )
      const preview = this.#registerPrepared(transaction, key, profile.id)
      try {
        return toUtxoProductTransactionPreview(preview, draft)
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  async acquirePrivacyProductAccountLease(
    profile: PrivacyProductProfile,
    seed: Buffer,
    networkId: PrivacyWalletNetworkId,
    scanPolicy?: PrivacyWalletScanPolicy
  ): Promise<PrivacyProductAccountLease> {
    const network = getPrivacyProductNetwork(networkId)
    const binding = await this.#keys.addPrivacyVault({
      chainId: network.chainId,
      networkId,
      profileId: profile.id,
      seed,
      accountIndex: profile.accountIndex,
      derivationPath: network.derivationPath(profile.accountIndex),
      scanPolicy: scanPolicy ?? privacyWalletScanPolicy(profile, networkId)
    })
    try {
      const adapter = await this.#adapter(networkId)
      const account = await adapter.derivePublicAccount({
        networkId,
        key: binding.key,
        accountIndex: profile.accountIndex,
        addressIndex: 0
      })
      return Object.freeze({
        account,
        key: binding.key,
        session: binding.session
      })
    } catch (error) {
      this.#keys.dispose(binding.key)
      throw error
    }
  }

  releasePrivacyProductAccountLease(lease: PrivacyProductAccountLease): void {
    this.#keys.dispose(lease.key)
  }

  async derivePrivacyProductPublicAccount(
    profile: PrivacyProductProfile,
    seed: Buffer,
    networkId: PrivacyWalletNetworkId
  ): Promise<ChainPublicAccount> {
    const lease = await this.acquirePrivacyProductAccountLease(
      profile,
      seed,
      networkId
    )
    try {
      return lease.account
    } finally {
      this.releasePrivacyProductAccountLease(lease)
    }
  }

  async deriveZcashTransparentFallbackAddress(
    profile: PrivacyProductProfile,
    seed: Buffer
  ): Promise<string> {
    const lease = await this.acquirePrivacyProductAccountLease(
      profile,
      seed,
      'zcash-mainnet'
    )
    try {
      return zcashTransparentFallbackAddress(lease.session)
    } finally {
      this.releasePrivacyProductAccountLease(lease)
    }
  }

  async deriveZcashSaplingSwapAddress(
    profile: PrivacyProductProfile,
    seed: Buffer
  ): Promise<string> {
    if (!this.#privacyWallet) {
      seed.fill(0)
      throw new ChainAdapterError(
        'signer_unavailable',
        'The privacy wallet signer is unavailable'
      )
    }
    const sensitiveSeed = new SensitiveBytes(seed)
    seed.fill(0)
    try {
      const result = await this.#privacyWallet.deriveReceiveAddress({
        chainId: 'zcash',
        networkId: 'zcash-mainnet',
        accountIndex: profile.accountIndex,
        addressIndex: 0,
        receiverPolicy: 'sapling',
        seed: sensitiveSeed
      })
      if (
        !/^zs1[0-9a-z]+$/u.test(result.address) ||
        result.metadata?.receiver !== 'sapling' ||
        result.metadata?.derivation !== 'stateless-offline'
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash wallet did not derive a native Sapling swap receiver'
        )
      }
      return result.address
    } finally {
      sensitiveSeed.dispose()
    }
  }

  async getZcashTransactionStatus(
    profile: PrivacyProductProfile,
    seed: Buffer,
    transactionId: string,
    scanTransactionId?: string
  ): Promise<'pending' | 'confirmed' | 'failed' | undefined> {
    if (
      !/^[a-fA-F0-9]{64}$/u.test(transactionId) ||
      (scanTransactionId !== undefined &&
        !/^[a-fA-F0-9]{64}$/u.test(scanTransactionId))
    ) {
      seed.fill(0)
      throw new ChainAdapterError(
        'invalid_request',
        'Zcash transaction ID is invalid'
      )
    }
    const lease = await this.acquirePrivacyProductAccountLease(
      profile,
      seed,
      'zcash-mainnet',
      scanTransactionId
        ? { kind: 'transaction', transactionId: scanTransactionId }
        : undefined
    )
    try {
      const history = await this.#privacyWallet!.refreshHistory(
        lease.key.id,
        { limit: 100 }
      )
      return history.items.find(
        (item) =>
          item.transactionId.toLowerCase() === transactionId.toLowerCase()
      )?.status
    } finally {
      this.releasePrivacyProductAccountLease(lease)
    }
  }

  async previewZcashTransparentShield(
    profile: PrivacyProductProfile,
    seed: Buffer,
    scanTransactionId: string
  ): Promise<WalletTransactionPreview> {
    if (!this.#privacyWallet) {
      seed.fill(0)
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Zcash privacy wallet is unavailable'
      )
    }
    if (!/^[a-fA-F0-9]{64}$/u.test(scanTransactionId)) {
      seed.fill(0)
      throw new ChainAdapterError(
        'invalid_request',
        'The confirmed Zcash payout transaction ID is invalid'
      )
    }
    const network = getPrivacyProductNetwork('zcash-mainnet')
    const binding = await this.#keys.addPrivacyVault({
      chainId: network.chainId,
      networkId: network.id,
      profileId: profile.id,
      seed,
      accountIndex: profile.accountIndex,
      derivationPath: network.derivationPath(profile.accountIndex),
      scanPolicy: {
        kind: 'transaction',
        transactionId: scanTransactionId
      }
    })
    try {
      const transparentAddress = zcashTransparentFallbackAddress(
        binding.session
      )
      await this.#privacyWallet.refreshBalance(binding.key.id)
      const prepared = await this.#privacyWallet.prepareShield(binding.key.id)
      const transaction = createPreparedTransaction({
        chainId: network.chainId,
        networkId: network.id,
        operation: 'send',
        createdAtMs: this.#now(),
        expiresAtMs: prepared.expiresAtMs,
        intent: {
          from: transparentAddress,
          to: binding.session.address,
          assetId: network.adapterAssetId,
          amountAtomic: prepared.amountAtomic,
          fee: {
            assetId: network.adapterAssetId,
            amountAtomic: prepared.feeAtomic,
            maximum: true
          },
          warnings: [...prepared.warnings]
        },
        signing: {
          engine: 'external',
          format: prepared.payloadFormat,
          signedFormat: prepared.signedFormat,
          key: { ...binding.key },
          payload: prepared.payload
        },
        chainData: {
          transactionId: prepared.transactionId,
          payloadFormat: prepared.payloadFormat,
          autoShield: true,
          presentation: {
            assetDecimals: network.decimals,
            feeDecimals: network.decimals,
            feeSymbol: network.feeSymbol
          }
        }
      })
      this.#assertPrepared(
        transaction,
        network.chainId,
        network.id,
        'send',
        binding.key
      )
      const preview = this.#registerPrepared(
        transaction,
        binding.key,
        profile.id
      )
      try {
        return toWalletTransactionPreview(preview, {
          assetDecimals: network.decimals,
          feeDecimals: network.decimals,
          feeSymbol: network.feeSymbol
        })
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      this.#keys.dispose(binding.key)
      throw error
    }
  }

  async previewZcashPoolTransfer(
    profile: PrivacyProductProfile,
    seed: Buffer,
    direction: ZcashPoolTransferDirection
  ): Promise<WalletTransactionPreview> {
    if (!this.#privacyWallet) {
      seed.fill(0)
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Zcash privacy wallet is unavailable'
      )
    }
    const network = getPrivacyProductNetwork('zcash-mainnet')
    const binding = await this.#keys.addPrivacyVault({
      chainId: network.chainId,
      networkId: network.id,
      profileId: profile.id,
      seed,
      accountIndex: profile.accountIndex,
      derivationPath: network.derivationPath(profile.accountIndex),
      scanPolicy: privacyWalletScanPolicy(profile, network.id)
    })
    try {
      const transparentAddress = zcashTransparentFallbackAddress(
        binding.session
      )
      await this.#privacyWallet.refreshBalance(binding.key.id)
      const prepared =
        direction === 'shield'
          ? await this.#privacyWallet.prepareShield(binding.key.id)
          : await this.#privacyWallet.prepareUnshield(binding.key.id)
      const sourceAssetId =
        direction === 'shield' ? 'zec-unshielded' : 'zec'
      const transaction = createPreparedTransaction({
        chainId: network.chainId,
        networkId: network.id,
        operation: 'send',
        createdAtMs: this.#now(),
        expiresAtMs: prepared.expiresAtMs,
        intent: {
          from:
            direction === 'shield'
              ? transparentAddress
              : binding.session.address,
          to:
            direction === 'shield'
              ? binding.session.address
              : transparentAddress,
          assetId: sourceAssetId,
          amountAtomic: prepared.amountAtomic,
          fee: {
            assetId: sourceAssetId,
            amountAtomic: prepared.feeAtomic,
            maximum: false
          },
          warnings: [...prepared.warnings]
        },
        signing: {
          engine: 'external',
          format: prepared.payloadFormat,
          signedFormat: prepared.signedFormat,
          key: { ...binding.key },
          payload: prepared.payload
        },
        chainData: {
          transactionId: prepared.transactionId,
          payloadFormat: prepared.payloadFormat,
          zcashPoolTransfer: direction,
          presentation: {
            assetDecimals: network.decimals,
            feeDecimals: network.decimals,
            feeSymbol: network.feeSymbol
          }
        }
      })
      this.#assertPrepared(
        transaction,
        network.chainId,
        network.id,
        'send',
        binding.key
      )
      const preview = this.#registerPrepared(
        transaction,
        binding.key,
        profile.id
      )
      try {
        return toWalletTransactionPreview(preview, {
          assetDecimals: network.decimals,
          feeDecimals: network.decimals,
          feeSymbol: network.feeSymbol
        })
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      this.#keys.dispose(binding.key)
      throw error
    }
  }

  async estimateZcashSend(
    profile: PrivacyProductProfile,
    seed: Buffer,
    draft: { to: string; amount: string; memo?: string; memoRecipient?: string }
  ): Promise<{ feeAtomic: string; maximumAmountAtomic: string }> {
    if (!this.#privacyWallet) {
      seed.fill(0)
      throw new ChainAdapterError('signer_unavailable', 'The privacy wallet signer is unavailable')
    }
    const lease = await this.acquirePrivacyProductAccountLease(profile, seed, 'zcash-mainnet')
    try {
      return await this.#privacyWallet.estimateSend(lease.key.id, {
        to: draft.to,
        amountAtomic: parseDecimalUnits(draft.amount, 8).toString(),
        ...(draft.memo !== undefined ? { memo: draft.memo } : {}),
        ...(draft.memoRecipient !== undefined ? { memoRecipient: draft.memoRecipient } : {})
      })
    } finally {
      this.releasePrivacyProductAccountLease(lease)
    }
  }

  async previewPrivacyProductSend(
    profile: PrivacyProductProfile,
    seed: Buffer,
    draft: WalletSendDraft & { networkId: PrivacyWalletNetworkId }
  ): Promise<WalletTransactionPreview> {
    const network = getPrivacyProductNetwork(draft.networkId)
    if (!privacyProductNetworkSupportsAsset(network, draft.assetId)) {
      seed.fill(0)
      throw new Error(
        `${draft.assetId.toUpperCase()} is not configured on ${draft.networkId}`
      )
    }
    const binding = await this.#keys.addPrivacyVault({
      chainId: network.chainId,
      networkId: draft.networkId,
      profileId: profile.id,
      seed,
      accountIndex: profile.accountIndex,
      derivationPath: network.derivationPath(profile.accountIndex),
      scanPolicy: privacyWalletScanPolicy(profile, draft.networkId)
    })
    try {
      const adapter = await this.#adapter(draft.networkId)
      const account = await adapter.derivePublicAccount({
        networkId: draft.networkId,
        key: binding.key,
        accountIndex: profile.accountIndex,
        addressIndex: 0
      })
      const transaction = await adapter.previewSend({
        networkId: draft.networkId,
        account,
        assetId: draft.assetId,
        to: draft.to,
        amountAtomic: parseDecimalUnits(
          draft.amount,
          network.decimals
        ).toString(),
        ...(draft.memo !== undefined ? { memo: draft.memo } : {}),
        ...(draft.memoRecipient !== undefined
          ? { options: { memoRecipient: draft.memoRecipient } }
          : {})
      })
      this.#assertPrepared(
        transaction,
        network.chainId,
        draft.networkId,
        'send',
        binding.key
      )
      const preview = this.#registerPrepared(
        transaction,
        binding.key,
        profile.id
      )
      try {
        return toWalletTransactionPreview(preview, {
          assetDecimals: network.decimals,
          feeDecimals: network.decimals,
          feeSymbol: network.feeSymbol
        })
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      this.#keys.dispose(binding.key)
      throw error
    }
  }

  async previewUtxoProductSweep(
    profile: Pick<WalletPublicProfile, 'id' | 'accountIndex'>,
    seed: Buffer,
    draft: WalletSweepDraft & { networkId: UtxoProductNetworkId }
  ): Promise<WalletTransactionPreview> {
    const network = getUtxoProductNetwork(draft.networkId)
    if (network.walletAssetId !== draft.assetId) {
      seed.fill(0)
      throw new Error(
        `${draft.assetId.toUpperCase()} is not configured on ${draft.networkId}`
      )
    }
    const destinationKey = this.#addUtxoProductVaultKey(
      profile,
      seed,
      draft.networkId
    )
    let sourceKey: SigningKeyReference | undefined
    try {
      sourceKey = this.#keys.addUtxoImported(
        draft.networkId,
        draft.sourceSecret
      )
      const adapter = await this.#adapter(draft.networkId)
      const destinationAccount = await this.#deriveUtxoProductAccount(
        adapter,
        profile,
        draft.networkId,
        destinationKey
      )
      const transaction = await adapter.previewSweep({
        networkId: draft.networkId,
        destinationAccount,
        sourceKey,
        assetId: network.adapterAssetId,
        ...(network.endpoint ? { endpoint: network.endpoint } : {}),
        fallbackEndpoints: network.fallbackEndpoints,
        ...(network.esploraUrl ? { esploraUrl: network.esploraUrl } : {}),
        confirmedOnly: true
      } as UtxoSweepRequest)
      this.#assertPrepared(
        transaction,
        network.chainId,
        draft.networkId,
        'sweep',
        sourceKey
      )
      const preview = this.#registerPrepared(
        transaction,
        sourceKey,
        profile.id
      )
      try {
        return toUtxoProductTransactionPreview(preview, {
          assetId: network.walletAssetId,
          networkId: draft.networkId
        })
      } catch (error) {
        this.cancel(preview.id)
        throw error
      }
    } catch (error) {
      if (sourceKey) this.#keys.dispose(sourceKey)
      throw error
    } finally {
      this.#keys.dispose(destinationKey)
    }
  }

  async previewSweep(
    profile: WalletPublicProfile,
    draft: WalletSweepDraft
  ): Promise<WalletTransactionPreview> {
    const chainId = existingChainIdForNetwork(draft.networkId)
    const key = this.#keys.addImported(chainId, draft.sourceSecret)
    try {
      const adapter = await this.#adapter(draft.networkId)
      const destinationAccount = walletChainAccount(profile, draft.networkId)
      const transaction = await adapter.previewSweep({
        networkId: draft.networkId,
        destinationAccount,
        sourceKey: key,
        assetId: draft.assetId
      } as ChainSweepRequest)
      this.#assertPrepared(
        transaction,
        chainId,
        draft.networkId,
        'sweep',
        key
      )
      return this.#register(transaction, key, profile.id)
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  async confirm(
    previewId: string,
    beforeBroadcast?: (
      checkpoint: WalletSignedTransactionCheckpoint
    ) => Promise<void> | void
  ): Promise<WalletBroadcastResult> {
    const lease = this.#takeLease(previewId)
    const profileId = lease?.profileId
    const confirmPrepared = () =>
      this.#store.confirm(
        previewId,
        this.#signer,
        async (verified) => {
          if (beforeBroadcast) {
            const transactionId = verified.signed.transactionId
            if (!transactionId) {
              throw new ChainAdapterError(
                'verification_failed',
                'The signed transaction omitted its deterministic transaction ID'
              )
            }
            await beforeBroadcast({
              transactionId,
              signedFormat: verified.signed.format,
              signedTransactionBase64: Buffer.from(
                verified.signed.encoded
              ).toString('base64'),
              preparedCommitment: verified.prepared.commitment
            })
          }
          const adapter = lease?.broadcaster
            ? undefined
            : await (await this.#registry).getAdapter(verified.prepared.chainId)
          let checkpoint
          let tronCheckpoint
          let xrpCheckpoint
          if (
            !lease?.skipJournals &&
            verified.prepared.chainId === 'evm' &&
            this.#journal
          ) {
            if (!profileId) {
              throw new Error('EVM transaction preview lost its wallet binding')
            }
            checkpoint = await this.#journal.checkpointSigned(
              profileId,
              verified,
              lease.customAsset,
              lease.customEvmNetwork
            )
          }
          if (
            !lease?.skipJournals &&
            verified.prepared.chainId === TRON_CHAIN_ID &&
            this.#tronJournal
          ) {
            if (!profileId) {
              throw new Error('TRON transaction preview lost its wallet binding')
            }
            tronCheckpoint = await this.#tronJournal.checkpointSigned(
              profileId,
              verified
            )
          }
          if (
            !lease?.skipJournals &&
            verified.prepared.chainId === 'xrp' &&
            verified.prepared.networkId === 'xrp-mainnet' &&
            this.#xrpJournal
          ) {
            if (!profileId) {
              throw new Error('XRP transaction preview lost its wallet binding')
            }
            xrpCheckpoint = await this.#xrpJournal.checkpointSigned(
              profileId,
              verified
            )
          }
          let result
          try {
            result = lease?.broadcaster
              ? await lease.broadcaster(verified)
              : await adapter!.broadcastPrepared(verified)
          } catch (error) {
            if (
              checkpoint &&
              this.#journal &&
              error instanceof ChainAdapterError &&
              (!error.retryable ||
                error.code === 'insufficient_balance' ||
                error.code === 'invalid_request' ||
                error.code === 'stale_state' ||
                error.code === 'preview_expired')
            ) {
              await this.#journal.markFailed(checkpoint).catch(() => undefined)
            }
            if (
              tronCheckpoint &&
              this.#tronJournal &&
              error instanceof ChainAdapterError &&
              (!error.retryable ||
                error.code === 'stale_state' ||
                error.code === 'preview_expired')
            ) {
              await this.#tronJournal.markFailed(tronCheckpoint)
            }
            if (
              xrpCheckpoint &&
              this.#xrpJournal &&
              error instanceof ChainAdapterError &&
              (error.code === 'broadcast_rejected' ||
                error.code === 'preview_expired' ||
                error.code === 'stale_state')
            ) {
              await this.#xrpJournal.markFailed(xrpCheckpoint)
            }
            throw error
          }
          if (
            verified.signed.transactionId &&
            result.transactionId.toLowerCase() !==
              verified.signed.transactionId.toLowerCase()
          ) {
            throw new ChainAdapterError(
              'verification_failed',
              'Broadcast transaction ID does not match the locally signed bytes',
              {
                chainId: verified.prepared.chainId,
                networkId: verified.prepared.networkId,
                operation: 'broadcastPrepared'
              }
            )
          }
          if (checkpoint && this.#journal) {
            await this.#journal.markSubmitted(
              checkpoint.profileId,
              checkpoint.txHash,
              result.acceptedAt
            )
          }
          if (tronCheckpoint && this.#tronJournal) {
            await this.#tronJournal.markSubmitted(
              tronCheckpoint,
              result.acceptedAt
            )
          }
          if (xrpCheckpoint && this.#xrpJournal) {
            await this.#xrpJournal.markSubmitted(
              xrpCheckpoint,
              result.acceptedAt
            )
          }
          return { txid: result.transactionId }
        },
        async (prepared) => {
          if (!lease?.evmLane) return
          assertEvmPreparedSigningPolicy(
            prepared,
            lease.customEvmNetwork,
            lease.customAsset
          )
          if (!lease.evmLane.replacement) {
            await assertEvmPreparedNonceCurrent(
              this.#transport,
              prepared,
              lease.customEvmNetwork
            )
          }
        }
      )
    try {
      if (!lease?.evmLane) {
        if (lease?.accountLane) {
          return await this.#runAccountExclusive(
            lease.accountLane,
            confirmPrepared
          )
        }
        return await confirmPrepared()
      }
      return await this.#evmTransactions.runExclusive(
        lease.evmLane.networkId,
        lease.evmLane.owner,
        async () => {
          const lane = lease.evmLane
          if (
            lane &&
            this.#publicStateStore &&
            (await this.#publicStateStore.getSwapExecutions()).some(
              (checkpoint) =>
                checkpoint.version === 2 &&
                checkpoint.networkId === lane.networkId &&
                checkpoint.owner.toLowerCase() ===
                  lane.owner.toLowerCase()
            )
          ) {
            throw new ChainAdapterError(
              'stale_state',
              `A protected ${lane.networkId} swap is unresolved; ARX will not submit another transaction from this account yet`,
              {
                chainId: 'evm',
                networkId: lane.networkId,
                operation: 'broadcastPrepared'
              }
            )
          }
          return await confirmPrepared()
        }
      )
    } finally {
      this.#disposeLease(lease)
    }
  }

  async signOnly(previewId: string): Promise<WalletSignedTransactionResult> {
    const lease = this.#takeLease(previewId)
    try {
      return await this.#store.confirm(
        previewId,
        this.#signer,
        async (verified) => ({
          ...(verified.signed.transactionId
            ? { transactionId: verified.signed.transactionId }
            : {}),
          signedFormat: verified.signed.format,
          signedTransactionBase64: Buffer.from(
            verified.signed.encoded
          ).toString('base64'),
          preparedCommitment: verified.prepared.commitment
        })
      )
    } finally {
      this.#disposeLease(lease)
    }
  }

  cancel(previewId: string): void {
    this.#store.cancel(previewId)
    this.#release(previewId)
  }

  async previewEvmPendingTransactionAction(
    profile: WalletPublicProfile,
    seed: Buffer,
    request: EvmPendingTransactionActionRequest
  ): Promise<WalletTransactionPreview> {
    let key: SigningKeyReference
    let original: Awaited<ReturnType<EvmTransactionJournal['getTransaction']>>
    try {
      if (!this.#journal) {
        throw new Error('The EVM transaction journal is unavailable')
      }
      original = await this.#journal.getTransaction(profile.id, request.txid)
      if (
        !original ||
        original.networkId !== request.networkId ||
        (original.operation !== 'send' && original.operation !== 'speed-up') ||
        (original.status !== 'signed' &&
          original.status !== 'submitted' &&
          original.status !== 'reorged')
      ) {
        throw new Error('This EVM transaction is no longer replaceable')
      }
      key = this.#keys.addVault('evm', seed, profile.accountIndex)
    } catch (error) {
      seed.fill(0)
      throw error
    }
    try {
      const transaction = await prepareEvmPendingTransactionAction(
        this.#transport,
        this.#now,
        original,
        profile.evmAddress,
        request.action,
        key
      )
      this.#assertPrepared(
        transaction,
        'evm',
        request.networkId,
        'send',
        key
      )
      return this.#register(transaction, key, profile.id)
    } catch (error) {
      this.#keys.dispose(key)
      throw error
    }
  }

  async reconcileEvmTransactions(profileId: string): Promise<void> {
    await this.#journal?.reconcile(profileId)
  }

  async reconcileTronTransactions(profileId: string): Promise<void> {
    await this.#tronJournal?.reconcile(profileId)
  }

  async reconcileXrpTransactions(profileId: string): Promise<void> {
    await this.#xrpJournal?.reconcile(profileId, {
      resolveConfirmation: async (request) => {
        const adapter = (await this.#adapter(
          request.networkId
        )) as unknown as XrpChainAdapter
        if (typeof adapter.getTransactionConfirmation !== 'function') {
          throw new Error('The XRP adapter cannot reconcile submitted transactions')
        }
        return await adapter.getTransactionConfirmation(request)
      },
      rebroadcastSignedTransaction: async (request) => {
        const adapter = (await this.#adapter(
          request.networkId
        )) as unknown as XrpChainAdapter
        if (typeof adapter.rebroadcastSignedTransaction !== 'function') {
          throw new Error('The XRP adapter cannot recover a signed transaction')
        }
        return await adapter.rebroadcastSignedTransaction(request)
      }
    })
  }

  async getEvmWalletActivity(
    profileId: string,
    assetId: WalletAssetKey,
    networkId: WalletNetworkKey
  ): Promise<WalletActivityItem[]> {
    return this.#journal?.getWalletActivity(profileId, assetId, networkId) ?? []
  }

  async getTronWalletActivity(
    profileId: string,
    assetId: 'trx' | 'usdt',
    networkId: TronWalletNetworkId
  ): Promise<WalletActivityItem[]> {
    return (
      this.#tronJournal?.getWalletActivity(profileId, assetId, networkId) ?? []
    )
  }

  async getXrpWalletActivity(
    profileId: string,
    networkId: 'xrp-mainnet'
  ): Promise<WalletActivityItem[]> {
    return this.#xrpJournal?.getWalletActivity(profileId, networkId) ?? []
  }

  dispose(): void {
    this.#store.dispose()
    for (const previewId of [...this.#leases.keys()]) this.#release(previewId)
    this.#keys.disposeAll()
    void this.#registry.then((registry) => registry.dispose())
  }

  async disposeAndWaitForPrivacyWallet(): Promise<void> {
    this.dispose()
    await this.#privacyWallet?.flushReleasedLeases()
    await this.#privacyWallet?.suspend()
  }

  async #adapter(networkId: string): Promise<ChainAdapter> {
    const registry = await this.#registry
    const chainId = registry.chainIdForNetwork(networkId)
    if (!chainId) throw new Error(`${networkId} has no registered chain adapter`)
    return registry.getAdapter(chainId)
  }

  #addTronVaultKey(
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    entropy: Buffer
  ): SigningKeyReference {
    return this.#keys.addWalletCoreVault({
      chainId: TRON_CHAIN_ID,
      entropy,
      accountIndex: profile.accountIndex,
      coinType: TRON_COIN_TYPE,
      derivationPath: `m/44'/${TRON_COIN_TYPE}'/${profile.accountIndex}'/0/0`
    })
  }

  #addWalletCoreProductVaultKey(
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    entropy: Buffer,
    networkId: WalletCoreProductNetworkId
  ): SigningKeyReference {
    const network = getWalletCoreProductNetwork(networkId)
    return this.#keys.addWalletCoreVault({
      chainId: network.chainId,
      entropy,
      accountIndex: profile.accountIndex,
      coinType: network.coinType,
      derivationPath: network.derivationPath(profile.accountIndex)
    })
  }

  #addUtxoProductVaultKey(
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    seed: Buffer,
    networkId: UtxoProductNetworkId
  ): SigningKeyReference {
    return this.#keys.addUtxoVault({
      networkId,
      seed,
      accountIndex: profile.accountIndex
    })
  }

  async #deriveTronAccount(
    adapter: ChainAdapter,
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    networkId: TronWalletNetworkId,
    key: SigningKeyReference
  ): Promise<TronPublicAccount> {
    return (await adapter.derivePublicAccount({
      networkId,
      key,
      accountIndex: profile.accountIndex,
      addressIndex: 0
    })) as TronPublicAccount
  }

  async #deriveWalletCoreProductAccount(
    adapter: ChainAdapter,
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    networkId: WalletCoreProductNetworkId,
    key: SigningKeyReference
  ) {
    return adapter.derivePublicAccount({
      networkId,
      key,
      accountIndex: profile.accountIndex,
      addressIndex: 0
    })
  }

  async #deriveUtxoProductAccount(
    adapter: ChainAdapter,
    profile: Pick<WalletPublicProfile, 'accountIndex'>,
    networkId: UtxoProductNetworkId,
    key: SigningKeyReference
  ): Promise<UtxoPublicAccount> {
    const network = getUtxoProductNetwork(networkId)
    return (await adapter.derivePublicAccount({
      networkId,
      key,
      accountIndex: profile.accountIndex,
      addressIndex: 0,
      addressType: network.addressType
    } as UtxoDeriveRequest)) as UtxoPublicAccount
  }

  #assertPrepared(
    transaction: PreparedTransaction,
    chainId: string,
    networkId: string,
    operation: 'send' | 'sweep',
    key: SigningKeyReference
  ): void {
    if (
      transaction.chainId !== chainId ||
      transaction.networkId !== networkId ||
      transaction.operation !== operation ||
      transaction.signing.key.id !== key.id ||
      transaction.signing.key.kind !== key.kind
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Chain adapter returned a prepared transaction for the wrong request',
        {
          chainId,
          networkId,
          operation: operation === 'send' ? 'previewSend' : 'previewSweep'
        }
      )
    }
  }

  #register(
    transaction: PreparedTransaction,
    key: SigningKeyReference,
    profileId?: string
  ): WalletTransactionPreview {
    const presentation = presentationFromPrepared(transaction)
    const preview = this.#registerPrepared(transaction, key, profileId)
    return toWalletTransactionPreview(preview, presentation)
  }

  #registerPrepared(
    transaction: PreparedTransaction,
    key: SigningKeyReference,
    profileId?: string,
    options: Pick<
      PreviewKeyLease,
      | 'broadcaster'
      | 'disposeAdapter'
      | 'skipJournals'
      | 'customAsset'
      | 'customEvmNetwork'
    > = {}
  ): PreparedTransactionPreview {
    const expiresAtMs = transaction.expiresAtMs
    const preview = this.#store.add(transaction)
    const timer = setTimeout(
      () => this.#release(preview.id),
      Math.max(0, expiresAtMs - this.#now())
    )
    timer.unref()
    const evmLane =
      transaction.chainId === 'evm'
        ? {
            networkId: transaction.networkId,
            owner: transaction.intent.from,
            replacement: Boolean(transaction.chainData.replacement)
          }
        : undefined
    const accountLane =
      !evmLane && transaction.intent.from
        ? `${transaction.networkId}:${transaction.intent.from.toLowerCase()}`
        : undefined
    this.#leases.set(preview.id, {
      key,
      timer,
      profileId,
      ...options,
      ...(evmLane ? { evmLane } : {}),
      ...(accountLane ? { accountLane } : {})
    })
    return preview
  }

  #takeLease(previewId: string): PreviewKeyLease | undefined {
    const lease = this.#leases.get(previewId)
    if (!lease) return undefined
    this.#leases.delete(previewId)
    clearTimeout(lease.timer)
    return lease
  }

  #disposeLease(lease: PreviewKeyLease | undefined): void {
    if (!lease) return
    clearTimeout(lease.timer)
    this.#keys.dispose(lease.key)
    if (lease.disposeAdapter) {
      void Promise.resolve(lease.disposeAdapter()).catch(() => undefined)
    }
  }

  #release(previewId: string): void {
    this.#disposeLease(this.#takeLease(previewId))
  }

  async #runAccountExclusive<T>(
    laneKey: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = this.#accountSendQueues.get(laneKey) ?? Promise.resolve()
    const current = previous.then(operation, operation)
    const cleanup = current.then(
      () => undefined,
      () => undefined
    )
    this.#accountSendQueues.set(laneKey, cleanup)
    try {
      return await current
    } finally {
      if (this.#accountSendQueues.get(laneKey) === cleanup) {
        this.#accountSendQueues.delete(laneKey)
      }
    }
  }
}
