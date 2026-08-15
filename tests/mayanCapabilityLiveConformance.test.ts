import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'
import { generateFetchQuoteUrlAndBody } from '@mayanfinance/swap-sdk'

import type {
  SwapAssetOptionId,
  WalletPublicProfile
} from '../src/shared/wallet'
import {
  MAYAN_AUTOMATIC_ASSETS,
  getMayanAutomaticAsset
} from '../src/main/swap/mayanAutomaticConfig'
import {
  createMayanAutomaticEvmRouteAdapters,
  validateMayanAutomaticQuote,
  type MayanAutomaticRoutePolicy
} from '../src/main/swap/mayanAutomaticEvmRouteAdapter'
import { createMayanAutomaticSolanaRouteAdapters } from '../src/main/swap/mayanAutomaticSolanaRouteAdapter'
import { EvmTransactionCoordinator } from '../src/main/wallet/evmTransactionCoordinator'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

interface LiveMayanRoute {
  readonly from: SwapAssetOptionId
  readonly to: SwapAssetOptionId
  readonly amountIn64: string
}

const EVM_DESTINATION = '0x000000000000000000000000000000000000dEaD'
const SOLANA_DESTINATION = '11111111111111111111111111111111'
const SUI_DESTINATION = `0x${'11'.repeat(32)}`
const swiftPolicy: MayanAutomaticRoutePolicy = {
  providerId: 'mayan-swift',
  quoteTypes: ['SWIFT'],
  sourceAsset: () => true
}

const representativeRoutes: readonly LiveMayanRoute[] = [
  { from: 'eth-ethereum', to: 'bnb-bsc', amountIn64: '20000000000000000' },
  { from: 'bnb-bsc', to: 'eth-ethereum', amountIn64: '1000000000000000000' },
  { from: 'eth-base', to: 'eth-ethereum', amountIn64: '20000000000000000' },
  { from: 'eth-ethereum', to: 'eth-base', amountIn64: '20000000000000000' },
  { from: 'eth-arbitrum', to: 'eth-ethereum', amountIn64: '20000000000000000' },
  { from: 'eth-ethereum', to: 'eth-arbitrum', amountIn64: '20000000000000000' },
  { from: 'pol-polygon', to: 'eth-ethereum', amountIn64: '20000000000000000000' },
  { from: 'eth-ethereum', to: 'pol-polygon', amountIn64: '20000000000000000' },
  { from: 'avax-avalanche', to: 'eth-ethereum', amountIn64: '1000000000000000000' },
  { from: 'eth-ethereum', to: 'avax-avalanche', amountIn64: '20000000000000000' },
  { from: 'eth-optimism', to: 'eth-ethereum', amountIn64: '20000000000000000' },
  { from: 'eth-ethereum', to: 'eth-optimism', amountIn64: '20000000000000000' },
  { from: 'hype-hyperevm', to: 'eth-ethereum', amountIn64: '1000000000000000000' },
  { from: 'eth-ethereum', to: 'hype-hyperevm', amountIn64: '20000000000000000' },
  { from: 'mon-monad', to: 'eth-ethereum', amountIn64: '100000000000000000000' },
  { from: 'eth-ethereum', to: 'mon-monad', amountIn64: '20000000000000000' },
  { from: 'sol-solana', to: 'eth-ethereum', amountIn64: '1000000000' },
  { from: 'eth-ethereum', to: 'sol-solana', amountIn64: '20000000000000000' },
  { from: 'sol-solana', to: 'bnb-bsc', amountIn64: '10000000000' },
  { from: 'bnb-bsc', to: 'sol-solana', amountIn64: '100000000000000000' },
  { from: 'sui-sui', to: 'eth-ethereum', amountIn64: '10000000000' }
]

function destinationAddress(optionId: SwapAssetOptionId): string {
  const asset = getMayanAutomaticAsset(optionId)
  if (!asset) throw new Error(`Missing Mayan asset ${optionId}`)
  if (asset.networkId === 'solana') return SOLANA_DESTINATION
  if (asset.networkId === 'sui-mainnet') return SUI_DESTINATION
  return EVM_DESTINATION
}

async function fetchQuotes(route: LiveMayanRoute): Promise<unknown[]> {
  const source = getMayanAutomaticAsset(route.from)
  const destination = getMayanAutomaticAsset(route.to)
  if (!source || !destination) {
    throw new Error(`Missing Mayan route assets ${route.from}->${route.to}`)
  }
  const { url, body } = generateFetchQuoteUrlAndBody(
    {
      amountIn64: route.amountIn64,
      fromToken: source.quoteToken,
      fromChain: source.chainName,
      toToken: destination.quoteToken,
      toChain: destination.chainName,
      slippageBps: 'auto',
      gasDrop: 0,
      referrerBps: 20,
      destinationAddress: destinationAddress(route.to)
    },
    {
      wormhole: false,
      swift: true,
      mctp: true,
      fastMctp: true,
      shuttle: false,
      gasless: false,
      onlyDirect: false,
      fullList: true,
      guaranteedOutput: true,
      monoChain: false
    }
  )
  const response = await createLiveProxyTransport().fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(20_000)
  })
  const value = (await response.json()) as {
    readonly quotes?: unknown[]
    readonly message?: string
    readonly msg?: string
  }
  if (!response.ok) {
    throw new Error(
      `${route.from}->${route.to}: ${value.message ?? value.msg ?? `HTTP ${response.status}`}`
    )
  }
  return value.quotes ?? []
}

describe.skipIf(process.env.ARX_MAYAN_CAPABILITY_LIVE !== '1')(
  'Mayan live chain capability registry',
  () => {
    it('returns the current source and destination chain matrix', async () => {
      const response = await createLiveProxyTransport().fetch(
        'https://sia.mayan.finance/v10/init',
        {
          redirect: 'error',
          credentials: 'omit',
          signal: AbortSignal.timeout(20_000)
        }
      )
      expect(response.ok).toBe(true)
      const value = (await response.json()) as Record<string, unknown>
      const chains = Array.isArray(value.chains)
        ? value.chains
        : Array.isArray(value.chainConfig)
          ? value.chainConfig
          : undefined
      expect(chains).toBeDefined()
      const active = chains!
        .filter((chain) => {
          const candidate = chain as Record<string, unknown>
          return candidate.originActive === true || candidate.destinationActive === true
        })
        .map((chain) => (chain as Record<string, unknown>).nameId)
      expect(active).toEqual(
        expect.arrayContaining([
          'solana',
          'ethereum',
          'monad',
          'bsc',
          'base',
          'arbitrum',
          'optimism',
          'polygon',
          'avalanche',
          'sui',
          'hyperevm'
        ])
      )
      const configuredChains = [
        ...new Set(MAYAN_AUTOMATIC_ASSETS.map((asset) => asset.chainName))
      ]
      expect(active).toEqual(expect.arrayContaining(configuredChains))
    }, 30_000)

    it('obtains a live Swift quote in both roles for every configured non-Sui chain', async () => {
      for (const route of representativeRoutes) {
        const quotes = await fetchQuotes(route)
        expect(
          quotes.length,
          `${route.from}->${route.to} returned no Mayan quote`
        ).toBeGreaterThan(0)
        if (route.from !== 'sui-sui' && route.to !== 'sui-sui') {
          expect(
            quotes.some(
              (quote) =>
                typeof quote === 'object' &&
                quote !== null &&
                Reflect.get(quote, 'type') === 'SWIFT'
            ),
            `${route.from}->${route.to} returned no Mayan Swift quote`
          ).toBe(true)
        }
      }
    }, 180_000)

    it('quotes the active Sui intersection in both directions', async () => {
      const routes: readonly LiveMayanRoute[] = [
        {
          from: 'sui-sui',
          to: 'eth-ethereum',
          amountIn64: '10000000000',
        },
        {
          from: 'eth-ethereum',
          to: 'sui-sui',
          amountIn64: '10000000000000000'
        }
      ]
      for (const route of routes) {
        const quotes = await fetchQuotes(route)
        expect(quotes.length).toBeGreaterThan(0)
        expect(
          quotes.some(
            (quote) =>
              typeof quote === 'object' &&
              quote !== null &&
              ['MCTP', 'FAST_MCTP'].includes(String(Reflect.get(quote, 'type')))
          ),
          `${route.from}->${route.to} returned no Mayan MCTP quote`
        ).toBe(true)
      }
    }, 60_000)

    it('parses executable Swift quotes for native Monad in both directions', async () => {
      const routes: readonly LiveMayanRoute[] = [
        {
          from: 'mon-monad',
          to: 'eth-ethereum',
          amountIn64: '250000000000000000000'
        },
        {
          from: 'eth-ethereum',
          to: 'mon-monad',
          amountIn64: '20000000000000000'
        }
      ]
      for (const route of routes) {
        const source = getMayanAutomaticAsset(route.from)!
        const destination = getMayanAutomaticAsset(route.to)!
        const swift = (await fetchQuotes(route)).find(
          (quote) =>
            typeof quote === 'object' &&
            quote !== null &&
            Reflect.get(quote, 'type') === 'SWIFT'
        )
        expect(swift, `${route.from}->${route.to} returned no Swift quote`).toBeDefined()
        expect(() =>
          validateMayanAutomaticQuote(
            swift,
            swiftPolicy,
            source,
            destination,
            BigInt(route.amountIn64)
          )
        ).not.toThrow()
      }
    }, 60_000)

    it('parses executable Swift quotes for native SOL and BNB in both directions', async () => {
      const routes: readonly LiveMayanRoute[] = [
        {
          from: 'sol-solana',
          to: 'bnb-bsc',
          amountIn64: '10000000000'
        },
        {
          from: 'bnb-bsc',
          to: 'sol-solana',
          amountIn64: '100000000000000000'
        }
      ]
      for (const route of routes) {
        const source = getMayanAutomaticAsset(route.from)!
        const destination = getMayanAutomaticAsset(route.to)!
        const swift = (await fetchQuotes(route)).find(
          (quote) =>
            typeof quote === 'object' &&
            quote !== null &&
            Reflect.get(quote, 'type') === 'SWIFT'
        )
        expect(swift, `${route.from}->${route.to} returned no Swift quote`).toBeDefined()
        expect(() =>
          validateMayanAutomaticQuote(
            swift,
            swiftPolicy,
            source,
            destination,
            BigInt(route.amountIn64)
          )
        ).not.toThrow()
      }
    }, 60_000)

    it('builds complete product quotes for Solana sources and BNB in both directions', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-mayan-sol-bnb-live-'))
      const transport = createLiveProxyTransport()
      const store = new PublicStateStore(join(directory, 'state.json'))
      const solanaAdapter = createMayanAutomaticSolanaRouteAdapters(
        transport,
        store
      ).find((candidate) => candidate.providerId === 'mayan-swift')!
      const evmAdapter = createMayanAutomaticEvmRouteAdapters(
        transport,
        store,
        new EvmTransactionCoordinator()
      ).find((candidate) => candidate.providerId === 'mayan-swift')!
      const profile = {
        id: '222222222222222222222222',
        evmAddress: EVM_DESTINATION,
        solanaAddress: SOLANA_DESTINATION
      } as WalletPublicProfile
      try {
        for (const [adapter, route] of [
          [
            solanaAdapter,
            { from: 'sol-solana', to: 'bnb-bsc', amount: '10' }
          ],
          [
            solanaAdapter,
            { from: 'usdt-solana', to: 'bnb-bsc', amount: '10' }
          ],
          [
            evmAdapter,
            { from: 'bnb-bsc', to: 'sol-solana', amount: '0.1' }
          ]
        ] as const) {
          const quote = await adapter.quote(profile, {
            fromAssetOptionId: route.from,
            toAssetOptionId: route.to,
            amount: route.amount,
            providerId: 'mayan-swift',
            slippage: { mode: 'auto', basisPoints: 50 }
          })
          expect(quote.providerId).toBe('mayan-swift')
          expect(quote.executionKind).toBe('cross-chain')
          expect(Number(quote.amountOut)).toBeGreaterThan(0)
          expect(Number(quote.amountOutMinimum)).toBeGreaterThan(0)
          expect(quote.preparedCommitment).toMatch(/^0x[a-f0-9]{64}$/u)
          expect(quote.estimatedDurationSeconds.minimum).toBeLessThanOrEqual(
            quote.estimatedDurationSeconds.maximum
          )
        }
      } finally {
        solanaAdapter.dispose()
        evmAdapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 120_000)

    it('builds complete Solana-source product quotes to Ethereum', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-mayan-sol-eth-live-'))
      const adapter = createMayanAutomaticSolanaRouteAdapters(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json'))
      ).find((candidate) => candidate.providerId === 'mayan-swift')!
      const profile = {
        id: '333333333333333333333333',
        evmAddress: EVM_DESTINATION,
        solanaAddress: SOLANA_DESTINATION
      } as WalletPublicProfile
      try {
        for (const route of [
          { from: 'sol-solana', amount: '1', amountIn64: '1000000000' },
          { from: 'usdt-solana', amount: '10', amountIn64: '10000000' },
          { from: 'usdc-solana', amount: '10', amountIn64: '10000000' }
        ] as const) {
          const source = getMayanAutomaticAsset(route.from)!
          const destination = getMayanAutomaticAsset('eth-ethereum')!
          const swift = (await fetchQuotes({
            from: route.from,
            to: 'eth-ethereum',
            amountIn64: route.amountIn64
          })).find(
            (quote) =>
              typeof quote === 'object' &&
              quote !== null &&
              Reflect.get(quote, 'type') === 'SWIFT'
          )
          expect(swift, `${route.from}->eth-ethereum returned no Swift quote`).toBeDefined()
          expect(() =>
            validateMayanAutomaticQuote(
              swift,
              swiftPolicy,
              source,
              destination,
              BigInt(route.amountIn64)
            )
          ).not.toThrow()
          const quote = await adapter.quote(profile, {
            fromAssetOptionId: route.from,
            toAssetOptionId: 'eth-ethereum',
            amount: route.amount,
            providerId: 'mayan-swift',
            slippage: { mode: 'auto', basisPoints: 50 }
          })
          expect(quote.providerId).toBe('mayan-swift')
          expect(quote.executionKind).toBe('cross-chain')
          expect(Number(quote.amountOut)).toBeGreaterThan(0)
          expect(Number(quote.amountOutMinimum)).toBeGreaterThan(0)
          expect(quote.preparedCommitment).toMatch(/^0x[a-f0-9]{64}$/u)
        }
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 120_000)

    it('builds complete product quotes for native Monad in both directions', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-mayan-monad-live-'))
      const adapter = createMayanAutomaticEvmRouteAdapters(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json')),
        new EvmTransactionCoordinator()
      ).find((candidate) => candidate.providerId === 'mayan-swift')!
      const profile = {
        id: '111111111111111111111111',
        evmAddress: EVM_DESTINATION
      } as WalletPublicProfile
      try {
        for (const route of [
          { from: 'mon-monad', to: 'eth-ethereum', amount: '250' },
          { from: 'eth-ethereum', to: 'mon-monad', amount: '0.02' }
        ] as const) {
          const quote = await adapter.quote(profile, {
            fromAssetOptionId: route.from,
            toAssetOptionId: route.to,
            amount: route.amount,
            providerId: 'mayan-swift',
            slippage: { mode: 'auto', basisPoints: 50 }
          })
          expect(quote.providerId).toBe('mayan-swift')
          expect(quote.executionKind).toBe('cross-chain')
          expect(Number(quote.amountOut)).toBeGreaterThan(0)
          expect(Number(quote.amountOutMinimum)).toBeGreaterThan(0)
          expect(quote.preparedCommitment).toMatch(/^0x[a-f0-9]{64}$/u)
          expect(quote.estimatedDurationSeconds.minimum).toBeLessThanOrEqual(
            quote.estimatedDurationSeconds.maximum
          )
        }
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 90_000)

    it('builds complete product quotes for the current wrapped-native and USDT0 Swift inputs', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-mayan-middle-live-'))
      const adapter = createMayanAutomaticEvmRouteAdapters(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json')),
        new EvmTransactionCoordinator()
      ).find((candidate) => candidate.providerId === 'mayan-swift')!
      const profile = {
        id: '444444444444444444444444',
        evmAddress:
          process.env.ARX_SWAP_AUDIT_EVM_ADDRESS ?? EVM_DESTINATION,
        solanaAddress:
          process.env.ARX_SWAP_AUDIT_SOLANA_ADDRESS ?? SOLANA_DESTINATION
      } as WalletPublicProfile
      try {
        for (const route of [
          {
            from: 'usdt-ethereum',
            to: 'eth-base',
            amount: '25',
            expectedFeeAsset: 'ETH'
          },
          {
            from: 'eth-optimism',
            to: 'bnb-bsc',
            amount: '0.05',
            expectedFeeAsset: 'USDT0'
          },
          {
            from: 'hype-hyperevm',
            to: 'usdt-ethereum',
            amount: '10',
            expectedFeeAsset: 'USDT0'
          },
          {
            from: 'mon-monad',
            to: 'usdt-arbitrum',
            amount: '250',
            expectedFeeAsset: 'USDT0'
          }
        ] as const) {
          const quote = await adapter.quote(profile, {
            fromAssetOptionId: route.from,
            toAssetOptionId: route.to,
            amount: route.amount,
            providerId: 'mayan-swift',
            slippage: { mode: 'auto', basisPoints: 50 }
          })
          expect(quote.providerId).toBe('mayan-swift')
          expect(quote.executionKind).toBe('cross-chain')
          expect(Number(quote.amountOut)).toBeGreaterThan(0)
          expect(Number(quote.amountOutMinimum)).toBeGreaterThan(0)
          expect(quote.preparedCommitment).toMatch(/^0x[a-f0-9]{64}$/u)
          expect(quote.arxFee?.basisPoints).toBe(20)
          expect(quote.arxFee?.assetSymbol).toBe(route.expectedFeeAsset)
        }
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 120_000)
  }
)
