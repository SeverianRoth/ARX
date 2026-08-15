import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { AnonymousFundingJournal } from '../src/main/privacy/anonymousFundingJournal'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('durable Anonymous funding journal', () => {
  it('persists only Agent-to-Anonymous 10 USDT authority for the funded test', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-journal-'))
    directories.push(directory)
    const entropy = Uint8Array.from({ length: 32 }, (_, index) => index + 21)
    const journal = new AnonymousFundingJournal(
      join(directory, 'anonymous', 'railgun'),
      'anonymous-funding-test'
    )
    const created = await journal.create(entropy, {
      authorizationScope: 'funded-test',
      sourceProfile: 'agent',
      sourceAsset: 'eth',
      sourceAmount: '0.01',
      principalUsdtAtomic: '10000000',
      expectedPrivateUsdtAtomic: '9975000',
      minimumPrivateUsdtAtomic: '9975000',
      quoteId: 'quote-test',
      quoteProvider: 'uniswap',
      quoteExpiresAt: '2030-01-01T00:00:00.000Z',
      maximumPublicSwapNetworkFeeWei: '20000000000000',
      publicSwapRouteCommitment: `0x${'11'.repeat(32)}`
    })
    const authorized = await journal.transition(
      entropy,
      created.id,
      'authorized'
    )
    const shielding = await journal.transition(
      entropy,
      created.id,
      'shield-submitting',
      {
        decodedActions: [
          {
            kind: 'shield',
            chainId: 1,
            contract: '0xfa7093cdd9ee6932b4eb2c9e1cde7ce00b1fa4b9',
            functionName: 'shield',
            tokenAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
            amountAtomic: '10000000',
            nativeValueAtomic: '0',
            calldataHash: `0x${'ab'.repeat(32)}`
          }
        ]
      }
    )

    expect(authorized.automaticUnshield).toBe(false)
    expect(shielding.terminalAsset).toBe('0zk-usdt')
    await expect(
      journal.transition(entropy, created.id, 'shield-confirmed', {
        shieldConfirmedAt: 'not-a-time'
      })
    ).rejects.toThrow('shield confirmation time is invalid')
    const confirmed = await journal.transition(
      entropy,
      created.id,
      'shield-confirmed',
      { shieldConfirmedAt: '2026-08-10T00:02:17.586Z' }
    )
    expect(confirmed.shieldConfirmedAt).toBe('2026-08-10T00:02:17.586Z')
    await expect(journal.list(entropy)).resolves.toEqual([confirmed])
    const ciphertext = await readFile(
      join(
        directory,
        'anonymous',
        'railgun',
        'funding-operations.json.enc'
      ),
      'utf8'
    )
    expect(ciphertext).not.toContain('quote-test')
    expect(ciphertext).not.toContain('10000000')
    entropy.fill(0)
  })

  it('rejects Main and any non-exact principal in funded-test authority', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-scope-'))
    directories.push(directory)
    const entropy = new Uint8Array(32).fill(9)
    const journal = new AnonymousFundingJournal(
      join(directory, 'anonymous', 'railgun'),
      'anonymous-funding-scope'
    )

    await expect(
      journal.create(entropy, {
        authorizationScope: 'funded-test',
        sourceProfile: 'main',
        sourceAsset: 'usdt',
        sourceAmount: '10',
        principalUsdtAtomic: '10000000'
      })
    ).rejects.toThrow('exceeds its authority')
    await expect(
      journal.create(entropy, {
        authorizationScope: 'funded-test',
        sourceProfile: 'agent',
        sourceAsset: 'eth',
        sourceAmount: '0.005',
        principalUsdtAtomic: '10000000',
        quoteId: 'incomplete-quote',
        quoteProvider: 'uniswap',
        quoteExpiresAt: '2030-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow('review policy is incomplete')
    await expect(
      journal.create(entropy, {
        authorizationScope: 'funded-test',
        sourceProfile: 'agent',
        sourceAsset: 'usdt',
        sourceAmount: '10.000001',
        principalUsdtAtomic: '10000001'
      })
    ).rejects.toThrow('exceeds its authority')
    entropy.fill(0)
  })

  it('cannot add an unshield stage or skip from review to spendable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-invariant-'))
    directories.push(directory)
    const entropy = new Uint8Array(32).fill(7)
    const journal = new AnonymousFundingJournal(
      join(directory, 'anonymous', 'railgun'),
      'anonymous-funding-invariant'
    )
    const created = await journal.create(entropy, {
      authorizationScope: 'user',
      sourceProfile: 'main',
      sourceAsset: 'usdt',
      sourceAmount: '100',
      principalUsdtAtomic: '100000000'
    })

    await expect(
      journal.transition(entropy, created.id, 'spendable')
    ).rejects.toThrow('cannot transition')
    await expect(
      journal.transition(
        entropy,
        created.id,
        'unshield' as never
      )
    ).rejects.toThrow('cannot transition')
    entropy.fill(0)
  })

  it('persists a user-reviewed native ETH wrap route from any public wallet to 0zk ETH', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-weth-funding-'))
    directories.push(directory)
    const entropy = new Uint8Array(32).fill(17)
    const journal = new AnonymousFundingJournal(
      join(directory, 'anonymous', 'railgun'),
      'anonymous-weth-funding'
    )
    const operation = await journal.create(entropy, {
      authorizationScope: 'user',
      sourceProfile: 'anonymous',
      sourceAsset: 'eth',
      sourceAmount: '0.1',
      terminalAsset: '0zk-weth',
      principalAtomic: '100000000000000000',
      principalUsdtAtomic: '100000000000000000',
      expectedPrivateAtomic: '99750000000000000',
      minimumPrivateAtomic: '99750000000000000',
      baselinePrivateAtomic: '0'
    })

    expect(operation).toMatchObject({
      sourceProfile: 'anonymous',
      terminalAsset: '0zk-weth',
      automaticUnshield: false
    })
    expect(operation.quoteId).toBeUndefined()
    entropy.fill(0)
  })
})
