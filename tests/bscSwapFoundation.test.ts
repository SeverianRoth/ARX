import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  Interface,
  Transaction,
  Wallet,
  getAddress,
  parseUnits,
  type JsonRpcProvider
} from 'ethers'
import { describe, expect, it, vi } from 'vitest'

import type {
  SwapExecutionCheckpoint,
  WalletPublicProfile
} from '../src/shared/wallet'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'
import {
  BLOCKRAZOR_FULL_PRIVACY_ENDPOINT,
  getBlockRazorProcessStatus,
  parseBlockRazorProcessResult,
  submitBlockRazorRawTransaction
} from '../src/main/swap/blockRazor'
import { BscPancakeAdapter } from '../src/main/swap/bscPancakeAdapter'
import { BscSwapService } from '../src/main/swap/bscSwapService'
import {
  BSC_SWAP_DEPLOYMENT,
  getBscSwapAsset
} from '../src/main/swap/bscSwapConfig'
import type {
  EthereumVenueQuote,
  PancakeV3Route
} from '../src/main/swap/ethereumSwapTypes'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'

const V3_ROUTER_INTERFACE = new Interface([
  'function exactInput((bytes path,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function unwrapWETH9WithFee(uint256 amountMinimum,address recipient,uint256 feeBips,address feeRecipient) payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)'
])

const owner = '0x000000000000000000000000000000000000dEaD'
const signer = new Wallet(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412a6d49b89d5d51b'
)

function venueQuote(route: PancakeV3Route): EthereumVenueQuote {
  const fromAsset = route.assets[0]
  const toAsset = route.assets[route.assets.length - 1]
  return {
    providerId: 'pancakeswap',
    deploymentId: BSC_SWAP_DEPLOYMENT.id,
    protocolVersion: 'v3',
    fromAsset,
    toAsset,
    amountIn: parseUnits('1', fromAsset.decimals),
    amountOut: parseUnits('2', toAsset.decimals),
    route,
    publicRoute: [],
    protocolFeeBasisPoints: 20,
    priceImpactBasisPoints: 0,
    swapGasEstimate: 150_000n,
    ...(fromAsset.native
      ? {}
      : {
          approvalSpender: BSC_SWAP_DEPLOYMENT.v3Router.address
        }),
    quoteBlock: 1
  }
}

describe('BSC direct-swap foundation', () => {
  it('advertises only the direct PancakeSwap BSC lane', () => {
    const service = new BscSwapService({} as never, {} as never)
    expect(service.getCapabilities()).toMatchObject({
      supportedNetworkIds: ['bsc'],
      supportedProviderIds: ['pancakeswap'],
      providersByNetwork: { bsc: ['pancakeswap'] }
    })
    service.dispose()
  })

  it('pins official PancakeSwap V3 contracts and BSC assets', () => {
    expect(BSC_SWAP_DEPLOYMENT).toMatchObject({
      chainId: 56,
      wrappedNative: getAddress(
        '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'
      ),
      v3FeeTiers: [100, 500, 2_500, 10_000]
    })
    expect(BSC_SWAP_DEPLOYMENT.v3Factory.address).toBe(
      getAddress('0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865')
    )
    expect(BSC_SWAP_DEPLOYMENT.v3Router.address).toBe(
      getAddress('0x1b81d678ffb9c0263b24a97847620c99d213eb14')
    )
    expect(getBscSwapAsset('bnb-bsc')).toMatchObject({
      symbol: 'BNB',
      native: true,
      decimals: 18
    })
    expect(getBscSwapAsset('usdt-bsc')).toMatchObject({
      symbol: 'USDT',
      native: false,
      decimals: 18
    })
  })

  it('atomically unwraps V3 WBNB output and pays the fixed public treasury', async () => {
    const usdt = getBscSwapAsset('usdt-bsc')!
    const bnb = getBscSwapAsset('bnb-bsc')!
    const route: PancakeV3Route = {
      kind: 'pancake-v3',
      assets: [usdt, bnb],
      pools: ['0x3333333333333333333333333333333333333333'],
      fees: [500],
      path:
        '0x55d398326f99059ff775485246999027b31979550001f4bb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'
    }
    const quote = venueQuote(route)
    const minimum = parseUnits('1.9', 18)
    const prepared = await new BscPancakeAdapter().prepare({
      provider: {} as JsonRpcProvider,
      signer,
      owner,
      quote,
      amountOutMinimum: minimum,
      deadline: 2_000_000_000,
      expiresAt: '2033-05-18T03:33:20.000Z'
    })
    expect(prepared.transaction.to).toBe(BSC_SWAP_DEPLOYMENT.v3Router.address)
    expect(prepared.transaction.value).toBe(0n)
    expect(prepared.approvalSpender).toBe(BSC_SWAP_DEPLOYMENT.v3Router.address)
    const multicall = V3_ROUTER_INTERFACE.decodeFunctionData(
      'multicall',
      prepared.transaction.data
    )
    const calls = multicall.data as string[]
    expect(calls).toHaveLength(2)
    const exactInput = V3_ROUTER_INTERFACE.decodeFunctionData(
      'exactInput',
      calls[0]
    )
    expect(exactInput.params.recipient).toBe(
      '0x0000000000000000000000000000000000000000'
    )
    const unwrap = V3_ROUTER_INTERFACE.decodeFunctionData(
      'unwrapWETH9WithFee',
      calls[1]
    )
    expect(unwrap.amountMinimum).toBe(minimum)
    expect(unwrap.recipient).toBe(getAddress(owner))
    expect(unwrap.feeBips).toBe(BigInt(ARX_SWAP_FEE_BASIS_POINTS))
    expect(unwrap.feeRecipient).toBe(ARX_PUBLIC_TREASURY_ADDRESSES.evm)
  })

  it('strictly parses the documented BlockRazor process states', () => {
    expect(
      parseBlockRazorProcessResult(
        '{"msg":"tx is pending","status":"pending"}'
      )
    ).toEqual({ status: 'pending', message: 'tx is pending' })
    expect(() =>
      parseBlockRazorProcessResult(
        '{"msg":"invented state","status":"unknown"}'
      )
    ).toThrow('invalid transaction status')
    expect(BLOCKRAZOR_FULL_PRIVACY_ENDPOINT).toBe(
      'https://bsc.blockrazor.xyz/fullprivacy'
    )
  })

  it('never accepts a relay submission without the signed hash or private status reconciliation', async () => {
    const raw = await signer.signTransaction({
      chainId: 56,
      type: 0,
      nonce: 0,
      gasPrice: 1n,
      gasLimit: 21_000n,
      to: owner,
      value: 0n
    })
    const hash = Transaction.from(raw).hash!
    const send = vi.fn(async (method: string) => {
      if (method === 'eth_sendRawTransaction') throw new Error('timeout')
      if (method === 'scutum_queryTxProcessStatus') {
        return '{"msg":"tx is pending","status":"pending"}'
      }
      throw new Error('unexpected method')
    })
    await expect(
      submitBlockRazorRawTransaction({ send } as unknown as JsonRpcProvider, raw)
    ).resolves.toBe(hash)
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      'eth_sendRawTransaction',
      'scutum_queryTxProcessStatus'
    ])
    expect(send.mock.calls[1]?.[1]).toEqual([hash.toLowerCase()])

    const failedSend = vi.fn(async (method: string) => {
      if (method === 'eth_sendRawTransaction') throw new Error('timeout')
      return '{"msg":"simulation error","status":"failed"}'
    })
    await expect(
      submitBlockRazorRawTransaction(
        { send: failedSend } as unknown as JsonRpcProvider,
        raw
      )
    ).rejects.toThrow('timeout')
  })

  it('queries BlockRazor status with the transaction hash, not signed bytes', async () => {
    const transactionHash = `0x${'ab'.repeat(32)}`
    const send = vi.fn(async () => ({
      msg: 'tx is included on chain',
      status: 'included'
    }))
    await expect(
      getBlockRazorProcessStatus(
        { send } as unknown as JsonRpcProvider,
        transactionHash.toUpperCase().replace(/^0X/u, '0x')
      )
    ).resolves.toEqual({
      message: 'tx is included on chain',
      status: 'included'
    })
    expect(send).toHaveBeenCalledWith('scutum_queryTxProcessStatus', [
      transactionHash
    ])
    await expect(
      getBlockRazorProcessStatus(
        { send } as unknown as JsonRpcProvider,
        '0xf84a'
      )
    ).rejects.toThrow('transaction hash')
  })

  it('removes a failed pre-broadcast checkpoint without opening any RPC', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-bsc-preflight-'))
    const store = new PublicStateStore(join(directory, 'state.json'))
    const timestamp = '2026-08-03T00:00:00.000Z'
    const checkpoint: SwapExecutionCheckpoint = {
      version: 2,
      id: '019fb847-c5f8-7a71-9b9a-13ab13164152',
      providerId: 'pancakeswap',
      networkId: 'bsc',
      owner,
      fromAssetOptionId: 'bnb-bsc',
      toAssetOptionId: 'usdt-bsc',
      amountIn: '0.001',
      amountOutQuoted: '0.58',
      amountOutMinimum: '0.57',
      createdAt: timestamp,
      updatedAt: timestamp,
      prepared: {
        commitment: `0x${'33'.repeat(32)}`,
        deploymentId: BSC_SWAP_DEPLOYMENT.id,
        inputToken: getBscSwapAsset('bnb-bsc')!.address,
        outputToken: getBscSwapAsset('usdt-bsc')!.address,
        transactionTo: BSC_SWAP_DEPLOYMENT.v3Router.address,
        transactionData: '0x1234',
        transactionValue: '1000000000000000',
        quoteBlock: 1,
        deadline: 2_000_000_000,
        expiresAt: '2033-05-18T03:33:20.000Z',
        mevEndpointMode: 'fullprivacy'
      },
      transactions: {}
    }
    await store.upsertSwapExecution(checkpoint)
    const forbiddenNetworkCall = vi.fn(async () => {
      throw new Error('Empty checkpoint cleanup must stay local')
    })
    const service = new BscSwapService(
      {
        fetch: forbiddenNetworkCall,
        connectTls: forbiddenNetworkCall,
        getEthersUrl: forbiddenNetworkCall
      } as never,
      store
    )

    await expect(
      service.getHistory({ evmAddress: owner } as WalletPublicProfile)
    ).resolves.toEqual([])
    expect(await store.getSwapExecutions()).toEqual([])
    expect(forbiddenNetworkCall).not.toHaveBeenCalled()
    service.dispose()
  })
})
