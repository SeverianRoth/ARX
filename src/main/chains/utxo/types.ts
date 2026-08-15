import type { Network as BitcoinJsNetwork } from 'bitcoinjs-lib'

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

export const UTXO_ADDRESS_TYPES = [
  'legacy',
  'nested-segwit',
  'native-segwit'
] as const

export type UtxoAddressType = (typeof UTXO_ADDRESS_TYPES)[number]
export type UtxoSighashMode = 'legacy' | 'forkid'
export type UtxoTokenStatus = 'none' | 'present' | 'malformed' | 'unknown'

export interface UtxoElectrumEndpoint {
  host: string
  port: number
}

export interface UtxoPublicAccount extends ChainPublicAccount {
  derivationPath: string
  publicKey: string
  signingKey: SigningKeyReference
  accountIndex: number
  addressIndex: number
  addressType: UtxoAddressType
}

export interface UtxoDeriveRequest {
  networkId: string
  key: SigningKeyReference
  accountIndex: number
  addressIndex?: number
  addressType?: UtxoAddressType
  options?: JsonObject
}

export interface UtxoBalanceRequest
  extends ChainAccountRequest<UtxoPublicAccount> {
  endpoint?: UtxoElectrumEndpoint
  fallbackEndpoints?: readonly UtxoElectrumEndpoint[]
  esploraUrl?: string
}

export interface UtxoHistoryRequest
  extends ChainHistoryRequest<UtxoPublicAccount> {
  endpoint?: UtxoElectrumEndpoint
  fallbackEndpoints?: readonly UtxoElectrumEndpoint[]
  esploraUrl?: string
}

export interface UtxoReceiveRequest
  extends ReceiveAddressRequest<UtxoPublicAccount> {
  addressIndex?: number
}

export interface UtxoSendRequest extends ChainSendRequest<UtxoPublicAccount> {
  endpoint?: UtxoElectrumEndpoint
  fallbackEndpoints?: readonly UtxoElectrumEndpoint[]
  esploraUrl?: string
  feeRateAtomicPerVbyte?: string
  sendMax?: boolean
  confirmedOnly?: boolean
  changeAddressIndex?: number
  rbf?: boolean
}

export interface UtxoSweepRequest
  extends ChainSweepRequest<UtxoPublicAccount> {
  endpoint?: UtxoElectrumEndpoint
  fallbackEndpoints?: readonly UtxoElectrumEndpoint[]
  esploraUrl?: string
  feeRateAtomicPerVbyte?: string
  confirmedOnly?: boolean
  sourceAccountIndex?: number
  sourceAddressIndex?: number
  sourceAddressTypes?: readonly UtxoAddressType[]
  rbf?: boolean
}

export type UtxoPreparedData = JsonObject & {
  endpointTransport: 'electrum-tls' | 'esplora-https'
  endpointHost: string
  endpointPort: number
  endpointUrl: string
  fallbackEndpoints: readonly JsonObject[]
  feeRateAtomicPerVbyte: string
  estimatedVbytes: number
  selectedInputCount: number
  selectedTotalAtomic: string
  changeAtomic: string
  sendMax: boolean
  rbf: boolean
  tokenSafety: string
  /** UTF-8 transaction memo committed as a zero-value OP_RETURN, or empty. */
  memoHex?: string
}

export interface UtxoAdapterTypeMap extends ChainAdapterTypeMap {
  deriveRequest: UtxoDeriveRequest
  publicAccount: UtxoPublicAccount
  balanceRequest: UtxoBalanceRequest
  historyRequest: UtxoHistoryRequest
  receiveRequest: UtxoReceiveRequest
  sendRequest: UtxoSendRequest
  sweepRequest: UtxoSweepRequest
  preparedData: UtxoPreparedData
}

export interface UtxoNetworkDefinition {
  id: string
  /** Product policy gate. Mainnet remains read/preview-only until release review. */
  broadcastEnabled: boolean
  bitcoinJs: BitcoinJsNetwork
  cashAddressPrefix?: string
  /** Older Litecoin P2SH prefixes accepted for recipients, never generated. */
  alternateScriptHashVersions?: readonly number[]
  genesisHash: string
  checkpoints?: readonly {
    height: number
    hash: string
  }[]
  supportedAddressTypes: readonly UtxoAddressType[]
  defaultAddressType: UtxoAddressType
}

export interface UtxoInputWeight {
  /**
   * Maximum non-witness serialization for one standard input, including its
   * outpoint, scriptSig CompactSize, scriptSig, and sequence.
   */
  baseBytes: number
  /**
   * Maximum witness serialization for this input when the transaction has a
   * witness section. Legacy inputs use one byte for an empty witness vector in
   * a mixed-input transaction.
   */
  witnessBytes: number
}

export interface UtxoFixedDustPolicy {
  /** Outputs below this value are non-standard and must never be planned. */
  hardThresholdAtomic: bigint
  /** Spendable outputs below this value require the per-output relay surcharge. */
  softThresholdAtomic: bigint
  /** Extra relay fee charged for each spendable soft-dust output. */
  softOutputFeeAtomic: bigint
}

export interface UtxoChainDefinition {
  chainId: string
  displayName: string
  symbol: string
  assetId: string
  coinType: number
  decimals: 8
  networks: Readonly<Record<string, UtxoNetworkDefinition>>
  transactionVersion: number
  sighashMode: UtxoSighashMode
  sighashType: number
  supportsRbf: boolean
  cashTokens: boolean
  maxInputs: number
  defaultFeeRateAtomicPerVbyte: bigint
  minimumFeeRateAtomicPerVbyte: bigint
  maximumFeeRateAtomicPerVbyte: bigint
  /** Policy dust floor. The planner also accounts for the actual output size. */
  minimumDustAtomic: bigint
  dustRelayFeeAtomicPerKvb: bigint
  /**
   * Multiplier applied after the node's integer fee calculation. BCH defines
   * dust as three times the fee to spend an output; Litecoin uses one.
   */
  dustFeeMultiplier?: bigint
  /**
   * Some Bitcoin-family policies (notably Dogecoin Core) use fixed hard/soft
   * dust thresholds rather than Bitcoin Core's serialized-size formula.
   */
  fixedDustPolicy?: UtxoFixedDustPolicy
  inputWeights: Readonly<Record<UtxoAddressType, UtxoInputWeight>>
  derivationPath(
    networkId: string,
    addressType: UtxoAddressType,
    accountIndex: number,
    change: 0 | 1,
    addressIndex: number
  ): string
  relayRejection(errorMessage: string): {
    code: 'broadcast_rejected' | 'stale_state'
    message: string
  }
}

export interface HydratedUtxo {
  txid: string
  vout: number
  value: bigint
  scriptPubKey: Uint8Array
  height: number
  addressType: UtxoAddressType
  derivationPath: string
  tokenStatus: UtxoTokenStatus
}

export interface UtxoSigningInput {
  txid: string
  vout: number
  valueAtomic: string
  scriptPubKeyHex: string
  derivationPath: string
  addressType: UtxoAddressType
  sighashType: number
}

export interface UtxoSigningOutput {
  valueAtomic: string
  scriptPubKeyHex: string
}

export interface UtxoSigningRequestV1 {
  version: 1
  chainId: string
  networkId: string
  transactionVersion: number
  locktime: number
  sighashMode: UtxoSighashMode
  unsignedTransactionHex: string
  inputs: readonly UtxoSigningInput[]
  outputs: readonly UtxoSigningOutput[]
}
