import { getAddress } from 'ethers'

import type {
  CustomAssetDefinition,
  CustomEvmNetworkDefinition
} from '../../shared/assets'
import type {
  ChainAdapter,
  ChainAdapterContext
} from '../chains/foundation/adapter'
import { createTonAdapter, DEFAULT_TON_ADAPTER_CONFIG } from '../chains/ton/adapter'
import type { TonAdapterConfig, TonJettonDefinition } from '../chains/ton/types'
import { createTronAdapter } from '../chains/tron/adapter'
import { DEFAULT_TRON_NETWORKS } from '../chains/tron/config'
import type { TronNetworkConfig, TronTokenDefinition } from '../chains/tron/types'
import {
  createCustomEvmNetworkAdapterOptions,
  createEvmChainAdapter,
  type CreateEvmChainAdapterOptions
} from './evmTransactions'
import {
  getEvmNetworkConfig
} from './evmNetworks'
import {
  createSolanaChainAdapter,
  type CreateSolanaChainAdapterOptions
} from './solanaTransactions'
import { getWalletCoreProductNetwork } from './walletCoreProductNetworks'

function metadata(asset: CustomAssetDefinition, key: string): string {
  const value = asset.metadata[key]
  if (typeof value !== 'string' || !value) {
    throw new Error(`${asset.symbol} is missing its verified ${key} identity`)
  }
  return value
}

function evmOptions(
  asset: CustomAssetDefinition,
  customNetwork?: CustomEvmNetworkDefinition
): CreateEvmChainAdapterOptions {
  if (asset.protocol !== 'evm-erc20' && asset.protocol !== 'evm-native') {
    throw new Error('The custom asset is not an EVM asset')
  }
  let options: CreateEvmChainAdapterOptions = {}
  if (asset.protocol === 'evm-erc20') {
    const contractAddress = getAddress(
      metadata(asset, 'contractAddress').toLowerCase()
    )
    if (asset.decimals < 0 || asset.decimals > 30) {
      throw new Error('ARX supports custom EVM tokens with 0 to 30 decimals')
    }
    if (
      asset.adapterAssetId.toLowerCase() !==
      `evm:erc20:${contractAddress.toLowerCase()}`
    ) {
      throw new Error('The custom EVM token contract identity is inconsistent')
    }
    options = {
      customToken: {
        assetId: asset.adapterAssetId,
        address: contractAddress,
        symbol: asset.symbol,
        decimals: asset.decimals
      }
    }
  }
  if (asset.networkId.startsWith('custom-evm-')) {
    if (!customNetwork || customNetwork.id !== asset.networkId) {
      throw new Error('The custom EVM network definition is unavailable')
    }
    if (
      asset.protocol === 'evm-native' &&
      (asset.decimals !== 18 ||
        asset.adapterAssetId !== `evm:native:${customNetwork.chainId}` ||
        metadata(asset, 'chainId') !== String(customNetwork.chainId) ||
        asset.symbol !== customNetwork.nativeSymbol)
    ) {
      throw new Error('The custom EVM native asset identity is inconsistent')
    }
    return {
      ...options,
      ...createCustomEvmNetworkAdapterOptions(customNetwork)
    }
  }
  if (asset.protocol === 'evm-native') {
    throw new Error('A custom EVM native asset requires its saved network')
  }
  return options
}

function solanaOptions(
  asset: CustomAssetDefinition
): CreateSolanaChainAdapterOptions {
  return {
    customToken: {
      assetId: asset.adapterAssetId,
      mint: metadata(asset, 'mintAddress'),
      symbol: asset.symbol,
      decimals: asset.decimals
    }
  }
}

function tronNetworks(asset: CustomAssetDefinition): readonly TronNetworkConfig[] {
  const token: TronTokenDefinition = Object.freeze({
    assetId: asset.adapterAssetId,
    contractAddress: metadata(asset, 'contractAddress'),
    name: asset.name,
    symbol: asset.symbol,
    decimals: asset.decimals,
    metadataPolicy: 'exact',
    issuer: 'custom'
  })
  return DEFAULT_TRON_NETWORKS.map((network) =>
    network.networkId === asset.networkId
      ? Object.freeze({
          ...network,
          tokens: Object.freeze([...network.tokens, token])
        })
      : network
  )
}

function tonConfig(asset: CustomAssetDefinition): TonAdapterConfig {
  const jetton: TonJettonDefinition = Object.freeze({
    assetId: asset.adapterAssetId,
    networkId: asset.networkId as TonJettonDefinition['networkId'],
    symbol: asset.symbol,
    decimals: asset.decimals,
    masterAddress: metadata(asset, 'masterAddress')
  })
  return Object.freeze({
    ...DEFAULT_TON_ADAPTER_CONFIG,
    jettons: Object.freeze([...DEFAULT_TON_ADAPTER_CONFIG.jettons, jetton])
  })
}

/** Creates a request-scoped adapter only where token identity is adapter config. */
export function createConfiguredCustomAssetAdapter(
  context: ChainAdapterContext,
  asset: CustomAssetDefinition,
  customNetwork?: CustomEvmNetworkDefinition
): ChainAdapter | undefined {
  switch (asset.protocol) {
    case 'evm-native':
    case 'evm-erc20':
      return createEvmChainAdapter(context, evmOptions(asset, customNetwork))
    case 'solana-spl':
      return createSolanaChainAdapter(context, solanaOptions(asset))
    case 'tron-trc20':
      return createTronAdapter(context, { networks: tronNetworks(asset) })
    case 'ton-jetton':
      return createTonAdapter(context, tonConfig(asset))
    default:
      return undefined
  }
}

export function customAssetChainId(asset: CustomAssetDefinition): string {
  switch (asset.protocol) {
    case 'evm-native':
    case 'evm-erc20':
      return 'evm'
    case 'solana-spl':
      return 'solana'
    case 'tron-trc20':
      return 'tron'
    case 'ton-jetton':
      return 'ton'
    case 'sui-coin':
      return 'sui'
    case 'aptos-coin':
    case 'aptos-fa':
      return 'aptos'
    case 'stellar-issued':
      return 'stellar'
    case 'xrp-issued':
      return 'xrp'
  }
}

export function customAssetFeePresentation(
  asset: CustomAssetDefinition,
  customNetwork?: CustomEvmNetworkDefinition
): { feeDecimals: number; feeSymbol: string } {
  if (asset.protocol === 'evm-native' || asset.protocol === 'evm-erc20') {
    if (asset.networkId.startsWith('custom-evm-')) {
      if (!customNetwork || customNetwork.id !== asset.networkId) {
        throw new Error('The custom EVM network definition is unavailable')
      }
      return { feeDecimals: 18, feeSymbol: customNetwork.nativeSymbol }
    }
    const network = getEvmNetworkConfig(asset.networkId)
    if (!network) throw new Error('The built-in EVM network is unavailable')
    return { feeDecimals: network.nativeDecimals, feeSymbol: network.nativeSymbol }
  }
  if (asset.protocol === 'solana-spl') {
    return { feeDecimals: 9, feeSymbol: 'SOL' }
  }
  if (asset.protocol === 'tron-trc20') {
    return { feeDecimals: 6, feeSymbol: 'TRX' }
  }
  const network = getWalletCoreProductNetwork(
    asset.networkId as Parameters<typeof getWalletCoreProductNetwork>[0]
  )
  return { feeDecimals: network.decimals, feeSymbol: network.feeSymbol }
}

export function customAssetNativeBalanceId(
  asset: CustomAssetDefinition,
  customNetwork?: CustomEvmNetworkDefinition
): string | undefined {
  if (asset.protocol === 'evm-erc20') {
    if (asset.networkId.startsWith('custom-evm-')) {
      if (!customNetwork || customNetwork.id !== asset.networkId) {
        throw new Error('The custom EVM network definition is unavailable')
      }
      return `evm:native:${customNetwork.chainId}`
    }
    return getEvmNetworkConfig(asset.networkId)?.nativeAssetId
  }
  if (asset.protocol === 'evm-native') return undefined
  if (asset.protocol === 'tron-trc20') return 'tron:trx'
  return undefined
}
