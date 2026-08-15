import type {
  AddressValidationRequest,
  BalanceSnapshot,
  BroadcastResult,
  ChainAccountRequest,
  ChainAdapter,
  ChainAdapterTypeMap,
  ChainHistoryRequest,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  HistorySnapshot,
  JsonObject,
  ReceiveAddressRequest,
  SigningKeyReference
} from '../foundation/adapter'
import type { PreparedTransaction } from '../foundation/preparedTransaction'

export const XRP_CHAIN_ID = 'xrp'
export const XRP_COIN_TYPE = 144
export const XRP_NATIVE_ASSET_ID = 'xrp'
export const XRP_DROPS_DECIMALS = 6

/**
 * XRPL trust-line amounts are decimal floating point with exponents down to
 * -81. ARX represents them as integers at a fixed 81-place scale so every
 * ledger amount remains exact at the shared ChainAdapter boundary.
 */
export const XRP_ISSUED_ATOMIC_DECIMALS = 81

export const XRP_RLUSD_CURRENCY =
  '524C555344000000000000000000000000000000'

export interface XrpNetworkConfig {
  id: 'xrp-mainnet'
  displayName: string
  rpcUrl: string
  test: boolean
  allowBroadcast: boolean
  maxFeeDrops: string
  lastLedgerOffset: number
  rlusdIssuer: string
}

export const XRP_NETWORKS: Readonly<Record<XrpNetworkConfig['id'], XrpNetworkConfig>> =
  Object.freeze({
    'xrp-mainnet': Object.freeze({
      id: 'xrp-mainnet',
      displayName: 'XRP Ledger Mainnet',
      rpcUrl: 'https://s1.ripple.com:51234/',
      test: false,
      allowBroadcast: true,
      maxFeeDrops: '2000000',
      lastLedgerOffset: 50,
      rlusdIssuer: 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De'
    })
  })

export type XrpNetworkId = keyof typeof XRP_NETWORKS

export function xrpDerivationPath(
  networkId: XrpNetworkId,
  accountIndex: number,
  addressIndex = 0
): string {
  void networkId
  return `m/44'/${XRP_COIN_TYPE}'/${accountIndex}'/0/${addressIndex}`
}

export interface XrpPublicAccount extends ChainPublicAccount {
  chainId: typeof XRP_CHAIN_ID
  networkId: XrpNetworkId
  derivationPath: string
  publicKey: string
  metadata: JsonObject & {
    accountIndex: number
    addressIndex: number
    coinType: typeof XRP_COIN_TYPE
  }
}

export interface XrpDeriveRequest {
  networkId: XrpNetworkId
  key: SigningKeyReference
  accountIndex: number
  addressIndex?: number
  options?: JsonObject
}

export interface XrpAddressRequest extends AddressValidationRequest {
  networkId: XrpNetworkId
}

export interface XrpBalanceRequest extends ChainAccountRequest<XrpPublicAccount> {
  networkId: XrpNetworkId
}

export interface XrpHistoryRequest extends ChainHistoryRequest<XrpPublicAccount> {
  networkId: XrpNetworkId
}

export interface XrpReceiveRequest extends ReceiveAddressRequest<XrpPublicAccount> {
  networkId: XrpNetworkId
}

export interface XrpSendRequest extends ChainSendRequest<XrpPublicAccount> {
  networkId: XrpNetworkId
}

export interface XrpSweepRequest extends ChainSweepRequest<XrpPublicAccount> {
  networkId: XrpNetworkId
  sourceAccount: XrpPublicAccount
}

export type XrpPreparedData = JsonObject & {
  transaction: JsonObject
  transactionType: 'Payment' | 'TrustSet'
  sequence: number
  firstLedgerSequence: number
  lastLedgerSequence: number
  feeDrops: string
  expectedPublicKey: string
}

export interface XrpAdapterTypeMap extends ChainAdapterTypeMap {
  deriveRequest: XrpDeriveRequest
  publicAccount: XrpPublicAccount
  addressRequest: XrpAddressRequest
  balanceRequest: XrpBalanceRequest
  historyRequest: XrpHistoryRequest
  receiveRequest: XrpReceiveRequest
  sendRequest: XrpSendRequest
  sweepRequest: XrpSweepRequest
  preparedData: XrpPreparedData
}

export interface XrpIssuedAsset {
  assetId: string
  currency: string
  issuer: string
  symbol: string
  name?: string
  verifiedRlusd: boolean
}

export interface XrpTrustSetRequest {
  networkId: XrpNetworkId
  account: XrpPublicAccount
  asset: XrpIssuedAsset
  /** Exact 81-decimal ARX integer scale. */
  limitAtomic: string
  noRipple?: boolean
}

export type XrpConfirmationState =
  | 'pending'
  | 'confirmed'
  | 'failed'
  | 'expired'
  | 'unknown'

export interface XrpTransactionConfirmation {
  transactionId: string
  state: XrpConfirmationState
  validated: boolean
  ledgerIndex?: number
  resultCode?: string
  feeClaimed: boolean
}

export interface XrpChainAdapter extends ChainAdapter<XrpAdapterTypeMap> {
  previewTrustSet(
    request: XrpTrustSetRequest
  ): Promise<PreparedTransaction<XrpPreparedData>>
  getTransactionConfirmation(request: {
    networkId: XrpNetworkId
    transactionId: string
    lastLedgerSequence: number
    firstLedgerSequence?: number
  }): Promise<XrpTransactionConfirmation>
  rebroadcastSignedTransaction(request: {
    networkId: XrpNetworkId
    transactionId: string
    signedTransaction: Uint8Array
    firstLedgerSequence: number
    lastLedgerSequence: number
  }): Promise<BroadcastResult>
}

export type XrpBalanceSnapshot = BalanceSnapshot
export type XrpHistorySnapshot = HistorySnapshot
