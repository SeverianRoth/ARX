import { serializeLayout, toChainId } from '@wormhole-foundation/sdk-base'
import {
  relayInstructionsLayout,
  signedQuoteLayout,
  toUniversal
} from '@wormhole-foundation/sdk-definitions'
import { hexlify, Interface, ZeroHash } from 'ethers'
import { describe, expect, it, vi } from 'vitest'

import {
  calculateCctpEvmPreparedCommitment,
  CircleCctpEvmRouteAdapter,
  estimateCctpEvmSourceGas,
  validateCctpEvmSourceTransaction
} from '../src/main/swap/circleCctpEvmRouteAdapter'
import {
  CircleV2FinalityThreshold,
  circleV2Domains,
  shimContractsV2
} from '../src/main/swap/cctpExecutorUpstream'
import { getWormholeAutomaticAsset } from '../src/main/swap/wormholeAutomaticConfig'

const DEPOSIT = new Interface([
  'function depositForBurn(uint256 amount,uint16 destinationChain,uint32 destinationDomain,bytes32 mintRecipient,address burnToken,bytes32 destinationCaller,uint256 maxFee,uint32 minFinalityThreshold,(address refundAddress,bytes signedQuote,bytes instructions) executorArgs,(uint256 transferTokenFee,uint256 nativeTokenFee,address payee) feeArgs) payable returns (uint64 nonce)'
])

const sourceAddress = '0x000000000000000000000000000000000000dEaD'
const destinationAddress = '0x2222222222222222222222222222222222222222'
const sourceAsset = getWormholeAutomaticAsset('usdc-ethereum')!
const destinationAsset = getWormholeAutomaticAsset('usdc-base')!
const deadline = new Date('2030-01-02T03:04:05.000Z')
const amount = 1_000_000n

it('keeps CCTP quotes visible before the source wallet is funded', async () => {
  const estimateGas = vi.fn().mockRejectedValue(new Error('insufficient funds'))
  await expect(
    estimateCctpEvmSourceGas(
      { estimateGas } as never,
      sourceAddress,
      { to: destinationAddress, data: '0x' }
    )
  ).resolves.toEqual({ gas: 850_000n, fallback: true })
})

function routeTransaction(overrides?: {
  amount?: bigint
  mintRecipient?: string
  finality?: number
  maxFee?: bigint
}) {
  const signedQuote = serializeLayout(signedQuoteLayout, {
    quote: {
      prefix: 'EQ01',
      quoterAddress: new Uint8Array(20).fill(1),
      payeeAddress: new Uint8Array(32).fill(2),
      srcChain: toChainId(sourceAsset.chain),
      dstChain: toChainId(destinationAsset.chain),
      expiryTime: deadline,
      baseFee: 1n,
      dstGasPrice: 1n,
      srcPrice: 1n,
      dstPrice: 1n
    },
    signature: new Uint8Array(65).fill(3)
  })
  const instructions = serializeLayout(relayInstructionsLayout, {
    requests: [
      {
        request: {
          type: 'GasInstruction',
          gasLimit: 250_000n,
          msgValue: 0n
        }
      }
    ]
  })
  const mintRecipient =
    overrides?.mintRecipient ??
    hexlify(toUniversal(destinationAsset.chain, destinationAddress).toUint8Array())
  return {
    to: shimContractsV2.Mainnet.Ethereum,
    data: DEPOSIT.encodeFunctionData('depositForBurn', [
      overrides?.amount ?? amount,
      toChainId(destinationAsset.chain),
      circleV2Domains.Mainnet.Base,
      mintRecipient,
      sourceAsset.token,
      ZeroHash,
      overrides?.maxFee ?? 0n,
      overrides?.finality ?? CircleV2FinalityThreshold.FINALIZED,
      [sourceAddress, hexlify(signedQuote), hexlify(instructions)],
      [0n, 0n, sourceAddress]
    ]),
    value: 10_000n
  }
}

function validate(transaction = routeTransaction()) {
  return validateCctpEvmSourceTransaction({
    transaction,
    protocol: 'circle-cctp-v2-standard',
    sourceAsset,
    destinationAsset,
    sourceAddress,
    destinationAddress,
    expectedMintRecipient: hexlify(
      toUniversal(destinationAsset.chain, destinationAddress).toUint8Array()
    ),
    amountInAtomic: amount,
    amountOutMinimumAtomic: amount,
    quoteDeadline: deadline.toISOString()
  })
}

describe('Circle CCTP v2 EVM foundation', () => {
  it('advertises only issuer-native USDC lanes supported by CCTP', () => {
    const adapter = new CircleCctpEvmRouteAdapter({} as never, {} as never)
    expect(adapter.supportedPairs.has('usdc-base->usdc-solana')).toBe(true)
    expect(adapter.supportedPairs.has('usdc-ethereum->usdc-base')).toBe(true)
    expect(adapter.supportedPairs.has('usdt-ethereum->usdc-base')).toBe(false)
  })

  it('admits the exact issuer-USDC burn and pins its shim and signed quote', () => {
    const validated = validate()
    expect(validated.approvalSpender).toBe(shimContractsV2.Mainnet.Ethereum)
    expect(validated.providerQuoteId).toMatch(/^0x[0-9a-f]{64}$/u)
  })

  it('rejects amount, recipient, and finality tampering before signing', () => {
    expect(() => validate(routeTransaction({ amount: amount + 1n }))).toThrow(
      /intent/u
    )
    expect(() =>
      validate(routeTransaction({ mintRecipient: ZeroHash }))
    ).toThrow(/intent/u)
    expect(() =>
      validate(
        routeTransaction({
          finality: CircleV2FinalityThreshold.CONFIRMED
        })
      )
    ).toThrow(/intent/u)
  })

  it('commits to the exact destination mint recipient and source bytes', () => {
    const transaction = routeTransaction()
    const base = calculateCctpEvmPreparedCommitment({
      protocol: 'circle-cctp-v2-standard',
      sourceAsset,
      destinationAsset,
      sourceAddress,
      destinationAddress,
      expectedMintRecipient: hexlify(
        toUniversal(destinationAsset.chain, destinationAddress).toUint8Array()
      ),
      amountInAtomic: amount.toString(),
      amountOutMinimumAtomic: amount.toString(),
      quoteDeadline: deadline.toISOString(),
      transaction
    })
    const changed = calculateCctpEvmPreparedCommitment({
      protocol: 'circle-cctp-v2-standard',
      sourceAsset,
      destinationAsset,
      sourceAddress,
      destinationAddress,
      expectedMintRecipient: ZeroHash,
      amountInAtomic: amount.toString(),
      amountOutMinimumAtomic: amount.toString(),
      quoteDeadline: deadline.toISOString(),
      transaction
    })
    expect(base).toMatch(/^0x[0-9a-f]{64}$/u)
    expect(changed).not.toBe(base)
  })
})
