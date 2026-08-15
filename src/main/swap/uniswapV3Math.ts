import {
  concat,
  formatUnits,
  getAddress,
  hexlify,
  toBeHex
} from 'ethers'

export function encodeUniswapV3Path(
  addresses: string[],
  fees: number[]
): string {
  if (addresses.length !== fees.length + 1 || addresses.length < 2) {
    throw new Error('A Uniswap path needs one fee per pool')
  }
  const chunks: string[] = []
  addresses.forEach((address, index) => {
    chunks.push(getAddress(address))
    if (index < fees.length) {
      const fee = fees[index]
      if (!Number.isInteger(fee) || fee < 0 || fee > 0xffffff) {
        throw new Error('Uniswap fee is outside uint24')
      }
      chunks.push(toBeHex(fee, 3))
    }
  })
  return hexlify(concat(chunks))
}

export function applySlippage(
  amountOut: bigint,
  slippageBasisPoints: number
): bigint {
  if (
    !Number.isInteger(slippageBasisPoints) ||
    slippageBasisPoints < 0 ||
    slippageBasisPoints > 10_000
  ) {
    throw new Error('Slippage is outside basis-point bounds')
  }
  return (
    (amountOut * BigInt(10_000 - slippageBasisPoints)) /
    10_000n
  )
}

export function priceImpactReferenceAmount(
  amountIn: bigint,
  inputDecimals: number
): bigint {
  const minimum = 10n ** BigInt(Math.max(0, inputDecimals - 6))
  const proportional = amountIn / 1_000n
  const reference = proportional > minimum ? proportional : minimum
  return reference < amountIn ? reference : amountIn
}

export function estimatePriceImpactBasisPoints(
  amountIn: bigint,
  amountOut: bigint,
  referenceAmountIn: bigint,
  referenceAmountOut: bigint
): number {
  if (
    amountIn <= 0n ||
    amountOut <= 0n ||
    referenceAmountIn <= 0n ||
    referenceAmountOut <= 0n ||
    referenceAmountIn >= amountIn
  ) {
    return 0
  }
  const expectedOutput =
    (referenceAmountOut * amountIn) / referenceAmountIn
  if (expectedOutput <= amountOut) return 0
  const hundredthBasisPoints =
    ((expectedOutput - amountOut) * 1_000_000n + expectedOutput / 2n) /
    expectedOutput
  return Number(hundredthBasisPoints) / 100
}

const STABLE_SYMBOLS = new Set(['DAI', 'USDC', 'USDT'])

export function suggestAutoSlippageBasisPoints({
  fromSymbol,
  toSymbol,
  hopCount
}: {
  fromSymbol: string
  toSymbol: string
  hopCount: number
}): number {
  if (!Number.isInteger(hopCount) || hopCount < 1) {
    throw new Error('A slippage recommendation needs at least one route hop')
  }

  const stablePair =
    STABLE_SYMBOLS.has(fromSymbol.toUpperCase()) &&
    STABLE_SYMBOLS.has(toSymbol.toUpperCase())

  if (hopCount === 1) return stablePair ? 10 : 50
  return stablePair ? 50 : 100
}

export function calculateUniswapRouteFeeBasisPoints(fees: number[]): number {
  if (fees.length === 0) throw new Error('A Uniswap route needs at least one fee')

  let remainingShare = 1
  for (const fee of fees) {
    if (!Number.isInteger(fee) || fee < 0 || fee > 1_000_000) {
      throw new Error('Uniswap route fee is outside protocol bounds')
    }
    remainingShare *= 1 - fee / 1_000_000
  }
  return (1 - remainingShare) * 10_000
}

export function formatSwapRate(
  amountIn: bigint,
  fromDecimals: number,
  amountOut: bigint,
  toDecimals: number
): string {
  if (amountIn <= 0n) throw new Error('Input amount must be positive')
  const scale = 10n ** 18n
  const numerator = amountOut * 10n ** BigInt(fromDecimals) * scale
  const denominator = amountIn * 10n ** BigInt(toDecimals)
  return formatUnits(numerator / denominator, 18)
}
