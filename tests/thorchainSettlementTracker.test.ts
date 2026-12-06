import { describe, expect, it, vi } from 'vitest'

import type { UnifiedCrossChainSwapOperation } from '../src/shared/wallet'
import type { NetworkTransport } from '../src/main/network/transport'
import { createMayachainSettlementTracker } from '../src/main/swap/mayachainSettlementTracker'
import type { MayachainRuntime } from '../src/main/swap/mayachainRuntime'
import {
  ThorchainSettlementTracker,
  type ThresholdSettlementRuntime
} from '../src/main/swap/thorchainSettlementTracker'
import type {
  ThorchainTransactionSnapshot,
  ThorchainTransactionSources
} from '../src/main/swap/thorchainRuntime'
import type { PublicStateStore } from '../src/main/wallet/publicStateStore'

const PROFILE_ID = '0123456789abcdef01234567'
const SOURCE_HASH = 'a'.repeat(64)
const OUTBOUND_HASH = 'b'.repeat(64)
const BLOCK_HASH = 'c'.repeat(64)
const DESTINATION = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
const MEMO = `=:b:${DESTINATION}:5000/1/0`

interface ProviderCase {
  readonly providerId: 'thorchain' | 'mayachain'
  readonly label: 'THORChain' | 'MayaChain'
  readonly sourceNetworkId: 'thorchain-mainnet' | 'mayachain-mainnet'
  readonly sourceOptionId: 'rune-thorchain' | 'cacao-mayachain'
  readonly sourceChain: 'THOR' | 'MAYA'
  readonly sourcePoolAsset: 'THOR.RUNE' | 'MAYA.CACAO'
  readonly sourceAmountAtomic: string
}

const PROVIDERS = [
  {
    providerId: 'thorchain',
    label: 'THORChain',
    sourceNetworkId: 'thorchain-mainnet',
    sourceOptionId: 'rune-thorchain',
    sourceChain: 'THOR',
    sourcePoolAsset: 'THOR.RUNE',
    sourceAmountAtomic: '100000000'
  },
  {
    providerId: 'mayachain',
    label: 'MayaChain',
    sourceNetworkId: 'mayachain-mainnet',
    sourceOptionId: 'cacao-mayachain',
    sourceChain: 'MAYA',
    sourcePoolAsset: 'MAYA.CACAO',
    sourceAmountAtomic: '10000000000'
  }
] as const satisfies readonly ProviderCase[]

function operation(input: ProviderCase): UnifiedCrossChainSwapOperation {
  return {
    version: 2,
    id: `${input.providerId}-bitcoin-settlement`,
    profileId: PROFILE_ID,
    providerId: input.providerId,
    protocol:
      input.providerId === 'thorchain'
        ? 'thorchain-swap'
        : 'mayachain-swap',
    status: 'settling',
    sourceNetworkId: input.sourceNetworkId,
    destinationNetworkId: 'bitcoin-taproot',
    sourceAddress: `${input.providerId}-source`,
    destinationAddress: DESTINATION,
    refundAddress: `${input.providerId}-refund`,
    fromAssetOptionId: input.sourceOptionId,
    toAssetOptionId: 'btc-bitcoin',
    amountIn: '1',
    amountInAtomic: input.sourceAmountAtomic,
    amountOutQuoted: '0.00005178',
    amountOutMinimum: '0.00005',
    amountOutMinimumAtomic: '5000',
    protocolAmountOutMinimumAtomic: '5000',
    providerQuoteId: `${input.providerId}-quote`,
    quoteDeadline: '2026-08-14T02:00:00.000Z',
    preparedCommitment: `0x${'d'.repeat(64)}`,
    authorizationTransactions: [],
    sourceTransaction: {
      format: 'chain-native-reference',
      txHash: SOURCE_HASH,
      rawTransaction: Buffer.from(JSON.stringify({ memo: MEMO })).toString(
        'base64'
      )
    },
    recovery: {
      kind:
        input.providerId === 'thorchain'
          ? 'thorchain-inbound'
          : 'mayachain-inbound',
      primaryId: SOURCE_HASH
    },
    createdAt: '2026-08-14T01:00:00.000Z',
    updatedAt: '2026-08-14T01:01:00.000Z'
  }
}

function transactionSnapshot(
  input: ProviderCase,
  endpoint: string
): ThorchainTransactionSnapshot {
  const observed = {
    id: SOURCE_HASH,
    chain: input.sourceChain,
    from_address: `${input.providerId}-source`,
    to_address: `${input.providerId}-vault`,
    coins: [
      {
        asset: input.sourcePoolAsset,
        amount: input.sourceAmountAtomic
      }
    ],
    gas: [],
    memo: MEMO
  }
  return {
    endpoint,
    transaction: {
      observed_tx: { tx: observed }
    },
    details: {
      tx: { tx: observed },
      out_txs: [
        {
          id: OUTBOUND_HASH.toUpperCase(),
          chain: 'BTC',
          to_address: DESTINATION,
          coins: [{ asset: 'BTC.BTC', amount: '5178' }]
        }
      ],
      finalised_height: 27_417_812,
      reverted: false
    }
  } as unknown as ThorchainTransactionSnapshot
}

function store() {
  const persisted: UnifiedCrossChainSwapOperation[] = []
  const value = {
    upsertCrossChainOperation: vi.fn(
      async (next: UnifiedCrossChainSwapOperation) => {
        persisted.push(next)
      }
    ),
    appendSwapHistory: vi.fn().mockResolvedValue(undefined),
    getCrossChainOperations: vi.fn().mockResolvedValue([]),
    getSwapHistory: vi.fn().mockResolvedValue([]),
    getAssetCatalog: vi.fn().mockResolvedValue(undefined)
  } as unknown as PublicStateStore
  return { value, persisted }
}

function tracker(input: ProviderCase, fetch: ReturnType<typeof vi.fn>) {
  const state = store()
  const snapshots = [
    transactionSnapshot(input, 'https://one.example'),
    ...(input.providerId === 'mayachain'
      ? [transactionSnapshot(input, 'https://two.example')]
      : [])
  ] as unknown as ThorchainTransactionSources
  const runtime = {
    transaction: vi.fn().mockResolvedValue(snapshots),
    inboundAddresses: vi.fn().mockResolvedValue([]),
    availablePoolAssets: vi.fn().mockResolvedValue(new Set(['BTC.BTC']))
  }
  const transport = { fetch } as unknown as NetworkTransport
  const settlement =
    input.providerId === 'mayachain'
      ? createMayachainSettlementTracker(
          transport,
          state.value,
          runtime as unknown as MayachainRuntime
        )
      : new ThorchainSettlementTracker(
          transport,
          state.value,
          runtime as ThresholdSettlementRuntime
        )
  return { settlement, state }
}

describe('THORChain and MayaChain Bitcoin settlement recovery', () => {
  it.each(PROVIDERS)(
    'persists a visible $label outbound while Bitcoin confirmation is pending',
    async (provider) => {
      const fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ txid: OUTBOUND_HASH, status: { confirmed: false } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      )
      const { settlement, state } = tracker(provider, fetch)

      const result = await settlement.track(operation(provider))

      expect(result).toMatchObject({
        status: 'settling',
        destinationTxHash: OUTBOUND_HASH,
        statusMessage: `${provider.label} broadcast the Bitcoin payout; waiting for confirmation`
      })
      expect(state.persisted).toHaveLength(1)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch.mock.calls[0]?.[0]).toBe(
        `https://blockstream.info/api/tx/${OUTBOUND_HASH}`
      )
    }
  )

  it.each(PROVIDERS)(
    'completes $label recovery through the backup Esplora service',
    async (provider) => {
      const fetch = vi
        .fn()
        .mockRejectedValueOnce(new Error('primary explorer unavailable'))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              txid: OUTBOUND_HASH,
              status: {
                confirmed: true,
                block_height: 912_345,
                block_hash: BLOCK_HASH
              }
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' }
            }
          )
        )
      const { settlement, state } = tracker(provider, fetch)

      const result = await settlement.track(operation(provider))

      expect(result).toMatchObject({
        status: 'completed',
        destinationTxHash: OUTBOUND_HASH,
        amountOutActual: '0.00005178',
        statusMessage: `${provider.label} swap completed on the destination chain`
      })
      expect(result.completedAt).toBeDefined()
      expect(state.persisted).toHaveLength(1)
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `https://blockstream.info/api/tx/${OUTBOUND_HASH}`,
        `https://mempool.space/api/tx/${OUTBOUND_HASH}`
      ])
    }
  )
})
