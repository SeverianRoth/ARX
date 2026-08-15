import { getAddress } from 'ethers'
import { describe, expect, it } from 'vitest'

import { BLOCKED_CHAIN_ACCOUNT_DERIVER } from '../src/main/chains/foundation/adapter'
import {
  createTestChainTransport,
  type ChainEndpointClass
} from '../src/main/chains/foundation/transport'
import { createEvmChainAdapter } from '../src/main/wallet/evmTransactions'

const NOW = 1_785_500_000_000
const OWNER = getAddress('0x6516fac30ca71c5c1b52432011da99ee77e66528')
const SENDER = getAddress('0x6cc9397c3b38739dacbfaa68ead5f5d77ba5f455')
const RECIPIENT = getAddress('0xa1f97165f48621ef6d79dac81f1485c07077b186')
const CONTRACT = getAddress('0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e')

function hash(character: string): string {
  return `0x${character.repeat(64)}`
}

function address(hashValue: string) {
  return { hash: hashValue }
}

function page(items: unknown[], next: Record<string, string | number> | null = null) {
  return Response.json({ items, next_page_params: next })
}

function normal(request: {
  hash: string
  from: string
  to: string
  value: string
  timestamp: string
  blockNumber: number
  status?: 'ok' | 'error'
}) {
  return {
    hash: request.hash,
    timestamp: request.timestamp,
    block_number: request.blockNumber,
    status: request.status ?? 'ok',
    from: address(request.from),
    to: address(request.to),
    value: request.value
  }
}

function internal(request: {
  hash: string
  from: string
  to: string
  value: string
  timestamp: string
  blockNumber: number
  index?: number
  success?: boolean
}) {
  return {
    transaction_hash: request.hash,
    timestamp: request.timestamp,
    block_number: request.blockNumber,
    index: request.index ?? 0,
    success: request.success ?? true,
    from: address(request.from),
    to: address(request.to),
    value: request.value
  }
}

function tokenTransfer(request: {
  hash: string
  from: string
  to: string
  value: string
  timestamp: string
  blockNumber: number
  contract?: string
  decimals?: number
  logIndex?: number
}) {
  const decimals = request.decimals ?? 6
  return {
    transaction_hash: request.hash,
    timestamp: request.timestamp,
    block_number: request.blockNumber,
    log_index: request.logIndex ?? 0,
    from: address(request.from),
    to: address(request.to),
    token_type: 'ERC-20',
    token: {
      address_hash:
        request.contract ?? '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      decimals: decimals.toString(),
      type: 'ERC-20'
    },
    total: { decimals: decimals.toString(), value: request.value }
  }
}

function harness(
  handler: (url: URL, endpointClass: ChainEndpointClass) => Promise<Response>
) {
  const calls: Array<{ endpointClass: ChainEndpointClass; url: URL }> = []
  let ethersCalls = 0
  let tlsCalls = 0
  const transport = createTestChainTransport({
    async fetch(endpointClass, url) {
      calls.push({ endpointClass, url: new URL(url) })
      return await handler(url, endpointClass)
    },
    async getEthersUrl() {
      ethersCalls += 1
      throw new Error('Ethers transport is forbidden in history tests')
    },
    async connectTls() {
      tlsCalls += 1
      throw new Error('Direct TLS is forbidden in history tests')
    }
  })
  return {
    adapter: createEvmChainAdapter({
      transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    }),
    calls,
    get ethersCalls() {
      return ethersCalls
    },
    get tlsCalls() {
      return tlsCalls
    }
  }
}

function account(
  networkId: 'ethereum' | 'bsc' | 'arbitrum' | 'polygon' | 'optimism' =
    'ethereum'
) {
  return {
    chainId: 'evm',
    networkId,
    accountId: `profile:${networkId}`,
    address: OWNER,
    derivationPath: "m/44'/60'/0'/0/0",
    metadata: { accountIndex: 0 }
  }
}

describe('proxy-routed restored EVM history', () => {
  it('combines normal and internal native value flow without direct network access', async () => {
    const directIncoming = hash('1')
    const directOutgoing = hash('2')
    const contractFlow = hash('3')
    const failed = hash('4')
    const test = harness(async (url, endpointClass) => {
      expect(endpointClass).toBe('indexer')
      expect(url.origin).toBe('https://eth.blockscout.com')
      if (url.pathname.endsWith('/internal-transactions')) {
        return page([
          internal({
            hash: contractFlow,
            from: CONTRACT,
            to: OWNER,
            value: '200',
            timestamp: '2026-07-31T14:03:00.000Z',
            blockNumber: 103
          }),
          internal({
            hash: hash('5'),
            from: CONTRACT,
            to: OWNER,
            value: '999',
            timestamp: '2026-07-31T14:02:00.000Z',
            blockNumber: 102,
            success: false
          })
        ])
      }
      return page([
        normal({
          hash: directIncoming,
          from: SENDER,
          to: OWNER,
          value: '85000000000000000',
          timestamp: '2026-07-31T14:05:00.000Z',
          blockNumber: 105
        }),
        normal({
          hash: directOutgoing,
          from: OWNER,
          to: RECIPIENT,
          value: '1234567890000',
          timestamp: '2026-07-31T14:04:00.000Z',
          blockNumber: 104
        }),
        normal({
          hash: contractFlow,
          from: OWNER,
          to: CONTRACT,
          value: '1000',
          timestamp: '2026-07-31T14:03:00.000Z',
          blockNumber: 103
        }),
        normal({
          hash: failed,
          from: OWNER,
          to: RECIPIENT,
          value: '500',
          timestamp: '2026-07-31T14:01:00.000Z',
          blockNumber: 101,
          status: 'error'
        }),
        normal({
          hash: hash('6'),
          from: OWNER,
          to: CONTRACT,
          value: '0',
          timestamp: '2026-07-31T14:00:00.000Z',
          blockNumber: 100
        })
      ])
    })

    const history = await test.adapter.refreshHistory({
      networkId: 'ethereum',
      account: account(),
      assets: ['eth']
    })

    expect(history.complete).toBe(true)
    expect(history.items).toMatchObject([
      {
        transactionId: directIncoming,
        status: 'confirmed',
        direction: 'received',
        amountAtomic: '85000000000000000',
        counterparty: SENDER,
        blockReference: '105'
      },
      {
        transactionId: directOutgoing,
        status: 'confirmed',
        direction: 'sent',
        amountAtomic: '1234567890000',
        counterparty: RECIPIENT,
        blockReference: '104'
      },
      {
        transactionId: contractFlow,
        status: 'confirmed',
        direction: 'sent',
        amountAtomic: '800',
        counterparty: CONTRACT,
        blockReference: '103'
      },
      {
        transactionId: failed,
        status: 'failed',
        direction: 'sent',
        amountAtomic: '500'
      }
    ])
    expect(test.calls).toHaveLength(2)
    expect(test.ethersCalls).toBe(0)
    expect(test.tlsCalls).toBe(0)
  })

  it('filters the exact configured token and aggregates one item per transaction', async () => {
    const swap = hash('7')
    const self = hash('8')
    const test = harness(async (url) => {
      expect(url.pathname).toMatch(/\/token-transfers$/u)
      expect(url.searchParams.get('type')).toBe('ERC-20')
      expect(getAddress(url.searchParams.get('token')!)).toBe(
        getAddress('0xdAC17F958D2ee523a2206206994597C13D831ec7')
      )
      return page([
        tokenTransfer({
          hash: swap,
          from: OWNER,
          to: CONTRACT,
          value: '1000',
          timestamp: '2026-07-31T15:00:00.000Z',
          blockNumber: 200,
          logIndex: 2
        }),
        tokenTransfer({
          hash: swap,
          from: CONTRACT,
          to: OWNER,
          value: '125',
          timestamp: '2026-07-31T15:00:00.000Z',
          blockNumber: 200,
          logIndex: 3
        }),
        tokenTransfer({
          hash: self,
          from: OWNER,
          to: OWNER,
          value: '50',
          timestamp: '2026-07-31T14:59:00.000Z',
          blockNumber: 199
        })
      ])
    })

    const history = await test.adapter.refreshHistory({
      networkId: 'ethereum',
      account: account(),
      assets: ['usdt']
    })

    expect(history.complete).toBe(true)
    expect(history.items).toMatchObject([
      {
        transactionId: swap,
        assetId: 'usdt',
        direction: 'sent',
        amountAtomic: '875',
        counterparty: CONTRACT
      },
      {
        transactionId: self,
        assetId: 'usdt',
        direction: 'self',
        amountAtomic: '50'
      }
    ])
  })

  it('uses authenticated provider pagination parameters and retains filters', async () => {
    let normalPage = 0
    const incoming = hash('9')
    const test = harness(async (url) => {
      if (url.pathname.endsWith('/internal-transactions')) return page([])
      normalPage += 1
      if (normalPage === 1) {
        expect(url.search).toBe('')
        return page(
          [
            normal({
              hash: hash('a'),
              from: OWNER,
              to: CONTRACT,
              value: '0',
              timestamp: '2026-07-31T13:00:00.000Z',
              blockNumber: 50
            })
          ],
          { block_number: 50, index: 1, items_count: 50 }
        )
      }
      expect(url.searchParams.get('block_number')).toBe('50')
      expect(url.searchParams.get('index')).toBe('1')
      expect(url.searchParams.get('items_count')).toBe('50')
      return page([
        normal({
          hash: incoming,
          from: SENDER,
          to: OWNER,
          value: '42',
          timestamp: '2026-07-31T12:59:00.000Z',
          blockNumber: 49
        })
      ])
    })

    const history = await test.adapter.refreshHistory({
      networkId: 'ethereum',
      account: account(),
      assets: ['eth']
    })

    expect(history.complete).toBe(true)
    expect(history.items).toMatchObject([
      { transactionId: incoming, direction: 'received', amountAtomic: '42' }
    ])
    expect(normalPage).toBe(2)
  })

  it('fails closed on mismatched token metadata without hiding balances behind an error', async () => {
    const test = harness(async () =>
      page([
        tokenTransfer({
          hash: hash('b'),
          from: SENDER,
          to: OWNER,
          value: '100',
          timestamp: '2026-07-31T15:00:00.000Z',
          blockNumber: 1,
          contract: '0xA0b86991c6218b36c1d19d4a2e9Eb0cE3606eB48'
        })
      ])
    )

    const history = await test.adapter.refreshHistory({
      networkId: 'ethereum',
      account: account(),
      assets: ['usdt']
    })

    expect(history).toMatchObject({ items: [], complete: false })
    expect(test.ethersCalls).toBe(0)
    expect(test.tlsCalls).toBe(0)
  })

  it('marks networks without a reviewed keyless indexer incomplete without making a request', async () => {
    const test = harness(async () => {
      throw new Error('BSC must not invent an explorer fallback')
    })

    const history = await test.adapter.refreshHistory({
      networkId: 'bsc',
      account: account('bsc'),
      assets: ['bnb']
    })

    expect(history).toMatchObject({ items: [], complete: false })
    expect(test.calls).toHaveLength(0)
  })

  it.each([
    ['arbitrum', 'eth', 'https://arbitrum.blockscout.com'],
    ['polygon', 'pol', 'https://polygon.blockscout.com'],
    ['optimism', 'eth', 'https://optimism.blockscout.com']
  ] as const)(
    'routes restored %s history only through its reviewed keyless indexer',
    async (networkId, assetId, origin) => {
      const test = harness(async (url, endpointClass) => {
        expect(endpointClass).toBe('indexer')
        expect(url.origin).toBe(origin)
        return page([])
      })

      const history = await test.adapter.refreshHistory({
        networkId,
        account: account(networkId),
        assets: [assetId]
      })

      expect(history).toMatchObject({ items: [], complete: true })
      expect(test.calls).toHaveLength(2)
      expect(test.ethersCalls).toBe(0)
      expect(test.tlsCalls).toBe(0)
    }
  )

  it('deduplicates concurrent and immediate repeated history refreshes', async () => {
    const test = harness(async () => page([]))
    const request = {
      networkId: 'ethereum' as const,
      account: account(),
      assets: ['eth']
    }

    await Promise.all([
      test.adapter.refreshHistory(request),
      test.adapter.refreshHistory(request)
    ])
    await test.adapter.refreshHistory(request)

    expect(test.calls).toHaveLength(2)
    expect(
      test.calls.every((call) => call.endpointClass === 'indexer')
    ).toBe(true)
  })
})
