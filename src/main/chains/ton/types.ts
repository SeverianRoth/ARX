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
  ReceiveAddressRequest,
  SigningKeyReference
} from '../foundation/adapter'

import type {
  TON_MAINNET_ID,
  TON_WALLET_VERSION
} from './constants'

export type TonNetworkId = typeof TON_MAINNET_ID
export type TonWalletVersion = typeof TON_WALLET_VERSION
export type TonAccountState = 'active' | 'frozen' | 'uninitialized'

export interface TonPublicAccount extends ChainPublicAccount {
  chainId: 'ton'
  networkId: TonNetworkId
  derivationPath: string
  publicKey: string
  rawAddress: string
  walletVersion: TonWalletVersion
  walletId: number
  stateInitBoc: string
  signingKey: SigningKeyReference
}

export interface TonPreparedData extends JsonObject {
  walletVersion: TonWalletVersion
  walletId: number
  publicKeyHex: string
  senderRawAddress: string
  recipientRawAddress: string
  seqno: number
  accountState: TonAccountState
  validUntil: number
  bounce: boolean
  sendMode: number
  messageKind: 'native' | 'jetton'
  unsignedBodyBoc: string
  stateInitBoc: string | null
  stateInitCodeBoc: string | null
  stateInitDataBoc: string | null
  senderBalanceAtomic: string
  requiredTonAtomic: string
  attachedTonAtomic: string
  estimatedFeeAtomic: string
  maximumFeeAtomic: string
  storageFeeAtomic: string
  forwardFeeAtomic: string
  gasFeeAtomic: string
  inboundForwardFeeAtomic: string
  jettonAssetId: string | null
  jettonMasterRawAddress: string | null
  jettonWalletRawAddress: string | null
  jettonForwardTonAtomic: string | null
  jettonBalanceAtomic: string | null
  queryId: string | null
}

export interface TonTypeMap extends ChainAdapterTypeMap {
  deriveRequest: DerivePublicAccountRequest
  publicAccount: TonPublicAccount
  addressRequest: AddressValidationRequest
  balanceRequest: ChainAccountRequest<TonPublicAccount>
  historyRequest: ChainHistoryRequest<TonPublicAccount>
  receiveRequest: ReceiveAddressRequest<TonPublicAccount>
  sendRequest: ChainSendRequest<TonPublicAccount>
  sweepRequest: ChainSweepRequest<TonPublicAccount>
  preparedData: TonPreparedData
}

export interface TonNetworkConfig {
  id: TonNetworkId
  endpoint: string
  testOnly: boolean
  allowBroadcast: boolean
}

export interface TonJettonDefinition {
  assetId: string
  networkId: TonNetworkId
  symbol: string
  decimals: number
  /** Trusted allowlisted master. Metadata is never an identity boundary. */
  masterAddress: string
}

export interface TonAdapterConfig {
  networks: Readonly<Record<TonNetworkId, TonNetworkConfig>>
  jettons: readonly TonJettonDefinition[]
  feeSafetyBps: number
  defaultJettonAttachedTonAtomic: string
  defaultJettonForwardTonAtomic: string
}

export interface TonAddressInfo {
  raw: string
  friendly: string
  bounceableFriendly: string
  nonBounceableFriendly: string
  bounceable: boolean | null
  testOnly: boolean | null
  networkTagged: boolean
}

export interface TonAccountSnapshot {
  state: TonAccountState
  balanceAtomic: bigint
  lastTransactionLt?: string
  lastTransactionHash?: string
}

export interface TonFeeEstimate {
  totalAtomic: bigint
  storageAtomic: bigint
  forwardAtomic: bigint
  gasAtomic: bigint
  inboundForwardAtomic: bigint
}

export interface TonJettonWalletSnapshot {
  walletAddress: string
  walletRawAddress: string
  ownerRawAddress: string
  masterRawAddress: string
  balanceAtomic: bigint
  active: boolean
}
