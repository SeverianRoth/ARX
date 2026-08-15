import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  generateFetchQuoteUrlAndBody,
  type QuoteType
} from '@mayanfinance/swap-sdk'
import { describe, expect, it } from 'vitest'

import {
  MAYAN_AUTOMATIC_ASSETS,
  isMayanAutomaticEvmNetworkId,
  type MayanAutomaticAsset
} from '../src/main/swap/mayanAutomaticConfig'
import {
  mayanEvmReferrerBasisPoints,
  mayanFailureMessage,
  mayanQuoteOptions,
  mayanQuoteWireIsExact,
  parseMayanAutomaticQuoteEnvelope,
  validateMayanAutomaticQuote,
  type MayanAutomaticRoutePolicy
} from '../src/main/swap/mayanAutomaticEvmRouteAdapter'
import { MAYAN_PRICE_API } from '../src/main/swap/mayanSwiftConfig'
import { createSolanaConnection } from '../src/main/wallet/solanaRpc'
import { parseDecimalUnits } from '../src/main/wallet/amounts'
import { ARX_SWAP_FEE_BASIS_POINTS } from '../src/shared/arxFees'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

const SWIFT_POLICY: MayanAutomaticRoutePolicy = Object.freeze({
  providerId: 'mayan-swift',
  quoteTypes: ['SWIFT'] as readonly QuoteType[],
  sourceAsset: (asset) => asset.networkId !== 'sui-mainnet'
})

const MCTP_POLICY: MayanAutomaticRoutePolicy = Object.freeze({
  providerId: 'mayan-mctp',
  quoteTypes: (process.env.ARX_MAYAN_MCTP_STANDARD_ONLY === '1'
    ? ['MCTP']
    : ['MCTP', 'FAST_MCTP']) as readonly QuoteType[],
  sourceAsset: () => true
})

interface MatrixRoute {
  readonly source: MayanAutomaticAsset
  readonly destination: MayanAutomaticAsset
}

interface MatrixFailure {
  readonly providerId: 'mayan-swift' | 'mayan-mctp'
  readonly pair: string
  readonly error: string
  readonly diagnostics?: readonly Record<string, unknown>[]
}

interface MatrixUnavailable {
  readonly providerId: 'mayan-swift' | 'mayan-mctp'
  readonly pair: string
  readonly reason: string
}

function selectedAssets(): MayanAutomaticAsset[] {
  const networks = [...new Set(MAYAN_AUTOMATIC_ASSETS.map((asset) => asset.networkId))]
  return networks.flatMap((networkId) => {
    const assets = MAYAN_AUTOMATIC_ASSETS.filter(
      (asset) => asset.networkId === networkId
    )
    const native = assets.find((asset) => asset.native)
    const stable =
      assets.find((asset) => asset.symbol === 'USDT') ??
      assets.find((asset) => asset.symbol === 'USDC')
    return [...new Map([native, stable].filter(Boolean).map((asset) => [
      asset!.optionId,
      asset!
    ])).values()]
  })
}

function routeAmount(asset: MayanAutomaticAsset): string {
  if (!asset.native) return '25'
  if (asset.networkId === 'bsc') return '0.25'
  if (asset.networkId === 'polygon') {
    return process.env.ARX_MAYAN_POL_AMOUNT ?? '25'
  }
  if (asset.networkId === 'avalanche') return '2'
  if (asset.networkId === 'hyperevm') return '10'
  if (asset.networkId === 'monad') return '250'
  if (asset.networkId === 'solana') return '1'
  if (asset.networkId === 'sui-mainnet') return '10'
  return '0.05'
}

function destinationAddress(asset: MayanAutomaticAsset): string {
  if (asset.networkId === 'solana') {
    return (
      process.env.ARX_SWAP_AUDIT_SOLANA_ADDRESS ??
      '11111111111111111111111111111111'
    )
  }
  if (asset.networkId === 'sui-mainnet') return `0x${'11'.repeat(32)}`
  return (
    process.env.ARX_SWAP_AUDIT_EVM_ADDRESS ??
    '0x000000000000000000000000000000000000dEaD'
  )
}

function quoteDiagnostic(
  input: unknown,
  memoHex: string | undefined
): Record<string, unknown> {
  const quote =
    typeof input === 'object' && input !== null
      ? (input as Record<string, unknown>)
      : {}
  const token = (value: unknown): Record<string, unknown> => {
    const record =
      typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)
        : {}
    return {
      contract: record.contract,
      mint: record.mint,
      decimals: record.decimals,
      wChainId: record.wChainId
    }
  }
  return {
    type: quote.type,
    fromChain: quote.fromChain,
    toChain: quote.toChain,
    fromToken: token(quote.fromToken),
    toToken: token(quote.toToken),
    effectiveAmountIn64: quote.effectiveAmountIn64,
    referrerBps: quote.referrerBps,
    memoMatches:
      memoHex === undefined
        ? quote.memoHex === undefined
        : String(quote.memoHex).toLowerCase() === memoHex.toLowerCase(),
    swiftVersion: quote.swiftVersion,
    swiftWrapAndLock: quote.swiftWrapAndLock,
    swiftInputContract: quote.swiftInputContract,
    swiftInputDecimals: quote.swiftInputDecimals,
    mctpInputContract: quote.mctpInputContract,
    fastMctpInputContract: quote.fastMctpInputContract,
    minMiddleAmount: quote.minMiddleAmount,
    evmSwapRouterAddress: quote.evmSwapRouterAddress,
    hasEvmSwapRouterCalldata:
      typeof quote.evmSwapRouterCalldata === 'string' &&
      quote.evmSwapRouterCalldata.length > 2
  }
}

const assets = selectedAssets()
const requestedRoutes = new Set(
  (process.env.ARX_MAYAN_ROUTE_MATRIX_CASES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
)
const routes: readonly MatrixRoute[] = assets.flatMap((source) =>
  assets.flatMap((destination) =>
    source.networkId === destination.networkId ? [] : [{ source, destination }]
  )
).filter(
  (route) =>
    requestedRoutes.size === 0 ||
    requestedRoutes.has(`${route.source.optionId}->${route.destination.optionId}`)
)

describe.skipIf(process.env.ARX_MAYAN_ROUTE_MATRIX_LIVE !== '1')(
  'Mayan native and stable production quote-wire matrix',
  () => {
    it('probes every cross-network native and USDT or canonical-stable pair', async () => {
      const transport = createLiveProxyTransport()
      const solanaConnection = createSolanaConnection(transport, 'solana')
      const failures: MatrixFailure[] = []
      const unavailable: MatrixUnavailable[] = []
      const available: Array<{
        readonly providerId: 'mayan-swift' | 'mayan-mctp'
        readonly pair: string
        readonly protocol: string
      }> = []
      let attempted = 0

      for (const route of routes) {
        const policies = [
          ...(route.source.networkId === 'sui-mainnet' ? [] : [SWIFT_POLICY]),
          MCTP_POLICY
        ]
        await Promise.all(
          policies.map(async (policy) => {
            attempted += 1
            const pair = `${route.source.optionId}->${route.destination.optionId}`
            const amountInAtomic = parseDecimalUnits(
              routeAmount(route.source),
              route.source.decimals
            )
            const expectedReferrerBasisPoints =
              policy.providerId === 'mayan-mctp' &&
              isMayanAutomaticEvmNetworkId(route.source.networkId)
                ? await mayanEvmReferrerBasisPoints(
                    policy,
                    route.destination,
                    solanaConnection
                  )
                : ARX_SWAP_FEE_BASIS_POINTS
            const memoHex =
              policy.providerId === 'mayan-swift'
                ? `0x${randomBytes(16).toString('hex')}`
                : undefined
            const { url, body } = generateFetchQuoteUrlAndBody(
              {
                amountIn64: amountInAtomic.toString(),
                fromToken: route.source.quoteToken,
                fromChain: route.source.chainName,
                toToken: route.destination.quoteToken,
                toChain: route.destination.chainName,
                slippageBps: 'auto',
                gasDrop: 0,
                referrerBps: expectedReferrerBasisPoints,
                destinationAddress: destinationAddress(route.destination)
              },
              {
                ...mayanQuoteOptions(policy),
                ...(memoHex ? { memoHex } : {})
              }
            )
            if (
              url !== MAYAN_PRICE_API ||
              !mayanQuoteWireIsExact(
                body,
                policy,
                expectedReferrerBasisPoints
              )
            ) {
              failures.push({
                providerId: policy.providerId,
                pair,
                error: 'Generated quote wire differs from the production policy'
              })
              return
            }
            try {
              const response = await transport.fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body,
                redirect: 'error',
                signal: AbortSignal.timeout(15_000)
              })
              const responseBody: unknown = await response.json()
              if (!response.ok) {
                const reason = mayanFailureMessage(
                  responseBody,
                  route.source.symbol
                )
                if (reason) {
                  unavailable.push({
                    providerId: policy.providerId,
                    pair,
                    reason
                  })
                } else {
                  failures.push({
                    providerId: policy.providerId,
                    pair,
                    error: `HTTP ${response.status}`
                  })
                }
                return
              }
              const validationErrors: string[] = []
              const diagnostics: Record<string, unknown>[] = []
              const valid = parseMayanAutomaticQuoteEnvelope(responseBody)
                .flatMap((candidate) => {
                  try {
                    return [
                      validateMayanAutomaticQuote(
                        candidate,
                        policy,
                        route.source,
                        route.destination,
                        amountInAtomic,
                        memoHex,
                        expectedReferrerBasisPoints
                      )
                    ]
                  } catch (error) {
                    validationErrors.push(
                      error instanceof Error ? error.message : String(error)
                    )
                    diagnostics.push(quoteDiagnostic(candidate, memoHex))
                    return []
                  }
                })
              if (valid.length === 0) {
                if (validationErrors.length === 0) {
                  unavailable.push({
                    providerId: policy.providerId,
                    pair,
                    reason: 'Provider returned no matching route'
                  })
                } else {
                  failures.push({
                    providerId: policy.providerId,
                    pair,
                    error: [...new Set(validationErrors)].join(' | '),
                    diagnostics
                  })
                }
                return
              }
              for (const quote of valid) {
                available.push({
                  providerId: policy.providerId,
                  pair,
                  protocol: quote.type
                })
              }
            } catch (error) {
              failures.push({
                providerId: policy.providerId,
                pair,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          })
        )
      }

      const report = {
        generatedAt: new Date().toISOString(),
        assetCount: assets.length,
        routeCount: routes.length,
        attempted,
        available,
        unavailable,
        failures
      }
      await mkdir(join(process.cwd(), '.tmp'), { recursive: true })
      await writeFile(
        join(process.cwd(), '.tmp', 'mayan-route-matrix-live.json'),
        `${JSON.stringify(report, null, 2)}\n`,
        'utf8'
      )
      console.info(
        JSON.stringify({
          routeCount: routes.length,
          attempted: report.attempted,
          available: available.length,
          unavailable: unavailable.length,
          failures
        })
      )
      expect(failures).toEqual([])
      expect(available.length).toBeGreaterThan(0)
    }, 1_800_000)
  }
)
