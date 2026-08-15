import type { AptosNetworkConfig } from './types'

export const APTOS_CHAIN_ID = 'aptos'
export const APTOS_COIN_TYPE_NUMBER = 637
export const APTOS_DERIVATION_PURPOSE = 44

export const APTOS_NATIVE_ASSET_ID = 'aptos:apt'
export const APTOS_COIN_TYPE = '0x1::aptos_coin::AptosCoin'
export const APTOS_NATIVE_SYMBOL = 'APT'
export const APTOS_NATIVE_DECIMALS = 8

export const APTOS_SIGNING_FORMAT = 'aptos-raw-transaction-signing-message-v1'
export const APTOS_SIGNED_FORMAT = 'aptos-signed-transaction-bcs-v1'

export const APTOS_SDK_REFERENCE = Object.freeze({
  package: '@aptos-labs/ts-sdk',
  version: '5.1.0',
  license: 'Apache-2.0',
  usage: 'offline address, BCS, transaction, and signature primitives only'
})

const COMMON_POLICY = Object.freeze({
  defaultMaxGasAmount: '200000',
  maximumGasAmount: '2000000',
  maximumGasUnitPrice: '1000000',
  maximumFeeOctas: '100000000',
  transactionExpirationSeconds: 600,
  maximumClockSkewSeconds: 120
})

export const APTOS_OFFICIAL_NETWORKS: readonly AptosNetworkConfig[] =
  Object.freeze([
    Object.freeze({
      networkId: 'aptos-mainnet',
      displayName: 'Aptos Mainnet',
      chainId: 1,
      fullnodeUrl: 'https://api.mainnet.aptoslabs.com/v1',
      indexerUrl: 'https://api.mainnet.aptoslabs.com/v1/graphql',
      ...COMMON_POLICY
    })
  ])

export const MAX_APTOS_U64 = (1n << 64n) - 1n
export const MAX_HISTORY_LIMIT = 100
export const DEFAULT_HISTORY_LIMIT = 25
export const MAX_ACCOUNT_INDEX = 0x7fff_ffff
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
