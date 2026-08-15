import {
  ORCA_SUPPORTED_TICK_SPACINGS,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  ORCA_WHIRLPOOLS_CONFIG
} from '@orca-so/whirlpools-sdk'
import { BN } from '@coral-xyz/anchor'
import { ALL_PROGRAM_ID } from '@raydium-io/raydium-sdk-v2'
import { describe, expect, it, vi } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import {
  deriveOrcaWhirlpoolAddresses,
  limitOrcaPoolCandidates
} from '../src/main/swap/orcaWhirlpoolAdapter'
import {
  discoverRaydiumPoolBasics,
  parseRaydiumPoolSearchResponse,
  raydiumPoolSearchUrl
} from '../src/main/swap/raydiumAdapter'
import { getSolanaSwapAsset } from '../src/main/swap/solanaSwapConfig'

const sol = getSolanaSwapAsset('sol-solana')!
const usdt = getSolanaSwapAsset('usdt-solana')!
const usdc = getSolanaSwapAsset('usdc-solana')!

describe('bounded Solana pool discovery', () => {
  it('derives every official Orca fee-tier PDA in one bounded account batch', () => {
    const deployment = {
      programId: ORCA_WHIRLPOOL_PROGRAM_ID,
      config: ORCA_WHIRLPOOLS_CONFIG
    }
    const forward = deriveOrcaWhirlpoolAddresses(
      deployment,
      sol.mint,
      usdt.mint
    ).map((address) => address.toBase58())
    const reverse = deriveOrcaWhirlpoolAddresses(
      deployment,
      usdt.mint,
      sol.mint
    ).map((address) => address.toBase58())

    expect(forward).toHaveLength(ORCA_SUPPORTED_TICK_SPACINGS.length)
    expect(new Set(forward).size).toBe(ORCA_SUPPORTED_TICK_SPACINGS.length)
    expect(reverse).toEqual(forward)
  })

  it('bounds Orca quoting to the three highest-liquidity direct pools', () => {
    const selected = limitOrcaPoolCandidates(
      [1, 9, 3, 7, 5].map((liquidity) => ({
        liquidity,
        data: { liquidity: new BN(liquidity) }
      }))
    )
    expect(selected.map(({ liquidity }) => liquidity)).toEqual([9, 7, 5])
  })

  it('uses Raydium official mint discovery and admits only exact pinned pools', () => {
    expect(raydiumPoolSearchUrl(sol.mint, usdt.mint)).toBe(
      'https://api-v3.raydium.io/pools/info/list-v2?size=12&mint1=Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB&mint2=So11111111111111111111111111111111111111112&sortField=liquidity&sortType=desc'
    )

    const pools = parseRaydiumPoolSearchResponse(
      {
        success: true,
        data: {
          data: [
            {
              id: '3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF',
              programId: ALL_PROGRAM_ID.CLMM_PROGRAM_ID.toBase58(),
              mintA: { address: sol.mint.toBase58() },
              mintB: { address: usdt.mint.toBase58() }
            },
            {
              id: '11111111111111111111111111111111',
              programId: ALL_PROGRAM_ID.CLMM_PROGRAM_ID.toBase58(),
              mintA: { address: sol.mint.toBase58() },
              mintB: { address: usdc.mint.toBase58() }
            },
            {
              id: '11111111111111111111111111111111',
              programId: '11111111111111111111111111111111',
              mintA: { address: sol.mint.toBase58() },
              mintB: { address: usdt.mint.toBase58() }
            }
          ]
        }
      },
      sol.mint,
      usdt.mint
    )

    expect(pools).toHaveLength(1)
    expect(pools[0]).toMatchObject({ version: 6 })
    expect(pools[0].id.toBase58()).toBe(
      '3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF'
    )
  })

  it('rejects malformed Raydium discovery envelopes', () => {
    expect(() =>
      parseRaydiumPoolSearchResponse(
        { success: false, data: { data: [] } },
        sol.mint,
        usdt.mint
      )
    ).toThrow('invalid response')
  })

  it('absorbs a short direct Raydium 429 burst without fanning out after recovery', async () => {
    const directUrl = raydiumPoolSearchUrl(sol.mint, usdt.mint)
    const fetch = vi
      .fn<NetworkTransport['fetch']>()
      .mockResolvedValueOnce(
        Response.json(
          { success: false },
          { status: 429, headers: { 'retry-after': '0' } }
        )
      )
      .mockResolvedValueOnce(
        Response.json(
          { success: false },
          { status: 429, headers: { 'retry-after': '0' } }
        )
      )
      .mockResolvedValueOnce(
        Response.json(
          { success: false },
          { status: 429, headers: { 'retry-after': '0' } }
        )
      )
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          data: {
            data: [
              {
                id: '3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF',
                programId: ALL_PROGRAM_ID.CLMM_PROGRAM_ID.toBase58(),
                mintA: { address: sol.mint.toBase58() },
                mintB: { address: usdt.mint.toBase58() }
              }
            ]
          }
        })
      )
    const transport = { fetch } as unknown as NetworkTransport

    await expect(
      discoverRaydiumPoolBasics(transport, sol.mint, usdt.mint)
    ).resolves.toMatchObject({
      ammPools: [],
      clmmPools: [{ version: 6 }],
      cpmmPools: []
    })
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      directUrl,
      directUrl,
      directUrl,
      directUrl
    ])
  })
})
