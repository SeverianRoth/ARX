import { describe, expect, it } from 'vitest'

import type {
  SwapHistoryItem,
  UnifiedCrossChainSwapOperation,
  WalletPortfolioSnapshot
} from '../src/shared/wallet'
import { mergeKnownMayachainZcashPayouts } from '../src/main/wallet/engine'
import { mergeKnownMayachainZcashHistory } from '../src/main/wallet/publicStateStore'

const DESTINATION_TXID = 'ab'.repeat(32)
const SHIELD_TXID = 'cd'.repeat(32)

function operation(): UnifiedCrossChainSwapOperation {
  return {
    version: 2,
    id: '019fc123-1111-7111-8111-111111111111',
    profileId: '0123456789abcdef01234567',
    providerId: 'mayachain',
    protocol: 'mayachain-swap',
    status: 'completed',
    sourceNetworkId: 'ethereum',
    destinationNetworkId: 'zcash-mainnet',
    sourceAddress: `0x${'11'.repeat(20)}`,
    destinationAddress: 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs',
    refundAddress: `0x${'11'.repeat(20)}`,
    fromAssetOptionId: 'eth-ethereum',
    toAssetOptionId: 'zec-zcash',
    amountIn: '0.001',
    amountInAtomic: '1000000000000000',
    amountOutQuoted: '0.0107',
    amountOutMinimum: '0.0106',
    amountOutMinimumAtomic: '1060000',
    amountOutActual: '0.01077433',
    providerQuoteId: 'maya-zec-payout',
    quoteDeadline: '2026-08-08T14:00:00.000Z',
    preparedCommitment: `0x${'22'.repeat(32)}`,
    authorizationTransactions: [],
    sourceTransaction: {
      format: 'evm-raw-hex',
      txHash: `0x${'33'.repeat(32)}`,
      rawTransaction: '0x01'
    },
    recovery: {
      kind: 'mayachain-inbound',
      primaryId: `0x${'33'.repeat(32)}`
    },
    destinationTxHash: DESTINATION_TXID,
    createdAt: '2026-08-08T14:00:00.000Z',
    updatedAt: '2026-08-08T14:04:16.000Z',
    completedAt: '2026-08-08T14:04:16.000Z'
  }
}

function snapshot(input: {
  balance?: string
  complete?: boolean
  activityTxid?: string
  omitNetwork?: boolean
} = {}): WalletPortfolioSnapshot {
  return {
    updatedAt: '2026-08-08T14:05:00.000Z',
    networks: input.omitNetwork
      ? []
      : [
          {
            assetId: 'zec',
            networkId: 'zcash-mainnet',
            balance: input.balance ?? '0',
            activity: input.activityTxid
              ? [
                  {
                    id: input.activityTxid,
                    txid: input.activityTxid,
                    direction: 'self',
                    amount: '0.01067433',
                    counterparty: 'Shielded wallet',
                    status: 'confirmed'
                  }
                ]
              : [],
            activityComplete: input.complete ?? false,
            updatedAt: '2026-08-08T14:05:00.000Z',
            error: 'native scan is still catching up'
          }
        ],
    market: [{ assetId: 'zec', priceUsd: 50 }]
  }
}

describe('MayaChain Zcash payout presentation', () => {
  it('presents a confirmed payout as completed before shielding recovery runs', () => {
    const staleOperation = {
      ...operation(),
      status: 'settling' as const,
      completedAt: undefined,
      zcashDestinationShielding: {
        kind: 'zcash-ironwood-shield' as const,
        transparentAddress: 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs',
        status: 'waiting' as const,
        updatedAt: '2026-08-08T14:04:16.000Z'
      }
    }
    const staleHistory: SwapHistoryItem = {
      id: staleOperation.id,
      providerId: 'mayachain',
      networkId: 'ethereum',
      destinationNetworkId: 'zcash-mainnet',
      fromAssetOptionId: 'eth-ethereum',
      toAssetOptionId: 'zec-zcash',
      amountIn: '0.001',
      txHash: `0x${'33'.repeat(32)}`,
      status: 'pending',
      timestamp: '2026-08-08T14:00:00.000Z',
      explorerUrl: `https://etherscan.io/tx/0x${'33'.repeat(32)}`,
      statusMessage: 'Source confirmed; MayaChain is executing the swap'
    }
    expect(
      mergeKnownMayachainZcashHistory([staleHistory], [staleOperation])[0]
    ).toMatchObject({
      status: 'confirmed',
      amountOut: '0.01077433',
      destinationTxHash: DESTINATION_TXID,
      statusMessage:
        'MayaChain swap completed; automatic Ironwood shielding is continuing in the background'
    })
  })

  it('shows the independently confirmed payout immediately over cached zero', () => {
    const merged = mergeKnownMayachainZcashPayouts(
      snapshot(),
      [operation()],
      false
    )
    expect(
      merged.networks.find((network) => network.assetId === 'zec-unshielded')
    ).toMatchObject({
      balance: '0.01077433',
      activity: [
        {
          txid: DESTINATION_TXID,
          direction: 'received',
          status: 'confirmed'
        }
      ]
    })
    expect(
      merged.networks.find((network) => network.assetId === 'zec-unshielded')
    ).not.toHaveProperty('error')
  })

  it('adds the confirmed ZEC payout when the old cache has no Zcash row', () => {
    const merged = mergeKnownMayachainZcashPayouts(
      snapshot({ omitNetwork: true }),
      [operation()],
      false
    )
    expect(merged.networks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
        assetId: 'zec-unshielded',
        networkId: 'zcash-mainnet',
        balance: '0.01077433',
        activityComplete: false,
        activity: [
          expect.objectContaining({
            txid: DESTINATION_TXID,
            direction: 'received',
            status: 'confirmed'
          })
        ]
        })
      ])
    )
  })

  it('stops overlaying once complete native history observes the shield', () => {
    const submitted = {
      ...operation(),
      zcashDestinationShielding: {
        kind: 'zcash-ironwood-shield' as const,
        transparentAddress: 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs',
        status: 'confirmed' as const,
        transactionId: SHIELD_TXID,
        amountAtomic: '1067433',
        feeAtomic: '15000',
        updatedAt: '2026-08-08T14:10:00.000Z'
      }
    }
    const merged = mergeKnownMayachainZcashPayouts(
      snapshot({
        balance: '0.002',
        complete: true,
        activityTxid: SHIELD_TXID
      }),
      [submitted],
      true
    )
    expect(
      merged.networks.find((network) => network.assetId === 'zec')?.balance
    ).toBe('0.002')
  })
})
