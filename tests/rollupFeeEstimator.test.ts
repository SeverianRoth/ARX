import { FeeData, Interface, type JsonRpcProvider } from 'ethers'
import { describe, expect, it } from 'vitest'

import {
  ARBITRUM_NODE_INTERFACE,
  OP_GAS_PRICE_ORACLE,
  estimateRollupAdditionalFees,
  type RollupFeeTransaction
} from '../src/main/swap/rollupFeeEstimator'

const OWNER = '0x000000000000000000000000000000000000dEaD'
const FIRST_TARGET = '0x2222222222222222222222222222222222222222'
const SECOND_TARGET = '0x3333333333333333333333333333333333333333'

const OP_INTERFACE = new Interface([
  'function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)',
  'function getOperatorFee(uint256 gasUsed) view returns (uint256)'
])
const ARBITRUM_INTERFACE = new Interface([
  'function gasEstimateL1Component(address to,bool contractCreation,bytes data) payable returns (uint64 gasEstimateForL1,uint256 baseFee,uint256 l1BaseFeeEstimate)'
])

const TRANSACTIONS: readonly RollupFeeTransaction[] = [
  {
    to: FIRST_TARGET,
    data: '0x12345678',
    value: 0n,
    gasLimit: 55_000n
  },
  {
    to: SECOND_TARGET,
    data: `0x${'ab'.repeat(180)}`,
    value: 7n,
    gasLimit: 190_000n
  }
]

describe('rollup parent-chain fee estimation', () => {
  it('uses OP GasPriceOracle upper bounds and includes the operator fee', async () => {
    const unsignedSizes: bigint[] = []
    const operatorGas: bigint[] = []
    const provider = {
      getTransactionCount: async () => 9,
      call: async (transaction: { to?: string; data?: string }) => {
        expect(transaction.to?.toLowerCase()).toBe(
          OP_GAS_PRICE_ORACLE.toLowerCase()
        )
        const parsed = OP_INTERFACE.parseTransaction({ data: transaction.data })
        if (!parsed) throw new Error('Unrecognized OP oracle call')
        if (parsed.name === 'getL1FeeUpperBound') {
          const size = parsed.args[0] as bigint
          unsignedSizes.push(size)
          return OP_INTERFACE.encodeFunctionResult('getL1FeeUpperBound', [
            size * 10n
          ])
        }
        const gasUsed = parsed.args[0] as bigint
        operatorGas.push(gasUsed)
        return OP_INTERFACE.encodeFunctionResult('getOperatorFee', [
          gasUsed * 2n
        ])
      }
    } as unknown as JsonRpcProvider

    const result = await estimateRollupAdditionalFees({
      provider,
      networkId: 'optimism',
      chainId: 10,
      owner: OWNER,
      transactions: TRANSACTIONS,
      feeData: new FeeData(null, 1_000_000n, 100_000n)
    })

    expect(unsignedSizes).toHaveLength(2)
    expect(unsignedSizes.every((size) => size > 0n)).toBe(true)
    expect(operatorGas).toEqual([55_000n, 190_000n])
    const expectedParent = unsignedSizes.reduce(
      (total, size) => total + size * 10n,
      0n
    )
    const expectedOperator = (55_000n + 190_000n) * 2n
    expect(result).toEqual({
      parentChainFeeWei: expectedParent,
      operatorFeeWei: expectedOperator,
      totalAdditionalFeeWei: expectedParent + expectedOperator,
      method: 'op-gas-price-oracle-upper-bound'
    })
  })

  it('uses Arbitrum NodeInterface without executing the destination and pads L1 gas by 10%', async () => {
    const decodedCalls: Array<{
      to: string
      contractCreation: boolean
      data: string
      value: bigint
    }> = []
    const provider = {
      call: async (transaction: {
        from?: string
        to?: string
        data?: string
        value?: bigint
      }) => {
        expect(transaction.from?.toLowerCase()).toBe(OWNER.toLowerCase())
        expect(transaction.to?.toLowerCase()).toBe(
          ARBITRUM_NODE_INTERFACE.toLowerCase()
        )
        const parsed = ARBITRUM_INTERFACE.parseTransaction({
          data: transaction.data
        })
        if (!parsed) throw new Error('Unrecognized Arbitrum interface call')
        decodedCalls.push({
          to: parsed.args[0] as string,
          contractCreation: parsed.args[1] as boolean,
          data: parsed.args[2] as string,
          value: transaction.value ?? 0n
        })
        return ARBITRUM_INTERFACE.encodeFunctionResult(
          'gasEstimateL1Component',
          [100n, 3n, 50n]
        )
      }
    } as unknown as JsonRpcProvider

    const result = await estimateRollupAdditionalFees({
      provider,
      networkId: 'arbitrum',
      chainId: 42161,
      owner: OWNER,
      transactions: TRANSACTIONS,
      feeData: new FeeData(null, 1_000_000n, 100_000n)
    })

    expect(decodedCalls).toEqual([
      {
        to: FIRST_TARGET,
        contractCreation: false,
        data: '0x12345678',
        value: 0n
      },
      {
        to: SECOND_TARGET,
        contractCreation: false,
        data: `0x${'ab'.repeat(180)}`,
        value: 7n
      }
    ])
    expect(result).toEqual({
      parentChainFeeWei: 660n,
      operatorFeeWei: 0n,
      totalAdditionalFeeWei: 660n,
      method: 'arbitrum-node-interface-padded'
    })
  })
})
