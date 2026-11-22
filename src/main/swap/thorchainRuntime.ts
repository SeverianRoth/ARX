import axios, { isAxiosError, type AxiosInstance } from 'axios'
import {
  Configuration,
  MimirApi,
  NetworkApi,
  PoolsApi,
  QueueApi,
  QuoteApi,
  TransactionsApi,
  type InboundAddress,
  type LastBlock,
  type MimirResponse,
  type Pool,
  type QueueResponse,
  type QuoteSwapResponse,
  type TxDetailsResponse,
  type TxResponse
} from '@xchainjs/xchain-thornode'
import bs58 from 'bs58'

import {
  arxThorMayaAffiliateBasisPoints,
  ARX_PUBLIC_TREASURY_ADDRESSES
} from '../../shared/arxFees'
import { createAxiosTransportAdapter } from '../network/axiosTransport'
import type { NetworkTransport } from '../network/transport'
import {
  THORCHAIN_NODE_ENDPOINTS,
  sameThorchainAddress,
  thorchainProtocolAddress,
  type ThorchainAsset
} from './thorchainConfig'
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
import {
  ThorchainMcpVerifier,
  type VerifiedThorchainIdentity
} from './thorchainMcpVerifier'

export interface ThorchainNodeClient {
  getSwapQuote(
    fromAsset: string,
    toAsset: string,
    amount: number,
    destinationAddress?: string,
    streamingInterval?: number,
    streamingQuantity?: number,
    toleranceBps?: number,
    liquidityToleranceBps?: number,
    affiliateBps?: number | string,
    affiliate?: string,
    height?: number,
    refundAddress?: string
  ): Promise<QuoteSwapResponse>
  getInboundAddresses(): Promise<InboundAddress[]>
  getPools(): Promise<Pool[]>
  getQueue(): Promise<QueueResponse>
  getLastBlock(height?: number): Promise<LastBlock[]>
  getMimir(): Promise<MimirResponse>
  getTxData(txHash: string): Promise<TxResponse>
  getTxDetail(txHash: string): Promise<TxDetailsResponse>
}

const THORCHAIN_READ_ATTEMPTS = 2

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

function isTransientThorchainReadFailure(error: unknown): boolean {
  if (!isAxiosError(error)) return false
  const status = error.response?.status
  if (status === 408 || status === 429) return true
  if (status !== undefined) {
    // THORNode reports deterministic simulation failures as HTTP 500 with a
    // structured message. Retrying those only duplicates a known rejection.
    return status >= 500 && upstreamMessage(error) === undefined
  }
  return [
    'ECONNABORTED',
    'ECONNRESET',
    'ERR_NETWORK',
    'ETIMEDOUT'
  ].includes(error.code ?? '')
}

async function thorchainRead<T>(
  operation: string,
  read: () => Promise<T>
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < THORCHAIN_READ_ATTEMPTS; attempt += 1) {
    try {
      return await read()
    } catch (error) {
      lastError = error
      if (
        attempt + 1 >= THORCHAIN_READ_ATTEMPTS ||
        !isTransientThorchainReadFailure(error)
      ) {
        break
      }
    }
  }
  throw thorchainFailure(lastError, operation)
}

function thorchainFailure(error: unknown, operation: string): Error {
  if (isAxiosError(error)) {
    const status = error.response?.status
    const detail = upstreamMessage(error)
    if (detail) {
      const message = detail
        .replaceAll(/https?:\/\/\S+/gu, '[endpoint]')
        .replaceAll(/\s+/gu, ' ')
        .trim()
        .slice(0, 220)
      return new Error(`THORChain ${operation} unavailable: ${message}`, {
        cause: error
      })
    }
    if (status) {
      return new Error(
        `THORChain ${operation} endpoint returned ${status}`,
        { cause: error }
      )
    }
    if (error.code === 'ETIMEDOUT' || error.code === 'ECONNABORTED') {
      return new Error(`THORChain ${operation} timed out`, { cause: error })
    }
    if (error.code === 'ERR_NETWORK' || error.code === 'ECONNRESET') {
      return new Error(`THORChain ${operation} connection was interrupted`, {
        cause: error
      })
    }
  }
  return new Error(
    `THORChain ${operation} is unavailable through the configured proxy`,
    { cause: error }
  )
}

/**
 * Uses XChainJS' generated THORNode bindings with ARX's injected, fail-closed
 * transport. The higher-level XChainJS Thornode wrapper creates a private
 * Axios instance and collapses every upstream response into the misleading
 * message "THORNode not responding".
 */
export class TransportThorchainNodeClient implements ThorchainNodeClient {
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
      throw new Error('THORChain endpoint must be credential-free HTTPS')
    }
    const basePath = parsed.toString().replace(/\/$/u, '')
    const client: AxiosInstance = axios.create({
      adapter: createAxiosTransportAdapter(transport),
      timeout: 15_000
    })
    const configuration = new Configuration({ basePath })
    this.#transactions = new TransactionsApi(configuration, basePath, client)
    this.#queue = new QueueApi(configuration, basePath, client)
    this.#network = new NetworkApi(configuration, basePath, client)
    this.#pools = new PoolsApi(configuration, basePath, client)
    this.#quote = new QuoteApi(configuration, basePath, client)
    this.#mimir = new MimirApi(configuration, basePath, client)
  }

  async getSwapQuote(
    fromAsset: string,
    toAsset: string,
    amount: number,
    destinationAddress?: string,
    streamingInterval?: number,
    streamingQuantity?: number,
    toleranceBps?: number,
    liquidityToleranceBps?: number,
    affiliateBps?: number | string,
    affiliate?: string,
    height?: number,
    refundAddress?: string
  ): Promise<QuoteSwapResponse> {
    return thorchainRead('quote', async () => {
      if (typeof affiliateBps === 'string') {
        throw new Error('ARX does not use compound THORChain affiliate fees')
      }
      return (
        await this.#quote.quoteswap(
          height,
          fromAsset,
          toAsset,
          amount,
          destinationAddress,
          refundAddress,
          streamingInterval,
          streamingQuantity,
          toleranceBps,
          liquidityToleranceBps,
          affiliateBps,
          affiliate
        )
      ).data
    })
  }

  async getInboundAddresses(): Promise<InboundAddress[]> {
    return thorchainRead('vault discovery', async () => {
      return (await this.#network.inboundAddresses()).data
    })
  }

  async getPools(): Promise<Pool[]> {
    return thorchainRead('pool discovery', async () => {
      return (await this.#pools.pools()).data
    })
  }

  async getQueue(): Promise<QueueResponse> {
    return thorchainRead('queue inspection', async () => {
      return (await this.#queue.queue()).data
    })
  }

  async getLastBlock(height?: number): Promise<LastBlock[]> {
    return thorchainRead('chain-height inspection', async () => {
      return (await this.#network.lastblock(height)).data
    })
  }

  async getMimir(): Promise<MimirResponse> {
    return thorchainRead('Mimir inspection', async () => {
      return (await this.#mimir.mimir()).data
    })
  }

  async getTxData(txHash: string): Promise<TxResponse> {
    return thorchainRead('transaction lookup', async () => {
      return (await this.#transactions.tx(txHash)).data
    })
  }

  async getTxDetail(txHash: string): Promise<TxDetailsResponse> {
    return thorchainRead('transaction detail lookup', async () => {
      return (await this.#transactions.txSigners(txHash)).data
    })
  }
}

export interface ThorchainNodeSnapshot {
  readonly endpoint: string
  /** Local quote request policy; never populated from a provider response. */
  readonly affiliateBasisPoints?: number
  readonly useProtocolMinimum?: boolean
  readonly quote: QuoteSwapResponse
  readonly inboundAddresses: readonly InboundAddress[]
  readonly sourcePool?: ThresholdPoolSnapshot
  readonly destinationPool?: ThresholdPoolSnapshot
  readonly queue: QueueResponse
  readonly lastBlocks: readonly LastBlock[]
  /**
   * THORNode currently serializes Mimir values as JSON numbers even though
   * XChainJS' generated OpenAPI model declares them as strings. Preserve both
   * exact wire representations and validate them before policy use.
   */
  readonly mimir: Readonly<Record<string, string | number>>
}

/**
 * Protocol-neutral pool fields used by the THORChain/MAYAChain validation
 * boundary. THORChain calls its settlement asset RUNE while MAYAChain calls it
 * CACAO; runtimes normalize only that exact reserve field and never invent a
 * USD price or liquidity metric.
 */
export interface ThresholdPoolSnapshot {
  readonly asset: string
  readonly status: string
  readonly balance_asset: string
  readonly balance_rune: string
  readonly short_code?: string
  readonly trading_halted?: boolean
}

export interface ThorchainTransactionSnapshot {
  readonly endpoint: string
  readonly transaction: TxResponse
  readonly details: TxDetailsResponse
}

export type ThorchainQuoteSources =
  | readonly [ThorchainNodeSnapshot, ThorchainNodeSnapshot]
  | Readonly<{
      primary: ThorchainNodeSnapshot
      independentQuote: VerifiedThorchainIdentity
    }>

export type ThorchainTransactionSources =
  | readonly [ThorchainTransactionSnapshot]
  | readonly [ThorchainTransactionSnapshot, ThorchainTransactionSnapshot]

interface RuntimeNode {
  readonly endpoint: string
  readonly client: ThorchainNodeClient
}

function poolFor(
  pools: readonly Pool[],
  asset: ThorchainAsset,
  endpoint: string
): Pool | undefined {
  if (asset.protocolSettlement) return undefined
  const pool = pools.find(
    (candidate) => candidate.asset.toUpperCase() === asset.poolAsset.toUpperCase()
  )
  if (!pool) {
    throw new Error(`${endpoint} omitted the ${asset.poolAsset} pool`)
  }
  return pool
}

interface ThorchainQuoteInput {
  readonly sourceAsset: ThorchainAsset
  readonly destinationAsset: ThorchainAsset
  readonly amountThorAtomic: bigint
  readonly destinationAddress: string
  readonly refundAddress?: string
  readonly liquidityToleranceBasisPoints: number
}

export class ThorchainRuntime {
  readonly #nodes: readonly RuntimeNode[]
  readonly #verifier?: ThorchainMcpVerifier
  readonly #verifiedIdentities = new Map<string, VerifiedThorchainIdentity>()
  readonly #minimums = new Map<string, ThresholdMinimumCacheEntry>()

  constructor(
    nodes?: readonly RuntimeNode[],
    transport?: NetworkTransport
  ) {
    const configuredNodes =
      nodes ??
      (transport
        ? THORCHAIN_NODE_ENDPOINTS.map((endpoint) => ({
            endpoint,
            client: new TransportThorchainNodeClient(endpoint, transport)
          }))
        : [])
    if (
      configuredNodes.length < 1 ||
      configuredNodes.length > 2 ||
      new Set(configuredNodes.map((node) => new URL(node.endpoint).host)).size !==
        configuredNodes.length ||
      (configuredNodes.length === 1 && !transport)
    ) {
      throw new Error('THORChain requires two independent quote data sources')
    }
    this.#nodes = configuredNodes
    this.#verifier = transport ? new ThorchainMcpVerifier(transport) : undefined
  }

  async quote(input: ThorchainQuoteInput): Promise<ThorchainQuoteSources> {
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
    input: ThorchainQuoteInput,
    affiliateBasisPoints: number
  ): Promise<ThorchainQuoteSources> {
    if (
      input.amountThorAtomic <= 0n ||
      input.amountThorAtomic > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error('THORChain quote amount exceeds the exact SDK integer range')
    }
    if (
      !Number.isInteger(input.liquidityToleranceBasisPoints) ||
      input.liquidityToleranceBasisPoints < 1 ||
      input.liquidityToleranceBasisPoints > 5_000
    ) {
      throw new Error('THORChain returned an invalid liquidity tolerance')
    }
    const destinationAddress = thorchainProtocolAddress(
      input.destinationAsset.chain,
      input.destinationAddress
    )
    const refundAddress = input.refundAddress
      ? thorchainProtocolAddress(input.sourceAsset.chain, input.refundAddress)
      : undefined
    const affiliate =
      affiliateBasisPoints === 0
        ? undefined
        : ARX_PUBLIC_TREASURY_ADDRESSES.thorchain
    const minimumKey = `${thresholdMinimumCacheKey(input)}:${affiliateBasisPoints}:${input.destinationAddress}:${input.refundAddress ?? ''}`
    const cachedMinimum = this.#minimums.get(minimumKey)
    if (
      affiliateBasisPoints > 0 &&
      cachedMinimum &&
      cachedMinimum.expiresAt > Date.now() &&
      input.amountThorAtomic < cachedMinimum.amount
    ) {
      throw thresholdMinimumError(
        'THORChain',
        input.sourceAsset,
        cachedMinimum.amount
      )
    }
    const quoteFor = (client: ThorchainNodeClient, amount: bigint) =>
      client.getSwapQuote(
        input.sourceAsset.poolAsset,
        input.destinationAsset.poolAsset,
        Number(amount),
        destinationAddress,
        1,
        // THORChain's official quote service and XChainJS recommend
        // quantity=0 so the protocol chooses the safe maximum streaming
        // count for the current amount. The independent MCP verifier
        // exposes the same automatic mode but cannot request a fixed
        // quantity, so comparing it with a forced one-shot quote rejects
        // otherwise valid routes as the amount grows.
        0,
        undefined,
        input.liquidityToleranceBasisPoints,
        affiliateBasisPoints || undefined,
        affiliate,
        undefined,
        refundAddress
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
            quote,
            inboundAddresses,
            sourcePool: poolFor(pools, input.sourceAsset, endpoint),
            destinationPool: poolFor(pools, input.destinationAsset, endpoint),
            queue,
            lastBlocks,
            mimir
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
        'THORChain',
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
    if (snapshots.length === 2) {
      return snapshots as unknown as readonly [
        ThorchainNodeSnapshot,
        ThorchainNodeSnapshot
      ]
    }
    const primary = snapshots[0]
    const identity = await this.#verifier!.verify({
      ...input,
      destinationAddress,
      primary
    })
    this.#verifiedIdentities.set(identity.chain, identity)
    // The MCP service independently verifies the executable quote identity,
    // output, fee and expiry, but it does not expose pools, Mimir, queues or
    // block heights. Keep that narrower evidence honest instead of cloning the
    // Liquify snapshot and pretending it came from a second full node.
    return { primary, independentQuote: identity }
  }

  async transaction(
    txHash: string
  ): Promise<ThorchainTransactionSources> {
    // THORNode looks up EVM transactions by their bare protocol ID. Keep
    // case-sensitive base58 signatures intact, as in the Maya adapter.
    const protocolTxHash = txHash.replace(/^0x/iu, '')
    let valid = /^[0-9a-fA-F]{64}$/u.test(protocolTxHash)
    if (!valid) {
      try {
        valid = bs58.decode(txHash).byteLength === 64
      } catch {
        valid = false
      }
    }
    if (!valid) throw new Error('THORChain recovery transaction hash is malformed')
    const snapshots = await Promise.all(
      this.#nodes.map(async ({ endpoint, client }) => {
        const [transaction, details] = await Promise.all([
          client.getTxData(protocolTxHash),
          client.getTxDetail(protocolTxHash)
        ])
        return { endpoint, transaction, details }
      })
    )
    return snapshots as unknown as ThorchainTransactionSources
  }

  async inboundAddresses(sourceChain?: ThorchainAsset['chain']): Promise<
    readonly (readonly InboundAddress[])[]
  > {
    const responses = await Promise.all(
      this.#nodes.map(({ client }) => client.getInboundAddresses())
    )
    if (responses.length === 1) {
      const now = Date.now()
      // Execution revalidates its source chain. Quotes for other chains may
      // predate a vault rotation and cannot invalidate this reviewed route.
      const verified = [...this.#verifiedIdentities.values()].filter(
        (identity) =>
          identity.verifiedUntil > now &&
          (sourceChain === undefined || identity.chain === sourceChain)
      )
      if (verified.length === 0) {
        throw new Error('THORChain requires a fresh independently verified quote')
      }
      for (const identity of verified) {
        if (!identity.inboundAddress) continue
        const inbound = responses[0].find(
          (candidate) => candidate.chain?.toUpperCase() === identity.chain
        )
        if (
          !inbound?.address ||
          !sameThorchainAddress(
            identity.chain,
            inbound.address,
            identity.inboundAddress
          ) ||
          (identity.router &&
            inbound.router?.toLowerCase() !== identity.router.toLowerCase())
        ) {
          throw new Error('THORChain live vault changed after verification')
        }
      }
    }
    return responses
  }
}
