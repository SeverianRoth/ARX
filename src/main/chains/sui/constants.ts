export const SUI_CHAIN_ID = 'sui'
export const SUI_COIN_TYPE =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
export const SUI_COIN_TYPE_NUMBER = 784
export const SUI_DECIMALS = 9
export const SUI_SYMBOL = 'SUI'
export const SUI_ED25519_FLAG = 0
export const SUI_PREVIEW_TTL_MS = 5 * 60_000
export const SUI_COIN_PAGE_SIZE = 50
export const SUI_MAX_COIN_OBJECTS = 10_000
export const SUI_MAX_TRANSACTION_COIN_OBJECTS = 256
export const SUI_OBJECT_QUERY_CHUNK_SIZE = 50
export const SUI_GAS_SAFE_OVERHEAD_UNITS = 1_000n
export const SUI_SDK_VERSION = '2.23.1'

export const SUI_TRANSACTION_DATA_FORMAT = 'sui.TransactionData.bcs-v1'
export const SUI_SERIALIZED_SIGNATURE_FORMAT =
  'sui.SerializedSignature.ed25519-v1'

export const SUI_NETWORK_IDS = [
  'sui-mainnet'
] as const

export type SuiNetworkId = (typeof SUI_NETWORK_IDS)[number]
export type SuiSdkNetwork = 'mainnet'

export interface SuiNetworkConfiguration {
  networkId: SuiNetworkId
  sdkNetwork: SuiSdkNetwork
  graphqlUrl: string
}

export const SUI_NETWORKS: Readonly<
  Record<SuiNetworkId, Readonly<SuiNetworkConfiguration>>
> = Object.freeze({
  'sui-mainnet': Object.freeze({
    networkId: 'sui-mainnet',
    sdkNetwork: 'mainnet',
    graphqlUrl: 'https://graphql.mainnet.sui.io/graphql'
  })
})

export function isSuiNetworkId(value: string): value is SuiNetworkId {
  return (SUI_NETWORK_IDS as readonly string[]).includes(value)
}

export function suiDerivationPath(
  accountIndex: number,
  addressIndex = 0
): string {
  return `m/44'/${SUI_COIN_TYPE_NUMBER}'/${accountIndex}'/0'/${addressIndex}'`
}
