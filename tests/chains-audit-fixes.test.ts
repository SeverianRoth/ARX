import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  createChainAccountDeriver,
  createTestChainTransport
} from '../src/main/chains/foundation'
import { LITECOIN_DEFINITION } from '../src/main/chains/litecoin/module'
import { parseLosslessJson } from '../src/main/chains/monero/rpcClient'
import { createStellarAdapter } from '../src/main/chains/stellar/adapter'
import { ThorMayaNativeAdapter } from '../src/main/chains/thorMayaNative/adapter'
import { thorMayaAddressFromPublicKey } from '../src/main/chains/thorMayaNative/address'
import { THORCHAIN_NATIVE_NETWORK } from '../src/main/chains/thorMayaNative/config'
import { ProxyEsploraClient } from '../src/main/chains/utxo/esplora'
import { planUtxoSpend } from '../src/main/chains/utxo/planner'
import type { HydratedUtxo } from '../src/main/chains/utxo/types'
import { createIssuedAsset } from '../src/main/chains/xrp/amounts'
import { XRP_NETWORKS } from '../src/main/chains/xrp/types'

describe('Chain adapter audit regression fixes', () => {
  it('prefers single large UTXO over consolidating 50 tiny UTXOs (does not treat change as fee waste)', () => {
    const p2wpkhScript = Uint8Array.from([
      0x00, 0x14,
      ...Array.from({ length: 20 }, (_, i) => i + 1)
    ])
    const changeScript = Uint8Array.from([
      0x00, 0x14,
      ...Array.from({ length: 20 }, (_, i) => i + 30)
    ])
    const makeUtxo = (index: number, value: bigint): HydratedUtxo => ({
      txid: index.toString(16).padStart(64, '0'),
      vout: 0,
      value,
      height: 100_000,
      confirmed: true,
      address: 'ltc1qexample',
      addressType: 'native-segwit',
      change: 0,
      index,
      derivationPath: `m/84'/2'/0'/0/${index}`,
      scriptPubKey: p2wpkhScript,
      tokenStatus: 'none'
    })

    const largeUtxo = makeUtxo(0, 1_000_000_000n) // 10 LTC
    const tinyUtxos = Array.from({ length: 50 }, (_, i) =>
      makeUtxo(i + 1, 2_020_000n) // 50 × 0.0202 LTC = 1.01 LTC
    )

    const plan = planUtxoSpend({
      definition: LITECOIN_DEFINITION,
      utxos: [largeUtxo, ...tinyUtxos],
      recipientScript: p2wpkhScript,
      changeScript,
      amount: 100_000_000n, // 1 LTC
      feeRateAtomicPerVbyte: 10n,
      sendMax: false,
      confirmedOnly: true
    })

    expect(plan.inputs).toHaveLength(1)
    expect(plan.inputs[0].value).toBe(1_000_000_000n)
    expect(plan.change).toBeGreaterThan(800_000_000n)
  })

  it('chunks Esplora batch requests exceeding 50 calls instead of throwing', async () => {
    let callsSeen = 0
    const transport = createTestChainTransport({
      async fetch(_endpointClass, url) {
        callsSeen += 1
        if (url.pathname.includes('/scripthash/') && url.pathname.endsWith('/utxo')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }
        throw new Error(`Unexpected Esplora URL ${url}`)
      },
      async getEthersUrl() {
        throw new Error('not used')
      },
      async connectTls() {
        throw new Error('not used')
      }
    })
    const client = new ProxyEsploraClient(
      transport,
      'https://litecoinspace.org/api'
    )
    const calls = Array.from({ length: 65 }, (_, i) => ({
      method: 'blockchain.scripthash.listunspent',
      params: [i.toString(16).padStart(64, 'a')]
    }))
    const results = await client.requestBatch<unknown[]>(calls)
    expect(results).toHaveLength(65)
    expect(callsSeen).toBe(65)
  })

  it('parses large Monero lossless JSON payloads linearly without corruption', () => {
    const entries = Array.from({ length: 2_000 }, (_, i) =>
      `{"amount":18446744073709551615,"height":${3_000_000 + i},"txid":"${i.toString(16).padStart(64, '0')}"}`
    ).join(',')
    const payload = `{"id":"0","jsonrpc":"2.0","result":{"in":[${entries}]}}`
    const parsed = parseLosslessJson(payload) as {
      result: { in: Array<{ amount: string; height: string; txid: string }> }
    }
    expect(parsed.result.in).toHaveLength(2_000)
    expect(parsed.result.in[0].amount).toBe('18446744073709551615')
    expect(parsed.result.in[1999].height).toBe('3001999')
  })

  it('rejects spoofed RLUSD metadata by default but permits non-DoS handling when allowUnverifiedRlusd is set', () => {
    const fakeIssuer = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'
    expect(() =>
      createIssuedAsset({
        currency: '524C555344000000000000000000000000000000',
        issuer: fakeIssuer,
        network: XRP_NETWORKS['xrp-mainnet']
      })
    ).toThrow(/RLUSD/u)

    const unverified = createIssuedAsset({
      currency: '524C555344000000000000000000000000000000',
      issuer: fakeIssuer,
      network: XRP_NETWORKS['xrp-mainnet'],
      allowUnverifiedRlusd: true
    })
    expect(unverified.verifiedRlusd).toBe(false)
    expect(unverified.issuer).toBe(fakeIssuer)
  })

  it('ignores Stellar liquidity_pool_shares balance entries without crashing XLM refresh', async () => {
    const accountAddress =
      'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7'
    const transport = createTestChainTransport({
      async fetch(_endpointClass, url) {
        if (url.pathname.endsWith(`/accounts/${accountAddress}`)) {
          return new Response(
            JSON.stringify({
              id: accountAddress,
              account_id: accountAddress,
              sequence: '10',
              subentry_count: 1,
              num_sponsoring: 0,
              num_sponsored: 0,
              balances: [
                {
                  balance: '100.0000000',
                  liquidity_pool_id: 'a'.repeat(64),
                  limit: '922337203685.4775807',
                  asset_type: 'liquidity_pool_shares'
                },
                {
                  balance: '25.5000000',
                  buying_liabilities: '0.0000000',
                  selling_liabilities: '0.0000000',
                  asset_type: 'native'
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (url.pathname.endsWith('/ledgers')) {
          return new Response(
            JSON.stringify({
              _embedded: {
                records: [
                  {
                    sequence: 50_000_000,
                    base_fee_in_stroops: 100,
                    base_reserve_in_stroops: 5_000_000
                  }
                ]
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        throw new Error(`Unexpected Stellar URL ${url}`)
      },
      async getEthersUrl() {
        throw new Error('not used')
      },
      async connectTls() {
        throw new Error('not used')
      }
    })
    const adapter = createStellarAdapter({
      transport,
      deriver: createChainAccountDeriver({
        async derivePublicAccount() {
          throw new Error('not used')
        }
      }),
      now: () => 1_700_000_000_000
    })
    const balances = await adapter.refreshBalances({
      networkId: 'stellar-mainnet',
      account: {
        chainId: 'stellar',
        networkId: 'stellar-mainnet',
        accountId: 'acc-1',
        address: accountAddress,
        derivationPath: "m/44'/148'/0'",
        publicKey: '00'.repeat(32),
        signingKey: { id: 'vault:test', kind: 'vault-profile' }
      },
      assets: ['stellar:native']
    })
    expect(balances.balances[0]?.amountAtomic).toBe('255000000')
  })

  it('rejects THORChain previewSend when spendable balance is below amount + fee and tolerates 1-block sequence skew across nodes', async () => {
    const pubKeyHex = '02' + createHash('sha256').update('k').digest('hex')
    const thorAddress = thorMayaAddressFromPublicKey(
      Buffer.from(pubKeyHex, 'hex'),
      'thor'
    )
    const recipientPubKeyHex = '03' + createHash('sha256').update('r').digest('hex')
    const recipientAddress = thorMayaAddressFromPublicKey(
      Buffer.from(recipientPubKeyHex, 'hex'),
      'thor'
    )
    let endpointCalls = 0
    const transport = createTestChainTransport({
      async fetch(_endpointClass, url) {
        const headers = { 'content-type': 'application/json' }
        if (url.pathname.includes('/cosmos/bank/v1beta1/balances/')) {
          return new Response(
            JSON.stringify({
              balances: [{ denom: 'rune', amount: '5000000' }],
              pagination: { next_key: null, total: '1' }
            }),
            { status: 200, headers }
          )
        }
        if (url.pathname.endsWith('/cosmos/base/tendermint/v1beta1/node_info')) {
          return new Response(
            JSON.stringify({
              default_node_info: {
                network: THORCHAIN_NATIVE_NETWORK.protocolChainId
              }
            }),
            { status: 200, headers }
          )
        }
        if (url.pathname.includes('/cosmos/auth/v1beta1/accounts/')) {
          endpointCalls += 1
          const sequence = endpointCalls === 1 ? '4' : '5'
          return new Response(
            JSON.stringify({
              account: {
                '@type': '/cosmos.auth.v1beta1.BaseAccount',
                address: thorAddress,
                account_number: '12',
                sequence
              }
            }),
            { status: 200, headers }
          )
        }
        if (url.pathname.endsWith(THORCHAIN_NATIVE_NETWORK.nativeFeePath)) {
          return new Response(
            JSON.stringify({
              [THORCHAIN_NATIVE_NETWORK.nativeFeeField]:
                THORCHAIN_NATIVE_NETWORK.defaultNativeFeeAtomic
            }),
            { status: 200, headers }
          )
        }
        throw new Error(`Unexpected THOR URL ${url}`)
      },
      async getEthersUrl() {
        throw new Error('not used')
      },
      async connectTls() {
        throw new Error('not used')
      }
    })

    const adapter = new ThorMayaNativeAdapter(
      {
        transport,
        deriver: createChainAccountDeriver({
          async derivePublicAccount() {
            throw new Error('not used')
          }
        }),
        now: () => 1_700_000_000_000
      },
      THORCHAIN_NATIVE_NETWORK
    )

    const account = {
      chainId: THORCHAIN_NATIVE_NETWORK.chainId,
      networkId: THORCHAIN_NATIVE_NETWORK.networkId,
      accountId: 'thor-acc',
      address: thorAddress,
      derivationPath: "m/44'/931'/0'/0/0",
      publicKey: pubKeyHex,
      signingKey: {
        id: 'vault:test',
        kind: 'vault-profile' as const
      },
      metadata: {
        accountIndex: 0,
        addressIndex: 0
      }
    }

    // Balance is 5_000_000, fee is 2_000_000 -> sending 4_000_000 exceeds spendable balance
    await expect(
      adapter.previewSend({
        networkId: THORCHAIN_NATIVE_NETWORK.networkId,
        account,
        assetId: THORCHAIN_NATIVE_NETWORK.nativeAssetId,
        to: recipientAddress,
        amountAtomic: '4000000'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })

    // Sending 1_000_000 succeeds and selects highest observed sequence ('5') across skewed nodes
    endpointCalls = 0
    const preview = await adapter.previewSend({
      networkId: THORCHAIN_NATIVE_NETWORK.networkId,
      account,
      assetId: THORCHAIN_NATIVE_NETWORK.nativeAssetId,
      to: recipientAddress,
      amountAtomic: '1000000'
    })
    expect(preview.chainData.sequence).toBe('5')
    preview.signing.payload.fill(0)
  })
})
