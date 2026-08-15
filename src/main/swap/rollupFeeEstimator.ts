import {
  getAddress,
  getBytes,
  Interface,
  Transaction,
  type FeeData,
  type JsonRpcProvider
} from 'ethers'

import type { EvmWalletNetworkId } from '../../shared/wallet'

/**
 * OP GasPriceOracle predeploy, pinned by the official OP Stack predeploy map.
 * Source: ethereum-optimism/optimism@b281c3304d18b42495b173fffc217163e1457f3a
 */
export const OP_GAS_PRICE_ORACLE =
  '0x420000000000000000000000000000000000000F'

/**
 * Arbitrum NodeInterface virtual contract, pinned by the official Nitro
 * contracts and @arbitrum/sdk address map.
 * Source: OffchainLabs/nitro-contracts@67487333202561b74492d07de62a4f56be28560e
 */
export const ARBITRUM_NODE_INTERFACE =
  '0x00000000000000000000000000000000000000C8'

const OP_GAS_PRICE_ORACLE_INTERFACE = new Interface([
  'function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)',
  'function getOperatorFee(uint256 gasUsed) view returns (uint256)'
])
const ARBITRUM_NODE_INTERFACE_ABI = new Interface([
  'function gasEstimateL1Component(address to,bool contractCreation,bytes data) payable returns (uint64 gasEstimateForL1,uint256 baseFee,uint256 l1BaseFeeEstimate)'
])

const ARBITRUM_L1_GAS_PADDING_NUMERATOR = 110n
const ARBITRUM_L1_GAS_PADDING_DENOMINATOR = 100n

export interface RollupFeeTransaction {
  readonly to: string
  readonly data: string
  readonly value: bigint
  readonly gasLimit: bigint
}

export interface RollupAdditionalFeeEstimate {
  readonly parentChainFeeWei: bigint
  readonly operatorFeeWei: bigint
  readonly totalAdditionalFeeWei: bigint
  readonly method:
    | 'op-gas-price-oracle-upper-bound'
    | 'arbitrum-node-interface-padded'
}

function ceilingMultiply(
  value: bigint,
  numerator: bigint,
  denominator: bigint
): bigint {
  return (value * numerator + denominator - 1n) / denominator
}

function assertTransactions(
  transactions: readonly RollupFeeTransaction[]
): void {
  if (transactions.length === 0) {
    throw new Error('Rollup fee estimation needs at least one transaction')
  }
  for (const transaction of transactions) {
    getAddress(transaction.to)
    getBytes(transaction.data)
    if (transaction.value < 0n || transaction.gasLimit <= 0n) {
      throw new Error('Rollup fee transaction has invalid value or gas limit')
    }
  }
}

function unsignedTransactionSize(input: {
  readonly chainId: number
  readonly nonce: number
  readonly transaction: RollupFeeTransaction
  readonly feeData: FeeData
}): number {
  const common = {
    chainId: input.chainId,
    nonce: input.nonce,
    gasLimit: input.transaction.gasLimit,
    to: getAddress(input.transaction.to),
    data: input.transaction.data,
    value: input.transaction.value
  }
  const transaction =
    input.feeData.maxFeePerGas !== null &&
    input.feeData.maxPriorityFeePerGas !== null
      ? Transaction.from({
          ...common,
          type: 2,
          maxFeePerGas:
            input.feeData.maxFeePerGas >=
            input.feeData.maxPriorityFeePerGas
              ? input.feeData.maxFeePerGas
              : input.feeData.maxPriorityFeePerGas,
          maxPriorityFeePerGas: input.feeData.maxPriorityFeePerGas,
          accessList: []
        })
      : input.feeData.gasPrice !== null
        ? Transaction.from({
            ...common,
            type: 0,
            gasPrice: input.feeData.gasPrice
          })
        : undefined
  if (!transaction) {
    throw new Error('The rollup RPC did not return usable transaction fee data')
  }
  return getBytes(transaction.unsignedSerialized).length
}

async function callUint(
  provider: JsonRpcProvider,
  to: string,
  iface: Interface,
  functionName: string,
  args: readonly unknown[]
): Promise<bigint> {
  const response = await provider.call({
    to,
    data: iface.encodeFunctionData(functionName, args)
  })
  return iface.decodeFunctionResult(functionName, response)[0] as bigint
}

async function estimateOpAdditionalFees(input: {
  readonly provider: JsonRpcProvider
  readonly chainId: number
  readonly owner: string
  readonly transactions: readonly RollupFeeTransaction[]
  readonly feeData: FeeData
}): Promise<RollupAdditionalFeeEstimate> {
  const startingNonce = await input.provider.getTransactionCount(
    getAddress(input.owner),
    'pending'
  )
  const estimates = await Promise.all(
    input.transactions.map(async (transaction, index) => {
      const size = unsignedTransactionSize({
        chainId: input.chainId,
        nonce: startingNonce + index,
        transaction,
        feeData: input.feeData
      })
      const [parentChainFeeWei, operatorFeeWei] = await Promise.all([
        callUint(
          input.provider,
          OP_GAS_PRICE_ORACLE,
          OP_GAS_PRICE_ORACLE_INTERFACE,
          'getL1FeeUpperBound',
          [size]
        ),
        callUint(
          input.provider,
          OP_GAS_PRICE_ORACLE,
          OP_GAS_PRICE_ORACLE_INTERFACE,
          'getOperatorFee',
          [transaction.gasLimit]
        )
      ])
      return { parentChainFeeWei, operatorFeeWei }
    })
  )
  const parentChainFeeWei = estimates.reduce(
    (total, estimate) => total + estimate.parentChainFeeWei,
    0n
  )
  const operatorFeeWei = estimates.reduce(
    (total, estimate) => total + estimate.operatorFeeWei,
    0n
  )
  return {
    parentChainFeeWei,
    operatorFeeWei,
    totalAdditionalFeeWei: parentChainFeeWei + operatorFeeWei,
    method: 'op-gas-price-oracle-upper-bound'
  }
}

async function estimateArbitrumAdditionalFees(input: {
  readonly provider: JsonRpcProvider
  readonly owner: string
  readonly transactions: readonly RollupFeeTransaction[]
}): Promise<RollupAdditionalFeeEstimate> {
  const fees = await Promise.all(
    input.transactions.map(async (transaction) => {
      const data = ARBITRUM_NODE_INTERFACE_ABI.encodeFunctionData(
        'gasEstimateL1Component',
        [getAddress(transaction.to), false, transaction.data]
      )
      const response = await input.provider.call({
        from: getAddress(input.owner),
        to: ARBITRUM_NODE_INTERFACE,
        data,
        value: transaction.value
      })
      const decoded = ARBITRUM_NODE_INTERFACE_ABI.decodeFunctionResult(
        'gasEstimateL1Component',
        response
      )
      const gasEstimateForL1 = decoded[0] as bigint
      const baseFee = decoded[1] as bigint
      if (gasEstimateForL1 <= 0n || baseFee <= 0n) {
        throw new Error('Arbitrum returned an invalid parent-chain fee estimate')
      }
      return (
        ceilingMultiply(
          gasEstimateForL1,
          ARBITRUM_L1_GAS_PADDING_NUMERATOR,
          ARBITRUM_L1_GAS_PADDING_DENOMINATOR
        ) * baseFee
      )
    })
  )
  const parentChainFeeWei = fees.reduce((total, fee) => total + fee, 0n)
  return {
    parentChainFeeWei,
    operatorFeeWei: 0n,
    totalAdditionalFeeWei: parentChainFeeWei,
    method: 'arbitrum-node-interface-padded'
  }
}

export function isRollupFeeNetwork(
  networkId: EvmWalletNetworkId
): networkId is 'arbitrum' | 'optimism' {
  return networkId === 'arbitrum' || networkId === 'optimism'
}

export async function estimateRollupAdditionalFees(input: {
  readonly provider: JsonRpcProvider
  readonly networkId: 'arbitrum' | 'optimism'
  readonly chainId: number
  readonly owner: string
  readonly transactions: readonly RollupFeeTransaction[]
  readonly feeData: FeeData
}): Promise<RollupAdditionalFeeEstimate> {
  assertTransactions(input.transactions)
  return input.networkId === 'optimism'
    ? estimateOpAdditionalFees(input)
    : estimateArbitrumAdditionalFees(input)
}
