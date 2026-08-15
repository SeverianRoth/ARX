import { describe, expect, it } from 'vitest'

import { discoverNextBitcoinReceiveIndex } from '../src/main/wallet/bitcoinReceive'
import {
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

function historyClient(usedOffsets: number[]) {
  return {
    async requestBatch<T>(
      calls: Array<{ method: string; params: unknown[] }>
    ): Promise<T[]> {
      return calls.map((_, offset) =>
        usedOffsets.includes(offset)
          ? [{ tx_hash: `tx-${offset}`, height: 1 }]
          : []
      ) as T[]
    }
  }
}

describe('Bitcoin receive-address discovery', () => {
  const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC))
  const account = profile.bitcoin.taproot

  it('keeps the current address when the current scan page is unused', async () => {
    await expect(
      discoverNextBitcoinReceiveIndex(account, historyClient([]))
    ).resolves.toBe(0)
  })

  it('selects the first address after the highest used address', async () => {
    await expect(
      discoverNextBitcoinReceiveIndex(account, historyClient([0, 1, 4]))
    ).resolves.toBe(5)
  })
})
