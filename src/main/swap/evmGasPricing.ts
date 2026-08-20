import type { FeeData } from 'ethers'

type EvmFeeData = Pick<
  FeeData,
  'gasPrice' | 'maxFeePerGas' | 'maxPriorityFeePerGas'
>

type EvmTransactionEnvelope = 'auto' | 'legacy'

/** Expected price used only for user-facing cost and route comparison. */
export function expectedEvmGasPrice(
  feeData: EvmFeeData,
  transactionEnvelope: EvmTransactionEnvelope = 'auto'
): bigint | undefined {
  if (
    transactionEnvelope !== 'legacy' &&
    feeData.maxFeePerGas !== null &&
    feeData.maxPriorityFeePerGas !== null &&
    feeData.maxFeePerGas > 0n &&
    feeData.maxPriorityFeePerGas >= 0n &&
    feeData.maxPriorityFeePerGas <= feeData.maxFeePerGas
  ) {
    // JsonRpcProvider.getFeeData() derives maxFeePerGas as
    // (2 * latest baseFeePerGas) + maxPriorityFeePerGas. Reversing that
    // pinned ethers heuristic gives the current base fee plus tip actually
    // expected to be paid. eth_gasPrice is only a legacy suggestion and some
    // public Ethereum RPCs return a value many times above the current base
    // fee, so it must not override an EIP-1559 preview.
    const baseFeePerGas =
      (feeData.maxFeePerGas - feeData.maxPriorityFeePerGas) / 2n
    const expected = baseFeePerGas + feeData.maxPriorityFeePerGas
    if (expected > 0n) return expected
  }
  return feeData.gasPrice ?? feeData.maxFeePerGas ?? undefined
}

/** Hard signing/balance ceiling; never present this as the likely paid price. */
export function maximumEvmGasPrice(
  feeData: EvmFeeData
): bigint | undefined {
  return feeData.maxFeePerGas ?? feeData.gasPrice ?? undefined
}
