import { formatUnits, id as keccakId, type JsonRpcProvider } from 'ethers'
import { Connection, PublicKey } from '@solana/web3.js'
import { networks, type Network as BitcoinNetwork } from 'bitcoinjs-lib'

import type {
  CustomAssetDefinition,
  CustomEvmNetworkDefinition,
  WalletAssetKey,
  WalletNetworkKey
} from '../../shared/assets'

import {
  BTC_ADDRESS_TYPE_NETWORK_IDS,
  isPrivacyWalletNetworkId,
  isUtxoProductNetworkId,
  isWalletCoreProductNetworkId,
  isTronWalletNetworkId,
  TRON_WALLET_NETWORK_IDS,
  type BtcAddressType,
  type EvmWalletNetworkId,
  type SolanaWalletNetworkId,
  type WalletActivityItem,
  type WalletAssetId,
  type WalletAssetMarket,
  type WalletNetworkId,
  type WalletNetworkSnapshot,
  type WalletPortfolioSnapshot,
  type WalletPublicProfile,
  type WalletRefreshRequest
} from '../../shared/wallet'
import { deriveBtcAddressFromXpub } from './derivation'
import { addressToElectrumScriptHash, ElectrumClient } from './electrum'
import { COINGECKO_IDS, EVM_NETWORKS, getSolanaTokenConfig } from './networkConfig'
import { withEvmProvider } from './evmRpc'
import type { NetworkTransport } from '../network/transport'
import { createSolanaConnection } from './solanaRpc'
import { BLOCKED_CHAIN_ACCOUNT_DERIVER } from '../chains/foundation/adapter'
import type {
  ChainAdapterContext,
  ChainAccountDeriver,
  ChainPublicAccount,
  BalanceSnapshot,
  HistorySnapshot
} from '../chains/foundation/adapter'
import type { WalletCoreAdapterBridge } from '../chains/foundation/walletCore'
import type { PrivacyWalletAdapterBridge } from '../chains/foundation/privacyWallet'
import {
  TRON_ASSET_TRX,
  TRON_ASSET_USDT
} from '../chains/tron/types'
import { walletChainAccount } from './chainAdapterSupport'
import {
  createWalletChainAdapterContext,
  createWalletChainRegistry
} from './chainRuntimeRegistry'
import { formatDecimalUnits } from './amounts'
import {
  getWalletCoreProductNetwork,
  walletCoreProductNetworksForAsset
} from './walletCoreProductNetworks'
import {
  getUtxoProductNetwork,
  utxoProductNetworksForAsset
} from './utxoProductNetworks'
import {
  getPrivacyProductNetwork,
  privacyProductNetworkSupportsAsset,
  privacyProductNetworksForAsset
} from './privacyProductNetworks'
import {
  createConfiguredCustomAssetAdapter,
  customAssetChainId,
  customAssetNativeBalanceId
} from './customAssetOperations'

const BTC_GAP_LIMIT = 20
const BTC_MAX_DERIVATION_INDEX = 1_000
const FETCH_TIMEOUT_MS = 15_000
const MEMPOOL_API = 'https://mempool.space/api'

function evmNetworksForAsset(assetId: WalletAssetId): EvmWalletNetworkId[] {
  return Object.values(EVM_NETWORKS)
    .filter(
      (network) =>
        network.nativeAssetId === assetId || network.tokens[assetId] !== undefined
    )
    .map((network) => network.networkId)
}

const ASSET_NETWORKS: Record<WalletAssetId, WalletNetworkId[]> = {
  btc: [
    ...Object.values(BTC_ADDRESS_TYPE_NETWORK_IDS)
  ],
  eth: evmNetworksForAsset('eth'),
  usdt: [
    ...evmNetworksForAsset('usdt'),
    ...TRON_WALLET_NETWORK_IDS,
    'solana'
  ],
  usdc: [
    ...evmNetworksForAsset('usdc'),
    'solana'
  ],
  dai: evmNetworksForAsset('dai'),
  sol: ['solana'],
  bnb: evmNetworksForAsset('bnb'),
  pol: evmNetworksForAsset('pol'),
  avax: evmNetworksForAsset('avax'),
  hype: evmNetworksForAsset('hype'),
  xpl: evmNetworksForAsset('xpl'),
  mon: evmNetworksForAsset('mon'),
  trx: [...TRON_WALLET_NETWORK_IDS],
  ton: walletCoreProductNetworksForAsset('ton'),
  xrp: walletCoreProductNetworksForAsset('xrp'),
  sui: walletCoreProductNetworksForAsset('sui'),
  xlm: walletCoreProductNetworksForAsset('xlm'),
  apt: walletCoreProductNetworksForAsset('apt'),
  rune: walletCoreProductNetworksForAsset('rune'),
  cacao: walletCoreProductNetworksForAsset('cacao'),
  doge: utxoProductNetworksForAsset('doge'),
  ltc: utxoProductNetworksForAsset('ltc'),
  bch: utxoProductNetworksForAsset('bch'),
  xmr: privacyProductNetworksForAsset('xmr'),
  zec: privacyProductNetworksForAsset('zec'),
  'zec-unshielded': privacyProductNetworksForAsset('zec-unshielded')
}

export function walletNetworksForAsset(
  assetId: WalletAssetId
): readonly WalletNetworkId[] {
  return ASSET_NETWORKS[assetId]
}

export type WalletAccountOverrides = Partial<
  Record<WalletNetworkId, ChainPublicAccount>
>

export function walletAdapterAssetId(
  assetId: WalletAssetId,
  networkId: WalletNetworkId
): string {
  if (isTronWalletNetworkId(networkId)) {
    if (assetId === 'trx') return TRON_ASSET_TRX
    if (assetId === 'usdt') return TRON_ASSET_USDT
    throw new Error(`${assetId.toUpperCase()} is not configured on TRON`)
  }
  if (isWalletCoreProductNetworkId(networkId)) {
    const network = getWalletCoreProductNetwork(networkId)
    if (network.walletAssetId !== assetId) {
      throw new Error(
        `${assetId.toUpperCase()} is not configured on ${networkId}`
      )
    }
    return network.adapterAssetId
  }
  if (isUtxoProductNetworkId(networkId)) {
    const network = getUtxoProductNetwork(networkId)
    if (network.walletAssetId !== assetId) {
      throw new Error(
        `${assetId.toUpperCase()} is not configured on ${networkId}`
      )
    }
    return network.adapterAssetId
  }
  if (isPrivacyWalletNetworkId(networkId)) {
    const network = getPrivacyProductNetwork(networkId)
    if (!privacyProductNetworkSupportsAsset(network, assetId)) {
      throw new Error(
        `${assetId.toUpperCase()} is not configured on ${networkId}`
      )
    }
    return assetId === 'zec-unshielded'
      ? 'zec-unshielded'
      : network.adapterAssetId
  }
  return assetId
}

export function walletBalanceAssetIds(
  assetId: WalletAssetId,
  networkId: WalletNetworkId
): readonly string[] {
  const chainAssetId = walletAdapterAssetId(assetId, networkId)
  return isTronWalletNetworkId(networkId) && assetId === 'usdt'
    ? [chainAssetId, TRON_ASSET_TRX]
    : [chainAssetId]
}

interface ElectrumHistoryItem {
  tx_hash: string
  height: number
}

interface ElectrumUtxo {
  value: number
  height: number
}

interface BitcoinRpcClient {
  requestBatch<T>(
    calls: readonly { method: string; params?: readonly unknown[] }[]
  ): Promise<T[]>
}

interface ScannedBtcAddress {
  address: string
  change: number
  index: number
  history: ElectrumHistoryItem[]
  confirmed: bigint
  unconfirmed: bigint
}

export interface BitcoinSnapshotAccount {
  addressType: BtcAddressType
  xpub: string
}

interface MempoolTransaction {
  txid: string
  status: {
    confirmed: boolean
    block_time?: number
  }
  vin: Array<{
    prevout?: {
      scriptpubkey_address?: string
      value: number
    }
  }>
  vout: Array<{
    scriptpubkey_address?: string
    value: number
  }>
}

function cleanError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replaceAll(/https?:\/\/\S+/gu, '[endpoint]').slice(0, 240)
  }
  return 'Network request failed'
}

function now(): string {
  return new Date().toISOString()
}

async function fetchJson<T>(
  transport: NetworkTransport,
  url: string,
  options: { rateLimitRetries?: number } = {}
): Promise<T> {
  const retries = options.rateLimitRetries ?? 0
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await transport.fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json'
        }
      })
      if (response.status === 429 && attempt < retries) {
        clearTimeout(timer)
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(8_000, 1_000 * 2 ** attempt))
        )
        continue
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      return (await response.json()) as T
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('HTTP 429')
}

function emptySnapshot(
  assetId: WalletAssetKey,
  networkId: WalletNetworkKey,
  error: unknown
): WalletNetworkSnapshot {
  return {
    assetId,
    networkId,
    balance: '0',
    activity: [],
    activityComplete: false,
    updatedAt: now(),
    error: cleanError(error)
  }
}

export async function getEvmSnapshot(
  transport: NetworkTransport,
  address: string,
  assetId: WalletAssetId,
  networkId: EvmWalletNetworkId
): Promise<WalletNetworkSnapshot> {
  const config = EVM_NETWORKS[networkId]
  if (!config) throw new Error(`No EVM configuration for ${networkId}`)

  return withEvmProvider(config, transport, async (provider) => {
    let balance: bigint
    let decimals: number

    if (assetId === config.nativeAssetId) {
      balance = await provider.getBalance(address, 'pending')
      decimals = 18
    } else {
      const token = config.tokens[assetId]
      if (!token) throw new Error(`${assetId.toUpperCase()} is not configured`)
      const data = `${keccakId('balanceOf(address)').slice(0, 10)}${address
        .slice(2)
        .padStart(64, '0')}`
      const result = await provider.call({
        to: token.address,
        data
      })
      balance = BigInt(result)
      decimals = token.decimals
    }

    return {
      assetId,
      networkId,
      balance: formatUnits(balance, decimals),
      activity: [],
      activityComplete: false,
      updatedAt: now()
    }
  })
}

export async function getSolanaSnapshot(
  transport: NetworkTransport,
  address: string,
  assetId: WalletAssetId,
  networkId: SolanaWalletNetworkId = 'solana'
): Promise<WalletNetworkSnapshot> {
  const connection = createSolanaConnection(transport, networkId)
  const owner = new PublicKey(address)
  let balance: string

  if (assetId === 'sol') {
    const lamports = await connection.getBalance(owner, 'confirmed')
    if (!Number.isSafeInteger(lamports) || lamports < 0) {
      throw new Error('Solana RPC returned an unsafe lamport balance')
    }
    balance = formatDecimalUnits(BigInt(lamports), 9)
  } else {
    const token = getSolanaTokenConfig(networkId, assetId)
    if (!token) throw new Error(`${assetId.toUpperCase()} is not configured on Solana`)
    const accounts = await connection.getParsedTokenAccountsByOwner(owner, {
      mint: new PublicKey(token.mint)
    })
    const raw = accounts.value.reduce((total, account) => {
      const parsed = account.account.data.parsed as {
        info: { tokenAmount: { amount: string } }
      }
      return total + BigInt(parsed.info.tokenAmount.amount)
    }, 0n)
    balance = formatUnits(raw, token.decimals)
  }

  return {
    assetId,
    networkId,
    balance,
    activity: [],
    activityComplete: false,
    updatedAt: now()
  }
}

async function scanBtcBranch(
  client: BitcoinRpcClient,
  account: BitcoinSnapshotAccount,
  change: 0 | 1,
  network: BitcoinNetwork
): Promise<ScannedBtcAddress[]> {
  const scanned: ScannedBtcAddress[] = []

  for (let start = 0; start < BTC_MAX_DERIVATION_INDEX; start += BTC_GAP_LIMIT) {
    const page = Array.from({ length: BTC_GAP_LIMIT }, (_, offset) => {
      const index = start + offset
      const bitcoinAddress = deriveBtcAddressFromXpub(
        account,
        change,
        index,
        network
      )
      return {
        address: bitcoinAddress,
        change,
        index,
        scriptHash: addressToElectrumScriptHash(bitcoinAddress, network)
      }
    })
    const histories = await client.requestBatch<unknown>(
      page.map((item) => ({
        method: 'blockchain.scripthash.get_history',
        params: [item.scriptHash]
      }))
    )
    const usedItems = page.filter(
      (_item, offset) =>
        Array.isArray(histories[offset]) && histories[offset].length > 0
    )
    const unspentResults = usedItems.length
      ? await client.requestBatch<unknown>(
          usedItems.map((item) => ({
            method: 'blockchain.scripthash.listunspent',
            params: [item.scriptHash]
          }))
        )
      : []
    const unspentByScriptHash = new Map(
      usedItems.map((item, offset) => [item.scriptHash, unspentResults[offset]])
    )
    const pageUsed = usedItems.length > 0

    page.forEach((item, offset) => {
      const history = histories[offset] as ElectrumHistoryItem[]
      const utxos = unspentByScriptHash.get(item.scriptHash) as
        | ElectrumUtxo[]
        | undefined
      const normalizedHistory = Array.isArray(history) ? history : []
      const normalizedUtxos = Array.isArray(utxos) ? utxos : []
      scanned.push({
        address: item.address,
        change: item.change,
        index: item.index,
        history: normalizedHistory,
        confirmed: normalizedUtxos.reduce(
          (total, utxo) =>
            utxo.height > 0 ? total + BigInt(utxo.value) : total,
          0n
        ),
        unconfirmed: normalizedUtxos.reduce(
          (total, utxo) =>
            utxo.height <= 0 ? total + BigInt(utxo.value) : total,
          0n
        )
      })
    })

    if (!pageUsed) break
  }

  return scanned
}

function toBtcActivity(
  transaction: MempoolTransaction,
  ownedAddresses: Set<string>
): WalletActivityItem | null {
  const ownedInputs = transaction.vin.reduce((total, input) => {
    const prevout = input.prevout
    return prevout?.scriptpubkey_address &&
      ownedAddresses.has(prevout.scriptpubkey_address)
      ? total + BigInt(prevout.value)
      : total
  }, 0n)
  const ownedOutputs = transaction.vout.reduce(
    (total, output) =>
      output.scriptpubkey_address && ownedAddresses.has(output.scriptpubkey_address)
        ? total + BigInt(output.value)
        : total,
    0n
  )
  const net = ownedOutputs - ownedInputs
  if (net === 0n && ownedInputs === 0n && ownedOutputs === 0n) return null

  const direction = net > 0n ? 'received' : net < 0n ? 'sent' : 'self'
  const counterparty =
    direction === 'received'
      ? transaction.vin.find(
          (input) =>
            input.prevout?.scriptpubkey_address &&
            !ownedAddresses.has(input.prevout.scriptpubkey_address)
        )?.prevout?.scriptpubkey_address
      : transaction.vout.find(
          (output) =>
            output.scriptpubkey_address &&
            !ownedAddresses.has(output.scriptpubkey_address)
        )?.scriptpubkey_address

  return {
    id: transaction.txid,
    txid: transaction.txid,
    direction,
    amount: formatDecimalUnits(net < 0n ? -net : net, 8),
    counterparty: counterparty ?? 'Multiple addresses',
    timestamp: transaction.status.block_time
      ? new Date(transaction.status.block_time * 1_000).toISOString()
      : undefined,
    status: transaction.status.confirmed ? 'confirmed' : 'pending'
  }
}

export function orderBitcoinHistoryTxids(
  history: readonly { readonly tx_hash: string; readonly height: number }[],
  limit = 20
): string[] {
  const ordered = [...history].sort((first, second) => {
    const firstPending = first.height <= 0
    const secondPending = second.height <= 0
    if (firstPending !== secondPending) return firstPending ? -1 : 1
    if (first.height !== second.height) return second.height - first.height
    return 0
  })
  return [...new Set(ordered.map((item) => item.tx_hash))].slice(0, limit)
}

export async function getBtcSnapshot(
  transport: NetworkTransport,
  account: BitcoinSnapshotAccount,
  options: {
    client?: BitcoinRpcClient
    network?: BitcoinNetwork
    networkId?: WalletNetworkId
    mempoolApi?: string
    includeHistory?: boolean
  } = {}
): Promise<WalletNetworkSnapshot> {
  const client = options.client ?? new ElectrumClient(transport)
  const network = options.network ?? networks.bitcoin
  const receiving = await scanBtcBranch(client, account, 0, network)
  const change = await scanBtcBranch(client, account, 1, network)
  const addresses = [...receiving, ...change]
  const satoshis = addresses.reduce(
    (total, item) => total + item.confirmed + item.unconfirmed,
    0n
  )
  const activity: WalletActivityItem[] = []
  let activityComplete = false
  if (options.includeHistory !== false) {
    const ownedAddresses = new Set(addresses.map((item) => item.address))
    const recentTxids = orderBitcoinHistoryTxids(
      addresses.flatMap((item) => item.history)
    )
    let activityFetchComplete = true
    for (const [index, txid] of recentTxids.entries()) {
      if (index > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50))
      }
      try {
        const transaction = await fetchJson<MempoolTransaction>(
          transport,
          `${options.mempoolApi ?? MEMPOOL_API}/tx/${encodeURIComponent(txid)}`,
          { rateLimitRetries: 2 }
        )
        const item = toBtcActivity(transaction, ownedAddresses)
        if (item) activity.push(item)
      } catch {
        activityFetchComplete = false
      }
    }
    activityComplete = recentTxids.length < 20 && activityFetchComplete
  }

  return {
    assetId: 'btc',
    networkId:
      options.networkId ?? BTC_ADDRESS_TYPE_NETWORK_IDS[account.addressType],
    balance: formatDecimalUnits(satoshis, 8),
    activity,
    activityComplete,
    updatedAt: now()
  }
}

interface CoinGeckoMarketValue {
  usd?: number
  usd_24h_change?: number
}

interface DefiLlamaMarketValue {
  price?: number
}

const DEFILLAMA_NETWORK_NAMESPACES: Readonly<
  Partial<Record<WalletNetworkKey, string>>
> = Object.freeze({
  ethereum: 'ethereum',
  bsc: 'bsc',
  base: 'base',
  arbitrum: 'arbitrum',
  polygon: 'polygon',
  avalanche: 'avax',
  optimism: 'optimism',
  hyperevm: 'hyperliquid',
  plasma: 'plasma',
  monad: 'monad',
  solana: 'solana',
  'tron-mainnet': 'tron',
  'ton-mainnet': 'ton',
  'sui-mainnet': 'sui',
  'aptos-mainnet': 'aptos'
})

function isMarketPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Uses the official DefiLlama chain:token identity consumed by its maintained
 * price SDK/API. Unknown custom networks and issued-asset models without a
 * canonical token address remain unpriced instead of being guessed by symbol.
 */
export function customAssetMarketKey(
  asset: CustomAssetDefinition
): string | undefined {
  const namespace = DEFILLAMA_NETWORK_NAMESPACES[asset.networkId]
  if (!namespace || asset.environment !== 'mainnet') return undefined

  let identifier: string | undefined
  switch (asset.protocol) {
    case 'evm-native':
      return undefined
    case 'evm-erc20':
    case 'tron-trc20':
      identifier = asset.metadata.contractAddress
      break
    case 'solana-spl':
      identifier = asset.metadata.mintAddress
      break
    case 'ton-jetton':
      identifier = asset.metadata.masterAddress
      break
    case 'sui-coin':
    case 'aptos-coin':
      identifier = asset.metadata.coinType
      break
    case 'aptos-fa':
      identifier = asset.metadata.metadataAddress
      break
    case 'stellar-issued':
    case 'xrp-issued':
      return undefined
  }
  const normalized = identifier?.trim()
  return normalized ? `${namespace}:${normalized}` : undefined
}

export async function fetchCustomAssetMarket(
  transport: NetworkTransport,
  asset: CustomAssetDefinition
): Promise<{ priceUsd: number } | undefined> {
  const key = customAssetMarketKey(asset)
  if (!key) return undefined
  try {
    const response = await fetchJson<{
      coins?: Record<string, DefiLlamaMarketValue>
    }>(
      transport,
      `https://coins.llama.fi/prices/current/${encodeURIComponent(key)}`
    )
    const direct = response.coins?.[key]?.price
    const normalized = response.coins?.[key.toLowerCase()]?.price
    const price = isMarketPrice(direct) ? direct : normalized
    return isMarketPrice(price) ? { priceUsd: price } : undefined
  } catch {
    // Fiat values are display-only. A pricing outage must never block the
    // independently verified token balance or any transaction operation.
    return undefined
  }
}

export async function fetchWalletMarket(
  transport: NetworkTransport,
  assetIds: WalletAssetId[]
): Promise<WalletAssetMarket[]> {
  const selected = [...new Set(assetIds)]
  if (selected.length === 0) return []
  const ids = selected.map((assetId) => COINGECKO_IDS[assetId]).join(',')
  let coinGecko: Record<string, CoinGeckoMarketValue> = {}
  try {
    coinGecko = await fetchJson<Record<string, CoinGeckoMarketValue>>(
      transport,
      `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(
        ids
      )}&vs_currencies=usd&include_24hr_change=true`
    )
  } catch {
    // DefiLlama below is the credential-free secondary source. Both requests
    // still use ARX's verified proxy transport and remain fail-closed.
  }

  const result = new Map<WalletAssetId, WalletAssetMarket>()
  for (const assetId of selected) {
    const value = coinGecko[COINGECKO_IDS[assetId]]
    if (!isMarketPrice(value?.usd)) continue
    result.set(assetId, {
      assetId,
      priceUsd: value.usd,
      ...(typeof value.usd_24h_change === 'number' &&
      Number.isFinite(value.usd_24h_change)
        ? { dayChangePercent: value.usd_24h_change }
        : {})
    })
  }

  const missing = selected.filter((assetId) => !result.has(assetId))
  if (missing.length > 0) {
    const keys = missing.map(
      (assetId) => `coingecko:${COINGECKO_IDS[assetId]}`
    )
    try {
      const fallback = await fetchJson<{
        coins?: Record<string, DefiLlamaMarketValue>
      }>(
        transport,
        `https://coins.llama.fi/prices/current/${encodeURIComponent(
          keys.join(',')
        )}`
      )
      for (const assetId of missing) {
        const key = `coingecko:${COINGECKO_IDS[assetId]}`
        const price = fallback.coins?.[key]?.price
        if (isMarketPrice(price)) {
          result.set(assetId, { assetId, priceUsd: price })
        }
      }
    } catch {
      // A market outage must not block balance or transaction refreshes. Keep
      // any primary prices that were valid and leave the rest unchanged.
    }
  }

  return selected.flatMap((assetId) => {
    const value = result.get(assetId)
    return value ? [value] : []
  })
}

export class PortfolioService {
  readonly #transport: NetworkTransport
  readonly #registry
  readonly #adapterContext: ChainAdapterContext

  constructor(
    transport: NetworkTransport,
    walletCore?: WalletCoreAdapterBridge,
    accountDeriver: ChainAccountDeriver = BLOCKED_CHAIN_ACCOUNT_DERIVER,
    privacyWallet?: PrivacyWalletAdapterBridge
  ) {
    this.#transport = transport
    this.#adapterContext = createWalletChainAdapterContext(
      transport,
      accountDeriver,
      Date.now,
      walletCore,
      privacyWallet
    )
    this.#registry = createWalletChainRegistry(
      transport,
      accountDeriver,
      Date.now,
      walletCore,
      privacyWallet
    )
  }

  async initialize(): Promise<void> {
    await this.#registry
  }

  async getReceiveAddress(
    profile: WalletPublicProfile,
    networkId: WalletNetworkId,
    accountOverride?: ChainPublicAccount,
    assetId?: WalletAssetId
  ) {
    const registry = await this.#registry
    const chainId = registry.chainIdForNetwork(networkId)
    if (!chainId) throw new Error(`${networkId} has no registered chain adapter`)
    const adapter = await registry.getAdapter(chainId)
    return adapter.getReceiveAddress({
      networkId,
      account: accountOverride ?? walletChainAccount(profile, networkId),
      ...(networkId === 'zcash-mainnet'
        ? {
            options: {
              receiverPolicy:
                assetId === 'zec-unshielded' ? 'transparent' : 'shielded'
            }
          }
        : {})
    })
  }

  dispose(): void {
    void this.#registry.then((registry) => registry.dispose())
  }

  async refreshCustomAsset(
    profile: WalletPublicProfile,
    asset: CustomAssetDefinition,
    customNetwork?: CustomEvmNetworkDefinition,
    accountOverride?: ChainPublicAccount
  ): Promise<WalletNetworkSnapshot> {
    const marketPromise = fetchCustomAssetMarket(this.#transport, asset)
    let configuredAdapter: ReturnType<
      typeof createConfiguredCustomAssetAdapter
    >
    try {
      configuredAdapter = createConfiguredCustomAssetAdapter(
        this.#adapterContext,
        asset,
        customNetwork
      )
      const adapter =
        configuredAdapter ??
        (await (await this.#registry).getAdapter(customAssetChainId(asset)))
      const account =
        accountOverride ??
        (asset.protocol === 'evm-native' ||
        asset.protocol === 'evm-erc20' ||
        asset.protocol === 'solana-spl'
          ? walletChainAccount(
              profile,
              asset.networkId as WalletNetworkId
            )
          : undefined)
      if (!account) {
        throw new Error('Unlock the wallet to refresh this token account')
      }
      const nativeBalanceId = customAssetNativeBalanceId(asset, customNetwork)
      const balances = await adapter.refreshBalances({
        networkId: asset.networkId,
        account,
        assets: [
          asset.adapterAssetId,
          ...(nativeBalanceId ? [nativeBalanceId] : [])
        ]
      })
      const balance = balances.balances.find(
        (candidate) => candidate.assetId === asset.adapterAssetId
      )
      if (!balance || balance.decimals !== asset.decimals) {
        throw new Error(`${asset.symbol} balance metadata no longer matches the added token`)
      }
      const feeBalance = nativeBalanceId
        ? balances.balances.find(
            (candidate) => candidate.assetId === nativeBalanceId
          )
        : undefined
      const market = await marketPromise
      return {
        assetId: asset.id,
        networkId: asset.networkId,
        balance: formatUnits(BigInt(balance.amountAtomic), asset.decimals),
        ...(market ?? {}),
        ...(feeBalance
          ? {
              feeBalance: {
                symbol: feeBalance.symbol,
                balance: formatUnits(
                  BigInt(feeBalance.amountAtomic),
                  feeBalance.decimals
                )
              }
            }
          : {}),
        activity: [],
        activityComplete: false,
        updatedAt: balances.observedAt
      }
    } catch (error) {
      return emptySnapshot(asset.id, asset.networkId, error)
    } finally {
      await configuredAdapter?.dispose?.()
    }
  }

  async refresh(
    profile: WalletPublicProfile,
    request: WalletRefreshRequest = {},
    accountOverrides: WalletAccountOverrides = {}
  ): Promise<WalletPortfolioSnapshot> {
    const assetIds =
      request.assetIds && request.assetIds.length > 0
        ? [...new Set(request.assetIds)]
        : (Object.keys(ASSET_NETWORKS) as WalletAssetId[])
    const requestedNetworkIds = request.networkIds
      ? new Set(request.networkIds)
      : undefined
    if (
      requestedNetworkIds &&
      [...requestedNetworkIds].some(
        (networkId) =>
          !assetIds.some((assetId) =>
            ASSET_NETWORKS[assetId].includes(networkId)
          )
      )
    ) {
      throw new Error('Requested wallet network does not match the selected assets')
    }
    const networksForAsset = (assetId: WalletAssetId): WalletNetworkId[] =>
      ASSET_NETWORKS[assetId].filter(
        (networkId) => !requestedNetworkIds || requestedNetworkIds.has(networkId)
      )
    const groupedAssetsByNetwork = new Map<WalletNetworkId, Set<string>>()
    for (const assetId of assetIds) {
      for (const networkId of networksForAsset(assetId)) {
        let set = groupedAssetsByNetwork.get(networkId)
        if (!set) {
          set = new Set<string>()
          groupedAssetsByNetwork.set(networkId, set)
        }
        for (const balanceAssetId of walletBalanceAssetIds(assetId, networkId)) {
          set.add(balanceAssetId)
        }
      }
    }
    const sharedBalanceRefreshes = new Map<
      WalletNetworkId,
      Promise<BalanceSnapshot>
    >()
    const privacyHistoryRefreshes = new Map<
      WalletNetworkId,
      Promise<HistorySnapshot>
    >()

    const runNetwork = async (
      assetId: WalletAssetId,
      networkId: WalletNetworkId
    ): Promise<WalletNetworkSnapshot> => {
      try {
        const registry = await this.#registry
        const chainId = registry.chainIdForNetwork(networkId)
        if (!chainId) throw new Error(`${networkId} has no registered chain adapter`)
        const adapter = await registry.getAdapter(chainId)
        const account = accountOverrides[networkId]
        if (
          (isWalletCoreProductNetworkId(networkId) ||
            isUtxoProductNetworkId(networkId) ||
            isPrivacyWalletNetworkId(networkId)) &&
          !account
        ) {
          throw new Error(
            'Unlock the wallet to refresh this opaque vault account'
          )
        }
        const resolvedAccount = account ?? walletChainAccount(profile, networkId)
        const chainAssetId = walletAdapterAssetId(assetId, networkId)
        const balanceAssetIds = walletBalanceAssetIds(assetId, networkId)
        const utxoNetwork = isUtxoProductNetworkId(networkId)
          ? getUtxoProductNetwork(networkId)
          : undefined
        const canShareNetworkBalances =
          isPrivacyWalletNetworkId(networkId) ||
          isTronWalletNetworkId(networkId) ||
          chainId === 'evm' ||
          chainId === 'solana'
        const refreshBalances = (): Promise<BalanceSnapshot> => {
          if (canShareNetworkBalances) {
            const existing = sharedBalanceRefreshes.get(networkId)
            if (existing) return existing
          }
          const assetsToRequest = canShareNetworkBalances
            ? [...(groupedAssetsByNetwork.get(networkId) ?? balanceAssetIds)]
            : balanceAssetIds
          const pending = adapter.refreshBalances({
            networkId,
            account: resolvedAccount,
            assets: assetsToRequest,
            ...(utxoNetwork
              ? {
                  ...(utxoNetwork.endpoint
                    ? { endpoint: utxoNetwork.endpoint }
                    : {}),
                  fallbackEndpoints: utxoNetwork.fallbackEndpoints,
                  ...(utxoNetwork.esploraUrl
                    ? { esploraUrl: utxoNetwork.esploraUrl }
                    : {})
                }
              : {})
          })
          if (canShareNetworkBalances) {
            sharedBalanceRefreshes.set(networkId, pending)
          }
          return pending
        }
        const refreshHistory = (): Promise<HistorySnapshot> => {
          const refresh = () => adapter.refreshHistory({
            networkId,
            account: resolvedAccount,
            assets: [chainAssetId],
            ...(utxoNetwork
              ? {
                  ...(utxoNetwork.endpoint
                    ? { endpoint: utxoNetwork.endpoint }
                    : {}),
                  fallbackEndpoints: utxoNetwork.fallbackEndpoints,
                  ...(utxoNetwork.esploraUrl
                    ? { esploraUrl: utxoNetwork.esploraUrl }
                    : {})
                }
              : {})
          })
          if (!isPrivacyWalletNetworkId(networkId)) return refresh()
          const existing = privacyHistoryRefreshes.get(networkId)
          if (existing) return existing
          const pending = refresh()
          privacyHistoryRefreshes.set(networkId, pending)
          return pending
        }
        const includeHistory = request.includeHistory !== false
        // A UTXO balance and history refresh both discover the same account
        // branches. Keep them sequential so two independent verified clients
        // cannot race or rate-limit the same public provider. Cold-start
        // balance refreshes deliberately omit history and return as soon as the
        // spendable balance is known.
        let balances: Awaited<ReturnType<typeof refreshBalances>>
        let history: Awaited<ReturnType<typeof refreshHistory>> | null = null
        if (!includeHistory) {
          balances = await refreshBalances()
        } else if (utxoNetwork) {
          balances = await refreshBalances()
          try {
            history = await refreshHistory()
          } catch {
            // History is supplemental. A provider/indexer failure must never
            // discard a verified balance or replace it with a cached zero.
          }
        } else {
          const [balanceResult, historyResult] = await Promise.allSettled([
            refreshBalances(),
            refreshHistory()
          ])
          if (balanceResult.status === 'rejected') throw balanceResult.reason
          balances = balanceResult.value
          if (historyResult.status === 'fulfilled') {
            history = historyResult.value
          }
        }
        const balance = balances.balances.find(
          (candidate) => candidate.assetId === chainAssetId
        )
        if (!balance) {
          throw new Error(`${assetId.toUpperCase()} balance is missing`)
        }
        const feeBalance = balances.balances.find(
          (candidate) => candidate.assetId === TRON_ASSET_TRX
        )
        return {
          assetId,
          networkId,
          balance: formatUnits(BigInt(balance.amountAtomic), balance.decimals),
          ...(isTronWalletNetworkId(networkId) &&
          assetId === 'usdt' &&
          feeBalance
            ? {
                feeBalance: {
                  symbol: 'TRX' as const,
                  balance: formatUnits(
                    BigInt(feeBalance.amountAtomic),
                    feeBalance.decimals
                  )
                }
              }
            : {}),
          activity:
            history?.items
              .filter((item) => item.assetId === chainAssetId)
              .map((item) => ({
                id: item.id,
                txid: item.transactionId,
                direction: item.direction,
                amount: formatUnits(
                  BigInt(item.amountAtomic),
                  balance.decimals
                ),
                counterparty: item.counterparty ?? 'Multiple addresses',
                timestamp: item.timestamp,
                status:
                  item.status === 'confirmed'
                    ? 'confirmed'
                    : item.status === 'failed' || item.status === 'expired'
                      ? 'failed'
                      : item.status === 'replaced'
                        ? 'replaced'
                        : 'pending'
              })) ?? [],
          activityComplete: history?.complete ?? false,
          updatedAt: balances.observedAt
        }
      } catch (error) {
        return emptySnapshot(assetId, networkId, error)
      }
    }

    const bitcoinNetworks = assetIds.includes('btc')
      ? networksForAsset('btc')
      : []
    const parallelTasks = assetIds
      .filter((assetId) => assetId !== 'btc')
      .flatMap((assetId) =>
        networksForAsset(assetId).map((networkId) =>
          runNetwork(assetId, networkId)
        )
      )
    const bitcoinTask = (async (): Promise<WalletNetworkSnapshot[]> => {
      const results: WalletNetworkSnapshot[] = []
      for (const networkId of bitcoinNetworks) {
        results.push(await runNetwork('btc', networkId))
      }
      return results
    })()

    const [parallelNetworks, bitcoinResults, marketResult] = await Promise.all([
      Promise.all(parallelTasks),
      bitcoinTask,
      request.includeMarket === false
        ? Promise.resolve([])
        : fetchWalletMarket(
            this.#transport,
            request.marketAssetIds ?? assetIds
          ).catch(() => [])
    ])

    return {
      updatedAt: now(),
      networks: [...bitcoinResults, ...parallelNetworks],
      market: marketResult
    }
  }
}
