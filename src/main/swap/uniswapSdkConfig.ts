import {
  CHAIN_TO_ADDRESSES_MAP,
  V2_FACTORY_ADDRESSES,
  V3_CORE_FACTORY_ADDRESSES
} from '@uniswap/sdk-core'
import { getAddress } from 'ethers'

import type { EvmWalletNetworkId } from '../../shared/wallet'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import {
  ETHEREUM_SWAP_DEPLOYMENT,
  type PinnedEthereumContract
} from './ethereumSwapConfig'
import { getEvmSwapAssetsForNetwork } from './evmSwapConfig'

export type UniswapNetworkId = Extract<
  EvmWalletNetworkId,
  | 'ethereum'
  | 'bsc'
  | 'base'
  | 'arbitrum'
  | 'polygon'
  | 'avalanche'
  | 'optimism'
  | 'monad'
>

export interface UniswapSdkDeployment {
  readonly id: string
  readonly networkId: UniswapNetworkId
  readonly chainId: number
  readonly wrappedNative: string
  readonly permit2: PinnedEthereumContract
  readonly universalRouter: PinnedEthereumContract
  readonly v2Factory: PinnedEthereumContract
  readonly v3Factory: PinnedEthereumContract
  readonly v3QuoterV2: PinnedEthereumContract
  readonly v4Quoter: PinnedEthereumContract
  readonly v3FeeTiers: readonly [100, 500, 3_000, 10_000]
  readonly v4HooklessFeeTiers: readonly {
    readonly fee: 100 | 500 | 3_000 | 10_000
    readonly tickSpacing: 1 | 10 | 60 | 200
  }[]
  readonly quoteTtlMs: number
  readonly transactionDeadlineSeconds: number
  readonly references: {
    readonly sdkCore: '7.10.1'
    readonly v2Sdk: '4.17.0'
    readonly v3Sdk: '3.27.0'
    readonly v4Sdk: '1.25.6-source-port'
    readonly universalRouterSdk: '4.29.5-address-map-port'
  }
}

const PERMIT2 = getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3')
const V3_QUOTER_V2_BY_CHAIN = Object.freeze({
  1: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  10: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  56: '0x78D78E420Da98ad378D7799bE8f4AF69033EB077',
  137: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  143: '0x2d01411773c8c24805306e89a41f7855c3c4fe65',
  8453: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
  42161: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  43114: '0xbe0F5544EC67e9B3b2D979aaA43f18Fd87E6257F'
} as const)

// Minimally ported from the official Universal Router SDK deployment map. The
// full package is intentionally not loaded because it duplicates ARX's
// independently validated encoder and brings an obsolete dependency graph.
const UNIVERSAL_ROUTER_V2_BY_CHAIN = Object.freeze({
  1: '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af',
  10: '0x851116D9223fabED8E56C0E6b8Ad0c31d98B3507',
  56: '0x1906c1d672b88cD1B9Ac7593301cA990F94Eae07',
  137: '0x1095692A6237d83C6a72F3F5eFEdb9A670C49223',
  143: '0x0D97Dc33264bfc1C226207428A79b26757fB9dc3',
  8453: '0x6fF5693b99212Da76ad316178A184AB56D299b43',
  42161: '0xA51afAFe0263b40EdaEf0Df8781eA9aa03E381a3',
  43114: '0x94b75331AE8d42C1b61065089B7D48FE14Aa73b7'
} as const)

const NETWORKS: readonly UniswapNetworkId[] = Object.freeze([
  'ethereum',
  'bsc',
  'base',
  'arbitrum',
  'polygon',
  'avalanche',
  'optimism',
  'monad'
])

type NonEthereumUniswapNetworkId = Exclude<UniswapNetworkId, 'ethereum'>
type UniswapRuntimeCodeHashes = Readonly<{
  permit2: string
  universalRouter: string
  v2Factory: string
  v3Factory: string
  v3QuoterV2: string
  v4Quoter: string
}>

// Runtime bytecode observed through the configured mainnet RPC set on
// 2026-08-13 for the exact official SDK addresses above. Constructor
// immutables make several hashes chain-specific even when code size matches.
// Quote construction still re-fetches and verifies every contract at one
// explicit block before creating the signed-route commitment.
const NON_ETHEREUM_UNISWAP_RUNTIME_CODE_HASHES: Readonly<
  Record<NonEthereumUniswapNetworkId, UniswapRuntimeCodeHashes>
> = Object.freeze({
  bsc: Object.freeze({
    universalRouter:
      '0x4899c516cf2f0b82251ab88630a9b326d1a2668855c553f9f5a0ea2de993e63b',
    permit2:
      '0x48774d936722dd7002887f307f58bcddb3eeabad39149e7dcb5c08e4ebe3310f',
    v2Factory:
      '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    v3Factory:
      '0x34b1009d0f004e58da791225992645e2df7697ac71ac89dc5e80469c4ef7e322',
    v3QuoterV2:
      '0xb6652d71ca265e7b2b5f066661fec38c8c22eb9a9c17b8a5c0fae62ec401bc55',
    v4Quoter:
      '0xaa14bdb3b2246fb3d795e19c7ca78e8908539f593344b9ff971ce3bdf2d06d08'
  }),
  base: Object.freeze({
    universalRouter:
      '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    permit2:
      '0xa67739abc3ede9dbdc0491636c67d6a14ac07fab9030c3f509b1eb7b11dff8ed',
    v2Factory:
      '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    v3Factory:
      '0x95707a4ac71f20181a63ef7d180e3c625be5d20fc8f6f980befa966bad568132',
    v3QuoterV2:
      '0xceb5b8bc35e09fc64b1c48c6b920e0d2e37d5710e4f3ef214e1a81f75acee51e',
    v4Quoter:
      '0x9a5c0cdd56325bef0e48cdab071a4b6a7f877e1271c2e08510998d724a038bb3'
  }),
  arbitrum: Object.freeze({
    universalRouter:
      '0xc15e8e18812f640245cac34716a18270e3d3288e99b328a410401888ff484720',
    permit2:
      '0x9e51dcb64cf56fc09a82cb41edbc17c6a2250f18dbd1b91e884c0aca02acd57c',
    v2Factory:
      '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    v3Factory:
      '0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69',
    v3QuoterV2:
      '0xd8162b13ba57ce21a146063b10658bda0a3fd15c99f768c86283fce6640858a5',
    v4Quoter:
      '0x98305ebcd33e8989a8e941072ffe9bc6dac7912ccb9d097befa2d17696da37ff'
  }),
  polygon: Object.freeze({
    universalRouter:
      '0xcce7316a5fce11c6c4f929a17f94f9bb90c4bec70d84a264dbed476c92de9f95',
    permit2:
      '0xdb0dd198c1767513d04589d8b3da05423ddc97e543440f84afe0e216693af9bb',
    v2Factory:
      '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    v3Factory:
      '0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69',
    v3QuoterV2:
      '0x67d7cce806743d638e191025ab4233f44e99469f1bcda4c2b4b964b8af9099d9',
    v4Quoter:
      '0x57943bde684fc70aff2a90a730bea2d5cd19031ac2abf488ae9ff827f55000e1'
  }),
  avalanche: Object.freeze({
    universalRouter:
      '0x28a5b657faca9540a6fa8e1ff4e43938b40548cdfb041d6d209ea4d7cd1f72ea',
    permit2:
      '0x081beff14e75c5a5c1e60740445f58d54ba0fef228148a11d3e4287dc3551cbb',
    v2Factory:
      '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    v3Factory:
      '0x47f23c387372ca89572f5e56d447fa7c8b15d0657bc4637e2aa1473b522a38f9',
    v3QuoterV2:
      '0x1f9854d01a71035d67f55303f7c1adfb01c3248ae648340ef3728a5003f6e0e9',
    v4Quoter:
      '0xd19dc2c1d48e835934a1078a0fb9fd46a7ed16dc6b4e096064042ba8f88e4ce0'
  }),
  optimism: Object.freeze({
    universalRouter:
      '0x4f6c277b785393c8af39c5aeb47e5b48810f43de789a747434873dd2c40d945e',
    permit2:
      '0x375714c2c948abd47bf468552c0a842d0e8002ca721efd85061a1297d6824617',
    v2Factory:
      '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    v3Factory:
      '0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69',
    v3QuoterV2:
      '0xd833dcf44a912014423afa2b637f23b5db5b7dc492494cbe3f46026a6d57b424',
    v4Quoter:
      '0x4bdf57db85ef25f0b28d136bdd4aa4aa4bca4a772f9bd9569d55bca99e8474d2'
  }),
  monad: Object.freeze({
    universalRouter:
      '0x5c84d90c7d4dbe374f13a7b506c22cadf4f9ee4f6d6106711001aee7c5153c5a',
    permit2:
      '0x332f9ca0fbd282f4a9b16f5332870dc98addc5172dd5e48ab6fa7c9be3d10fa0',
    v2Factory:
      '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
    v3Factory:
      '0x343475d01b14fa838452aebbc1b600ef871a46233c97effb3260bb9a2597d519',
    v3QuoterV2:
      '0xfb5c938fd8134c7914fe79dab101ddcfced5be5155331260408d1f070a93a23e',
    v4Quoter:
      '0x3666b10d21aee597139d129b378b2cdaeaaaaaffeb142c1f64366a7bd5be8b3b'
  })
})

function officialContract(
  address: string,
  source: string,
  runtimeCodeHash?: string
): PinnedEthereumContract {
  return Object.freeze({
    address: getAddress(address.toLowerCase()),
    source,
    ...(runtimeCodeHash ? { runtimeCodeHash } : {})
  })
}

function deployment(networkId: UniswapNetworkId): UniswapSdkDeployment {
  if (networkId === 'ethereum') {
    return Object.freeze({
      ...ETHEREUM_SWAP_DEPLOYMENT,
      networkId,
      references: Object.freeze({
        sdkCore: '7.10.1' as const,
        v2Sdk: '4.17.0' as const,
        v3Sdk: '3.27.0' as const,
        v4Sdk: '1.25.6-source-port' as const,
        universalRouterSdk: '4.29.5-address-map-port' as const
      })
    }) as UniswapSdkDeployment
  }

  const chainId = EVM_NETWORKS[networkId].chainId
  const addresses = (
    CHAIN_TO_ADDRESSES_MAP as unknown as Record<
      number,
      (typeof CHAIN_TO_ADDRESSES_MAP)[keyof typeof CHAIN_TO_ADDRESSES_MAP]
    >
  )[chainId]
  const v2Factory = (V2_FACTORY_ADDRESSES as Record<number, string | undefined>)[
    chainId
  ]
  const v3Factory = (
    V3_CORE_FACTORY_ADDRESSES as Record<number, string | undefined>
  )[chainId]
  const quoter = V3_QUOTER_V2_BY_CHAIN[chainId as keyof typeof V3_QUOTER_V2_BY_CHAIN]
  const universalRouter = UNIVERSAL_ROUTER_V2_BY_CHAIN[
    chainId as keyof typeof UNIVERSAL_ROUTER_V2_BY_CHAIN
  ]
  if (
    !addresses?.v4QuoterAddress ||
    !v2Factory ||
    !v3Factory ||
    !quoter ||
    !universalRouter
  ) {
    throw new Error(`The official Uniswap SDK has no complete ${networkId} deployment`)
  }
  const native = getEvmSwapAssetsForNetwork(networkId).find(
    (asset) => asset.native
  )
  if (!native) throw new Error(`No native swap asset for ${networkId}`)
  const runtimeHashes =
    NON_ETHEREUM_UNISWAP_RUNTIME_CODE_HASHES[networkId]

  return Object.freeze({
    id: `${networkId}-uniswap-sdk-7.10.1-ur-v2-attested-2026-08-13`,
    networkId,
    chainId,
    wrappedNative: native.address,
    permit2: officialContract(
      PERMIT2,
      'Uniswap Permit2 canonical deployment',
      runtimeHashes.permit2
    ),
    universalRouter: officialContract(
      universalRouter,
      'Uniswap Universal Router V2 official deployment map',
      runtimeHashes.universalRouter
    ),
    v2Factory: officialContract(
      v2Factory,
      '@uniswap/sdk-core V2 factory deployment map',
      runtimeHashes.v2Factory
    ),
    v3Factory: officialContract(
      v3Factory,
      '@uniswap/sdk-core V3 factory deployment map',
      runtimeHashes.v3Factory
    ),
    v3QuoterV2: officialContract(
      quoter,
      'Uniswap QuoterV2 official deployment',
      runtimeHashes.v3QuoterV2
    ),
    v4Quoter: officialContract(
      addresses.v4QuoterAddress,
      '@uniswap/sdk-core hookless V4 Quoter deployment',
      runtimeHashes.v4Quoter
    ),
    v3FeeTiers: Object.freeze([100, 500, 3_000, 10_000] as const),
    v4HooklessFeeTiers: Object.freeze([
      Object.freeze({ fee: 100 as const, tickSpacing: 1 as const }),
      Object.freeze({ fee: 500 as const, tickSpacing: 10 as const }),
      Object.freeze({ fee: 3_000 as const, tickSpacing: 60 as const }),
      Object.freeze({ fee: 10_000 as const, tickSpacing: 200 as const })
    ]),
    quoteTtlMs: 60_000,
    transactionDeadlineSeconds: 120,
    references: Object.freeze({
      sdkCore: '7.10.1' as const,
      v2Sdk: '4.17.0' as const,
      v3Sdk: '3.27.0' as const,
      v4Sdk: '1.25.6-source-port' as const,
      universalRouterSdk: '4.29.5-address-map-port' as const
    })
  })
}

export const UNISWAP_SDK_DEPLOYMENTS: Readonly<
  Record<UniswapNetworkId, UniswapSdkDeployment>
> = Object.freeze(
  Object.fromEntries(
    NETWORKS.map((networkId) => [networkId, deployment(networkId)])
  ) as Record<UniswapNetworkId, UniswapSdkDeployment>
)

export function getUniswapSdkDeployment(
  networkId: EvmWalletNetworkId
): UniswapSdkDeployment | undefined {
  return UNISWAP_SDK_DEPLOYMENTS[networkId as UniswapNetworkId]
}
