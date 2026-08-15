import { ChainAdapterError } from '../foundation/errors'

export const THORCHAIN_CHAIN_ID = 'thorchain' as const
export const MAYACHAIN_CHAIN_ID = 'mayachain' as const
export const THORCHAIN_NETWORK_ID = 'thorchain-mainnet' as const
export const MAYACHAIN_NETWORK_ID = 'mayachain-mainnet' as const
export const THORCHAIN_COIN_TYPE = 931
export const THORCHAIN_DECIMALS = 8
export const MAYACHAIN_DECIMALS = 10
export const THORCHAIN_NATIVE_ASSET_ID = 'thorchain:native:rune' as const
export const MAYACHAIN_NATIVE_ASSET_ID = 'mayachain:native:cacao' as const

export interface ThorMayaNativeNetworkConfig {
  readonly chainId: typeof THORCHAIN_CHAIN_ID | typeof MAYACHAIN_CHAIN_ID
  readonly networkId:
    | typeof THORCHAIN_NETWORK_ID
    | typeof MAYACHAIN_NETWORK_ID
  readonly displayName: string
  readonly addressPrefix: 'thor' | 'maya'
  readonly nativeAssetId:
    | typeof THORCHAIN_NATIVE_ASSET_ID
    | typeof MAYACHAIN_NATIVE_ASSET_ID
  readonly symbol: 'RUNE' | 'CACAO'
  readonly denom: 'rune' | 'cacao'
  readonly decimals: number
  readonly balanceEndpoints: readonly string[]
  /** Cosmos chain-id committed into every signing preimage. */
  readonly protocolChainId: 'thorchain-1' | 'mayachain-mainnet-v1'
  readonly protocolAssetChain: 'THOR' | 'MAYA'
  readonly sendGasLimit: string
  readonly depositGasLimit: '600000000'
  /** Maintained-client fallback, re-read from protocol state at preview time. */
  readonly defaultNativeFeeAtomic: string
  readonly nativeFeePath: '/thorchain/network' | '/mayachain/mimir'
  readonly nativeFeeField: 'native_tx_fee_rune' | 'NATIVETRANSACTIONFEE'
}

export const THORCHAIN_NATIVE_NETWORK: ThorMayaNativeNetworkConfig =
  Object.freeze({
    chainId: THORCHAIN_CHAIN_ID,
    networkId: THORCHAIN_NETWORK_ID,
    displayName: 'THORChain',
    addressPrefix: 'thor',
    nativeAssetId: THORCHAIN_NATIVE_ASSET_ID,
    symbol: 'RUNE',
    denom: 'rune',
    decimals: THORCHAIN_DECIMALS,
    protocolChainId: 'thorchain-1',
    protocolAssetChain: 'THOR',
    sendGasLimit: '6000000',
    depositGasLimit: '600000000',
    defaultNativeFeeAtomic: '2000000',
    nativeFeePath: '/thorchain/network',
    nativeFeeField: 'native_tx_fee_rune',
    balanceEndpoints: Object.freeze([
      'https://gateway.liquify.com/chain/thorchain_api',
      'https://thornode.thorchain.network'
    ])
  })

export const MAYACHAIN_NATIVE_NETWORK: ThorMayaNativeNetworkConfig =
  Object.freeze({
    chainId: MAYACHAIN_CHAIN_ID,
    networkId: MAYACHAIN_NETWORK_ID,
    displayName: 'MAYAChain',
    addressPrefix: 'maya',
    nativeAssetId: MAYACHAIN_NATIVE_ASSET_ID,
    symbol: 'CACAO',
    denom: 'cacao',
    decimals: MAYACHAIN_DECIMALS,
    protocolChainId: 'mayachain-mainnet-v1',
    protocolAssetChain: 'MAYA',
    sendGasLimit: '4000000',
    depositGasLimit: '600000000',
    defaultNativeFeeAtomic: '2000000000',
    nativeFeePath: '/mayachain/mimir',
    nativeFeeField: 'NATIVETRANSACTIONFEE',
    balanceEndpoints: Object.freeze([
      'https://mayanode.mayachain.info',
      'https://api-maya.liquify.com'
    ])
  })

export function thorMayaDerivationPath(accountIndex: number): string {
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > 0x7fff_ffff
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'THORChain/MAYAChain account index is invalid'
    )
  }
  return `m/44'/${THORCHAIN_COIN_TYPE}'/${accountIndex}'/0/0`
}
