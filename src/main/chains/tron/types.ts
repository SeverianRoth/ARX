import type {
  ChainAccountRequest,
  ChainAdapterTypeMap,
  ChainHistoryRequest,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  JsonObject,
  ReceiveAddressRequest
} from '../foundation/adapter'

export const TRON_CHAIN_ID = 'tron'
export const TRON_COIN_TYPE = 195
export const TRON_ASSET_TRX = 'tron:trx'
export const TRON_ASSET_USDT = 'tron:trc20:usdt'

export type TronBroadcastPolicy = 'disabled' | 'enabled-mainnet'

export interface TronTokenDefinition {
  readonly assetId: string
  readonly contractAddress: string
  readonly name: string
  readonly symbol: string
  readonly decimals: number
  readonly metadataPolicy: 'exact'
  readonly issuer: 'tether' | 'custom'
}

export interface TronNetworkConfig {
  readonly networkId: string
  readonly displayName: string
  readonly fullNodeUrl: string
  readonly solidityNodeUrl: string
  readonly isTestnet: false
  readonly broadcastPolicy: TronBroadcastPolicy
  readonly historyScanBlocks: number
  readonly energySafetyMultiplierBps: number
  readonly tokens: readonly TronTokenDefinition[]
}

export interface TronPublicAccount extends ChainPublicAccount {
  derivationPath: string
  metadata: {
    readonly hexAddress: string
    readonly accountIndex: number
    readonly addressIndex: number
  }
}

export interface TronAccountRequest extends ChainAccountRequest<TronPublicAccount> {}

export interface TronHistoryRequest
  extends ChainHistoryRequest<TronPublicAccount> {}

export interface TronReceiveRequest
  extends ReceiveAddressRequest<TronPublicAccount> {}

export interface TronSendRequest extends ChainSendRequest<TronPublicAccount> {}

export interface TronSweepRequest extends ChainSweepRequest<TronPublicAccount> {}

export interface TronPreparedData extends JsonObject {
  readonly transactionId: string
  readonly rawDataHex: string
  readonly refBlockBytes: string
  readonly refBlockHash: string
  readonly nodeExpirationMs: string
  readonly transactionType: 'TransferContract' | 'TriggerSmartContract'
  readonly feeLimitAtomic: string
  readonly bandwidthBytes: string
  readonly recipientActivated: boolean
}

export interface TronAdapterTypeMap extends ChainAdapterTypeMap {
  publicAccount: TronPublicAccount
  balanceRequest: TronAccountRequest
  historyRequest: TronHistoryRequest
  receiveRequest: TronReceiveRequest
  sendRequest: TronSendRequest
  sweepRequest: TronSweepRequest
  preparedData: TronPreparedData
}

export interface CreateTronAdapterOptions {
  readonly networks?: readonly TronNetworkConfig[]
}
