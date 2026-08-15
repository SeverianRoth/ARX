import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { BLOCKED_CHAIN_ACCOUNT_DERIVER } from '../src/main/chains/foundation/adapter'
import { ChainAdapterError } from '../src/main/chains/foundation/errors'
import {
  createDeterministicFakeTransport
} from '../src/main/chains/foundation/testing/fakeTransport'
import {
  assertNoAdapterNetworkLeaks,
  withDirectNetworkBlocked
} from '../src/main/chains/foundation/testing/networkLeak'
import {
  StellarCoreRpcClient,
  StellarHorizonClient
} from '../src/main/chains/stellar/horizon'
import { createBundledChainRegistry } from '../src/main/chains/modules'
import {
  STELLAR_NETWORKS,
  STELLAR_MAINNET_ID
} from '../src/main/chains/stellar/network'
import { jsonBody } from './fixtures/stellar'

const IMPLEMENTATION_FILES = [
  'adapter.ts',
  'amount.ts',
  'codec.ts',
  'descriptor.ts',
  'horizon.ts',
  'ids.ts',
  'index.ts',
  'module.ts',
  'network.ts',
  'reserve.ts',
  'types.ts'
] as const

describe('Stellar proxy-only network boundary', () => {
  it(
    'is discovered without a central manifest and lazy-loads on first use',
    async () => {
      const fake = createDeterministicFakeTransport()
      const registry = await createBundledChainRegistry({
        transport: fake.transport,
        deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
        now: Date.now
      })
      expect(registry.descriptors).toContainEqual(
        expect.objectContaining({
          chainId: 'stellar',
          networkIds: ['stellar-mainnet']
        })
      )
      const adapter = await registry.getAdapter('stellar')
      await expect(
        adapter.validateAddress({
          networkId: STELLAR_MAINNET_ID,
          address: 'GAE2SZV4VLGBAPRYRFV2VY7YYLYGYIP5I7OU7BSP6DJT7GAZ35OKFDYI'
        })
      ).resolves.toMatchObject({ valid: true })
      await registry.dispose()
    },
    30_000
  )

  it('passes the static leak audit and imports only the SDK base subpath', () => {
    const files = IMPLEMENTATION_FILES.map((name) => {
      const path = resolve('src/main/chains/stellar', name)
      return { path, source: readFileSync(path, 'utf8') }
    })
    expect(() => assertNoAdapterNetworkLeaks(files)).not.toThrow()
    const allSource = files.map((file) => file.source).join('\n')
    expect(allSource).not.toMatch(
      /from\s+['"]@stellar\/stellar-sdk['"]/u
    )
    expect(allSource).not.toMatch(/\b(?:Horizon|rpc|SorobanRpc)\.Server\b/u)
    expect(allSource).not.toMatch(/\b(?:axios|eventsource|WebSocket)\b/u)
    expect(allSource).not.toMatch(/\b(?:privateKey|mnemonic|recoveryPhrase)\b/u)
  })

  it('uses ChainTransport for Horizon while ambient fetch and WebSocket are blocked', async () => {
    const network = STELLAR_NETWORKS[STELLAR_MAINNET_ID]
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'indexer',
          url: `${network.horizonUrl}/fee_stats`,
          response: {
            body: jsonBody({
              last_ledger: '1',
              last_ledger_base_fee: '100'
            })
          }
        }
      ]
    })
    const horizon = new StellarHorizonClient(fake.transport, network)
    await expect(
      withDirectNetworkBlocked(() => horizon.loadFeeStats())
    ).resolves.toMatchObject({ last_ledger_base_fee: '100' })
    expect(fake.requests).toEqual([
      {
        kind: 'http',
        endpointClass: 'indexer',
        target: `${network.horizonUrl}/fee_stats`,
        method: 'GET'
      }
    ])
    fake.assertExhausted()
  })

  it('routes Core-backed JSON-RPC reads and sends through node/broadcast classes', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'node',
          url: 'https://rpc.example/',
          method: 'POST',
          response: {
            body: jsonBody({
              jsonrpc: '2.0',
              id: 1,
              result: { status: 'healthy', latestLedger: 123 }
            })
          }
        },
        {
          endpointClass: 'broadcast',
          url: 'https://rpc.example/',
          method: 'POST',
          response: {
            body: jsonBody({
              jsonrpc: '2.0',
              id: 2,
              result: {
                hash: 'a'.repeat(64),
                status: 'PENDING',
                latestLedger: '123',
                latestLedgerCloseTime: '1785412800'
              }
            })
          }
        }
      ]
    })
    const client = new StellarCoreRpcClient(fake.transport, 'https://rpc.example')
    await expect(
      withDirectNetworkBlocked(() => client.getHealth())
    ).resolves.toMatchObject({ status: 'healthy' })
    await expect(
      withDirectNetworkBlocked(() => client.sendTransaction('AAAA'))
    ).resolves.toMatchObject({
      status: 'PENDING',
      hash: 'a'.repeat(64),
      latestLedger: 123,
      latestLedgerCloseTime: 1_785_412_800
    })
    expect(fake.requests.map((request) => request.endpointClass)).toEqual([
      'node',
      'broadcast'
    ])
    fake.assertExhausted()
  })

  it('maps Core retry/rejection statuses without exposing result XDR', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'broadcast',
          url: 'https://rpc.example/',
          method: 'POST',
          response: {
            body: jsonBody({
              jsonrpc: '2.0',
              id: 1,
              result: {
                hash: 'a'.repeat(64),
                status: 'TRY_AGAIN_LATER',
                latestLedger: '123',
                latestLedgerCloseTime: '1785412800'
              }
            })
          }
        },
        {
          endpointClass: 'broadcast',
          url: 'https://rpc.example/',
          method: 'POST',
          response: {
            body: jsonBody({
              jsonrpc: '2.0',
              id: 2,
              result: {
                hash: 'b'.repeat(64),
                status: 'ERROR',
                latestLedger: 123,
                latestLedgerCloseTime: 1_785_412_800,
                errorResultXdr: 'sensitive-result-xdr'
              }
            })
          }
        }
      ]
    })
    const client = new StellarCoreRpcClient(fake.transport, 'https://rpc.example')
    await expect(client.sendTransaction('AAAA')).rejects.toMatchObject({
      code: 'network_unavailable',
      retryable: true
    })
    let rejection: ChainAdapterError | undefined
    try {
      await client.sendTransaction('AAAA')
    } catch (error) {
      rejection = error as ChainAdapterError
    }
    expect(rejection).toMatchObject({ code: 'broadcast_rejected' })
    expect(JSON.stringify(rejection?.toPublicError())).not.toContain('sensitive')
    expect(rejection?.diagnostic).not.toContain('sensitive')
    fake.assertExhausted()
  })

  it('maps Horizon failure codes without exposing envelope/result XDR publicly', async () => {
    const network = STELLAR_NETWORKS[STELLAR_MAINNET_ID]
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'broadcast',
          url: `${network.horizonUrl}/transactions`,
          method: 'POST',
          response: {
            status: 400,
            body: jsonBody({
              title: 'Transaction Failed',
              extras: {
                envelope_xdr: 'sensitive-envelope',
                result_xdr: 'sensitive-result',
                result_codes: {
                  transaction: 'tx_failed',
                  operations: ['op_no_trust']
                }
              }
            })
          }
        }
      ]
    })
    const client = new StellarHorizonClient(fake.transport, network)
    let error: ChainAdapterError | undefined
    try {
      await client.submitTransaction('AAAA')
    } catch (caught) {
      error = caught as ChainAdapterError
    }
    expect(error).toMatchObject({
      code: 'broadcast_rejected',
      diagnostic: expect.stringContaining('op_no_trust')
    })
    expect(JSON.stringify(error?.toPublicError())).not.toContain('sensitive')
    expect(error?.diagnostic).not.toContain('sensitive')
    fake.assertExhausted()
  })
})
