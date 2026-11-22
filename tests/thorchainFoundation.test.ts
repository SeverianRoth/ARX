import { describe, expect, it, vi } from 'vitest'
import { Keypair, SystemProgram } from '@solana/web3.js'

import { estimateBitcoinMemoTransferFee } from '../src/main/wallet/bitcoinTransactions'
import {
  arxThorMayaAffiliateBasisPoints,
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'

import {
  buildThorchainEvmTransaction,
  calculateThorchainEvmCommitment,
  validateThorchainEvmTransaction
} from '../src/main/swap/thorchainEvmTransaction'
import {
  THORCHAIN_BITCOIN_SOURCE_PAIRS,
  THORCHAIN_EVM_SOURCE_PAIRS,
  THORCHAIN_NATIVE_SOURCE_PAIRS,
  THORCHAIN_PRODUCT_SOURCE_PAIRS,
  THORCHAIN_SOLANA_SOURCE_PAIRS,
  getThorchainAsset,
  getThorchainEvmAsset,
  sameThorchainAddress,
  thorchainProtocolAddress
} from '../src/main/swap/thorchainConfig'
import {
  ThorchainRuntime,
  TransportThorchainNodeClient,
  type ThorchainNodeClient,
  type ThorchainNodeSnapshot
} from '../src/main/swap/thorchainRuntime'
import { ThorchainMcpVerifier } from '../src/main/swap/thorchainMcpVerifier'
import {
  parseThorchainInputAmount,
  parseThorchainMemo,
  reconcileFreshThresholdQuote,
  reconcileThorchainQuotes,
  thorchainDurationEstimate,
  thorAtomicToAssetAtomic
} from '../src/main/swap/thorchainValidation'
import {
  buildThorchainSolanaTransaction,
  calculateThorchainSolanaCommitment,
  validateThorchainSolanaTransaction
} from '../src/main/swap/thorchainSolanaTransaction'

const SOURCE = '0x000000000000000000000000000000000000dEaD'
const VAULT = '0x2222222222222222222222222222222222222222'
const ROUTER = '0x3333333333333333333333333333333333333333'
const BTC_DESTINATION = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
const NOW = 1_785_864_000_000

function verifierFetch(
  result: Record<string, unknown>,
  format: 'json' | 'sse' = 'json'
) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'GET') return new Response(null, { status: 405 })
    const request = JSON.parse(String(init?.body))
    if (request.method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }
    const message = JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result:
        request.method === 'initialize'
          ? {
              protocolVersion: request.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'thorchain-mcp', version: '1.1.0' }
            }
          : { content: [], ...result }
    })
    return new Response(
      format === 'sse' ? `event: message\ndata: ${message}\n\n` : message,
      {
        headers: {
          'content-type':
            format === 'sse' ? 'text/event-stream' : 'application/json'
        }
      }
    )
  })
}

function verifiedQuote(primary = snapshot('https://primary.example')) {
  return {
    inbound_address: primary.quote.inbound_address,
    router: primary.quote.router,
    expiry: primary.quote.expiry + 5,
    expected_amount_out: '28311',
    fees: { asset: 'BTC.BTC', affiliate: '0', total: '1051' }
  }
}

function snapshot(
  endpoint: string,
  expected = '28261',
  minimum = '27969'
): ThorchainNodeSnapshot {
  return {
    endpoint,
    quote: {
      inbound_address: VAULT,
      inbound_confirmation_blocks: 2,
      inbound_confirmation_seconds: 24,
      outbound_delay_blocks: 0,
      outbound_delay_seconds: 0,
      fees: {
        asset: 'BTC.BTC',
        affiliate: '50',
        outbound: '993',
        liquidity: '58',
        total: '1101',
        slippage_bps: 19
      },
      router: ROUTER,
      expiry: Math.floor(NOW / 1_000) + 600,
      warning: 'Do not cache',
      notes: 'Use depositWithExpiry',
      dust_threshold: '1000',
      recommended_min_amount_in: '200000',
      memo: `=:b:${BTC_DESTINATION}/${SOURCE}:${minimum}/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}:${ARX_SWAP_FEE_BASIS_POINTS}`,
      expected_amount_out: expected,
      max_streaming_quantity: 1,
      streaming_swap_blocks: 1,
      streaming_swap_seconds: 6,
      total_swap_seconds: 30
    },
    inboundAddresses: [
      {
        chain: 'ETH',
        address: VAULT,
        router: ROUTER,
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false,
        chain_lp_actions_paused: false
      }
    ],
    sourcePool: {
      asset: 'ETH.ETH',
      short_code: 'e',
      status: 'Available',
      pending_inbound_asset: '0',
      pending_inbound_rune: '0',
      balance_asset: '100000000000',
      balance_rune: '100000000000',
      asset_tor_price: '300000000000',
      pool_units: '1',
      LP_units: '1',
      synth_units: '0',
      synth_supply: '0',
      savers_depth: '0',
      savers_units: '0',
      savers_fill_bps: '0',
      savers_capacity_remaining: '0',
      synth_mint_paused: false,
      synth_supply_remaining: '0',
      derived_depth_bps: '10000',
      trading_halted: false
    },
    destinationPool: {
      asset: 'BTC.BTC',
      short_code: 'b',
      status: 'Available',
      pending_inbound_asset: '0',
      pending_inbound_rune: '0',
      balance_asset: '10000000000',
      balance_rune: '100000000000',
      asset_tor_price: '10000000000000',
      pool_units: '1',
      LP_units: '1',
      synth_units: '0',
      synth_supply: '0',
      savers_depth: '0',
      savers_units: '0',
      savers_fill_bps: '0',
      savers_capacity_remaining: '0',
      synth_mint_paused: false,
      synth_supply_remaining: '0',
      derived_depth_bps: '10000',
      trading_halted: false
    },
    queue: {
      swap: 20,
      outbound: 10,
      internal: 0,
      scheduled_outbound_value: '0',
      scheduled_outbound_clout: '0'
    },
    lastBlocks: [
      {
        chain: 'ETH',
        last_observed_in: 100,
        last_signed_out: 99,
        thorchain: 27_000_000
      }
    ],
    mimir: {
      MAXTXOUTOFFSET: 200,
      MINSWAPSPERBLOCK: 50,
      HALTCHAINGLOBAL: 0
    }
  }
}

function bitcoinSourceSnapshot(
  endpoint: string,
  expected = '28261',
  minimum = '27969'
): ThorchainNodeSnapshot {
  const base = snapshot(endpoint, expected, minimum)
  const quote = { ...base.quote }
  delete quote.router
  return {
    ...base,
    quote: {
      ...quote,
      inbound_address: BTC_DESTINATION,
      fees: {
        ...quote.fees,
        asset: 'ETH.ETH',
        affiliate: '0',
        total: '1051'
      },
      recommended_gas_rate: '2',
      memo: `=:e:${SOURCE}:${minimum}/1/0`
    },
    inboundAddresses: [
      {
        chain: 'BTC',
        address: BTC_DESTINATION,
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false,
        chain_lp_actions_paused: false
      }
    ],
    sourcePool: base.destinationPool,
    destinationPool: base.sourcePool,
    lastBlocks: [
      {
        chain: 'BTC',
        last_observed_in: 100,
        last_signed_out: 99,
        thorchain: 27_000_000
      }
    ]
  }
}

function nativeRuneSnapshot(
  endpoint: string,
  expected = '500000',
  minimum = '450000'
): ThorchainNodeSnapshot {
  const base = snapshot(endpoint, expected, minimum)
  const quote = { ...base.quote }
  delete quote.inbound_address
  delete quote.router
  return {
    ...base,
    quote: {
      ...quote,
      fees: {
        ...quote.fees,
        asset: 'ETH.ETH'
      },
      notes: 'Broadcast the native MsgDeposit transaction',
      recommended_min_amount_in: '200000',
      memo: `=:e:${SOURCE}/${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}:${minimum}/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}:${ARX_SWAP_FEE_BASIS_POINTS}`
    },
    sourcePool: undefined,
    destinationPool: base.sourcePool
  }
}

describe('THORChain foundation', () => {
  it('advertises configured routes while leaving live halt authority to THORNode', () => {
    expect(THORCHAIN_EVM_SOURCE_PAIRS.has('eth-ethereum->bnb-bsc')).toBe(true)
    expect(THORCHAIN_EVM_SOURCE_PAIRS.has('bnb-bsc->eth-ethereum')).toBe(true)
    expect(THORCHAIN_EVM_SOURCE_PAIRS.has('eth-base->eth-ethereum')).toBe(true)
    expect(THORCHAIN_EVM_SOURCE_PAIRS.has('eth-ethereum->usdc-base')).toBe(true)
    expect(THORCHAIN_EVM_SOURCE_PAIRS.has('eth-ethereum->rune-thorchain')).toBe(
      true
    )
    expect(THORCHAIN_BITCOIN_SOURCE_PAIRS.has('btc-bitcoin->usdt-bsc')).toBe(true)
    expect(THORCHAIN_BITCOIN_SOURCE_PAIRS.has('btc-bitcoin->sol-solana')).toBe(true)
    expect(THORCHAIN_SOLANA_SOURCE_PAIRS.has('sol-solana->bnb-bsc')).toBe(true)
    expect(THORCHAIN_BITCOIN_SOURCE_PAIRS.has('btc-bitcoin->eth-ethereum')).toBe(
      true
    )
    expect(
      THORCHAIN_PRODUCT_SOURCE_PAIRS.has('bch-bitcoin-cash->eth-ethereum')
    ).toBe(true)
    expect(
      THORCHAIN_PRODUCT_SOURCE_PAIRS.has('doge-dogecoin->btc-bitcoin')
    ).toBe(true)
    expect(
      THORCHAIN_PRODUCT_SOURCE_PAIRS.has('ltc-litecoin->xrp-xrp')
    ).toBe(true)
    expect(THORCHAIN_PRODUCT_SOURCE_PAIRS.has('trx-tron->eth-ethereum')).toBe(
      true
    )
    expect(THORCHAIN_PRODUCT_SOURCE_PAIRS.has('xrp-xrp->btc-bitcoin')).toBe(
      true
    )
    expect(THORCHAIN_EVM_SOURCE_PAIRS.has('rune-thorchain->eth-ethereum')).toBe(
      false
    )
    expect(
      THORCHAIN_NATIVE_SOURCE_PAIRS.has('rune-thorchain->eth-ethereum')
    ).toBe(true)
  })

  it('converts user amounts into exact source and THOR units', () => {
    expect(parseThorchainInputAmount('1.234567', 6)).toEqual({
      sourceAtomic: 1_234_567n,
      thorAtomic: 123_456_700n
    })
    expect(thorAtomicToAssetAtomic(123_456_700n, 6)).toBe(1_234_567n)
    expect(thorAtomicToAssetAtomic(123_456_701n, 6)).toBe(1_234_567n)
    expect(() => parseThorchainInputAmount('0.000000001', 18)).toThrow()
  })

  it('accepts a native RUNE MsgDeposit quote without inventing an inbound vault', () => {
    const source = getThorchainAsset('rune-thorchain')!
    const destination = getThorchainAsset('eth-ethereum')!
    const reconciled = reconcileThorchainQuotes({
      snapshots: [
        nativeRuneSnapshot('https://one.example'),
        nativeRuneSnapshot('https://two.example', '499000')
      ],
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 200_000_000n,
      destinationAddress: SOURCE,
      refundAddress: ARX_PUBLIC_TREASURY_ADDRESSES.thorchain,
      nowMs: NOW
    })
    expect(reconciled.expectedOutAtomic).toBe(4_990_000_000_000_000n)
    expect(reconciled.minimumOutAtomic).toBe(4_500_000_000_000_000n)
    expect(reconciled.inboundAddress).toBe(
      ARX_PUBLIC_TREASURY_ADDRESSES.thorchain
    )
    expect(reconciled.router).toBeUndefined()
  })

  it('accepts only the exact ARX-fee automatic streaming memo', () => {
    const destination = getThorchainAsset('btc-bitcoin')!
    expect(
      parseThorchainMemo({
        memo: `=:b:${BTC_DESTINATION}/${SOURCE}:27969/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}:${ARX_SWAP_FEE_BASIS_POINTS}`,
        destinationAsset: destination,
        destinationShortCode: 'b',
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        affiliateAddress: ARX_PUBLIC_TREASURY_ADDRESSES.thorchain,
        affiliateBasisPoints: ARX_SWAP_FEE_BASIS_POINTS
      }).limitThorAtomic
    ).toBe(27_969n)
    expect(() =>
      parseThorchainMemo({
        memo: `=:b:${BTC_DESTINATION}/${SOURCE}:27969/1/0:arx:10`,
        destinationAsset: destination,
        destinationShortCode: 'b',
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        affiliateAddress: ARX_PUBLIC_TREASURY_ADDRESSES.thorchain,
        affiliateBasisPoints: ARX_SWAP_FEE_BASIS_POINTS
      })
    ).toThrow(/bounded automatic streaming/u)
  })

  it('accepts the official compact native RUNE destination identity', () => {
    const destination = getThorchainAsset('rune-thorchain')!
    expect(
      parseThorchainMemo({
        memo: `=:r:${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}/${SOURCE}:27969/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}:${ARX_SWAP_FEE_BASIS_POINTS}`,
        destinationAsset: destination,
        destinationShortCode: destination.memoShortCode,
        destinationAddress: ARX_PUBLIC_TREASURY_ADDRESSES.thorchain,
        refundAddress: SOURCE,
        refundChain: 'ETH',
        affiliateAddress: ARX_PUBLIC_TREASURY_ADDRESSES.thorchain,
        affiliateBasisPoints: ARX_SWAP_FEE_BASIS_POINTS
      }).targetAsset
    ).toBe('r')
  })

  it('uses prefixless BCH CashAddr on the colon-delimited THORChain wire', () => {
    const canonical =
      'bitcoincash:qpj2p3ykvwktp9uvx5dpkq3uv3zqd5n67qcjtlynnp'
    const wire = 'qpj2p3ykvwktp9uvx5dpkq3uv3zqd5n67qcjtlynnp'
    expect(thorchainProtocolAddress('BCH', canonical)).toBe(wire)
    expect(sameThorchainAddress('BCH', canonical, wire)).toBe(true)
    expect(
      parseThorchainMemo({
        memo: `=:BCH.BCH:${wire}/${SOURCE}:27969/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.thorchain}:${ARX_SWAP_FEE_BASIS_POINTS}`,
        destinationAsset: getThorchainAsset('bch-bitcoin-cash')!,
        destinationAddress: canonical,
        refundAddress: SOURCE,
        refundChain: 'ETH',
        affiliateAddress: ARX_PUBLIC_TREASURY_ADDRESSES.thorchain,
        affiliateBasisPoints: ARX_SWAP_FEE_BASIS_POINTS
      }).destinationAddress
    ).toBe(wire)
  })

  it('uses a fee-free Bitcoin-source memo that fits standard OP_RETURN', () => {
    const destination = getThorchainAsset('eth-ethereum')!
    const memo = `=:e:${SOURCE}:27969/1/0`
    expect(
      parseThorchainMemo({
        memo,
        destinationAsset: destination,
        destinationShortCode: 'e',
        destinationAddress: SOURCE,
        refundAddress: BTC_DESTINATION,
        refundChain: 'BTC',
        allowImplicitRefund: true,
        affiliateBasisPoints: 0
      }).refundAddress
    ).toBe(BTC_DESTINATION)
    expect(
      estimateBitcoinMemoTransferFee({
        recipient: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
        memo,
        feeRateSatsPerVbyte: 2
      }).feeSats
    ).toBeGreaterThan(0n)
    expect(() =>
      parseThorchainMemo({
        memo: `${memo}:arx:${ARX_SWAP_FEE_BASIS_POINTS}`,
        destinationAsset: destination,
        destinationShortCode: 'e',
        destinationAddress: SOURCE,
        refundAddress: BTC_DESTINATION,
        refundChain: 'BTC',
        allowImplicitRefund: true,
        affiliateBasisPoints: 0
      })
    ).toThrow(/memo shape/u)
    expect(() =>
      estimateBitcoinMemoTransferFee({
        recipient: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
        memo: 'x'.repeat(81),
        feeRateSatsPerVbyte: 2
      })
    ).toThrow(/80-byte/u)
  })

  it('reconciles zero affiliate fees only for the explicit fee-free policy', () => {
    const sourceAsset = getThorchainAsset('btc-bitcoin')!
    const destinationAsset = getThorchainAsset('eth-ethereum')!
    const reconciled = reconcileThorchainQuotes({
      snapshots: [
        bitcoinSourceSnapshot('https://one.example'),
        bitcoinSourceSnapshot('https://two.example', '28255', '27963')
      ],
      sourceAsset,
      destinationAsset,
      amountThorAtomic: 1_000_000n,
      destinationAddress: SOURCE,
      refundAddress: BTC_DESTINATION,
      affiliateBasisPoints: 0,
      nowMs: NOW
    })
    expect(reconciled.affiliateFeeThorAtomic).toBe(0n)
    expect(reconciled.arxFee).toBeUndefined()
    expect(Buffer.byteLength(reconciled.memo, 'utf8')).toBeLessThanOrEqual(80)
    expect(() =>
      reconcileThorchainQuotes({
        snapshots: [
          bitcoinSourceSnapshot('https://one.example'),
          bitcoinSourceSnapshot('https://two.example')
        ],
        sourceAsset,
        destinationAsset,
        amountThorAtomic: 1_000_000n,
        destinationAddress: SOURCE,
        refundAddress: BTC_DESTINATION,
        nowMs: NOW
      })
    ).toThrow(/memo|affiliate/u)
  })

  it('selects the conservative quote and rejects material node disagreement', () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const destinationAsset = getThorchainAsset('btc-bitcoin')!
    const reconciled = reconcileThorchainQuotes({
      snapshots: [snapshot('https://one.example'), snapshot('https://two.example', '28255', '27963')],
      sourceAsset,
      destinationAsset,
      amountThorAtomic: 1_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      nowMs: NOW
    })
    expect(reconciled.expectedOutThorAtomic).toBe(28_255n)
    expect(reconciled.minimumOutThorAtomic).toBe(27_963n)

    expect(() =>
      reconcileThorchainQuotes({
        snapshots: [snapshot('https://one.example'), snapshot('https://two.example', '27000', '26700')],
        sourceAsset,
        destinationAsset,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        nowMs: NOW
      })
    ).toThrow(/materially different/u)
  })

  it('discards one mixed vault-rotation snapshot and reconciles a fresh read', async () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const destinationAsset = getThorchainAsset('btc-bitcoin')!
    const staleSnapshot = (endpoint: string): ThorchainNodeSnapshot => {
      const value = snapshot(endpoint)
      return {
        ...value,
        inboundAddresses: value.inboundAddresses.map((inbound) => ({
          ...inbound,
          address: '0x4444444444444444444444444444444444444444'
        }))
      }
    }
    const readSnapshots = vi
      .fn()
      .mockResolvedValueOnce([
        staleSnapshot('https://one.example'),
        staleSnapshot('https://two.example')
      ] as const)
      .mockResolvedValueOnce([
        snapshot('https://one.example'),
        snapshot('https://two.example')
      ] as const)

    const reconciled = await reconcileFreshThresholdQuote({
      readSnapshots,
      reconcile: (snapshots) =>
        reconcileThorchainQuotes({
          snapshots,
          sourceAsset,
          destinationAsset,
          amountThorAtomic: 1_000_000n,
          destinationAddress: BTC_DESTINATION,
          refundAddress: SOURCE,
          nowMs: NOW
        })
    })

    expect(readSnapshots).toHaveBeenCalledTimes(2)
    expect(reconciled.inboundAddress).toBe(VAULT)
  })

  it('rereads the complete snapshot after an independent verifier disagreement', async () => {
    const fresh = [
      snapshot('https://one.example'),
      snapshot('https://two.example')
    ] as const
    const readSnapshots = vi.fn()
      .mockRejectedValueOnce(new Error('Independent THORChain quote verification disagreed'))
      .mockResolvedValueOnce(fresh)
    const reconcile = vi.fn((snapshots) => reconcileThorchainQuotes({
      snapshots,
      sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
      destinationAsset: getThorchainAsset('btc-bitcoin')!,
      amountThorAtomic: 1_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      nowMs: NOW
    }))
    const result = await reconcileFreshThresholdQuote({ readSnapshots, reconcile })
    expect(result.inboundAddress).toBe(VAULT)
    expect(readSnapshots).toHaveBeenCalledTimes(2)
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile).toHaveBeenCalledWith(fresh)
  })

  it.each([
    ['Independent THORChain quote verification disagreed', 2],
    ['THORChain verifier returned 429 (retry-after 60)', 1]
  ])('keeps the fresh-read limit for %s', async (message, attempts) => {
    const readSnapshots = vi.fn().mockRejectedValue(new Error(String(message)))
    const reconcile = vi.fn()
    await expect(reconcileFreshThresholdQuote({ readSnapshots, reconcile }))
      .rejects.toThrow(String(message))
    expect(readSnapshots).toHaveBeenCalledTimes(Number(attempts))
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('still rejects a vault mismatch after the single fresh-snapshot retry', async () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const destinationAsset = getThorchainAsset('btc-bitcoin')!
    const readSnapshots = vi.fn(async () => {
      const staleSnapshot = (endpoint: string): ThorchainNodeSnapshot => {
        const value = snapshot(endpoint)
        return {
          ...value,
          inboundAddresses: value.inboundAddresses.map((inbound) => ({
            ...inbound,
            address: '0x4444444444444444444444444444444444444444'
          }))
        }
      }
      return [
        staleSnapshot('https://one.example'),
        staleSnapshot('https://two.example')
      ] as const
    })

    await expect(
      reconcileFreshThresholdQuote({
        readSnapshots,
        reconcile: (snapshots) =>
          reconcileThorchainQuotes({
            snapshots,
            sourceAsset,
            destinationAsset,
            amountThorAtomic: 1_000_000n,
            destinationAddress: BTC_DESTINATION,
            refundAddress: SOURCE,
            nowMs: NOW
          })
      })
    ).rejects.toThrow(/disagree on the vault/u)
    expect(readSnapshots).toHaveBeenCalledTimes(2)
  })

  it('keeps a multi-day THORChain quote valid for explicit user choice', () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const destinationAsset = getThorchainAsset('btc-bitcoin')!
    const longSnapshot = (endpoint: string): ThorchainNodeSnapshot => {
      const value = snapshot(endpoint)
      return {
        ...value,
        quote: {
          ...value.quote,
          total_swap_seconds: 2 * 24 * 60 * 60
        }
      }
    }
    expect(
      reconcileThorchainQuotes({
        snapshots: [
          longSnapshot('https://one.example'),
          longSnapshot('https://two.example')
        ],
        sourceAsset,
        destinationAsset,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        nowMs: NOW
      }).durationSeconds
    ).toBe(172_800)
  })

  it('accepts omitted zero protocol delay and produces ordered UI estimates', () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const destinationAsset = getThorchainAsset('btc-bitcoin')!
    const immediateSnapshot = (endpoint: string): ThorchainNodeSnapshot => {
      const value = snapshot(endpoint)
      const quote = { ...value.quote }
      delete quote.inbound_confirmation_seconds
      delete quote.streaming_swap_seconds
      delete quote.total_swap_seconds
      return {
        ...value,
        quote: {
          ...quote,
          outbound_delay_seconds: 0
        }
      }
    }
    const reconciled = reconcileThorchainQuotes({
      snapshots: [
        immediateSnapshot('https://one.example'),
        immediateSnapshot('https://two.example')
      ],
      sourceAsset,
      destinationAsset,
      amountThorAtomic: 1_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      nowMs: NOW
    })
    expect(reconciled.durationSeconds).toBe(0)
    expect(thorchainDurationEstimate(0, 15)).toEqual({
      minimum: 15,
      maximum: 15
    })
    expect(thorchainDurationEstimate(6, 15)).toEqual({
      minimum: 15,
      maximum: 15
    })
    expect(thorchainDurationEstimate(30, 15)).toEqual({
      minimum: 22,
      maximum: 30
    })
    expect(thorchainDurationEstimate(172_800, 15)).toEqual({
      minimum: 129_600,
      maximum: 172_800
    })
    expect(() => thorchainDurationEstimate(-1, 15)).toThrow(/duration/u)
    expect(() => thorchainDurationEstimate(1.5, 15)).toThrow(/duration/u)
  })

  it('does not replace THORChain automatic streaming with a local pool-share cap', () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const destinationAsset = getThorchainAsset('btc-bitcoin')!
    const streamingSnapshot = (endpoint: string): ThorchainNodeSnapshot => {
      const value = snapshot(endpoint)
      return {
        ...value,
        quote: {
          ...value.quote,
          max_streaming_quantity: 20,
          streaming_swap_blocks: 20,
          streaming_swap_seconds: 120,
          total_swap_seconds: 144
        },
        sourcePool: {
          ...value.sourcePool,
          // The input below is 10% of this deliberately shallow fixture. A
          // valid /1/0 quote delegates sizing to THORChain's automatic
          // streaming engine; ARX must not invent a fixed 5% rejection.
          balance_asset: '10000000'
        }
      }
    }
    expect(
      reconcileThorchainQuotes({
        snapshots: [
          streamingSnapshot('https://one.example'),
          streamingSnapshot('https://two.example')
        ],
        sourceAsset,
        destinationAsset,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        nowMs: NOW
      }).durationSeconds
    ).toBe(144)
  })

  it('fails closed on halt, affiliate fee, malformed queue data, and stale expiry', () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const destinationAsset = getThorchainAsset('btc-bitcoin')!
    const base = snapshot('https://one.example')
    const verify = (left: ThorchainNodeSnapshot): void => {
      reconcileThorchainQuotes({
        snapshots: [left, snapshot('https://two.example')],
        sourceAsset,
        destinationAsset,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        nowMs: NOW
      })
    }
    expect(() =>
      verify({ ...base, mimir: { ...base.mimir, HALTETHTRADING: '1' } })
    ).toThrow(/HALTETHTRADING/u)
    expect(() =>
      verify({ ...base, mimir: { ...base.mimir, HALTETHCHAIN: '1' } })
    ).toThrow(/HALTETHCHAIN/u)
    expect(() =>
      verify({ ...base, mimir: { ...base.mimir, SOLVENCYHALTETH: '1' } })
    ).toThrow(/SOLVENCYHALTETH/u)
    expect(() =>
      verify({
        ...base,
        quote: {
          ...base.quote,
          fees: { ...base.quote.fees, affiliate: '1' }
        }
      })
    ).toThrow(/affiliate/u)
    expect(() =>
      verify({ ...base, queue: { ...base.queue, outbound: 401 } })
    ).not.toThrow()
    expect(() =>
      verify({ ...base, queue: { ...base.queue, outbound: -1 } })
    ).toThrow(/queue/u)
    expect(() =>
      verify({
        ...base,
        quote: { ...base.quote, expiry: Math.floor(NOW / 1_000) + 20 }
      })
    ).toThrow(/expiry/u)
  })

  it('builds and independently decodes the official EVM router action', () => {
    const sourceAsset = getThorchainEvmAsset('eth-ethereum')!
    const intent = {
      sourceAsset,
      sourceAddress: SOURCE,
      inboundAddress: VAULT,
      router: ROUTER,
      amountInAtomic: 10n ** 16n,
      memo: `=:b:${BTC_DESTINATION}/${SOURCE}:27969/1/0`,
      expirySeconds: Math.floor(NOW / 1_000) + 600,
      chainId: 1
    }
    const transaction = buildThorchainEvmTransaction(intent)
    expect(() =>
      validateThorchainEvmTransaction({ intent, transaction })
    ).not.toThrow()
    const commitment = calculateThorchainEvmCommitment({
      intent,
      transaction,
      destinationOptionId: 'btc-bitcoin',
      destinationAddress: BTC_DESTINATION,
      amountOutMinimumThorAtomic: 27_969n
    })
    expect(commitment).toMatch(/^0x[0-9a-f]{64}$/u)
    expect(() =>
      validateThorchainEvmTransaction({
        intent,
        transaction: { ...transaction, value: 1n }
      })
    ).toThrow(/envelope/u)
  })

  it('binds fees on ordinary sources and omits them on constrained UTXO sources', async () => {
    const state = snapshot('https://one.example')
    const client = {
      getSwapQuote: vi.fn().mockResolvedValue(state.quote),
      getInboundAddresses: vi.fn().mockResolvedValue(state.inboundAddresses),
      getPools: vi.fn().mockResolvedValue([
        state.sourcePool,
        state.destinationPool
      ]),
      getQueue: vi.fn().mockResolvedValue(state.queue),
      getLastBlock: vi.fn().mockResolvedValue(state.lastBlocks),
      getMimir: vi.fn().mockResolvedValue(state.mimir),
      getTxData: vi.fn(),
      getTxDetail: vi.fn()
    } satisfies ThorchainNodeClient
    const second = {
      ...client,
      getSwapQuote: vi.fn().mockResolvedValue(state.quote)
    } satisfies ThorchainNodeClient
    const runtime = new ThorchainRuntime([
      { endpoint: 'https://one.example', client },
      { endpoint: 'https://two.example', client: second }
    ])
    await runtime.quote({
      sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
      destinationAsset: getThorchainAsset('btc-bitcoin')!,
      amountThorAtomic: 1_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      liquidityToleranceBasisPoints: 50
    })
    const args = client.getSwapQuote.mock.calls[0]
    expect(args[4]).toBe(1)
    expect(args[5]).toBe(0)
    expect(args[6]).toBeUndefined()
    expect(args[7]).toBe(50)
    expect(args[8]).toBe(ARX_SWAP_FEE_BASIS_POINTS)
    expect(args[9]).toBe(ARX_PUBLIC_TREASURY_ADDRESSES.thorchain)
    expect(args[11]).toBe(SOURCE)

    await runtime.quote({
      sourceAsset: getThorchainAsset('btc-bitcoin')!,
      destinationAsset: getThorchainAsset('eth-ethereum')!,
      amountThorAtomic: 1_000_000n,
      destinationAddress: SOURCE,
      liquidityToleranceBasisPoints: 50
    })
    expect(client.getSwapQuote.mock.calls[1]?.[8]).toBeUndefined()
    expect(client.getSwapQuote.mock.calls[1]?.[9]).toBeUndefined()
    expect(arxThorMayaAffiliateBasisPoints('bitcoin')).toBe(0)
    expect(arxThorMayaAffiliateBasisPoints('utxo-product')).toBe(0)
    expect(arxThorMayaAffiliateBasisPoints('evm')).toBe(
      ARX_SWAP_FEE_BASIS_POINTS
    )
  })

  it('cross-checks the executable quote with the keyless official verifier', async () => {
    const primary = snapshot('https://gateway.liquify.com/chain/thorchain_api')
    const fetch = verifierFetch({
      structuredContent: { data: verifiedQuote(primary) }
    })
    const verifier = new ThorchainMcpVerifier({ fetch } as never)
    await expect(
      verifier.verify({
        sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
        destinationAsset: getThorchainAsset('btc-bitcoin')!,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        primary
      })
    ).resolves.toMatchObject({
      chain: 'ETH',
      inboundAddress: VAULT,
      router: ROUTER
    })
    expect(fetch).toHaveBeenCalledWith(
      'https://mcp.thorchain.org/mcp',
      expect.objectContaining({ method: 'POST' })
    )
    const quoteRequest = fetch.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)))
      .find((request) => request.method === 'tools/call')
    expect(quoteRequest.params).toEqual({
      name: 'quote_swap',
      arguments: {
        from_asset: 'ETH.ETH',
        to_asset: 'BTC.BTC',
        amount: 1_000_000
      }
    })
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe('https://mcp.thorchain.org/mcp')
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' })
      if (init?.method === 'POST') {
        const accept = new Headers(init.headers).get('accept')
        expect(accept).toContain('text/event-stream')
        expect(accept).toContain('application/json')
      }
    }
  })

  it('verifies a Litecoin destination without the upstream optional-address rejection', async () => {
    const base = snapshot('https://primary.example')
    const primary = {
      ...base,
      quote: { ...base.quote, fees: { ...base.quote.fees, asset: 'LTC.LTC' } }
    }
    const fetch = verifierFetch({ structuredContent: { data: {
      ...verifiedQuote(primary),
      fees: { asset: 'LTC.LTC', affiliate: '0', total: '1051' }
    } } }, 'sse')
    await expect(new ThorchainMcpVerifier({ fetch } as never).verify({
      sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
      destinationAsset: getThorchainAsset('ltc-litecoin')!,
      amountThorAtomic: 1_000_000n,
      destinationAddress: 'LW6HjAU6GL9fK2LZWUA6VZCzomTdrpx3nr',
      primary
    })).resolves.toMatchObject({ inboundAddress: VAULT, router: ROUTER })
    const quoteRequest = fetch.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)))
      .find((request) => request.method === 'tools/call')
    expect(quoteRequest.params.arguments).toEqual({
      from_asset: 'ETH.ETH', to_asset: 'LTC.LTC', amount: 1_000_000
    })
  })

  it.each(['structured', 'text'] as const)(
    'decodes the migrated verifier SSE %s quote through the official SDK',
    async (encoding) => {
      const quote = verifiedQuote()
      const fetch = verifierFetch(
        encoding === 'structured'
          ? { structuredContent: { data: quote } }
          : { content: [{ type: 'text', text: JSON.stringify({ data: quote }) }] },
        'sse'
      )
      await expect(
        new ThorchainMcpVerifier({ fetch } as never).verify({
          sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
          destinationAsset: getThorchainAsset('btc-bitcoin')!,
          amountThorAtomic: 1_000_000n,
          destinationAddress: BTC_DESTINATION,
          primary: snapshot('https://primary.example')
        })
      ).resolves.toMatchObject({ inboundAddress: VAULT, router: ROUTER })
    }
  )

  it.each([
    ['vault', { inbound_address: SOURCE }],
    ['router', { router: SOURCE }],
    ['output', { expected_amount_out: '10000' }],
    ['fee', { fees: { asset: 'BTC.BTC', affiliate: '0', total: '1' } }],
    ['expiry', { expiry: Math.floor(NOW / 1_000) + 900 }]
  ])('rejects a migrated verifier %s disagreement', async (_field, override) => {
    const fetch = verifierFetch(
      { structuredContent: { data: { ...verifiedQuote(), ...override } } },
      'sse'
    )
    await expect(
      new ThorchainMcpVerifier({ fetch } as never).verify({
        sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
        destinationAsset: getThorchainAsset('btc-bitcoin')!,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        primary: snapshot('https://primary.example')
      })
    ).rejects.toThrow('Independent THORChain quote verification disagreed')
  })

  it.each([0n, BigInt(Number.MAX_SAFE_INTEGER) + 1n])(
    'rejects an inexact or nonpositive verifier amount before network access',
    async (amountThorAtomic) => {
      const fetch = vi.fn()
      await expect(
        new ThorchainMcpVerifier({ fetch } as never).verify({
          sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
          destinationAsset: getThorchainAsset('btc-bitcoin')!,
          amountThorAtomic,
          destinationAddress: BTC_DESTINATION,
          primary: snapshot('https://primary.example')
        })
      ).rejects.toThrow('exact SDK integer range')
      expect(fetch).not.toHaveBeenCalled()
    }
  )

  it.each([307, 429])(
    'preserves HTTP %i verifier failure without following redirects',
    async (status) => {
      const fetch = vi.fn().mockResolvedValue(new Response(null, {
        status,
        headers: { location: 'https://unexpected.example/mcp', 'retry-after': '60' }
      }))
      await expect(
        new ThorchainMcpVerifier({ fetch } as never).verify({
          sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
          destinationAsset: getThorchainAsset('btc-bitcoin')!,
          amountThorAtomic: 1_000_000n,
          destinationAddress: BTC_DESTINATION,
          primary: snapshot('https://primary.example')
        })
      ).rejects.toThrow(`THORChain verifier returned ${status} (retry-after 60)`)
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  )

  it('rejects a verifier tool error even when it includes plausible quote fields', async () => {
    const fetch = verifierFetch(
      { isError: true, structuredContent: { data: verifiedQuote() } },
      'sse'
    )
    await expect(
      new ThorchainMcpVerifier({ fetch } as never).verify({
        sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
        destinationAsset: getThorchainAsset('btc-bitcoin')!,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        primary: snapshot('https://primary.example')
      })
    ).rejects.toThrow('THORChain verifier could not quote this route')
  })

  it('formats THORNode minimum rejections in exact source-asset units', async () => {
    const state = snapshot('https://one.example')
    const minimumError = new Error(
      'THORChain quote unavailable: amount less than min swap amount (recommended_min_amount_in: 206626)'
    )
    const client = {
      getSwapQuote: vi.fn().mockRejectedValue(minimumError),
      getInboundAddresses: vi.fn().mockResolvedValue(state.inboundAddresses),
      getPools: vi.fn().mockResolvedValue([
        state.sourcePool,
        state.destinationPool
      ]),
      getQueue: vi.fn().mockResolvedValue(state.queue),
      getLastBlock: vi.fn().mockResolvedValue(state.lastBlocks),
      getMimir: vi.fn().mockResolvedValue(state.mimir),
      getTxData: vi.fn(),
      getTxDetail: vi.fn()
    } satisfies ThorchainNodeClient
    const runtime = new ThorchainRuntime([
      { endpoint: 'https://one.example', client },
      {
        endpoint: 'https://two.example',
        client: { ...client, getSwapQuote: vi.fn().mockRejectedValue(minimumError) }
      }
    ])

    await expect(
      runtime.quote({
        sourceAsset: getThorchainEvmAsset('eth-ethereum')!,
        destinationAsset: getThorchainAsset('btc-bitcoin')!,
        amountThorAtomic: 1_000n,
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        liquidityToleranceBasisPoints: 50
      })
    ).rejects.toThrow(
      'THORChain input is below the safe refundable minimum of 0.00206626 ETH'
    )
    expect(client.getSwapQuote).toHaveBeenCalledTimes(2)
    expect(vi.mocked(client.getSwapQuote).mock.calls[1]?.[8]).toBeUndefined()
    expect(vi.mocked(client.getSwapQuote).mock.calls[1]?.[9]).toBeUndefined()
  })

  it('cross-checks a native RUNE quote without requiring a vault identity', async () => {
    const primary = nativeRuneSnapshot(
      'https://gateway.liquify.com/chain/thorchain_api'
    )
    const fetch = verifierFetch({
      structuredContent: {
        data: {
          expiry: primary.quote.expiry + 5,
          expected_amount_out: '500050',
          fees: { asset: 'ETH.ETH', affiliate: '0', total: '1051' }
        }
      }
    }, 'sse')
    const verifier = new ThorchainMcpVerifier({ fetch } as never)
    const verified = await verifier.verify({
      sourceAsset: getThorchainAsset('rune-thorchain')!,
      destinationAsset: getThorchainAsset('eth-ethereum')!,
      amountThorAtomic: 200_000_000n,
      destinationAddress: SOURCE,
      primary
    })
    expect(verified.chain).toBe('THOR')
    expect(verified).not.toHaveProperty('inboundAddress')
    expect(verified).not.toHaveProperty('router')
  })

  it('routes generated THORNode bindings through ARX transport and preserves upstream halt reasons', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 2,
          message:
            "failed to simulate swap: trading is halted, can't process swap"
        }),
        {
          status: 500,
          headers: { 'content-type': 'application/json' }
        }
      )
    )
    const client = new TransportThorchainNodeClient(
      'https://gateway.liquify.com/chain/thorchain_api',
      { fetch } as never
    )
    await expect(
      client.getSwapQuote(
        'ETH.ETH',
        'BTC.BTC',
        1_000_000,
        BTC_DESTINATION,
        1,
        1,
        undefined,
        50
      )
    ).rejects.toThrow(/trading is halted/u)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][0]).toContain('/thorchain/quote/swap?')
  })

  it('retries one transient proxy read without retrying deterministic simulation failures', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('socket reset'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ HALTCHAINGLOBAL: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      )
    const client = new TransportThorchainNodeClient(
      'https://gateway.liquify.com/chain/thorchain_api',
      { fetch } as never
    )
    await expect(client.getMimir()).resolves.toEqual({ HALTCHAINGLOBAL: 0 })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('ports the official SOL transfer plus signer-bound memo exactly', () => {
    const source = Keypair.fromSeed(new Uint8Array(32).fill(7))
    const vault = Keypair.fromSeed(new Uint8Array(32).fill(8)).publicKey
    const intent = {
      sourceAddress: source.publicKey.toBase58(),
      inboundAddress: vault.toBase58(),
      amountLamports: 1_000_000n,
      memo: `=:b:${BTC_DESTINATION}/${source.publicKey.toBase58()}:27969/1/0`,
      blockhash: Keypair.fromSeed(new Uint8Array(32).fill(9)).publicKey.toBase58(),
      lastValidBlockHeight: 123_456
    }
    const transaction = buildThorchainSolanaTransaction(intent)
    expect(() =>
      validateThorchainSolanaTransaction({ intent, transaction })
    ).not.toThrow()
    expect(
      calculateThorchainSolanaCommitment({
        intent,
        transaction,
        destinationOptionId: 'btc-bitcoin',
        destinationAddress: BTC_DESTINATION,
        amountOutMinimumThorAtomic: 27_969n
      })
    ).toMatch(/^0x[0-9a-f]{64}$/u)
    transaction.instructions[0] = SystemProgram.transfer({
      fromPubkey: source.publicKey,
      toPubkey: vault,
      lamports: 999_999n
    })
    expect(() =>
      validateThorchainSolanaTransaction({ intent, transaction })
    ).toThrow(/changed/u)
    source.secretKey.fill(0)
  })
  it.each(['recommendation', 'memo', 'uncollected'] as const)(
    're-quotes a %s fee restriction without changing the entered amount', async (reason) => {
      const state = snapshot('https://one.example')
      const getSwapQuote = vi.fn(async (...args: unknown[]) => {
        const affiliate = args[8]
        if (affiliate && reason === 'memo') {
          throw new Error('THORChain quote unavailable: generated memo too long for source chain')
        }
        return {
          ...state.quote,
          recommended_min_amount_in: reason === 'recommendation' ? '2000000' : '200000',
          fees: { ...state.quote.fees, affiliate: affiliate && reason !== 'uncollected' ? '50' : '0' },
          memo: affiliate ? state.quote.memo : `=:b:${BTC_DESTINATION}/${SOURCE}:27969/1/0`
        }
      })
      const client = {
        getSwapQuote,
        getInboundAddresses: vi.fn().mockResolvedValue(state.inboundAddresses),
        getPools: vi.fn().mockResolvedValue([state.sourcePool, state.destinationPool]),
        getQueue: vi.fn().mockResolvedValue(state.queue),
        getLastBlock: vi.fn().mockResolvedValue(state.lastBlocks),
        getMimir: vi.fn().mockResolvedValue(state.mimir), getTxData: vi.fn(), getTxDetail: vi.fn()
      } as ThorchainNodeClient
      const runtime = new ThorchainRuntime([
        { endpoint: 'https://one.example', client },
        { endpoint: 'https://two.example', client }
      ])
      const input = {
        sourceAsset: getThorchainAsset('eth-ethereum')!,
        destinationAsset: getThorchainAsset('btc-bitcoin')!,
        amountThorAtomic: 1_000_000n, destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE, liquidityToleranceBasisPoints: 50
      }
      const result = reconcileThorchainQuotes({
        ...input, snapshots: await runtime.quote(input), nowMs: NOW
      })
      expect(result.arxFee).toBeUndefined()
      expect(result.affiliateFeeThorAtomic).toBe(0n)
      expect(result.memo.split(':')).toHaveLength(4)
      expect(getSwapQuote.mock.calls.map((args) => args[2])).toEqual([1000000, 1000000, 1000000, 1000000])
      expect(getSwapQuote.mock.calls.slice(2).every((args) => args[8] === undefined && args[9] === undefined)).toBe(true)
      if (reason === 'recommendation') {
        // The fee recommendation cache must never block a smaller no-fee quote.
        const next = { ...input, amountThorAtomic: 500_000n }
        const nextResult = reconcileThorchainQuotes({ ...next, snapshots: await runtime.quote(next), nowMs: NOW })
        expect(nextResult.arxFee).toBeUndefined()
        expect(getSwapQuote.mock.calls.slice(-2).every((args) => args[2] === 500000 && args[8] === undefined)).toBe(true)
      }
    }
  )

  it('admits transparent ZEC both ways and rejects shielded ZEC on THORChain', () => {
    expect(THORCHAIN_PRODUCT_SOURCE_PAIRS.has('zec-unshielded-zcash->btc-bitcoin')).toBe(true)
    expect(THORCHAIN_BITCOIN_SOURCE_PAIRS.has('btc-bitcoin->zec-unshielded-zcash')).toBe(true)
    expect(getThorchainAsset('zec-zcash')).toBeUndefined()
    const source = getThorchainAsset('zec-unshielded-zcash')!
    const destination = getThorchainAsset('btc-bitcoin')!
    const transparent = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs'
    const noFee = (endpoint: string): ThorchainNodeSnapshot => {
      const value = snapshot(endpoint)
      return {
        ...value, affiliateBasisPoints: 0, useProtocolMinimum: true,
        quote: { ...value.quote, inbound_address: transparent, router: undefined,
          fees: { ...value.quote.fees, affiliate: '0' },
          recommended_min_amount_in: '1530000',
          memo: `=:b:${BTC_DESTINATION}:27969/1/0` },
        inboundAddresses: [{ chain: 'ZEC', address: transparent, gas_rate: '1', halted: false }],
        sourcePool: { ...value.sourcePool!, asset: 'ZEC.ZEC' }
      }
    }
    const snapshots = [noFee('https://one.example'), noFee('https://two.example')] as const
    const input = { snapshots, sourceAsset: source, destinationAsset: destination,
      amountThorAtomic: 500_000n, destinationAddress: BTC_DESTINATION, refundAddress: transparent, nowMs: NOW }
    expect(reconcileThorchainQuotes(input).arxFee).toBeUndefined()
    expect(() => reconcileThorchainQuotes({ ...input, amountThorAtomic: 1000n })).toThrow(/dust threshold/u)
    expect(() => reconcileThorchainQuotes({ ...input, snapshots: [snapshots[0], { ...snapshots[1], affiliateBasisPoints: 20 }] })).toThrow(/affiliate policy/u)
    expect(() => reconcileThorchainQuotes({ ...input, snapshots: snapshots.map((snapshot) => ({ ...snapshot,
      quote: { ...snapshot.quote, memo: snapshot.quote.memo + ':attacker:20' } })) as never })).toThrow(/memo shape/u)
  })

})
