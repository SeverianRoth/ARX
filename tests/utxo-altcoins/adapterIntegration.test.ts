import { BIP32Factory, type BIP32Interface } from 'bip32'
import { mnemonicToSeedSync } from 'bip39'
import { Transaction } from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'
import { describe, expect, it } from 'vitest'

import {
  BITCOIN_CASH_DEFINITION,
  chainModule as bitcoinCashModule
} from '../../src/main/chains/bitcoinCash/module'
import {
  DOGECOIN_DEFINITION,
  chainModule as dogecoinModule
} from '../../src/main/chains/dogecoin/module'
import {
  createChainAccountDeriver,
  type ChainAccountDerivationRequest,
  type ChainAdapterContext,
  type SigningKeyReference
} from '../../src/main/chains/foundation/adapter'
import {
  createPreparedTransactionSigner,
  PreparedTransactionStore
} from '../../src/main/chains/foundation/preparedTransaction'
import { createDeterministicFakeTransport } from '../../src/main/chains/foundation/testing/fakeTransport'
import { SensitiveBytes } from '../../src/main/chains/foundation/walletCore'
import {
  LITECOIN_DEFINITION,
  chainModule as litecoinModule
} from '../../src/main/chains/litecoin/module'
import {
  addressFromPublicKey,
  decodeUtxoAddress,
  scriptHashForElectrum
} from '../../src/main/chains/utxo/address'
import { createUtxoChainModule } from '../../src/main/chains/utxo/adapter'
import { loadHistoryItems } from '../../src/main/chains/utxo/dataSource'
import type {
  ElectrumCall,
  UtxoRpcClient
} from '../../src/main/chains/utxo/electrum'
import {
  decodeUtxoSigningRequest,
  signUtxoTransaction,
  transactionIdFromBytes
} from '../../src/main/chains/utxo/transaction'
import type {
  UtxoAddressType,
  UtxoChainDefinition,
  UtxoPublicAccount
} from '../../src/main/chains/utxo/types'
import { getUtxoProductNetwork } from '../../src/main/wallet/utxoProductNetworks'
import {
  electrumTlsRoutes,
  type ElectrumTestHandler
} from './helpers/electrumFake'

const bip32 = BIP32Factory(ecc)
const NOW = 1_900_000_000_000
const ENDPOINT = Object.freeze({
  host: 'electrum.example.invalid',
  port: 50_002
})
const FALLBACK_ENDPOINT = Object.freeze({
  host: 'fallback-electrum.example.invalid',
  port: 60_002
})
const PRIMARY_KEY = Object.freeze({
  id: 'never-funded-primary',
  kind: 'vault-profile'
} satisfies SigningKeyReference)
const SECONDARY_KEY = Object.freeze({
  id: 'never-funded-secondary',
  kind: 'vault-profile'
} satisfies SigningKeyReference)
const PUBLIC_BIP39_VECTOR =
  'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote'
const BCH_478559_HEADER =
  '00000020432d350741fbf28f2e1486eabe2c4e143bfe2241af6518010000000000000000abaa4bd8a48c1c6bc08ee39b66065e5e9484304cab8b56d5eed3e40b1ac996c899c480593547011822ca4ae8'

const DEFINITIONS: Readonly<Record<string, UtxoChainDefinition>> = {
  dogecoin: DOGECOIN_DEFINITION,
  litecoin: LITECOIN_DEFINITION,
  'bitcoin-cash': BITCOIN_CASH_DEFINITION
}

const DOGECOIN_BROADCAST_TEST_DEFINITION: UtxoChainDefinition = {
  ...DOGECOIN_DEFINITION,
  networks: {
    ...DOGECOIN_DEFINITION.networks,
    'dogecoin-mainnet': {
      ...DOGECOIN_DEFINITION.networks['dogecoin-mainnet'],
      broadcastEnabled: true
    }
  }
}
const dogecoinBroadcastTestModule = createUtxoChainModule(
  DOGECOIN_BROADCAST_TEST_DEFINITION
)

const roots = new Map<string, BIP32Interface>([
  [
    PRIMARY_KEY.id,
    bip32.fromSeed(mnemonicToSeedSync(PUBLIC_BIP39_VECTOR))
  ],
  [SECONDARY_KEY.id, bip32.fromSeed(Buffer.alloc(64, 0x42))]
])

function rootFor(keyId: string): BIP32Interface {
  const root = roots.get(keyId)
  if (!root) throw new Error('Unknown deterministic test key')
  return root
}

function addressTypeFrom(request: ChainAccountDerivationRequest): UtxoAddressType {
  const value = request.options?.addressType
  if (
    value !== 'legacy' &&
    value !== 'nested-segwit' &&
    value !== 'native-segwit'
  ) {
    throw new Error('Missing test address type')
  }
  return value
}

const deriver = createChainAccountDeriver({
  async derivePublicAccount(request) {
    const definition = DEFINITIONS[request.chainId]
    const network = definition?.networks[request.networkId]
    if (!definition || !network) throw new Error('Unknown test chain')
    const derived = rootFor(request.key.id).derivePath(request.derivationPath)
    const publicKey = Uint8Array.from(derived.publicKey)
    return {
      address: addressFromPublicKey(
        definition,
        network,
        publicKey,
        addressTypeFrom(request)
      ),
      publicKey,
      derivationPath: request.derivationPath
    }
  }
})

function context(
  transport: ChainAdapterContext['transport']
): ChainAdapterContext {
  return {
    transport,
    deriver,
    now: () => NOW
  }
}

function publicKeyFor(key: SigningKeyReference, path: string): Uint8Array {
  return Uint8Array.from(rootFor(key.id).derivePath(path).publicKey)
}

function privateKeyFor(key: SigningKeyReference, path: string): Uint8Array {
  const privateKey = rootFor(key.id).derivePath(path).privateKey
  if (!privateKey) throw new Error('Missing deterministic test private key')
  return Uint8Array.from(privateKey)
}

function deterministicPreparedSigner() {
  return createPreparedTransactionSigner({
    async signPrepared(transaction) {
      const encoded = await signUtxoTransaction(
        transaction.signing.payload,
        (derivationPath) =>
          new SensitiveBytes(
            privateKeyFor(transaction.signing.key, derivationPath)
          )
      )
      return {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: transaction.signing.signedFormat,
        encoded,
        transactionId: transactionIdFromBytes(encoded)
      }
    }
  })
}

function coinbaseTransaction(
  outputs: readonly { value: bigint; script: Uint8Array }[]
): Transaction {
  const transaction = new Transaction()
  transaction.version = 1
  transaction.addInput(
    Buffer.alloc(32),
    0xffff_ffff,
    0xffff_ffff,
    Buffer.from([0x01, 0x01])
  )
  for (const output of outputs) transaction.addOutput(output.script, output.value)
  return transaction
}

function spendTransaction(options: {
  previousTxid: string
  previousVout: number
  outputs: readonly { value: bigint; script: Uint8Array }[]
}): Transaction {
  const transaction = new Transaction()
  transaction.version = 1
  transaction.addInput(
    Buffer.from(options.previousTxid, 'hex').reverse(),
    options.previousVout,
    0xffff_ffff
  )
  for (const output of options.outputs) {
    transaction.addOutput(output.script, output.value)
  }
  return transaction
}

function featuresHandler(options: {
  genesisHash: string
  handler: ElectrumTestHandler
}): ElectrumTestHandler {
  return (call) => {
    if (call.method === 'server.features') {
      return { result: { genesis_hash: options.genesisHash } }
    }
    return options.handler(call)
  }
}

async function deriveAccount(options: {
  module: typeof dogecoinModule
  transport: ChainAdapterContext['transport']
  networkId: string
  key?: SigningKeyReference
  addressType?: UtxoAddressType
}): Promise<{
  adapter: Awaited<ReturnType<typeof options.module.create>>
  account: UtxoPublicAccount
}> {
  const adapter = await options.module.create(context(options.transport))
  const account = await adapter.derivePublicAccount({
    networkId: options.networkId,
    key: options.key ?? PRIMARY_KEY,
    accountIndex: 0,
    addressType: options.addressType
  })
  return { adapter, account }
}

describe('proxy-only UTXO adapter integration', () => {
  it.each([
    'dogecoin-mainnet',
    'litecoin-mainnet',
    'bitcoin-cash-mainnet'
  ] as const)(
    'orders %s mempool activity first and confirmations by height',
    async (networkId) => {
      const config = getUtxoProductNetwork(networkId)
      const network = config.definition.networks[networkId]
      const path = config.definition.derivationPath(
        networkId,
        config.addressType,
        0,
        0,
        0
      )
      const script = decodeUtxoAddress(
        config.definition,
        network,
        addressFromPublicKey(
          config.definition,
          network,
          publicKeyFor(PRIMARY_KEY, path),
          config.addressType
        )
      ).scriptPubKey
      const older = coinbaseTransaction([{ value: 100_000n, script }])
      const latest = coinbaseTransaction([{ value: 200_000n, script }])
      const pending = coinbaseTransaction([{ value: 300_000n, script }])
      const rawTransactions = new Map([
        [older.getId(), older.toHex()],
        [latest.getId(), latest.toHex()],
        [pending.getId(), pending.toHex()]
      ])
      const history = [
        { tx_hash: older.getId(), height: 100 },
        { tx_hash: pending.getId(), height: 0 },
        { tx_hash: latest.getId(), height: 200 }
      ]
      const respond = (call: ElectrumCall): unknown => {
        if (call.method === 'blockchain.scripthash.get_history') return history
        if (call.method === 'blockchain.transaction.get') {
          return rawTransactions.get(String(call.params[0]))
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
      const client: UtxoRpcClient = {
        async request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
          return respond({ method, params }) as T
        },
        async requestBatch<T>(calls: readonly ElectrumCall[]): Promise<T[]> {
          return calls.map((call) => respond(call) as T)
        }
      }

      const result = await loadHistoryItems({
        client,
        definition: config.definition,
        targets: [
          {
            scriptPubKey: script,
            addressType: config.addressType,
            derivationPath: path
          }
        ],
        assetId: config.adapterAssetId
      })

      expect(result.complete).toBe(true)
      expect(result.items.map((item) => item.transactionId)).toEqual([
        pending.getId(),
        latest.getId(),
        older.getId()
      ])
      expect(result.items.map((item) => item.status)).toEqual([
        'pending',
        'confirmed',
        'confirmed'
      ])
    }
  )

  it('fails over only after transport failure and restarts the read atomically', async () => {
    const network = DOGECOIN_DEFINITION.networks['dogecoin-mainnet']
    const handler = featuresHandler({
      genesisHash: network.genesisHash,
      handler(call) {
        if (
          call.method === 'blockchain.scripthash.get_history' ||
          call.method === 'blockchain.scripthash.listunspent'
        ) {
          return { result: [] }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: [
        {
          endpointClass: 'node',
          host: ENDPOINT.host,
          port: ENDPOINT.port,
          error: new Error('primary endpoint unavailable')
        },
        ...electrumTlsRoutes({
          count: 3,
          host: FALLBACK_ENDPOINT.host,
          port: FALLBACK_ENDPOINT.port,
          handler
        })
      ]
    })
    const { adapter, account } = await deriveAccount({
      module: dogecoinModule,
      transport: fake.transport,
      networkId: 'dogecoin-mainnet',
      addressType: 'legacy'
    })

    const snapshot = await adapter.refreshBalances({
      networkId: 'dogecoin-mainnet',
      account,
      endpoint: ENDPOINT,
      fallbackEndpoints: [FALLBACK_ENDPOINT]
    })

    expect(snapshot.balances[0].amountAtomic).toBe('0')
    expect(fake.requests.map((request) => request.target)).toEqual([
      `${ENDPOINT.host}:${ENDPOINT.port}`,
      `${FALLBACK_ENDPOINT.host}:${FALLBACK_ENDPOINT.port}`,
      `${FALLBACK_ENDPOINT.host}:${FALLBACK_ENDPOINT.port}`,
      `${FALLBACK_ENDPOINT.host}:${FALLBACK_ENDPOINT.port}`
    ])
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('fails closed on a primary chain-identity mismatch without trying a fallback', async () => {
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({
        count: 1,
        host: ENDPOINT.host,
        port: ENDPOINT.port,
        handler: () => ({ result: { genesis_hash: '0'.repeat(64) } })
      })
    })
    const { adapter, account } = await deriveAccount({
      module: dogecoinModule,
      transport: fake.transport,
      networkId: 'dogecoin-mainnet',
      addressType: 'legacy'
    })

    await expect(
      adapter.refreshBalances({
        networkId: 'dogecoin-mainnet',
        account,
        endpoint: ENDPOINT,
        fallbackEndpoints: [FALLBACK_ENDPOINT]
      })
    ).rejects.toMatchObject({ code: 'chain_mismatch' })
    expect(fake.requests).toEqual([
      {
        kind: 'tls',
        endpointClass: 'node',
        target: `${ENDPOINT.host}:${ENDPOINT.port}`
      }
    ])
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('preserves a DOGE UTXO above 2^53-1 without rounding', async () => {
    const path = "m/44'/3'/0'/0/0"
    const address = addressFromPublicKey(
      DOGECOIN_DEFINITION,
      DOGECOIN_DEFINITION.networks['dogecoin-mainnet'],
      publicKeyFor(PRIMARY_KEY, path),
      'legacy'
    )
    const script = decodeUtxoAddress(
      DOGECOIN_DEFINITION,
      DOGECOIN_DEFINITION.networks['dogecoin-mainnet'],
      address
    ).scriptPubKey
    const value = 9_007_199_254_740_993n
    const funding = coinbaseTransaction([{ value, script }])
    const sourceScriptHash = scriptHashForElectrum(script)
    const handler = featuresHandler({
      genesisHash:
        DOGECOIN_DEFINITION.networks['dogecoin-mainnet'].genesisHash,
      handler(call) {
        if (call.method === 'blockchain.scripthash.get_history') {
          return {
            result:
              String(call.params[0]) === sourceScriptHash
                ? [{ tx_hash: funding.getId(), height: 123 }]
                : []
          }
        }
        if (call.method === 'blockchain.scripthash.listunspent') {
          if (String(call.params[0]) !== sourceScriptHash) {
            return { result: [] }
          }
          return {
            resultJson: `[{"tx_hash":"${funding.getId()}","tx_pos":0,"value":${value},"height":123}]`
          }
        }
        if (call.method === 'blockchain.transaction.get') {
          return { result: funding.toHex() }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({ count: 5, handler })
    })
    const { adapter, account } = await deriveAccount({
      module: dogecoinModule,
      transport: fake.transport,
      networkId: 'dogecoin-mainnet',
      addressType: 'legacy'
    })

    const snapshot = await adapter.refreshBalances({
      networkId: 'dogecoin-mainnet',
      account,
      endpoint: ENDPOINT
    })

    expect(snapshot.balances[0].amountAtomic).toBe(value.toString())
    expect(snapshot.balances[0].metadata).toMatchObject({
      confirmedAtomic: value.toString(),
      spendableAtomic: value.toString(),
      tokenLockedAtomic: '0'
    })
    expect(fake.requests).toHaveLength(5)
    expect(fake.requests.every((request) => request.kind === 'tls')).toBe(true)
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('retries the identical signed DOGE transaction through a verified fallback', async () => {
    const path = "m/44'/3'/0'/0/0"
    const network = DOGECOIN_DEFINITION.networks['dogecoin-mainnet']
    const sourceAddress = addressFromPublicKey(
      DOGECOIN_DEFINITION,
      network,
      publicKeyFor(PRIMARY_KEY, path),
      'legacy'
    )
    const sourceScript = decodeUtxoAddress(
      DOGECOIN_DEFINITION,
      network,
      sourceAddress
    ).scriptPubKey
    const recipientPath = "m/44'/3'/0'/0/1"
    const recipient = addressFromPublicKey(
      DOGECOIN_DEFINITION,
      network,
      publicKeyFor(PRIMARY_KEY, recipientPath),
      'legacy'
    )
    const funding = coinbaseTransaction([
      { value: 500_000_000n, script: sourceScript }
    ])
    const sourceScriptHash = scriptHashForElectrum(sourceScript)
    const usedChangeScript = decodeUtxoAddress(
      DOGECOIN_DEFINITION,
      network,
      addressFromPublicKey(
        DOGECOIN_DEFINITION,
        network,
        publicKeyFor(PRIMARY_KEY, "m/44'/3'/0'/1/0"),
        'legacy'
      )
    ).scriptPubKey
    const usedChangeScriptHash = scriptHashForElectrum(usedChangeScript)
    const nextChangeScript = decodeUtxoAddress(
      DOGECOIN_DEFINITION,
      network,
      addressFromPublicKey(
        DOGECOIN_DEFINITION,
        network,
        publicKeyFor(PRIMARY_KEY, "m/44'/3'/0'/1/1"),
        'legacy'
      )
    ).scriptPubKey
    let broadcastHex = ''
    const handler = featuresHandler({
      genesisHash: network.genesisHash,
      handler(call) {
        if (call.method === 'blockchain.scripthash.get_history') {
          const requestedScriptHash = String(call.params[0])
          return {
            result:
              requestedScriptHash === sourceScriptHash
                ? [{ tx_hash: funding.getId(), height: 123 }]
                : requestedScriptHash === usedChangeScriptHash
                ? [{ tx_hash: 'a'.repeat(64), height: 100 }]
                : []
          }
        }
        if (call.method === 'blockchain.scripthash.listunspent') {
          if (String(call.params[0]) !== sourceScriptHash) {
            return { result: [] }
          }
          return {
            result: [
              {
                tx_hash: funding.getId(),
                tx_pos: 0,
                value: 500_000_000,
                height: 123
              }
            ]
          }
        }
        if (call.method === 'blockchain.transaction.get') {
          return { result: funding.toHex() }
        }
        if (call.method === 'blockchain.transaction.broadcast') {
          broadcastHex = String(call.params[0])
          return { result: Transaction.fromHex(broadcastHex).getId() }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: [
        ...electrumTlsRoutes({ count: 6, handler }),
        {
          endpointClass: 'node',
          host: ENDPOINT.host,
          port: ENDPOINT.port,
          error: new Error('primary endpoint unavailable during broadcast')
        },
        ...electrumTlsRoutes({
          count: 2,
          host: FALLBACK_ENDPOINT.host,
          port: FALLBACK_ENDPOINT.port,
          handler
        })
      ]
    })
    const { adapter, account } = await deriveAccount({
      module: dogecoinBroadcastTestModule,
      transport: fake.transport,
      networkId: 'dogecoin-mainnet',
      addressType: 'legacy'
    })
    const prepared = await adapter.previewSend({
      networkId: 'dogecoin-mainnet',
      account,
      assetId: 'doge',
      to: recipient,
      amountAtomic: '100000000',
      endpoint: ENDPOINT,
      fallbackEndpoints: [FALLBACK_ENDPOINT],
      feeRateAtomicPerVbyte: '1000'
    })
    expect(prepared.intent).toMatchObject({
      from: sourceAddress,
      to: recipient,
      amountAtomic: '100000000'
    })
    expect(prepared.signing.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/u)
    expect(prepared.chainData.fallbackEndpoints).toEqual([
      {
        host: FALLBACK_ENDPOINT.host,
        port: FALLBACK_ENDPOINT.port
      }
    ])
    const signingRequest = decodeUtxoSigningRequest(prepared.signing.payload)
    expect(
      signingRequest.outputs.some(
        (output) =>
          output.scriptPubKeyHex === Buffer.from(nextChangeScript).toString('hex')
      )
    ).toBe(true)
    expect(Buffer.from(prepared.signing.payload).toString('utf8')).not.toContain(
      Buffer.from(
        privateKeyFor(PRIMARY_KEY, path)
      ).toString('hex')
    )

    const store = new PreparedTransactionStore(() => NOW)
    const preview = store.add(prepared)
    const signer = deterministicPreparedSigner()
    const result = await store.confirm(preview.id, signer, (verified) =>
      adapter.broadcastPrepared(verified)
    )

    expect(result.transactionId).toBe(
      Transaction.fromHex(broadcastHex).getId()
    )
    expect(result.endpointClass).toBe('broadcast')
    expect(broadcastHex).toMatch(/^[0-9a-f]+$/u)
    await expect(
      store.confirm(preview.id, signer, (verified) =>
        adapter.broadcastPrepared(verified)
      )
    ).rejects.toMatchObject({ code: 'preview_already_used' })
    expect(fake.requests).toHaveLength(9)
    expect(fake.requests.slice(-3).map((request) => request.target)).toEqual([
      `${ENDPOINT.host}:${ENDPOINT.port}`,
      `${FALLBACK_ENDPOINT.host}:${FALLBACK_ENDPOINT.port}`,
      `${FALLBACK_ENDPOINT.host}:${FALLBACK_ENDPOINT.port}`
    ])
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('normalizes an Electrum spent-input rejection to stale state', async () => {
    const network = DOGECOIN_DEFINITION.networks['dogecoin-mainnet']
    const sourcePath = "m/44'/3'/0'/0/0"
    const recipientPath = "m/44'/3'/0'/0/1"
    const sourceAddress = addressFromPublicKey(
      DOGECOIN_DEFINITION,
      network,
      publicKeyFor(PRIMARY_KEY, sourcePath),
      'legacy'
    )
    const sourceScript = decodeUtxoAddress(
      DOGECOIN_DEFINITION,
      network,
      sourceAddress
    ).scriptPubKey
    const recipient = addressFromPublicKey(
      DOGECOIN_DEFINITION,
      network,
      publicKeyFor(PRIMARY_KEY, recipientPath),
      'legacy'
    )
    const funding = coinbaseTransaction([
      { value: 500_000_000n, script: sourceScript }
    ])
    const sourceScriptHash = scriptHashForElectrum(sourceScript)
    const handler = featuresHandler({
      genesisHash: network.genesisHash,
      handler(call) {
        if (call.method === 'blockchain.scripthash.get_history') {
          return {
            result:
              String(call.params[0]) === sourceScriptHash
                ? [{ tx_hash: funding.getId(), height: 123 }]
                : []
          }
        }
        if (call.method === 'blockchain.scripthash.listunspent') {
          if (String(call.params[0]) !== sourceScriptHash) {
            return { result: [] }
          }
          return {
            result: [
              {
                tx_hash: funding.getId(),
                tx_pos: 0,
                value: 500_000_000,
                height: 123
              }
            ]
          }
        }
        if (call.method === 'blockchain.transaction.get') {
          return { result: funding.toHex() }
        }
        if (call.method === 'blockchain.transaction.broadcast') {
          return {
            error: {
              code: -26,
              message: 'bad-txns-inputs-missingorspent'
            }
          }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({ count: 7, handler })
    })
    const { adapter, account } = await deriveAccount({
      module: dogecoinBroadcastTestModule,
      transport: fake.transport,
      networkId: 'dogecoin-mainnet',
      addressType: 'legacy'
    })
    const prepared = await adapter.previewSend({
      networkId: 'dogecoin-mainnet',
      account,
      assetId: 'doge',
      to: recipient,
      amountAtomic: '100000000',
      endpoint: ENDPOINT,
      feeRateAtomicPerVbyte: '1000'
    })
    const store = new PreparedTransactionStore(() => NOW)
    const preview = store.add(prepared)

    await expect(
      store.confirm(preview.id, deterministicPreparedSigner(), (verified) =>
        adapter.broadcastPrepared(verified)
      )
    ).rejects.toMatchObject({ code: 'stale_state' })
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('classifies an LTC fee-paying same-account transaction as self', async () => {
    const network = LITECOIN_DEFINITION.networks['litecoin-mainnet']
    const path = "m/84'/2'/0'/0/0"
    const address = addressFromPublicKey(
      LITECOIN_DEFINITION,
      network,
      publicKeyFor(PRIMARY_KEY, path),
      'native-segwit'
    )
    const script = decodeUtxoAddress(
      LITECOIN_DEFINITION,
      network,
      address
    ).scriptPubKey
    const funding = coinbaseTransaction([{ value: 100_000n, script }])
    const self = spendTransaction({
      previousTxid: funding.getId(),
      previousVout: 0,
      outputs: [{ value: 99_000n, script }]
    })
    const transactions = new Map([
      [funding.getId(), funding.toHex()],
      [self.getId(), self.toHex()]
    ])
    const sourceScriptHash = scriptHashForElectrum(script)
    const handler = featuresHandler({
      genesisHash: network.genesisHash,
      handler(call) {
        if (call.method === 'blockchain.scripthash.get_history') {
          return {
            result:
              String(call.params[0]) === sourceScriptHash
                ? [{ tx_hash: self.getId(), height: 456 }]
                : []
          }
        }
        if (call.method === 'blockchain.transaction.get') {
          return { result: transactions.get(String(call.params[0])) }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({ count: 5, handler })
    })
    const { adapter, account } = await deriveAccount({
      module: litecoinModule,
      transport: fake.transport,
      networkId: 'litecoin-mainnet',
      addressType: 'native-segwit'
    })

    const history = await adapter.refreshHistory({
      networkId: 'litecoin-mainnet',
      account,
      endpoint: ENDPOINT
    })

    expect(history.items).toHaveLength(1)
    expect(history.items[0]).toMatchObject({
      transactionId: self.getId(),
      direction: 'self',
      amountAtomic: '1000',
      status: 'confirmed'
    })
    expect(history.items[0].metadata).toMatchObject({
      receivedAtomic: '99000',
      spentAtomic: '100000',
      feeAtomic: '1000'
    })
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('rejects an Electrum history transaction unrelated to the account', async () => {
    const network = LITECOIN_DEFINITION.networks['litecoin-mainnet']
    const foreignScript = Buffer.from(
      '76a914111111111111111111111111111111111111111188ac',
      'hex'
    )
    const foreign = coinbaseTransaction([
      { value: 100_000n, script: foreignScript }
    ])
    const accountScriptHash = scriptHashForElectrum(
      decodeUtxoAddress(
        LITECOIN_DEFINITION,
        network,
        addressFromPublicKey(
          LITECOIN_DEFINITION,
          network,
          publicKeyFor(PRIMARY_KEY, "m/84'/2'/0'/0/0"),
          'native-segwit'
        )
      ).scriptPubKey
    )
    const handler = featuresHandler({
      genesisHash: network.genesisHash,
      handler(call) {
        if (call.method === 'blockchain.scripthash.get_history') {
          return {
            result:
              String(call.params[0]) === accountScriptHash
                ? [{ tx_hash: foreign.getId(), height: 456 }]
                : []
          }
        }
        if (call.method === 'blockchain.transaction.get') {
          return { result: foreign.toHex() }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({ count: 4, handler })
    })
    const { adapter, account } = await deriveAccount({
      module: litecoinModule,
      transport: fake.transport,
      networkId: 'litecoin-mainnet',
      addressType: 'native-segwit'
    })

    await expect(
      adapter.refreshHistory({
        networkId: 'litecoin-mainnet',
        account,
        endpoint: ENDPOINT
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('sweeps LTC legacy, nested, and native inputs in one prepared request', async () => {
    const network = LITECOIN_DEFINITION.networks['litecoin-mainnet']
    const sourceTypes = network.supportedAddressTypes
    const sourceScripts = sourceTypes.map((addressType) => {
      const path = LITECOIN_DEFINITION.derivationPath(
        network.id,
        addressType,
        0,
        0,
        0
      )
      return {
        addressType,
        path,
        script: decodeUtxoAddress(
          LITECOIN_DEFINITION,
          network,
          addressFromPublicKey(
            LITECOIN_DEFINITION,
            network,
            publicKeyFor(PRIMARY_KEY, path),
            addressType
          )
        ).scriptPubKey
      }
    })
    const funding = coinbaseTransaction(
      sourceScripts.map((source, index) => ({
        value: BigInt((index + 1) * 100_000),
        script: source.script
      }))
    )
    const unspentByHash = new Map(
      sourceScripts.map((source, index) => [
        scriptHashForElectrum(source.script),
        [
          {
            tx_hash: funding.getId(),
            tx_pos: index,
            value: (index + 1) * 100_000,
            height: 789
          }
        ]
      ])
    )
    const handler = featuresHandler({
      genesisHash: network.genesisHash,
      handler(call) {
        if (call.method === 'blockchain.scripthash.get_history') {
          return {
            result: unspentByHash.has(String(call.params[0]))
              ? [{ tx_hash: funding.getId(), height: 789 }]
              : []
          }
        }
        if (call.method === 'blockchain.scripthash.listunspent') {
          return { result: unspentByHash.get(String(call.params[0])) ?? [] }
        }
        if (call.method === 'blockchain.transaction.get') {
          return { result: funding.toHex() }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({ count: 4, handler })
    })
    const { adapter, account: destinationAccount } = await deriveAccount({
      module: litecoinModule,
      transport: fake.transport,
      networkId: 'litecoin-mainnet',
      key: SECONDARY_KEY,
      addressType: 'native-segwit'
    })

    const prepared = await adapter.previewSweep({
      networkId: 'litecoin-mainnet',
      destinationAccount,
      sourceKey: PRIMARY_KEY,
      assetId: 'ltc',
      endpoint: ENDPOINT,
      sourceAddressTypes: sourceTypes,
      feeRateAtomicPerVbyte: '2',
      rbf: true
    })
    const request = decodeUtxoSigningRequest(prepared.signing.payload)
    const unsigned = Transaction.fromHex(request.unsignedTransactionHex)

    expect(request.inputs.map((input) => input.addressType).sort()).toEqual(
      [...sourceTypes].sort()
    )
    expect(request.inputs.map((input) => input.derivationPath).sort()).toEqual(
      sourceScripts.map((source) => source.path).sort()
    )
    expect(unsigned.ins.every((input) => input.sequence === 0xffff_fffd)).toBe(
      true
    )
    expect(prepared.chainData).toMatchObject({
      selectedInputCount: 3,
      sendMax: true,
      rbf: true
    })
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('reports but never selects BCH CashTokens UTXOs', async () => {
    const network =
      BITCOIN_CASH_DEFINITION.networks['bitcoin-cash-mainnet']
    const path = "m/44'/145'/0'/0/0"
    const address = addressFromPublicKey(
      BITCOIN_CASH_DEFINITION,
      network,
      publicKeyFor(PRIMARY_KEY, path),
      'legacy'
    )
    const script = decodeUtxoAddress(
      BITCOIN_CASH_DEFINITION,
      network,
      address
    ).scriptPubKey
    const tokenScript = Buffer.concat([
      Buffer.from([0xef]),
      Buffer.alloc(32, 0x11),
      Buffer.from([0x10, 0x01]),
      script
    ])
    const funding = coinbaseTransaction([
      { value: 100_000n, script },
      { value: 200_000n, script: tokenScript }
    ])
    const sourceScriptHash = scriptHashForElectrum(script)
    const handler = featuresHandler({
      genesisHash: network.genesisHash,
      handler(call) {
        if (call.method === 'blockchain.block.header') {
          return { result: BCH_478559_HEADER }
        }
        if (call.method === 'blockchain.scripthash.get_history') {
          return {
            result:
              String(call.params[0]) === sourceScriptHash
                ? [{ tx_hash: funding.getId(), height: 321 }]
                : []
          }
        }
        if (call.method === 'blockchain.scripthash.listunspent') {
          if (String(call.params[0]) !== sourceScriptHash) {
            return { result: [] }
          }
          return {
            result: [
              {
                tx_hash: funding.getId(),
                tx_pos: 0,
                value: 100_000,
                height: 321
              },
              {
                tx_hash: funding.getId(),
                tx_pos: 1,
                value: 200_000,
                height: 321
              }
            ]
          }
        }
        if (call.method === 'blockchain.transaction.get') {
          return { result: funding.toHex() }
        }
        throw new Error(`Unexpected method ${call.method}`)
      }
    })
    const fake = createDeterministicFakeTransport({
      tls: electrumTlsRoutes({ count: 12, handler })
    })
    const { adapter, account } = await deriveAccount({
      module: bitcoinCashModule,
      transport: fake.transport,
      networkId: 'bitcoin-cash-mainnet',
      addressType: 'legacy'
    })

    const balance = await adapter.refreshBalances({
      networkId: 'bitcoin-cash-mainnet',
      account,
      endpoint: ENDPOINT
    })
    expect(balance.balances[0]).toMatchObject({
      amountAtomic: '300000',
      metadata: {
        spendableAtomic: '100000',
        tokenLockedAtomic: '200000'
      }
    })

    const prepared = await adapter.previewSend({
      networkId: 'bitcoin-cash-mainnet',
      account,
      assetId: 'bch',
      to: address,
      amountAtomic: '50000',
      endpoint: ENDPOINT,
      feeRateAtomicPerVbyte: '1'
    })
    const request = decodeUtxoSigningRequest(prepared.signing.payload)
    expect(request.inputs).toHaveLength(1)
    expect(request.inputs[0].vout).toBe(0)
    expect(prepared.intent.warnings.join(' ')).toContain(
      'excluded and cannot be burned'
    )
    expect(prepared.chainData.tokenSafety).toBe(
      'cash-tokens-excluded-fail-closed'
    )
    expect(() => fake.assertExhausted()).not.toThrow()
  })

  it('re-derives opaque key ownership before returning a receive address', async () => {
    const fake = createDeterministicFakeTransport()
    const { adapter, account } = await deriveAccount({
      module: litecoinModule,
      transport: fake.transport,
      networkId: 'litecoin-mainnet',
      addressType: 'native-segwit'
    })
    const receive = await adapter.getReceiveAddress({
      networkId: 'litecoin-mainnet',
      account,
      addressIndex: 7
    })
    expect(receive.derivationPath).toBe("m/84'/2'/0'/0/7")
    expect(receive.address).toMatch(/^ltc1q/u)

    await expect(
      adapter.getReceiveAddress({
        networkId: 'litecoin-mainnet',
        account: {
          ...account,
          signingKey: SECONDARY_KEY
        },
        addressIndex: 8
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    expect(fake.requests).toHaveLength(0)
  })
})
