import type { TLSSocket } from 'node:tls'

import { describe, expect, it } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import { resolveMayachainAsset } from '../src/main/swap/mayachainConfig'
import { MayachainRuntime } from '../src/main/swap/mayachainRuntime'
import {
  getThorchainAsset,
  getThorchainEvmAsset
} from '../src/main/swap/thorchainConfig'
import { reconcileThorchainQuotes } from '../src/main/swap/thorchainValidation'
import { reconcileMayachainQuotes } from '../src/main/swap/mayachainValidation'
import { ThorchainRuntime } from '../src/main/swap/thorchainRuntime'

const EVM_ADDRESS = '0x000000000000000000000000000000000000dEaD'
const BTC_ADDRESS =
  '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'
const ZEC_SHIELDED_ADDRESS =
  'zs1mrhc9y7jdh5r9ece8u5khgvj9kg0zgkxzdduyv0whkg7lkcrkx5xqem3e48avjq9wn2rukydkwn'

const directReadOnlyTransport: NetworkTransport = {
  fetch: (input, init) => fetch(input, init),
  getEthersUrl: async () => {
    throw new Error('The threshold-minimum live gate does not use EVM RPC')
  },
  connectTls: async (): Promise<TLSSocket> => {
    throw new Error('The threshold-minimum live gate does not open raw sockets')
  }
}

describe.skipIf(process.env.ARX_THRESHOLD_MINIMUM_LIVE !== '1')(
  'threshold-swap mainnet minimum discovery',
  () => {
    it('normalizes the live MayaChain ZEC to ETH dust rejection', async () => {
      const runtime = new MayachainRuntime(undefined, directReadOnlyTransport)
      await expect(
        runtime.quote({
          sourceAsset: resolveMayachainAsset('zec-zcash')!,
          destinationAsset: resolveMayachainAsset('eth-ethereum')!,
          amountThorAtomic: 1_000n,
          destinationAddress: EVM_ADDRESS,
          refundAddress: ZEC_SHIELDED_ADDRESS,
          sourceAddress: ZEC_SHIELDED_ADDRESS,
          liquidityToleranceBasisPoints: 50
        })
      ).rejects.toThrow(
        /^MayaChain input is below the safe refundable minimum of 0\.[0-9]+ ZEC$/u
      )
    }, 60_000)

    it('normalizes the live THORChain ETH to BTC minimum rejection', async () => {
      const runtime = new ThorchainRuntime(
        undefined,
        directReadOnlyTransport
      )
      await expect(
        runtime.quote({
          sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
          destinationAsset: getThorchainAsset('btc-bitcoin')!,
          amountThorAtomic: 1_000n,
          destinationAddress: BTC_ADDRESS,
          refundAddress: EVM_ADDRESS,
          liquidityToleranceBasisPoints: 50
        })
      ).rejects.toThrow(
        /^THORChain input is below the safe refundable minimum of 0\.[0-9]+ ETH$/u
      )
    }, 30_000)
    it('quotes small transparent THORChain ZEC to BTC with a bounded fee-free memo', async () => {
      const runtime = new ThorchainRuntime(undefined, directReadOnlyTransport)
      const input = {
        sourceAsset: getThorchainAsset('zec-unshielded-zcash')!,
        destinationAsset: getThorchainAsset('btc-bitcoin')!,
        amountThorAtomic: 500_000n, destinationAddress: BTC_ADDRESS,
        liquidityToleranceBasisPoints: 50
      }
      const result = reconcileThorchainQuotes({ ...input,
        snapshots: await runtime.quote(input),
        refundAddress: 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs' })
      expect(result.arxFee).toBeUndefined()
      expect(result.affiliateFeeThorAtomic).toBe(0n)
      expect(Buffer.byteLength(result.memo)).toBeLessThanOrEqual(80)
      expect(result.expectedOutAtomic).toBeGreaterThan(0n)
    }, 60_000)

    it('quotes a small shielded Maya ZEC to BTC amount below the affiliate recommendation', async () => {
      const runtime = new MayachainRuntime(undefined, directReadOnlyTransport)
      const input = {
        sourceAsset: resolveMayachainAsset('zec-zcash')!,
        destinationAsset: resolveMayachainAsset('btc-bitcoin')!,
        amountThorAtomic: 750_000n, destinationAddress: BTC_ADDRESS,
        refundAddress: ZEC_SHIELDED_ADDRESS, sourceAddress: ZEC_SHIELDED_ADDRESS,
        liquidityToleranceBasisPoints: 50
      }
      const result = reconcileMayachainQuotes({ ...input, snapshots: await runtime.quote(input) })
      expect(result.arxFee).toBeUndefined()
      expect(result.affiliateFeeThorAtomic).toBe(0n)
      expect(result.expectedOutAtomic).toBeGreaterThan(0n)
    }, 60_000)

    it('quotes BTC into the transparent THORChain ZEC destination', async () => {
      const runtime = new ThorchainRuntime(undefined, directReadOnlyTransport)
      const input = {
        sourceAsset: getThorchainAsset('btc-bitcoin')!,
        destinationAsset: getThorchainAsset('zec-unshielded-zcash')!,
        amountThorAtomic: 1_000_000n,
        destinationAddress: 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs',
        liquidityToleranceBasisPoints: 50
      }
      const result = reconcileThorchainQuotes({ ...input, snapshots: await runtime.quote(input), refundAddress: BTC_ADDRESS })
      expect(result.arxFee).toBeUndefined()
      expect(result.expectedOutAtomic).toBeGreaterThan(0n)
      expect(Buffer.byteLength(result.memo)).toBeLessThanOrEqual(80)
    }, 60_000)

  }
)
