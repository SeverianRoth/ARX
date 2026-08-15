import type {
  AddressValidationRequest,
  ChainAccountRequest,
  ChainAdapterTypeMap,
  ChainHistoryRequest,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  DerivePublicAccountRequest,
  JsonObject,
  JsonValue,
  ReceiveAddressRequest,
  SigningKeyReference
} from '../foundation/adapter'

export type StellarAddressKind = 'account' | 'muxed'
export type StellarMemoType = 'none' | 'text' | 'id' | 'hash' | 'return'

export interface StellarMemoInput {
  readonly type: StellarMemoType
  readonly value?: string
}

export interface StellarPublicAccount extends ChainPublicAccount {
  readonly chainId: 'stellar'
  readonly address: string
  readonly derivationPath: string
  readonly publicKey: string
  /** Opaque main-process reference; it is not signing material. */
  readonly signingKey: SigningKeyReference
}

export interface StellarDeriveRequest extends DerivePublicAccountRequest {
  readonly addressIndex?: 0
}

export interface StellarAddressRequest extends AddressValidationRequest {
  readonly allowMuxed?: boolean
}

export interface StellarAccountRequest
  extends ChainAccountRequest<StellarPublicAccount> {}

export interface StellarHistoryRequest
  extends ChainHistoryRequest<StellarPublicAccount> {}

export type StellarSendOptions = JsonObject & {
  readonly memoType?: StellarMemoType
  readonly baseFeeAtomic?: string
  readonly expectedSequence?: string
  readonly minTime?: string
  readonly maxTime?: string
}

export interface StellarSendRequest
  extends ChainSendRequest<StellarPublicAccount> {
  readonly options?: StellarSendOptions
}

export type StellarSweepOptions = StellarSendOptions & {
  readonly accountIndex?: number
}

export interface StellarSweepRequest
  extends ChainSweepRequest<StellarPublicAccount> {
  readonly options?: StellarSweepOptions
}

export type StellarReceiveOptions = JsonObject & {
  readonly muxedId?: string
  readonly memoType?: StellarMemoType
  readonly memoValue?: string
}

export interface StellarReceiveRequest
  extends ReceiveAddressRequest<StellarPublicAccount> {
  readonly options?: StellarReceiveOptions
}

export interface StellarTrustlineRequest {
  readonly networkId: string
  readonly account: StellarPublicAccount
  readonly assetId: string
  /** int64 base units; defaults to the maximum trustline limit. Zero removes it. */
  readonly limitAtomic?: string
  readonly options?: StellarSendOptions
}

export interface StellarFeeBumpRequest {
  readonly networkId: string
  readonly feeSource: StellarPublicAccount
  /** Signed inner TransactionEnvelope XDR, base64 encoded. */
  readonly innerEnvelopeXdr: string
  /** Maximum fee per inner operation, in stroops. */
  readonly baseFeeAtomic: string
  readonly replacement?: boolean
}

export type StellarPreparedKind =
  | 'payment'
  | 'create-account'
  | 'change-trust'
  | 'fee-bump'

export type StellarPreparedData = JsonObject & {
  readonly kind: StellarPreparedKind
  readonly unsignedEnvelopeXdr: string
  readonly transactionHash: string
  readonly sourceAddress: string
  readonly sourceBaseAddress: string
  readonly destinationAddress?: string
  readonly destinationBaseAddress?: string
  readonly sequence?: string
  readonly baseFeeAtomic: string
  readonly totalFeeAtomic: string
  readonly operationCount: number
  readonly ledgerSequence?: string
  readonly ledgerCloseTime?: string
  readonly minTime?: string
  readonly maxTime?: string
  readonly minimumBalanceAtomic?: string
  readonly reserveUnits?: string
  readonly assetCode?: string
  readonly assetIssuer?: string
  readonly memoType: StellarMemoType
  readonly memoValue?: string
  readonly limitAtomic?: string
}

export interface StellarAdapterTypeMap extends ChainAdapterTypeMap {
  deriveRequest: StellarDeriveRequest
  publicAccount: StellarPublicAccount
  addressRequest: StellarAddressRequest
  balanceRequest: StellarAccountRequest
  historyRequest: StellarHistoryRequest
  receiveRequest: StellarReceiveRequest
  sendRequest: StellarSendRequest
  sweepRequest: StellarSweepRequest
  preparedData: StellarPreparedData
}
