import type { ChainTransport } from './transport'
import type {
  PreparedTransaction,
  VerifiedPreparedTransaction
} from './preparedTransaction'
import type { WalletCoreAdapterBridge } from './walletCore'
import type { PrivacyWalletAdapterBridge } from './privacyWallet'
import {
  CHAIN_OPERATIONS,
  ChainAdapterError,
  type ChainOperation
} from './errors'

export type JsonPrimitive = boolean | number | string | null
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }
export type JsonObject = { readonly [key: string]: JsonValue }

export type ChainCapability = ChainOperation
export type ChainCapabilities = Readonly<Record<ChainCapability, boolean>>

export function defineChainCapabilities(
  supported: readonly ChainCapability[]
): ChainCapabilities {
  const capabilities = Object.fromEntries(
    CHAIN_OPERATIONS.map((operation) => [operation, false])
  ) as Record<ChainCapability, boolean>
  for (const capability of supported) capabilities[capability] = true
  return Object.freeze(capabilities)
}

export interface SigningKeyReference {
  /** Opaque identifier resolved only inside the main-process signer. */
  id: string
  kind: 'vault-profile' | 'imported-session' | 'hardware' | 'watch-only'
}

const chainAccountDeriverBrand: unique symbol = Symbol('ARXChainAccountDeriver')

export type ChainDerivationEngine =
  | 'wallet-core'
  | 'ethers-v6'
  | 'chain-native'

export interface ChainAccountDerivationRequest {
  chainId: string
  networkId: string
  engine: ChainDerivationEngine
  key: SigningKeyReference
  derivationPath: string
  coinType?: number
  options?: JsonObject
}

export interface ChainAccountDerivationResult {
  address: string
  publicKey?: Uint8Array
  publicKeyType?: number
  derivationPath: string
}

export interface ChainAccountDeriverDelegate {
  derivePublicAccount(
    request: ChainAccountDerivationRequest
  ): Promise<ChainAccountDerivationResult>
}

/** Opaque main-process derivation boundary; adapters never receive seed bytes. */
export interface ChainAccountDeriver extends ChainAccountDeriverDelegate {
  readonly [chainAccountDeriverBrand]: true
}

class BoundChainAccountDeriver implements ChainAccountDeriver {
  readonly [chainAccountDeriverBrand] = true as const
  readonly #delegate: ChainAccountDeriverDelegate

  constructor(delegate: ChainAccountDeriverDelegate) {
    this.#delegate = delegate
  }

  async derivePublicAccount(
    request: ChainAccountDerivationRequest
  ): Promise<ChainAccountDerivationResult> {
    let result: ChainAccountDerivationResult
    try {
      result = await this.#delegate.derivePublicAccount(request)
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'signer_unavailable',
        'The main-process account deriver failed',
        {
          chainId: request.chainId,
          networkId: request.networkId,
          operation: 'derivePublicAccount',
          cause: error
        }
      )
    }
    if (
      typeof result !== 'object' ||
      result === null ||
      typeof result.address !== 'string' ||
      !result.address.trim() ||
      result.address.length > 512 ||
      result.derivationPath !== request.derivationPath ||
      (result.publicKey !== undefined &&
        (!(result.publicKey instanceof Uint8Array) ||
          result.publicKey.byteLength === 0 ||
          result.publicKey.byteLength > 1_024)) ||
      (result.publicKeyType !== undefined &&
        (!Number.isSafeInteger(result.publicKeyType) ||
          result.publicKeyType < 0 ||
          result.publicKeyType > 0xffff_ffff))
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The account deriver returned a mismatched public account',
        {
          chainId: request.chainId,
          networkId: request.networkId,
          operation: 'derivePublicAccount'
        }
      )
    }
    return {
      ...result,
      publicKey: result.publicKey ? Uint8Array.from(result.publicKey) : undefined
    }
  }
}

Object.freeze(BoundChainAccountDeriver.prototype)

export function createChainAccountDeriver(
  delegate: ChainAccountDeriverDelegate
): ChainAccountDeriver {
  return Object.freeze(new BoundChainAccountDeriver(delegate))
}

export const BLOCKED_CHAIN_ACCOUNT_DERIVER: ChainAccountDeriver =
  createChainAccountDeriver({
    async derivePublicAccount() {
      throw new ChainAdapterError(
        'signer_unavailable',
        'Account derivation is blocked until the wallet is unlocked'
      )
    }
  })

export function assertChainAccountDeriver(
  value: unknown
): asserts value is ChainAccountDeriver {
  if (
    typeof value !== 'object' ||
    value === null ||
    !(chainAccountDeriverBrand in value) ||
    value[chainAccountDeriverBrand] !== true
  ) {
    throw new ChainAdapterError(
      'signer_unavailable',
      'Chain modules require the main-process account derivation boundary'
    )
  }
}

export interface DerivePublicAccountRequest {
  networkId: string
  key: SigningKeyReference
  accountIndex: number
  addressIndex?: number
  options?: JsonObject
}

export interface ChainPublicAccount {
  chainId: string
  networkId: string
  accountId: string
  address: string
  derivationPath?: string
  publicKey?: string
  metadata?: JsonObject
}

export interface AddressValidationRequest {
  networkId: string
  address: string
  options?: JsonObject
}

export interface AddressValidation {
  valid: boolean
  normalizedAddress?: string
  networkId?: string
  reason?: string
  metadata?: JsonObject
}

export interface ChainAccountRequest<TAccount extends ChainPublicAccount = ChainPublicAccount> {
  networkId: string
  account: TAccount
  assets?: readonly string[]
}

export interface ChainBalance {
  assetId: string
  symbol: string
  decimals: number
  /** Exact base-unit integer. Never a floating point quantity. */
  amountAtomic: string
  metadata?: JsonObject
}

export interface BalanceSnapshot {
  chainId: string
  networkId: string
  accountId: string
  observedAt: string
  blockReference?: string
  balances: readonly ChainBalance[]
}

export interface ChainHistoryRequest<TAccount extends ChainPublicAccount = ChainPublicAccount>
  extends ChainAccountRequest<TAccount> {
  cursor?: string
  limit?: number
}

export interface ChainHistoryItem {
  id: string
  transactionId: string
  status: 'pending' | 'confirmed' | 'failed' | 'expired' | 'replaced'
  direction: 'received' | 'sent' | 'self'
  assetId: string
  amountAtomic: string
  counterparty?: string
  blockReference?: string
  timestamp?: string
  metadata?: JsonObject
}

export interface HistorySnapshot {
  chainId: string
  networkId: string
  accountId: string
  observedAt: string
  items: readonly ChainHistoryItem[]
  nextCursor?: string
  complete: boolean
}

export interface ReceiveAddressRequest<
  TAccount extends ChainPublicAccount = ChainPublicAccount
> {
  networkId: string
  account: TAccount
  addressIndex?: number
  options?: JsonObject
}

export interface ReceiveAddress {
  chainId: string
  networkId: string
  accountId: string
  address: string
  derivationPath?: string
  memo?: string
  metadata?: JsonObject
}

export interface ChainSendRequest<TAccount extends ChainPublicAccount = ChainPublicAccount> {
  networkId: string
  account: TAccount
  assetId: string
  to: string
  amountAtomic: string
  memo?: string
  options?: JsonObject
}

export interface ChainSweepRequest<
  TAccount extends ChainPublicAccount = ChainPublicAccount
> {
  networkId: string
  destinationAccount: TAccount
  sourceKey: SigningKeyReference
  assetId: string
  memo?: string
  options?: JsonObject
}

export interface ChainAdapterTypeMap {
  deriveRequest: DerivePublicAccountRequest
  publicAccount: ChainPublicAccount
  addressRequest: AddressValidationRequest
  balanceRequest: ChainAccountRequest
  historyRequest: ChainHistoryRequest
  receiveRequest: ReceiveAddressRequest
  sendRequest: ChainSendRequest
  sweepRequest: ChainSweepRequest
  preparedData: JsonObject
}

export interface ChainDescriptor {
  chainId: string
  displayName: string
  networkIds: readonly string[]
  capabilities: ChainCapabilities
}

export interface ChainAdapterContext {
  /** The only network surface chain modules receive. */
  readonly transport: ChainTransport
  /** Opaque key resolver; seed and private-key bytes never enter adapters. */
  readonly deriver: ChainAccountDeriver
  /** Optional until a verified native or sidecar host is installed. */
  readonly walletCore?: WalletCoreAdapterBridge
  /** Optional native privacy-wallet surface. Secrets never enter adapters. */
  readonly privacyWallet?: PrivacyWalletAdapterBridge
  readonly now: () => number
}

export interface ChainAdapter<
  TMap extends ChainAdapterTypeMap = ChainAdapterTypeMap
> {
  readonly descriptor: ChainDescriptor
  derivePublicAccount(request: TMap['deriveRequest']): Promise<TMap['publicAccount']>
  validateAddress(request: TMap['addressRequest']): Promise<AddressValidation>
  refreshBalances(request: TMap['balanceRequest']): Promise<BalanceSnapshot>
  refreshHistory(request: TMap['historyRequest']): Promise<HistorySnapshot>
  getReceiveAddress(request: TMap['receiveRequest']): Promise<ReceiveAddress>
  previewSend(
    request: TMap['sendRequest']
  ): Promise<PreparedTransaction<TMap['preparedData']>>
  previewSweep(
    request: TMap['sweepRequest']
  ): Promise<PreparedTransaction<TMap['preparedData']>>
  broadcastPrepared(
    transaction: VerifiedPreparedTransaction<TMap['preparedData']>
  ): Promise<BroadcastResult>
  dispose?(): Promise<void> | void
}

export interface BroadcastResult {
  transactionId: string
  acceptedAt: string
  endpointClass: 'rpc' | 'node' | 'indexer' | 'broadcast'
  metadata?: JsonObject
}

export interface ChainModule<
  TMap extends ChainAdapterTypeMap = ChainAdapterTypeMap
> {
  readonly descriptor: ChainDescriptor
  create(context: ChainAdapterContext): Promise<ChainAdapter<TMap>> | ChainAdapter<TMap>
}

export function assertAdapterCapability(
  descriptor: ChainDescriptor,
  operation: ChainCapability,
  networkId?: string
): void {
  if (descriptor.capabilities[operation]) return
  throw new ChainAdapterError(
    'unsupported',
    `${descriptor.displayName} does not support ${operation}`,
    {
      chainId: descriptor.chainId,
      networkId,
      operation
    }
  )
}
