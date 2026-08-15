import { Address } from '@ton/core'
import { describe, expect, it } from 'vitest'

import {
  createDeterministicFakeTransport,
  type FakeHttpExchange
} from '../src/main/chains/foundation/testing/fakeTransport'
import { TonRpcClient } from '../src/main/chains/ton/rpc'
import { TON_MAINNET_ID } from '../src/main/chains/ton/constants'
import type { TonNetworkConfig } from '../src/main/chains/ton/types'

const ENDPOINT = 'https://ton-retry.example.invalid/jsonRPC'
const NETWORK: TonNetworkConfig = {
  id: TON_MAINNET_ID,
  endpoint: ENDPOINT,
  testOnly: false,
  allowBroadcast: true
}
const ADDRESS = Address.parseRaw(`0:${'0'.repeat(64)}`)

function exchange(
  status: number,
  body: string,
  endpointClass: FakeHttpExchange['endpointClass'] = 'rpc'
): FakeHttpExchange {
  return {
    endpointClass,
    url: ENDPOINT,
    method: 'POST',
    response: {
      status,
      headers: { 'content-type': 'application/json' },
      body
    }
  }
}

describe('TON RPC transient endpoint handling', () => {
  it('retries bounded read-only 5xx and rate-limit responses', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        exchange(503, ''),
        exchange(429, ''),
        exchange(
          200,
          JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            result: {
              state: 'active',
              balance: '123',
              last_transaction_id: {
                lt: '1',
                hash: 'dGVzdA=='
              }
            }
          })
        )
      ]
    })
    const client = new TonRpcClient(fake.transport, NETWORK)

    await expect(client.getAccount(ADDRESS)).resolves.toMatchObject({
      state: 'active',
      balanceAtomic: 123n
    })
    expect(fake.requests).toHaveLength(3)
    fake.assertExhausted()
  })

  it('never retries a signed-message broadcast', async () => {
    const fake = createDeterministicFakeTransport({
      http: [exchange(503, '', 'broadcast')]
    })
    const client = new TonRpcClient(fake.transport, NETWORK)

    await expect(
      client.sendBoc('never-broadcast-by-this-test')
    ).rejects.toMatchObject({
      code: 'broadcast_rejected'
    })
    expect(fake.requests).toHaveLength(1)
    fake.assertExhausted()
  })
})
