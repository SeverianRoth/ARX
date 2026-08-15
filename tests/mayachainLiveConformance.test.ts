import { beforeAll, describe, expect, it } from 'vitest'

import {
  MAYACHAIN_BUILTIN_ASSETS,
  type MayachainAsset
} from '../src/main/swap/mayachainConfig'
import { MayachainRuntime } from '../src/main/swap/mayachainRuntime'
import { reconcileMayachainQuotes } from '../src/main/swap/mayachainValidation'
import { reconcileFreshThresholdQuote } from '../src/main/swap/thorchainValidation'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  arxThorMayaAffiliateBasisPoints
} from '../src/shared/arxFees'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

const EVM_ADDRESS = '0x000000000000000000000000000000000000dEaD'
const BTC_ADDRESS =
  '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'
const MAYA_ADDRESS = ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
// Mainnet Sapling receiver encoded from the public Zcash UA test vector in
// zingo-memo. Current MAYANodes reject the equivalent valid Unified Address,
// so live conformance exercises the shortest native shielded receiver they
// actually accept instead of falling back to a transparent payout.
const ZEC_SHIELDED_ADDRESS =
  'zs1mrhc9y7jdh5r9ece8u5khgvj9kg0zgkxzdduyv0whkg7lkcrkx5xqem3e48avjq9wn2rukydkwn'

function amountFor(asset: MayachainAsset): bigint {
  if (asset.chain === 'BTC') return 10_000_000n
  // Live MAYANodes currently require at least 200 CACAO for a safely
  // refundable source quote; keep conformance comfortably above that dynamic
  // threshold without signing or funding anything.
  if (asset.chain === 'MAYA') return 10_000_000_000_000n
  if (asset.chain === 'ZEC') return 1_000_000_000n
  if (['USDC', 'USDT'].includes(asset.symbol)) return 10_000_000_000n
  return 100_000_000n
}

describe.skipIf(process.env.ARX_MAYACHAIN_LIVE !== '1')(
  'MayaChain mainnet read-only conformance',
  () => {
    let runtime: MayachainRuntime

    beforeAll(async () => {
      runtime = new MayachainRuntime(undefined, createLiveProxyTransport())
      await runtime.zcashDepositConfiguration()
    })

    const routes = MAYACHAIN_BUILTIN_ASSETS.flatMap((source) =>
      MAYACHAIN_BUILTIN_ASSETS.flatMap((destination) =>
        source.networkId === destination.networkId ||
        (source.chain === 'BTC' && destination.chain === 'ZEC')
          ? []
          : [{ source, destination }]
      )
    )

    it.each(routes)(
      'quotes and reconciles $source.optionId -> $destination.optionId through both nodes',
      async ({ source, destination }) => {
        const destinationAddress =
          destination.chain === 'BTC'
            ? BTC_ADDRESS
            : destination.chain === 'MAYA'
              ? MAYA_ADDRESS
            : destination.chain === 'ZEC'
              ? ZEC_SHIELDED_ADDRESS
              : EVM_ADDRESS
        const refundAddress =
          source.chain === 'BTC'
            ? BTC_ADDRESS
            : source.chain === 'MAYA'
              ? MAYA_ADDRESS
            : source.chain === 'ZEC'
              ? ZEC_SHIELDED_ADDRESS
              : EVM_ADDRESS
        const amountThorAtomic = amountFor(source)
        const runtimeInput = {
          sourceAsset: source,
          destinationAsset: destination,
          amountThorAtomic,
          destinationAddress,
          ...(source.chain === 'BTC' ? {} : { refundAddress }),
          sourceAddress: refundAddress,
          liquidityToleranceBasisPoints: 50
        }
        const quote = await reconcileFreshThresholdQuote({
          readSnapshots: () => runtime.quote(runtimeInput),
          reconcile: (snapshots) =>
            reconcileMayachainQuotes({
              snapshots,
              sourceAsset: source,
              destinationAsset: destination,
              amountThorAtomic,
              destinationAddress,
              refundAddress,
              affiliateBasisPoints: arxThorMayaAffiliateBasisPoints(
                source.sourceKind
              )
            })
        })
        expect(quote.expectedOutAtomic).toBeGreaterThan(0n)
        expect(quote.minimumOutAtomic).toBeGreaterThan(0n)
        expect(quote.memo).not.toMatch(/(?:^|:)arx(?::|$)/iu)
        expect(quote.arxFee === undefined).toBe(source.sourceKind === 'bitcoin')
      },
      120_000
    )
  }
)
