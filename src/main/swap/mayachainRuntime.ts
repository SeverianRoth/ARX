import axios, { isAxiosError, type AxiosInstance } from 'axios'
import {
  Configuration,
  MimirApi,
  NetworkApi,
  PoolsApi,
  QueueApi,
  QuoteApi,
  TransactionsApi,
  type InboundAddress as MayaInboundAddress,
  type LastBlock as MayaLastBlock,
  type MimirResponse as MayaMimirResponse,
  type Pool as MayaPool,
  type QueueResponse as MayaQueueResponse,
  type QuoteSwapResponse as MayaQuoteSwapResponse,
  type TxDetailsResponse as MayaTxDetailsResponse,
  type TxResponse as MayaTxResponse
} from '@xchainjs/xchain-mayanode'
import type {
  InboundAddress,
  LastBlock,
  MimirResponse,
  QueueResponse,
  QuoteSwapResponse,
  TxDetailsResponse,
  TxResponse
} from '@xchainjs/xchain-thornode'

import {
  arxThorMayaAffiliateBasisPoints,
  ARX_PUBLIC_TREASURY_ADDRESSES
} from '../../shared/arxFees'
import { createAxiosTransportAdapter } from '../network/axiosTransport'
import type { NetworkTransport } from '../network/transport'
import {
  MAYACHAIN_NODE_ENDPOINTS,
  mayachainAssetShortCode,
  mayachainProtocolAddress,
  type MayachainAsset
} from './mayachainConfig'
import type {
  ThresholdPoolSnapshot,
  ThorchainNodeSnapshot,
  ThorchainQuoteSources,
  ThorchainTransactionSnapshot,
  ThorchainTransactionSources
} from './thorchainRuntime'
import {
  assertAffiliateAmountAdmission,
  discoverThresholdMinimum,
  isOptionalAffiliateFailure,
  explicitThresholdMinimum,
  isThresholdMinimumFailure,
  THRESHOLD_MINIMUM_CACHE_MS,
  thresholdMinimumCacheKey,
  thresholdMinimumError,
  thresholdMinimumFromQuotes,
  type ThresholdMinimumCacheEntry
} from './thresholdSwapMinimum'

export interface MayachainNodeClient {
  getSwapQuote(
    fromAsset: string,
    toAsset: string,
    amount: number,
    destinationAddress: string,
    refundAddress: string | undefined,
    liquidityToleranceBps: number,
    affiliateBps: number | undefined,
    affiliate: string | undefined,
    sourceAddress?: string
  ): Promise<MayaQuoteSwapResponse>
  getInboundAddresses(): Promise<MayaInboundAddress[]>
  getPools(): Promise<MayaPool[]>
  getQueue(): Promise<MayaQueueResponse>
  getLastBlock(): Promise<MayaLastBlock[]>
  getMimir(): Promise<MayaMimirResponse>
  getTxData(txHash: string): Promise<MayaTxResponse>
  getTxDetail(txHash: string): Promise<MayaTxDetailsResponse>
}

const READ_ATTEMPTS = 2
class MayachainProtocolRejection extends Error {}

function safeUpstreamDetail(value: string): string {
  return value
    .replaceAll(/https?:\/\/\S+/gu, '[endpoint]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 220)
}

function checkedQuoteResponse(value: unknown): MayaQuoteSwapResponse {
  if (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof value.error === 'string'
  ) {
    throw new MayachainProtocolRejection(
      `MayaChain quote unavailable: ${safeUpstreamDetail(value.error)}`
    )
  }
  return value as MayaQuoteSwapResponse
}

function upstreamMessage(error: unknown): string | undefined {
  if (!isAxiosError(error)) return undefined
  const body = error.response?.data
  return typeof body === 'object' &&
    body !== null &&
    'message' in body &&
    typeof body.message === 'string'
    ? body.message
    : undefined
}

function transientReadFailure(error: unknown): boolean {
  if (!isAxiosError(error)) return false
  const status = error.response?.status
  if (status === 408 || status === 429) return true
  if (status !== undefined) {
    return status >= 500 && upstreamMessage(error) === undefined
  }
  return ['ECONNABORTED', 'ECONNRESET', 'ERR_NETWORK', 'ETIMEDOUT'].includes(
    error.code ?? ''
  )
}

function mayachainFailure(error: unknown, operation: string): Error {
  if (error instanceof MayachainProtocolRejection) return error
  if (isAxiosError(error)) {
    const detail = upstreamMessage(error)
    if (detail) {
      return new Error(
        `MayaChain ${operation} unavailable: ${detail
          .replaceAll(/https?:\/\/\S+/gu, '[endpoint]')
          .replaceAll(/\s+/gu, ' ')
          .trim()
          .slice(0, 220)}`,
        { cause: error }
      )
    }
    if (error.response?.status) {
      return new Error(
        `MayaChain ${operation} endpoint returned ${error.response.status}`,
        { cause: error }
      )
    }
  }
  return new Error(
    `MayaChain ${operation} is unavailable through the configured proxy`,
    { cause: error }
  )
}

async function mayachainRead<T>(
  operation: string,
  read: () => Promise<T>
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    try {
      return await read()
    } catch (error) {
      lastError = error
      if (attempt + 1 >= READ_ATTEMPTS || !transientReadFailure(error)) break
    }
  }
  throw mayachainFailure(lastError, operation)
}

export class TransportMayachainNodeClient implements MayachainNodeClient {
  readonly #transactions: TransactionsApi
  readonly #queue: QueueApi
  readonly #network: NetworkApi
  readonly #pools: PoolsApi
  readonly #quote: QuoteApi
  readonly #mimir: MimirApi

  constructor(endpoint: string, transport: NetworkTransport) {
    const parsed = new URL(endpoint)
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error('MayaChain endpoint must be credential-free HTTPS')
    }
    const basePath = parsed.toString().replace(/\/$/u, '')
    const client: AxiosInstance = axios.create({
      adapter: createAxiosTransportAdapter(transport),
      timeout: 15_000
    })
    // xchain-mayanode currently resolves a nested Axios declaration through
    // another dependency in this application. The generated client only uses
    // the ordinary AxiosInstance surface, and this is the proxy-bound instance
    // ARX must inject rather than allowing the SDK's global network client.
    const sdkClient = client as never
    const configuration = new Configuration({ basePath })
    this.#transactions = new TransactionsApi(configuration, basePath, sdkClient)
    this.#queue = new QueueApi(configuration, basePath, sdkClient)
    this.#network = new NetworkApi(configuration, basePath, sdkClient)
    this.#pools = new PoolsApi(configuration, basePath, sdkClient)
    this.#quote = new QuoteApi(configuration, basePath, sdkClient)
    this.#mimir = new MimirApi(configuration, basePath, sdkClient)
  }

  getSwapQuote(
    fromAsset: string,
    toAsset: string,
    amount: number,
    destinationAddress: string,
    refundAddress: string | undefined,
    liquidityToleranceBps: number,
    affiliateBps: number | undefined,
    affiliate: string | undefined,
    sourceAddress?: string
  ): Promise<MayaQuoteSwapResponse> {
    return mayachainRead('quote', async () =>
      checkedQuoteResponse(
        (
          await this.#quote.quoteswap(
            undefined,
            fromAsset,
            toAsset,
            amount,
            destinationAddress,
            refundAddress,
            1,
            0,
            undefined,
            liquidityToleranceBps,
            affiliateBps?.toString(),
            affiliate,
            sourceAddress
              ? { params: { from_address: sourceAddress } }
              : undefined
          )
        ).data
      )
    )
  }

  getInboundAddresses(): Promise<MayaInboundAddress[]> {
    return mayachainRead('vault discovery', async () =>
      (await this.#network.inboundAddresses()).data
    )
  }

  getPools(): Promise<MayaPool[]> {
    return mayachainRead('pool discovery', async () =>
      (await this.#pools.pools()).data
    )
  }

  getQueue(): Promise<MayaQueueResponse> {
    return mayachainRead('queue inspection', async () =>
      (await this.#queue.queue()).data
    )
  }

  getLastBlock(): Promise<MayaLastBlock[]> {
    return mayachainRead('chain-height inspection', async () =>
      (await this.#network.lastblock()).data
    )
  }

  getMimir(): Promise<MayaMimirResponse> {
    return mayachainRead('Mimir inspection', async () =>
      (await this.#mimir.mimir()).data
    )
  }

  getTxData(txHash: string): Promise<MayaTxResponse> {
    return mayachainRead('transaction lookup', async () =>
      (await this.#transactions.tx(txHash)).data
    )
  }

  getTxDetail(txHash: string): Promise<MayaTxDetailsResponse> {
    return mayachainRead('transaction detail lookup', async () =>
      (await this.#transactions.txSigners(txHash)).data
    )
  }
}

export interface MayachainRuntimeNode {
  readonly endpoint: string
  readonly client: MayachainNodeClient
}

export interface MayachainZcashDepositConfiguration {
  readonly vaultAddress: string
  readonly memoAddress: string
}

function thresholdPool(
  pool: MayaPool,
  shortCode?: string
): ThresholdPoolSnapshot {
  return {
    asset: pool.asset,
    status: pool.status,
    balance_asset: pool.balance_asset,
    balance_rune: pool.balance_cacao,
    ...(shortCode ? { short_code: shortCode } : {}),
    trading_halted: false
  }
}

function thorQuote(quote: MayaQuoteSwapResponse): QuoteSwapResponse {
  return quote as unknown as QuoteSwapResponse
}

function thorInbounds(items: readonly MayaInboundAddress[]): InboundAddress[] {
  return items as unknown as InboundAddress[]
}

function thorLastBlocks(items: readonly MayaLastBlock[]): LastBlock[] {
  return items.map((item) => ({
    chain: item.chain,
    last_observed_in: item.last_observed_in,
    last_signed_out: item.last_signed_out,
    thorchain: item.mayachain
  })) as LastBlock[]
}

function poolFor(
  pools: readonly MayaPool[],
  asset: MayachainAsset,
  endpoint: string
): ThresholdPoolSnapshot | undefined {
  if (asset.protocolSettlement) return undefined
  const pool = pools.find(
    (candidate) => candidate.asset.toUpperCase() === asset.poolAsset.toUpperCase()
  )
  if (!pool || pool.status.toLowerCase() !== 'available') {
    throw new Error(`${endpoint} omitted the Available ${asset.poolAsset} pool`)
  }
  return thresholdPool(pool, mayachainAssetShortCode(asset.poolAsset))
}

interface MayachainQuoteInput {
  readonly sourceAsset: MayachainAsset
  readonly destinationAsset: MayachainAsset
  readonly amountThorAtomic: bigint
  readonly destinationAddress: string
  readonly refundAddress?: string
  readonly sourceAddress?: string
  readonly liquidityToleranceBasisPoints: number
}

export class MayachainRuntime {
  readonly #nodes: readonly MayachainRuntimeNode[]
  #poolCache?: { readonly expiresAt: number; readonly assets: ReadonlySet<string> }
  readonly #minimums = new Map<string, ThresholdMinimumCacheEntry>()

  constructor(
    nodes?: readonly MayachainRuntimeNode[],
    transport?: NetworkTransport
  ) {
    const configured =
      nodes ??
      (transport
        ? MAYACHAIN_NODE_ENDPOINTS.map((endpoint) => ({
            endpoint,
            client: new TransportMayachainNodeClient(endpoint, transport)
          }))
        : [])
    if (
      configured.length !== 2 ||
      new Set(configured.map((node) => new URL(node.endpoint).host)).size !== 2
    ) {
      throw new Error('MayaChain requires two independent node operators')
    }
    this.#nodes = configured
  }

  async availablePoolAssets(): Promise<ReadonlySet<string>> {
    if (this.#poolCache && this.#poolCache.expiresAt > Date.now()) {
      return this.#poolCache.assets
    }
    const responses = await Promise.all(
      this.#nodes.map(({ client }) => client.getPools())
    )
    const sets = responses.map(
      (pools) =>
        new Set(
          pools
            .filter((pool) => pool.status.toLowerCase() === 'available')
            .map((pool) => pool.asset.toUpperCase())
        )
    )
    const assets = new Set([...sets[0]].filter((asset) => sets[1].has(asset)))
    if (assets.size === 0) {
      throw new Error('MayaChain nodes did not agree on any Available pools')
    }
    this.#poolCache = { expiresAt: Date.now() + 15_000, assets }
    return assets
  }

  async zcashDepositConfiguration(): Promise<MayachainZcashDepositConfiguration> {
    const responses = await Promise.all(
      this.#nodes.map(async ({ endpoint, client }) => {
        const inbound = (await client.getInboundAddresses()).find(
          (candidate) => candidate.chain?.toUpperCase() === 'ZEC'
        )
        const shielded = inbound?.shielded_memo_config
        if (
          !inbound?.address ||
          inbound.halted ||
          inbound.global_trading_paused ||
          inbound.chain_trading_paused ||
          shielded?.enabled !== true ||
          typeof shielded.unified_address !== 'string' ||
          !shielded.unified_address.startsWith('u1')
        ) {
          throw new Error(
            `${endpoint} does not expose an enabled shielded-memo ZEC deposit`
          )
        }
        return {
          vaultAddress: inbound.address,
          memoAddress: shielded.unified_address
        }
      })
    )
    if (
      responses[0].vaultAddress !== responses[1].vaultAddress ||
      responses[0].memoAddress !== responses[1].memoAddress
    ) {
      throw new Error('MayaChain nodes disagree on the shielded ZEC deposit')
    }
    return responses[0]
  }

  async quote(input: MayachainQuoteInput): Promise<ThorchainQuoteSources> {
    const affiliateBasisPoints = arxThorMayaAffiliateBasisPoints(
      input.sourceAsset.sourceKind
    )
    try {
      return await this.#quoteWithAffiliate(input, affiliateBasisPoints)
    } catch (error) {
      if (affiliateBasisPoints === 0 || !isOptionalAffiliateFailure(error)) {
        throw error
      }
      // Re-quote the exact amount without either affiliate field. The final
      // memo, output and fee all belong to this independently checked quote.
      return this.#quoteWithAffiliate(input, 0)
    }
  }

  async #quoteWithAffiliate(
    input: MayachainQuoteInput,
    affiliateBasisPoints: number
  ): Promise<ThorchainQuoteSources> {
    if (
      input.amountThorAtomic <= 0n ||
      input.amountThorAtomic > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error('MayaChain quote amount exceeds the exact SDK integer range')
    }
    const destination = mayachainProtocolAddress(
      input.destinationAsset.chain,
      input.destinationAddress
    )
    const refund = input.refundAddress
      ? mayachainProtocolAddress(input.sourceAsset.chain, input.refundAddress)
      : undefined
    const source = input.sourceAddress
      ? mayachainProtocolAddress(input.sourceAsset.chain, input.sourceAddress)
      : undefined
    const affiliate =
      affiliateBasisPoints === 0
        ? undefined
        : ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
    if (
      input.sourceAsset.chain === 'ZEC' &&
      (!source ||
        !refund ||
        source !== refund ||
        !/^(?:u1|zs1)[0-9a-z]+$/u.test(source))
    ) {
      throw new Error(
        'MayaChain shielded Zcash quotes require the same Unified source and refund address'
      )
    }
    const minimumKey = `${thresholdMinimumCacheKey(input)}:${affiliateBasisPoints}:${input.destinationAddress}:${input.refundAddress ?? ''}`
    const cachedMinimum = this.#minimums.get(minimumKey)
    if (
      affiliateBasisPoints > 0 &&
      cachedMinimum &&
      cachedMinimum.expiresAt > Date.now() &&
      input.amountThorAtomic < cachedMinimum.amount
    ) {
      throw thresholdMinimumError(
        'MayaChain',
        input.sourceAsset,
        cachedMinimum.amount
      )
    }
    const quoteFor = (client: MayachainNodeClient, amount: bigint) =>
      client.getSwapQuote(
        input.sourceAsset.poolAsset,
        input.destinationAsset.poolAsset,
        Number(amount),
        destination,
        refund,
        input.liquidityToleranceBasisPoints,
        affiliateBasisPoints || undefined,
        affiliate,
        source
      )
    let snapshots: ThorchainNodeSnapshot[]
    try {
      snapshots = await Promise.all(
        this.#nodes.map(async ({ endpoint, client }) => {
          const [quote, inboundAddresses, pools, queue, lastBlocks, mimir] =
            await Promise.all([
              quoteFor(client, input.amountThorAtomic),
              client.getInboundAddresses(),
              client.getPools(),
              client.getQueue(),
              client.getLastBlock(),
              client.getMimir()
            ])
          return {
            endpoint,
            affiliateBasisPoints,
            useProtocolMinimum: affiliateBasisPoints === 0,
            quote: thorQuote(quote),
            inboundAddresses: thorInbounds(inboundAddresses),
            sourcePool: poolFor(pools, input.sourceAsset, endpoint),
            destinationPool: poolFor(pools, input.destinationAsset, endpoint),
            queue: queue as unknown as QueueResponse,
            lastBlocks: thorLastBlocks(lastBlocks),
            mimir: mimir as unknown as MimirResponse
          } satisfies ThorchainNodeSnapshot
        })
      )
    } catch (error) {
      if (!isThresholdMinimumFailure(error) || affiliateBasisPoints > 0) throw error
      const minimum =
        explicitThresholdMinimum(error) ??
        (await discoverThresholdMinimum({
          sourceAsset: input.sourceAsset,
          requestedAmount: input.amountThorAtomic,
          quote: (amount) =>
            Promise.all(
              this.#nodes.map(({ client }) => quoteFor(client, amount))
            )
        }))
      if (minimum === undefined || input.amountThorAtomic >= minimum) {
        throw error
      }
      this.#minimums.set(minimumKey, {
        amount: minimum,
        expiresAt: Date.now() + THRESHOLD_MINIMUM_CACHE_MS
      })
      throw thresholdMinimumError(
        'MayaChain',
        input.sourceAsset,
        minimum,
        error
      )
    }
    const observedMinimum = thresholdMinimumFromQuotes(
      snapshots.map(({ quote }) => quote)
    )
    if (affiliateBasisPoints > 0 && observedMinimum !== undefined) {
      this.#minimums.set(minimumKey, {
        amount: observedMinimum,
        expiresAt: Date.now() + THRESHOLD_MINIMUM_CACHE_MS
      })
    }
    if (affiliateBasisPoints > 0) {
      assertAffiliateAmountAdmission(
        input.amountThorAtomic,
        snapshots.map(({ quote }) => quote)
      )
    }
    return snapshots as unknown as ThorchainQuoteSources
  }

  async transaction(txHash: string): Promise<ThorchainTransactionSources> {
    const normalizedTxHash = txHash.replace(/^0x/iu, '')
    if (!/^[0-9a-fA-F]{64}$/u.test(normalizedTxHash)) {
      throw new Error('MayaChain recovery transaction hash is malformed')
    }
    const snapshots = await Promise.all(
      this.#nodes.map(async ({ endpoint, client }) => ({
        endpoint,
        transaction: (await client.getTxData(
          normalizedTxHash
        )) as unknown as TxResponse,
        details: (await client.getTxDetail(
          normalizedTxHash
        )) as unknown as TxDetailsResponse
      }))
    )
    return snapshots as unknown as readonly [
      ThorchainTransactionSnapshot,
      ThorchainTransactionSnapshot
    ]
  }

  async inboundAddresses(): Promise<readonly (readonly InboundAddress[])[]> {
    return Promise.all(
      this.#nodes.map(async ({ client }) =>
        thorInbounds(await client.getInboundAddresses())
      )
    )
  }
}
