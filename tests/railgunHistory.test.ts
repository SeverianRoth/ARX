import { describe, expect, it } from 'vitest'

import { normalizeRailgunHistory } from '../src/main/privacy/railgunHistory'
import {
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS
} from '../src/main/privacy/railgunProtocol'

const TXID = `0x${'11'.repeat(32)}`
const RAILGUN_RECIPIENT = `0zk${'q'.repeat(100)}`

function base() {
  return {
    txid: TXID,
    category: 'TransferSendERC20s',
    timestamp: 1_788_000_000,
    blockNumber: 25_700_000,
    receiveERC20Amounts: [],
    transferERC20Amounts: [],
    unshieldERC20Amounts: [],
    changeERC20Amounts: []
  }
}

describe('official RAILGUN private history normalization', () => {
  it('keeps canonical private assets and converts BigInt without exposing raw SDK state', () => {
    const result = normalizeRailgunHistory([{
      ...base(),
      transferERC20Amounts: [{
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amount: 2_500_000n,
        recipientAddress: RAILGUN_RECIPIENT,
        hasValidPOIForActiveLists: true,
        memoText: 'must not cross the worker boundary'
      }],
      changeERC20Amounts: [{
        tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
        amount: 4_000_000_000_000_000n,
        hasValidPOIForActiveLists: false
      }],
      broadcasterFeeERC20Amount: {
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amount: 10_000n,
        hasValidPOIForActiveLists: true
      }
    }])

    expect(result).toEqual([{
      id: TXID,
      txid: TXID,
      category: 'send',
      timestamp: '2026-08-29T10:40:00.000Z',
      blockNumber: 25_700_000,
      received: [],
      sent: [{
        asset: '0zk-usdt',
        amountAtomic: '2500000',
        counterpartyAddress: RAILGUN_RECIPIENT,
        hasValidPoi: true
      }],
      unshielded: [],
      change: [{
        asset: '0zk-weth',
        amountAtomic: '4000000000000000',
        hasValidPoi: false
      }],
      broadcasterFeeUsdtAtomic: '10000'
    }])
    expect(JSON.stringify(result)).not.toContain('must not cross')
  })

  it('rejects malformed txids and private counterparties', () => {
    expect(() => normalizeRailgunHistory([{ ...base(), txid: '0x11' }]))
      .toThrow(/txid is malformed/i)
    expect(() => normalizeRailgunHistory([{
      ...base(),
      transferERC20Amounts: [{
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amount: 1n,
        recipientAddress: 'public-address',
        hasValidPOIForActiveLists: true
      }]
    }])).toThrow(/counterparty is malformed/i)
  })

  it('recognizes an official cross-asset Unknown entry as a private swap', () => {
    const result = normalizeRailgunHistory([{
      ...base(),
      category: 'Unknown',
      receiveERC20Amounts: [{
        tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
        amount: 1_297_315_275_223_703n,
        balanceBucket: 'Spendable',
        hasValidPOIForActiveLists: true
      }],
      unshieldERC20Amounts: [{
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amount: 2_493_750n,
        hasValidPOIForActiveLists: true
      }],
      changeERC20Amounts: [{
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amount: 6_959_388n,
        hasValidPOIForActiveLists: true
      }]
    }])

    expect(result).toHaveLength(1)
    expect(result[0]?.category).toBe('swap')
    expect(result[0]?.received[0]?.asset).toBe('0zk-weth')
    expect(result[0]?.unshielded[0]?.asset).toBe('0zk-usdt')
  })
})
