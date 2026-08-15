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
  ReceiveAddressRequest
} from '../foundation/adapter'

export type AptosAssetStandard = 'native' | 'coin' | 'fungible-asset'

export interface AptosNetworkConfig {
  readonly networkId: string
  readonly displayName: string
  readonly chainId: number
  readonly fullnodeUrl: string
  readonly indexerUrl: string
  readonly defaultMaxGasAmount: string
  readonly maximumGasAmount: string
  readonly maximumGasUnitPrice: string
  readonly maximumFeeOctas: string
  readonly transactionExpirationSeconds: number
  readonly maximumClockSkewSeconds: number
}

export interface AptosAccountMetadata extends JsonObject {
  readonly authenticationKey: string
  readonly signingScheme: 'ed25519'
  readonly accountIndex: number
  readonly addressIndex: number
}

export type AptosPublicAccount = Omit<
  ChainPublicAccount,
  'derivationPath' | 'metadata' | 'publicKey'
> & {
  readonly derivationPath: string
  readonly publicKey: string
  readonly metadata: AptosAccountMetadata
}

export type AptosDeriveRequest = DerivePublicAccountRequest
export type AptosAddressRequest = AddressValidationRequest
export type AptosBalanceRequest = ChainAccountRequest<AptosPublicAccount>
export type AptosHistoryRequest = ChainHistoryRequest<AptosPublicAccount>
export type AptosReceiveRequest = ReceiveAddressRequest<AptosPublicAccount>
export type AptosSendRequest = ChainSendRequest<AptosPublicAccount>

export interface AptosSweepRequest
  extends ChainSweepRequest<AptosPublicAccount> {
  /** The public source is explicit; only its opaque key reference reaches the signer. */
  readonly sourceAccount: AptosPublicAccount
}

export interface AptosPreparedData extends JsonObject {
  readonly rawTransactionHex: string
  readonly publicKeyHex: string
  readonly sequenceNumber: string
  readonly chainId: number
  readonly gasUnitPrice: string
  readonly maxGasAmount: string
  readonly gasUsed: string
  readonly expirationTimestampSecs: string
  readonly assetStandard: AptosAssetStandard
  readonly assetLookupKey: string
  readonly entryFunction: string
  readonly recipientAccountExisted: boolean
  readonly simulationVmStatus: string
  readonly simulationLedgerVersion: string
}

export interface AptosAdapterTypeMap extends ChainAdapterTypeMap {
  deriveRequest: AptosDeriveRequest
  publicAccount: AptosPublicAccount
  addressRequest: AptosAddressRequest
  balanceRequest: AptosBalanceRequest
  historyRequest: AptosHistoryRequest
  receiveRequest: AptosReceiveRequest
  sendRequest: AptosSendRequest
  sweepRequest: AptosSweepRequest
  preparedData: AptosPreparedData
}

export interface AptosParsedAsset {
  readonly assetId: string
  readonly standard: AptosAssetStandard
  readonly lookupKey: string
  readonly balanceAliases: readonly string[]
  readonly coinType?: string
  readonly metadataAddress?: string
}

export interface AptosAssetMetadata extends JsonObject {
  readonly assetId: string
  readonly standard: AptosAssetStandard
  readonly lookupKey: string
  readonly name: string
  readonly symbol: string
  readonly decimals: number
  readonly tokenStandard: string
}

export interface AptosTransactionOptions {
  readonly gasUnitPrice?: string
  readonly maxGasAmount?: string
  readonly expirationSeconds?: number
}

export interface AptosLedgerInfo {
  readonly chainId: number
  readonly ledgerVersion: string
  readonly ledgerTimestampMicros: string
}

export interface AptosAccountInfo {
  readonly sequenceNumber: string
  readonly authenticationKey: string
}

export interface AptosSimulationResult {
  readonly success: boolean
  readonly vmStatus: string
  readonly gasUsed: string
  readonly gasUnitPrice: string
  readonly maxGasAmount: string
  readonly version: string
}

export interface AptosHistoryActivity {
  readonly amount: string
  readonly assetType: string
  readonly eventIndex: string
  readonly isGasFee: boolean
  readonly success: boolean
  readonly ownerAddress: string
  readonly storageId: string
  readonly transactionVersion: string
  readonly tokenStandard: string
  readonly type: string
}

export interface AptosTransactionEvent {
  readonly type: string
  readonly data: Readonly<Record<string, unknown>>
  readonly guidAccountAddress?: string
  readonly guidCreationNumber?: string
}

export interface AptosEventHandleGuid {
  readonly accountAddress: string
  readonly creationNumber: string
}

export interface AptosWrittenResource {
  readonly address: string
  readonly resourceType: string
  readonly depositEventGuid?: AptosEventHandleGuid
  readonly withdrawEventGuid?: AptosEventHandleGuid
}

export interface AptosTransactionByVersion {
  readonly hash: string
  readonly version: string
  readonly sender: string
  readonly success: boolean
  readonly vmStatus: string
  readonly timestampMicros: string
  readonly gasUsed: string
  readonly events: readonly AptosTransactionEvent[]
  readonly writtenResources: readonly AptosWrittenResource[]
}

export function jsonObject(
  value: Readonly<Record<string, JsonValue>>
): JsonObject {
  return value
}
