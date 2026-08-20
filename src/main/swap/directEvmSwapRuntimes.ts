import {
  Transaction,
  type JsonRpcProvider
} from 'ethers'

import type {
  EvmWalletNetworkId,
  SwapProviderId
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import {
  withEvmProvider,
  type EvmRpcOperationOptions
} from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import { getEvmSwapAssetsForNetwork } from './evmSwapConfig'
import type {
  DirectEvmSwapRuntime
} from './ethereumSwapService'

export type PublicDirectEvmSwapNetworkId = Exclude<
  EvmWalletNetworkId,
  'ethereum' | 'bsc'
>

export const PUBLIC_DIRECT_EVM_SWAP_NETWORK_IDS: readonly PublicDirectEvmSwapNetworkId[] =
  Object.freeze([
    'base',
    'arbitrum',
    'polygon',
    'avalanche',
    'optimism',
    'hyperevm',
    'plasma',
    'monad'
  ])

const DEFAULT_PROVIDER_BY_NETWORK = Object.freeze({
  base: 'uniswap',
  arbitrum: 'uniswap',
  polygon: 'uniswap',
  avalanche: 'uniswap',
  optimism: 'uniswap',
  // These runtimes are retained for cross-chain transaction construction;
  // neither network currently has an admitted same-chain adapter.
  hyperevm: 'uniswap',
  plasma: 'uniswap',
  monad: 'uniswap'
} as const satisfies Record<PublicDirectEvmSwapNetworkId, SwapProviderId>)

const BLOCK_TIMING_BY_NETWORK = Object.freeze({
  base: Object.freeze({
    fallback: Object.freeze({ minimum: 2, maximum: 8 }),
    minimum: 1,
    maximum: 8
  }),
  arbitrum: Object.freeze({
    fallback: Object.freeze({ minimum: 1, maximum: 5 }),
    minimum: 1,
    maximum: 5
  }),
  polygon: Object.freeze({
    fallback: Object.freeze({ minimum: 2, maximum: 8 }),
    minimum: 1,
    maximum: 8
  }),
  avalanche: Object.freeze({
    fallback: Object.freeze({ minimum: 2, maximum: 8 }),
    minimum: 1,
    maximum: 8
  }),
  optimism: Object.freeze({
    fallback: Object.freeze({ minimum: 2, maximum: 8 }),
    minimum: 1,
    maximum: 8
  }),
  hyperevm: Object.freeze({
    fallback: Object.freeze({ minimum: 1, maximum: 5 }),
    minimum: 1,
    maximum: 5
  }),
  plasma: Object.freeze({
    fallback: Object.freeze({ minimum: 1, maximum: 5 }),
    minimum: 1,
    maximum: 5
  }),
  monad: Object.freeze({
    fallback: Object.freeze({ minimum: 1, maximum: 4 }),
    minimum: 1,
    maximum: 4
  })
} as const satisfies Record<
  PublicDirectEvmSwapNetworkId,
  {
    readonly fallback: { readonly minimum: number; readonly maximum: number }
    readonly minimum: number
    readonly maximum: number
  }
>)

async function submitPublicRawTransaction(
  provider: JsonRpcProvider,
  rawTransaction: string
): Promise<string> {
  const signed = Transaction.from(rawTransaction)
  if (!signed.hash) throw new Error('Signed EVM swap has no transaction hash')
  let response: Awaited<ReturnType<JsonRpcProvider['broadcastTransaction']>>
  try {
    response = await provider.broadcastTransaction(rawTransaction)
  } catch (error) {
    // Public RPCs are not consistent about duplicate submission responses. A
    // transaction may already be accepted while a retried eth_sendRawTransaction
    // reports "already known" or "already exists". Treat that response as an
    // acknowledgement only when the exact locally signed hash is visible.
    if (await isPublicTransactionKnown(provider, signed)) return signed.hash
    throw error
  }
  if (response.hash.toLowerCase() !== signed.hash.toLowerCase()) {
    throw new Error('EVM RPC returned the wrong swap transaction hash')
  }
  return response.hash
}

async function isPublicTransactionKnown(
  provider: JsonRpcProvider,
  signed: Transaction
): Promise<boolean> {
  if (!signed.hash) return false
  const receipt = await provider
    .getTransactionReceipt(signed.hash)
    .catch(() => null)
  if (receipt?.hash.toLowerCase() === signed.hash.toLowerCase()) return true
  const transaction = await provider
    .getTransaction(signed.hash)
    .catch(() => null)
  return transaction?.hash.toLowerCase() === signed.hash.toLowerCase()
}

function createPublicRuntime(
  networkId: PublicDirectEvmSwapNetworkId
): DirectEvmSwapRuntime {
  const network = EVM_NETWORKS[networkId]
  const assets = getEvmSwapAssetsForNetwork(networkId)
  const timing = BLOCK_TIMING_BY_NETWORK[networkId]
  const runtime: DirectEvmSwapRuntime = {
    networkId,
    chainId: network.chainId,
    network,
    nativeSymbol: network.nativeSymbol,
    displayName: network.name,
    defaultProviderId: DEFAULT_PROVIDER_BY_NETWORK[networkId],
    quoteTtlMs: 60_000,
    transactionDeadlineSeconds: 120,
    getAsset: (optionId) =>
      assets.find((asset) => asset.optionId === optionId),
    executionProtection: Object.freeze({
      mode: 'public-mempool' as const,
      label: 'Public mempool · no private relay',
      failClosed: false
    }),
    durationFallback: timing.fallback,
    minimumBlockSeconds: timing.minimum,
    maximumBlockSeconds: timing.maximum,
    transactionEnvelope:
      network.fees.preferredEnvelope === 'legacy' ? 'legacy' : 'auto',
    withPrivateProvider: <T>(
      transport: NetworkTransport,
      operation: (provider: JsonRpcProvider) => Promise<T>,
      options?: EvmRpcOperationOptions
    ) =>
      withEvmProvider<T>(network, transport, operation, options),
    getPendingNonce: (provider, owner) =>
      provider.getTransactionCount(owner, 'pending'),
    submitRawTransaction: submitPublicRawTransaction,
    isTransactionKnown: isPublicTransactionKnown
  }
  return Object.freeze(runtime)
}

export const PUBLIC_DIRECT_EVM_SWAP_RUNTIMES: Readonly<
  Record<PublicDirectEvmSwapNetworkId, DirectEvmSwapRuntime>
> = Object.freeze(
  Object.fromEntries(
    PUBLIC_DIRECT_EVM_SWAP_NETWORK_IDS.map((networkId) => [
      networkId,
      createPublicRuntime(networkId)
    ])
  ) as Record<PublicDirectEvmSwapNetworkId, DirectEvmSwapRuntime>
)
