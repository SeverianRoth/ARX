import { FetchRequest, JsonRpcProvider } from 'ethers'

import type { NetworkTransport } from '../network/transport'
import { bindEthersTransport } from '../network/transport'
const EVM_RPC_TIMEOUT_MS = 12_000

export interface EvmRpcEndpointMetadata {
  readonly url: string
  readonly capabilities?: {
    readonly batchRequests?: string
  }
}

export interface EvmRpcNetwork {
  readonly chainId: number
  readonly name: string
  readonly rpcUrls: readonly string[]
  readonly rpcEndpoints?: readonly EvmRpcEndpointMetadata[]
}

export interface EvmRpcOperationOptions {
  readonly shouldRetryOperation?: (
    error: unknown
  ) => boolean | Promise<boolean>
}

const RETRYABLE_EVM_PROVIDER_CODES = new Set([
  'NETWORK_ERROR',
  'SERVER_ERROR',
  'TIMEOUT',
  'BAD_DATA',
  'UNKNOWN_ERROR',
  'OFFCHAIN_FAULT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ABORT_ERR',
  'network_unavailable'
])

const NON_RETRYABLE_EVM_PROVIDER_CODES = new Set(['network_blocked'])

const RETRYABLE_EVM_RPC_MESSAGES =
  /(?:over rate limit|rate limit exceeded|too many requests|temporarily unavailable|request aborted|operation was aborted|timed out|cannot fulfill request|resource [a-z0-9_]+ is not available|method [a-z0-9_]+ is not available|endpoint is unavailable through the configured proxy|net::ERR_|fetch failed|socket hang up)/iu

const RETRYABLE_EVM_HTTP_STATUSES = new Set([429, 502, 503, 504])

export function isRetryableEvmProviderError(error: unknown): boolean {
  const pending: unknown[] = [error]
  const seen = new Set<unknown>()
  for (let inspected = 0; pending.length > 0 && inspected < 16; inspected += 1) {
    const current = pending.shift()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    const code = Reflect.get(current, 'code')
    if (
      typeof code === 'string' &&
      NON_RETRYABLE_EVM_PROVIDER_CODES.has(code)
    ) {
      return false
    }
    if (
      typeof code === 'string' &&
      RETRYABLE_EVM_PROVIDER_CODES.has(code)
    ) {
      return true
    }
    if (Reflect.get(current, 'name') === 'AbortError') {
      return true
    }
    const status =
      Reflect.get(current, 'status') ?? Reflect.get(current, 'statusCode')
    if (
      typeof status === 'number' &&
      RETRYABLE_EVM_HTTP_STATUSES.has(status)
    ) {
      return true
    }
    const message = Reflect.get(current, 'message')
    if (
      typeof message === 'string' &&
      RETRYABLE_EVM_RPC_MESSAGES.test(message)
    ) {
      return true
    }
    for (const field of ['cause', 'error', 'info', 'response'] as const) {
      const nested = Reflect.get(current, field)
      if (nested && typeof nested === 'object') pending.push(nested)
    }
  }
  return false
}

function supportsBatchRequests(
  network: EvmRpcNetwork,
  rpcUrl: string
): boolean {
  const endpoint = network.rpcEndpoints?.find(
    (candidate) => candidate.url === rpcUrl
  )
  if (!endpoint?.capabilities?.batchRequests) return true
  return endpoint.capabilities.batchRequests === 'supported'
}

function createProvider(
  rpcUrl: string,
  chainId: number,
  transport: NetworkTransport,
  batchRequestsSupported: boolean
): JsonRpcProvider {
  const request = new FetchRequest(rpcUrl)
  request.timeout = EVM_RPC_TIMEOUT_MS
  request.getUrlFunc = bindEthersTransport(transport)
  return new JsonRpcProvider(request, chainId, {
    staticNetwork: true,
    ...(batchRequestsSupported ? {} : { batchMaxCount: 1 })
  })
}

export function assertEvmRpcChainId(
  network: EvmRpcNetwork,
  reportedChainId: unknown
): void {
  if (
    typeof reportedChainId !== 'string' &&
    typeof reportedChainId !== 'number' &&
    typeof reportedChainId !== 'bigint'
  ) {
    throw new Error('EVM RPC endpoint returned an invalid chain ID')
  }

  let normalized: bigint
  try {
    normalized = BigInt(reportedChainId)
  } catch {
    throw new Error('EVM RPC endpoint returned an invalid chain ID')
  }

  if (normalized !== BigInt(network.chainId)) {
    throw new Error(
      `EVM RPC endpoint reported the wrong chain ID for ${network.name}`
    )
  }
}

export async function withEvmProvider<T>(
  network: EvmRpcNetwork,
  transport: NetworkTransport,
  operation: (provider: JsonRpcProvider) => Promise<T>,
  options: EvmRpcOperationOptions = {}
): Promise<T> {
  let lastError: unknown = new Error('No EVM RPC endpoint is configured')

  // Local fork harnesses can replace rpcUrls. Production values are derived
  // from the validated rpcEndpoints matrix.
  for (const rpcUrl of network.rpcUrls) {
    const provider = createProvider(
      rpcUrl,
      network.chainId,
      transport,
      supportsBatchRequests(network, rpcUrl)
    )
    try {
      const reportedChainId = await provider.send('eth_chainId', [])
      assertEvmRpcChainId(network, reportedChainId)
    } catch (error) {
      lastError = error
      provider.destroy()
      if (
        error &&
        typeof error === 'object' &&
        Reflect.get(error, 'code') === 'network_blocked'
      ) {
        throw error
      }
      continue
    }

    try {
      return await operation(provider)
    } catch (error) {
      lastError = error
      const shouldRetry = options.shouldRetryOperation
        ? await options.shouldRetryOperation(error)
        : isRetryableEvmProviderError(error)
      if (!shouldRetry) {
        throw error
      }
    } finally {
      provider.destroy()
    }
  }

  if (lastError instanceof Error) throw lastError
  throw new Error('Every configured EVM RPC endpoint failed')
}
