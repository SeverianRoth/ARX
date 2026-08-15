import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AbiCoder,
  type FetchCancelSignal,
  type FetchRequest,
  type GetUrlResponse,
  Interface,
  keccak256,
  Transaction,
  toUtf8Bytes,
  Wallet,
  type JsonRpcProvider
} from 'ethers'
import { describe, expect, it, vi } from 'vitest'

import type { EthereumSwapExecutionCheckpoint } from '../src/shared/wallet'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'
import type { NetworkTransport } from '../src/main/network/transport'
import {
  chooseGasAdjustedRoute,
  EthereumUniswapAdapter,
  selectGasAdjustedUniswapRoute
} from '../src/main/swap/ethereumUniswapAdapter'
import {
  ETHEREUM_SWAP_DEPLOYMENT,
  ETHEREUM_ZERO_ADDRESS,
  getEthereumSwapAsset
} from '../src/main/swap/ethereumSwapConfig'
import {
  assertEthereumCheckpointTransactionIntent,
  EthereumSwapService,
  reviewedSwapGasLimit,
  shouldRetryUncommittedSwapProvider
} from '../src/main/swap/ethereumSwapService'
import {
  assertPinnedContractSet,
  assertPinnedContractSetWithTransientRetry,
  calculatePinnedContractSetCommitment,
  calculatePreparedSwapCommitment,
  encodeV3Path,
  getV2ExactInputAmountOut
} from '../src/main/swap/ethereumSwapUtils'
import {
  assertProtectedTransactionLookupMatches,
  cancelProtectedTransaction,
  getProtectedPendingNonce,
  MEV_BLOCKER_FULL_PRIVACY_ENDPOINT,
  submitProtectedRawTransaction,
  withMevBlockerProvider
} from '../src/main/swap/mevBlocker'
import { EvmTransactionCoordinator } from '../src/main/wallet/evmTransactionCoordinator'
import {
  deriveEvmPrivateKey,
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import {
  estimatePriceImpactBasisPoints,
  priceImpactReferenceAmount
} from '../src/main/swap/uniswapV3Math'
import {
  buildUniversalRouterTransaction,
  UNIVERSAL_ROUTER_INTERFACE
} from '../src/main/swap/universalRouter'

const coder = AbiCoder.defaultAbiCoder()
const ERC20 = new Interface([
  'function approve(address spender,uint256 amount) returns (bool)'
])
const TEST_PRIVATE_KEY =
  keccak256(toUtf8Bytes('ARX deterministic unit test signer v1'))
const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

class MevBlockerTransport implements NetworkTransport {
  readonly calls: Array<{ url: string; method: string }> = []
  fetchCalls = 0
  tlsCalls = 0

  async fetch(): Promise<Response> {
    this.fetchCalls += 1
    throw new Error('Direct fetch is forbidden in the MEV Blocker test')
  }

  async connectTls(): Promise<never> {
    this.tlsCalls += 1
    throw new Error('Direct TLS is forbidden in the MEV Blocker test')
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    signal?.checkSignal()
    const payload = JSON.parse(
      request.body ? Buffer.from(request.body).toString('utf8') : ''
    ) as
      | { id: number | string; method: string }
      | Array<{ id: number | string; method: string }>
    const requests = Array.isArray(payload) ? payload : [payload]
    const responses = requests.map((item) => {
      this.calls.push({ url: request.url, method: item.method })
      if (item.method === 'eth_chainId') {
        return { jsonrpc: '2.0', id: item.id, result: '0x1' }
      }
      if (item.method === 'eth_blockNumber') {
        return { jsonrpc: '2.0', id: item.id, result: '0x1234' }
      }
      return {
        jsonrpc: '2.0',
        id: item.id,
        error: { code: -32601, message: 'Unconfigured test method' }
      }
    })
    return {
      statusCode: 200,
      statusMessage: 'OK',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(
        JSON.stringify(Array.isArray(payload) ? responses : responses[0])
      )
    }
  }
}

describe('Ethereum direct-swap foundation', () => {
  it('retries a transient quote-then-execution pinned-code read in place', async () => {
    const router = {
      address: '0x0000000000000000000000000000000000000001',
      source: 'test router'
    }
    const permit = {
      address: '0x0000000000000000000000000000000000000002',
      source: 'test permit'
    }
    const calls = new Map<string, number>()
    const callOrder: string[] = []
    let sequentialRetry = false
    let activeSequentialReads = 0
    let maximumActiveSequentialReads = 0
    const provider = {
      getBlockNumber: vi.fn(async () => {
        throw new Error('Pre-sign retry must not request another head')
      }),
      getCode: vi.fn(async (address: string, blockTag?: number) => {
        const attempt = (calls.get(address) ?? 0) + 1
        calls.set(address, attempt)
        callOrder.push(`${address}:${attempt}:${blockTag ?? 'latest'}`)
        if (address === router.address && attempt === 2) {
          throw Object.assign(new Error('Internal error'), {
            code: 'UNKNOWN_ERROR'
          })
        }
        if (sequentialRetry) {
          activeSequentialReads += 1
          maximumActiveSequentialReads = Math.max(
            maximumActiveSequentialReads,
            activeSequentialReads
          )
          await Promise.resolve()
          activeSequentialReads -= 1
        }
        return '0x6000'
      })
    } as unknown as JsonRpcProvider
    const wait = vi.fn(async () => {
      sequentialRetry = true
    })

    await assertPinnedContractSet(provider, [router, permit], 100)
    await assertPinnedContractSetWithTransientRetry(
      provider,
      [router, permit],
      { blockTag: 101, retryDelaysMs: [1_000, 3_000], wait }
    )

    expect(wait).toHaveBeenCalledTimes(1)
    expect(wait).toHaveBeenCalledWith(1_000)
    expect(calls.get(router.address)).toBe(3)
    expect(calls.get(permit.address)).toBe(3)
    expect(callOrder.slice(-2)).toEqual([
      `${router.address}:3:101`,
      `${permit.address}:3:101`
    ])
    expect(provider.getBlockNumber).not.toHaveBeenCalled()
    expect(provider.getCode).toHaveBeenNthCalledWith(1, router.address, 100)
    expect(provider.getCode).toHaveBeenNthCalledWith(2, permit.address, 100)
    expect(maximumActiveSequentialReads).toBe(1)
  })

  it('bounds transient pinned-code retries and never retries a code mismatch', async () => {
    const contract = {
      address: '0x0000000000000000000000000000000000000001',
      source: 'test router'
    }
    const transient = Object.assign(new Error('Internal error'), {
      code: 'UNKNOWN_ERROR'
    })
    const transientProvider = {
      getBlockNumber: vi.fn(async () => {
        throw new Error('Pre-sign retry must not request another head')
      }),
      getCode: vi.fn(async () => {
        throw transient
      })
    } as unknown as JsonRpcProvider
    const transientWait = vi.fn(async () => undefined)

    await expect(
      assertPinnedContractSetWithTransientRetry(
        transientProvider,
        [contract],
        {
          blockTag: 123,
          retryDelaysMs: [1_000, 3_000],
          wait: transientWait
        }
      )
    ).rejects.toBe(transient)
    expect(transientProvider.getCode).toHaveBeenCalledTimes(3)
    expect(transientProvider.getBlockNumber).not.toHaveBeenCalled()
    expect(transientProvider.getCode).toHaveBeenCalledWith(
      contract.address,
      123
    )
    expect(transientWait.mock.calls).toEqual([[1_000], [3_000]])

    const missingProvider = {
      getCode: vi.fn(async () => '0x')
    } as unknown as JsonRpcProvider
    const mismatchWait = vi.fn(async () => undefined)
    await expect(
      assertPinnedContractSetWithTransientRetry(
        missingProvider,
        [contract],
        {
          blockTag: 456,
          retryDelaysMs: [1_000, 3_000],
          wait: mismatchWait
        }
      )
    ).rejects.toThrow('not deployed at its pinned address')
    expect(missingProvider.getCode).toHaveBeenCalledTimes(1)
    expect(missingProvider.getCode).toHaveBeenCalledWith(
      contract.address,
      456
    )
    expect(mismatchWait).not.toHaveBeenCalled()
  })

  it('rejects an invalid explicit pinned-code block before any code read', async () => {
    const provider = {
      getBlockNumber: vi.fn(async () => -1),
      getCode: vi.fn(async () => '0x6000')
    } as unknown as JsonRpcProvider

    await expect(
      assertPinnedContractSetWithTransientRetry(
        provider,
        [
          {
            address: '0x0000000000000000000000000000000000000001',
            source: 'test router'
          }
        ],
        { blockTag: -1 }
      )
    ).rejects.toThrow('Pinned-contract validation block is invalid')
    expect(provider.getCode).not.toHaveBeenCalled()
  })

  it('refuses live gas or fee drift beyond the reviewed quote before signing', () => {
    expect(
      reviewedSwapGasLimit(80_000n, 20n, {
        gasLimit: 100_000n,
        maximumFeeWei: 2_000_000n
      })
    ).toBe(100_000n)
    expect(() =>
      reviewedSwapGasLimit(80_001n, 20n, {
        gasLimit: 100_000n,
        maximumFeeWei: 2_000_000n
      })
    ).toThrow('reviewed swap gas or fee limit')
    expect(() =>
      reviewedSwapGasLimit(80_000n, 21n, {
        gasLimit: 100_000n,
        maximumFeeWei: 2_000_000n
      })
    ).toThrow('reviewed swap gas or fee limit')
  })

  it('never masks a semantic pre-sign refusal with endpoint failover', async () => {
    const canRetry = vi.fn(async () => true)

    await expect(
      shouldRetryUncommittedSwapProvider(
        new Error('The transaction exceeds the reviewed swap gas or fee limit'),
        canRetry
      )
    ).resolves.toBe(false)
    expect(canRetry).not.toHaveBeenCalled()

    await expect(
      shouldRetryUncommittedSwapProvider(
        {
          code: 'CALL_EXCEPTION',
          info: { error: { code: -32046, message: 'Cannot fulfill request' } }
        },
        canRetry
      )
    ).resolves.toBe(true)
    expect(canRetry).toHaveBeenCalledTimes(1)
  })

  it('pins the exact deployed Universal Router 2.0.0 source boundary', () => {
    expect(ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address).toBe(
      '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af'
    )
    expect(ETHEREUM_SWAP_DEPLOYMENT.references).toMatchObject({
      universalRouterVersion: '2.0.0',
      universalRouterCommit: '3663f6db6e2fe121753cd2d899699c2dc75dca86',
      uniswapV4PeripheryCommit:
        '444c526b77d804590f0d7bc5a481af5a3277c952'
    })
  })

  it('uses deterministic local V2 math and V3 path encoding', () => {
    expect(getV2ExactInputAmountOut(1_000n, 100_000n, 200_000n)).toBe(1_974n)
    expect(
      encodeV3Path(
        [
          '0x0000000000000000000000000000000000000001',
          '0x0000000000000000000000000000000000000002'
        ],
        [500]
      )
    ).toBe(
      '0x00000000000000000000000000000000000000010001f40000000000000000000000000000000000000002'
    )
  })

  it('estimates price impact from a same-route marginal quote without floats', () => {
    expect(priceImpactReferenceAmount(1_000_000n, 6)).toBe(1_000n)
    expect(
      estimatePriceImpactBasisPoints(
        1_000_000n,
        990_000n,
        1_000n,
        1_000n
      )
    ).toBe(100)
  })

  it('selects a Uniswap route by enforceable output net of network gas', () => {
    const eth = getEthereumSwapAsset('eth-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const expensive = {
      route: {
        kind: 'uniswap-v2' as const,
        assets: [usdc, eth],
        pairs: ['0x0000000000000000000000000000000000000001']
      },
      amountOut: 1_000n,
      gasEstimate: 100n
    }
    const efficient = {
      route: {
        kind: 'uniswap-v2' as const,
        assets: [usdc, eth],
        pairs: ['0x0000000000000000000000000000000000000002']
      },
      amountOut: 999n,
      gasEstimate: 1n
    }
    expect(
      chooseGasAdjustedRoute(
        [expensive, efficient],
        1n,
        10n ** 16n,
        true
      )
    ).toBe(efficient)

    // Missing auxiliary native/output conversion data must not discard a
    // valid route; zero conversion falls back to the greatest amount out.
    expect(
      chooseGasAdjustedRoute(
        [expensive, efficient],
        1n,
        0n,
        false
      )
    ).toBe(expensive)

    expect(
      selectGasAdjustedUniswapRoute(
        [expensive, efficient],
        1n,
        10n ** 16n,
        true,
        (identity) =>
          identity.publicRoute[0]?.poolAddress ===
          '0x0000000000000000000000000000000000000001'
      )
    ).toBe(expensive)
    expect(() =>
      selectGasAdjustedUniswapRoute(
        [expensive, efficient],
        1n,
        10n ** 16n,
        true,
        () => false
      )
    ).toThrow('no route matching the reviewed commitment')
  })

  it('encodes exact Permit2 plus V3 execution without an unlimited approval', () => {
    const usdt = getEthereumSwapAsset('usdt-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const transaction = buildUniversalRouterTransaction({
      route: {
        kind: 'uniswap-v3',
        assets: [usdt, usdc],
        pools: ['0x0000000000000000000000000000000000000010'],
        fees: [100],
        path: encodeV3Path([usdt.address, usdc.address], [100])
      },
      owner: new Wallet(TEST_PRIVATE_KEY).address,
      amountIn: 1_000_000n,
      amountOutMinimum: 999_000n,
      deadline: 2_000_000_000,
      inputIsNative: false,
      outputIsNative: false,
      permit2: {
        permit: {
          details: {
            token: usdt.address,
            amount: 1_000_000n,
            expiration: 2_000_000_000,
            nonce: 7
          },
          spender: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
          sigDeadline: 2_000_000_000n
        },
        signature: `0x${'11'.repeat(65)}`
      }
    })
    const decoded = UNIVERSAL_ROUTER_INTERFACE.decodeFunctionData(
      'execute',
      transaction.data
    )
    expect(decoded[0]).toBe('0x0a00')
    expect(transaction.value).toBe(0n)
    expect(transaction.to).toBe(
      ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address
    )
  })

  it('pays the exact Uniswap output portion to the fixed public treasury', () => {
    const usdt = getEthereumSwapAsset('usdt-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const owner = new Wallet(TEST_PRIVATE_KEY).address
    const transaction = buildUniversalRouterTransaction({
      route: {
        kind: 'uniswap-v3',
        assets: [usdt, usdc],
        pools: ['0x0000000000000000000000000000000000000010'],
        fees: [100],
        path: encodeV3Path([usdt.address, usdc.address], [100])
      },
      owner,
      amountIn: 1_000_000n,
      amountOutMinimum: 999_000n,
      deadline: 2_000_000_000,
      inputIsNative: false,
      outputIsNative: false,
      outputFee: {
        basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
        recipient: ARX_PUBLIC_TREASURY_ADDRESSES.evm
      },
      permit2: {
        permit: {
          details: {
            token: usdt.address,
            amount: 1_000_000n,
            expiration: 2_000_000_000,
            nonce: 7
          },
          spender: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
          sigDeadline: 2_000_000_000n
        },
        signature: `0x${'11'.repeat(65)}`
      }
    })
    const [, inputs] = UNIVERSAL_ROUTER_INTERFACE.decodeFunctionData(
      'execute',
      transaction.data
    )
    const decoded = UNIVERSAL_ROUTER_INTERFACE.decodeFunctionData(
      'execute',
      transaction.data
    )
    expect(decoded[0]).toBe('0x0a000604')
    const [feeToken, feeRecipient, feeBips] = coder.decode(
      ['address', 'address', 'uint256'],
      (inputs as string[])[2]
    )
    expect(feeToken).toBe(usdc.address)
    expect(feeRecipient).toBe(ARX_PUBLIC_TREASURY_ADDRESSES.evm)
    expect(feeBips).toBe(BigInt(ARX_SWAP_FEE_BASIS_POINTS))
    const [sweepToken, sweepRecipient, netMinimum] = coder.decode(
      ['address', 'address', 'uint256'],
      (inputs as string[])[3]
    )
    expect(sweepToken).toBe(usdc.address)
    expect(sweepRecipient).toBe(owner)
    expect(netMinimum).toBe(997_002n)
  })

  it('encodes the pinned official V4 path, settle, and take actions for native one-hop input', () => {
    const eth = getEthereumSwapAsset('eth-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const transaction = buildUniversalRouterTransaction({
      route: {
        kind: 'uniswap-v4',
        assets: [eth, usdc],
        poolKeys: [{
          currency0: ETHEREUM_ZERO_ADDRESS,
          currency1: usdc.address,
          fee: 500,
          tickSpacing: 10,
          hooks: ETHEREUM_ZERO_ADDRESS
        }]
      },
      owner: new Wallet(TEST_PRIVATE_KEY).address,
      amountIn: 10n ** 15n,
      amountOutMinimum: 1n,
      deadline: 2_000_000_000,
      inputIsNative: true,
      outputIsNative: false
    })
    const decoded = UNIVERSAL_ROUTER_INTERFACE.decodeFunctionData(
      'execute',
      transaction.data
    )
    expect(decoded[0]).toBe('0x10')
    const v4Input = (decoded[1] as string[])[0]
    const [actions, actionInputs] = coder.decode(
      ['bytes', 'bytes[]'],
      v4Input
    )
    expect(actions).toBe('0x070b0e')
    const [swap] = coder.decode(
      [
        'tuple(address currencyIn,tuple(address intermediateCurrency,uint256 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 amountIn,uint128 amountOutMinimum)'
      ],
      actionInputs[0]
    )
    expect(swap.currencyIn).toBe(ETHEREUM_ZERO_ADDRESS)
    expect(swap.path).toHaveLength(1)
    expect([...swap.path[0]]).toEqual([
      usdc.address,
      500n,
      10n,
      ETHEREUM_ZERO_ADDRESS,
      '0x'
    ])
    expect(swap.amountIn).toBe(10n ** 15n)
    expect(swap.amountOutMinimum).toBe(1n)
    const settle = coder.decode(
      ['address', 'uint256', 'bool'],
      actionInputs[1]
    )
    expect(settle[0]).toBe(ETHEREUM_ZERO_ADDRESS)
    expect(settle[1]).toBe(0n)
    expect(settle[2]).toBe(true)
    const take = coder.decode(
      ['address', 'address', 'uint256'],
      actionInputs[2]
    )
    expect(take[0]).toBe(usdc.address)
    expect(take[1]).toBe(new Wallet(TEST_PRIVATE_KEY).address)
    expect(take[2]).toBe(0n)
    expect(transaction.value).toBe(10n ** 15n)
  })

  it('binds the quote-block pinned-code attestation into Uniswap preparation', async () => {
    const adapter = new EthereumUniswapAdapter()
    const eth = getEthereumSwapAsset('eth-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const quoteBlock = 123
    const contracts = [
      ETHEREUM_SWAP_DEPLOYMENT.universalRouter,
      ETHEREUM_SWAP_DEPLOYMENT.permit2,
      ETHEREUM_SWAP_DEPLOYMENT.v2Factory,
      ETHEREUM_SWAP_DEPLOYMENT.v3Factory,
      ETHEREUM_SWAP_DEPLOYMENT.v3QuoterV2,
      ETHEREUM_SWAP_DEPLOYMENT.v4Quoter
    ]
    const codeAttestation = {
      blockNumber: quoteBlock,
      commitment: calculatePinnedContractSetCommitment(contracts, quoteBlock)
    }
    const quote = {
      providerId: 'uniswap' as const,
      deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
      protocolVersion: 'v4' as const,
      fromAsset: eth,
      toAsset: usdc,
      amountIn: 10n ** 15n,
      amountOut: 1_000_000n,
      route: {
        kind: 'uniswap-v4' as const,
        assets: [eth, usdc],
        poolKeys: [{
          currency0: ETHEREUM_ZERO_ADDRESS,
          currency1: usdc.address,
          fee: 500,
          tickSpacing: 10,
          hooks: ETHEREUM_ZERO_ADDRESS
        }]
      },
      publicRoute: [{
        poolAddress: keccak256(toUtf8Bytes('deterministic V4 PoolId')),
        tokenInSymbol: 'ETH',
        tokenOutSymbol: 'USDC',
        feeBasisPoints: 5
      }],
      protocolFeeBasisPoints: 5,
      priceImpactBasisPoints: 0,
      swapGasEstimate: 150_000n,
      quoteBlock,
      codeAttestation
    }
    const wallet = new Wallet(TEST_PRIVATE_KEY)
    const request = {
      provider: {} as JsonRpcProvider,
      signer: wallet,
      owner: wallet.address,
      quote,
      amountOutMinimum: 990_000n,
      deadline: 2_000_000_000,
      expiresAt: '2033-05-18T03:33:20.000Z'
    }

    const prepared = await adapter.prepare(request)
    expect(prepared.codeAttestation).toEqual(codeAttestation)
    const committed = calculatePreparedSwapCommitment({
      chainId: 1,
      providerId: prepared.providerId,
      deploymentId: prepared.deploymentId,
      owner: prepared.owner,
      inputToken: prepared.fromAsset.address,
      outputToken: prepared.toAsset.address,
      amountIn: prepared.amountIn,
      amountOutMinimum: prepared.amountOutMinimum,
      transactionTo: String(prepared.transaction.to),
      transactionData: String(prepared.transaction.data),
      transactionValue: BigInt(prepared.transaction.value ?? 0),
      quoteBlock: prepared.quoteBlock,
      codeAttestation,
      deadline: prepared.deadline,
      expiresAt: prepared.expiresAt
    })
    expect(committed).not.toBe(
      calculatePreparedSwapCommitment({
        chainId: 1,
        providerId: prepared.providerId,
        deploymentId: prepared.deploymentId,
        owner: prepared.owner,
        inputToken: prepared.fromAsset.address,
        outputToken: prepared.toAsset.address,
        amountIn: prepared.amountIn,
        amountOutMinimum: prepared.amountOutMinimum,
        transactionTo: String(prepared.transaction.to),
        transactionData: String(prepared.transaction.data),
        transactionValue: BigInt(prepared.transaction.value ?? 0),
        quoteBlock: prepared.quoteBlock,
        deadline: prepared.deadline,
        expiresAt: prepared.expiresAt
      })
    )
    await expect(
      adapter.prepare({
        ...request,
        quote: {
          ...quote,
          codeAttestation: {
            ...codeAttestation,
            commitment: `0x${'00'.repeat(32)}`
          }
        }
      })
    ).rejects.toThrow('pinned-code attestation is invalid')
    expect(() =>
      calculatePinnedContractSetCommitment(
        [{ address: contracts[0].address, source: 'missing-hash test' }],
        quoteBlock
      )
    ).toThrow('needs a runtime hash')
  })

  it('rejects a persisted approval whose bytes differ from its commitment', async () => {
    const wallet = new Wallet(TEST_PRIVATE_KEY)
    const usdt = getEthereumSwapAsset('usdt-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const amountIn = 1_000_000n
    const amountOutMinimum = 990_000n
    const expiresAt = '2033-05-18T03:33:20.000Z'
    const prepared = {
      deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
      inputToken: usdt.address,
      outputToken: usdc.address,
      approvalSpender: ETHEREUM_SWAP_DEPLOYMENT.permit2.address,
      transactionTo: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
      transactionData: '0x1234',
      transactionValue: '0',
      quoteBlock: 1,
      deadline: 2_000_000_000,
      expiresAt,
      mevEndpointMode: 'fullprivacy' as const
    }
    const checkpoint: EthereumSwapExecutionCheckpoint = {
      version: 2,
      id: '00000000-0000-4000-8000-000000000001',
      providerId: 'uniswap',
      networkId: 'ethereum',
      owner: wallet.address,
      fromAssetOptionId: usdt.optionId,
      toAssetOptionId: usdc.optionId,
      amountIn: '1.0',
      amountOutQuoted: '1.0',
      amountOutMinimum: '0.99',
      createdAt: '2033-05-18T03:30:00.000Z',
      updatedAt: '2033-05-18T03:30:00.000Z',
      prepared: {
        ...prepared,
        commitment: calculatePreparedSwapCommitment({
          chainId: 1,
          providerId: 'uniswap',
          deploymentId: prepared.deploymentId,
          owner: wallet.address,
          inputToken: prepared.inputToken,
          outputToken: prepared.outputToken,
          amountIn,
          amountOutMinimum,
          transactionTo: prepared.transactionTo,
          transactionData: prepared.transactionData,
          transactionValue: 0n,
          quoteBlock: prepared.quoteBlock,
          deadline: prepared.deadline,
          expiresAt
        })
      },
      transactions: {}
    }
    const raw = await wallet.signTransaction({
      chainId: 1,
      nonce: 0,
      gasLimit: 60_000,
      gasPrice: 1,
      to: usdt.address,
      value: 0,
      data: ERC20.encodeFunctionData('approve', [
        prepared.approvalSpender,
        amountIn + 1n
      ])
    })
    expect(() =>
      assertEthereumCheckpointTransactionIntent(
        checkpoint,
        'approval',
        Transaction.from(raw)
      )
    ).toThrow(/does not match/iu)

    const revokeRaw = await wallet.signTransaction({
      chainId: 1,
      nonce: 1,
      gasLimit: 60_000,
      gasPrice: 1,
      to: usdt.address,
      value: 0,
      data: ERC20.encodeFunctionData('approve', [
        prepared.approvalSpender,
        0n
      ])
    })
    expect(() =>
      assertEthereumCheckpointTransactionIntent(
        checkpoint,
        'revoke',
        Transaction.from(revokeRaw)
      )
    ).not.toThrow()

    const swapRaw = await wallet.signTransaction({
      chainId: 1,
      nonce: 2,
      gasLimit: 250_000,
      gasPrice: 10,
      to: prepared.transactionTo,
      value: 0,
      data: prepared.transactionData
    })
    const swap = Transaction.from(swapRaw)
    const checkpointWithSwap: EthereumSwapExecutionCheckpoint = {
      ...checkpoint,
      transactions: {
        swap: {
          txHash: swap.hash!,
          rawTransaction: swapRaw,
          status: 'signed'
        }
      }
    }
    const cancelRaw = await wallet.signTransaction({
      chainId: 1,
      nonce: 2,
      gasLimit: 21_000,
      gasPrice: 12,
      to: wallet.address,
      value: 0,
      data: '0x'
    })
    expect(() =>
      assertEthereumCheckpointTransactionIntent(
        checkpointWithSwap,
        'cancel',
        Transaction.from(cancelRaw)
      )
    ).not.toThrow()

    const wrongNonceCancel = await wallet.signTransaction({
      chainId: 1,
      nonce: 3,
      gasLimit: 21_000,
      gasPrice: 12,
      to: wallet.address,
      value: 0,
      data: '0x'
    })
    expect(() =>
      assertEthereumCheckpointTransactionIntent(
        checkpointWithSwap,
        'cancel',
        Transaction.from(wrongNonceCancel)
      )
    ).toThrow(/same-nonce/iu)
  })

  it('serializes all work in one EVM account lane and releases after failure', async () => {
    const coordinator = new EvmTransactionCoordinator()
    const events: string[] = []
    let releaseFirst!: () => void
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const first = coordinator.runExclusive('ethereum', '0xAbC', async () => {
      events.push('first-start')
      markFirstStarted()
      await firstGate
      events.push('first-end')
    })
    const second = coordinator.runExclusive('ethereum', '0xabc', async () => {
      events.push('second')
      throw new Error('expected test failure')
    })
    await firstStarted
    expect(events).toEqual(['first-start'])
    releaseFirst()
    await first
    await expect(second).rejects.toThrow(/expected test failure/iu)
    await coordinator.runExclusive('ethereum', '0xABC', async () => {
      events.push('third')
    })
    expect(events).toEqual(['first-start', 'first-end', 'second', 'third'])
  })

  it('does not let read-only history recovery delete an active empty checkpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-history-swap-lane-'))
    const store = new PublicStateStore(join(directory, 'state.json'))
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const profile = derivePublicProfile(seed, {
      createdAt: '2026-08-02T00:00:00.000Z'
    })
    await store.setWalletProfile(profile)

    const eth = getEthereumSwapAsset('eth-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const amountIn = 1n
    const amountOutMinimum = 1n
    const deadline = Math.floor(Date.now() / 1_000) + 300
    const expiresAt = new Date(deadline * 1_000).toISOString()
    const transactionData = '0x1234'
    const checkpointId = '00000000-0000-4000-8000-000000000020'
    await store.upsertSwapExecution({
      version: 2,
      id: checkpointId,
      providerId: 'uniswap',
      networkId: 'ethereum',
      owner: profile.evmAddress,
      fromAssetOptionId: eth.optionId,
      toAssetOptionId: usdc.optionId,
      amountIn: '0.000000000000000001',
      amountOutQuoted: '0.000001',
      amountOutMinimum: '0.000001',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      prepared: {
        commitment: calculatePreparedSwapCommitment({
          chainId: 1,
          providerId: 'uniswap',
          deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
          owner: profile.evmAddress,
          inputToken: eth.address,
          outputToken: usdc.address,
          amountIn,
          amountOutMinimum,
          transactionTo: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
          transactionData,
          transactionValue: amountIn,
          quoteBlock: 1,
          deadline,
          expiresAt
        }),
        deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
        inputToken: eth.address,
        outputToken: usdc.address,
        transactionTo: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
        transactionData,
        transactionValue: amountIn.toString(),
        quoteBlock: 1,
        deadline,
        expiresAt,
        mevEndpointMode: 'fullprivacy'
      },
      transactions: {}
    })

    const coordinator = new EvmTransactionCoordinator()
    const service = new EthereumSwapService(
      new MevBlockerTransport(),
      store,
      undefined,
      coordinator
    )
    let releaseLane!: () => void
    let markLaneEntered!: () => void
    const laneEntered = new Promise<void>((resolve) => {
      markLaneEntered = resolve
    })
    const laneGate = new Promise<void>((resolve) => {
      releaseLane = resolve
    })
    const activeExecution = coordinator.runExclusive(
      'ethereum',
      profile.evmAddress,
      async () => {
        markLaneEntered()
        await laneGate
      }
    )
    await laneEntered

    const history = service.getHistory(profile)
    const outcome = await Promise.race([
      history.then(() => 'recovered' as const),
      new Promise<'waiting'>((resolve) => {
        setTimeout(() => resolve('waiting'), 25)
      })
    ])
    const checkpointBeforeRelease = await store.getSwapExecutions()
    releaseLane()
    await activeExecution
    await history

    expect(outcome).toBe('waiting')
    expect(checkpointBeforeRelease.map((entry) => entry.id)).toEqual([
      checkpointId
    ])
    expect(await store.getSwapExecutions()).toEqual([])
    seed.fill(0)
  })

  it('resolves an expired protected swap with a persisted same-nonce cancellation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-ethereum-swap-'))
    const store = new PublicStateStore(join(directory, 'state.json'))
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const profile = derivePublicProfile(seed, {
      createdAt: '2026-08-02T00:00:00.000Z'
    })
    await store.setWalletProfile(profile)

    const signerKey = deriveEvmPrivateKey(seed)
    const signer = new Wallet(`0x${signerKey.toString('hex')}`)
    signerKey.fill(0)
    const eth = getEthereumSwapAsset('eth-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const amountIn = 1n
    const amountOutMinimum = 1n
    const deadline = Math.floor(Date.now() / 1_000) - 60
    const expiresAt = new Date(deadline * 1_000).toISOString()
    const transactionData = '0x1234'
    const originalRaw = await signer.signTransaction({
      chainId: 1,
      nonce: 7,
      gasLimit: 250_000n,
      gasPrice: 100n,
      to: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
      value: amountIn,
      data: transactionData
    })
    const original = Transaction.from(originalRaw)
    const checkpointId = '00000000-0000-4000-8000-000000000010'
    const checkpoint: EthereumSwapExecutionCheckpoint = {
      version: 2,
      id: checkpointId,
      providerId: 'uniswap',
      networkId: 'ethereum',
      owner: signer.address,
      fromAssetOptionId: eth.optionId,
      toAssetOptionId: usdc.optionId,
      amountIn: '0.000000000000000001',
      amountOutQuoted: '0.000001',
      amountOutMinimum: '0.000001',
      createdAt: new Date((deadline - 60) * 1_000).toISOString(),
      updatedAt: new Date((deadline - 60) * 1_000).toISOString(),
      prepared: {
        commitment: calculatePreparedSwapCommitment({
          chainId: 1,
          providerId: 'uniswap',
          deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
          owner: signer.address,
          inputToken: eth.address,
          outputToken: usdc.address,
          amountIn,
          amountOutMinimum,
          transactionTo: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
          transactionData,
          transactionValue: amountIn,
          quoteBlock: 1,
          deadline,
          expiresAt
        }),
        deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
        inputToken: eth.address,
        outputToken: usdc.address,
        transactionTo: ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address,
        transactionData,
        transactionValue: amountIn.toString(),
        quoteBlock: 1,
        deadline,
        expiresAt,
        mevEndpointMode: 'fullprivacy'
      },
      transactions: {
        swap: {
          txHash: original.hash!,
          rawTransaction: originalRaw,
          status: 'signed'
        }
      }
    }
    await store.upsertSwapExecution(checkpoint)

    let cancellation: Transaction | undefined
    const cancellationReceipt = () =>
      ({
        hash: cancellation?.hash,
        status: 1,
        blockNumber: 123
      }) as unknown as import('ethers').TransactionReceipt
    const publicProvider = {
      getTransactionReceipt: vi.fn(async (hash: string) =>
        cancellation?.hash?.toLowerCase() === hash.toLowerCase()
          ? cancellationReceipt()
          : null
      ),
      getTransactionCount: vi.fn().mockResolvedValue(7),
      getFeeData: vi.fn().mockResolvedValue({
        gasPrice: 90n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null
      })
    } as unknown as JsonRpcProvider
    const send = vi.fn(async (method: string, parameters: unknown[]) => {
      if (method === 'eth_getTransactionByHash') return null
      if (method === 'eth_cancelTransaction') return true
      if (method === 'eth_sendRawTransaction') {
        cancellation = Transaction.from(String(parameters[0]))
        return cancellation.hash
      }
      throw new Error(`Unexpected private provider method: ${method}`)
    })
    const privateProvider = {
      send,
      getTransactionReceipt: vi.fn().mockResolvedValue(null),
      waitForTransaction: vi.fn(async () => cancellationReceipt())
    } as unknown as JsonRpcProvider
    const providers = {
      withPublic: <T>(operation: (provider: JsonRpcProvider) => Promise<T>) =>
        operation(publicProvider),
      withPrivate: <T>(operation: (provider: JsonRpcProvider) => Promise<T>) =>
        operation(privateProvider)
    }
    const service = new EthereumSwapService(
      new MevBlockerTransport(),
      store,
      undefined,
      new EvmTransactionCoordinator(),
      providers
    )

    const executionSeed = Buffer.from(seed)
    await expect(
      service.execute(
        profile,
        executionSeed,
        '00000000-0000-4000-8000-000000000011'
      )
    ).rejects.toThrow(/quote expired/iu)

    expect(executionSeed.every((value) => value === 0)).toBe(true)
    expect(await store.getSwapExecutions()).toEqual([])
    expect(send).toHaveBeenCalledWith('eth_cancelTransaction', [original.hash])
    expect(cancellation).toBeDefined()
    expect(cancellation?.nonce).toBe(original.nonce)
    expect(cancellation?.to?.toLowerCase()).toBe(signer.address.toLowerCase())
    expect(cancellation?.value).toBe(0n)
    expect(cancellation?.data).toBe('0x')
    expect(cancellation?.gasLimit).toBe(21_000n)
    expect(cancellation?.gasPrice).toBe(113n)
    seed.fill(0)
  })
})

describe('MEV Blocker fail-closed sender', () => {
  it('binds every provider call to the ARX transport and fixed full-privacy URL', async () => {
    const transport = new MevBlockerTransport()
    await expect(
      withMevBlockerProvider(transport, (provider) => provider.getBlockNumber())
    ).resolves.toBe(0x1234)
    expect(transport.calls).toEqual([
      { url: MEV_BLOCKER_FULL_PRIVACY_ENDPOINT, method: 'eth_chainId' },
      { url: MEV_BLOCKER_FULL_PRIVACY_ENDPOINT, method: 'eth_blockNumber' }
    ])
    expect(transport.fetchCalls).toBe(0)
    expect(transport.tlsCalls).toBe(0)
  })

  it('uses the selected full-privacy endpoint and validates pending nonce', async () => {
    expect(MEV_BLOCKER_FULL_PRIVACY_ENDPOINT).toBe(
      'https://rpc.mevblocker.io/fullprivacy'
    )
    const send = vi.fn().mockResolvedValue('0x2a')
    const nonce = await getProtectedPendingNonce(
      { send } as unknown as JsonRpcProvider,
      new Wallet(TEST_PRIVATE_KEY).address
    )
    expect(nonce).toBe(42)
    expect(send).toHaveBeenCalledWith('eth_getTransactionCount', [
      new Wallet(TEST_PRIVATE_KEY).address,
      'pending'
    ])
  })

  it('requires an explicit MEV Blocker cancellation acknowledgement', async () => {
    const hash = `0x${'11'.repeat(32)}`
    const send = vi.fn().mockResolvedValue(true)
    await expect(
      cancelProtectedTransaction(
        { send } as unknown as JsonRpcProvider,
        hash
      )
    ).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledWith('eth_cancelTransaction', [hash])

    await expect(
      cancelProtectedTransaction(
        {
          send: vi.fn().mockResolvedValue(false)
        } as unknown as JsonRpcProvider,
        hash
      )
    ).rejects.toThrow(/did not acknowledge/iu)
  })

  it('submits exact signed bytes and rejects a relay hash mismatch', async () => {
    const wallet = new Wallet(TEST_PRIVATE_KEY)
    const raw = await wallet.signTransaction({
      chainId: 1,
      nonce: 0,
      gasLimit: 21_000,
      gasPrice: 1,
      to: '0x0000000000000000000000000000000000000001',
      value: 1
    })
    const send = vi
      .fn()
      .mockResolvedValueOnce(`0x${'22'.repeat(32)}`)
      .mockResolvedValueOnce(null)
    await expect(
      submitProtectedRawTransaction(
        { send } as unknown as JsonRpcProvider,
        raw
      )
    ).rejects.toThrow(/wrong transaction hash/iu)
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      'eth_sendRawTransaction',
      'eth_getTransactionByHash'
    ])
  })

  it('authenticates every observable private transaction lookup field', async () => {
    const wallet = new Wallet(TEST_PRIVATE_KEY)
    const raw = await wallet.signTransaction({
      chainId: 1,
      nonce: 7,
      gasLimit: 50_000,
      gasPrice: 3,
      to: '0x0000000000000000000000000000000000000001',
      value: 2,
      data: '0x1234'
    })
    const signed = Transaction.from(raw)
    const lookup = {
      hash: signed.hash,
      chainId: '0x1',
      from: signed.from,
      nonce: '0x7',
      to: signed.to,
      input: signed.data,
      value: '0x2'
    }
    expect(() =>
      assertProtectedTransactionLookupMatches(signed, lookup)
    ).not.toThrow()
    expect(() =>
      assertProtectedTransactionLookupMatches(signed, {
        ...lookup,
        input: '0x5678'
      })
    ).toThrow(/does not match/iu)

    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('response lost after relay acceptance'))
      .mockResolvedValueOnce(lookup)
    await expect(
      submitProtectedRawTransaction(
        { send } as unknown as JsonRpcProvider,
        raw
      )
    ).resolves.toBe(signed.hash)
  })
})
