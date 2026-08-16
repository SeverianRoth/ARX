import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  buildWithdrawalActivityReport,
  railgunWithdrawalLogRanges,
  railgunWithdrawalRpcNetwork,
  RailgunWithdrawalActivityStore,
  RAILGUN_WITHDRAWAL_LOG_BLOCK_CHUNK,
  withdrawalSimilarityBandAtomic,
  type ConfirmedUsdtUnshieldObservation
} from '../src/main/privacy/railgunWithdrawalActivity'
import { RAILGUN_ETHEREUM_RPC_URLS } from '../src/main/privacy/railgunProtocol'

const directories: string[] = []
const hash = (index: number): string =>
  `0x${index.toString(16).padStart(64, '0')}`

function observation(
  index: number,
  blockNumber: number,
  netOutputAtomic: bigint
): ConfirmedUsdtUnshieldObservation {
  return {
    transactionHash: hash(index),
    logIndex: index,
    blockNumber,
    netOutputAtomic: netOutputAtomic.toString(),
    feeAtomic: '250000'
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('local RAILGUN withdrawal activity guidance', () => {
  it('uses the dedicated RAILGUN RPC set and bounded log ranges', () => {
    const network = railgunWithdrawalRpcNetwork({
      chainId: 1,
      name: 'Ethereum',
      rpcUrls: ['https://eth-mainnet.g.alchemy.com/public']
    })
    expect(network.rpcUrls).toBe(RAILGUN_ETHEREUM_RPC_URLS)
    expect(RAILGUN_WITHDRAWAL_LOG_BLOCK_CHUNK).toBe(5_000)

    const ranges = [...railgunWithdrawalLogRanges(1_001, 12_205)]
    expect(ranges).toEqual([
      { fromBlock: 1_001, toBlock: 6_000 },
      { fromBlock: 6_001, toBlock: 11_000 },
      { fromBlock: 11_001, toBlock: 12_205 }
    ])
    expect(
      ranges.every(
        ({ fromBlock, toBlock }) =>
          toBlock - fromBlock + 1 <= RAILGUN_WITHDRAWAL_LOG_BLOCK_CHUNK
      )
    ).toBe(true)
  })

  it('uses the latest selected-note eligibility and exact 0/3/5+ colors', () => {
    const observations = [
      ...Array.from({ length: 5 }, (_, index) =>
        observation(index + 1, 121 + index, 100_000_000n)
      ),
      ...Array.from({ length: 3 }, (_, index) =>
        observation(index + 11, 131 + index, 500_000_000n)
      )
    ]
    const report = buildWithdrawalActivityReport({
      selectedNotes: [{ eligibilityBlock: 100 }, { eligibilityBlock: 120 }],
      observations,
      scannedToBlock: 200,
      generatedAt: '2026-08-09T04:00:00.000Z'
    })

    expect(report).toMatchObject({
      eligibilityBlock: 120,
      scannedFromBlock: 121,
      cards: [
        { comparableConfirmedCount: 5, tone: 'green' },
        { comparableConfirmedCount: 3, tone: 'yellow' },
        { comparableConfirmedCount: 0, tone: 'red', label: 'Unsafe' }
      ]
    })
  })

  it('applies the 0.30% band and excludes duplicates, own, and pre-eligibility activity', () => {
    expect(withdrawalSimilarityBandAtomic(100)).toBe(300_000n)
    const duplicate = hash(1)
    const report = buildWithdrawalActivityReport({
      selectedNotes: [{ eligibilityBlock: 100 }],
      observations: [
        observation(1, 101, 100_300_000n),
        { ...observation(2, 102, 99_700_000n), transactionHash: duplicate },
        observation(3, 103, 100_300_001n),
        observation(4, 100, 100_000_000n),
        observation(5, 104, 100_000_000n),
        observation(6, 105, 100_000_000n)
      ],
      ownTransactionHashes: [hash(5)],
      scannedToBlock: 104
    })

    expect(report.cards[0]).toMatchObject({
      comparableConfirmedCount: 1,
      tone: 'red',
      label: 'Weak activity',
      matchingTransactionHashes: [duplicate]
    })
  })

  it('keeps ETH denominations separate from dollar-denominated USDT activity', () => {
    expect(withdrawalSimilarityBandAtomic('0.1', '0zk-weth')).toBe(
      300_000_000_000_000n
    )
    const report = buildWithdrawalActivityReport({
      asset: '0zk-weth',
      selectedNotes: [{ eligibilityBlock: 100 }],
      observations: [
        {
          ...observation(21, 101, 100_000_000_000_000_000n),
          asset: '0zk-weth'
        },
        {
          ...observation(22, 102, 100_000_000n),
          asset: '0zk-usdt'
        }
      ],
      scannedToBlock: 120
    })

    expect(report).toMatchObject({
      asset: '0zk-weth',
      cards: [
        {
          denomination: '0.1',
          netOutputAtomic: '100000000000000000',
          comparableConfirmedCount: 1,
          tone: 'red'
        },
        { denomination: '0.5', comparableConfirmedCount: 0 },
        { denomination: '1', comparableConfirmedCount: 0 }
      ]
    })
    expect(report.cards[0].denominationUsd).toBeUndefined()
  })

  it('encrypts and restores the reproducible block range and evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-activity-'))
    directories.push(directory)
    const entropy = Uint8Array.from({ length: 32 }, (_, index) => index + 9)
    const store = new RailgunWithdrawalActivityStore(
      join(directory, 'anonymous', 'railgun'),
      'anonymous-activity-test'
    )
    await expect(store.load(entropy)).resolves.toBeUndefined()
    const report = buildWithdrawalActivityReport({
      selectedNotes: [{ eligibilityBlock: 123 }],
      observations: [observation(7, 124, 1_000_000_000n)],
      scannedToBlock: 150,
      generatedAt: '2026-08-09T04:30:00.000Z'
    })

    await store.save(entropy, report)
    await expect(store.load(entropy)).resolves.toEqual(report)
    const serialized = await readFile(
      join(
        directory,
        'anonymous',
        'railgun',
        'withdrawal-activity.json.enc'
      ),
      'utf8'
    )
    expect(serialized).not.toContain(hash(7))
    expect(serialized).not.toContain('123')
    entropy.fill(0)
  })
})
