import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  PortfolioCacheStore,
  mergePortfolioSnapshots
} from '../src/main/wallet/portfolioCacheStore'
import type { WalletPortfolioSnapshot } from '../src/shared/wallet'

const directories: string[] = []
const PROFILE_ID = 'a'.repeat(24)

function snapshot(
  balance: string,
  options: {
    error?: string
    activityComplete?: boolean
    activity?: WalletPortfolioSnapshot['networks'][number]['activity']
    priceUsd?: number
    updatedAt?: string
  } = {}
): WalletPortfolioSnapshot {
  const updatedAt = options.updatedAt ?? '2030-01-01T00:00:00.000Z'
  return {
    updatedAt,
    networks: [
      {
        assetId: 'eth',
        networkId: 'ethereum',
        balance,
        activity: options.activity ?? [],
        activityComplete: options.activityComplete ?? false,
        updatedAt,
        ...(options.error ? { error: options.error } : {})
      }
    ],
    market:
      options.priceUsd === undefined
        ? []
        : [{ assetId: 'eth', priceUsd: options.priceUsd }]
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('portfolio cold-start cache', () => {
  it('atomically persists balances and prices for the matching profile', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-portfolio-cache-'))
    directories.push(directory)
    const filePath = join(directory, 'portfolio-cache-v1.json')
    const store = new PortfolioCacheStore(filePath)

    await store.merge(PROFILE_ID, snapshot('2.5', { priceUsd: 4_000 }))
    await store.flush()

    const restored = await new PortfolioCacheStore(filePath).get(PROFILE_ID)
    expect(restored?.networks[0].balance).toBe('2.5')
    expect(restored?.market).toEqual([{ assetId: 'eth', priceUsd: 4_000 }])
    expect(await new PortfolioCacheStore(filePath).get('b'.repeat(24))).toBeNull()
  })

  it('keeps prior activity during balance-only refresh and ignores failed snapshots', () => {
    const activity = [
      {
        id: 'tx-1',
        txid: `0x${'1'.repeat(64)}`,
        direction: 'received' as const,
        amount: '1',
        counterparty: `0x${'2'.repeat(40)}`,
        timestamp: '2029-12-31T23:59:00.000Z',
        status: 'confirmed' as const
      }
    ]
    const current = snapshot('1', {
      activity,
      activityComplete: true,
      priceUsd: 3_900
    })
    const balanceOnly = snapshot('2', {
      activityComplete: false,
      updatedAt: '2030-01-01T00:01:00.000Z'
    })
    const merged = mergePortfolioSnapshots(current, balanceOnly)

    expect(merged.networks[0]).toMatchObject({
      balance: '2',
      activity,
      activityComplete: true
    })
    expect(merged.market[0].priceUsd).toBe(3_900)

    const afterFailure = mergePortfolioSnapshots(
      merged,
      snapshot('0', {
        error: 'RPC unavailable',
        updatedAt: '2030-01-01T00:02:00.000Z'
      })
    )
    expect(afterFailure.networks[0].balance).toBe('2')
    expect(afterFailure.networks[0].activity).toEqual(activity)
  })

  it('accepts an authoritative zero and treats malformed disk data as a cache miss', async () => {
    const zero = mergePortfolioSnapshots(snapshot('5'), snapshot('0'))
    expect(zero.networks[0].balance).toBe('0')

    const directory = await mkdtemp(join(tmpdir(), 'arx-portfolio-cache-'))
    directories.push(directory)
    const filePath = join(directory, 'portfolio-cache-v1.json')
    await writeFile(filePath, '{not-json', 'utf8')
    expect(await new PortfolioCacheStore(filePath).get(PROFILE_ID)).toBeNull()
  })

  it('retains a custom-token fiat price across a temporary market outage', () => {
    const updatedAt = '2030-01-01T00:00:00.000Z'
    const custom = (balance: string, priceUsd?: number): WalletPortfolioSnapshot => ({
      updatedAt,
      market: [],
      networks: [
        {
          assetId: 'custom-0123456789abcdef01234567',
          networkId: 'ethereum',
          balance,
          ...(priceUsd === undefined ? {} : { priceUsd }),
          activity: [],
          activityComplete: false,
          updatedAt
        }
      ]
    })

    const merged = mergePortfolioSnapshots(custom('1', 0.9995), custom('2'))
    expect(merged.networks[0]).toMatchObject({
      balance: '2',
      priceUsd: 0.9995
    })
  })
})
