import { Interface, Transaction, Wallet, ZeroAddress } from 'ethers'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID
} from '@solana/spl-token'
import { PublicKey } from '@solana/web3.js'
import {
  createSwiftOrderHash,
  createSwiftRandomKey
} from '@mayanfinance/swap-sdk'
import { describe, expect, it, vi } from 'vitest'

import {
  assertMayanSolanaReferrerReady,
  buildMayanEvmSourcePayload,
  createMayanAutomaticEvmRouteAdapters,
  estimateMayanEvmSourceGas,
  mayanArxFeeDisclosure,
  mayanEnforceableMinimumAtomic,
  mayanEffectiveEvmSourceDeadlineMs,
  mayanEvmReferrerBasisPoints,
  mayanEvmSourceTransactionDeadlineMs,
  mayanExecutionSourceGasLimit,
  mayanExpectedGasPrice,
  mayanFailureMessage,
  mayanOrderHashFor,
  mayanProviderFeeBps,
  mayanQuoteOptions,
  mayanSolanaReferrerInitializationInstruction,
  normalizeMayanEvmSourceExpiry,
  type MayanAutomaticRoutePolicy,
  validateMayanAutomaticQuote
} from '../src/main/swap/mayanAutomaticEvmRouteAdapter'
import {
  MAYAN_EVM_GAS_ESTIMATE_API,
  MAYAN_FORWARDER_ADDRESS
} from '../src/main/swap/mayanSwiftConfig'
import { getMayanAutomaticAsset } from '../src/main/swap/mayanAutomaticConfig'
import { createMayanAutomaticRouteAdapters } from '../src/main/swap/mayanAutomaticRouteAdapters'
import { getEvmSwapAsset } from '../src/main/swap/evmSwapConfig'
import { mayanSourceReceiptBindsOrderHash } from '../src/main/swap/mayanSettlementTracker'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'
import type { UnifiedCrossChainSwapOperation } from '../src/shared/wallet'

const SOURCE = '0x000000000000000000000000000000000000dEaD'
const DESTINATION = '0x2222222222222222222222222222222222222222'
const ROUTER = '0x3333333333333333333333333333333333333333'
const SWIFT = '0x4444444444444444444444444444444444444444'
const MEMO = '0x00112233445566778899aabbccddeeff'

const FORWARDER = new Interface([
  'function swapAndForwardEth(uint256 amountIn,address swapProtocol,bytes swapData,address middleToken,uint256 minMiddleAmount,address mayanProtocol,bytes mayanData) payable'
])
const ZERO_EX_ALLOWANCE_HOLDER = new Interface([
  'function exec(address operator,address token,uint256 amount,address target,bytes data) payable'
])
const ZERO_EX_SETTLER = new Interface([
  'function execute((address recipient,address buyToken,uint256 minAmountOut) slippage,bytes[] actions,bytes32 zid) payable returns (bool)'
])
const ZERO_EX_ACTIONS = new Interface([
  'function NATIVE_CHECK(uint256 deadline,uint256 msgValue)'
])
const ZERO_EX_ALLOWANCE_HOLDER_ADDRESS =
  '0x0000000000001fF3684f28c67538d4D072C22734'

const policy: MayanAutomaticRoutePolicy = {
  providerId: 'mayan-swift',
  quoteTypes: ['SWIFT'],
  sourceAsset: () => true
}

describe('Mayan automatic EVM foundation', () => {
  it('repairs a legacy order identity only from the exact successful protocol receipt', () => {
    const orderHash = `0x${'ab'.repeat(32)}`
    const receipt = {
      status: 1,
      logs: [
        {
          address: SWIFT,
          topics: [`0x${'11'.repeat(32)}`, orderHash],
          data: '0x'
        }
      ]
    }
    expect(
      mayanSourceReceiptBindsOrderHash(receipt, SWIFT, orderHash)
    ).toBe(true)
    expect(
      mayanSourceReceiptBindsOrderHash(
        receipt,
        ROUTER,
        orderHash
      )
    ).toBe(false)
    expect(
      mayanSourceReceiptBindsOrderHash(
        { ...receipt, status: 0 },
        SWIFT,
        orderHash
      )
    ).toBe(false)
    expect(
      mayanSourceReceiptBindsOrderHash(
        {
          ...receipt,
          logs: [{ ...receipt.logs[0], topics: [`0x00${orderHash.slice(4)}`] }]
        },
        SWIFT,
        orderHash
      )
    ).toBe(false)
  })

  it('explains a provider no-route response without presenting it as an app failure', () => {
    expect(
      mayanFailureMessage({ code: 'NOT_FOUND', msg: 'Route not found' }, 'USDT')
    ).toBe('Mayan has no route for this pair and amount right now')
  })

  it('uses Mayan official gas estimation when wallet state blocks RPC simulation', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ estimatedGas: '142000', gasPrice: '120000000' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    await expect(
      estimateMayanEvmSourceGas(
        { estimateGas: vi.fn().mockRejectedValue(new Error('insufficient funds')) } as never,
        SOURCE,
        { to: ROUTER, data: '0x1234', value: 1n },
        {
          transport: { fetch } as never,
          chainId: 1,
          tokenIn: ZeroAddress
        }
      )
    ).resolves.toEqual({
      gas: 142_000n,
      gasPrice: 120_000_000n,
      fallback: false
    })
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0]?.[0]).toBe(MAYAN_EVM_GAS_ESTIMATE_API)
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      from: SOURCE,
      chainId: 1,
      tokenIn: ZeroAddress,
      value: '0x1',
      data: '0x1234',
      to: ROUTER,
      sdkVersion: '15_2_0'
    })
  })

  it('uses current gas price rather than presenting the EIP-1559 maximum cap', () => {
    expect(
      mayanExpectedGasPrice({
        gasPrice: 100n,
        maxFeePerGas: 250n
      })
    ).toBe(100n)
    expect(
      mayanExpectedGasPrice({
        officialGasPrice: 90n,
        gasPrice: 100n,
        maxFeePerGas: 250n
      })
    ).toBe(90n)
    expect(
      mayanExpectedGasPrice({
        gasPrice: 100n,
        maxFeePerGas: 250n,
        maxPriorityFeePerGas: 1n,
        minimumPriorityFeePerGas: 10n
      })
    ).toBe(109n)
    expect(
      mayanExpectedGasPrice({
        gasPrice: 245n,
        maxFeePerGas: 250n,
        maxPriorityFeePerGas: 1n,
        minimumPriorityFeePerGas: 10n
      })
    ).toBe(250n)
  })

  it('uses the embedded 0x source deadline and repairs legacy Mayan recovery state', async () => {
    const sourceDeadlineSeconds = 2_000_000_000n
    const bridgeDeadlineSeconds = sourceDeadlineSeconds + 4_200n
    const nativeCheck = ZERO_EX_ACTIONS.encodeFunctionData('NATIVE_CHECK', [
      sourceDeadlineSeconds,
      300_000_000_000_000n
    ])
    const settlerData = ZERO_EX_SETTLER.encodeFunctionData('execute', [
      [DESTINATION, ZeroAddress, 1n],
      [nativeCheck],
      `0x${'42'.repeat(32)}`
    ])
    const swapData = ZERO_EX_ALLOWANCE_HOLDER.encodeFunctionData('exec', [
      SOURCE,
      ZeroAddress,
      0n,
      '0x5555555555555555555555555555555555555555',
      settlerData
    ])
    const data = FORWARDER.encodeFunctionData('swapAndForwardEth', [
      300_000_000_000_000n,
      ZERO_EX_ALLOWANCE_HOLDER_ADDRESS,
      swapData,
      '0x6666666666666666666666666666666666666666',
      1n,
      SWIFT,
      '0x12345678'
    ])
    const transaction = {
      to: MAYAN_FORWARDER_ADDRESS,
      data,
      value: 300_000_000_000_000n
    }
    const sourceDeadlineMs = Number(sourceDeadlineSeconds * 1_000n)

    expect(mayanEvmSourceTransactionDeadlineMs(transaction)).toBe(
      sourceDeadlineMs
    )
    expect(
      mayanEffectiveEvmSourceDeadlineMs(
        { deadline64: bridgeDeadlineSeconds.toString() } as never,
        transaction
      )
    ).toBe(sourceDeadlineMs)

    const signer = new Wallet(`0x${'31'.repeat(32)}`)
    const rawTransaction = await signer.signTransaction({
      type: 2,
      chainId: 1,
      nonce: 1,
      ...transaction,
      gasLimit: 500_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n
    })
    const signed = Transaction.from(rawTransaction)
    const legacy = {
      sourceTransaction: {
        format: 'evm-raw-hex',
        txHash: signed.hash!,
        rawTransaction,
        nonce: 1,
        expiresAt: new Date(
          Number(bridgeDeadlineSeconds * 1_000n)
        ).toISOString()
      }
    } as unknown as UnifiedCrossChainSwapOperation
    const normalized = normalizeMayanEvmSourceExpiry(legacy)

    expect(normalized.sourceTransaction.expiresAt).toBe(
      new Date(sourceDeadlineMs).toISOString()
    )
    expect(normalizeMayanEvmSourceExpiry(normalized)).toBe(normalized)
  })

  it('uses the quote-validated source gas cap when an exact approval must confirm first', () => {
    const quote = {
      gas: {
        swapGasLimit: '850000'
      }
    } as never
    expect(
      mayanExecutionSourceGasLimit(quote, {
        intents: [
          {
            kind: 'approval',
            tokenAddress: SOURCE,
            spender: ROUTER,
            amount: 1n,
            gasLimit: 60_000n
          }
        ]
      })
    ).toBe(850_000n)
    expect(mayanExecutionSourceGasLimit(quote, { intents: [] })).toBeUndefined()
    expect(() =>
      mayanExecutionSourceGasLimit(
        { gas: {} } as never,
        {
          intents: [
            {
              kind: 'approval',
              tokenAddress: SOURCE,
              spender: ROUTER,
              amount: 1n,
              gasLimit: 60_000n
            }
          ]
        }
      )
    ).toThrow(/source gas limit/iu)
  })

  it('uses Mayan protocol basis points instead of dividing USD fees by token units', () => {
    expect(
      mayanProviderFeeBps(
        {
          protocolFeeUsd: 0.18,
          protocolBps: 3
        } as never,
        10_000_000_000_000_000_000n,
        18
      )
    ).toBe(3)
  })

  it('uses the exact SDK order minimum when the API display integer rounds by one', () => {
    expect(
      mayanEnforceableMinimumAtomic({
        type: 'SWIFT',
        toChain: 'ethereum',
        toToken: { decimals: 18 },
        minAmountOut: 1.00000001,
        minReceivedBaseUnits: '1000000009999999999'
      } as never)
    ).toBe(1_000_000_010_000_000_000n)
  })

  it('lets the MCTP quote API decide indirect input eligibility without registering WH', () => {
    const adapters = createMayanAutomaticEvmRouteAdapters(
      {} as never,
      {} as never,
      {} as never
    )
    const mctp = adapters.find((adapter) => adapter.providerId === 'mayan-mctp')!
    expect(mctp.supportedPairs.has('usdc-base->usdc-solana')).toBe(true)
    expect(mctp.supportedPairs.has('eth-ethereum->usdc-solana')).toBe(true)
    expect(adapters.map((adapter) => adapter.providerId)).not.toContain(
      'mayan-wormhole'
    )
  })

  it('composes the official Sui MCTP source and destination lanes', () => {
    const adapters = createMayanAutomaticRouteAdapters(
      {} as never,
      {} as never,
      {} as never,
      {} as never
    )
    const mctp = adapters.find((adapter) => adapter.providerId === 'mayan-mctp')!
    expect(mctp.supportedPairs.has('sui-sui->eth-ethereum')).toBe(true)
    expect(mctp.supportedPairs.has('eth-ethereum->sui-sui')).toBe(true)
    expect(mctp.supportedNetworkIds.has('sui-mainnet')).toBe(true)
  })

  it('allows SDK-quoted indirect Swift routes without a second hosted-router request', async () => {
    const sourceAsset = getMayanAutomaticAsset('eth-ethereum')!
    const destinationAsset = getMayanAutomaticAsset('bnb-bsc')!
    const middleAsset = getMayanAutomaticAsset('usdt-ethereum')!
    const amountIn = 2_000_000_000_000_000_000n
    const deadline = String(Math.floor(Date.now() / 1_000) + 30 * 60)
    const quote = validateMayanAutomaticQuote(
      {
        type: 'SWIFT',
        swiftVersion: 'V2',
        quoteId: 'indirect-swift-fixture',
        memoHex: MEMO,
        fromChain: 'ethereum',
        toChain: 'bsc',
        fromToken: {
          symbol: 'ETH',
          mint: ZeroAddress,
          contract: ZeroAddress,
          chainId: 1,
          wChainId: 2,
          decimals: 18,
          verified: true,
          standard: 'native'
        },
        toToken: {
          symbol: 'BNB',
          mint: ZeroAddress,
          contract: ZeroAddress,
          chainId: 56,
          wChainId: 4,
          decimals: 18,
          verified: true,
          standard: 'native'
        },
        effectiveAmountIn64: amountIn.toString(),
        expectedAmountOutBaseUnits: '6249000000000000000',
        minReceivedBaseUnits: '6200000000000000000',
        expectedAmountOut: 6.249,
        minAmountOut: 6.2,
        minReceived: 6.2,
        slippageBps: 50,
        gasDrop: 0,
        gasless: false,
        deadline64: deadline,
        referrerBps: 20,
        protocolBps: 0,
        priceImpact: null,
        etaSeconds: 3,
        bridgeFee: 0,
        swiftMayanContract: SWIFT,
        swiftInputContract: middleAsset.canonicalToken,
        swiftInputDecimals: middleAsset.decimals,
        minMiddleAmount: 6_200,
        evmSwapRouterAddress: ROUTER,
        evmSwapRouterCalldata: '0x12345678',
        swiftAuctionMode: 3,
        refundRelayerFee64: '1000',
        cancelRelayerFee64: '1000'
      },
      policy,
      sourceAsset,
      destinationAsset,
      amountIn,
      MEMO
    )

    const transaction = await buildMayanEvmSourcePayload(
      quote,
      sourceAsset,
      SOURCE,
      DESTINATION
    )
    const parsed = FORWARDER.parseTransaction({
      data: String(transaction.data),
      value: transaction.value
    })
    expect(parsed?.name).toBe('swapAndForwardEth')
    expect(parsed?.args[0]).toBe(amountIn)
    expect(parsed?.args[1]).toBe(ROUTER)
    expect(parsed?.args[2]).toBe('0x12345678')
    expect(parsed?.args[3]).toBe(middleAsset.canonicalToken)
    expect(parsed?.args[4]).toBe(6_200_000_000n)
    expect(parsed?.args[5]).toBe(SWIFT)
    expect(String(parsed?.args[6])).toMatch(/^0x[a-f0-9]{8,}$/u)
    expect(transaction.value).toBe(amountIn)
    expect(mayanQuoteOptions(policy).onlyDirect).toBe(false)
    expect(mayanArxFeeDisclosure(quote, sourceAsset)).toEqual({
      basisPoints: 20,
      assetSymbol: 'USDT',
      chargedOn: 'input',
      settlementLabel:
        'locked source USDT in Mayan fee manager after source unlock; separate withdrawal required',
      treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
    })
    const random = createSwiftRandomKey(quote).toString('hex')
    const orderHash = mayanOrderHashFor(quote, SOURCE, DESTINATION)
    expect(orderHash).toBe(
      `0x${createSwiftOrderHash(
        quote,
        SOURCE,
        DESTINATION,
        ARX_PUBLIC_TREASURY_ADDRESSES.evm,
        random,
        null
      ).toString('hex')}`
    )
    expect(orderHash).not.toBe(
      `0x${createSwiftOrderHash(
        quote,
        SOURCE,
        DESTINATION,
        null,
        random,
        null
      ).toString('hex')}`
    )
  })

  it('admits the SDK native-wrap Swift route only for the pinned wrapped native token', () => {
    const sourceAsset = getMayanAutomaticAsset('eth-ethereum')!
    const destinationAsset = getMayanAutomaticAsset('bnb-bsc')!
    const wrappedNative = getEvmSwapAsset(sourceAsset.optionId)!
    const amountIn = 2_000_000_000_000_000_000n
    const quote = {
      type: 'SWIFT' as const,
      swiftVersion: 'V2' as const,
      quoteId: 'native-wrap-swift-fixture',
      memoHex: MEMO,
      fromChain: sourceAsset.chainName,
      toChain: destinationAsset.chainName,
      fromToken: {
        symbol: sourceAsset.symbol,
        mint: '',
        contract: ZeroAddress,
        chainId: sourceAsset.chainId,
        wChainId: 2,
        decimals: sourceAsset.decimals,
        verified: true,
        standard: 'native' as const
      },
      toToken: {
        symbol: destinationAsset.symbol,
        mint: '',
        contract: ZeroAddress,
        chainId: destinationAsset.chainId,
        wChainId: 4,
        decimals: destinationAsset.decimals,
        verified: true,
        standard: 'native' as const
      },
      effectiveAmountIn64: amountIn.toString(),
      expectedAmountOutBaseUnits: '6249000000000000000',
      minReceivedBaseUnits: '6200000000000000000',
      expectedAmountOut: 6.249,
      minAmountOut: 6.2,
      minReceived: 6.2,
      slippageBps: 50,
      gasDrop: 0,
      gasless: false,
      deadline64: String(Math.floor(Date.now() / 1_000) + 30 * 60),
      referrerBps: 20,
      protocolBps: 0,
      priceImpact: null,
      etaSeconds: 3,
      bridgeFee: 0,
      swiftMayanContract: SWIFT,
      swiftInputContract: wrappedNative.address,
      swiftInputDecimals: wrappedNative.decimals,
      swiftWrapAndLock: true,
      minMiddleAmount: 1.99,
      evmSwapRouterAddress: ROUTER,
      evmSwapRouterCalldata: '0x12345678',
      swiftAuctionMode: 3,
      refundRelayerFee64: '1000',
      cancelRelayerFee64: '1000'
    }

    expect(() =>
      validateMayanAutomaticQuote(
        quote,
        policy,
        sourceAsset,
        destinationAsset,
        amountIn,
        MEMO
      )
    ).not.toThrow()
    const tokenSourceAsset = getMayanAutomaticAsset('usdt-ethereum')!
    const tokenAmountIn = 25_000_000n
    expect(() =>
      validateMayanAutomaticQuote(
        {
          ...quote,
          quoteId: 'token-to-native-wrap-swift-fixture',
          fromToken: {
            symbol: tokenSourceAsset.symbol,
            mint: '',
            contract: tokenSourceAsset.canonicalToken,
            chainId: tokenSourceAsset.chainId,
            wChainId: 2,
            decimals: tokenSourceAsset.decimals,
            verified: true,
            standard: 'erc20' as const
          },
          effectiveAmountIn64: tokenAmountIn.toString()
        },
        policy,
        tokenSourceAsset,
        destinationAsset,
        tokenAmountIn,
        MEMO
      )
    ).not.toThrow()
    expect(() =>
      validateMayanAutomaticQuote(
        { ...quote, swiftInputContract: ROUTER },
        policy,
        sourceAsset,
        destinationAsset,
        amountIn,
        MEMO
      )
    ).toThrow(/unreviewed source-side route/iu)
  })

  it('admits only the pinned official USDT0 Swift bridge inputs', () => {
    const destinationAsset = getMayanAutomaticAsset('bnb-bsc')!
    const cases = [
      {
        optionId: 'eth-optimism' as const,
        wormholeId: 24,
        input: '0x01bFF41798a0BcF287b996046Ca68b395DbC1071'
      },
      {
        optionId: 'hype-hyperevm' as const,
        wormholeId: 47,
        input: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'
      },
      {
        optionId: 'mon-monad' as const,
        wormholeId: 48,
        input: '0xe7cd86e13AC4309349F30B3435a9d337750fC82D'
      }
    ]

    for (const testCase of cases) {
      const sourceAsset = getMayanAutomaticAsset(testCase.optionId)!
      const amountIn = 25_000_000_000_000_000_000n
      const quote = {
        type: 'SWIFT' as const,
        swiftVersion: 'V2' as const,
        quoteId: `usdt0-${sourceAsset.networkId}-fixture`,
        memoHex: MEMO,
        fromChain: sourceAsset.chainName,
        toChain: destinationAsset.chainName,
        fromToken: {
          symbol: sourceAsset.symbol,
          mint: '',
          contract: ZeroAddress,
          chainId: sourceAsset.chainId,
          wChainId: testCase.wormholeId,
          decimals: sourceAsset.decimals,
          verified: true,
          standard: 'native' as const
        },
        toToken: {
          symbol: destinationAsset.symbol,
          mint: '',
          contract: ZeroAddress,
          chainId: destinationAsset.chainId,
          wChainId: 4,
          decimals: destinationAsset.decimals,
          verified: true,
          standard: 'native' as const
        },
        effectiveAmountIn64: amountIn.toString(),
        expectedAmountOutBaseUnits: '6249000000000000000',
        minReceivedBaseUnits: '6200000000000000000',
        expectedAmountOut: 6.249,
        minAmountOut: 6.2,
        minReceived: 6.2,
        slippageBps: 50,
        gasDrop: 0,
        gasless: false,
        deadline64: String(Math.floor(Date.now() / 1_000) + 30 * 60),
        referrerBps: 20,
        protocolBps: 0,
        priceImpact: null,
        etaSeconds: 3,
        bridgeFee: 0,
        swiftMayanContract: SWIFT,
        swiftInputContract: testCase.input,
        swiftInputDecimals: 6,
        swiftWrapAndLock: false,
        minMiddleAmount: 24.9,
        evmSwapRouterAddress: ROUTER,
        evmSwapRouterCalldata: '0x12345678',
        swiftAuctionMode: 3,
        refundRelayerFee64: '1000',
        cancelRelayerFee64: '1000'
      }

      expect(() =>
        validateMayanAutomaticQuote(
          quote,
          policy,
          sourceAsset,
          destinationAsset,
          amountIn,
          MEMO
        )
      ).not.toThrow()
      for (const altered of [
        { ...quote, swiftInputContract: ROUTER },
        { ...quote, swiftInputDecimals: 18 },
        { ...quote, swiftWrapAndLock: true }
      ]) {
        expect(() =>
          validateMayanAutomaticQuote(
            altered,
            policy,
            sourceAsset,
            destinationAsset,
            amountIn,
            MEMO
          )
        ).toThrow(/unreviewed source-side route/iu)
      }
    }
  })

  it('canonicalizes the short native Sui coin type returned by Mayan', () => {
    const sourceAsset = getMayanAutomaticAsset('eth-ethereum')!
    const destinationAsset = getMayanAutomaticAsset('sui-sui')!
    const middleAsset = getMayanAutomaticAsset('usdc-ethereum')!
    const amountIn = 50_000_000_000_000_000n
    const mctpPolicy: MayanAutomaticRoutePolicy = {
      providerId: 'mayan-mctp',
      quoteTypes: ['MCTP', 'FAST_MCTP'],
      sourceAsset: () => true
    }

    expect(() =>
      validateMayanAutomaticQuote(
        {
          type: 'MCTP',
          quoteId: 'short-sui-type-fixture',
          fromChain: sourceAsset.chainName,
          toChain: destinationAsset.chainName,
          fromToken: {
            symbol: sourceAsset.symbol,
            mint: '',
            contract: ZeroAddress,
            chainId: sourceAsset.chainId,
            wChainId: 2,
            decimals: sourceAsset.decimals,
            verified: true,
            standard: 'native'
          },
          toToken: {
            symbol: destinationAsset.symbol,
            mint: '',
            contract: '0x2::sui::SUI',
            chainId: destinationAsset.chainId,
            wChainId: 21,
            decimals: destinationAsset.decimals,
            verified: true,
            standard: 'suicoin'
          },
          effectiveAmountIn64: amountIn.toString(),
          expectedAmountOutBaseUnits: '1000000000',
          minReceivedBaseUnits: '990000000',
          expectedAmountOut: 1,
          minAmountOut: 0.99,
          minReceived: 0.99,
          slippageBps: 50,
          gasDrop: 0,
          gasless: false,
          deadline64: String(Math.floor(Date.now() / 1_000) + 30 * 60),
          referrerBps: 20,
          protocolBps: 3,
          priceImpact: null,
          etaSeconds: 15,
          bridgeFee: 0,
          redeemRelayerFee: 0,
          hasAuction: true,
          mctpMayanContract: SWIFT,
          mctpInputContract: middleAsset.canonicalToken,
          minMiddleAmount: 99,
          evmSwapRouterAddress: ROUTER,
          evmSwapRouterCalldata: '0x12345678'
        },
        mctpPolicy,
        sourceAsset,
        destinationAsset,
        amountIn
      )
    ).not.toThrow()
  })

  it('rejects fee-ineligible Standard MCTP but admits destination-auction, Fast, and explicit fee-free MCTP', async () => {
    const sourceAsset = getMayanAutomaticAsset('usdc-base')!
    const destinationAsset = getMayanAutomaticAsset('eth-ethereum')!
    const amountIn = 100_000_000n
    const deadline = String(Math.floor(Date.now() / 1_000) + 30 * 60)
    const mctpPolicy: MayanAutomaticRoutePolicy = {
      providerId: 'mayan-mctp',
      quoteTypes: ['MCTP', 'FAST_MCTP'],
      sourceAsset: () => true
    }
    const baseQuote = {
      type: 'MCTP' as const,
      quoteId: 'mctp-referrer-fixture',
      fromChain: sourceAsset.chainName,
      toChain: destinationAsset.chainName,
      fromToken: {
        symbol: sourceAsset.symbol,
        mint: '',
        contract: sourceAsset.canonicalToken,
        chainId: sourceAsset.chainId,
        wChainId: 30,
        decimals: sourceAsset.decimals,
        verified: true,
        standard: 'erc20' as const
      },
      toToken: {
        symbol: destinationAsset.symbol,
        mint: '',
        contract: ZeroAddress,
        chainId: destinationAsset.chainId,
        wChainId: 2,
        decimals: destinationAsset.decimals,
        verified: true,
        standard: 'native' as const
      },
      effectiveAmountIn64: amountIn.toString(),
      expectedAmountOutBaseUnits: '30000000000000000',
      minReceivedBaseUnits: '29000000000000000',
      expectedAmountOut: 0.03,
      minAmountOut: 0.029,
      minReceived: 0.029,
      slippageBps: 50,
      gasDrop: 0 as const,
      gasless: false as const,
      deadline64: deadline,
      referrerBps: 20 as const,
      protocolBps: 3,
      priceImpact: null,
      etaSeconds: 15,
      bridgeFee: 0,
      redeemRelayerFee: 0,
      mctpMayanContract: SWIFT,
      mctpInputContract: sourceAsset.canonicalToken
    }

    expect(() =>
      validateMayanAutomaticQuote(
        { ...baseQuote, hasAuction: false },
        mctpPolicy,
        sourceAsset,
        destinationAsset,
        amountIn
      )
    ).toThrow(/cannot collect the ARX fee without a destination swap/iu)

    const standard = validateMayanAutomaticQuote(
      { ...baseQuote, hasAuction: true },
      mctpPolicy,
      sourceAsset,
      destinationAsset,
      amountIn
    )
    const standardDisclosure = mayanArxFeeDisclosure(standard, sourceAsset)
    expect(standardDisclosure).toEqual({
      basisPoints: 20,
      assetSymbol: 'USDC',
      chargedOn: 'output',
      settlementLabel: 'destination USDC after completion',
      treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
    })
    expect(standardDisclosure).not.toHaveProperty('amount')

    expect(() =>
      validateMayanAutomaticQuote(
        {
          ...baseQuote,
          type: 'FAST_MCTP',
          quoteId: 'fast-mctp-referrer-fixture',
          hasAuction: false,
          fastMctpMayanContract: SWIFT,
          fastMctpInputContract: sourceAsset.canonicalToken
        },
        mctpPolicy,
        sourceAsset,
        destinationAsset,
        amountIn
      )
    ).not.toThrow()

    const feeFree = validateMayanAutomaticQuote(
      { ...baseQuote, referrerBps: 0, hasAuction: false },
      mctpPolicy,
      sourceAsset,
      destinationAsset,
      amountIn,
      undefined,
      0
    )
    expect(feeFree.referrerBps).toBe(0)
    await expect(
      buildMayanEvmSourcePayload(
        feeFree,
        sourceAsset,
        SOURCE,
        DESTINATION
      )
    ).resolves.toMatchObject({ chainId: sourceAsset.chainId })
    expect(() =>
      validateMayanAutomaticQuote(
        { ...baseQuote, referrerBps: 0, hasAuction: false },
        mctpPolicy,
        sourceAsset,
        destinationAsset,
        amountIn
      )
    ).toThrow(/reviewed ARX intent/iu)
  })

  it('admits a Solana Swift middle mint that is transient rather than a wallet asset', () => {
    const sourceAsset = getMayanAutomaticAsset('sol-solana')!
    const destinationAsset = getMayanAutomaticAsset('eth-ethereum')!
    const amountIn = 1_000_000_000n
    const deadline = String(Math.floor(Date.now() / 1_000) + 30 * 60)

    expect(() => validateMayanAutomaticQuote(
      {
        type: 'SWIFT',
        swiftVersion: 'V2',
        quoteId: 'solana-transient-middle-fixture',
        memoHex: MEMO,
        fromChain: 'solana',
        toChain: 'ethereum',
        fromToken: {
          symbol: 'SOL',
          mint: sourceAsset.canonicalToken,
          contract: ZeroAddress,
          chainId: 0,
          wChainId: 1,
          decimals: 9,
          verified: true,
          standard: 'native'
        },
        toToken: {
          symbol: 'ETH',
          mint: ZeroAddress,
          contract: ZeroAddress,
          chainId: 1,
          wChainId: 2,
          decimals: 18,
          verified: true,
          standard: 'native'
        },
        effectiveAmountIn64: amountIn.toString(),
        expectedAmountOutBaseUnits: '300000000000000000',
        minReceivedBaseUnits: '290000000000000000',
        expectedAmountOut: 0.3,
        minAmountOut: 0.29,
        minReceived: 0.29,
        slippageBps: 50,
        gasDrop: 0,
        gasless: false,
        deadline64: deadline,
        referrerBps: 20,
        protocolBps: 3,
        etaSeconds: 8,
        bridgeFee: 0,
        swiftMayanContract: 'mayan34VedncxdK2XobtvWFDXQASUTBXhUVzt2kKgny',
        swiftInputContract: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
        swiftInputDecimals: 8,
        minMiddleAmount: 0.29
      },
      policy,
      sourceAsset,
      destinationAsset,
      amountIn,
      MEMO
    )).not.toThrow()
  })

  it('rejects a Solana-referrer route when the public fee treasury ATA is absent', async () => {
    const sourceAsset = getMayanAutomaticAsset('sol-solana')!
    const checkedAddresses: PublicKey[] = []
    const connection = {
      async getAccountInfo(address: PublicKey) {
        checkedAddresses.push(address)
        return checkedAddresses.length === 1
          ? { owner: TOKEN_PROGRAM_ID }
          : null
      }
    }

    await expect(
      assertMayanSolanaReferrerReady(
        {
          type: 'SWIFT',
          swiftVersion: 'V2',
          fromChain: 'solana',
          toChain: 'ethereum',
          fromToken: {
            mint: sourceAsset.canonicalToken,
            contract: ZeroAddress
          },
          swiftInputContract:
            '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'
        } as never,
        sourceAsset,
        connection as never
      )
    ).rejects.toThrow(/Solana WETH token account initialized/iu)
    expect(checkedAddresses).toHaveLength(2)
  })

  it('temporarily requests fee-free EVM MCTP when the Solana USDC treasury ATA is absent', async () => {
    const destinationAsset = getMayanAutomaticAsset('sol-solana')!
    const mctpPolicy: MayanAutomaticRoutePolicy = {
      providerId: 'mayan-mctp',
      quoteTypes: ['MCTP', 'FAST_MCTP'],
      sourceAsset: () => true
    }
    const missingConnection = {
      calls: 0,
      async getAccountInfo(_address: PublicKey) {
        return missingConnection.calls++ === 0
          ? { owner: TOKEN_PROGRAM_ID }
          : null
      }
    }
    await expect(
      mayanEvmReferrerBasisPoints(
        mctpPolicy,
        destinationAsset,
        missingConnection as never
      )
    ).resolves.toBe(0)
    await expect(
      mayanEvmReferrerBasisPoints(
        policy,
        destinationAsset,
        { getAccountInfo: vi.fn() } as never
      )
    ).resolves.toBe(ARX_SWAP_FEE_BASIS_POINTS)
  })

  it('builds the exact idempotent treasury ATA initialization for a Solana source', async () => {
    const sourceAsset = getMayanAutomaticAsset('sol-solana')!
    const payer = new PublicKey(new Uint8Array(32).fill(7))
    const connection = {
      async getAccountInfo(_address: PublicKey) {
        return connection.calls++ === 0 ? { owner: TOKEN_PROGRAM_ID } : null
      },
      calls: 0
    }
    const instruction = await mayanSolanaReferrerInitializationInstruction(
      {
        type: 'SWIFT',
        swiftVersion: 'V2',
        fromChain: 'solana',
        toChain: 'ethereum',
        fromToken: {
          mint: sourceAsset.canonicalToken,
          contract: ZeroAddress
        },
        swiftInputContract:
          '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'
      } as never,
      payer.toBase58(),
      connection as never
    )
    expect(instruction?.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true)
    expect(instruction?.keys[0]?.pubkey.equals(payer)).toBe(true)
    expect(instruction?.keys[2]?.pubkey.toBase58()).toBe(
      ARX_PUBLIC_TREASURY_ADDRESSES.solana
    )
    expect(Buffer.from(instruction?.data ?? []).equals(Buffer.from([1]))).toBe(
      true
    )
  })

  it('accepts Mayan native Monad quotes with empty EVM mint fields', () => {
    const sourceAsset = getMayanAutomaticAsset('mon-monad')!
    const destinationAsset = getMayanAutomaticAsset('eth-ethereum')!
    const middleAsset = getMayanAutomaticAsset('usdc-monad')!
    const amountIn = 250_000_000_000_000_000_000n
    const deadline = String(Math.floor(Date.now() / 1_000) + 30 * 60)

    const quote = validateMayanAutomaticQuote(
      {
        type: 'SWIFT',
        swiftVersion: 'V2',
        quoteId: 'native-monad-empty-mint-fixture',
        memoHex: MEMO,
        fromChain: 'monad',
        toChain: 'ethereum',
        fromToken: {
          symbol: 'MON',
          mint: '',
          contract: ZeroAddress,
          chainId: 143,
          wChainId: 48,
          decimals: 18,
          verified: true,
          standard: 'native'
        },
        toToken: {
          symbol: 'ETH',
          mint: '',
          contract: ZeroAddress,
          chainId: 1,
          wChainId: 2,
          decimals: 18,
          verified: true,
          standard: 'native'
        },
        effectiveAmountIn64: amountIn.toString(),
        expectedAmountOutBaseUnits: '2340000000000000',
        minReceivedBaseUnits: '2300000000000000',
        expectedAmountOut: 0.00234,
        minAmountOut: 0.0023,
        minReceived: 0.0023,
        slippageBps: 50,
        gasDrop: 0,
        gasless: false,
        deadline64: deadline,
        referrerBps: 20,
        protocolBps: 0,
        priceImpact: null,
        etaSeconds: 3,
        bridgeFee: 0,
        swiftMayanContract: SWIFT,
        swiftInputContract: middleAsset.canonicalToken,
        swiftInputDecimals: middleAsset.decimals,
        minMiddleAmount: 2_300,
        evmSwapRouterAddress: ROUTER,
        evmSwapRouterCalldata: '0x12345678',
        swiftAuctionMode: 3,
        refundRelayerFee64: '1000',
        cancelRelayerFee64: '1000'
      },
      policy,
      sourceAsset,
      destinationAsset,
      amountIn,
      MEMO
    )

    expect(quote.quoteId).toBe('native-monad-empty-mint-fixture')
    expect(quote.fromToken.mint).toBe('')
    expect(quote.toToken.mint).toBe('')
  })
})
