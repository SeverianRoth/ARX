import { describe, expect, it } from 'vitest'

import { DOGECOIN_DEFINITION } from '../../src/main/chains/dogecoin/module'
import { createDeterministicFakeTransport } from '../../src/main/chains/foundation/testing/fakeTransport'
import { LITECOIN_DEFINITION } from '../../src/main/chains/litecoin/module'
import {
  loadFeeRate,
  verifyElectrumNetwork
} from '../../src/main/chains/utxo/dataSource'
import {
  assertElectrumEndpoint,
  electrumFeeRateToAtomicPerVbyte,
  normalizeElectrumEndpoints,
  parseElectrumJson,
  ProxyElectrumClient
} from '../../src/main/chains/utxo/electrum'
import {
  electrumTlsRoutes,
  type ElectrumTestCall
} from './helpers/electrumFake'

const ENDPOINT = {
  host: 'electrum.example.invalid',
  port: 50_002
}

describe('lossless proxy-only Electrum boundary', () => {
  it('preserves unsafe integers and decimal lexemes without touching strings', () => {
    expect(
      parseElectrumJson(
        '{"id":1,"result":{"value":9007199254740993,"fee":1.25e-7,"label":"123.45"}}'
      )
    ).toEqual({
      id: 1,
      result: {
        value: '9007199254740993',
        fee: '1.25e-7',
        label: '123.45'
      }
    })
    expect(() =>
      parseElectrumJson(`{"id":1,"result":${'9'.repeat(129)}}`)
    ).toThrow(/safety limit/iu)
  })

  it('converts exact Electrum coin-per-kB rates using an integer ceiling', () => {
    expect(electrumFeeRateToAtomicPerVbyte('0.00001000')).toBe(1n)
    expect(electrumFeeRateToAtomicPerVbyte('0.00001001')).toBe(2n)
    expect(electrumFeeRateToAtomicPerVbyte('1e-8')).toBe(1n)
    expect(electrumFeeRateToAtomicPerVbyte('0')).toBeUndefined()
    expect(electrumFeeRateToAtomicPerVbyte('-0.1')).toBeUndefined()
    expect(electrumFeeRateToAtomicPerVbyte('not-a-number')).toBeUndefined()
  })

  it('rejects URLs, credentials, invalid ports, and malformed hostnames', () => {
    for (const endpoint of [
      { host: 'https://electrum.example.invalid', port: 50_002 },
      { host: 'user:pass@electrum.example.invalid', port: 50_002 },
      { host: 'electrum..example.invalid', port: 50_002 },
      { host: '-electrum.example.invalid', port: 50_002 },
      { host: 'electrum.example.invalid', port: 0 },
      { host: 'electrum.example.invalid', port: 65_536 }
    ]) {
      expect(() => assertElectrumEndpoint(endpoint)).toThrowError(
        expect.objectContaining({ code: 'invalid_request' })
      )
    }
    expect(() => assertElectrumEndpoint(ENDPOINT)).not.toThrow()
  })

  it('normalizes a bounded, distinct endpoint sequence without retaining mutable input', () => {
    const primary = { ...ENDPOINT }
    const fallbacks = [
      { host: 'fallback-one.example.invalid', port: 50_002 },
      { host: 'fallback-two.example.invalid', port: 60_002 }
    ]
    const endpoints = normalizeElectrumEndpoints(primary, fallbacks)

    primary.host = 'mutated.example.invalid'
    fallbacks[0].host = 'also-mutated.example.invalid'
    expect(endpoints).toEqual([
      ENDPOINT,
      { host: 'fallback-one.example.invalid', port: 50_002 },
      { host: 'fallback-two.example.invalid', port: 60_002 }
    ])
    expect(Object.isFrozen(endpoints)).toBe(true)
    expect(endpoints.every((endpoint) => Object.isFrozen(endpoint))).toBe(true)
  })

  it('rejects duplicate, malformed, non-array, and excessive fallback endpoints', () => {
    expect(() =>
      normalizeElectrumEndpoints(ENDPOINT, [
        { host: ENDPOINT.host.toUpperCase(), port: ENDPOINT.port }
      ])
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => normalizeElectrumEndpoints(ENDPOINT, {})).toThrowError(
      expect.objectContaining({ code: 'invalid_request' })
    )
    expect(() =>
      normalizeElectrumEndpoints(ENDPOINT, [
        { host: 'one.example.invalid', port: 50_002 },
        { host: 'two.example.invalid', port: 50_002 },
        { host: 'three.example.invalid', port: 50_002 },
        { host: 'four.example.invalid', port: 50_002 },
        { host: 'five.example.invalid', port: 50_002 }
      ])
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }))
    expect(() =>
      normalizeElectrumEndpoints(ENDPOINT, [
        { host: 'https://fallback.example.invalid', port: 50_002 }
      ])
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }))
  })

  it('uses the larger exact estimate/relay rate through injected TLS only', async () => {
    const calls: ElectrumTestCall[] = []
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({
        count: 1,
        calls,
        handler(call) {
          if (call.method === 'blockchain.estimatefee') {
            return { resultJson: '0.0001' }
          }
          if (call.method === 'blockchain.relayfee') {
            return { resultJson: '0.0002' }
          }
          throw new Error(`Unexpected method ${call.method}`)
        }
      })
    })
    const client = new ProxyElectrumClient(fake.transport, ENDPOINT)

    await expect(
      loadFeeRate({ client, definition: LITECOIN_DEFINITION })
    ).resolves.toBe(20n)
    expect(calls.map((call) => call.method)).toEqual([
      'server.version',
      'blockchain.estimatefee',
      'blockchain.relayfee'
    ])
    expect(fake.requests).toEqual([
      {
        kind: 'tls',
        endpointClass: 'node',
        target: 'electrum.example.invalid:50002'
      }
    ])
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('fails closed on the wrong genesis and malformed checkpoint header', async () => {
    const wrongGenesis = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({
        count: 1,
        handler: () => ({
          result: { genesis_hash: '0'.repeat(64) }
        })
      })
    })
    await expect(
      verifyElectrumNetwork({
        client: new ProxyElectrumClient(wrongGenesis.transport, ENDPOINT),
        network: DOGECOIN_DEFINITION.networks['dogecoin-mainnet']
      })
    ).rejects.toMatchObject({ code: 'chain_mismatch' })
    expect(() => wrongGenesis.assertExhausted()).not.toThrow()

    const malformedHeader = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({
        count: 2,
        handler(call) {
          if (call.method === 'server.features') {
            return {
              result: {
                genesis_hash:
                  DOGECOIN_DEFINITION.networks['dogecoin-mainnet'].genesisHash
              }
            }
          }
          return { result: '00' }
        }
      })
    })
    await expect(
      verifyElectrumNetwork({
        client: new ProxyElectrumClient(malformedHeader.transport, ENDPOINT),
        network: {
          ...DOGECOIN_DEFINITION.networks['dogecoin-mainnet'],
          checkpoints: [{ height: 1, hash: '0'.repeat(64) }]
        }
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    expect(() => malformedHeader.assertExhausted()).not.toThrow()
  })
})
