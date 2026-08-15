import { describe, expect, it, vi } from 'vitest'

import type {
  SwapQuoteRequest,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile,
  WalletTransactionPreview
} from '../src/shared/wallet'
import { ARX_PUBLIC_TREASURY_ADDRESSES } from '../src/shared/arxFees'
import type { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type { TransactionService } from '../src/main/wallet/transactions'
import { SwapWalletAccess } from '../src/main/swap/swapWalletAccess'
import {
  getThorchainAsset,
  THORCHAIN_NATIVE_SOURCE_NETWORKS,
  THORCHAIN_NATIVE_SOURCE_PAIRS,
  THORCHAIN_SUPPORTED_NETWORKS
} from '../src/main/swap/thorchainConfig'
import type { ThorchainSettlementTracker } from '../src/main/swap/thorchainSettlementTracker'
import type { ReconciledThorchainQuote } from '../src/main/swap/thorchainValidation'
import { ThorMayaNativeRouteAdapter } from '../src/main/swap/thorMayaNativeRouteAdapter'

const SOURCE_ADDRESS = 'thor1gm00vwsfcp48enm4uv9e5dhm37jtd0ye27wrx0'
const SOURCE_TRANSACTION = 'A'.repeat(64)
const DESTINATION_TRANSACTION = `0x${'b'.repeat(64)}`

const profile = {
  id: 'a'.repeat(24),
  accountIndex: 0,
  evmAddress: '0x000000000000000000000000000000000000dEaD',
  solanaAddress: '11111111111111111111111111111111'
} as WalletPublicProfile

const request: SwapQuoteRequest = {
  fromAssetOptionId: 'rune-thorchain',
  toAssetOptionId: 'eth-ethereum',
  amount: '2',
  slippage: { mode: 'auto', basisPoints: 50 }
}

function networkPairs(): ReadonlySet<string> {
  return new Set(
    [...THORCHAIN_NATIVE_SOURCE_NETWORKS].flatMap((source) =>
      [...THORCHAIN_SUPPORTED_NETWORKS].flatMap((destination) =>
        source === destination ? [] : [`${source}->${destination}`]
      )
    )
  )
}

function reconciledQuote(): ReconciledThorchainQuote {
  const memo = `=:e:${profile.evmAddress}/${SOURCE_ADDRESS}:90000000/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}:20`
  return {
    selected: {
      endpoint: 'https://one.example',
      quote: {
        expiry: Math.floor(Date.now() / 1_000) + 600,
        expected_amount_out: '100000000',
        fees: {
          asset: 'ETH.ETH',
          affiliate: '200000',
          outbound: '1000',
          liquidity: '1000',
          total: '202000',
          slippage_bps: 10
        },
        memo
      },
      inboundAddresses: [],
      queue: { swap: 0, outbound: 0, internal: 0 },
      lastBlocks: [{ chain: 'THOR', thorchain: 12_345 }],
      mimir: {}
    } as ReconciledThorchainQuote['selected'],
    expectedOutThorAtomic: 100_000_000n,
    minimumOutThorAtomic: 90_000_000n,
    expectedOutAtomic: 1_000_000_000_000_000_000n,
    minimumOutAtomic: 900_000_000_000_000_000n,
    providerFeeThorAtomic: 2_000n,
    providerFeeBasisPoints: 1,
    affiliateFeeThorAtomic: 200_000n,
    arxFee: {
      basisPoints: 20,
      assetSymbol: 'RUNE',
      chargedOn: 'output',
      settlementLabel: 'RUNE affiliate payout on THORChain',
      treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.thorchain
    },
    thorHeight: 12_345,
    durationSeconds: 30,
    expirySeconds: Math.floor(Date.now() / 1_000) + 600,
    inboundAddress: SOURCE_ADDRESS,
    memo,
    recommendedGasRate: 0
  }
}

describe('native THORChain route adapter', () => {
  it('quotes without a balance gate and checkpoints signed MsgDeposit bytes before broadcast', async () => {
    const events: string[] = []
    const persisted: UnifiedCrossChainSwapOperation[] = []
    let previewDraft: Record<string, unknown> | undefined
    const transactions = {
      async deriveWalletCoreProductPublicAccount(
        _profile: unknown,
        entropy: Buffer,
        networkId: string
      ) {
        entropy.fill(0)
        expect(networkId).toBe('thorchain-mainnet')
        return { address: SOURCE_ADDRESS }
      },
      async previewWalletCoreProductSend(
        _profile: unknown,
        entropy: Buffer,
        draft: Record<string, unknown>
      ): Promise<WalletTransactionPreview> {
        entropy.fill(0)
        previewDraft = draft
        return {
          id: '00000000-0000-4000-8000-000000000001',
          operation: 'send',
          networkId: 'thorchain-mainnet',
          assetId: 'rune',
          from: SOURCE_ADDRESS,
          to: profile.evmAddress,
          amount: '2.0',
          memo: reconciledQuote().memo,
          feeAmount: '0.02',
          feeSymbol: 'RUNE',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          warnings: []
        }
      },
      async confirm(
        _previewId: string,
        beforeBroadcast: (checkpoint: {
          transactionId: string
          signedFormat: string
          signedTransactionBase64: string
          preparedCommitment: string
        }) => Promise<void>
      ) {
        events.push('signed')
        await beforeBroadcast({
          transactionId: SOURCE_TRANSACTION,
          signedFormat: 'cosmos.tx.v1beta1.TxRaw@1',
          signedTransactionBase64: 'AQID',
          preparedCommitment: 'sha256:test'
        })
        expect(events).toEqual(['signed', 'persisted:source-signed'])
        events.push('broadcast')
        return {
          txid: SOURCE_TRANSACTION,
          explorerUrl: `https://runescan.io/tx/${SOURCE_TRANSACTION}`
        }
      },
      cancel: vi.fn()
    }
    const store = {
      getCrossChainOperations: vi.fn(async () => [])
    } as unknown as PublicStateStore
    const settlement = {
      async persist(operation: UnifiedCrossChainSwapOperation) {
        persisted.push(structuredClone(operation))
        events.push(`persisted:${operation.status}`)
      },
      async track(operation: UnifiedCrossChainSwapOperation) {
        expect(operation.status).toBe('settling')
        return {
          ...operation,
          status: 'completed' as const,
          destinationTxHash: DESTINATION_TRANSACTION,
          destinationExplorerUrl: `https://etherscan.io/tx/${DESTINATION_TRANSACTION}`,
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString()
        }
      },
      async history() {
        return []
      }
    } as unknown as ThorchainSettlementTracker
    const sourceAsset = getThorchainAsset('rune-thorchain')!
    expect(sourceAsset.protocolSettlement).toBe(true)
    const walletAccess = new SwapWalletAccess(
      transactions as unknown as TransactionService
    )
    const quoteRuntime = vi.fn(async () => reconciledQuote())
    const adapter = new ThorMayaNativeRouteAdapter(store, walletAccess, {
      providerId: 'thorchain',
      protocol: 'thorchain-swap',
      label: 'THORChain',
      recoveryKind: 'thorchain-inbound',
      sourceAsset: sourceAsset as typeof sourceAsset & {
        readonly protocolSettlement: true
      },
      sourceWalletAssetId: 'rune',
      nativeFeeAtomic: 2_000_000n,
      depositGasLimit: 600_000_000n,
      supportedPairs: THORCHAIN_NATIVE_SOURCE_PAIRS,
      supportedNetworkIds: THORCHAIN_SUPPORTED_NETWORKS,
      supportedNetworkPairs: networkPairs(),
      minimumDurationSeconds: 30,
      settlement,
      async resolveAsset(_profile, optionId) {
        return getThorchainAsset(optionId)
      },
      async resolveDestinationAddress() {
        return profile.evmAddress
      },
      quote: quoteRuntime,
      durationEstimate(protocolSeconds, minimumSeconds) {
        return {
          minimum: Math.max(protocolSeconds, minimumSeconds),
          maximum: Math.max(protocolSeconds, minimumSeconds)
        }
      }
    })
    const keyMaterial = {
      seed: Buffer.alloc(32, 7),
      entropy: Buffer.alloc(16, 8)
    }
    const quote = await adapter.quote(profile, request, keyMaterial)
    expect(quote).toMatchObject({
      providerId: 'thorchain',
      amountIn: '2.0',
      amountOut: '1.0',
      amountOutMinimum: '0.9',
      gas: {
        swapGasLimit: '600000000',
        totalFeeNative: '0.02',
        nativeSymbol: 'RUNE'
      }
    })
    expect(quoteRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        amountProtocolAtomic: 200_000_000n,
        refundAddress: SOURCE_ADDRESS
      })
    )
    expect(keyMaterial.seed.some((byte) => byte !== 0)).toBe(true)
    expect(keyMaterial.entropy.some((byte) => byte !== 0)).toBe(true)

    const seed = Buffer.alloc(32, 9)
    const entropy = Buffer.alloc(16, 10)
    const result = await adapter.execute(profile, seed, quote.id, entropy)
    expect(previewDraft).toMatchObject({
      networkId: 'thorchain-mainnet',
      assetId: 'rune',
      to: profile.evmAddress,
      amount: '2.0',
      protocolDeposit: true
    })
    expect(result).toMatchObject({
      txHash: SOURCE_TRANSACTION,
      status: 'confirmed',
      destinationTxHash: DESTINATION_TRANSACTION
    })
    expect(events).toEqual([
      'signed',
      'persisted:source-signed',
      'broadcast',
      'persisted:settling'
    ])
    expect(persisted[0]).toMatchObject({
      status: 'source-signed',
      sourceTransaction: {
        txHash: SOURCE_TRANSACTION,
        format: 'chain-native-reference'
      },
      recovery: {
        kind: 'thorchain-inbound',
        primaryId: SOURCE_TRANSACTION
      }
    })
    expect(seed.equals(Buffer.alloc(32))).toBe(true)
    expect(entropy.equals(Buffer.alloc(16))).toBe(true)
    keyMaterial.seed.fill(0)
    keyMaterial.entropy.fill(0)
    adapter.dispose()
  })
})
