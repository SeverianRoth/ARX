import {
  Interface,
  Transaction,
  Wallet,
  zeroPadValue,
  type TransactionReceipt
} from 'ethers'
import { describe, expect, it } from 'vitest'

import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'
import type { UnifiedCrossChainSwapOperation } from '../src/shared/wallet'

import { getEvmSwapAsset } from '../src/main/swap/evmSwapConfig'
import {
  getStargateV2Deployment,
  STARGATE_V2_PAIRS
} from '../src/main/swap/stargateV2Config'
import { validateStargateV2SourceReceiptFacts } from '../src/main/swap/stargateV2SettlementTracker'
import {
  resolveStargateV2DvnProviders,
  STARGATE_V2_DVN_REGISTRY_REVISION
} from '../src/main/swap/stargateV2DvnRegistry'
import {
  buildStargateV2SendTransaction,
  calculateStargateV2Commitment,
  convertStargateV2LocalAmount,
  inspectStargateV2SourceTransaction,
  STARGATE_V2_MULTICALL3_ADDRESS,
  STARGATE_V2_MULTICALL3_RUNTIME_CODE_HASH,
  STARGATE_V2_OFT_WRAPPER_RUNTIME_CODE_HASH,
  validateStargateV2SendTransaction
} from '../src/main/swap/stargateV2Transaction'

const SOURCE = '0x000000000000000000000000000000000000dEaD'
const DESTINATION = '0x2222222222222222222222222222222222222222'
const MULTICALL3 = new Interface([
  'function aggregate3Value(tuple(address target,bool allowFailure,uint256 value,bytes callData)[] calls) payable returns (tuple(bool success,bytes returnData)[] returnData)'
])

function asset(id: Parameters<typeof getEvmSwapAsset>[0]) {
  const value = getEvmSwapAsset(id)
  if (!value) throw new Error(`Missing test asset ${id}`)
  return value
}

function encodedLog(
  address: string,
  iface: Interface,
  eventName: string,
  values: readonly unknown[]
) {
  const event = iface.getEvent(eventName)
  if (!event) throw new Error(`Missing test event ${eventName}`)
  const encoded = iface.encodeEventLog(event, values)
  return {
    address,
    topics: encoded.topics,
    data: encoded.data
  }
}

describe('Stargate V2 official Taxi foundation', () => {
  it('maps chain-local DVN contracts to the same pinned operator quorum', () => {
    expect(STARGATE_V2_DVN_REGISTRY_REVISION).toBe(
      '7c800d680072ae6cc50edf95711fa601974a4a70'
    )
    const ethereum = resolveStargateV2DvnProviders(30101, [
      '0x589dEDbD617e0CBcB916A9223F4d1300c294236b',
      '0xa4fE5A5B9A846458a70Cd0748228aED3bF65c2cd',
      '0xa59BA433ac34D2927232918Ef5B2eaAfcF130BA5'
    ])
    const bsc = resolveStargateV2DvnProviders(30102, [
      '0x31F748a368a893Bdb5aBB67ec95F232507601A73',
      '0xfA9bA83C102283958B997Adc8B44ED3A3CdB5dDa',
      '0xfD6865c841c2d64565562fCc7e05e619A30615f0'
    ])
    expect([...ethereum].sort()).toEqual([...bsc].sort())
    expect([...ethereum].sort()).toEqual([
      'Canary',
      'LayerZero Labs',
      'Nethermind'
    ])
  })

  it('fails closed for an unknown, stale, or repeated DVN identity', () => {
    expect(() =>
      resolveStargateV2DvnProviders(30101, [
        '0x000000000000000000000000000000000000dEaD'
      ])
    ).toThrow(/absent/u)
    expect(() =>
      resolveStargateV2DvnProviders(30101, [
        '0x589dEDbD617e0CBcB916A9223F4d1300c294236b',
        '0x589dEDbD617e0CBcB916A9223F4d1300c294236b'
      ])
    ).toThrow(/repeats/u)
  })

  it('derives exact supported pool pairs from the official deployment registry', () => {
    expect(STARGATE_V2_PAIRS.has('usdc-ethereum->usdc-bsc')).toBe(true)
    expect(STARGATE_V2_PAIRS.has('usdt-bsc->usdt-polygon')).toBe(true)
    expect(STARGATE_V2_PAIRS.has('eth-ethereum->eth-base')).toBe(true)
    expect(STARGATE_V2_PAIRS.has('usdt-base->usdt-ethereum')).toBe(false)
    expect(STARGATE_V2_PAIRS.has('usdc-ethereum->usdt-bsc')).toBe(false)

    expect(getStargateV2Deployment(asset('usdc-ethereum'))?.poolAddress).toBe(
      '0xc026395860Db2d07ee33e05fE50ed7bD583189C7'
    )
    expect(getStargateV2Deployment(asset('usdt-bsc'))?.poolAddress).toBe(
      '0x138EB30f73BC423c6455C53df6D89CB01d9eBc63'
    )
    expect(getStargateV2Deployment(asset('usdc-ethereum'))?.wrapperAddress).toBe(
      '0x1Bf53B4b70a6B40AA206A6a23e3CC8f6b5908DB4'
    )
    expect(STARGATE_V2_OFT_WRAPPER_RUNTIME_CODE_HASH).toMatch(
      /^0x[0-9a-f]{64}$/u
    )
    expect(STARGATE_V2_MULTICALL3_RUNTIME_CODE_HASH).toMatch(
      /^0x[0-9a-f]{64}$/u
    )
  })

  it('builds an exact ERC-20 wrapper send with the ARX caller fee', () => {
    const sourceAsset = asset('usdc-ethereum')
    const destinationAsset = asset('usdc-bsc')
    const transaction = buildStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 10_000_000n,
      sourceAmountOutMinimumAtomic: 9_970_000n,
      nativeMessagingFee: 123_456_789n
    })
    expect(
      validateStargateV2SendTransaction({
        sourceAsset,
        destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: DESTINATION,
        amountInAtomic: 10_000_000n,
        sourceAmountOutMinimumAtomic: 9_970_000n,
        nativeMessagingFee: 123_456_789n,
        transaction
      })
    ).toEqual({
      approvalSpender: '0x1Bf53B4b70a6B40AA206A6a23e3CC8f6b5908DB4'
    })
    expect(transaction.to).toBe(
      '0x1Bf53B4b70a6B40AA206A6a23e3CC8f6b5908DB4'
    )
    expect(transaction.value).toBe(123_456_789n)
    expect(
      inspectStargateV2SourceTransaction({
        sourceAsset,
        destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: DESTINATION,
        transaction
      })
    ).toEqual({
      mode: 'official-oft-wrapper',
      grossAmountInAtomic: 10_000_000n,
      sourceAmountOutMinimumAtomic: 9_970_000n,
      nativeMessagingFee: 123_456_789n,
      arxFeeAtomic: 20_000n,
      expectedPoolCallerAddress:
        '0x1Bf53B4b70a6B40AA206A6a23e3CC8f6b5908DB4',
      approvalSpender: '0x1Bf53B4b70a6B40AA206A6a23e3CC8f6b5908DB4'
    })
  })

  it('atomically batches the native ARX fee and net Stargate send', () => {
    const sourceAsset = asset('eth-ethereum')
    const destinationAsset = asset('eth-base')
    const transaction = buildStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 1_000_000_000_000_000_000n,
      sourceAmountOutMinimumAtomic: 990_000_000_000_000_000n,
      nativeMessagingFee: 10_000_000_000_000n
    })
    expect(transaction.value).toBe(1_000_010_000_000_000_000n)
    expect(transaction.to).toBe(STARGATE_V2_MULTICALL3_ADDRESS)
    expect(
      validateStargateV2SendTransaction({
        sourceAsset,
        destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: DESTINATION,
        amountInAtomic: 1_000_000_000_000_000_000n,
        sourceAmountOutMinimumAtomic: 990_000_000_000_000_000n,
        nativeMessagingFee: 10_000_000_000_000n,
        transaction
      })
    ).toEqual({})
    expect(
      inspectStargateV2SourceTransaction({
        sourceAsset,
        destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: DESTINATION,
        transaction
      })
    ).toEqual({
      mode: 'multicall3-native',
      grossAmountInAtomic: 1_000_000_000_000_000_000n,
      bridgeAmountInAtomic: 998_000_000_000_000_000n,
      sourceAmountOutMinimumAtomic: 990_000_000_000_000_000n,
      nativeMessagingFee: 10_000_000_000_000n,
      arxFeeAtomic: 2_000_000_000_000_000n,
      expectedPoolCallerAddress: STARGATE_V2_MULTICALL3_ADDRESS
    })
  })

  it('rejects wrapper fee-recipient, fee-rate, and partner-id tampering', () => {
    const sourceAsset = asset('usdc-ethereum')
    const destinationAsset = asset('usdc-base')
    const deployment = getStargateV2Deployment(sourceAsset)!
    const transaction = buildStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 10_000_000n,
      sourceAmountOutMinimumAtomic: 9_950_000n,
      nativeMessagingFee: 77n
    })
    const parsed = deployment.wrapperInterface.parseTransaction({
      data: String(transaction.data)
    })!
    const common = {
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 10_000_000n,
      sourceAmountOutMinimumAtomic: 9_950_000n,
      nativeMessagingFee: 77n
    }
    for (const feeObject of [
      {
        callerBps: ARX_SWAP_FEE_BASIS_POINTS + 1,
        caller: ARX_PUBLIC_TREASURY_ADDRESSES.evm,
        partnerId: '0x0000'
      },
      {
        callerBps: ARX_SWAP_FEE_BASIS_POINTS,
        caller: DESTINATION,
        partnerId: '0x0000'
      },
      {
        callerBps: ARX_SWAP_FEE_BASIS_POINTS,
        caller: ARX_PUBLIC_TREASURY_ADDRESSES.evm,
        partnerId: '0x0001'
      }
    ]) {
      const data = deployment.wrapperInterface.encodeFunctionData(
        'sendOFTAdapterEpv2',
        [parsed.args[0], parsed.args[1], parsed.args[2], parsed.args[3], feeObject]
      )
      expect(() =>
        validateStargateV2SendTransaction({
          ...common,
          transaction: { ...transaction, data }
        })
      ).toThrow(/differs/u)
    }
  })

  it('rejects a native batch if either call may fail independently', () => {
    const sourceAsset = asset('eth-ethereum')
    const destinationAsset = asset('eth-base')
    const transaction = buildStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 1_000_000_000_000_000_000n,
      sourceAmountOutMinimumAtomic: 990_000_000_000_000_000n,
      nativeMessagingFee: 10_000_000_000_000n
    })
    const parsed = MULTICALL3.parseTransaction({
      data: String(transaction.data)
    })!
    const calls = (parsed.args[0] as readonly (readonly unknown[])[]).map(
      (call, index) => ({
        target: call[0],
        allowFailure: index === 0,
        value: call[2],
        callData: call[3]
      })
    )
    const data = MULTICALL3.encodeFunctionData('aggregate3Value', [calls])
    expect(() =>
      validateStargateV2SendTransaction({
        sourceAsset,
        destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: DESTINATION,
        amountInAtomic: 1_000_000_000_000_000_000n,
        sourceAmountOutMinimumAtomic: 990_000_000_000_000_000n,
        nativeMessagingFee: 10_000_000_000_000n,
        transaction: { ...transaction, data }
      })
    ).toThrow(/differs/u)
  })

  it('keeps pre-fee direct sends decode-only for durable recovery', () => {
    const sourceAsset = asset('usdc-ethereum')
    const destinationAsset = asset('usdc-bsc')
    const source = getStargateV2Deployment(sourceAsset)!
    const destination = getStargateV2Deployment(destinationAsset)!
    const amountInAtomic = 10_000_000n
    const sourceAmountOutMinimumAtomic = 9_970_000n
    const nativeMessagingFee = 123n
    const transaction = {
      from: SOURCE,
      to: source.poolAddress,
      data: source.poolInterface.encodeFunctionData('send', [
        {
          dstEid: destination.endpointId,
          to: zeroPadValue(DESTINATION, 32),
          amountLD: amountInAtomic,
          minAmountLD: sourceAmountOutMinimumAtomic,
          extraOptions: '0x',
          composeMsg: '0x',
          oftCmd: '0x'
        },
        { nativeFee: nativeMessagingFee, lzTokenFee: 0n },
        SOURCE
      ]),
      value: nativeMessagingFee
    }
    const intent = {
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic,
      sourceAmountOutMinimumAtomic,
      nativeMessagingFee,
      transaction
    }
    expect(() => validateStargateV2SendTransaction(intent)).toThrow(/differs/u)
    expect(
      validateStargateV2SendTransaction(intent, { allowLegacyDirect: true })
    ).toEqual({ approvalSpender: source.poolAddress })
  })

  it('reconciles the wrapper fee event with the net OFTSent receipt', async () => {
    const signer = new Wallet(
      '0x000000000000000000000000000000000000dEaD111111111111111111111111'
    )
    const sourceAsset = asset('usdc-ethereum')
    const destinationAsset = asset('usdc-base')
    const source = getStargateV2Deployment(sourceAsset)!
    const destination = getStargateV2Deployment(destinationAsset)!
    const grossAmount = 10_000_000n
    const wrapperFee = 2_000n
    const callerFee = 20_000n
    const bridgeAmount = grossAmount - wrapperFee - callerFee
    const minimum = 9_950_000n
    const nativeMessagingFee = 123n
    const unsigned = buildStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: signer.address,
      destinationAddress: DESTINATION,
      amountInAtomic: grossAmount,
      sourceAmountOutMinimumAtomic: minimum,
      nativeMessagingFee
    })
    const rawTransaction = await signer.signTransaction({
      ...unsigned,
      chainId: 1,
      nonce: 0,
      gasLimit: 500_000n,
      gasPrice: 1n
    })
    const signed = Transaction.from(rawTransaction)
    const guid = `0x${'33'.repeat(32)}`
    const operation = {
      version: 2,
      id: 'stargate-receipt-test',
      profileId: '111111111111111111111111',
      providerId: 'stargate',
      protocol: 'stargate-v2-taxi',
      status: 'settling',
      sourceNetworkId: 'ethereum',
      destinationNetworkId: 'base',
      sourceAddress: signer.address,
      destinationAddress: DESTINATION,
      refundAddress: signer.address,
      fromAssetOptionId: sourceAsset.optionId,
      toAssetOptionId: destinationAsset.optionId,
      amountIn: '10',
      amountInAtomic: grossAmount.toString(),
      amountOutQuoted: '9.97',
      amountOutMinimum: '9.95',
      amountOutMinimumAtomic: minimum.toString(),
      sourceAmountOutMinimumAtomic: minimum.toString(),
      providerQuoteId: guid,
      quoteDeadline: '2026-08-12T22:00:00.000Z',
      preparedCommitment: `0x${'44'.repeat(32)}`,
      authorizationTransactions: [],
      sourceTransaction: {
        format: 'evm-raw-hex',
        txHash: signed.hash!,
        rawTransaction,
        nonce: 0
      },
      recovery: { kind: 'stargate-message', primaryId: signed.hash! },
      createdAt: '2026-08-12T20:00:00.000Z',
      updatedAt: '2026-08-12T20:00:00.000Z'
    } satisfies UnifiedCrossChainSwapOperation
    const wrapperLog = encodedLog(
      source.wrapperAddress,
      source.wrapperInterface,
      'WrapperFees',
      ['0x0000', sourceAsset.address, wrapperFee, callerFee]
    )
    const poolLog = encodedLog(
      source.poolAddress,
      source.poolInterface,
      'OFTSent',
      [guid, destination.endpointId, source.wrapperAddress, bridgeAmount, 9_970_000n]
    )
    const receipt = {
      logs: [wrapperLog, poolLog]
    } as unknown as TransactionReceipt
    expect(validateStargateV2SourceReceiptFacts(receipt, operation)).toEqual({
      guid,
      amountReceivedAtomic: 9_970_000n
    })

    const tamperedReceipt = {
      logs: [
        encodedLog(
          source.wrapperAddress,
          source.wrapperInterface,
          'WrapperFees',
          ['0x0000', sourceAsset.address, wrapperFee, callerFee - 1n]
        ),
        poolLog
      ]
    } as unknown as TransactionReceipt
    expect(() =>
      validateStargateV2SourceReceiptFacts(tamperedReceipt, operation)
    ).toThrow(/WrapperFees/u)
  })

  it('rejects amount, destination, and messaging-fee tampering', () => {
    const sourceAsset = asset('usdt-bsc')
    const destinationAsset = asset('usdt-polygon')
    const transaction = buildStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 5_000_000n,
      sourceAmountOutMinimumAtomic: 4_980_000n,
      nativeMessagingFee: 500n
    })
    const common = {
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 5_000_000n,
      sourceAmountOutMinimumAtomic: 4_980_000n,
      nativeMessagingFee: 500n
    }
    expect(() =>
      validateStargateV2SendTransaction({
        ...common,
        amountInAtomic: 5_000_001n,
        transaction
      })
    ).toThrow(/differs/u)
    expect(() =>
      validateStargateV2SendTransaction({
        ...common,
        destinationAddress: SOURCE,
        transaction
      })
    ).toThrow(/differs/u)
    expect(() =>
      validateStargateV2SendTransaction({
        ...common,
        nativeMessagingFee: 501n,
        transaction
      })
    ).toThrow(/differs/u)
  })

  it('commits to exact Taxi calldata, amount, fee, and local expiry', () => {
    const sourceAsset = asset('usdc-base')
    const destinationAsset = asset('usdc-arbitrum')
    const transaction = buildStargateV2SendTransaction({
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 2_000_000n,
      sourceAmountOutMinimumAtomic: 1_990_000n,
      nativeMessagingFee: 42n
    })
    const input = {
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: 2_000_000n,
      sourceAmountOutMinimumAtomic: 1_990_000n,
      nativeMessagingFee: 42n,
      transaction,
      quoteDeadline: '2026-08-04T20:00:00.000Z'
    }
    const commitment = calculateStargateV2Commitment(input)
    expect(commitment).toMatch(/^0x[0-9a-f]{64}$/u)
    expect(
      calculateStargateV2Commitment({
        ...input,
        quoteDeadline: '2026-08-04T20:00:01.000Z'
      })
    ).not.toBe(commitment)
  })

  it('converts source-local quote units and conservatively floors destination dust', () => {
    expect(convertStargateV2LocalAmount(9_984_960n, 6, 18)).toBe(
      9_984_960_000_000_000_000n
    )
    expect(
      convertStargateV2LocalAmount(9_984_960_000_000_000_000n, 18, 6)
    ).toBe(9_984_960n)
    expect(
      convertStargateV2LocalAmount(9_984_960_000_000_000_001n, 18, 6)
    ).toBe(9_984_960n)
  })
})
