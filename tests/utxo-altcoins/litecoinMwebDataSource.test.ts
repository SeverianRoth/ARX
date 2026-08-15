import { describe, expect, it } from 'vitest'

import { createDeterministicFakeTransport } from '../../src/main/chains/foundation/testing/fakeTransport'
import { LITECOIN_DEFINITION } from '../../src/main/chains/litecoin/module'
import { scriptHashForElectrum } from '../../src/main/chains/utxo/address'
import {
  loadHistoryItems,
  loadHydratedUtxos,
  type UtxoScanTarget
} from '../../src/main/chains/utxo/dataSource'
import { ProxyElectrumClient } from '../../src/main/chains/utxo/electrum'
import { planUtxoSpend } from '../../src/main/chains/utxo/planner'
import {
  electrumTlsRoutes,
  type ElectrumTestCall
} from './helpers/electrumFake'

const ENDPOINT = {
  host: 'electrum.example.invalid',
  port: 50_002
}
const HOGEX_TXID =
  '6eaa1cab98b9fa7a881ff1ac55bf10f4002f4ae08fd20093b49dcd3b32b960a4'
const HOGEX_HEX =
  '02000000000801c196844142d570eff173e088eb55692a901df67147565d42de243e831eac6f6a0000000000ffffffff02eb90de5d6e2600002258207d29a07043c031da3bcf6b495a7d5500e3654f114f6166d01040f7679273785c5410aa000000000017a91489114a09592f0ad6aacca4606386d549b981e8e2870000000000'
const PREVIOUS_TXID =
  '6a6fac1e833e24de425d564771f61d902a6955eb88e073f1ef70d542418496c1'
const PREVIOUS_HEX =
  '02000000000801493709cbd984b23947ec1429ffbcccb2663a7b391ff512050cdfc44c176253300000000000ffffffff0117aa885e6e26000022582023489d223d3c805cef7c4ec90d264eccc377b74599c4a742accdbeeace9f5ce10000000000'
const PEGOUT_SCRIPT = Buffer.from(
  'a91489114a09592f0ad6aacca4606386d549b981e8e287',
  'hex'
)
const PEGOUT_VALUE = 11_145_300n
const TARGET: UtxoScanTarget = {
  scriptPubKey: PEGOUT_SCRIPT,
  addressType: 'nested-segwit',
  derivationPath: "m/49'/2'/0'/0/0"
}

describe('Litecoin transparent MWEB boundary', () => {
  it('does not query UTXOs for an address whose history is unused', async () => {
    const calls: ElectrumTestCall[] = []
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({
        count: 1,
        calls,
        handler(call) {
          if (call.method === 'blockchain.scripthash.get_history') {
            return { result: [] }
          }
          throw new Error(`Unexpected method ${call.method}`)
        }
      })
    })

    await expect(
      loadHydratedUtxos({
        client: new ProxyElectrumClient(fake.transport, ENDPOINT),
        definition: LITECOIN_DEFINITION,
        targets: [TARGET]
      })
    ).resolves.toEqual([])
    expect(calls.map((call) => call.method)).toEqual([
      'server.version',
      'blockchain.scripthash.get_history'
    ])
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('hydrates and plans a transparent HogEx peg-out without hiding it', async () => {
    const scriptHash = scriptHashForElectrum(PEGOUT_SCRIPT)
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({
        count: 3,
        handler(call) {
          if (call.method === 'blockchain.scripthash.get_history') {
            expect(call.params).toEqual([scriptHash])
            return {
              result: [{ tx_hash: HOGEX_TXID, height: 3_151_361 }]
            }
          }
          if (call.method === 'blockchain.scripthash.listunspent') {
            expect(call.params).toEqual([scriptHash])
            return {
              result: [
                {
                  tx_hash: HOGEX_TXID,
                  tx_pos: 1,
                  value: Number(PEGOUT_VALUE),
                  height: 3_151_361
                }
              ]
            }
          }
          if (call.method === 'blockchain.transaction.get') {
            return { result: HOGEX_HEX }
          }
          throw new Error(`Unexpected method ${call.method}`)
        }
      })
    })
    const utxos = await loadHydratedUtxos({
      client: new ProxyElectrumClient(fake.transport, ENDPOINT),
      definition: LITECOIN_DEFINITION,
      targets: [TARGET]
    })

    expect(utxos).toEqual([
      expect.objectContaining({
        txid: HOGEX_TXID,
        vout: 1,
        value: PEGOUT_VALUE,
        tokenStatus: 'none'
      })
    ])
    const plan = planUtxoSpend({
      definition: LITECOIN_DEFINITION,
      utxos,
      recipientScript: Buffer.from(
        '00141111111111111111111111111111111111111111',
        'hex'
      ),
      changeScript: PEGOUT_SCRIPT,
      amount: 10_000_000n,
      feeRateAtomicPerVbyte: 1n,
      sendMax: false,
      confirmedOnly: true
    })
    expect(plan.inputs.map((input) => `${input.txid}:${input.vout}`)).toEqual([
      `${HOGEX_TXID}:1`
    ])
    expect(plan.selectedTotal).toBe(PEGOUT_VALUE)
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('classifies the same independently observed peg-out in history', async () => {
    const transactions = new Map([
      [HOGEX_TXID, HOGEX_HEX],
      [PREVIOUS_TXID, PREVIOUS_HEX]
    ])
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({
        count: 3,
        handler(call) {
          if (call.method === 'blockchain.scripthash.get_history') {
            return { result: [{ tx_hash: HOGEX_TXID, height: 3_151_361 }] }
          }
          if (call.method === 'blockchain.transaction.get') {
            const hex = transactions.get(String(call.params[0]))
            if (!hex) throw new Error('Unexpected transaction ID')
            return { result: hex }
          }
          throw new Error(`Unexpected method ${call.method}`)
        }
      })
    })
    const history = await loadHistoryItems({
      client: new ProxyElectrumClient(fake.transport, ENDPOINT),
      definition: LITECOIN_DEFINITION,
      targets: [TARGET],
      assetId: 'ltc'
    })

    expect(history.items).toEqual([
      expect.objectContaining({
        transactionId: HOGEX_TXID,
        direction: 'received',
        amountAtomic: PEGOUT_VALUE.toString(),
        status: 'confirmed'
      })
    ])
    expect(history.items[0].metadata).toMatchObject({
      receivedAtomic: PEGOUT_VALUE.toString(),
      spentAtomic: '0',
      feeAtomic: '2264'
    })
    expect(() => fake.assertExhausted()).not.toThrow()
  })
})
