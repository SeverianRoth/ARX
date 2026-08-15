import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { getEvmSwapAssetsForNetwork } from '../src/main/swap/evmSwapConfig'
import { PANCAKE_SDK_DEPLOYMENTS } from '../src/main/swap/pancakeSdkConfig'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { SOLANA_SWAP_ASSETS } from '../src/main/swap/solanaSwapConfig'
import { SwapService } from '../src/main/swap/swapService'
import { UNISWAP_SDK_DEPLOYMENTS } from '../src/main/swap/uniswapSdkConfig'
import type {
  EvmWalletNetworkId,
  SwapAssetOptionId,
  SwapProviderId,
  SwapQuote,
  WalletPublicProfile
} from '../src/shared/wallet'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

interface MatrixCase {
  readonly providerId: Extract<
    SwapProviderId,
    'uniswap' | 'pancakeswap' | 'raydium' | 'orca'
  >
  readonly networkId: EvmWalletNetworkId | 'solana'
  readonly fromAssetOptionId: SwapAssetOptionId
  readonly toAssetOptionId: SwapAssetOptionId
  readonly amount: string
}

interface MatrixFailure extends MatrixCase {
  readonly error: string
}

function nativeAmount(networkId: EvmWalletNetworkId): string {
  if (networkId === 'polygon') return '25'
  if (networkId === 'avalanche') return '2'
  if (networkId === 'monad') return '250'
  if (networkId === 'bsc') return '0.25'
  return '0.05'
}

function directEvmCases(): MatrixCase[] {
  const providers = [
    {
      providerId: 'uniswap' as const,
      networks: Object.keys(UNISWAP_SDK_DEPLOYMENTS) as EvmWalletNetworkId[]
    },
    {
      providerId: 'pancakeswap' as const,
      networks: Object.keys(PANCAKE_SDK_DEPLOYMENTS) as EvmWalletNetworkId[]
    }
  ]
  return providers.flatMap(({ providerId, networks }) =>
    networks.flatMap((networkId) => {
      const assets = getEvmSwapAssetsForNetwork(networkId)
      const native = assets.find((asset) => asset.native)
      const stable =
        assets.find((asset) => asset.symbol === 'USDT') ??
        assets.find((asset) => asset.symbol === 'USDC')
      if (!native || !stable) {
        throw new Error(
          `${providerId} ${networkId} has no native/stable matrix pair`
        )
      }
      return [native, stable].flatMap((source) =>
        assets.flatMap((destination) =>
          destination.optionId === source.optionId
            ? []
            : [
                {
                  providerId,
                  networkId,
                  fromAssetOptionId: source.optionId,
                  toAssetOptionId: destination.optionId,
                  amount: source.native ? nativeAmount(networkId) : '25'
                }
              ]
        )
      )
    })
  )
}

function solanaCases(): MatrixCase[] {
  const sources = SOLANA_SWAP_ASSETS.filter(
    (asset) => asset.native || asset.symbol === 'USDT'
  )
  return (['raydium', 'orca'] as const).flatMap((providerId) =>
    sources.flatMap((source) =>
      SOLANA_SWAP_ASSETS.flatMap((destination) =>
        destination.optionId === source.optionId
          ? []
          : [
              {
                providerId,
                networkId: 'solana' as const,
                fromAssetOptionId: source.optionId,
                toAssetOptionId: destination.optionId,
                amount: source.native ? '1' : '25'
              }
            ]
      )
    )
  )
}

const requestedCases = new Set(
  (process.env.ARX_DIRECT_SWAP_MATRIX_CASES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
)
const requestedProviders = new Set(
  (process.env.ARX_DIRECT_SWAP_MATRIX_PROVIDERS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
)
const requestedNetworks = new Set(
  (process.env.ARX_DIRECT_SWAP_MATRIX_NETWORKS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
)
const matrix = [...directEvmCases(), ...solanaCases()].filter(
  (entry) =>
    (requestedProviders.size === 0 ||
      requestedProviders.has(entry.providerId)) &&
    (requestedNetworks.size === 0 || requestedNetworks.has(entry.networkId)) &&
    (requestedCases.size === 0 ||
      requestedCases.has(
        `${entry.providerId}:${entry.networkId}:${entry.fromAssetOptionId}->${entry.toAssetOptionId}`
      ))
)

describe.skipIf(process.env.ARX_DIRECT_SWAP_MATRIX_LIVE !== '1')(
  'direct provider production quote matrix',
  () => {
    it('quotes native and USDT or canonical stable to every configured asset on every admitted network', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-direct-matrix-live-'))
      const service = new SwapService(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json'))
      )
      const profile = {
        id: '111111111111111111111111',
        evmAddress:
          process.env.ARX_SWAP_AUDIT_EVM_ADDRESS ??
          '0x000000000000000000000000000000000000dEaD',
        solanaAddress:
          process.env.ARX_SWAP_AUDIT_SOLANA_ADDRESS ??
          '11111111111111111111111111111111'
      } as WalletPublicProfile
      const failures: MatrixFailure[] = []
      const quotes: SwapQuote[] = []
      try {
        for (const entry of matrix) {
          const caseId =
            `${entry.providerId}:${entry.networkId}:` +
            `${entry.fromAssetOptionId}->${entry.toAssetOptionId}`
          const startedAt = Date.now()
          console.info(
            JSON.stringify({ event: 'quote-started', caseId })
          )
          try {
            const quote = await service.quote(profile, {
              fromAssetOptionId: entry.fromAssetOptionId,
              toAssetOptionId: entry.toAssetOptionId,
              amount: entry.amount,
              providerId: entry.providerId,
              slippage: { mode: 'auto', basisPoints: 50 }
            })
            expect(quote.providerId).toBe(entry.providerId)
            expect(quote.networkId).toBe(entry.networkId)
            expect(Number(quote.amountOut)).toBeGreaterThan(0)
            expect(Number(quote.amountOutMinimum)).toBeGreaterThan(0)
            expect(quote.arxFee?.basisPoints).toBe(20)
            expect(quote.estimatedDurationSeconds.minimum).toBeLessThanOrEqual(
              quote.estimatedDurationSeconds.maximum
            )
            quotes.push(quote)
            console.info(
              JSON.stringify({
                event: 'quote-passed',
                caseId,
                durationMs: Date.now() - startedAt
              })
            )
          } catch (error) {
            failures.push({
              ...entry,
              error: error instanceof Error ? error.message : String(error)
            })
            console.info(
              JSON.stringify({
                event: 'quote-failed',
                caseId,
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : String(error)
              })
            )
          }
        }
        console.info(
          JSON.stringify({ attempted: matrix.length, passed: quotes.length, failures })
        )
        expect(failures).toEqual([])
      } finally {
        service.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 2_400_000)
  }
)
