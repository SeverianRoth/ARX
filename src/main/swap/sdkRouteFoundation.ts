import {
  CurrencyAmount as UniswapCurrencyAmount,
  Token as UniswapToken
} from '@uniswap/sdk-core'
import {
  Pair as UniswapPair,
  computePairAddress as computeUniswapPairAddress
} from '@uniswap/v2-sdk'
import {
  Pool as UniswapPool,
  Route as UniswapRoute,
  computePoolAddress as computeUniswapPoolAddress,
  encodeRouteToPath as encodeUniswapRouteToPath
} from '@uniswap/v3-sdk'
import { ERC20Token } from '@pancakeswap/swap-sdk-evm'
import {
  Pool as PancakePool,
  Route as PancakeRoute,
  computePoolAddress as computePancakePoolAddress,
  encodeRouteToPath as encodePancakeRouteToPath,
  type FeeAmount as PancakeFeeAmount
} from '@pancakeswap/v3-sdk'
import { getAddress } from 'ethers'

import type { EthereumSwapAsset } from './ethereumSwapConfig'

export interface ConcentratedPoolState {
  readonly sqrtPriceX96: bigint
  readonly liquidity: bigint
  readonly tick: number
}

function uniswapToken(
  chainId: number,
  asset: EthereumSwapAsset
): UniswapToken {
  return new UniswapToken(
    chainId,
    getAddress(asset.address) as `0x${string}`,
    asset.decimals,
    asset.symbol
  )
}

function pancakeToken(
  chainId: number,
  asset: EthereumSwapAsset
): ERC20Token {
  return new ERC20Token(
    chainId,
    getAddress(asset.address) as `0x${string}`,
    asset.decimals,
    asset.symbol
  )
}

export function quoteUniswapV2Hop(request: {
  readonly chainId: number
  readonly factoryAddress: string
  readonly input: EthereumSwapAsset
  readonly output: EthereumSwapAsset
  readonly reserve0: bigint
  readonly reserve1: bigint
  readonly deployedPair: string
  readonly amountIn: bigint
}): bigint {
  const input = uniswapToken(request.chainId, request.input)
  const output = uniswapToken(request.chainId, request.output)
  const expectedPair = computeUniswapPairAddress({
    factoryAddress: getAddress(request.factoryAddress) as `0x${string}`,
    tokenA: input,
    tokenB: output
  })
  if (getAddress(expectedPair) !== getAddress(request.deployedPair)) {
    throw new Error('Uniswap V2 factory pair differs from the official SDK derivation')
  }
  const [token0, token1] = input.sortsBefore(output)
    ? [input, output]
    : [output, input]
  const pair = new UniswapPair(
    UniswapCurrencyAmount.fromRawAmount(token0, request.reserve0.toString()),
    UniswapCurrencyAmount.fromRawAmount(token1, request.reserve1.toString())
  )
  const [amountOut] = pair.getOutputAmount(
    UniswapCurrencyAmount.fromRawAmount(input, request.amountIn.toString())
  )
  return BigInt(amountOut.quotient.toString())
}

export function encodeUniswapV3SdkRoute(request: {
  readonly chainId: number
  readonly factoryAddress: string
  readonly assets: readonly EthereumSwapAsset[]
  readonly fees: readonly number[]
  readonly pools: readonly string[]
  readonly states: readonly ConcentratedPoolState[]
}): string {
  if (
    request.assets.length !== request.fees.length + 1 ||
    request.pools.length !== request.fees.length ||
    request.states.length !== request.fees.length
  ) {
    throw new Error('Uniswap V3 SDK route has an invalid hop count')
  }
  const tokens = request.assets.map((asset) =>
    uniswapToken(request.chainId, asset)
  )
  const pools = request.fees.map((fee, index) => {
    const expected = computeUniswapPoolAddress({
      factoryAddress: getAddress(request.factoryAddress),
      tokenA: tokens[index],
      tokenB: tokens[index + 1],
      fee
    })
    if (getAddress(expected) !== getAddress(request.pools[index])) {
      throw new Error('Uniswap V3 factory pool differs from the official SDK derivation')
    }
    const state = request.states[index]
    return new UniswapPool(
      tokens[index],
      tokens[index + 1],
      fee,
      state.sqrtPriceX96.toString(),
      state.liquidity.toString(),
      state.tick
    )
  })
  const route = new UniswapRoute(
    pools,
    tokens[0],
    tokens[tokens.length - 1]
  )
  return encodeUniswapRouteToPath(route, false)
}

export function encodePancakeV3SdkRoute(request: {
  readonly chainId: number
  readonly deployerAddress: string
  readonly assets: readonly EthereumSwapAsset[]
  readonly fees: readonly number[]
  readonly pools: readonly string[]
  readonly states: readonly ConcentratedPoolState[]
}): string {
  if (
    request.assets.length !== request.fees.length + 1 ||
    request.pools.length !== request.fees.length ||
    request.states.length !== request.fees.length
  ) {
    throw new Error('PancakeSwap V3 SDK route has an invalid hop count')
  }
  const tokens = request.assets.map((asset) =>
    pancakeToken(request.chainId, asset)
  )
  const pools = request.fees.map((fee, index) => {
    const expected = computePancakePoolAddress({
      tokenA: tokens[index],
      tokenB: tokens[index + 1],
      fee: fee as PancakeFeeAmount,
      deployerAddress: getAddress(request.deployerAddress) as `0x${string}`
    })
    if (getAddress(expected) !== getAddress(request.pools[index])) {
      throw new Error('PancakeSwap V3 deployer pool differs from the official SDK derivation')
    }
    const state = request.states[index]
    return new PancakePool(
      tokens[index],
      tokens[index + 1],
      fee as PancakeFeeAmount,
      state.sqrtPriceX96,
      state.liquidity,
      state.tick
    )
  })
  const route = new PancakeRoute(
    pools,
    tokens[0],
    tokens[tokens.length - 1]
  )
  return encodePancakeRouteToPath(route, false)
}
