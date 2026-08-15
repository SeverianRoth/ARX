import type {
  ChainAdapterTypeMap,
  ChainPublicAccount,
  JsonObject,
  SigningKeyReference
} from '../foundation/adapter'

export interface ThorMayaPublicAccount extends ChainPublicAccount {
  readonly signingKey: SigningKeyReference
  readonly publicKey: string
  readonly metadata: {
    readonly accountIndex: number
    readonly addressIndex: 0
    readonly addressPrefix: 'thor' | 'maya'
  }
}

export interface ThorMayaPreparedData extends JsonObject {
  readonly transactionKind: 'deposit' | 'send'
  readonly protocolChainId: string
  readonly accountNumber: string
  readonly sequence: string
  readonly gasLimit: string
  readonly nativeFeeAtomic: string
  readonly publicKeyHex: string
  readonly signerAddress: string
  /** Cross-chain recipient for deposits; native recipient for ordinary sends. */
  readonly logicalRecipient: string
}

export interface ThorMayaAdapterTypeMap extends ChainAdapterTypeMap {
  publicAccount: ThorMayaPublicAccount
  preparedData: ThorMayaPreparedData
}
