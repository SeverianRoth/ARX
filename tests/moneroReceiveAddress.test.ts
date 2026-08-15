import { describe, expect, it } from 'vitest'

import { latestUnusedMoneroSubaddress } from '../src/main/chains/monero/walletRpcHost'

const PRIMARY = `4${'1'.repeat(94)}`
const FIRST = `8${'2'.repeat(94)}`
const SECOND = `8${'3'.repeat(94)}`

describe('Monero receive subaddress selection', () => {
  it('reuses the current unused subaddress and never exposes the primary address', () => {
    expect(
      latestUnusedMoneroSubaddress([
        { address: PRIMARY, address_index: '0', used: false },
        { address: FIRST, address_index: '1', used: false }
      ])
    ).toEqual({ address: FIRST, addressIndex: 1 })
  })

  it('rotates to the newest unused subaddress after the prior one is used', () => {
    expect(
      latestUnusedMoneroSubaddress([
        { address: FIRST, address_index: '1', used: true },
        { address: SECOND, address_index: '2', used: false }
      ])
    ).toEqual({ address: SECOND, addressIndex: 2 })
  })

  it('requests creation when every existing subaddress has been used', () => {
    expect(
      latestUnusedMoneroSubaddress([
        { address: PRIMARY, address_index: '0', used: false },
        { address: FIRST, address_index: '1', used: true }
      ])
    ).toBeUndefined()
  })
})
