import { getAddress } from 'ethers'

import type {
  EvmWalletNetworkId,
  SwapAssetOptionId,
  WalletAssetId
} from '../../shared/wallet'
import type { WalletAssetKey } from '../../shared/assets'

export const ETHEREUM_ZERO_ADDRESS =
  '0x0000000000000000000000000000000000000000'
export const UNIVERSAL_ROUTER_ADDRESS_THIS =
  '0x0000000000000000000000000000000000000002'

export interface EthereumSwapAsset {
  readonly optionId: SwapAssetOptionId
  readonly assetId: WalletAssetKey
  readonly networkId: EvmWalletNetworkId
  readonly symbol: string
  readonly decimals: number
  /** ERC-20 routing address. A native asset uses its wrapped token for routing. */
  readonly address: string
  readonly native: boolean
}

export interface PinnedEthereumContract {
  readonly address: string
  /**
   * Existing release-candidate lanes pin runtime bytecode. A newly admitted
   * official deployment may initially enforce address + non-empty code until
   * its independently verified runtime hash is recorded.
   */
  readonly runtimeCodeHash?: string
  readonly source: string
}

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

export const ETHEREUM_SWAP_DEPLOYMENT = Object.freeze({
  id: 'ethereum-mainnet-uniswap-ur-v2-2026-08-11',
  chainId: 1,
  wrappedNative: getAddress(
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
  ),
  permit2: pinned(
    '0x000000000022d473030f116ddee9f6b43ac78ba3',
    '0xc67d1657868aa5146eaf24fb879fb1fdec3d2d493b3683a61c9c2f4fb2851131',
    'Uniswap Permit2 canonical deployment'
  ),
  universalRouter: pinned(
    '0x66a9893cc07d91d95644aedd05d03f95e1dba8af',
    '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    'Uniswap Universal Router V2'
  ),
  v2Factory: pinned(
    '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f',
    '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    'Uniswap V2 factory'
  ),
  v3Factory: pinned(
    '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    '0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69',
    'Uniswap V3 factory v1.0.0'
  ),
  v3QuoterV2: pinned(
    '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
    '0x06148f47d0f41a68d3bc970030a7150e5d608cfbc28d372440a2e41ce543d92b',
    'Uniswap V3 QuoterV2'
  ),
  v4Quoter: pinned(
    '0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203',
    '0x06de58fa119c5deaa7a667fb92d3894e25d9160e62fb82c8d86d43b47eefe441',
    'Uniswap V4 Quoter'
  ),
  v3FeeTiers: Object.freeze([100, 500, 3_000, 10_000] as const),
  v4HooklessFeeTiers: Object.freeze([
    Object.freeze({ fee: 100, tickSpacing: 1 }),
    Object.freeze({ fee: 500, tickSpacing: 10 }),
    Object.freeze({ fee: 3_000, tickSpacing: 60 }),
    Object.freeze({ fee: 10_000, tickSpacing: 200 })
  ] as const),
  quoteTtlMs: 90_000,
  transactionDeadlineSeconds: 180,
  references: Object.freeze({
    uniswapDocsCommit: 'a0da460b1becfe920330adfab5d11f2f3f63863a',
    universalRouterVersion: '2.0.0',
    universalRouterCommit: '3663f6db6e2fe121753cd2d899699c2dc75dca86',
    uniswapV4PeripheryCommit:
      '444c526b77d804590f0d7bc5a481af5a3277c952',
    permit2Commit: 'cc56ad0f3439c502c246fc5cfcc3db92bb8b7219'
  })
})

export const ETHEREUM_SWAP_ASSETS: readonly EthereumSwapAsset[] =
  Object.freeze([
    Object.freeze({
      optionId: 'eth-ethereum',
      assetId: 'eth',
      networkId: 'ethereum',
      symbol: 'ETH',
      decimals: 18,
      address: ETHEREUM_SWAP_DEPLOYMENT.wrappedNative,
      native: true
    }),
    Object.freeze({
      optionId: 'usdt-ethereum',
      assetId: 'usdt',
      networkId: 'ethereum',
      symbol: 'USDT',
      decimals: 6,
      address: getAddress('0xdac17f958d2ee523a2206206994597c13d831ec7'),
      native: false
    }),
    Object.freeze({
      optionId: 'usdc-ethereum',
      assetId: 'usdc',
      networkId: 'ethereum',
      symbol: 'USDC',
      decimals: 6,
      address: getAddress('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'),
      native: false
    }),
    Object.freeze({
      optionId: 'dai-ethereum',
      assetId: 'dai',
      networkId: 'ethereum',
      symbol: 'DAI',
      decimals: 18,
      address: getAddress('0x6b175474e89094c44da98b954eedeac495271d0f'),
      native: false
    })
  ])

export const ETHEREUM_UNISWAP_ROUTE_BASES = Object.freeze(
  ETHEREUM_SWAP_ASSETS.map((asset) => asset.address)
)

export function getEthereumSwapAsset(
  optionId: SwapAssetOptionId
): EthereumSwapAsset | undefined {
  return ETHEREUM_SWAP_ASSETS.find((asset) => asset.optionId === optionId)
}
