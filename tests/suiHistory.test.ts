import type { Duplex } from 'node:stream'

import type { SuiTransactionBlockResponse } from '@mysten/sui/jsonRpc'
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { describe, expect, it } from 'vitest'

import {
  createChainAccountDeriver,
  type ChainAdapterContext
} from '../src/main/chains/foundation/adapter'
import {
  createTestChainTransport,
  type ChainEndpointClass,
  type TestChainTransportDriver
} from '../src/main/chains/foundation/transport'
import { withDirectNetworkBlocked } from '../src/main/chains/foundation/testing/networkLeak'
import { SuiAdapter } from '../src/main/chains/sui/adapter'
import {
  SUI_COIN_TYPE,
  SUI_NETWORKS
} from '../src/main/chains/sui/constants'
import type { SuiPublicAccount } from '../src/main/chains/sui/types'
import {
  SUI_RECIPIENT,
  SUI_TEST_ADDRESS,
  SUI_TEST_MNEMONIC,
  SUI_TEST_PUBLIC_KEY,
  TEST_COIN_TYPE,
  digest,
  historyGraphqlResponse,
  historyTransaction
} from './fixtures/sui'

const NOW = 1_700_000_000_000
const GAS_FEE = 2_500_000n
const SECOND_COIN_TYPE =
  '0x4444444444444444444444444444444444444444444444444444444444444444::coin::SECOND'
const THIRD_COIN_TYPE =
  '0x5555555555555555555555555555555555555555555555555555555555555555::coin::THIRD'

interface HistoryRpcRequest {
  stream: 'from' | 'to'
  cursor?: string
  limit: number
}

interface HistoryTransportOptions {
  from: readonly SuiTransactionBlockResponse[]
  to: readonly SuiTransactionBlockResponse[]
  repeatFromCursor?: boolean
}

function account(): SuiPublicAccount {
  return {
    chainId: 'sui',
    networkId: 'sui-mainnet',
    accountId: `sui-mainnet:${SUI_TEST_ADDRESS}`,
    address: SUI_TEST_ADDRESS,
    derivationPath: "m/44'/784'/0'/0'/0'",
    publicKey: SUI_TEST_PUBLIC_KEY,
    signingKey: { id: 'profile:test:0', kind: 'vault-profile' }
  }
}

function context(
  transport: ChainAdapterContext['transport']
): ChainAdapterContext {
  const keypair = Ed25519Keypair.deriveKeypair(
    SUI_TEST_MNEMONIC,
    "m/44'/784'/0'/0'/0'"
  )
  return {
    transport,
    deriver: createChainAccountDeriver({
      async derivePublicAccount(request) {
        return {
          address: keypair.toSuiAddress(),
          publicKey: keypair.getPublicKey().toRawBytes(),
          derivationPath: request.derivationPath
        }
      }
    }),
    now: () => NOW
  }
}

function createHistoryTransport(options: HistoryTransportOptions): {
  transport: ChainAdapterContext['transport']
  requests: HistoryRpcRequest[]
} {
  const requests: HistoryRpcRequest[] = []
  const driver: TestChainTransportDriver = {
    async fetch(
      endpointClass: ChainEndpointClass,
      input: URL,
      init?: RequestInit
    ): Promise<Response> {
      expect(endpointClass).toBe('rpc')
      expect(input.toString()).toBe(
        new URL(SUI_NETWORKS['sui-mainnet'].graphqlUrl).toString()
      )
      const body = JSON.parse(String(init?.body)) as {
        query: string
        variables: {
          address: string
          relation: 'SENT' | 'AFFECTED'
          before: string | null
          last: number
        }
      }
      expect(body.query).toContain('query arxAddressHistory')
      expect(body.variables.address).toBe(SUI_TEST_ADDRESS)
      const stream = body.variables.relation === 'SENT' ? 'from' : 'to'
      const cursor = body.variables.before ?? undefined
      const limit = body.variables.last
      requests.push({ stream, cursor, limit })
      const source = stream === 'from' ? options.from : options.to
      let start = 0
      if (cursor) {
        expect(cursor.startsWith('cursor:')).toBe(true)
        const cursorDigest = cursor.slice('cursor:'.length)
        const index = source.findIndex(
          (transaction) => transaction.digest === cursorDigest
        )
        expect(index).toBeGreaterThanOrEqual(0)
        start =
          stream === 'from' && options.repeatFromCursor ? index : index + 1
      }
      const data = source.slice(start, start + limit)
      const hasNextPage = start + data.length < source.length
      return historyGraphqlResponse(
        data,
        hasNextPage,
        data.at(-1) ? `cursor:${data.at(-1)!.digest}` : null
      )
    },
    async getEthersUrl(): Promise<never> {
      throw new Error('Unexpected ethers transport request')
    },
    async connectTls(
      _endpointClass: ChainEndpointClass,
      _host: string,
      _port: number
    ): Promise<Duplex> {
      throw new Error('Unexpected TLS request')
    }
  }
  return {
    transport: createTestChainTransport(driver),
    requests
  }
}

function sentToken(
  index: number,
  checkpoint: number,
  amount = BigInt(index),
  coinType = TEST_COIN_TYPE,
  timestampMs = NOW - (200 - checkpoint) * 1_000
): SuiTransactionBlockResponse {
  return historyTransaction({
    transactionDigest: digest(index),
    sender: SUI_TEST_ADDRESS,
    checkpoint: checkpoint.toString(),
    timestampMs: timestampMs.toString(),
    balanceChanges: [
      {
        owner: { AddressOwner: SUI_TEST_ADDRESS },
        coinType,
        amount: (-amount).toString()
      },
      {
        owner: { AddressOwner: SUI_TEST_ADDRESS },
        coinType: SUI_COIN_TYPE,
        amount: (-GAS_FEE).toString()
      }
    ]
  })
}

function receivedToken(
  index: number,
  checkpoint: number,
  sender = SUI_RECIPIENT,
  timestampMs = NOW - (200 - checkpoint) * 1_000
): SuiTransactionBlockResponse {
  return historyTransaction({
    transactionDigest: digest(index),
    sender,
    checkpoint: checkpoint.toString(),
    timestampMs: timestampMs.toString(),
    balanceChanges: [
      {
        owner: { AddressOwner: SUI_TEST_ADDRESS },
        coinType: TEST_COIN_TYPE,
        amount: index.toString()
      }
    ]
  })
}

describe('Sui lossless history pagination', () => {
  it('merges interleaved streams at limit 1 without repeating a self transaction', async () => {
    const self = receivedToken(103, 103, SUI_TEST_ADDRESS)
    const fake = createHistoryTransport({
      from: [sentToken(105, 105), self, sentToken(100, 100)],
      to: [receivedToken(104, 104), self]
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const transactionIds: string[] = []
    let cursor: string | undefined
    let complete = false
    for (let page = 0; page < 10 && !complete; page += 1) {
      const snapshot = await withDirectNetworkBlocked(() =>
        adapter.refreshHistory({
          networkId: 'sui-mainnet',
          account: account(),
          cursor,
          limit: 1
        })
      )
      expect(snapshot.items.length).toBeLessThanOrEqual(1)
      transactionIds.push(...snapshot.items.map((item) => item.transactionId))
      cursor = snapshot.nextCursor
      complete = snapshot.complete
    }
    expect(complete).toBe(true)
    expect(transactionIds).toEqual([
      digest(105),
      digest(104),
      digest(103),
      digest(100)
    ])
    expect(
      transactionIds.filter((transactionId) => transactionId === digest(103))
    ).toHaveLength(1)
    expect(fake.requests.every((request) => request.limit === 1)).toBe(true)
    expect(fake.requests.some((request) => request.cursor !== undefined)).toBe(
      true
    )
  })

  it('suppresses a self digest that appears at different same-checkpoint offsets', async () => {
    const self = receivedToken(160, 160, SUI_TEST_ADDRESS, NOW)
    const fake = createHistoryTransport({
      from: [
        self,
        sentToken(156, 156, 156n, TEST_COIN_TYPE, NOW - 10_000)
      ],
      to: [
        receivedToken(163, 160, SUI_RECIPIENT, NOW),
        receivedToken(162, 160, SUI_RECIPIENT, NOW),
        self
      ]
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const transactionIds: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 8; page += 1) {
      const snapshot = await adapter.refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        cursor,
        limit: 1
      })
      transactionIds.push(...snapshot.items.map((item) => item.transactionId))
      if (snapshot.complete) break
      cursor = snapshot.nextCursor
    }
    expect(new Set(transactionIds)).toEqual(
      new Set([digest(163), digest(162), digest(160), digest(156)])
    )
    expect(transactionIds).toHaveLength(4)
    expect(
      transactionIds.filter((transactionId) => transactionId === digest(160))
    ).toHaveLength(1)
  })

  it('keeps fetched buffers and partial transactions across limit-N cursors', async () => {
    const multiAsset = historyTransaction({
      transactionDigest: digest(110),
      sender: SUI_TEST_ADDRESS,
      checkpoint: '110',
      timestampMs: NOW.toString(),
      balanceChanges: [
        {
          owner: { AddressOwner: SUI_TEST_ADDRESS },
          coinType: TEST_COIN_TYPE,
          amount: '-11'
        },
        {
          owner: { AddressOwner: SUI_TEST_ADDRESS },
          coinType: SECOND_COIN_TYPE,
          amount: '-22'
        },
        {
          owner: { AddressOwner: SUI_TEST_ADDRESS },
          coinType: THIRD_COIN_TYPE,
          amount: '-33'
        },
        {
          owner: { AddressOwner: SUI_TEST_ADDRESS },
          coinType: SUI_COIN_TYPE,
          amount: (-GAS_FEE).toString()
        }
      ]
    })
    const fake = createHistoryTransport({
      from: [multiAsset, sentToken(107, 107)],
      to: [receivedToken(109, 109), receivedToken(108, 108)]
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const pages = []
    let cursor: string | undefined
    let complete = false
    for (let page = 0; page < 5 && !complete; page += 1) {
      const snapshot = await adapter.refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        cursor,
        limit: 2
      })
      expect(snapshot.items.length).toBeLessThanOrEqual(2)
      pages.push(snapshot.items)
      cursor = snapshot.nextCursor
      complete = snapshot.complete
    }
    expect(complete).toBe(true)
    expect(pages.map((page) => page.length)).toEqual([2, 2, 2])
    const items = pages.flat()
    expect(items).toHaveLength(6)
    expect(new Set(items.map((item) => item.id)).size).toBe(6)
    expect(
      items.filter((item) => item.transactionId === digest(110))
    ).toHaveLength(3)
    expect(
      items.some(
        (item) =>
          item.transactionId === digest(110) &&
          item.assetId === SUI_COIN_TYPE
      )
    ).toBe(false)
    expect(fake.requests).toHaveLength(2)
    expect(fake.requests.map((request) => request.limit)).toEqual([2, 2])
  })

  it('orders equal checkpoints by timestamp while checkpoints remain authoritative', async () => {
    const fake = createHistoryTransport({
      from: [
        sentToken(150, 150, 150n, TEST_COIN_TYPE, NOW),
        sentToken(147, 147, 147n, TEST_COIN_TYPE, NOW + 50_000)
      ],
      to: [
        receivedToken(149, 150, SUI_RECIPIENT, NOW - 1),
        receivedToken(148, 148, SUI_RECIPIENT, NOW + 100_000)
      ]
    })
    const snapshot = await new SuiAdapter(
      context(fake.transport)
    ).refreshHistory({
      networkId: 'sui-mainnet',
      account: account(),
      limit: 4
    })
    expect(snapshot.complete).toBe(true)
    expect(snapshot.items.map((item) => item.transactionId)).toEqual([
      digest(150),
      digest(149),
      digest(148),
      digest(147)
    ])
  })

  it('authenticates and request-binds resumed cursors before network access', async () => {
    const fake = createHistoryTransport({
      from: [sentToken(120, 120), sentToken(119, 119)],
      to: []
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const first = await adapter.refreshHistory({
      networkId: 'sui-mainnet',
      account: account(),
      limit: 1
    })
    expect(first.complete).toBe(false)
    expect(first.nextCursor).toBeDefined()
    const requestsAfterFirstPage = fake.requests.length

    await expect(
      adapter.refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        cursor: 'not+base64url',
        limit: 1
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })

    const oldCursor = Buffer.from(
      JSON.stringify({
        version: 1,
        fromComplete: false,
        toComplete: false
      }),
      'utf8'
    ).toString('base64url')
    await expect(
      adapter.refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        cursor: oldCursor,
        limit: 1
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })

    const envelope = JSON.parse(
      Buffer.from(first.nextCursor!, 'base64url').toString('utf8')
    ) as { state: { scope: string }; mac: string }
    envelope.state.scope = '0'.repeat(64)
    const tamperedCursor = Buffer.from(
      JSON.stringify(envelope),
      'utf8'
    ).toString('base64url')
    await expect(
      adapter.refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        cursor: tamperedCursor,
        limit: 1
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })

    await expect(
      adapter.refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        assets: [TEST_COIN_TYPE],
        cursor: first.nextCursor,
        limit: 1
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })
    expect(fake.requests).toHaveLength(requestsAfterFirstPage)
  })

  it('rejects a node page that repeats the active RPC cursor', async () => {
    const fake = createHistoryTransport({
      from: [sentToken(130, 130), sentToken(129, 129)],
      to: [],
      repeatFromCursor: true
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const first = await adapter.refreshHistory({
      networkId: 'sui-mainnet',
      account: account(),
      limit: 1
    })
    await expect(
      adapter.refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        cursor: first.nextCursor,
        limit: 1
      })
    ).rejects.toMatchObject({ code: 'stale_state' })
  })

  it('rejects duplicate digests inside one filtered RPC stream', async () => {
    const duplicate = sentToken(140, 140)
    const fake = createHistoryTransport({
      from: [duplicate, duplicate],
      to: []
    })
    await expect(
      new SuiAdapter(context(fake.transport)).refreshHistory({
        networkId: 'sui-mainnet',
        account: account(),
        limit: 2
      })
    ).rejects.toMatchObject({ code: 'stale_state' })
  })
})
