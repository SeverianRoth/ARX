import type {
  ChainAccountRequest,
  ChainAdapterTypeMap,
  ChainHistoryRequest,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  JsonObject,
  ReceiveAddressRequest,
  SigningKeyReference
} from '../foundation/adapter'

export const MONERO_CHAIN_ID = 'monero'
export const MONERO_ASSET_ID = 'xmr'
export const MONERO_DECIMALS = 12
export const MONERO_NETWORK_IDS = [
  'monero-mainnet'
] as const

export type MoneroNetworkId = (typeof MONERO_NETWORK_IDS)[number]

export interface MoneroPublicAccount extends ChainPublicAccount {
  chainId: typeof MONERO_CHAIN_ID
  networkId: MoneroNetworkId
  derivationPath: string
  signingKey: SigningKeyReference
  accountIndex: number
}

export interface MoneroDeriveRequest {
  networkId: MoneroNetworkId
  key: SigningKeyReference
  accountIndex: number
  addressIndex?: number
  options?: JsonObject
}

export interface MoneroBalanceRequest
  extends ChainAccountRequest<MoneroPublicAccount> {}

export interface MoneroHistoryRequest
  extends ChainHistoryRequest<MoneroPublicAccount> {}

export interface MoneroReceiveRequest
  extends ReceiveAddressRequest<MoneroPublicAccount> {}

export interface MoneroSendRequest
  extends ChainSendRequest<MoneroPublicAccount> {}

export interface MoneroSweepRequest
  extends ChainSweepRequest<MoneroPublicAccount> {}

export type MoneroPreparedData = JsonObject & {
  transactionId: string
  payloadFormat: string
  presentation: JsonObject
}

export interface MoneroAdapterTypeMap extends ChainAdapterTypeMap {
  deriveRequest: MoneroDeriveRequest
  publicAccount: MoneroPublicAccount
  balanceRequest: MoneroBalanceRequest
  historyRequest: MoneroHistoryRequest
  receiveRequest: MoneroReceiveRequest
  sendRequest: MoneroSendRequest
  sweepRequest: MoneroSweepRequest
  preparedData: MoneroPreparedData
}
