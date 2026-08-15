import { describe, expect, it } from 'vitest'

import type {
  CrossChainSwapProviderId,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  WalletPublicProfile
} from '../src/shared/wallet'
import {
  CrossChainRouteCoordinator,
  type CrossChainRouteAdapter
} from '../src/main/swap/crossChainRouteCoordinator'

const profile = {
  id: 'a'.repeat(24),
  evmAddress: '0x000000000000000000000000000000000000dEaD',
  solanaAddress: '11111111111111111111111111111111'
} as WalletPublicProfile

const request: SwapQuoteRequest = {
  fromAssetOptionId: 'usdc-ethereum',
  toAssetOptionId: 'usdc-base',
  amount: '10',
  slippage: { mode: 'auto', basisPoints: 50 }
}

function quote(
  providerId: CrossChainSwapProviderId,
  amountOut: string,
  maximumDurationSeconds = 30
): SwapQuote {
  return {
    id: crypto.randomUUID(),
    providerId,
    networkId: 'ethereum',
    destinationNetworkId: 'base',
    executionKind: 'cross-chain',
    crossChainRoute: {
      protocol:
        providerId === 'circle-cctp'
          ? 'circle-cctp-v2-standard'
          : 'mayan-mctp',
      label: providerId,
      destinationAssetForm: 'issuer-native',
      automaticCompletion: true,
      trustModel: 'issuer-attested'
    },
    chainId: 1,
    fromAssetOptionId: request.fromAssetOptionId,
    toAssetOptionId: request.toAssetOptionId,
    amountIn: request.amount,
    amountOut,
    amountOutMinimum: amountOut,
    rate: amountOut,
    route: [],
    effectiveSlippageBasisPoints: 0,
    autoSuggestedSlippageBasisPoints: 0,
    providerFeeBasisPoints: 0,
    preparedCommitment: `0x${'a'.repeat(64)}`,
    gas: {
      approvalRequired: false,
      resetRequired: false,
      currentAllowance: '0',
      nativeSymbol: 'ETH'
    },
    estimatedDurationSeconds: {
      minimum: Math.min(10, maximumDurationSeconds),
      maximum: maximumDurationSeconds
    },
    blockNumber: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  }
}

function adapter(
  providerId: CrossChainSwapProviderId,
  amountOut: string,
  maximumDurationSeconds = 30
): CrossChainRouteAdapter {
  let currentQuote: SwapQuote | undefined
  return {
    providerId,
    supportedNetworkIds: new Set(['ethereum', 'base']),
    supportedPairs: new Set(['usdc-ethereum->usdc-base']),
    quote: async () => {
      currentQuote = quote(providerId, amountOut, maximumDurationSeconds)
      return currentQuote
    },
    execute: async (_profile, seed, quoteId): Promise<SwapTransactionResult> => {
      try {
        if (currentQuote?.id !== quoteId) throw new Error('wrong quote')
        return {
          txHash: `0x${'1'.repeat(64)}`,
          status: 'submitted',
          explorerUrl: `https://example.com/tx/0x${'1'.repeat(64)}`
        }
      } finally {
        seed.fill(0)
      }
    },
    getHistory: async (): Promise<SwapHistoryItem[]> => [],
    dispose: () => undefined
  }
}

describe('cross-chain route coordinator', () => {
  it('advertises only exact automatic pairs and preserves executor identity', () => {
    const coordinator = new CrossChainRouteCoordinator([
      adapter('mayan-mctp', '9.9'),
      adapter('circle-cctp', '9.8')
    ])
    expect(coordinator.getCapabilities()).toMatchObject({
      supportedNetworkIds: ['ethereum', 'base'],
      supportedProviderIds: ['mayan-mctp', 'circle-cctp'],
      crossChainProvidersByPair: {
        'usdc-ethereum->usdc-base': ['mayan-mctp', 'circle-cctp']
      }
    })
  })

  it('selects the best successful route and dispatches execution to its owner', async () => {
    const coordinator = new CrossChainRouteCoordinator([
      adapter('mayan-mctp', '9.9'),
      adapter('circle-cctp', '9.8')
    ])
    const best = await coordinator.quote(profile, request)
    expect(best.providerId).toBe('mayan-mctp')
    const seed = Buffer.alloc(32, 7)
    await expect(coordinator.execute(profile, seed, best.id)).resolves.toMatchObject({
      status: 'submitted'
    })
    expect(seed.equals(Buffer.alloc(32))).toBe(true)
  })

  it('keeps a multi-day route selectable when no faster route exists', async () => {
    const coordinator = new CrossChainRouteCoordinator([
      adapter('mayan-mctp', '9.9', 3 * 24 * 60 * 60)
    ])
    await expect(coordinator.quote(profile, request)).resolves.toMatchObject({
      providerId: 'mayan-mctp',
      estimatedDurationSeconds: { maximum: 259_200 }
    })
  })

  it('prefers every sub-hour route over a higher-output long route', async () => {
    const coordinator = new CrossChainRouteCoordinator([
      adapter('mayan-mctp', '9.99', 2 * 60 * 60),
      adapter('circle-cctp', '9.8', 60 * 60)
    ])
    await expect(coordinator.quote(profile, request)).resolves.toMatchObject({
      providerId: 'circle-cctp'
    })
  })

  it('prefers a seconds-scale route over a negligible eleven-minute output gain', async () => {
    const coordinator = new CrossChainRouteCoordinator([
      adapter('circle-cctp', '4.98', 11 * 60),
      adapter('mayan-mctp', '4.97', 9)
    ])
    await expect(coordinator.quote(profile, request)).resolves.toMatchObject({
      providerId: 'mayan-mctp'
    })
  })

  it('fails closed and clears seed material for unknown quote ownership', async () => {
    const coordinator = new CrossChainRouteCoordinator([
      adapter('circle-cctp', '9.8')
    ])
    const seed = Buffer.alloc(32, 9)
    await expect(
      coordinator.execute(profile, seed, crypto.randomUUID())
    ).rejects.toThrow('quote expired')
    expect(seed.equals(Buffer.alloc(32))).toBe(true)
  })

  it('rejects provider, protocol, route, and commitment identity drift', async () => {
    const cases: Array<{
      label: string
      mutate: (value: SwapQuote) => SwapQuote
      error: RegExp
    }> = [
      {
        label: 'provider',
        mutate: (value) => ({ ...value, providerId: 'mayan-mctp' }),
        error: /mismatched quote identity/iu
      },
      {
        label: 'protocol',
        mutate: (value) => ({
          ...value,
          crossChainRoute: {
            ...value.crossChainRoute!,
            protocol: 'mayan-mctp'
          }
        }),
        error: /mismatched protocol identity/iu
      },
      {
        label: 'manual route',
        mutate: (value) => ({
          ...value,
          crossChainRoute: {
            ...value.crossChainRoute!,
            automaticCompletion: false
          }
        }) as unknown as SwapQuote,
        error: /non-automatic route/iu
      },
      {
        label: 'commitment',
        mutate: (value) => ({ ...value, preparedCommitment: undefined }),
        error: /canonical prepared commitment/iu
      }
    ]

    for (const value of cases) {
      const base = adapter('circle-cctp', '9.8')
      const originalQuote = base.quote.bind(base)
      const coordinator = new CrossChainRouteCoordinator([
        {
          ...base,
          quote: async (activeProfile, activeRequest) =>
            value.mutate(await originalQuote(activeProfile, activeRequest))
        }
      ])
      await expect(
        coordinator.quote(profile, {
          ...request,
          providerId: 'circle-cctp'
        }),
        value.label
      ).rejects.toThrow(value.error)
    }
  })

  it('clears seed material even if an adapter violates its cleanup contract', async () => {
    const base = adapter('circle-cctp', '9.8')
    const coordinator = new CrossChainRouteCoordinator([
      {
        ...base,
        execute: async () => {
          throw new Error('provider execution failed')
        }
      }
    ])
    const activeQuote = await coordinator.quote(profile, request)
    const seed = Buffer.alloc(32, 5)
    await expect(
      coordinator.execute(profile, seed, activeQuote.id)
    ).rejects.toThrow('provider execution failed')
    expect(seed.equals(Buffer.alloc(32))).toBe(true)
  })
})
