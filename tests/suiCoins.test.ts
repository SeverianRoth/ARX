import { describe, expect, it } from 'vitest'

import { createDeterministicFakeTransport } from '../src/main/chains/foundation/testing/fakeTransport'
import {
  assertFreshSuiObjectRefs,
  collectSuiCoinObjects,
  selectSuiCoins,
  toPreparedObjectRef
} from '../src/main/chains/sui/coins'
import { SUI_COIN_TYPE } from '../src/main/chains/sui/constants'
import { createSuiRpcClient } from '../src/main/chains/sui/rpc'
import type { SuiCoinObject } from '../src/main/chains/sui/types'
import {
  SUI_TEST_ADDRESS,
  coin,
  freshObjects,
  rpcExchange
} from './fixtures/sui'

function localCoin(index: number, balance: bigint): SuiCoinObject {
  const value = coin(index, balance)
  return {
    objectId: value.coinObjectId,
    version: value.version,
    digest: value.digest,
    balance,
    coinType: SUI_COIN_TYPE
  }
}

describe('Sui coin-object planning', () => {
  it('consumes every pagination page and keeps exact integer balances', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          data: [coin(1, 9_007_199_254_740_993n)],
          hasNextPage: true,
          nextCursor: 'page-2'
        }),
        rpcExchange(2, {
          data: [coin(2, 10n)],
          hasNextPage: false,
          nextCursor: null
        })
      ]
    })
    const client = createSuiRpcClient(fake.transport, 'sui-mainnet')
    const coins = await collectSuiCoinObjects(
      client,
      SUI_TEST_ADDRESS,
      SUI_COIN_TYPE
    )
    expect(coins.map((value) => value.balance)).toEqual([
      9_007_199_254_740_993n,
      10n
    ])
    expect(fake.requests).toHaveLength(2)
    fake.assertExhausted()
  })

  it('selects the fewest largest coins deterministically and honors exclusions', () => {
    const coins = [
      localCoin(4, 50n),
      localCoin(2, 60n),
      localCoin(3, 50n),
      localCoin(1, 100n)
    ]
    expect(
      selectSuiCoins(coins, 110n, {
        excludeObjectIds: new Set([coins[3].objectId])
      })
    ).toEqual({
      coins: [coins[1], coins[2]],
      total: 110n
    })
  })

  it('fails closed for insufficient resources and oversized merge sets', () => {
    expect(() => selectSuiCoins([localCoin(1, 9n)], 10n)).toThrowError(
      expect.objectContaining({ code: 'insufficient_balance' })
    )
    const tooMany = Array.from({ length: 257 }, (_, index) =>
      localCoin(index + 1, 1n)
    )
    expect(() =>
      selectSuiCoins(tooMany, 1n, { useAll: true })
    ).toThrowError(expect.objectContaining({ code: 'unsupported' }))
  })

  it('detects changed object versions and digests before signing', async () => {
    const selected = localCoin(1, 20n)
    const ref = toPreparedObjectRef(selected, 'gas')
    const changed = { ...ref, version: '2' }
    const changedVersion = createDeterministicFakeTransport({
      http: [rpcExchange(1, freshObjects([changed]))]
    })
    const versionClient = createSuiRpcClient(
      changedVersion.transport,
      'sui-mainnet'
    )
    await expect(
      assertFreshSuiObjectRefs(versionClient, SUI_TEST_ADDRESS, [ref])
    ).rejects.toMatchObject({ code: 'stale_state' })
    changedVersion.assertExhausted()

    const changedDigest = createDeterministicFakeTransport({
      http: [
        rpcExchange(
          1,
          freshObjects([{ ...ref, digest: localCoin(9, 20n).digest }])
        )
      ]
    })
    const digestClient = createSuiRpcClient(
      changedDigest.transport,
      'sui-mainnet'
    )
    await expect(
      assertFreshSuiObjectRefs(digestClient, SUI_TEST_ADDRESS, [ref])
    ).rejects.toMatchObject({ code: 'stale_state' })
    changedDigest.assertExhausted()
  })

  it('rejects duplicate objects across asset and gas roles', async () => {
    const selected = localCoin(1, 20n)
    const fake = createDeterministicFakeTransport()
    const client = createSuiRpcClient(fake.transport, 'sui-mainnet')
    await expect(
      assertFreshSuiObjectRefs(client, SUI_TEST_ADDRESS, [
        toPreparedObjectRef(selected, 'asset'),
        toPreparedObjectRef(selected, 'gas')
      ])
    ).rejects.toMatchObject({ code: 'verification_failed' })
    expect(fake.requests).toHaveLength(0)
  })

  it('fails stale when the Core API cannot return every requested object', async () => {
    const first = localCoin(1, 20n)
    const second = localCoin(2, 30n)
    const firstRef = toPreparedObjectRef(first, 'gas')
    const secondRef = toPreparedObjectRef(second, 'gas')
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, freshObjects([firstRef, firstRef]))
      ]
    })
    const client = createSuiRpcClient(fake.transport, 'sui-mainnet')
    await expect(
      assertFreshSuiObjectRefs(client, SUI_TEST_ADDRESS, [
        firstRef,
        secondRef
      ])
    ).rejects.toMatchObject({ code: 'stale_state' })
    fake.assertExhausted()
  })
})
