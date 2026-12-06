import { type TokenId, Wormhole } from '@wormhole-foundation/sdk-connect'
import {
  RouteTransferRequest,
  type RouteTransferRequest as WormholeRouteTransferRequest
} from '@wormhole-foundation/sdk-connect/routes'
import { EvmPlatform, type EvmChains } from '@wormhole-foundation/sdk-evm'
import { SolanaPlatform } from '@wormhole-foundation/sdk-solana'
import { toChainId } from '@wormhole-foundation/sdk-base'
import { z } from 'zod'

import type { WalletPublicProfile } from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { withEvmProvider } from '../wallet/evmRpc'
import { createSolanaConnection } from '../wallet/solanaRpc'
import { getDirectEvmSwapRuntime } from './directEvmSwapServices'
import {
  isWormholeAutomaticEvmNetwork,
  wormholeAddressForProfile,
  type WormholeAutomaticAsset
} from './wormholeAutomaticConfig'

export interface BoundWormholeRequest {
  readonly wh: Wormhole<'Mainnet'>
  readonly request: WormholeRouteTransferRequest<'Mainnet'>
  readonly sourceAddress: ReturnType<typeof Wormhole.chainAddress>
  readonly destinationAddress: ReturnType<typeof Wormhole.chainAddress>
  readonly sourceToken: TokenId
  readonly destinationToken: TokenId
}

const EXECUTOR_API = 'https://executor.labsapis.com/v0'
const EXECUTOR_TIMEOUT_MS = 15_000

const executorCapabilitiesSchema = z.record(
  z.string().regex(/^\d+$/u),
  z
    .object({
      requestPrefixes: z
        .array(z.string().regex(/^ER[A-Z0-9]{2}$/u))
        .max(16),
      gasDropOffLimit: z.string().regex(/^\d+$/u),
      maxGasLimit: z.string().regex(/^\d+$/u),
      maxMsgValue: z.string().regex(/^\d+$/u)
    })
    .strict()
)

const executorQuoteSchema = z
  .object({
    signedQuote: z.string().regex(/^0x(?:[a-fA-F0-9]{2})+$/u).max(262_144),
    estimatedCost: z.string().regex(/^\d+$/u)
  })
  .strict()

const executorStatusSchema = z
  .array(
    z
      .object({
        id: z.string().min(1).max(160),
        txHash: z.string().min(1).max(160),
        chainId: z.number().int().positive(),
        status: z.enum([
          'pending',
          'failed',
          'unsupported',
          'submitted',
          'underpaid',
          'aborted'
        ]),
        estimatedCost: z.union([z.string(), z.number()]),
        signedQuote: z.unknown(),
        requestForExecution: z.unknown(),
        indexed_at: z.coerce.date()
      })
      .passthrough()
  )
  .max(20)

let wormholeRuntimes = new WeakMap<
  NetworkTransport,
  Promise<Wormhole<'Mainnet'>>
>()

async function executorJson(
  transport: NetworkTransport,
  path: string,
  init?: RequestInit
): Promise<unknown> {
  const response = await transport.fetch(`${EXECUTOR_API}${path}`, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(EXECUTOR_TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new Error(`Wormhole Executor rejected the request (${response.status})`)
  }
  return response.json()
}

async function createWormholeSdkRuntime(
  transport: NetworkTransport
): Promise<Wormhole<'Mainnet'>> {
  // Load only the EVM/Solana protocol modules ARX actually uses. The official
  // umbrella package eagerly installs every platform, including unrelated
  // CosmWasm parsing and signing code. Each official module below registers
  // itself with sdk-connect exactly as the umbrella loader does.
  await Promise.all([
    import('@wormhole-foundation/sdk-evm-core'),
    import('@wormhole-foundation/sdk-evm-tokenbridge'),
    import('@wormhole-foundation/sdk-evm-portico'),
    import('@wormhole-foundation/sdk-evm-cctp'),
    import('@wormhole-foundation/sdk-solana-core'),
    import('@wormhole-foundation/sdk-solana-tokenbridge'),
    import('@wormhole-foundation/sdk-solana-cctp')
  ])
  const wh = new Wormhole('Mainnet', [EvmPlatform, SolanaPlatform])
  if (wh.config.executorAPI !== EXECUTOR_API) {
    throw new Error('Wormhole SDK Executor deployment does not match ARX policy')
  }
  // sdk-connect 6.1.4 uses global fetch for these three methods. Replace only
  // that transport edge so route discovery/serialization remains upstream,
  // while every request stays inside ARX's fail-closed proxy transport.
  wh.getExecutorCapabilities = async () =>
    executorCapabilitiesSchema.parse(
      await executorJson(transport, '/capabilities')
    ) as never
  wh.getExecutorQuote = async (source, destination, relayInstructions) =>
    executorQuoteSchema.parse(
      await executorJson(transport, '/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          srcChain: toChainId(source),
          dstChain: toChainId(destination),
          relayInstructions
        })
      })
    ) as { signedQuote: `0x${string}`; estimatedCost: string }
  wh.getExecutorTxStatus = async (txHash, chain) =>
    executorStatusSchema.parse(
      await executorJson(transport, '/status/tx', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ txHash, chainId: toChainId(chain) })
      })
    ) as never
  return wh
}

export function getWormholeSdkRuntime(
  transport: NetworkTransport
): Promise<Wormhole<'Mainnet'>> {
  const cached = wormholeRuntimes.get(transport)
  if (cached) return cached
  const created = createWormholeSdkRuntime(transport).catch((error: unknown) => {
    if (wormholeRuntimes.get(transport) === created) {
      wormholeRuntimes.delete(transport)
    }
    throw error
  })
  wormholeRuntimes.set(transport, created)
  return created
}

function tokenId(asset: WormholeAutomaticAsset): TokenId {
  return Wormhole.tokenId(asset.chain, asset.token)
}

async function createRequest(
  wh: Wormhole<'Mainnet'>,
  profile: WalletPublicProfile,
  sourceAsset: WormholeAutomaticAsset,
  destinationAsset: WormholeAutomaticAsset,
  sourceChain: unknown,
  destinationChain: unknown
): Promise<BoundWormholeRequest> {
  const sourceToken = tokenId(sourceAsset)
  const destinationToken = tokenId(destinationAsset)
  const sourceAddress = Wormhole.chainAddress(
    sourceAsset.chain,
    wormholeAddressForProfile(profile, sourceAsset.networkId)
  )
  const destinationAddress = Wormhole.chainAddress(
    destinationAsset.chain,
    wormholeAddressForProfile(profile, destinationAsset.networkId)
  )
  const request = await RouteTransferRequest.create(
    wh,
    {
      source: sourceToken,
      destination: destinationToken,
      sender: sourceAddress,
      recipient: destinationAddress,
      sourceDecimals: sourceAsset.decimals,
      destinationDecimals: destinationAsset.decimals
    },
    sourceChain as never,
    destinationChain as never
  )
  return {
    wh,
    request,
    sourceAddress,
    destinationAddress,
    sourceToken,
    destinationToken
  }
}

/**
 * Creates Wormhole chain contexts with ARX-owned proxy transports. Default SDK
 * RPC clients are deliberately not used because they cannot enforce the
 * profile's per-request proxy boundary.
 */
export async function withBoundWormholeRequest<T>(
  transport: NetworkTransport,
  profile: WalletPublicProfile,
  sourceAsset: WormholeAutomaticAsset,
  destinationAsset: WormholeAutomaticAsset,
  operation: (bound: BoundWormholeRequest) => Promise<T>
): Promise<T> {
  const wh = await getWormholeSdkRuntime(transport)
  const evmPlatform = wh.getPlatform('Evm') as EvmPlatform<'Mainnet'>
  const solanaPlatform = wh.getPlatform('Solana') as SolanaPlatform<'Mainnet'>
  const solanaChain = () =>
    solanaPlatform.getChain('Solana', createSolanaConnection(transport, 'solana'))

  if (
    isWormholeAutomaticEvmNetwork(sourceAsset.networkId) &&
    isWormholeAutomaticEvmNetwork(destinationAsset.networkId)
  ) {
    const sourceRuntime = getDirectEvmSwapRuntime(sourceAsset.networkId)
    const destinationRuntime = getDirectEvmSwapRuntime(
      destinationAsset.networkId
    )
    return withEvmProvider(
      sourceRuntime.network,
      transport,
      (sourceProvider) =>
        withEvmProvider(
          destinationRuntime.network,
          transport,
          async (destinationProvider) =>
            operation(
              await createRequest(
                wh,
                profile,
                sourceAsset,
                destinationAsset,
                evmPlatform.getChain(
                  sourceAsset.chain as EvmChains,
                  sourceProvider
                ),
                evmPlatform.getChain(
                  destinationAsset.chain as EvmChains,
                  destinationProvider
                )
              )
            )
        )
    )
  }

  if (isWormholeAutomaticEvmNetwork(sourceAsset.networkId)) {
    const sourceRuntime = getDirectEvmSwapRuntime(sourceAsset.networkId)
    return withEvmProvider(
      sourceRuntime.network,
      transport,
      async (sourceProvider) =>
        operation(
          await createRequest(
            wh,
            profile,
            sourceAsset,
            destinationAsset,
            evmPlatform.getChain(
              sourceAsset.chain as EvmChains,
              sourceProvider
            ),
            solanaChain()
          )
        )
    )
  }

  if (isWormholeAutomaticEvmNetwork(destinationAsset.networkId)) {
    const destinationRuntime = getDirectEvmSwapRuntime(
      destinationAsset.networkId
    )
    return withEvmProvider(
      destinationRuntime.network,
      transport,
      async (destinationProvider) =>
        operation(
          await createRequest(
            wh,
            profile,
            sourceAsset,
            destinationAsset,
            solanaChain(),
            evmPlatform.getChain(
              destinationAsset.chain as EvmChains,
              destinationProvider
            )
          )
        )
    )
  }

  throw new Error('Wormhole automatic routes require two different chains')
}

export function resetWormholeSdkRuntimeForTests(): void {
  wormholeRuntimes = new WeakMap()
}
