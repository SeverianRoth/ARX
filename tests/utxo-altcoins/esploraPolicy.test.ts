import { describe, expect, it } from 'vitest'

import { DOGECOIN_DEFINITION } from '../../src/main/chains/dogecoin/module'
import { createDeterministicFakeTransport } from '../../src/main/chains/foundation/testing/fakeTransport'
import { verifyElectrumNetwork } from '../../src/main/chains/utxo/dataSource'
import {
  electrumScriptHashToEsplora,
  normalizeEsploraUrl,
  ProxyEsploraClient
} from '../../src/main/chains/utxo/esplora'

const BASE_URL = 'https://esplora.example.invalid'
const GENESIS = DOGECOIN_DEFINITION.networks['dogecoin-mainnet'].genesisHash
const TXID = '42'.repeat(32)
const ELECTRUM_SCRIPT_HASH = Array.from({ length: 32 }, (_, index) =>
  index.toString(16).padStart(2, '0')
).join('')
const ESPLORA_SCRIPT_HASH = Buffer.from(ELECTRUM_SCRIPT_HASH, 'hex').reverse().toString('hex')

describe('lossless proxy-only Esplora boundary', () => {
  it('accepts only credential-free HTTPS base URLs', () => {
    expect(normalizeEsploraUrl(`${BASE_URL}///`)).toBe(BASE_URL)
    for (const value of [
      'http://esplora.example.invalid',
      'https://user:pass@esplora.example.invalid',
      'https://esplora.example.invalid?key=secret',
      'https://esplora.example.invalid/#fragment',
      'not a URL'
    ]) {
      expect(() => normalizeEsploraUrl(value)).toThrowError(
        expect.objectContaining({
          code: expect.stringMatching(/invalid_request|network_policy_violation/u)
        })
      )
    }
  })

  it('maps bounded Esplora responses into the verified UTXO RPC surface', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'node',
          url: `${BASE_URL}/block-height/0`,
          response: { body: GENESIS }
        },
        {
          endpointClass: 'node',
          url: `${BASE_URL}/scripthash/${ESPLORA_SCRIPT_HASH}/txs`,
          response: {
            body: JSON.stringify([
              {
                txid: TXID,
                status: { confirmed: true, block_height: 123 }
              }
            ])
          }
        },
        {
          endpointClass: 'node',
          url: `${BASE_URL}/scripthash/${ESPLORA_SCRIPT_HASH}/utxo`,
          response: {
            body: `[{"txid":"${TXID}","vout":1,"value":9007199254740993,"status":{"confirmed":false}}]`
          }
        },
        {
          endpointClass: 'node',
          url: `${BASE_URL}/tx/${TXID}/hex`,
          response: { body: '00' }
        },
        {
          endpointClass: 'broadcast',
          url: `${BASE_URL}/tx`,
          method: 'POST',
          response: { body: TXID }
        }
      ]
    })
    const client = new ProxyEsploraClient(fake.transport, BASE_URL)

    await expect(
      verifyElectrumNetwork({
        client,
        network: DOGECOIN_DEFINITION.networks['dogecoin-mainnet']
      })
    ).resolves.toBeUndefined()
    await expect(
      client.request('blockchain.scripthash.get_history', [ELECTRUM_SCRIPT_HASH])
    ).resolves.toEqual([{ tx_hash: TXID, height: 123 }])
    await expect(
      client.request('blockchain.scripthash.listunspent', [ELECTRUM_SCRIPT_HASH])
    ).resolves.toEqual([
      {
        tx_hash: TXID,
        tx_pos: 1,
        value: '9007199254740993',
        height: 0
      }
    ])
    await expect(client.request('blockchain.transaction.get', [TXID, false])).resolves.toBe('00')
    await expect(
      client.requestBatch([
        { method: 'blockchain.estimatefee', params: [6] },
        { method: 'blockchain.relayfee', params: [] }
      ])
    ).resolves.toEqual([0, 0])
    await expect(
      new ProxyEsploraClient(fake.transport, BASE_URL, 'broadcast').request(
        'blockchain.transaction.broadcast',
        ['00']
      )
    ).resolves.toBe(TXID)

    expect(fake.requests).toEqual([
      {
        kind: 'http',
        endpointClass: 'node',
        target: `${BASE_URL}/block-height/0`,
        method: 'GET'
      },
      {
        kind: 'http',
        endpointClass: 'node',
        target: `${BASE_URL}/scripthash/${ESPLORA_SCRIPT_HASH}/txs`,
        method: 'GET'
      },
      {
        kind: 'http',
        endpointClass: 'node',
        target: `${BASE_URL}/scripthash/${ESPLORA_SCRIPT_HASH}/utxo`,
        method: 'GET'
      },
      {
        kind: 'http',
        endpointClass: 'node',
        target: `${BASE_URL}/tx/${TXID}/hex`,
        method: 'GET'
      },
      {
        kind: 'http',
        endpointClass: 'broadcast',
        target: `${BASE_URL}/tx`,
        method: 'POST'
      }
    ])
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('converts Electrum reversed hashes to Esplora digest byte order', () => {
    expect(electrumScriptHashToEsplora(ELECTRUM_SCRIPT_HASH)).toBe(ESPLORA_SCRIPT_HASH)
  })

  it('honors an Esplora rate limit and retries the same request', async () => {
    const url = `${BASE_URL}/block-height/0`
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'node',
          url,
          response: {
            status: 429,
            headers: { 'retry-after': '0' },
            body: 'rate limited'
          }
        },
        {
          endpointClass: 'node',
          url,
          response: { body: GENESIS }
        }
      ]
    })

    await expect(
      new ProxyEsploraClient(fake.transport, BASE_URL).request('server.features')
    ).resolves.toEqual({ genesis_hash: GENESIS })
    expect(fake.requests).toHaveLength(2)
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('fails closed when Esplora identifies another chain', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        {
          endpointClass: 'node',
          url: `${BASE_URL}/block-height/0`,
          response: { body: '00'.repeat(32) }
        }
      ]
    })
    await expect(
      verifyElectrumNetwork({
        client: new ProxyEsploraClient(fake.transport, BASE_URL),
        network: DOGECOIN_DEFINITION.networks['dogecoin-mainnet']
      })
    ).rejects.toMatchObject({ code: 'chain_mismatch' })
    expect(() => fake.assertExhausted()).not.toThrow()
  })
})
