import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  THORCHAIN_ASSETS,
  THORCHAIN_NODE_ENDPOINTS,
  getThorchainAsset,
  type ThorchainAsset,
  type ThorchainChain
} from '../src/main/swap/thorchainConfig'
import {
  ThorchainRuntime,
  TransportThorchainNodeClient
} from '../src/main/swap/thorchainRuntime'
import { ThorchainEvmRouteAdapter } from '../src/main/swap/thorchainEvmRouteAdapter'
import {
  reconcileFreshThresholdQuote,
  reconcileThorchainQuotes
} from '../src/main/swap/thorchainValidation'
import { EvmTransactionCoordinator } from '../src/main/wallet/evmTransactionCoordinator'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { deriveEvmAddress } from '../src/main/wallet/derivation'
import type { SwapWalletAccess } from '../src/main/swap/swapWalletAccess'
import * as evmCrossChainTransactions from '../src/main/swap/crossChainEvmTransactions'
import type { WalletPublicProfile } from '../src/shared/wallet'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  arxThorMayaAffiliateBasisPoints
} from '../src/shared/arxFees'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

interface LiveRoute {
  readonly sourceOptionId: Parameters<typeof getThorchainAsset>[0]
  readonly destinationOptionId: Parameters<typeof getThorchainAsset>[0]
  readonly amountThorAtomic: bigint
}

const routes: readonly LiveRoute[] = [
  { sourceOptionId: 'btc-bitcoin', destinationOptionId: 'bch-bitcoin-cash', amountThorAtomic: 1_000_000n },
  // Exact packaged-UI regression: quote a full BTC into DOGE. THORChain's
  // /1/0 memo delegates large-trade splitting to automatic streaming, so this
  // must not be rejected by an ARX-invented fixed pool-share threshold.
  { sourceOptionId: 'btc-bitcoin', destinationOptionId: 'doge-dogecoin', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'btc-bitcoin', destinationOptionId: 'eth-ethereum', amountThorAtomic: 1_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'btc-bitcoin', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'bch-bitcoin-cash', destinationOptionId: 'eth-ethereum', amountThorAtomic: 10_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'bch-bitcoin-cash', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'doge-dogecoin', destinationOptionId: 'eth-ethereum', amountThorAtomic: 10_000_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'doge-dogecoin', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'ltc-litecoin', destinationOptionId: 'eth-ethereum', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'ltc-litecoin', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'trx-tron', destinationOptionId: 'eth-ethereum', amountThorAtomic: 50_000_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'trx-tron', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'usdt-tron', destinationOptionId: 'eth-ethereum', amountThorAtomic: 10_000_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'usdt-tron', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'xrp-xrp', destinationOptionId: 'eth-ethereum', amountThorAtomic: 50_000_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'xrp-xrp', amountThorAtomic: 100_000_000n },
  { sourceOptionId: 'avax-avalanche', destinationOptionId: 'eth-ethereum', amountThorAtomic: 1_000_000_000n },
  // Exact packaged-UI regression: 100 AVAX currently reports only a six-second
  // protocol delay. The UI floor must not invert the duration range.
  { sourceOptionId: 'avax-avalanche', destinationOptionId: 'eth-ethereum', amountThorAtomic: 10_000_000_000n },
  { sourceOptionId: 'eth-ethereum', destinationOptionId: 'avax-avalanche', amountThorAtomic: 100_000_000n }
]

function liveAddressForChain(chain: ThorchainChain): string {
  if (chain === 'MAYA') return ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
  if (chain === 'THOR') return ARX_PUBLIC_TREASURY_ADDRESSES.thorchain
  const variable = `ARX_THORCHAIN_${chain}_ADDRESS`
  const value = process.env[variable]?.trim()
  if (!value) {
    throw new Error(` is required for the live THORChain matrix`)
  }
  return value
}

function matrixAmount(asset: ThorchainAsset): bigint {
  if (asset.chain === 'THOR') return 10_000_000_000n
  if (asset.chain === 'BTC') return 10_000_000n
  if (asset.chain === 'BCH') return 100_000_000n
  if (asset.chain === 'DOGE') return 100_000_000_000n
  if (asset.chain === 'LTC') return 100_000_000n
  if (asset.chain === 'TRON' && asset.symbol === 'TRX') {
    return 50_000_000_000n
  }
  if (asset.chain === 'XRP') return 50_000_000_000n
  if (asset.symbol === 'USDT') return 10_000_000_000n
  if (asset.chain === 'AVAX') return 1_000_000_000n
  if (asset.chain === 'BSC') return 10_000_000_000n
  if (asset.chain === 'SOL') return 1_000_000_000n
  return 100_000_000n
}

function asset(optionId: LiveRoute['sourceOptionId']): ThorchainAsset {
  const configured = getThorchainAsset(optionId)
  if (!configured) throw new Error(`Missing THORChain test asset ${optionId}`)
  return configured
}

describe.skipIf(process.env.ARX_THORCHAIN_LIVE !== '1')(
  'THORChain mainnet read-only conformance',
  () => {
    let runtime: ThorchainRuntime
    let inbound: Map<ThorchainChain, string>
    let availablePoolAssets: Set<string>

    beforeAll(async () => {
      const transport = createLiveProxyTransport()
      const client = new TransportThorchainNodeClient(
        THORCHAIN_NODE_ENDPOINTS[0],
        transport
      )
      inbound = new Map<ThorchainChain, string>()
      const [inboundAddresses, pools] = await Promise.all([
        client.getInboundAddresses(),
        client.getPools()
      ])
      for (const entry of inboundAddresses) {
        if (entry.chain && entry.address && !entry.halted && !entry.chain_trading_paused) {
          inbound.set(entry.chain.toUpperCase() as ThorchainChain, entry.address)
        }
      }
      availablePoolAssets = new Set(
        pools
          .filter((pool) => pool.status.toLowerCase() === 'available')
          .map((pool) => pool.asset.toUpperCase())
      )
      runtime = new ThorchainRuntime(undefined, transport)
    })

    it.each(routes)(
      'quotes and reconciles $sourceOptionId -> $destinationOptionId',
      async (route) => {
        const source = asset(route.sourceOptionId)
        const destination = asset(route.destinationOptionId)
        const sourceAddress = liveAddressForChain(source.chain)
        const destinationAddress = liveAddressForChain(destination.chain)
        expect(inbound.get(source.chain), `${source.chain} live inbound address`).toBeTruthy()
        expect(inbound.get(destination.chain), `${destination.chain} live inbound address`).toBeTruthy()
        const snapshots = await runtime.quote({
          sourceAsset: source,
          destinationAsset: destination,
          amountThorAtomic: route.amountThorAtomic,
          destinationAddress,
          ...(source.sourceKind === 'bitcoin' || source.sourceKind === 'utxo-product' || source.sourceKind === 'zcash'
            ? {}
            : { refundAddress: sourceAddress }),
          liquidityToleranceBasisPoints: 50
        })
        let reconciled
        try {
          reconciled = reconcileThorchainQuotes({
            snapshots,
            sourceAsset: source,
            destinationAsset: destination,
            amountThorAtomic: route.amountThorAtomic,
            destinationAddress,
            refundAddress: sourceAddress,
            affiliateBasisPoints: arxThorMayaAffiliateBasisPoints(
              source.sourceKind
            )
          })
        } catch (error) {
          throw new Error(
            `${source.optionId}->${destination.optionId}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
          )
        }
        expect(
          reconciled.expectedOutAtomic,
          `${source.optionId}->${destination.optionId}`
        ).toBeGreaterThan(0n)
        expect(reconciled.arxFee === undefined).toBe(
          source.sourceKind === 'bitcoin' || source.sourceKind === 'utxo-product'
        )
      },
      180_000
    )

    it('builds the exact packaged 100 AVAX to ETH product quote', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-thor-avax-live-'))
      const adapter = new ThorchainEvmRouteAdapter(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json')),
        new EvmTransactionCoordinator(),
        runtime
      )
      try {
        const quote = await adapter.quote(
          {
            id: '111111111111111111111111',
            evmAddress: liveAddressForChain('AVAX')
          } as WalletPublicProfile,
          {
            fromAssetOptionId: 'avax-avalanche',
            toAssetOptionId: 'eth-ethereum',
            amount: '100',
            providerId: 'thorchain',
            slippage: { mode: 'auto', basisPoints: 50 }
          }
        )
        expect(quote.providerId).toBe('thorchain')
        expect(quote.executionKind).toBe('cross-chain')
        expect(Number(quote.amountOut)).toBeGreaterThan(0)
        expect(quote.estimatedDurationSeconds.minimum).toBeLessThanOrEqual(
          quote.estimatedDurationSeconds.maximum
        )
        expect(quote.preparedCommitment).toMatch(/^0x[a-f0-9]{64}$/u)
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 90_000)

    it('revalidates the BSC USDT to BTC product route up to the signing boundary', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-thor-bsc-live-'))
      const seed = Buffer.alloc(64, 42)
      const profile = {
        id: '222222222222222222222222',
        evmAddress: deriveEvmAddress(seed)
      } as WalletPublicProfile
      const stop = new Error('Read-only test reached the signing boundary')
      const sign = vi.spyOn(evmCrossChainTransactions, 'signEvmCrossChainBatch')
        .mockRejectedValue(stop)
      const submit = vi.spyOn(evmCrossChainTransactions, 'submitSignedEvmCrossChainOperation')
        .mockRejectedValue(new Error('Read-only test must never submit'))
      const revalidate = vi.spyOn(runtime, 'inboundAddresses')
      const store = new PublicStateStore(join(directory, 'state.json'))
      const persist = vi.spyOn(store, 'upsertCrossChainOperation')
      const adapter = new ThorchainEvmRouteAdapter(
        createLiveProxyTransport(), store, new EvmTransactionCoordinator(), runtime,
        { thorchainAddress: async () => liveAddressForChain('BTC') } as unknown as SwapWalletAccess
      )
      try {
        const quote = await adapter.quote(profile, {
          fromAssetOptionId: 'usdt-bsc', toAssetOptionId: 'btc-bitcoin', amount: '10',
          providerId: 'thorchain', slippage: { mode: 'auto', basisPoints: 50 }
        })
        expect(Number(quote.amountOut)).toBeGreaterThan(0)
        expect(quote.preparedCommitment).toMatch(/^0x[a-f0-9]{64}$/u)
        await expect(adapter.execute(profile, Buffer.from(seed), quote.id)).rejects.toThrow(stop)
        expect(revalidate).toHaveBeenCalledWith('BSC')
        // The ordinary RPC fallback can retry our deliberate pre-sign stop.
        expect(sign).toHaveBeenCalled()
        expect(revalidate.mock.calls.every(([chain]) => chain === 'BSC')).toBe(true)
        expect(submit).not.toHaveBeenCalled()
        expect(persist).not.toHaveBeenCalled()
      } finally {
        seed.fill(0)
        adapter.dispose()
        vi.restoreAllMocks()
        await rm(directory, { recursive: true, force: true })
      }
    }, 180_000)

    it('quotes every currently available native and USDT route', async () => {
      const assets = THORCHAIN_ASSETS.filter(
        (candidate) =>
          (candidate.native || candidate.symbol === 'USDT') &&
          (candidate.protocolSettlement ||
            (inbound.has(candidate.chain) &&
              availablePoolAssets.has(candidate.poolAsset.toUpperCase())))
      )
      let matrix = assets.flatMap((source) =>
        assets.flatMap((destination) =>
          source.networkId === destination.networkId
            ? []
            : [{ source, destination }]
        )
      )
      const requestedCases = new Set(
        (process.env.ARX_THORCHAIN_MATRIX_CASES ?? '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      )
      if (requestedCases.size > 0) {
        const knownCases = new Set(
          matrix.map(
            ({ source, destination }) =>
              `${source.optionId}->${destination.optionId}`
          )
        )
        const unknownCases = [...requestedCases].filter(
          (pair) => !knownCases.has(pair)
        )
        if (unknownCases.length > 0) {
          throw new Error(
            `Unknown THORChain matrix routes ${unknownCases.join(', ')}`
          )
        }
        matrix = matrix.filter(({ source, destination }) =>
          requestedCases.has(`${source.optionId}->${destination.optionId}`)
        )
      }
      const startAt = process.env.ARX_THORCHAIN_MATRIX_START_AT?.trim()
      if (startAt) {
        const startIndex = matrix.findIndex(
          ({ source, destination }) =>
            `${source.optionId}->${destination.optionId}` === startAt
        )
        if (startIndex < 0) {
          throw new Error(`Unknown THORChain matrix start route ${startAt}`)
        }
        matrix = matrix.slice(startIndex)
      }
      const requestDelayMs = Number(
        process.env.ARX_THORCHAIN_MATRIX_DELAY_MS ?? '0'
      )
      if (
        !Number.isSafeInteger(requestDelayMs) ||
        requestDelayMs < 0 ||
        requestDelayMs > 60_000
      ) {
        throw new Error('Invalid THORChain matrix request delay')
      }
      const failures: Array<{ readonly pair: string; readonly error: string }> = []
      let passed = 0
      let lastRequestStartedAt = 0
      for (const { source, destination } of matrix) {
        const sourceAddress = liveAddressForChain(source.chain)
        const destinationAddress = liveAddressForChain(destination.chain)
        try {
          const amountThorAtomic = matrixAmount(source)
          const readSnapshots = async () => {
            while (true) {
              const delayBeforeRequest = Math.max(
                0,
                requestDelayMs - (Date.now() - lastRequestStartedAt)
              )
              if (delayBeforeRequest > 0) {
                await new Promise((resolve) =>
                  setTimeout(resolve, delayBeforeRequest)
                )
              }
              try {
                lastRequestStartedAt = Date.now()
                return await runtime.quote({
                  sourceAsset: source,
                  destinationAsset: destination,
                  amountThorAtomic,
                  destinationAddress,
                  ...(source.sourceKind === 'bitcoin' ||
                  source.sourceKind === 'utxo-product' ||
                  source.sourceKind === 'zcash'
                    ? {}
                    : { refundAddress: sourceAddress }),
                  liquidityToleranceBasisPoints: 50
                })
              } catch (error) {
                const match =
                  /verifier returned 429 \(retry-after (\d+)\)/iu.exec(
                    error instanceof Error ? error.message : ''
                  )
                const retryAfterSeconds = match ? Number(match[1]) : 0
                if (
                  !Number.isSafeInteger(retryAfterSeconds) ||
                  retryAfterSeconds < 1 ||
                  retryAfterSeconds > 900
                ) {
                  throw error
                }
                console.info(
                  JSON.stringify({
                    providerId: 'thorchain',
                    event: 'rate-limit-cooldown',
                    retryAfterSeconds
                  })
                )
                await new Promise((resolve) =>
                  setTimeout(resolve, (retryAfterSeconds + 1) * 1_000)
                )
              }
            }
          }
          const quote = await reconcileFreshThresholdQuote({
            readSnapshots,
            reconcile: (snapshots) =>
              reconcileThorchainQuotes({
                snapshots,
                sourceAsset: source,
                destinationAsset: destination,
                amountThorAtomic,
                destinationAddress,
                refundAddress: sourceAddress,
                affiliateBasisPoints: arxThorMayaAffiliateBasisPoints(
                  source.sourceKind
                )
              })
          })
          expect(quote.expectedOutAtomic).toBeGreaterThan(0n)
          expect(quote.minimumOutAtomic).toBeGreaterThan(0n)
          await runtime.inboundAddresses(source.chain)
          passed += 1
        } catch (error) {
          failures.push({
            pair: `${source.optionId}->${destination.optionId}`,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
      console.info(
        JSON.stringify({
          providerId: 'thorchain',
          attempted: matrix.length,
          passed,
          failures
        })
      )
      expect(failures).toEqual([])
    }, 1_800_000)
  }
)
