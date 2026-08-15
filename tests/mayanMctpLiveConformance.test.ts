import {
  generateFetchQuoteUrlAndBody,
  type QuoteType
} from '@mayanfinance/swap-sdk'
import { describe, expect, it } from 'vitest'

import {
  buildMayanEvmSourcePayload,
  mayanProviderFeeBps,
  mayanQuoteOptions,
  parseMayanAutomaticQuoteEnvelope,
  validateMayanAutomaticQuote,
  type MayanAutomaticRoutePolicy
} from '../src/main/swap/mayanAutomaticEvmRouteAdapter'
import { getMayanAutomaticAsset } from '../src/main/swap/mayanAutomaticConfig'
import { MAYAN_PRICE_API } from '../src/main/swap/mayanSwiftConfig'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

const policy: MayanAutomaticRoutePolicy = {
  providerId: 'mayan-mctp',
  quoteTypes: ['MCTP', 'FAST_MCTP'] as readonly QuoteType[],
  sourceAsset: (asset) =>
    asset.networkId !== 'solana' &&
    asset.symbol === 'USDC' &&
    asset.canonicality === 'issuer-native'
}

describe.skipIf(process.env.ARX_MAYAN_MCTP_LIVE !== '1')(
  'Mayan MCTP mainnet read-only conformance',
  () => {
    it('quotes, validates, and locally builds the fee-free Base USDC to Solana fallback', async () => {
      const transport = createLiveProxyTransport()
      const source = getMayanAutomaticAsset('usdc-base')!
      const destination = getMayanAutomaticAsset('usdc-solana')!
      const amountInAtomic = 100_000_000n
      const sourceAddress = '0x000000000000000000000000000000000000dEaD'
      const destinationAddress =
        '11111111111111111111111111111111'
      const { url, body } = generateFetchQuoteUrlAndBody(
        {
          amountIn64: amountInAtomic.toString(),
          fromToken: source.quoteToken,
          fromChain: source.chainName,
          toToken: destination.quoteToken,
          toChain: destination.chainName,
          slippageBps: 'auto',
          gasDrop: 0,
          referrerBps: 0,
          destinationAddress
        },
        mayanQuoteOptions(policy)
      )
      expect(url).toBe(MAYAN_PRICE_API)
      const response = await transport.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(15_000)
      })
      expect(response.status).toBe(201)
      const envelope: unknown = await response.json()
      const failures: string[] = []
      const candidates = parseMayanAutomaticQuoteEnvelope(envelope).flatMap(
        (candidate) => {
          try {
            return [
              validateMayanAutomaticQuote(
                candidate,
                policy,
                source,
                destination,
                amountInAtomic,
                undefined,
                0
              )
            ]
          } catch (error) {
            const value = candidate as Record<string, unknown>
            failures.push(
              `${error instanceof Error ? error.message : String(error)} ` +
                JSON.stringify({
                  type: value.type,
                  minAmountOut: value.minAmountOut,
                  minReceivedBaseUnits: value.minReceivedBaseUnits,
                  expectedAmountOutBaseUnits: value.expectedAmountOutBaseUnits,
                  toToken: value.toToken
                })
            )
            return []
          }
        }
      )
      expect(candidates.map((quote) => quote.type), failures.join(' | ')).toEqual(
        expect.arrayContaining(['MCTP', 'FAST_MCTP'])
      )
      const payload = await buildMayanEvmSourcePayload(
        candidates[0],
        source,
        sourceAddress,
        destinationAddress
      )
      expect(payload.to).toMatch(/^0x[a-fA-F0-9]{40}$/u)
      expect(payload.data).toMatch(/^0x(?:[a-fA-F0-9]{2})+$/u)
    }, 30_000)

    it('quotes BNB to Ethereum without fabricating an 18% provider fee', async () => {
      const transport = createLiveProxyTransport()
      const swiftPolicy: MayanAutomaticRoutePolicy = {
        providerId: 'mayan-swift',
        quoteTypes: ['SWIFT'] as readonly QuoteType[],
        sourceAsset: (asset) => asset.networkId !== 'solana'
      }
      const source = getMayanAutomaticAsset('bnb-bsc')!
      const destination = getMayanAutomaticAsset('eth-ethereum')!
      const amountInAtomic = 10_000_000_000_000_000_000n
      const destinationAddress = '0x000000000000000000000000000000000000dEaD'
      const { url, body } = generateFetchQuoteUrlAndBody(
        {
          amountIn64: amountInAtomic.toString(),
          fromToken: source.quoteToken,
          fromChain: source.chainName,
          toToken: destination.quoteToken,
          toChain: destination.chainName,
          slippageBps: 'auto',
          gasDrop: 0,
          referrerBps: 20,
          destinationAddress
        },
        mayanQuoteOptions(swiftPolicy)
      )
      const response = await transport.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(15_000)
      })
      expect(response.status).toBe(201)
      const failures: string[] = []
      const quote = parseMayanAutomaticQuoteEnvelope(await response.json())
        .flatMap((candidate) => {
          try {
            return [
              validateMayanAutomaticQuote(
                candidate,
                swiftPolicy,
                source,
                destination,
                amountInAtomic
              )
            ]
          } catch (error) {
            const value = candidate as Record<string, unknown>
            failures.push(
              `${error instanceof Error ? error.message : String(error)} ` +
                JSON.stringify({
                  type: value.type,
                  minAmountOut: value.minAmountOut,
                  minReceivedBaseUnits: value.minReceivedBaseUnits,
                  expectedAmountOutBaseUnits: value.expectedAmountOutBaseUnits,
                  toToken: value.toToken
                })
            )
            return []
          }
        })
        .find((candidate) => candidate.type === 'SWIFT')
      expect(quote, failures.join(' | ')).toBeTruthy()
      expect(
        mayanProviderFeeBps(quote!, amountInAtomic, source.decimals)
      ).toBe(quote!.protocolBps ?? 0)
      expect(mayanProviderFeeBps(quote!, amountInAtomic, source.decimals)).toBeLessThan(100)
      const payload = await buildMayanEvmSourcePayload(
        quote!,
        source,
        '0x000000000000000000000000000000000000dEaD',
        destinationAddress
      )
      expect(payload.to).toMatch(/^0x[a-fA-F0-9]{40}$/u)
    }, 30_000)

  }
)
