import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'

import { arxThorMayaAffiliateBasisPoints } from '../../shared/arxFees'
import type { NetworkTransport } from '../network/transport'
import {
  sameThorchainAddress,
  THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS,
  type ThorchainAsset
} from './thorchainConfig'
import type { ThorchainNodeSnapshot } from './thorchainRuntime'

export const THORCHAIN_MCP_ENDPOINT = 'https://mcp.thorchain.org/mcp'

const mcpQuoteSchema = z
  .object({
    inbound_address: z.string().min(1).max(160).optional(),
    router: z.string().min(1).max(160).optional(),
    expiry: z.number().int().positive(),
    expected_amount_out: z.string().regex(/^[1-9]\d*$/u),
    fees: z
      .object({
        asset: z.string().min(1).max(160),
        affiliate: z.string().regex(/^\d+$/u),
        total: z.string().regex(/^\d+$/u)
      })
      .passthrough()
  })
  .passthrough()

const mcpQuoteEnvelopeSchema = z.object({ data: mcpQuoteSchema }).passthrough()

const mcpResultSchema = z
  .object({
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
    content: z
      .array(
        z
          .object({
            type: z.literal('text'),
            text: z.string().max(262_144)
          })
          .passthrough()
      )
      .max(8)
      .optional()
  })
  .passthrough()

function divergenceBasisPoints(left: bigint, right: bigint): bigint {
  const high = left >= right ? left : right
  const low = left >= right ? right : left
  return high === 0n ? 10_000n : ((high - low) * 10_000n) / high
}

function quoteFromMcpResult(input: unknown): z.infer<typeof mcpQuoteSchema> {
  const result = mcpResultSchema.parse(input)
  if (result.isError) {
    throw new Error('THORChain verifier could not quote this route')
  }
  const structured = mcpQuoteEnvelopeSchema.safeParse(result.structuredContent)
  if (structured.success) return structured.data.data
  const text = result.content?.find((item) => item.type === 'text')?.text
  if (!text) throw new Error('THORChain verifier omitted its quote')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('THORChain verifier returned malformed JSON')
  }
  return mcpQuoteEnvelopeSchema.parse(parsed).data
}

export interface VerifiedThorchainIdentity {
  readonly chain: ThorchainAsset['chain']
  readonly inboundAddress?: string
  readonly router?: string
  readonly verifiedUntil: number
}

/**
 * Cross-checks the security-critical quote identity against THORChain's
 * official, public, keyless MCP quote service. Liquify remains the source of
 * the executable bounded memo and complete protocol state.
 */
export class ThorchainMcpVerifier {
  readonly #transport: NetworkTransport

  constructor(transport: NetworkTransport) {
    this.#transport = transport
  }

  async verify(input: {
    readonly sourceAsset: ThorchainAsset
    readonly destinationAsset: ThorchainAsset
    readonly amountThorAtomic: bigint
    readonly destinationAddress: string
    readonly primary: ThorchainNodeSnapshot
  }): Promise<VerifiedThorchainIdentity> {
    if (
      input.amountThorAtomic <= 0n ||
      input.amountThorAtomic > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error(
        'THORChain verifier amount exceeds the exact SDK integer range'
      )
    }
    const signal = AbortSignal.timeout(15_000)
    const transport = new StreamableHTTPClientTransport(
      new URL(THORCHAIN_MCP_ENDPOINT),
      {
        // The official SDK owns negotiation and JSON/SSE framing. Every fetch,
        // including its optional GET stream, retains ARX's proxy boundary.
        fetch: async (url, init) => {
          if (String(url) !== THORCHAIN_MCP_ENDPOINT) {
            throw new Error('THORChain verifier requested an unexpected endpoint')
          }
          const response = await this.#transport.fetch(THORCHAIN_MCP_ENDPOINT, {
            ...init,
            redirect: 'error',
            credentials: 'omit',
            signal: init?.signal
              ? AbortSignal.any([signal, init.signal])
              : signal
          })
          if (!response.ok && response.status !== 405) {
            const retryAfter = response.headers.get('retry-after')
            throw new Error(
              `THORChain verifier returned ${response.status}${retryAfter ? ` (retry-after ${retryAfter})` : ''}`
            )
          }
          return response
        },
        requestInit: { redirect: 'error', credentials: 'omit' },
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 1_000,
          maxReconnectionDelay: 1_000,
          reconnectionDelayGrowFactor: 1
        }
      }
    )
    const client = new Client({ name: 'arx-thorchain-verifier', version: '1.0.0' })
    let result: unknown
    try {
      await client.connect(transport, { signal, timeout: 15_000 })
      result = await client.callTool(
        {
          name: 'quote_swap',
          arguments: {
            from_asset: input.sourceAsset.poolAsset,
            to_asset: input.destinationAsset.poolAsset,
            amount: Number(input.amountThorAtomic)
            // This independent price/vault check needs no recipient. The MCP
            // service's optional address validator rejects valid LTC/BCH/ZEC/
            // SOL/XRP formats. ARX validates the actual recipient and bounded
            // memo against the executable primary quote separately.
          }
        },
        undefined,
        { signal, timeout: 15_000 }
      )
    } finally {
      await client.close()
    }
    const verified = quoteFromMcpResult(result)
    const primaryQuote = input.primary.quote
    const primaryExpected = BigInt(primaryQuote.expected_amount_out ?? '0')
    const verifiedExpected = BigInt(verified.expected_amount_out)
    const primaryFee = BigInt(primaryQuote.fees.total)
    const verifiedFee = BigInt(verified.fees.total)
    const primaryAffiliateText = primaryQuote.fees.affiliate ?? ''
    if (!/^\d+$/u.test(primaryAffiliateText)) {
      throw new Error('THORChain primary quote omitted its affiliate fee')
    }
    const primaryAffiliate = BigInt(primaryAffiliateText)
    const affiliateBasisPoints =
      input.primary.affiliateBasisPoints ??
      arxThorMayaAffiliateBasisPoints(input.sourceAsset.sourceKind)
    if (
      (affiliateBasisPoints === 0
        ? primaryAffiliate !== 0n
        : primaryAffiliate <= 0n || primaryAffiliate > primaryFee)
    ) {
      throw new Error('THORChain primary quote returned an invalid affiliate fee')
    }
    const primaryGrossExpected = primaryExpected + primaryAffiliate
    const primaryProviderFee = primaryFee - primaryAffiliate
    if (
      verified.fees.affiliate !== '0' ||
      verified.fees.asset.toUpperCase() !==
        input.destinationAsset.poolAsset.toUpperCase() ||
      (input.sourceAsset.protocolSettlement
        ? verified.inbound_address !== undefined ||
          primaryQuote.inbound_address !== undefined
        : !verified.inbound_address ||
          !sameThorchainAddress(
            input.sourceAsset.chain,
            verified.inbound_address,
            primaryQuote.inbound_address ?? ''
          )) ||
      (input.sourceAsset.sourceKind === 'evm' &&
        (!verified.router ||
          !primaryQuote.router ||
          verified.router.toLowerCase() !== primaryQuote.router.toLowerCase())) ||
      divergenceBasisPoints(primaryGrossExpected, verifiedExpected) >
        BigInt(THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS) ||
      divergenceBasisPoints(primaryProviderFee, verifiedFee) >
        BigInt(THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS) ||
      Math.abs(primaryQuote.expiry - verified.expiry) > 90
    ) {
      throw new Error('Independent THORChain quote verification disagreed')
    }
    return {
      chain: input.sourceAsset.chain,
      ...(verified.inbound_address
        ? { inboundAddress: verified.inbound_address }
        : {}),
      ...(verified.router ? { router: verified.router } : {}),
      verifiedUntil: Math.min(primaryQuote.expiry * 1_000, Date.now() + 15 * 60_000)
    }
  }
}
