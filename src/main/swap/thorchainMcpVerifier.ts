import { z } from 'zod'

import { arxThorMayaAffiliateBasisPoints } from '../../shared/arxFees'
import type { NetworkTransport } from '../network/transport'
import {
  sameThorchainAddress,
  THORCHAIN_MAX_QUOTE_DIVERGENCE_BPS,
  type ThorchainAsset
} from './thorchainConfig'
import type { ThorchainNodeSnapshot } from './thorchainRuntime'

export const THORCHAIN_MCP_ENDPOINT = 'https://swap.thorchain.org/mcp'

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

const mcpResponseSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string(), z.number()]),
    result: z
      .object({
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
  })
  .passthrough()

function divergenceBasisPoints(left: bigint, right: bigint): bigint {
  const high = left >= right ? left : right
  const low = left >= right ? right : left
  return high === 0n ? 10_000n : ((high - low) * 10_000n) / high
}

function quoteFromMcpResponse(input: unknown): z.infer<typeof mcpQuoteSchema> {
  const response = mcpResponseSchema.parse(input)
  const structured = mcpQuoteSchema.safeParse(response.result.structuredContent)
  if (structured.success) return structured.data
  const text = response.result.content?.find((item) => item.type === 'text')?.text
  if (!text) throw new Error('THORChain verifier omitted its quote')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('THORChain verifier returned malformed JSON')
  }
  return mcpQuoteSchema.parse(parsed)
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
    const response = await this.#transport.fetch(THORCHAIN_MCP_ENDPOINT, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'arx-thorchain-quote-verification',
        method: 'tools/call',
        params: {
          name: 'get_swap_quote',
          arguments: {
            from_asset: input.sourceAsset.poolAsset,
            to_asset: input.destinationAsset.poolAsset,
            amount: input.amountThorAtomic.toString(),
            destination: input.destinationAddress,
            streaming_interval: '1'
          }
        }
      }),
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(15_000)
    })
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after')
      throw new Error(
        `THORChain verifier returned ${response.status}${retryAfter ? ` (retry-after ${retryAfter})` : ''}`
      )
    }
    const verified = quoteFromMcpResponse(await response.json())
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
    const affiliateBasisPoints = arxThorMayaAffiliateBasisPoints(
      input.sourceAsset.sourceKind
    )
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
