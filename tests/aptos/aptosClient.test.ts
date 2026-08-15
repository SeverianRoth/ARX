import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'
import type { Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'

import { AptosProxyClient } from '../../src/main/chains/aptos/client'
import {
  normalizeAptosAddressLong,
  parseAptosAssetId
} from '../../src/main/chains/aptos/codec'
import {
  APTOS_NATIVE_ASSET_ID,
  MAX_RESPONSE_BYTES
} from '../../src/main/chains/aptos/constants'
import type { AptosNetworkConfig } from '../../src/main/chains/aptos/types'
import {
  createDeterministicFakeTransport
} from '../../src/main/chains/foundation/testing/fakeTransport'
import {
  createTestChainTransport,
  type ChainEndpointClass
} from '../../src/main/chains/foundation/transport'

const FULLNODE = 'https://fullnode.example.invalid/v1'
const INDEXER = 'https://indexer.example.invalid/v1/graphql'
const SOURCE =
  '0xcc405722b15c00a19d37e51d9a756de1e61b780ad0935f3363bc7fce64edbdad'
const METADATA =
  '0x6ba2d5977478e2a7bc0355f51fea09cde2cf4ae8378b49ccc78034406fa5f636'
const COIN_TYPE = '0x1::test_coin::TestCoin'
const NETWORK: AptosNetworkConfig = {
  networkId: 'aptos-localtest',
  displayName: 'Aptos deterministic local test',
  chainId: 2,
  fullnodeUrl: FULLNODE,
  indexerUrl: INDEXER,
  defaultMaxGasAmount: '200000',
  maximumGasAmount: '2000000',
  maximumGasUnitPrice: '1000000',
  maximumFeeOctas: '100000000',
  transactionExpirationSeconds: 600,
  maximumClockSkewSeconds: 120
}

function response(value: unknown, status = 200): Response {
  return new Response(value === undefined ? '' : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

interface CapturedRequest {
  readonly endpointClass: ChainEndpointClass
  readonly url: string
  readonly method: string
  readonly body?: string
}

function capturingClient(responses: readonly Response[]): {
  client: AptosProxyClient
  requests: CapturedRequest[]
} {
  const queue = [...responses]
  const requests: CapturedRequest[] = []
  const transport = createTestChainTransport({
    async fetch(endpointClass, input, init) {
      const body =
        typeof init?.body === 'string' ? init.body : undefined
      requests.push({
        endpointClass,
        url: input.toString(),
        method: (init?.method ?? 'GET').toUpperCase(),
        body
      })
      const next = queue.shift()
      if (!next) throw new Error('Unexpected captured request')
      return next
    },
    async getEthersUrl(
      _request: FetchRequest,
      _signal?: FetchCancelSignal
    ): Promise<GetUrlResponse> {
      throw new Error('Unused test path')
    },
    async connectTls(
      _endpointClass: ChainEndpointClass,
      _host: string,
      _port: number
    ): Promise<Duplex> {
      throw new Error('Unused test path')
    }
  })
  return {
    client: new AptosProxyClient(transport, NETWORK),
    requests
  }
}

describe('Aptos proxy client request isolation and parsing', () => {
  it('encodes native Coin and Fungible Asset balance views exactly', async () => {
    const { client, requests } = capturingClient([
      response(['11']),
      response(['22']),
      response(['33'])
    ])

    await expect(
      client.getBalance(
        SOURCE,
        parseAptosAssetId(APTOS_NATIVE_ASSET_ID),
        'refreshBalances'
      )
    ).resolves.toBe('11')
    await expect(
      client.getBalance(
        SOURCE,
        parseAptosAssetId(`aptos:coin:${COIN_TYPE}`),
        'refreshBalances'
      )
    ).resolves.toBe('22')
    await expect(
      client.getBalance(
        SOURCE,
        parseAptosAssetId(`aptos:fa:${METADATA}`),
        'refreshBalances'
      )
    ).resolves.toBe('33')

    expect(requests.map((request) => request.endpointClass)).toEqual([
      'node',
      'node',
      'node'
    ])
    expect(requests.map((request) => request.url)).toEqual([
      `${FULLNODE}/view`,
      `${FULLNODE}/view`,
      `${FULLNODE}/view`
    ])
    expect(requests.map((request) => JSON.parse(request.body as string))).toEqual([
      {
        function: '0x1::coin::balance',
        type_arguments: ['0x1::aptos_coin::AptosCoin'],
        arguments: [SOURCE]
      },
      {
        function: '0x1::coin::balance',
        type_arguments: [COIN_TYPE],
        arguments: [SOURCE]
      },
      {
        function: '0x1::primary_fungible_store::balance',
        type_arguments: ['0x1::fungible_asset::Metadata'],
        arguments: [SOURCE, METADATA]
      }
    ])
  })

  it('includes and validates indexer chain identity for asset metadata', async () => {
    const { client, requests } = capturingClient([
      response({
        data: {
          ledger_infos: [{ chain_id: 2 }],
          fungible_asset_metadata: [
            {
              asset_type: COIN_TYPE,
              decimals: 6,
              name: 'Test Coin',
              symbol: 'TCOIN',
              token_standard: 'v1'
            }
          ]
        }
      })
    ])

    const metadata = await client.getAssetMetadata(
      [parseAptosAssetId(`aptos:coin:${COIN_TYPE}`)],
      'refreshBalances'
    )

    expect(metadata.get(`aptos:coin:${COIN_TYPE}`)).toMatchObject({
      symbol: 'TCOIN',
      decimals: 6,
      standard: 'coin'
    })
    const body = JSON.parse(requests[0].body as string) as {
      query: string
      variables: { assetTypes: string[] }
    }
    expect(body.query).toContain('ledger_infos')
    expect(body.variables.assetTypes).toContain(COIN_TYPE)

    const mismatch = capturingClient([
      response({
        data: {
          ledger_infos: [{ chain_id: 1 }],
          fungible_asset_metadata: []
        }
      })
    ])
    await expect(
      mismatch.client.getAssetMetadata(
        [parseAptosAssetId(`aptos:coin:${COIN_TYPE}`)],
        'refreshBalances'
      )
    ).rejects.toMatchObject({ code: 'chain_mismatch' })
  })

  it('uses a ledger ceiling and keyset boundary for history queries', async () => {
    const { client, requests } = capturingClient([
      response({
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '50'
            }
          ],
          fungible_asset_activities: []
        }
      })
    ])

    await expect(
      client.getHistoryActivities({
        address: SOURCE,
        assets: [parseAptosAssetId(APTOS_NATIVE_ASSET_ID)],
        limit: 25,
        snapshotVersion: '50',
        before: { transactionVersion: '12', eventIndex: '3' }
      })
    ).resolves.toEqual({ activities: [], snapshotVersion: '50' })

    const body = JSON.parse(requests[0].body as string) as {
      query: string
      variables: {
        whereCondition: {
          _and: Array<Record<string, unknown>>
        }
        limit: number
      }
    }
    expect(body.query).not.toContain('offset:')
    expect(body.query).toContain('processor_status')
    expect(body.variables.limit).toBe(25)
    expect(body.variables.whereCondition._and).toContainEqual({
      transaction_version: { _lte: '50' }
    })
    expect(body.variables.whereCondition._and).toContainEqual({
      storage_id: {
        _in: [
          '0x4a4785ecfd9027bd99be7760330dbd3be7e040318f3cdb39853d6359ae25461a'
        ]
      }
    })
    expect(body.variables.whereCondition._and).toContainEqual({
      _or: [
        { transaction_version: { _lt: '12' } },
        {
          _and: [
            { transaction_version: { _eq: '12' } },
            { event_index: { _lt: '3' } }
          ]
        }
      ]
    })
  })

  it('fails closed while the fungible-asset processor trails the snapshot', async () => {
    const { client } = capturingClient([
      response({
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '49'
            }
          ],
          fungible_asset_activities: []
        }
      })
    ])

    await expect(
      client.getHistoryActivities({
        address: SOURCE,
        assets: [parseAptosAssetId(APTOS_NATIVE_ASSET_ID)],
        limit: 25,
        snapshotVersion: '50'
      })
    ).rejects.toMatchObject({ code: 'network_unavailable' })
  })

  it('pins a new history page to the verified processor watermark', async () => {
    const { client, requests } = capturingClient([
      response({
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '49'
            }
          ],
          fungible_asset_activities: []
        }
      }),
      response({
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '49'
            }
          ],
          fungible_asset_activities: []
        }
      })
    ])

    await expect(
      client.getHistoryActivities({
        address: SOURCE,
        assets: [parseAptosAssetId(APTOS_NATIVE_ASSET_ID)],
        limit: 25,
        snapshotVersion: '50',
        allowProcessorLag: true
      })
    ).resolves.toEqual({ activities: [], snapshotVersion: '49' })
    expect(requests).toHaveLength(2)
    const retry = JSON.parse(requests[1].body as string) as {
      variables: { whereCondition: { _and: Array<Record<string, unknown>> } }
    }
    expect(retry.variables.whereCondition._and).toContainEqual({
      transaction_version: { _lte: '49' }
    })
  })

  it('classifies malformed node integers and missing simulation snapshots as verification failures', async () => {
    const malformedLedger = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'node',
          url: FULLNODE,
          method: 'GET',
          response: {
            body: JSON.stringify({
              chain_id: 2,
              ledger_version: '01',
              ledger_timestamp: '1700000000000000'
            })
          }
        }
      ]
    })
    const ledgerClient = new AptosProxyClient(
      malformedLedger.transport,
      NETWORK
    )
    await expect(
      ledgerClient.getLedgerInfo('refreshBalances')
    ).rejects.toMatchObject({ code: 'verification_failed' })

    const missingVersion = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'node',
          url:
            `${FULLNODE}/transactions/simulate` +
            '?estimate_gas_unit_price=false&estimate_max_gas_amount=false',
          method: 'POST',
          response: {
            body: JSON.stringify([
              {
                success: true,
                vm_status: 'Executed successfully',
                gas_used: '10',
                gas_unit_price: '100',
                max_gas_amount: '1000'
              }
            ])
          }
        }
      ]
    })
    const simulationClient = new AptosProxyClient(
      missingVersion.transport,
      NETWORK
    )
    await expect(
      simulationClient.simulate(Uint8Array.of(0), 'previewSend')
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })

  it('cancels a chunked response as soon as the byte limit is exceeded', async () => {
    const firstChunk = new Uint8Array(Math.floor(MAX_RESPONSE_BYTES / 2))
    const secondChunk = new Uint8Array(
      MAX_RESPONSE_BYTES - firstChunk.byteLength + 1
    )
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk)
        controller.enqueue(secondChunk)
      },
      cancel() {
        cancelled = true
      }
    })
    const { client } = capturingClient([
      new Response(body, {
        headers: { 'content-type': 'application/json' }
      })
    ])

    await expect(
      client.getLedgerInfo('refreshBalances')
    ).rejects.toMatchObject({ code: 'verification_failed' })
    expect(cancelled).toBe(true)
  })

  it.each([
    [1, 'signing_failed'],
    [3, 'stale_state'],
    [5, 'insufficient_balance'],
    [6, 'preview_expired'],
    [13, 'fee_unavailable'],
    [16, 'fee_unavailable'],
    [23, 'chain_mismatch'],
    [44, 'preview_expired']
  ])(
    'maps numeric REST VM code %i to %s',
    async (vmErrorCode, expectedCode) => {
      const fake = createDeterministicFakeTransport({
        http: [
          {
            endpointClass: 'broadcast',
            url: `${FULLNODE}/transactions`,
            method: 'POST',
            response: {
              status: 400,
              body: JSON.stringify({
                error_code: 'vm_error',
                vm_error_code: vmErrorCode,
                message: 'rejected'
              })
            }
          }
        ]
      })
      const client = new AptosProxyClient(fake.transport, NETWORK)
      await expect(
        client.submitSignedTransaction({
          signedTransactionBytes: Uint8Array.of(0),
          operation: 'broadcastPrepared'
        })
      ).rejects.toMatchObject({ code: expectedCode })
      expect(fake.requests[0]).toMatchObject({
        endpointClass: 'broadcast',
        target: `${FULLNODE}/transactions`,
        method: 'POST'
      })
    }
  )

  it('uses long-form account paths and accepts only account_not_found absence', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'node',
          url:
            `${FULLNODE}/accounts/${normalizeAptosAddressLong('0xa')}` +
            '?ledger_version=50',
          method: 'GET',
          response: {
            status: 404,
            body: JSON.stringify({
              error_code: 'account_not_found',
              message: 'Account not found'
            })
          }
        }
      ]
    })
    const client = new AptosProxyClient(fake.transport, NETWORK)
    await expect(
      client.getAccountInfo('0xa', 'refreshBalances', '50')
    ).resolves.toBeUndefined()
    fake.assertExhausted()
  })
})
