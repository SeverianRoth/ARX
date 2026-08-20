import { describe, expect, it } from 'vitest'

import {
  expectedEvmGasPrice,
  maximumEvmGasPrice
} from '../src/main/swap/evmGasPricing'

describe('EVM gas-price presentation', () => {
  it('uses current EIP-1559 base plus priority instead of an inflated legacy suggestion', () => {
    const feeData = {
      gasPrice: 2_259_792_058n,
      maxFeePerGas: 662_196_799n,
      maxPriorityFeePerGas: 177_117n
    }

    expect(expectedEvmGasPrice(feeData, 'auto')).toBe(331_186_958n)
    expect(maximumEvmGasPrice(feeData)).toBe(662_196_799n)
  })

  it('keeps the RPC gas price on explicitly legacy networks', () => {
    const feeData = {
      gasPrice: 3_000_000_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 100_000_000n
    }

    expect(expectedEvmGasPrice(feeData, 'legacy')).toBe(3_000_000_000n)
  })

  it('falls back to the available legacy value when EIP-1559 data is absent', () => {
    expect(expectedEvmGasPrice({
      gasPrice: 5n,
      maxFeePerGas: null,
      maxPriorityFeePerGas: null
    })).toBe(5n)
  })
})
