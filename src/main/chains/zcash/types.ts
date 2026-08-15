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
import type { ZcashNetworkId } from './stateStore'

export const ZCASH_CHAIN_ID = 'zcash'
export const ZCASH_ASSET_ID = 'zec'
export const ZCASH_TRANSPARENT_ASSET_ID = 'zec-unshielded'
export const ZCASH_DECIMALS = 8

export interface ZcashPublicAccount extends ChainPublicAccount {
  chainId: typeof ZCASH_CHAIN_ID
  networkId: ZcashNetworkId
  derivationPath: string
  signingKey: SigningKeyReference
  accountIndex: number
}

export interface ZcashDeriveRequest {
  networkId: ZcashNetworkId
  key: SigningKeyReference
  accountIndex: number
  addressIndex?: number
  options?: JsonObject
}

export interface ZcashBalanceRequest
  extends ChainAccountRequest<ZcashPublicAccount> {}

export interface ZcashHistoryRequest
  extends ChainHistoryRequest<ZcashPublicAccount> {}

export interface ZcashReceiveRequest
  extends ReceiveAddressRequest<ZcashPublicAccount> {}

export interface ZcashSendRequest
  extends ChainSendRequest<ZcashPublicAccount> {
  options?: JsonObject & { memoRecipient?: string }
}

export interface ZcashSweepRequest
  extends ChainSweepRequest<ZcashPublicAccount> {}

export type ZcashPreparedData = JsonObject & {
  transactionId: string
  payloadFormat: string
  presentation: JsonObject
}

export interface ZcashAdapterTypeMap extends ChainAdapterTypeMap {
  deriveRequest: ZcashDeriveRequest
  publicAccount: ZcashPublicAccount
  balanceRequest: ZcashBalanceRequest
  historyRequest: ZcashHistoryRequest
  receiveRequest: ZcashReceiveRequest
  sendRequest: ZcashSendRequest
  sweepRequest: ZcashSweepRequest
  preparedData: ZcashPreparedData
}
