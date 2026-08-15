import { ChainAdapterError } from '../foundation/errors'
import { decodeTronAddress } from './address'
import {
  TRON_ASSET_USDT,
  type TronNetworkConfig,
  type TronTokenDefinition
} from './types'

export const TRON_MAINNET_USDT: TronTokenDefinition = Object.freeze({
  assetId: TRON_ASSET_USDT,
  contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  name: 'Tether USD',
  symbol: 'USDT',
  decimals: 6,
  metadataPolicy: 'exact',
  issuer: 'tether'
})

export const DEFAULT_TRON_NETWORKS: readonly TronNetworkConfig[] = Object.freeze([
  Object.freeze({
    networkId: 'tron-mainnet',
    displayName: 'TRON Mainnet',
    fullNodeUrl: 'https://api.trongrid.io',
    solidityNodeUrl: 'https://api.trongrid.io',
    isTestnet: false,
    broadcastPolicy: 'enabled-mainnet',
    historyScanBlocks: 20,
    energySafetyMultiplierBps: 12_000,
    tokens: Object.freeze([TRON_MAINNET_USDT])
  })
])

function validateEndpoint(value: string, label: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw new ChainAdapterError('invalid_request', `${label} is invalid`, {
      cause: error
    })
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ChainAdapterError(
      'network_policy_violation',
      `${label} must be an unauthenticated HTTP(S) base URL`
    )
  }
  url.pathname = url.pathname.replace(/\/+$/u, '') || '/'
  return url.toString().replace(/\/$/u, '')
}

export function validateTronNetworks(
  input: readonly TronNetworkConfig[]
): readonly TronNetworkConfig[] {
  if (input.length === 0) {
    throw new ChainAdapterError(
      'invalid_request',
      'The TRON adapter requires at least one network'
    )
  }
  const networkIds = new Set<string>()
  return Object.freeze(
    input.map((network) => {
      if (!/^[a-z0-9][a-z0-9-]*$/u.test(network.networkId)) {
        throw new ChainAdapterError(
          'invalid_request',
          'TRON network IDs must be lowercase hyphenated identifiers'
        )
      }
      if (networkIds.has(network.networkId)) {
        throw new ChainAdapterError(
          'invalid_request',
          `TRON network ${network.networkId} is configured more than once`
        )
      }
      networkIds.add(network.networkId)
      if (
        !Number.isSafeInteger(network.historyScanBlocks) ||
        network.historyScanBlocks < 1 ||
        network.historyScanBlocks > 1_000 ||
        !Number.isSafeInteger(network.energySafetyMultiplierBps) ||
        network.energySafetyMultiplierBps < 10_000 ||
        network.energySafetyMultiplierBps > 50_000
      ) {
        throw new ChainAdapterError(
          'invalid_request',
          `TRON network ${network.networkId} has invalid safety limits`
        )
      }
      const assetIds = new Set<string>()
      const contracts = new Set<string>()
      const tokens = network.tokens.map((token) => {
        const address = decodeTronAddress(token.contractAddress)
        if (
          assetIds.has(token.assetId) ||
          contracts.has(address.hex) ||
          !/^tron:trc20:[a-z0-9][a-z0-9-]*$/u.test(token.assetId) ||
          !token.symbol.trim() ||
          !token.name.trim() ||
          token.metadataPolicy !== 'exact' ||
          (token.issuer !== 'tether' && token.issuer !== 'custom') ||
          !Number.isInteger(token.decimals) ||
          token.decimals < 0 ||
          token.decimals > 255
        ) {
          throw new ChainAdapterError(
            'invalid_request',
            `TRON token metadata is invalid on ${network.networkId}`
          )
        }
        assetIds.add(token.assetId)
        contracts.add(address.hex)
        return Object.freeze({ ...token, contractAddress: address.base58 })
      })
      return Object.freeze({
        ...network,
        fullNodeUrl: validateEndpoint(
          network.fullNodeUrl,
          `${network.networkId} FullNode URL`
        ),
        solidityNodeUrl: validateEndpoint(
          network.solidityNodeUrl,
          `${network.networkId} SolidityNode URL`
        ),
        tokens: Object.freeze(tokens)
      })
    })
  )
}
