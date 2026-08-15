import type { FeeData, TransactionRequest } from 'ethers'

import type {
  EvmFeePolicy,
  EvmTransactionEnvelope
} from './evmNetworks'

export interface SelectedEvmFees {
  transaction: TransactionRequest
  maximumFee: bigint
  envelope: EvmTransactionEnvelope
}

function withoutFeeFields(request: TransactionRequest): TransactionRequest {
  const {
    gasLimit: _gasLimit,
    gasPrice: _gasPrice,
    maxFeePerGas: _maxFeePerGas,
    maxPriorityFeePerGas: _maxPriorityFeePerGas,
    type: _type,
    ...transaction
  } = request
  return transaction
}

function isPositive(value: bigint | null): value is bigint {
  return value !== null && value > 0n
}

function selectEip1559(
  request: TransactionRequest,
  gasLimit: bigint,
  feeData: Pick<FeeData, 'maxFeePerGas' | 'maxPriorityFeePerGas'>
): SelectedEvmFees | undefined {
  const { maxFeePerGas, maxPriorityFeePerGas } = feeData
  if (!isPositive(maxFeePerGas) || maxPriorityFeePerGas === null) {
    return undefined
  }
  if (maxPriorityFeePerGas < 0n || maxPriorityFeePerGas > maxFeePerGas) {
    throw new Error('The network returned invalid EIP-1559 fee data')
  }

  return {
    transaction: {
      ...withoutFeeFields(request),
      type: 2,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas
    },
    maximumFee: gasLimit * maxFeePerGas,
    envelope: 'eip1559'
  }
}

function selectLegacy(
  request: TransactionRequest,
  gasLimit: bigint,
  feeData: Pick<FeeData, 'gasPrice'>
): SelectedEvmFees | undefined {
  if (!isPositive(feeData.gasPrice)) return undefined

  return {
    transaction: {
      ...withoutFeeFields(request),
      type: 0,
      gasLimit,
      gasPrice: feeData.gasPrice
    },
    maximumFee: gasLimit * feeData.gasPrice,
    envelope: 'legacy'
  }
}

export function selectEvmFees(
  policy: EvmFeePolicy,
  request: TransactionRequest,
  gasLimit: bigint,
  feeData: Pick<
    FeeData,
    'gasPrice' | 'maxFeePerGas' | 'maxPriorityFeePerGas'
  >
): SelectedEvmFees {
  if (gasLimit <= 0n) throw new Error('The network returned an invalid gas limit')

  const candidates = [
    policy.preferredEnvelope,
    ...policy.acceptedEnvelopes.filter(
      (envelope) => envelope !== policy.preferredEnvelope
    )
  ]

  for (const envelope of candidates) {
    if (!policy.acceptedEnvelopes.includes(envelope)) continue
    const selected =
      envelope === 'eip1559'
        ? selectEip1559(request, gasLimit, feeData)
        : selectLegacy(request, gasLimit, feeData)
    if (selected) return selected
  }

  throw new Error('The network did not provide a supported gas price')
}
