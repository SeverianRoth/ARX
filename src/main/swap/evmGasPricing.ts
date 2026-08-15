import type { FeeData } from 'ethers'

type EvmFeeData = Pick<FeeData, 'gasPrice' | 'maxFeePerGas'>

/** Expected price used only for user-facing cost and route comparison. */
export function expectedEvmGasPrice(
  feeData: EvmFeeData
): bigint | undefined {
  return feeData.gasPrice ?? feeData.maxFeePerGas ?? undefined
}

/** Hard signing/balance ceiling; never present this as the likely paid price. */
export function maximumEvmGasPrice(
  feeData: EvmFeeData
): bigint | undefined {
  return feeData.maxFeePerGas ?? feeData.gasPrice ?? undefined
}
