import { WETH9 } from '@uniswap/sdk-core'
import { getAddress } from 'ethers'

import {
  EVM_WALLET_NETWORK_IDS,
  SWAP_ASSET_OPTION_IDS,
  isEvmWalletNetworkId,
  type EvmWalletNetworkId,
  type SwapAssetOptionId,
  type WalletAssetId
} from '../../shared/wallet'
import type {
  CustomAssetDefinition,
  WalletAssetCatalog
} from '../../shared/assets'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { EthereumSwapAsset } from './ethereumSwapConfig'

/** Native-currency sentinel used only as cross-chain asset metadata. */
const NATIVE_ROUTING_SENTINEL = getAddress(
  '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
)

const NATIVE_OPTION_BY_NETWORK = Object.freeze({
  ethereum: 'eth-ethereum',
  bsc: 'bnb-bsc',
  base: 'eth-base',
  arbitrum: 'eth-arbitrum',
  polygon: 'pol-polygon',
  avalanche: 'avax-avalanche',
  optimism: 'eth-optimism',
  hyperevm: 'hype-hyperevm',
  plasma: 'xpl-plasma',
  monad: 'mon-monad'
} as const satisfies Record<EvmWalletNetworkId, SwapAssetOptionId>)

const TOKEN_OPTION_BY_NETWORK = Object.freeze({
  ethereum: Object.freeze({
    usdt: 'usdt-ethereum',
    usdc: 'usdc-ethereum',
    dai: 'dai-ethereum'
  }),
  bsc: Object.freeze({
    usdt: 'usdt-bsc',
    usdc: 'usdc-bsc',
    dai: 'dai-bsc'
  }),
  base: Object.freeze({
    usdt: 'usdt-base',
    usdc: 'usdc-base',
    dai: 'dai-base'
  }),
  arbitrum: Object.freeze({
    usdt: 'usdt-arbitrum',
    usdc: 'usdc-arbitrum'
  }),
  polygon: Object.freeze({
    usdt: 'usdt-polygon',
    usdc: 'usdc-polygon'
  }),
  avalanche: Object.freeze({
    usdt: 'usdt-avalanche',
    usdc: 'usdc-avalanche'
  }),
  optimism: Object.freeze({
    usdt: 'usdt-optimism',
    usdc: 'usdc-optimism'
  }),
  hyperevm: Object.freeze({ usdc: 'usdc-hyperevm' }),
  plasma: Object.freeze({ usdt: 'usdt-plasma' }),
  monad: Object.freeze({ usdc: 'usdc-monad' })
} as const satisfies Record<
  EvmWalletNetworkId,
  Partial<Record<WalletAssetId, SwapAssetOptionId>>
>)

const WRAPPED_NATIVE_OVERRIDES: Partial<
  Record<EvmWalletNetworkId, string>
> = Object.freeze({
  // Canonical wrapped HYPE deployment used for transaction metadata.
  hyperevm: getAddress('0x5555555555555555555555555555555555555555'),
  // Plasma has no admitted local DEX adapter. Do not invent a wrapped-token
  // deployment for cross-chain metadata.
  plasma: NATIVE_ROUTING_SENTINEL
})

function wrappedNative(networkId: EvmWalletNetworkId): string {
  const network = EVM_NETWORKS[networkId]
  const official = WETH9[network.chainId]?.address
  const address = official ?? WRAPPED_NATIVE_OVERRIDES[networkId]
  if (!address) {
    throw new Error(`No verified wrapped-native asset for ${networkId}`)
  }
  return getAddress(address)
}

function createAssets(): readonly EthereumSwapAsset[] {
  const optionIds = new Set<string>(SWAP_ASSET_OPTION_IDS)
  const assets: EthereumSwapAsset[] = []
  for (const networkId of EVM_WALLET_NETWORK_IDS) {
    const network = EVM_NETWORKS[networkId]
    assets.push(
      Object.freeze({
        optionId: NATIVE_OPTION_BY_NETWORK[networkId],
        assetId: network.nativeAssetId,
        networkId,
        symbol: network.nativeSymbol,
        decimals: network.nativeDecimals,
        address: wrappedNative(networkId),
        native: true
      })
    )
    for (const [assetId, token] of Object.entries(network.tokens)) {
      if (!token) continue
      const optionId = TOKEN_OPTION_BY_NETWORK[networkId][
        assetId as keyof (typeof TOKEN_OPTION_BY_NETWORK)[typeof networkId]
      ] as SwapAssetOptionId | undefined
      if (!optionId || !optionIds.has(optionId)) {
        throw new Error(
          `The ${networkId} ${assetId} token has no swap asset identity`
        )
      }
      assets.push(
        Object.freeze({
          optionId,
          assetId: assetId as WalletAssetId,
          networkId,
          symbol: assetId.toUpperCase(),
          decimals: token.decimals,
          address: getAddress(token.address),
          native: false
        })
      )
    }
  }
  return Object.freeze(assets)
}

export const EVM_SWAP_ASSETS = createAssets()

export const EVM_SWAP_ASSETS_BY_NETWORK: Readonly<
  Record<EvmWalletNetworkId, readonly EthereumSwapAsset[]>
> = Object.freeze(
  Object.fromEntries(
    EVM_WALLET_NETWORK_IDS.map((networkId) => [
      networkId,
      Object.freeze(
        EVM_SWAP_ASSETS.filter((asset) => asset.networkId === networkId)
      )
    ])
  ) as Record<EvmWalletNetworkId, readonly EthereumSwapAsset[]>
)

export function getEvmSwapAsset(
  optionId: SwapAssetOptionId
): EthereumSwapAsset | undefined {
  return EVM_SWAP_ASSETS.find((asset) => asset.optionId === optionId)
}

/** Resolve a profile-owned custom ERC-20 into the same canonical token model
 * consumed by the official venue adapters. No renderer-supplied address is
 * trusted at quote or signing time. */
export function customEvmSwapAsset(
  asset: CustomAssetDefinition
): EthereumSwapAsset | undefined {
  const adapterPrefix = 'evm:erc20:'
  if (
    asset.protocol !== 'evm-erc20' ||
    asset.environment !== 'mainnet' ||
    !isEvmWalletNetworkId(asset.networkId) ||
    !/^custom-[a-f0-9]{24}$/u.test(asset.id) ||
    !asset.adapterAssetId.startsWith(adapterPrefix) ||
    !Number.isInteger(asset.decimals) ||
    asset.decimals < 0 ||
    asset.decimals > 30
  ) {
    return undefined
  }
  let address: string
  try {
    address = getAddress(asset.adapterAssetId.slice(adapterPrefix.length))
  } catch {
    return undefined
  }
  const metadataAddress = asset.metadata.contractAddress
  if (metadataAddress) {
    try {
      if (getAddress(metadataAddress) !== address) return undefined
    } catch {
      return undefined
    }
  }
  return Object.freeze({
    optionId: asset.id,
    assetId: asset.id,
    networkId: asset.networkId,
    symbol: asset.symbol,
    decimals: asset.decimals,
    address,
    native: false
  })
}

export function resolveEvmSwapAsset(
  optionId: SwapAssetOptionId,
  catalog?: WalletAssetCatalog
): EthereumSwapAsset | undefined {
  const builtIn = getEvmSwapAsset(optionId)
  if (builtIn) return builtIn
  const custom = catalog?.customAssets.find((asset) => asset.id === optionId)
  return custom ? customEvmSwapAsset(custom) : undefined
}

export function getEvmSwapAssetsForNetwork(
  networkId: EvmWalletNetworkId
): readonly EthereumSwapAsset[] {
  return EVM_SWAP_ASSETS_BY_NETWORK[networkId]
}
