import type {
  ChainAccountRequest,
  ChainAdapterTypeMap,
  ChainHistoryRequest,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  JsonObject,
  SigningKeyReference
} from '../foundation/adapter'

export interface SuiPublicAccount extends ChainPublicAccount {
  derivationPath: string
  publicKey: string
  signingKey: SigningKeyReference
}

export interface SuiSendOptions extends JsonObject {
  readonly sendMax: boolean
}

export interface SuiSweepOptions extends JsonObject {
  readonly sourceAddress: string
}

export interface SuiSendRequest
  extends Omit<ChainSendRequest<SuiPublicAccount>, 'options'> {
  options?: SuiSendOptions
}

export interface SuiSweepRequest
  extends Omit<ChainSweepRequest<SuiPublicAccount>, 'options'> {
  options?: SuiSweepOptions
}

export interface SuiObjectRef extends JsonObject {
  objectId: string
  version: string
  digest: string
  balance: string
  coinType: string
  role: 'asset' | 'gas'
}

export interface SuiGasSummary extends JsonObject {
  computationCost: string
  storageCost: string
  storageRebate: string
  nonRefundableStorageFee: string
  netFee: string
  safeBudget: string
}

export interface SuiPreparedData extends JsonObject {
  transactionDigest: string
  objectRefs: readonly SuiObjectRef[]
  gasPrice: string
  gasBudget: string
  devInspectGas: SuiGasSummary
  dryRunGas: SuiGasSummary
  staleRebuilds: number
  amountSemantics:
    | 'exact'
    | 'all-balance-minus-actual-gas'
    | 'protocol-exact-input'
  sdkVersion: string
}

export interface SuiAdapterTypeMap extends ChainAdapterTypeMap {
  publicAccount: SuiPublicAccount
  balanceRequest: ChainAccountRequest<SuiPublicAccount>
  historyRequest: ChainHistoryRequest<SuiPublicAccount>
  receiveRequest: {
    networkId: string
    account: SuiPublicAccount
    addressIndex?: number
    options?: JsonObject
  }
  sendRequest: SuiSendRequest
  sweepRequest: SuiSweepRequest
  preparedData: SuiPreparedData
}

export interface SuiCoinObject {
  objectId: string
  version: string
  digest: string
  balance: bigint
  coinType: string
}

export interface SuiSelectedCoins {
  coins: readonly SuiCoinObject[]
  total: bigint
}
