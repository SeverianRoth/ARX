import { describe, expect, it, vi } from 'vitest'

import type { WalletAssetCatalog } from '../src/shared/assets'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'
import {
  MAYACHAIN_BUILTIN_ASSETS,
  MAYACHAIN_BITCOIN_SOURCE_PAIRS,
  MAYACHAIN_EVM_SOURCE_PAIRS,
  MAYACHAIN_NATIVE_SOURCE_PAIRS,
  MAYACHAIN_ZCASH_SOURCE_PAIRS,
  resolveMayachainAsset
} from '../src/main/swap/mayachainConfig'
import {
  MayachainRuntime,
  TransportMayachainNodeClient,
  type MayachainNodeClient
} from '../src/main/swap/mayachainRuntime'
import { reconcileMayachainQuotes } from '../src/main/swap/mayachainValidation'

const SOURCE = '0x000000000000000000000000000000000000dEaD'
const VAULT = '0x2222222222222222222222222222222222222222'
const ROUTER = '0x3333333333333333333333333333333333333333'
const BTC_DESTINATION =
  'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'
const ZEC_UNIFIED =
  'u13j3q8q8f9hx2nx0w9l52dqksy4png7fgm0lqjh8ahn9enyvz5z9xnwzdcdjmpf756s2y88rnyr9px4f4k9w03sl6fr4vwsqcvg8ggfjx'
const MEMO_ADDRESS =
  'u1testmemoaddressxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
const NOW = 1_785_864_000_000

function mayaClient(
  expected = '28261',
  destination: 'bitcoin' | 'cacao' | 'ethereum' = 'bitcoin',
  nativeSource = false,
  nativeRecommendedMinimum = '2000000000'
): MayachainNodeClient {
  const nativeCacao = destination === 'cacao'
  const destinationAddress = nativeCacao
    ? ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
    : destination === 'ethereum'
      ? SOURCE
      : BTC_DESTINATION
  const refundAddress = nativeSource
    ? ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
    : SOURCE
  const destinationAsset = nativeCacao
    ? 'MAYA.CACAO'
    : destination === 'ethereum'
      ? 'ETH.ETH'
      : 'BTC.BTC'
  return {
    getSwapQuote: vi.fn().mockImplementation(async (_from, _to, _amount, _destination, _refund, _tolerance, affiliateBps) => ({
      ...(nativeSource ? {} : { inbound_address: VAULT }),
      inbound_confirmation_blocks: 2,
      inbound_confirmation_seconds: 24,
      outbound_delay_blocks: 0,
      outbound_delay_seconds: 0,
      fees: {
        asset: destinationAsset,
        affiliate: !affiliateBps ? '0' : '50',
        outbound: '993',
        liquidity: '58',
        total: !affiliateBps ? '1051' : '1101',
        slippage_bps: 19
      },
      ...(nativeSource ? {} : { router: ROUTER }),
      expiry: Math.floor(NOW / 1_000) + 600,
      warning: 'Do not cache',
      notes: nativeSource
        ? 'Broadcast the native MsgDeposit transaction'
        : 'Use depositWithExpiry',
      dust_threshold: '1000',
      recommended_min_amount_in: nativeSource
        ? nativeRecommendedMinimum
        : '200000',
      recommended_gas_rate: '30',
      memo: `=:${nativeCacao ? 'c' : destination === 'ethereum' ? 'e' : 'BTC.BTC'}:${destinationAddress}/${refundAddress}:27969/1/0${!affiliateBps ? '' : `:${ARX_PUBLIC_TREASURY_ADDRESSES.mayachain}:${affiliateBps}`}`,
      expected_amount_out: expected,
      max_streaming_quantity: 1,
      streaming_swap_blocks: 1,
      streaming_swap_seconds: 6,
      total_swap_seconds: 30
    })),
    getInboundAddresses: vi.fn().mockResolvedValue([
      {
        chain: 'ETH',
        address: VAULT,
        router: ROUTER,
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false,
        shielded_memo_config: undefined
      },
      {
        chain: 'ZEC',
        address: 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh',
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false,
        shielded_memo_config: {
          enabled: true,
          unified_address: MEMO_ADDRESS
        }
      }
    ]),
    getPools: vi.fn().mockResolvedValue([
      {
        asset: 'ETH.ETH',
        status: 'Available',
        balance_asset: '100000000000',
        balance_cacao: '200000000000'
      },
      {
        asset: 'BTC.BTC',
        status: 'Available',
        balance_asset: '10000000000',
        balance_cacao: '200000000000'
      }
    ]),
    getQueue: vi.fn().mockResolvedValue({
      swap: 20,
      outbound: 10,
      internal: 0,
      scheduled_outbound_value: '0',
      scheduled_outbound_clout: '0'
    }),
    getLastBlock: vi.fn().mockResolvedValue([
      {
        chain: 'ETH',
        last_observed_in: 100,
        last_signed_out: 99,
        mayachain: 27_000_000
      }
    ]),
    getMimir: vi.fn().mockResolvedValue({
      MAXTXOUTOFFSET: 200,
      MINSWAPSPERBLOCK: 50,
      HALTCHAINGLOBAL: 0
    }),
    getTxData: vi.fn(),
    getTxDetail: vi.fn()
  } as unknown as MayachainNodeClient
}

describe('MayaChain foundation', () => {
  it('maps every built-in ARX asset only to its exact live-pool identity', () => {
    const pools = new Set(
      MAYACHAIN_BUILTIN_ASSETS.map((asset) => asset.poolAsset.toUpperCase())
    )
    for (const asset of MAYACHAIN_BUILTIN_ASSETS) {
      expect(resolveMayachainAsset(asset.optionId, undefined, pools)).toBe(asset)
    }
    expect(
      resolveMayachainAsset('usdc-ethereum', undefined, new Set(['ETH.USDC']))
    ).toBeUndefined()
    expect(
      MAYACHAIN_BITCOIN_SOURCE_PAIRS.has('btc-bitcoin->zec-zcash')
    ).toBe(false)
    expect(MAYACHAIN_EVM_SOURCE_PAIRS.has('eth-ethereum->zec-zcash')).toBe(true)
    expect(MAYACHAIN_EVM_SOURCE_PAIRS.has('eth-ethereum->cacao-mayachain')).toBe(
      true
    )
    expect(MAYACHAIN_ZCASH_SOURCE_PAIRS.has('zec-zcash->btc-bitcoin')).toBe(true)
    expect(MAYACHAIN_ZCASH_SOURCE_PAIRS.has('zec-zcash->cacao-mayachain')).toBe(
      true
    )
    expect(
      MAYACHAIN_EVM_SOURCE_PAIRS.has('cacao-mayachain->eth-ethereum')
    ).toBe(false)
    expect(
      MAYACHAIN_NATIVE_SOURCE_PAIRS.has('cacao-mayachain->eth-ethereum')
    ).toBe(true)
    expect(
      MAYACHAIN_BITCOIN_SOURCE_PAIRS.size +
        MAYACHAIN_EVM_SOURCE_PAIRS.size +
        MAYACHAIN_ZCASH_SOURCE_PAIRS.size
    ).toBe(51)
  })

  it('admits a custom EVM token only through an exact contract pool match', () => {
    const id = 'custom-aaaaaaaaaaaaaaaaaaaaaaaa' as const
    const address = '0xafd091f140c21770f4e5d53d26b2859ae97555aa'
    const catalog: WalletAssetCatalog = {
      version: 1,
      hiddenAssetIds: [],
      customEvmNetworks: [],
      customAssets: [
        {
          id,
          protocol: 'evm-erc20',
          networkId: 'arbitrum',
          networkName: 'Arbitrum',
          environment: 'mainnet',
          adapterAssetId: `evm:erc20:${address.toLowerCase()}`,
          name: 'Gold',
          symbol: 'GLD',
          decimals: 18,
          accent: '#ffffff',
          createdAt: '2026-08-07T00:00:00.000Z',
          metadata: { contractAddress: address }
        }
      ]
    }
    expect(
      resolveMayachainAsset(
        id,
        catalog,
        new Set([`ARB.GLD-${address.toUpperCase()}`])
      )
    ).toMatchObject({ poolAsset: `ARB.GLD-${address.toUpperCase()}` })
    expect(
      resolveMayachainAsset(id, catalog, new Set(['ARB.GLD-0X0000000000000000000000000000000000000001']))
    ).toBeUndefined()
  })

  it('reconciles two independent MAYANodes without fabricated price data', async () => {
    const first = mayaClient()
    const second = mayaClient('28255')
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: first },
      { endpoint: 'https://two.example', client: second }
    ])
    const source = resolveMayachainAsset('eth-ethereum')!
    const destination = resolveMayachainAsset('btc-bitcoin')!
    const snapshots = await runtime.quote({
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 1_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      sourceAddress: SOURCE,
      liquidityToleranceBasisPoints: 50
    })
    const result = reconcileMayachainQuotes({
      snapshots,
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 1_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      nowMs: NOW
    })

    expect(result.expectedOutThorAtomic).toBe(28_255n)
    expect(result.inboundAddress).toBe(VAULT)
    expect(first.getSwapQuote).toHaveBeenCalledWith(
      'ETH.ETH',
      'BTC.BTC',
      1_000_000,
      BTC_DESTINATION,
      SOURCE,
      50,
      ARX_SWAP_FEE_BASIS_POINTS,
      ARX_PUBLIC_TREASURY_ADDRESSES.mayachain,
      SOURCE
    )
    await runtime.quote({
      sourceAsset: resolveMayachainAsset('btc-bitcoin')!,
      destinationAsset: resolveMayachainAsset('eth-ethereum')!,
      amountThorAtomic: 1_000_000n,
      destinationAddress: SOURCE,
      liquidityToleranceBasisPoints: 50
    })
    expect(first.getSwapQuote).toHaveBeenLastCalledWith(
      'BTC.BTC',
      'ETH.ETH',
      1_000_000,
      SOURCE,
      undefined,
      50,
      undefined,
      undefined,
      undefined
    )
    expect(snapshots[0].sourcePool).toEqual({
      asset: 'ETH.ETH',
      status: 'Available',
      balance_asset: '100000000000',
      balance_rune: '200000000000',
      short_code: 'e',
      trading_halted: false
    })
  })

  it('reconciles compact native CACAO output without inventing a CACAO pool', async () => {
    const first = mayaClient('162794313261634', 'cacao')
    const second = mayaClient('162794313261630', 'cacao')
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: first },
      { endpoint: 'https://two.example', client: second }
    ])
    const source = resolveMayachainAsset('eth-ethereum')!
    const destination = resolveMayachainAsset('cacao-mayachain')!
    const destinationAddress = ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
    const snapshots = await runtime.quote({
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 100_000_000n,
      destinationAddress,
      refundAddress: SOURCE,
      sourceAddress: SOURCE,
      liquidityToleranceBasisPoints: 50
    })
    const result = reconcileMayachainQuotes({
      snapshots,
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 100_000_000n,
      destinationAddress,
      refundAddress: SOURCE,
      nowMs: NOW
    })

    expect(snapshots[0].destinationPool).toBeUndefined()
    expect(result.expectedOutThorAtomic).toBe(162_794_313_261_630n)
    // MAYANode already returns native CACAO atomic units (1e10). Do not apply
    // THORChain's usual 1e8 quote conversion a second time.
    expect(result.expectedOutAtomic).toBe(162_794_313_261_630n)
    expect(result.memo).toContain('=:c:')
    expect(first.getSwapQuote).toHaveBeenCalledWith(
      'ETH.ETH',
      'MAYA.CACAO',
      100_000_000,
      destinationAddress,
      SOURCE,
      50,
      ARX_SWAP_FEE_BASIS_POINTS,
      ARX_PUBLIC_TREASURY_ADDRESSES.mayachain,
      SOURCE
    )
  })

  it('quotes native CACAO input in 10-decimal atomic units without a vault', async () => {
    const first = mayaClient('28261', 'ethereum', true)
    const second = mayaClient('28255', 'ethereum', true)
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: first },
      { endpoint: 'https://two.example', client: second }
    ])
    const source = resolveMayachainAsset('cacao-mayachain')!
    const destination = resolveMayachainAsset('eth-ethereum')!
    const refundAddress = ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
    const snapshots = await runtime.quote({
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 30_000_000_000n,
      destinationAddress: SOURCE,
      refundAddress,
      sourceAddress: refundAddress,
      liquidityToleranceBasisPoints: 50
    })
    const result = reconcileMayachainQuotes({
      snapshots,
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 30_000_000_000n,
      destinationAddress: SOURCE,
      refundAddress,
      nowMs: NOW
    })
    expect(result.expectedOutAtomic).toBe(282_550_000_000_000n)
    expect(result.minimumOutAtomic).toBe(279_690_000_000_000n)
    expect(result.inboundAddress).toBe(refundAddress)
    expect(result.router).toBeUndefined()
    expect(first.getSwapQuote).toHaveBeenCalledWith(
      'MAYA.CACAO',
      'ETH.ETH',
      30_000_000_000,
      SOURCE,
      refundAddress,
      50,
      ARX_SWAP_FEE_BASIS_POINTS,
      ARX_PUBLIC_TREASURY_ADDRESSES.mayachain,
      refundAddress
    )
  })

  it('waives the fee below the native CACAO recommendation while retaining exact 10-decimal input', async () => {
    const minimum = '2000000000000'
    const runtime = new MayachainRuntime([
      {
        endpoint: 'https://one.example',
        client: mayaClient('28261', 'ethereum', true, minimum)
      },
      {
        endpoint: 'https://two.example',
        client: mayaClient('28255', 'ethereum', true, minimum)
      }
    ])
    const source = resolveMayachainAsset('cacao-mayachain')!
    const destination = resolveMayachainAsset('eth-ethereum')!
    const refundAddress = ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
    const snapshots = await runtime.quote({
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 1_000_000_000_000n,
      destinationAddress: SOURCE,
      refundAddress,
      sourceAddress: refundAddress,
      liquidityToleranceBasisPoints: 50
    })
    const result = reconcileMayachainQuotes({
      snapshots, sourceAsset: source, destinationAsset: destination,
      amountThorAtomic: 1_000_000_000_000n, destinationAddress: SOURCE,
      refundAddress, nowMs: NOW
    })
    expect(result.affiliateFeeThorAtomic).toBe(0n)
    expect(result.arxFee).toBeUndefined()
    expect(result.memo.split(':')).toHaveLength(4)
  })

  it('re-quotes below the fee recommendation at the exact amount with no affiliate fields', async () => {
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: mayaClient() },
      { endpoint: 'https://two.example', client: mayaClient() }
    ])
    const sourceAsset = resolveMayachainAsset('eth-ethereum')!
    const destinationAsset = resolveMayachainAsset('btc-bitcoin')!
    const snapshots = await runtime.quote({
      sourceAsset,
      destinationAsset,
      amountThorAtomic: 100_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      liquidityToleranceBasisPoints: 50
    })
    const result = reconcileMayachainQuotes({
      snapshots, sourceAsset, destinationAsset,
      amountThorAtomic: 100_000n, destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE, nowMs: NOW
    })
    expect(result.arxFee).toBeUndefined()
    expect(result.affiliateFeeThorAtomic).toBe(0n)
    expect(result.memo.split(':')).toHaveLength(4)
  })

  it('discovers the exact ZEC to ETH minimum after generic MAYANode rejections', async () => {
    const clients = [mayaClient(), mayaClient()]
    for (const client of clients) {
      vi.mocked(client.getSwapQuote).mockImplementation(
        async (_from, _to, amount) => {
          if (amount === 1_000) {
            throw new Error(
              'MayaChain quote unavailable: amount less than dust threshold'
            )
          }
          return {
            recommended_min_amount_in: '4656787',
            dust_threshold: '10000'
          } as never
        }
      )
    }
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: clients[0] },
      { endpoint: 'https://two.example', client: clients[1] }
    ])
    const request = {
      sourceAsset: resolveMayachainAsset('zec-zcash')!,
      destinationAsset: resolveMayachainAsset('eth-ethereum')!,
      amountThorAtomic: 1_000n,
      destinationAddress: SOURCE,
      refundAddress: ZEC_UNIFIED,
      sourceAddress: ZEC_UNIFIED,
      liquidityToleranceBasisPoints: 50
    } as const

    await expect(runtime.quote(request)).rejects.toThrow(
      'MayaChain input is below the safe refundable minimum of 0.04656787 ZEC'
    )
    await expect(runtime.quote(request)).rejects.toThrow(
      'MayaChain input is below the safe refundable minimum of 0.04656787 ZEC'
    )
    for (const client of clients) {
      expect(client.getSwapQuote).toHaveBeenCalledTimes(6)
      expect(vi.mocked(client.getSwapQuote).mock.calls[2]?.[2]).toBe(
        100_000_000
      )
    }
  })

  it('fails closed when the two nodes disagree on the shielded Zcash deposit', async () => {
    const first = mayaClient()
    const second = mayaClient()
    vi.mocked(second.getInboundAddresses).mockResolvedValueOnce([
      {
        chain: 'ZEC',
        address: 't1differentVault1111111111111111111111',
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false,
        shielded_memo_config: {
          enabled: true,
          unified_address: MEMO_ADDRESS
        }
      }
    ] as never)
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: first },
      { endpoint: 'https://two.example', client: second }
    ])
    await expect(runtime.zcashDepositConfiguration()).rejects.toThrow(
      /disagree/u
    )
  })

  it('fails closed on the official Maya full-chain halt key', async () => {
    const first = mayaClient()
    const second = mayaClient()
    vi.mocked(first.getMimir).mockResolvedValueOnce({
      HALTETHCHAIN: 1
    } as never)
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: first },
      { endpoint: 'https://two.example', client: second }
    ])
    const sourceAsset = resolveMayachainAsset('eth-ethereum')!
    const destinationAsset = resolveMayachainAsset('btc-bitcoin')!
    const snapshots = await runtime.quote({
      sourceAsset,
      destinationAsset,
      amountThorAtomic: 1_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: SOURCE,
      liquidityToleranceBasisPoints: 50
    })
    expect(() =>
      reconcileMayachainQuotes({
        snapshots,
        sourceAsset,
        destinationAsset,
        amountThorAtomic: 1_000_000n,
        destinationAddress: BTC_DESTINATION,
        refundAddress: SOURCE,
        nowMs: NOW
      })
    ).toThrow(/HALTETHCHAIN/u)
  })

  it('delegates the 512-byte shielded Zcash memo and refund to MAYANode', async () => {
    const nodes = [mayaClient(), mayaClient()]
    for (const client of nodes) {
      vi.mocked(client.getSwapQuote).mockResolvedValue({
        inbound_address: 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh',
        inbound_confirmation_blocks: 1,
        inbound_confirmation_seconds: 75,
        outbound_delay_blocks: 4,
        outbound_delay_seconds: 24,
        fees: {
          asset: 'BTC.BTC',
          affiliate: '50',
          outbound: '1500',
          liquidity: '20110',
          total: '21660',
          slippage_bps: 36
        },
        expiry: Math.floor(NOW / 1_000) + 600,
        memo: `=:b:${BTC_DESTINATION}/${ZEC_UNIFIED}:7610349/1/0:${ARX_PUBLIC_TREASURY_ADDRESSES.mayachain}:${ARX_SWAP_FEE_BASIS_POINTS}`,
        expected_amount_out: '7648592',
        recommended_min_amount_in: '780200',
        recommended_gas_rate: '90000',
        total_swap_seconds: 99
      } as never)
      vi.mocked(client.getInboundAddresses).mockResolvedValue([
        {
          chain: 'ZEC',
          address: 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh',
          halted: false,
          global_trading_paused: false,
          chain_trading_paused: false,
          shielded_memo_config: {
            enabled: true,
            unified_address: MEMO_ADDRESS
          }
        }
      ] as never)
      vi.mocked(client.getPools).mockResolvedValue([
        {
          asset: 'ZEC.ZEC',
          status: 'Available',
          balance_asset: '100000000000',
          balance_cacao: '200000000000'
        },
        {
          asset: 'BTC.BTC',
          status: 'Available',
          balance_asset: '10000000000',
          balance_cacao: '200000000000'
        }
      ] as never)
      vi.mocked(client.getLastBlock).mockResolvedValue([
        {
          chain: 'ZEC',
          last_observed_in: 100,
          last_signed_out: 99,
          mayachain: 27_000_000
        }
      ] as never)
    }
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: nodes[0] },
      { endpoint: 'https://two.example', client: nodes[1] }
    ])
    const source = resolveMayachainAsset('zec-zcash')!
    const destination = resolveMayachainAsset('btc-bitcoin')!
    const snapshots = await runtime.quote({
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 1_000_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: ZEC_UNIFIED,
      sourceAddress: ZEC_UNIFIED,
      liquidityToleranceBasisPoints: 50
    })
    const result = reconcileMayachainQuotes({
      snapshots,
      sourceAsset: source,
      destinationAsset: destination,
      amountThorAtomic: 1_000_000_000n,
      destinationAddress: BTC_DESTINATION,
      refundAddress: ZEC_UNIFIED,
      nowMs: NOW
    })
    expect(nodes[0].getSwapQuote).toHaveBeenCalledWith(
      'ZEC.ZEC',
      'BTC.BTC',
      1_000_000_000,
      BTC_DESTINATION,
      ZEC_UNIFIED,
      50,
      ARX_SWAP_FEE_BASIS_POINTS,
      ARX_PUBLIC_TREASURY_ADDRESSES.mayachain,
      ZEC_UNIFIED
    )
    expect(result.memo).toContain(`/${ZEC_UNIFIED}:7610349/1/0`)
  })

  it('routes official generated MAYANode bindings through ARX transport', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ HALTCHAINGLOBAL: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )
    const client = new TransportMayachainNodeClient(
      'https://mayanode.mayachain.info',
      { fetch } as never
    )
    await expect(client.getMimir()).resolves.toEqual({ HALTCHAINGLOBAL: 0 })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][0]).toContain('/mayachain/mimir')
  })

  it('removes the EVM 0x prefix before MAYANode settlement lookup', async () => {
    const clients = [mayaClient(), mayaClient()]
    const transaction = { observed_tx: { tx: { id: 'AA'.repeat(32) } } }
    const details = { tx_id: 'AA'.repeat(32), out_txs: [] }
    for (const client of clients) {
      vi.mocked(client.getTxData).mockResolvedValue(transaction as never)
      vi.mocked(client.getTxDetail).mockResolvedValue(details as never)
    }
    const runtime = new MayachainRuntime([
      { endpoint: 'https://one.example', client: clients[0] },
      { endpoint: 'https://two.example', client: clients[1] }
    ])
    const hash = 'ab'.repeat(32)

    await runtime.transaction(`0x${hash}`)

    for (const client of clients) {
      expect(client.getTxData).toHaveBeenCalledWith(hash)
      expect(client.getTxDetail).toHaveBeenCalledWith(hash)
    }
  })

  it('surfaces deterministic 200-level MAYANode quote rejections', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'generated memo too long' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )
    const client = new TransportMayachainNodeClient(
      'https://mayanode.mayachain.info',
      { fetch } as never
    )
    await expect(
      client.getSwapQuote(
        'BTC.BTC',
        'ZEC.ZEC',
        10_000_000,
        MEMO_ADDRESS,
        undefined,
        50,
        ARX_SWAP_FEE_BASIS_POINTS,
        ARX_PUBLIC_TREASURY_ADDRESSES.mayachain,
        ZEC_UNIFIED
      )
    ).rejects.toThrow(/generated memo too long/u)
    expect(String(fetch.mock.calls[0][0])).toContain(
      `from_address=${ZEC_UNIFIED}`
    )
  })
})
