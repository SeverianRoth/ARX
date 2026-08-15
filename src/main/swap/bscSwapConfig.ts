import { getAddress } from 'ethers'

import type { SwapAssetOptionId } from '../../shared/wallet'
import type {
  EthereumSwapAsset,
  PinnedEthereumContract
} from './ethereumSwapConfig'

const pinned = (
  address: string,
  runtimeCodeHash: string,
  source: string
): PinnedEthereumContract =>
  Object.freeze({
    address: getAddress(address.toLowerCase()),
    runtimeCodeHash,
    source
  })

export const BSC_SWAP_DEPLOYMENT = Object.freeze({
  id: 'bsc-mainnet-pancakeswap-v3-2026-08-11',
  chainId: 56,
  wrappedNative: getAddress(
    '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'
  ),
  v3Factory: pinned(
    '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865',
    '0x8191d3ab1d55d3da9822199f28865415c99566b6f1aee4a4b16713f57930678c',
    'PancakeSwap V3 factory'
  ),
  v3Router: pinned(
    '0x1b81d678ffb9c0263b24a97847620c99d213eb14',
    '0x61002a11263b2c38ff8d5ded90a655987ed98f171a31840ee0014dd7052bccda',
    'PancakeSwap V3 SwapRouter'
  ),
  v3QuoterV2: pinned(
    '0xb048bbc1ee6b733fffcfb9e9cef7375518e25997',
    '0x2734833b7d2a656d4797f4a7d959314654749a7424ec473267613ff26424138a',
    'PancakeSwap V3 QuoterV2'
  ),
  v3FeeTiers: Object.freeze([100, 500, 2_500, 10_000] as const),
  quoteTtlMs: 60_000,
  transactionDeadlineSeconds: 120,
  references: Object.freeze({
    v3PeripheryCommit: '986847948755cba528324d41be19480731c36c2a',
    documentationCommit: 'becb05e6ebf89d4334a67cbfde854b7631108127',
    addressesDocumentation:
      'https://developer.pancakeswap.finance/contracts'
  })
})

export const BSC_SWAP_ASSETS: readonly EthereumSwapAsset[] = Object.freeze([
  Object.freeze({
    optionId: 'bnb-bsc',
    assetId: 'bnb',
    networkId: 'bsc',
    symbol: 'BNB',
    decimals: 18,
    address: BSC_SWAP_DEPLOYMENT.wrappedNative,
    native: true
  }),
  Object.freeze({
    optionId: 'usdt-bsc',
    assetId: 'usdt',
    networkId: 'bsc',
    symbol: 'USDT',
    decimals: 18,
    address: getAddress('0x55d398326f99059ff775485246999027b3197955'),
    native: false
  }),
  Object.freeze({
    optionId: 'usdc-bsc',
    assetId: 'usdc',
    networkId: 'bsc',
    symbol: 'USDC',
    decimals: 18,
    address: getAddress('0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'),
    native: false
  }),
  Object.freeze({
    optionId: 'dai-bsc',
    assetId: 'dai',
    networkId: 'bsc',
    symbol: 'DAI',
    decimals: 18,
    address: getAddress('0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3'),
    native: false
  })
])

export function getBscSwapAsset(
  optionId: SwapAssetOptionId
): EthereumSwapAsset | undefined {
  return BSC_SWAP_ASSETS.find((asset) => asset.optionId === optionId)
}
