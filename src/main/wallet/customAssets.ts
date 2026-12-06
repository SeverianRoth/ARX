import { createHash } from 'node:crypto'

import {
  FetchRequest,
  getAddress,
  Interface,
  isAddress,
  JsonRpcProvider
} from 'ethers'
import { PublicKey } from '@solana/web3.js'

import type {
  AddCustomEvmNetworkRequest,
  AddCustomAssetRequest,
  CustomAssetBuiltinNetworkId,
  CustomAssetDefinition,
  CustomAssetId,
  CustomEvmNetworkDefinition,
  CustomEvmNetworkId,
  WalletAssetCatalog
} from '../../shared/assets'
import type { EvmWalletNetworkId } from '../../shared/wallet'
import { createChainTransport } from '../chains/foundation/transport'
import { createAptosCoinAssetId, createAptosFungibleAssetId, parseAptosAssetId } from '../chains/aptos/codec'
import { AptosProxyClient } from '../chains/aptos/client'
import { APTOS_OFFICIAL_NETWORKS } from '../chains/aptos/constants'
import { normalizeCoinType, validateCoinMetadata } from '../chains/sui/validation'
import { createSuiRpcClient } from '../chains/sui/rpc'
import type { SuiNetworkId } from '../chains/sui/constants'
import { parseStellarAssetId, assertTrustedStellarAsset } from '../chains/stellar/codec'
import { getStellarNetwork } from '../chains/stellar/network'
import { createIssuedAsset } from '../chains/xrp/amounts'
import { XRP_ISSUED_ATOMIC_DECIMALS, XRP_NETWORKS } from '../chains/xrp/types'
import { parseTonAddress } from '../chains/ton/address'
import { DEFAULT_TON_ADAPTER_CONFIG } from '../chains/ton/adapter'
import { decodeTronAddress } from '../chains/tron/address'
import { DEFAULT_TRON_NETWORKS } from '../chains/tron/config'
import { TronNodeClient } from '../chains/tron/nodeClient'
import { parseTokenMetadataResult } from '../chains/tron/nodeState'
import type { NetworkTransport } from '../network/transport'
import { bindEthersTransport } from '../network/transport'
import {
  getEvmNetworkConfig,
  getEvmNetworkConfigByChainId
} from './evmNetworks'
import { createSolanaConnection } from './solanaRpc'

const ERC20_METADATA = new Interface([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)'
])
const SOLANA_LEGACY_TOKEN_PROGRAM =
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const CUSTOM_EVM_RPC_TIMEOUT_MS = 12_000
export const TRUST_WALLET_ASSETS_REVISION =
  '1ff4fcdb33e835bb537db56d9e6f0821918df52f'
export const GRAM_ETHEREUM_WRAPPED_CONTRACT =
  '0x582d872A1B094FC48F5DE31D3B73F2D9bE47def1'
const TRUST_WALLET_ASSET_BASE_URL =
  `https://raw.githubusercontent.com/trustwallet/assets/${TRUST_WALLET_ASSETS_REVISION}/blockchains`
const TRUST_WALLET_CUSTOM_EVM_NATIVE_NAMESPACES: Readonly<
  Record<string, string>
> = Object.freeze({
  '100': 'xdai'
})
const TRUST_WALLET_LOGO_TIMEOUT_MS = 4_500
const TRUST_WALLET_LOGO_MAX_BYTES = 256 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CONTROL_OR_BIDI =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u
const ACCENTS = [
  '#006efe',
  '#8c8cdb',
  '#26a17b',
  '#f7931a',
  '#6fbcf0',
  '#c46cf0',
  '#e1526b',
  '#0ac18e'
] as const

const NETWORK_LABELS: Readonly<
  Record<CustomAssetBuiltinNetworkId, { name: string; environment: 'mainnet' }>
> = Object.freeze({
  ethereum: { name: 'Ethereum', environment: 'mainnet' },
  bsc: { name: 'BNB Smart Chain', environment: 'mainnet' },
  base: { name: 'Base', environment: 'mainnet' },
  arbitrum: { name: 'Arbitrum One', environment: 'mainnet' },
  polygon: { name: 'Polygon PoS', environment: 'mainnet' },
  avalanche: { name: 'Avalanche C-Chain', environment: 'mainnet' },
  optimism: { name: 'OP Mainnet', environment: 'mainnet' },
  hyperevm: { name: 'HyperEVM', environment: 'mainnet' },
  plasma: { name: 'Plasma Mainnet Beta', environment: 'mainnet' },
  monad: { name: 'Monad Mainnet', environment: 'mainnet' },
  solana: { name: 'Solana', environment: 'mainnet' },
  'tron-mainnet': { name: 'TRON', environment: 'mainnet' },
  'ton-mainnet': { name: 'TON', environment: 'mainnet' },
  'sui-mainnet': { name: 'Sui', environment: 'mainnet' },
  'aptos-mainnet': { name: 'Aptos', environment: 'mainnet' },
  'stellar-mainnet': { name: 'Stellar', environment: 'mainnet' },
  'xrp-mainnet': { name: 'XRP Ledger', environment: 'mainnet' }
})

/**
 * Preserve immutable on-chain token metadata for diagnostics while applying
 * current, contract-scoped display branding. Never alias by name or symbol:
 * arbitrary ERC-20 contracts can copy either value.
 */
export function applyCurrentAssetBranding(
  asset: CustomAssetDefinition
): CustomAssetDefinition {
  const contractAddress = asset.metadata.contractAddress?.toLowerCase()
  if (
    asset.protocol !== 'evm-erc20' ||
    asset.networkId !== 'ethereum' ||
    contractAddress !== GRAM_ETHEREUM_WRAPPED_CONTRACT.toLowerCase()
  ) {
    return asset
  }

  const metadata: Record<string, string> = {
    ...asset.metadata,
    displayBrand: 'gram'
  }
  if (!metadata.onChainName && asset.name !== 'Gram') {
    metadata.onChainName = asset.name
  }
  if (!metadata.onChainSymbol && asset.symbol !== 'GRAM') {
    metadata.onChainSymbol = asset.symbol
  }

  if (
    asset.name === 'Gram' &&
    asset.symbol === 'GRAM' &&
    asset.accent === '#30A1F5' &&
    asset.metadata.displayBrand === 'gram' &&
    metadata.onChainName === asset.metadata.onChainName &&
    metadata.onChainSymbol === asset.metadata.onChainSymbol
  ) {
    return asset
  }

  return Object.freeze({
    ...asset,
    name: 'Gram',
    symbol: 'GRAM',
    accent: '#30A1F5',
    metadata: Object.freeze(metadata)
  })
}

function digest24(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24)
}

function assetId(protocol: string, networkId: string, adapterAssetId: string): CustomAssetId {
  return `custom-${digest24(`${protocol}\u0000${networkId}\u0000${adapterAssetId}`)}`
}

function customEvmNetworkId(chainId: number): CustomEvmNetworkId {
  return `custom-evm-${digest24(`evm\u0000${chainId}`)}`
}

function accentFor(value: string): string {
  const index = Number.parseInt(digest24(value).slice(0, 8), 16) % ACCENTS.length
  return ACCENTS[index]
}

function safeDisplayText(value: string, label: string, maximum: number): string {
  const normalized = value.trim()
  if (
    !normalized ||
    normalized.length > maximum ||
    CONTROL_OR_BIDI.test(normalized)
  ) {
    throw new Error(`${label} metadata is invalid`)
  }
  return normalized
}

function safeSymbol(value: string): string {
  return safeDisplayText(value, 'Token symbol', 24)
}

function safeNativeSymbol(value: string): string {
  const symbol = safeDisplayText(value, 'Native symbol', 12)
  if (!/^[A-Za-z0-9]{1,12}$/u.test(symbol)) {
    throw new Error('Native symbol must contain only letters and numbers')
  }
  return symbol
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(normalized)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    )
  }
  if (normalized.includes(':')) {
    return (
      normalized === '::' ||
      normalized === '::1' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80:') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:169.254.') ||
      normalized.startsWith('::ffff:192.168.')
    )
  }
  return false
}

function publicHttpsUrl(value: string, label: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch (error) {
    throw new Error(`${label} is invalid`, { cause: error })
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '' && url.pathname !== '/')
  ) {
    throw new Error(`${label} must be a credential-free HTTPS origin`)
  }
  if (isPrivateOrLocalHostname(url.hostname)) {
    throw new Error(`${label} cannot target a local or private network host`)
  }
  return url.origin
}

function definition(
  options: Omit<CustomAssetDefinition, 'id' | 'accent' | 'createdAt'> & {
    createdAt?: string
  }
): CustomAssetDefinition {
  const id = assetId(options.protocol, options.networkId, options.adapterAssetId)
  return Object.freeze({
    ...options,
    id,
    accent: accentFor(id),
    createdAt: options.createdAt ?? new Date().toISOString()
  })
}

export function createCustomEvmNativeAsset(
  network: CustomEvmNetworkDefinition
): CustomAssetDefinition {
  return definition({
    protocol: 'evm-native',
    networkId: network.id,
    networkName: network.name,
    environment: 'custom',
    adapterAssetId: `evm:native:${network.chainId}`,
    name: network.nativeSymbol,
    symbol: network.nativeSymbol,
    decimals: 18,
    createdAt: network.createdAt,
    metadata: { chainId: String(network.chainId) }
  })
}

export function ensureCustomEvmNativeAssets(
  catalog: WalletAssetCatalog
): WalletAssetCatalog {
  const present = new Set(
    catalog.customAssets.flatMap((asset) =>
      asset.protocol === 'evm-native' ? [asset.networkId] : []
    )
  )
  const missing = catalog.customEvmNetworks
    .filter((network) => !present.has(network.id))
    .map(createCustomEvmNativeAsset)
  return missing.length === 0
    ? catalog
    : { ...catalog, customAssets: [...catalog.customAssets, ...missing] }
}

function builtInNetwork(networkId: CustomAssetBuiltinNetworkId) {
  return NETWORK_LABELS[networkId]
}

export function trustWalletAssetLogoUrl(
  asset: CustomAssetDefinition
): string | undefined {
  if (asset.protocol === 'evm-native') {
    const chainId = asset.metadata.chainId
    const blockchain = chainId
      ? TRUST_WALLET_CUSTOM_EVM_NATIVE_NAMESPACES[chainId]
      : undefined
    if (
      asset.environment !== 'custom' ||
      !chainId ||
      !blockchain ||
      asset.adapterAssetId !== `evm:native:${chainId}`
    ) {
      return undefined
    }
    return `${TRUST_WALLET_ASSET_BASE_URL}/${blockchain}/info/logo.png`
  }

  if (asset.environment !== 'mainnet') return undefined

  let blockchain: string | undefined
  let identifier: string | undefined
  switch (asset.protocol) {
    case 'evm-erc20': {
      if (asset.networkId === 'ethereum') blockchain = 'ethereum'
      if (asset.networkId === 'bsc') blockchain = 'smartchain'
      if (asset.networkId === 'base') blockchain = 'base'
      if (asset.networkId === 'arbitrum') blockchain = 'arbitrum'
      if (asset.networkId === 'polygon') blockchain = 'polygon'
      if (asset.networkId === 'avalanche') blockchain = 'avalanchec'
      if (asset.networkId === 'optimism') blockchain = 'optimism'
      if (asset.networkId === 'plasma') blockchain = 'plasma'
      if (asset.networkId === 'monad') blockchain = 'monad'
      const contractAddress = asset.metadata.contractAddress
      if (blockchain && contractAddress && isAddress(contractAddress)) {
        identifier = getAddress(contractAddress.toLowerCase())
      }
      break
    }
    case 'solana-spl': {
      if (asset.networkId !== 'solana') break
      const mintAddress = asset.metadata.mintAddress
      if (mintAddress && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/u.test(mintAddress)) {
        blockchain = 'solana'
        identifier = mintAddress
      }
      break
    }
    case 'tron-trc20': {
      if (asset.networkId !== 'tron-mainnet') break
      const contractAddress = asset.metadata.contractAddress
      if (
        contractAddress &&
        /^T[1-9A-HJ-NP-Za-km-z]{33}$/u.test(contractAddress)
      ) {
        blockchain = 'tron'
        identifier = contractAddress
      }
      break
    }
    default:
      break
  }

  if (!blockchain || !identifier) return undefined
  return `${TRUST_WALLET_ASSET_BASE_URL}/${blockchain}/assets/${encodeURIComponent(identifier)}/logo.png`
}

function isSafePng(bytes: Buffer): boolean {
  if (
    bytes.length < 24 ||
    bytes.length > TRUST_WALLET_LOGO_MAX_BYTES ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    bytes.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    return false
  }
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  return width > 0 && width <= 1_024 && height > 0 && height <= 1_024
}

export async function loadTrustWalletAssetLogo(
  transport: NetworkTransport,
  asset: CustomAssetDefinition
): Promise<string | undefined> {
  const url = trustWalletAssetLogoUrl(asset)
  if (!url) return undefined

  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(),
    TRUST_WALLET_LOGO_TIMEOUT_MS
  )
  try {
    const response = await transport.fetch(url, {
      cache: 'no-store',
      redirect: 'error',
      headers: { Accept: 'image/png' },
      signal: controller.signal
    })
    if (!response.ok) return undefined
    const contentType = response.headers.get('content-type')
    if (contentType?.split(';', 1)[0].trim().toLowerCase() !== 'image/png') {
      return undefined
    }
    const declaredLength = Number(response.headers.get('content-length'))
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > TRUST_WALLET_LOGO_MAX_BYTES
    ) {
      return undefined
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!isSafePng(bytes)) return undefined
    return `data:image/png;base64,${bytes.toString('base64')}`
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

function createCustomProvider(
  rpcUrl: string,
  chainId: number,
  transport: NetworkTransport
): JsonRpcProvider {
  const request = new FetchRequest(rpcUrl)
  request.timeout = CUSTOM_EVM_RPC_TIMEOUT_MS
  request.getUrlFunc = bindEthersTransport(transport)
  return new JsonRpcProvider(request, chainId, { staticNetwork: true })
}

async function readErc20Metadata(
  provider: JsonRpcProvider,
  contractAddress: string
): Promise<{ name: string; symbol: string; decimals: number }> {
  const address = getAddress(contractAddress.toLowerCase())
  if ((await provider.getCode(address)) === '0x') {
    throw new Error('No contract is deployed at this address')
  }
  const call = async (method: 'name' | 'symbol' | 'decimals') => {
    const result = await provider.call({
      to: address,
      data: ERC20_METADATA.encodeFunctionData(method)
    })
    return ERC20_METADATA.decodeFunctionResult(method, result)[0] as unknown
  }
  const [nameValue, symbolValue, decimalsValue] = await Promise.all([
    call('name'),
    call('symbol'),
    call('decimals')
  ])
  if (
    typeof nameValue !== 'string' ||
    typeof symbolValue !== 'string' ||
    typeof decimalsValue !== 'bigint' ||
    decimalsValue > 30n
  ) {
    throw new Error(
      'The contract returned unsupported ERC-20 metadata; ARX supports 0 to 30 decimals'
    )
  }
  return {
    name: safeDisplayText(nameValue, 'Token name', 120),
    symbol: safeSymbol(symbolValue),
    decimals: Number(decimalsValue)
  }
}

async function inspectBuiltinEvm(
  transport: NetworkTransport,
  networkId: EvmWalletNetworkId,
  contractAddress: string
): Promise<CustomAssetDefinition> {
  const network = getEvmNetworkConfig(networkId)
  if (!network) throw new Error(`${networkId} is not an active EVM network`)
  const address = isAddress(contractAddress)
    ? getAddress(contractAddress.toLowerCase())
    : undefined
  if (!address) throw new Error('Enter a valid EVM contract address')
  const existing = Object.entries(network.tokens).find(
    ([, token]) => token?.address.toLowerCase() === address.toLowerCase()
  )
  if (existing) {
    throw new Error(`${existing[0].toUpperCase()} is already built into ARX on ${network.name}`)
  }
  const { withEvmProvider } = await import('./evmRpc')
  const metadata = await withEvmProvider(network, transport, (provider) =>
    readErc20Metadata(provider, address)
  )
  const display = builtInNetwork(networkId)
  return definition({
    protocol: 'evm-erc20',
    networkId,
    networkName: display.name,
    environment: display.environment,
    adapterAssetId: `evm:erc20:${address.toLowerCase()}`,
    ...metadata,
    metadata: { contractAddress: address }
  })
}

async function inspectCustomEvm(
  transport: NetworkTransport,
  input: Extract<AddCustomAssetRequest, { protocol: 'evm-erc20' }> & {
    network: Extract<
      Extract<AddCustomAssetRequest, { protocol: 'evm-erc20' }>['network'],
      { kind: 'custom' }
    >
  }
): Promise<{
  asset: CustomAssetDefinition
  network: CustomEvmNetworkDefinition
}> {
  const requested = input.network.definition
  const name = safeDisplayText(requested.name, 'Network name', 80)
  const nativeSymbol = safeNativeSymbol(requested.nativeSymbol)
  if (!Number.isSafeInteger(requested.chainId) || requested.chainId <= 0) {
    throw new Error('Chain ID must be a positive integer')
  }
  const protectedNetwork = getEvmNetworkConfigByChainId(requested.chainId)
  if (protectedNetwork) {
    throw new Error(
      `Chain ID ${requested.chainId} belongs to ${protectedNetwork.name}; use ARX's reviewed built-in network integration`
    )
  }
  const rpcUrl = publicHttpsUrl(requested.rpcUrl, 'RPC URL')
  const explorerUrl = publicHttpsUrl(requested.explorerUrl, 'Explorer URL')
  const address = isAddress(input.contractAddress)
    ? getAddress(input.contractAddress.toLowerCase())
    : undefined
  if (!address) throw new Error('Enter a valid EVM contract address')

  const provider = createCustomProvider(rpcUrl, requested.chainId, transport)
  try {
    const reportedChainId = await provider.send('eth_chainId', [])
    if (BigInt(reportedChainId) !== BigInt(requested.chainId)) {
      throw new Error('RPC endpoint reports a different chain ID')
    }
    const [metadata, latestBlock] = await Promise.all([
      readErc20Metadata(provider, address),
      provider.getBlock('latest')
    ])
    const id = customEvmNetworkId(requested.chainId)
    const network: CustomEvmNetworkDefinition = Object.freeze({
      id,
      name,
      rpcUrl,
      chainId: requested.chainId,
      nativeSymbol,
      explorerUrl,
      supportsEip1559: latestBlock?.baseFeePerGas != null,
      createdAt: new Date().toISOString()
    })
    return {
      network,
      asset: definition({
        protocol: 'evm-erc20',
        networkId: id,
        networkName: name,
        environment: 'custom',
        adapterAssetId: `evm:erc20:${address.toLowerCase()}`,
        ...metadata,
        metadata: { contractAddress: address }
      })
    }
  } finally {
    provider.destroy()
  }
}

async function inspectStandaloneCustomEvmNetwork(
  transport: NetworkTransport,
  requested: AddCustomEvmNetworkRequest
): Promise<CustomEvmNetworkDefinition> {
  const name = safeDisplayText(requested.name, 'Network name', 80)
  const nativeSymbol = safeNativeSymbol(requested.nativeSymbol)
  if (!Number.isSafeInteger(requested.chainId) || requested.chainId <= 0) {
    throw new Error('Chain ID must be a positive integer')
  }
  const protectedNetwork = getEvmNetworkConfigByChainId(requested.chainId)
  if (protectedNetwork) {
    throw new Error(
      `Chain ID ${requested.chainId} belongs to ${protectedNetwork.name}; use ARX's reviewed built-in network integration`
    )
  }
  const rpcUrl = publicHttpsUrl(requested.rpcUrl, 'RPC URL')
  const explorerUrl = publicHttpsUrl(requested.explorerUrl, 'Explorer URL')
  const provider = createCustomProvider(rpcUrl, requested.chainId, transport)
  try {
    const reportedChainId = await provider.send('eth_chainId', [])
    if (BigInt(reportedChainId) !== BigInt(requested.chainId)) {
      throw new Error('RPC endpoint reports a different chain ID')
    }
    const latestBlock = await provider.getBlock('latest')
    if (!latestBlock) {
      throw new Error('RPC endpoint did not return the latest block')
    }
    return Object.freeze({
      id: customEvmNetworkId(requested.chainId),
      name,
      rpcUrl,
      chainId: requested.chainId,
      nativeSymbol,
      explorerUrl,
      supportsEip1559: latestBlock.baseFeePerGas != null,
      createdAt: new Date().toISOString()
    })
  } finally {
    provider.destroy()
  }
}

export interface InspectedCustomAsset {
  asset: CustomAssetDefinition
  customEvmNetwork?: CustomEvmNetworkDefinition
}

export class CustomAssetInspector {
  readonly #transport: NetworkTransport

  constructor(transport: NetworkTransport) {
    this.#transport = transport
  }

  async inspectEvmNetwork(
    request: AddCustomEvmNetworkRequest
  ): Promise<{
    network: CustomEvmNetworkDefinition
    nativeAsset: CustomAssetDefinition
  }> {
    const network = await inspectStandaloneCustomEvmNetwork(
      this.#transport,
      request
    )
    const nativeAsset = await this.enrichLogo(
      createCustomEvmNativeAsset(network)
    )
    return {
      network,
      nativeAsset
    }
  }

  async inspect(request: AddCustomAssetRequest): Promise<InspectedCustomAsset> {
    const inspected = await this.#inspect(request)
    const asset = await this.enrichLogo(
      applyCurrentAssetBranding(inspected.asset)
    )
    return asset === inspected.asset ? inspected : { ...inspected, asset }
  }

  async enrichLogo(
    asset: CustomAssetDefinition
  ): Promise<CustomAssetDefinition> {
    const branded = applyCurrentAssetBranding(asset)
    if (branded.logoDataUrl) return branded
    const logoDataUrl = await loadTrustWalletAssetLogo(this.#transport, branded)
    return logoDataUrl
      ? Object.freeze({ ...branded, logoDataUrl })
      : branded
  }

  async #inspect(request: AddCustomAssetRequest): Promise<InspectedCustomAsset> {
    switch (request.protocol) {
      case 'evm-erc20': {
        if (request.network.kind === 'builtin') {
          return {
            asset: await inspectBuiltinEvm(
              this.#transport,
              request.network.networkId,
              request.contractAddress
            )
          }
        }
        const inspected = await inspectCustomEvm(this.#transport, {
          ...request,
          network: request.network
        })
        return {
          asset: inspected.asset,
          customEvmNetwork: inspected.network
        }
      }
      case 'solana-spl': {
        let mint: PublicKey
        try {
          mint = new PublicKey(request.mintAddress.trim())
        } catch (error) {
          throw new Error('Enter a valid Solana mint address', { cause: error })
        }
        const connection = createSolanaConnection(this.#transport, request.networkId)
        const account = await connection.getParsedAccountInfo(mint, 'confirmed')
        if (
          !account.value ||
          account.value.owner.toBase58() !== SOLANA_LEGACY_TOKEN_PROGRAM ||
          !('parsed' in account.value.data) ||
          account.value.data.program !== 'spl-token' ||
          account.value.data.parsed?.type !== 'mint' ||
          !Number.isInteger(account.value.data.parsed?.info?.decimals)
        ) {
          throw new Error('The address is not a legacy SPL Token mint supported by ARX')
        }
        const decimals = account.value.data.parsed.info.decimals as number
        if (decimals < 0 || decimals > 255) {
          throw new Error('The SPL mint reports invalid decimals')
        }
        const display = builtInNetwork(request.networkId)
        return {
          asset: definition({
            protocol: 'solana-spl',
            networkId: request.networkId,
            networkName: display.name,
            environment: display.environment,
            adapterAssetId: `solana:spl:${mint.toBase58()}`,
            name: safeDisplayText(request.name, 'Token name', 120),
            symbol: safeSymbol(request.symbol),
            decimals,
            metadata: { mintAddress: mint.toBase58(), tokenProgram: SOLANA_LEGACY_TOKEN_PROGRAM }
          })
        }
      }
      case 'tron-trc20': {
        const contract = decodeTronAddress(request.contractAddress.trim())
        const network = DEFAULT_TRON_NETWORKS.find(
          (candidate) => candidate.networkId === request.networkId
        )
        if (!network) throw new Error('Unsupported TRON network')
        const client = new TronNodeClient(createChainTransport(this.#transport), network)
        const constantCall = (functionSelector: string) =>
          client.solidity('triggerconstantcontract', {
            owner_address: contract.hex,
            contract_address: contract.hex,
            function_selector: functionSelector,
            visible: false
          })
        const metadata = parseTokenMetadataResult({
          name: await constantCall('name()'),
          symbol: await constantCall('symbol()'),
          decimals: await constantCall('decimals()')
        })
        const display = builtInNetwork(request.networkId)
        return {
          asset: definition({
            protocol: 'tron-trc20',
            networkId: request.networkId,
            networkName: display.name,
            environment: display.environment,
            adapterAssetId: `tron:trc20:${digest24(contract.hex)}`,
            name: safeDisplayText(metadata.name, 'Token name', 120),
            symbol: safeSymbol(metadata.symbol),
            decimals: metadata.decimals,
            metadata: { contractAddress: contract.base58, contractHex: contract.hex }
          })
        }
      }
      case 'ton-jetton': {
        const network = DEFAULT_TON_ADAPTER_CONFIG.networks[request.networkId]
        const master = parseTonAddress(request.masterAddress, network)
        const display = builtInNetwork(request.networkId)
        return {
          asset: definition({
            protocol: 'ton-jetton',
            networkId: request.networkId,
            networkName: display.name,
            environment: display.environment,
            adapterAssetId: `ton:jetton:${master.raw}`,
            name: safeDisplayText(request.name, 'Token name', 120),
            symbol: safeSymbol(request.symbol),
            decimals: request.decimals,
            metadata: { masterAddress: master.raw }
          })
        }
      }
      case 'sui-coin': {
        const coinType = normalizeCoinType(request.coinType.trim())
        const client = createSuiRpcClient(
          createChainTransport(this.#transport),
          request.networkId as SuiNetworkId
        )
        const raw = (await client.getCoinMetadata({ coinType })).coinMetadata
        const metadata = validateCoinMetadata(coinType, raw)
        const display = builtInNetwork(request.networkId)
        return {
          asset: definition({
            protocol: 'sui-coin',
            networkId: request.networkId,
            networkName: display.name,
            environment: display.environment,
            adapterAssetId: coinType,
            name: metadata.name,
            symbol: metadata.symbol,
            decimals: metadata.decimals,
            metadata: { coinType }
          })
        }
      }
      case 'aptos-coin':
      case 'aptos-fa': {
        const adapterAssetId =
          request.protocol === 'aptos-coin'
            ? createAptosCoinAssetId(request.coinType.trim())
            : createAptosFungibleAssetId(request.metadataAddress.trim())
        const parsed = parseAptosAssetId(adapterAssetId)
        const network = APTOS_OFFICIAL_NETWORKS.find(
          (candidate) => candidate.networkId === request.networkId
        )
        if (!network) throw new Error('Unsupported Aptos network')
        const client = new AptosProxyClient(createChainTransport(this.#transport), network)
        const metadata = (await client.getAssetMetadata([parsed], 'refreshBalances')).get(
          adapterAssetId
        )
        if (!metadata) throw new Error('Aptos asset metadata is unavailable')
        const display = builtInNetwork(request.networkId)
        return {
          asset: definition({
            protocol: request.protocol,
            networkId: request.networkId,
            networkName: display.name,
            environment: display.environment,
            adapterAssetId,
            name: metadata.name,
            symbol: metadata.symbol,
            decimals: metadata.decimals,
            metadata: {
              standard: metadata.standard,
              lookupKey: metadata.lookupKey,
              tokenStandard: metadata.tokenStandard
            }
          })
        }
      }
      case 'stellar-issued': {
        const network = getStellarNetwork(request.networkId)
        const parsed = parseStellarAssetId(
          `stellar:${request.assetCode.trim()}:${request.issuer.trim()}`
        )
        assertTrustedStellarAsset(network, parsed)
        const display = builtInNetwork(request.networkId)
        return {
          asset: definition({
            protocol: 'stellar-issued',
            networkId: request.networkId,
            networkName: display.name,
            environment: display.environment,
            adapterAssetId: parsed.id,
            name: parsed.code,
            symbol: parsed.code,
            decimals: 7,
            metadata: { assetCode: parsed.code, issuer: parsed.issuer as string }
          })
        }
      }
      case 'xrp-issued': {
        const network = XRP_NETWORKS[request.networkId]
        const issued = createIssuedAsset({
          currency: request.currencyCode.trim(),
          issuer: request.issuer.trim(),
          network
        })
        const display = builtInNetwork(request.networkId)
        return {
          asset: definition({
            protocol: 'xrp-issued',
            networkId: request.networkId,
            networkName: display.name,
            environment: display.environment,
            adapterAssetId: issued.assetId,
            name: issued.name ?? issued.symbol,
            symbol: issued.symbol,
            decimals: XRP_ISSUED_ATOMIC_DECIMALS,
            metadata: { currencyCode: issued.currency, issuer: issued.issuer }
          })
        }
      }
    }
  }
}
