import { getAddress } from 'ethers'

import {
  EVM_WALLET_NETWORK_IDS,
  type EvmWalletNetworkId,
  type WalletAssetId
} from '../../shared/wallet'

export const EVM_NETWORK_IDS = EVM_WALLET_NETWORK_IDS

export type EvmNetworkId = EvmWalletNetworkId
export type WalletIntegratedEvmNetworkId = EvmWalletNetworkId
export type EvmTokenAssetId = 'usdt' | 'usdc' | 'dai'
export type EvmNativeAssetId =
  | 'eth'
  | 'bnb'
  | 'pol'
  | 'avax'
  | 'hype'
  | 'xpl'
  | 'mon'
export type EvmNativeSymbol =
  | 'ETH'
  | 'BNB'
  | 'POL'
  | 'AVAX'
  | 'HYPE'
  | 'XPL'
  | 'MON'
export type EvmTransactionEnvelope = 'legacy' | 'eip1559'
export type EvmRpcCapability = 'supported' | 'unsupported' | 'unknown'

export interface EvmTokenConfig {
  readonly address: string
  readonly decimals: number
  readonly canonicality:
    | 'issuer-native'
    | 'canonical-bridge'
    | 'third-party-bridge'
  readonly verificationUrl: string
}

export interface EvmRpcEndpointConfig {
  readonly url: string
  readonly operator: string
  readonly provenance:
    | 'official'
    | 'official-documented-third-party'
    | 'third-party'
  readonly authentication: 'none'
  readonly capabilities: {
    readonly batchRequests: EvmRpcCapability
    readonly feeHistory: EvmRpcCapability
    readonly maxPriorityFeePerGas: EvmRpcCapability
    readonly historicalState:
      | 'full'
      | 'latest-only'
      | 'provider-dependent'
      | 'unknown'
    readonly webSocket: 'unsupported' | 'available-separately' | 'unknown'
    readonly sendRawTransaction: EvmRpcCapability
  }
  readonly batchMaxSize?: number
}

export interface EvmHistoryIndexerConfig {
  readonly kind: 'blockscout-v2'
  readonly url: string
  readonly operator: 'Blockscout'
  readonly provenance: 'third-party'
  readonly authentication: 'none'
}

export interface EvmFeePolicy {
  readonly preferredEnvelope: EvmTransactionEnvelope
  readonly acceptedEnvelopes: readonly EvmTransactionEnvelope[]
  readonly accounting:
    | 'standard'
    | 'op-stack-l1-data'
    | 'arbitrum-provider-composite'
    | 'monad-gas-limit-charged'
  readonly previewCoverage: 'maximum-total' | 'maximum-execution-only'
}

interface EvmNetworkConfigBase {
  readonly networkId: EvmNetworkId
  readonly name: string
  readonly chainId: number
  readonly environment: 'mainnet'
  readonly nativeAssetId: EvmNativeAssetId
  readonly nativeSymbol: EvmNativeSymbol
  readonly nativeDecimals: 18
  readonly explorerUrl: string
  readonly historyIndexers: readonly EvmHistoryIndexerConfig[]
  readonly rpcEndpoints: readonly [
    EvmRpcEndpointConfig,
    ...EvmRpcEndpointConfig[]
  ]
  readonly rpcUrls: readonly string[]
  readonly fees: EvmFeePolicy
  readonly broadcastPolicy:
    | 'disabled-mainnet'
    | 'enabled-mainnet'
  readonly swapExecution:
    | 'enabled-ethereum-direct-protected'
    | 'enabled-bsc-direct-protected'
    | 'enabled-direct-sdk-unverified'
    | 'disabled-unverified'
  readonly tokens: Readonly<Partial<Record<WalletAssetId, EvmTokenConfig>>>
  readonly referenceUrls: readonly [string, ...string[]]
  readonly metadataVerifiedAt: '2026-07-30' | '2026-08-03' | '2026-08-16'
}

export interface WalletIntegratedEvmNetworkConfig
  extends EvmNetworkConfigBase {
  readonly walletIntegration: 'active'
  readonly networkId: WalletIntegratedEvmNetworkId
  readonly nativeAssetId: EvmNativeAssetId
  readonly nativeSymbol: EvmNativeSymbol
}

export type EvmNetworkConfig = WalletIntegratedEvmNetworkConfig

type EvmNetworkDefinition = Omit<
  WalletIntegratedEvmNetworkConfig,
  'rpcUrls' | 'historyIndexers'
> & {
  readonly historyIndexers?: readonly EvmHistoryIndexerConfig[]
}

const DEFAULT_RPC_CAPABILITIES: EvmRpcEndpointConfig['capabilities'] = {
  batchRequests: 'unknown',
  feeHistory: 'unknown',
  maxPriorityFeePerGas: 'unknown',
  historicalState: 'provider-dependent',
  webSocket: 'unknown',
  sendRawTransaction: 'unknown'
}

function publicRpc(
  url: string,
  operator: string,
  provenance: EvmRpcEndpointConfig['provenance'],
  capabilities: Partial<EvmRpcEndpointConfig['capabilities']> = {},
  batchMaxSize?: number
): EvmRpcEndpointConfig {
  const parsed = new URL(url)
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search
  ) {
    throw new Error(
      'Public EVM RPC endpoints must be credential-free HTTPS URLs'
    )
  }

  return Object.freeze({
    url,
    operator,
    provenance,
    authentication: 'none' as const,
    capabilities: Object.freeze({
      ...DEFAULT_RPC_CAPABILITIES,
      ...capabilities
    }),
    ...(batchMaxSize === undefined ? {} : { batchMaxSize })
  })
}

function blockscoutHistoryIndexer(url: string): EvmHistoryIndexerConfig {
  const parsed = new URL(url)
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    throw new Error(
      'Public EVM history indexers must be credential-free HTTPS origins'
    )
  }

  return Object.freeze({
    kind: 'blockscout-v2' as const,
    url: parsed.origin,
    operator: 'Blockscout' as const,
    provenance: 'third-party' as const,
    authentication: 'none' as const
  })
}

function token(
  address: string,
  decimals: number,
  canonicality: EvmTokenConfig['canonicality'],
  verificationUrl: string
): EvmTokenConfig {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error('Invalid EVM token decimal configuration')
  }
  if (new URL(verificationUrl).protocol !== 'https:') {
    throw new Error('EVM token verification URLs must use HTTPS')
  }

  return Object.freeze({
    address: getAddress(address.toLowerCase()),
    decimals,
    canonicality,
    verificationUrl
  })
}

function defineNetwork(
  config: EvmNetworkDefinition
): WalletIntegratedEvmNetworkConfig {
  if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) {
    throw new Error(`Invalid EVM chain ID for ${config.networkId}`)
  }
  if (config.rpcEndpoints.length === 0) {
    throw new Error(`No public EVM RPC endpoint for ${config.networkId}`)
  }
  if (!config.fees.acceptedEnvelopes.includes(config.fees.preferredEnvelope)) {
    throw new Error(
      `Preferred EVM fee envelope is not accepted on ${config.networkId}`
    )
  }
  if (
    new Set(config.fees.acceptedEnvelopes).size !==
    config.fees.acceptedEnvelopes.length
  ) {
    throw new Error(`Duplicate EVM fee envelope for ${config.networkId}`)
  }
  if (
    new Set(config.rpcEndpoints.map((endpoint) => endpoint.url)).size !==
    config.rpcEndpoints.length
  ) {
    throw new Error(`Duplicate EVM RPC endpoint for ${config.networkId}`)
  }
  const rpcEndpoints = Object.freeze([
    ...config.rpcEndpoints
  ]) as EvmNetworkConfig['rpcEndpoints']
  const fees = Object.freeze({
    ...config.fees,
    acceptedEnvelopes: Object.freeze([...config.fees.acceptedEnvelopes])
  })
  const tokens = Object.freeze({ ...config.tokens })
  const historyIndexers = Object.freeze([
    ...(config.historyIndexers ?? [])
  ])
  const referenceUrls = Object.freeze([
    ...config.referenceUrls
  ]) as EvmNetworkConfig['referenceUrls']

  return Object.freeze({
    ...config,
    historyIndexers,
    rpcEndpoints,
    rpcUrls: Object.freeze(rpcEndpoints.map((endpoint) => endpoint.url)),
    fees,
    tokens,
    referenceUrls
  }) as WalletIntegratedEvmNetworkConfig
}

const matrix = Object.freeze({
  ethereum: defineNetwork({
    networkId: 'ethereum',
    name: 'Ethereum',
    chainId: 1,
    environment: 'mainnet',
    nativeAssetId: 'eth',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://etherscan.io',
    historyIndexers: [blockscoutHistoryIndexer('https://eth.blockscout.com')],
    rpcEndpoints: [
      publicRpc(
        'https://ethereum-rpc.publicnode.com',
        'PublicNode',
        'third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          historicalState: 'provider-dependent',
          webSocket: 'available-separately'
        }
      ),
      publicRpc(
        'https://public.1rpc.io/eth',
        'Automata 1RPC',
        'third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          historicalState: 'provider-dependent',
          webSocket: 'available-separately'
        }
      ),
      publicRpc(
        'https://eth-mainnet.g.alchemy.com/public',
        'Alchemy',
        'third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          historicalState: 'provider-dependent',
          webSocket: 'available-separately'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559', 'legacy'],
      accounting: 'standard',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-ethereum-direct-protected',
    tokens: {
      usdt: token(
        '0xdAC17F958D2ee523a2206206994597C13D831ec7',
        6,
        'issuer-native',
        'https://tether.to/en/supported-protocols/'
      ),
      usdc: token(
        '0xA0b86991c6218b36c1d19d4a2e9Eb0cE3606eB48',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      ),
      dai: token(
        '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        18,
        'issuer-native',
        'https://chainlog.sky.money/'
      )
    },
    referenceUrls: [
      'https://ethereum.org/developers/docs/networks/',
      'https://eips.ethereum.org/EIPS/eip-1559',
      'https://docs.1rpc.io/using-the-web3-api/networks',
      'https://www.alchemy.com/rpc/ethereum'
    ],
    metadataVerifiedAt: '2026-08-16'
  }),
  bsc: defineNetwork({
    networkId: 'bsc',
    name: 'BNB Smart Chain',
    chainId: 56,
    environment: 'mainnet',
    nativeAssetId: 'bnb',
    nativeSymbol: 'BNB',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://bscscan.com',
    rpcEndpoints: [
      publicRpc(
        'https://bsc-dataseed.bnbchain.org',
        'BNB Chain',
        'official',
        {
          batchRequests: 'supported',
          feeHistory: 'unsupported',
          maxPriorityFeePerGas: 'unsupported',
          historicalState: 'provider-dependent',
          webSocket: 'unsupported'
        }
      ),
      publicRpc(
        'https://bsc-rpc.publicnode.com',
        'PublicNode',
        'third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'unsupported',
          maxPriorityFeePerGas: 'unsupported',
          historicalState: 'provider-dependent',
          webSocket: 'available-separately'
        }
      ),
      publicRpc(
        'https://bsc-dataseed1.defibit.io',
        'BNB Chain (Defibit)',
        'official',
        {
          batchRequests: 'supported',
          feeHistory: 'unsupported',
          maxPriorityFeePerGas: 'unsupported',
          historicalState: 'provider-dependent',
          webSocket: 'unsupported'
        }
      ),
      publicRpc(
        'https://bsc-dataseed1.ninicoin.io',
        'BNB Chain (NiniCoin)',
        'official',
        {
          batchRequests: 'supported',
          feeHistory: 'unsupported',
          maxPriorityFeePerGas: 'unsupported',
          historicalState: 'provider-dependent',
          webSocket: 'unsupported'
        }
      ),
      publicRpc(
        'https://bsc-dataseed-public.bnbchain.org',
        'BNB Chain',
        'official',
        {
          batchRequests: 'unsupported',
          feeHistory: 'unsupported',
          maxPriorityFeePerGas: 'unsupported',
          webSocket: 'unsupported'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'legacy',
      acceptedEnvelopes: ['legacy'],
      accounting: 'standard',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-bsc-direct-protected',
    tokens: {
      usdt: token(
        '0x55d398326f99059fF775485246999027B3197955',
        18,
        'third-party-bridge',
        'https://bscscan.com/token/0x55d398326f99059fF775485246999027B3197955'
      ),
      usdc: token(
        '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
        18,
        'third-party-bridge',
        'https://bscscan.com/token/0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d'
      ),
      dai: token(
        '0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3',
        18,
        'third-party-bridge',
        'https://bscscan.com/token/0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3'
      )
    },
    referenceUrls: [
      'https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/json-rpc-endpoint/',
      'https://docs.bnbchain.org/bnb-smart-chain/developers/wallet-configuration/',
      'https://bsc-rpc.publicnode.com/'
    ],
    metadataVerifiedAt: '2026-08-03'
  }),
  base: defineNetwork({
    networkId: 'base',
    name: 'Base',
    chainId: 8_453,
    environment: 'mainnet',
    nativeAssetId: 'eth',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://basescan.org',
    historyIndexers: [blockscoutHistoryIndexer('https://base.blockscout.com')],
    rpcEndpoints: [
      publicRpc('https://mainnet.base.org', 'Base', 'official', {
        batchRequests: 'supported',
        feeHistory: 'supported',
        maxPriorityFeePerGas: 'supported',
        historicalState: 'full',
        webSocket: 'available-separately'
      }),
      publicRpc(
        'https://base-rpc.publicnode.com',
        'PublicNode',
        'third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          webSocket: 'available-separately'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559', 'legacy'],
      accounting: 'op-stack-l1-data',
      previewCoverage: 'maximum-execution-only'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdt: token(
        '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
        6,
        'canonical-bridge',
        'https://basescan.org/token/0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2'
      ),
      usdc: token(
        '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      ),
      dai: token(
        '0x50c5725949A6F0C72E6C4a641F24049A917DB0Cb',
        18,
        'canonical-bridge',
        'https://basescan.org/token/0x50c5725949A6F0C72E6C4a641F24049A917DB0Cb'
      )
    },
    referenceUrls: [
      'https://docs.base.org/base-chain/api-reference/rpc-overview',
      'https://docs.base.org/base-chain/network-information/network-fees'
    ],
    metadataVerifiedAt: '2026-07-30'
  }),
  arbitrum: defineNetwork({
    networkId: 'arbitrum',
    name: 'Arbitrum One',
    chainId: 42_161,
    environment: 'mainnet',
    nativeAssetId: 'eth',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://arbiscan.io',
    historyIndexers: [
      blockscoutHistoryIndexer('https://arbitrum.blockscout.com')
    ],
    rpcEndpoints: [
      publicRpc('https://arb1.arbitrum.io/rpc', 'Arbitrum', 'official', {
        batchRequests: 'supported',
        feeHistory: 'supported',
        maxPriorityFeePerGas: 'supported',
        historicalState: 'provider-dependent',
        webSocket: 'unsupported'
      }),
      publicRpc(
        'https://arbitrum-one-rpc.publicnode.com',
        'PublicNode',
        'official-documented-third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          webSocket: 'available-separately'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559', 'legacy'],
      accounting: 'arbitrum-provider-composite',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdt: token(
        '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
        6,
        'canonical-bridge',
        'https://arbiscan.io/token/0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'
      ),
      usdc: token(
        '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      )
    },
    referenceUrls: [
      'https://docs.arbitrum.io/for-devs/dev-tools-and-resources/chain-info',
      'https://docs.arbitrum.io/arbitrum-essentials/how-to-estimate-gas'
    ],
    metadataVerifiedAt: '2026-07-30'
  }),
  polygon: defineNetwork({
    networkId: 'polygon',
    name: 'Polygon PoS',
    chainId: 137,
    environment: 'mainnet',
    nativeAssetId: 'pol',
    nativeSymbol: 'POL',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://polygonscan.com',
    historyIndexers: [
      blockscoutHistoryIndexer('https://polygon.blockscout.com')
    ],
    rpcEndpoints: [
      publicRpc(
        'https://polygon.drpc.org',
        'dRPC',
        'official-documented-third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          webSocket: 'available-separately'
        }
      ),
      publicRpc(
        'https://polygon.publicnode.com',
        'PublicNode',
        'official-documented-third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          webSocket: 'available-separately'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559', 'legacy'],
      accounting: 'standard',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdt: token(
        '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
        6,
        'issuer-native',
        'https://tether.to/en/supported-protocols/'
      ),
      usdc: token(
        '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      )
    },
    referenceUrls: [
      'https://docs.polygon.technology/pos/reference/rpc-endpoints',
      'https://docs.polygon.technology/pos/concepts/transactions/eip-1559'
    ],
    metadataVerifiedAt: '2026-07-30'
  }),
  avalanche: defineNetwork({
    networkId: 'avalanche',
    name: 'Avalanche C-Chain',
    chainId: 43_114,
    environment: 'mainnet',
    nativeAssetId: 'avax',
    nativeSymbol: 'AVAX',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://subnets.avax.network/c-chain',
    rpcEndpoints: [
      publicRpc(
        'https://api.avax.network/ext/bc/C/rpc',
        'Avalanche',
        'official',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          historicalState: 'provider-dependent',
          webSocket: 'available-separately'
        }
      ),
      publicRpc(
        'https://avalanche-c-chain-rpc.publicnode.com',
        'PublicNode',
        'third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          webSocket: 'available-separately'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559', 'legacy'],
      accounting: 'standard',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdt: token(
        '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7',
        6,
        'issuer-native',
        'https://tether.to/en/supported-protocols/'
      ),
      usdc: token(
        '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      )
    },
    referenceUrls: [
      'https://build.avax.network/docs/dapps',
      'https://build.avax.network/docs/acps/176-dynamic-evm-gas-limit-and-price-discovery-updates'
    ],
    metadataVerifiedAt: '2026-07-30'
  }),
  optimism: defineNetwork({
    networkId: 'optimism',
    name: 'OP Mainnet',
    chainId: 10,
    environment: 'mainnet',
    nativeAssetId: 'eth',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://explorer.optimism.io',
    historyIndexers: [
      blockscoutHistoryIndexer('https://optimism.blockscout.com')
    ],
    rpcEndpoints: [
      publicRpc('https://mainnet.optimism.io', 'Optimism', 'official', {
        batchRequests: 'supported',
        feeHistory: 'supported',
        maxPriorityFeePerGas: 'supported',
        historicalState: 'provider-dependent',
        webSocket: 'unsupported'
      }),
      publicRpc(
        'https://optimism-rpc.publicnode.com',
        'PublicNode',
        'third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          webSocket: 'available-separately'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559', 'legacy'],
      accounting: 'op-stack-l1-data',
      previewCoverage: 'maximum-execution-only'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdt: token(
        '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58',
        6,
        'canonical-bridge',
        'https://optimistic.etherscan.io/token/0x94b008aA00579c1307B0EF2c499aD98a8ce58e58'
      ),
      usdc: token(
        '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      )
    },
    referenceUrls: [
      'https://docs.optimism.io/op-mainnet/network-information/connecting-to-op',
      'https://docs.optimism.io/op-stack/transactions/fees'
    ],
    metadataVerifiedAt: '2026-07-30'
  }),
  hyperevm: defineNetwork({
    networkId: 'hyperevm',
    name: 'HyperEVM',
    chainId: 999,
    environment: 'mainnet',
    nativeAssetId: 'hype',
    nativeSymbol: 'HYPE',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://hyperevmscan.io',
    rpcEndpoints: [
      publicRpc(
        'https://rpc.hyperliquid.xyz/evm',
        'Hyperliquid',
        'official',
        {
          batchRequests: 'unknown',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          historicalState: 'latest-only',
          webSocket: 'unsupported'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559'],
      accounting: 'standard',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdc: token(
        '0xb88339CB7199b77E23DB6E890353E22632Ba630f',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      )
    },
    referenceUrls: [
      'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm',
      'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/json-rpc'
    ],
    metadataVerifiedAt: '2026-07-30'
  }),
  plasma: defineNetwork({
    networkId: 'plasma',
    name: 'Plasma Mainnet Beta',
    chainId: 9_745,
    environment: 'mainnet',
    nativeAssetId: 'xpl',
    nativeSymbol: 'XPL',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://plasmascan.to',
    rpcEndpoints: [
      publicRpc('https://rpc.plasma.to', 'Plasma', 'official', {
        batchRequests: 'unknown',
        feeHistory: 'unknown',
        maxPriorityFeePerGas: 'unknown',
        historicalState: 'provider-dependent',
        webSocket: 'unsupported'
      }),
      publicRpc(
        'https://plasma.drpc.org',
        'dRPC',
        'official-documented-third-party',
        {
          batchRequests: 'supported',
          feeHistory: 'unknown',
          maxPriorityFeePerGas: 'unknown',
          webSocket: 'available-separately'
        }
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559', 'legacy'],
      accounting: 'standard',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdt: token(
        '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb',
        6,
        'canonical-bridge',
        'https://plasmascan.to/token/0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'
      )
    },
    referenceUrls: [
      'https://docs.plasma.org/docs/guides/network-configuration/mainnet-details',
      'https://docs.plasma.org/docs/plasma-chain/network-information/network-fees'
    ],
    metadataVerifiedAt: '2026-07-30'
  }),
  monad: defineNetwork({
    networkId: 'monad',
    name: 'Monad Mainnet',
    chainId: 143,
    environment: 'mainnet',
    nativeAssetId: 'mon',
    nativeSymbol: 'MON',
    nativeDecimals: 18,
    walletIntegration: 'active',
    explorerUrl: 'https://monadvision.com',
    rpcEndpoints: [
      publicRpc(
        'https://rpc.monad.xyz',
        'QuickNode for Monad',
        'official',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          historicalState: 'provider-dependent',
          webSocket: 'available-separately'
        },
        100
      ),
      publicRpc(
        'https://rpc2.monad.xyz',
        'Goldsky for Monad',
        'official',
        {
          batchRequests: 'supported',
          feeHistory: 'supported',
          maxPriorityFeePerGas: 'supported',
          historicalState: 'full',
          webSocket: 'available-separately'
        },
        10
      )
    ],
    fees: {
      preferredEnvelope: 'eip1559',
      acceptedEnvelopes: ['eip1559'],
      accounting: 'monad-gas-limit-charged',
      previewCoverage: 'maximum-total'
    },
    broadcastPolicy: 'enabled-mainnet',
    swapExecution: 'enabled-direct-sdk-unverified',
    tokens: {
      usdc: token(
        '0x754704Bc059F8C67012fEd69BC8A327a5aafb603',
        6,
        'issuer-native',
        'https://developers.circle.com/stablecoins/usdc-contract-addresses'
      )
    },
    referenceUrls: [
      'https://docs.monad.xyz/developer-essentials/network-information',
      'https://docs.monad.xyz/developer-essentials/gas-pricing'
    ],
    metadataVerifiedAt: '2026-07-30'
  })
} satisfies Record<EvmNetworkId, EvmNetworkConfig>)

const chainIds = new Set<number>()
for (const network of Object.values(matrix)) {
  if (chainIds.has(network.chainId)) {
    throw new Error(`Duplicate EVM chain ID ${network.chainId}`)
  }
  chainIds.add(network.chainId)
}

export const EVM_NETWORKS = matrix as Readonly<
  Record<WalletIntegratedEvmNetworkId, WalletIntegratedEvmNetworkConfig>
>

export function getEvmNetworkConfig(
  networkId: string
): EvmNetworkConfig | undefined {
  if (!Object.hasOwn(EVM_NETWORKS, networkId)) return undefined
  return (EVM_NETWORKS as Readonly<Record<string, EvmNetworkConfig>>)[networkId]
}

export function getEvmNetworkConfigByChainId(
  chainId: number
): EvmNetworkConfig | undefined {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return undefined
  return Object.values(EVM_NETWORKS).find(
    (network) => network.chainId === chainId
  )
}

export function isEvmBroadcastEnabled(network: EvmNetworkConfig): boolean {
  return network.broadcastPolicy === 'enabled-mainnet'
}

export function assertEvmBroadcastEnabled(network: EvmNetworkConfig): void {
  if (!isEvmBroadcastEnabled(network)) {
    throw new Error(
      `Broadcasting on ${network.name} is disabled by the ARX network policy`
    )
  }
}

export function getEvmFeePreviewWarning(
  network: EvmNetworkConfig
): string | undefined {
  if (network.fees.previewCoverage === 'maximum-execution-only') {
    return 'The preview excludes the variable parent-chain data and operator fee; the final charged network cost can exceed the displayed execution-only amount.'
  }
  if (network.fees.accounting === 'monad-gas-limit-charged') {
    return 'Monad charges the configured gas limit rather than only gas consumed.'
  }
  return undefined
}
