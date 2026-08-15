import type { TLSSocket } from 'node:tls'

import { describe, expect, it } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import { resolveMayachainAsset } from '../src/main/swap/mayachainConfig'
import { MayachainRuntime } from '../src/main/swap/mayachainRuntime'
import {
  getThorchainAsset,
  getThorchainEvmAsset
} from '../src/main/swap/thorchainConfig'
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
  }
)
