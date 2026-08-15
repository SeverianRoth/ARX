import { solidityPacked } from 'ethers'
import { describe, expect, it } from 'vitest'

import { getBscSwapAsset } from '../src/main/swap/bscSwapConfig'
import {
  ETHEREUM_SWAP_DEPLOYMENT,
  getEthereumSwapAsset
} from '../src/main/swap/ethereumSwapConfig'
import {
  encodePancakeV3SdkRoute,
  encodeUniswapV3SdkRoute,
  quoteUniswapV2Hop
} from '../src/main/swap/sdkRouteFoundation'
import { PANCAKE_SDK_DEPLOYMENTS } from '../src/main/swap/pancakeSdkConfig'

describe('official SDK route foundation', () => {
  it('matches the canonical Uniswap V2 pair and exact 0.30% reserve formula', () => {
    const weth = getEthereumSwapAsset('eth-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    const reserveUsdc = 1_000_000n * 10n ** 6n
    const reserveWeth = 500n * 10n ** 18n
    const amountIn = 10n ** 18n
    const amountInWithFee = amountIn * 997n
    const expected =
      (amountInWithFee * reserveUsdc) /
      (reserveWeth * 1_000n + amountInWithFee)

    expect(
      quoteUniswapV2Hop({
        chainId: 1,
        factoryAddress: ETHEREUM_SWAP_DEPLOYMENT.v2Factory.address,
        input: weth,
        output: usdc,
        reserve0: reserveUsdc,
        reserve1: reserveWeth,
        deployedPair: '0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc',
        amountIn
      })
    ).toBe(expected)
  })

  it('uses the official Uniswap V3 pool derivation and canonical path bytes', () => {
    const weth = getEthereumSwapAsset('eth-ethereum')!
    const usdc = getEthereumSwapAsset('usdc-ethereum')!
    expect(
      encodeUniswapV3SdkRoute({
        chainId: 1,
        factoryAddress: ETHEREUM_SWAP_DEPLOYMENT.v3Factory.address,
        assets: [weth, usdc],
        fees: [500],
        pools: ['0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640'],
        states: [
          {
            sqrtPriceX96: 1n << 96n,
            liquidity: 10n ** 24n,
            tick: 0
          }
        ]
      })
    ).toBe(
      solidityPacked(
        ['address', 'uint24', 'address'],
        [weth.address, 500, usdc.address]
      )
    )
  })

  it('uses the dedicated PancakeSwap V3 deployer for the canonical BNB/USDT pool', () => {
    const wbnb = getBscSwapAsset('bnb-bsc')!
    const usdt = getBscSwapAsset('usdt-bsc')!
    const deployment = PANCAKE_SDK_DEPLOYMENTS.bsc

    expect(deployment.v3Deployer.address).toBe(
      '0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9'
    )
    expect(deployment.v3Deployer.address).not.toBe(deployment.v3Factory.address)
    expect(
      encodePancakeV3SdkRoute({
        chainId: 56,
        deployerAddress: deployment.v3Deployer.address,
        assets: [wbnb, usdt],
        fees: [500],
        pools: ['0x36696169C63e42cd08ce11f5deeBbCeBae652050'],
        states: [
          {
            sqrtPriceX96: 1n << 96n,
            liquidity: 10n ** 24n,
            tick: 0
          }
        ]
      })
    ).toBe(
      solidityPacked(
        ['address', 'uint24', 'address'],
        [wbnb.address, 500, usdt.address]
      )
    )
  })
})
