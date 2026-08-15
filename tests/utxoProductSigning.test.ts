import { mnemonicToSeedSync } from 'bip39'
import { ECPairFactory } from 'ecpair'
import * as ecc from 'tiny-secp256k1'
import { describe, expect, it } from 'vitest'

import { createPreparedTransaction } from '../src/main/chains/foundation/preparedTransaction'
import { decodeUtxoAddress } from '../src/main/chains/utxo/address'
import {
  buildUnsignedUtxoTransaction,
  createUtxoSigningRequest,
  encodeUtxoSigningRequest,
  verifySignedUtxoTransaction
} from '../src/main/chains/utxo/transaction'
import type { HydratedUtxo } from '../src/main/chains/utxo/types'
import type { NetworkTransport } from '../src/main/network/transport'
import { derivePublicProfile } from '../src/main/wallet/derivation'
import { createWalletChainRegistry } from '../src/main/wallet/chainRuntimeRegistry'
import { PortfolioService } from '../src/main/wallet/portfolio'
import { SessionSigningKeyStore } from '../src/main/wallet/signingKeyStore'
import { TransactionService } from '../src/main/wallet/transactions'
import {
  getUtxoProductNetwork,
  UTXO_PRODUCT_NETWORKS
} from '../src/main/wallet/utxoProductNetworks'
import type { UtxoProductNetworkId } from '../src/shared/wallet'

const PUBLIC_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
const ECPair = ECPairFactory(ecc)

describe('opaque active-vault UTXO signing boundary', () => {
  it.each(Object.keys(UTXO_PRODUCT_NETWORKS) as UtxoProductNetworkId[])(
    'derives a deterministic, network-correct %s account without exposing a private key',
    async (networkId) => {
      const config = getUtxoProductNetwork(networkId)
      const store = new SessionSigningKeyStore()
      const reference = store.addUtxoVault({
        networkId,
        seed: mnemonicToSeedSync(PUBLIC_MNEMONIC),
        accountIndex: 0
      })
      try {
        const derivationPath = config.definition.derivationPath(
          networkId,
          config.addressType,
          0,
          0,
          0
        )
        const first = await store.derivePublicAccount({
          chainId: config.chainId,
          networkId,
          engine: 'chain-native',
          key: reference,
          derivationPath,
          coinType: config.definition.coinType,
          options: { addressType: config.addressType }
        })
        const second = await store.derivePublicAccount({
          chainId: config.chainId,
          networkId,
          engine: 'chain-native',
          key: reference,
          derivationPath,
          coinType: config.definition.coinType,
          options: { addressType: config.addressType }
        })
        expect(second).toEqual(first)
        expect(first.publicKey).toHaveLength(33)
        expect(
          decodeUtxoAddress(
            config.definition,
            config.definition.networks[networkId],
            first.address
          ).normalizedAddress
        ).toBe(first.address)
        expect(JSON.stringify(reference)).not.toContain(PUBLIC_MNEMONIC)
      } finally {
        store.disposeAll()
      }
    }
  )

  it.each([
    'dogecoin-mainnet',
    'litecoin-mainnet',
    'bitcoin-cash-mainnet'
  ] as const)(
    'signs and independently verifies a never-funded %s transaction',
    async (networkId) => {
      const config = getUtxoProductNetwork(networkId)
      const store = new SessionSigningKeyStore()
      const reference = store.addUtxoVault({
        networkId,
        seed: mnemonicToSeedSync(PUBLIC_MNEMONIC),
        accountIndex: 0
      })
      try {
        const derive = async (addressIndex: number) => {
          const derivationPath = config.definition.derivationPath(
            networkId,
            config.addressType,
            0,
            0,
            addressIndex
          )
          const account = await store.derivePublicAccount({
            chainId: config.chainId,
            networkId,
            engine: 'chain-native',
            key: reference,
            derivationPath,
            coinType: config.definition.coinType,
            options: { addressType: config.addressType }
          })
          return { account, derivationPath }
        }
        const source = await derive(0)
        const destination = await derive(1)
        const sourceScript = decodeUtxoAddress(
          config.definition,
          config.definition.networks[networkId],
          source.account.address
        ).scriptPubKey
        const destinationScript = decodeUtxoAddress(
          config.definition,
          config.definition.networks[networkId],
          destination.account.address
        ).scriptPubKey
        const input: HydratedUtxo = {
          txid: '42'.repeat(32),
          vout: 1,
          value: 100_000_000n,
          scriptPubKey: sourceScript,
          height: 1,
          addressType: config.addressType,
          derivationPath: source.derivationPath,
          tokenStatus: 'none'
        }
        const unsigned = buildUnsignedUtxoTransaction({
          transactionVersion: config.definition.transactionVersion,
          inputs: [input],
          outputs: [{ value: 90_000_000n, scriptPubKey: destinationScript }],
          sequence: 0xffff_ffff
        })
        const payload = encodeUtxoSigningRequest(
          createUtxoSigningRequest({
            chainId: config.chainId,
            networkId,
            transaction: unsigned,
            sighashMode: config.definition.sighashMode,
            inputs: [input],
            sighashType: config.definition.sighashType
          })
        )
        const prepared = createPreparedTransaction({
          chainId: config.chainId,
          networkId,
          operation: 'send',
          createdAtMs: 1_900_000_000_000,
          expiresAtMs: 1_900_000_060_000,
          intent: {
            from: source.account.address,
            to: destination.account.address,
            assetId: config.adapterAssetId,
            amountAtomic: '90000000',
            fee: {
              assetId: config.adapterAssetId,
              amountAtomic: '10000000',
              maximum: false
            },
            warnings: []
          },
          signing: {
            engine: 'chain-native',
            format: 'arx-utxo-signing-request-v1',
            signedFormat: `raw-${config.chainId}-transaction-v1`,
            key: reference,
            payload
          },
          chainData: {}
        })
        const signed = await store.signPrepared(prepared)
        expect(
          verifySignedUtxoTransaction(payload, signed.encoded)
        ).toBe(signed.transactionId)
      } finally {
        store.disposeAll()
      }
    }
  )

  it.each([
    'dogecoin-mainnet',
    'litecoin-mainnet',
    'bitcoin-cash-mainnet'
  ] as const)(
    'imports, path-binds, signs, and independently verifies a %s WIF',
    async (networkId) => {
      const config = getUtxoProductNetwork(networkId)
      const privateKey = Buffer.from('31'.repeat(32), 'hex')
      const pair = ECPair.fromPrivateKey(privateKey, {
        compressed: true,
        network: config.definition.networks[networkId].bitcoinJs
      })
      const wif = pair.toWIF()
      pair.privateKey?.fill(0)
      privateKey.fill(0)
      const store = new SessionSigningKeyStore()
      const reference = store.addUtxoImported(networkId, wif)
      try {
        const derivationPath = config.definition.derivationPath(
          networkId,
          config.addressType,
          0,
          0,
          0
        )
        const source = await store.derivePublicAccount({
          chainId: config.chainId,
          networkId,
          engine: 'chain-native',
          key: reference,
          derivationPath,
          coinType: config.definition.coinType,
          options: { addressType: config.addressType }
        })
        const sourceScript = decodeUtxoAddress(
          config.definition,
          config.definition.networks[networkId],
          source.address
        ).scriptPubKey
        const input: HydratedUtxo = {
          txid: '84'.repeat(32),
          vout: 0,
          value: 100_000_000n,
          scriptPubKey: sourceScript,
          height: 1,
          addressType: config.addressType,
          derivationPath,
          tokenStatus: 'none'
        }
        const unsigned = buildUnsignedUtxoTransaction({
          transactionVersion: config.definition.transactionVersion,
          inputs: [input],
          outputs: [{ value: 90_000_000n, scriptPubKey: sourceScript }],
          sequence: 0xffff_ffff
        })
        const payload = encodeUtxoSigningRequest(
          createUtxoSigningRequest({
            chainId: config.chainId,
            networkId,
            transaction: unsigned,
            sighashMode: config.definition.sighashMode,
            inputs: [input],
            sighashType: config.definition.sighashType
          })
        )
        const prepared = createPreparedTransaction({
          chainId: config.chainId,
          networkId,
          operation: 'sweep',
          createdAtMs: 1_900_000_000_000,
          expiresAtMs: 1_900_000_060_000,
          intent: {
            from: source.address,
            to: source.address,
            assetId: config.adapterAssetId,
            amountAtomic: '90000000',
            fee: {
              assetId: config.adapterAssetId,
              amountAtomic: '10000000',
              maximum: false
            },
            warnings: []
          },
          signing: {
            engine: 'chain-native',
            format: 'arx-utxo-signing-request-v1',
            signedFormat: `raw-${config.chainId}-transaction-v1`,
            key: reference,
            payload
          },
          chainData: {}
        })
        const signed = await store.signPrepared(prepared)
        expect(verifySignedUtxoTransaction(payload, signed.encoded)).toBe(
          signed.transactionId
        )
      } finally {
        store.disposeAll()
      }
    }
  )

  it('rejects a child path from another account before derivation', async () => {
    const store = new SessionSigningKeyStore()
    const networkId = 'litecoin-mainnet'
    const config = getUtxoProductNetwork(networkId)
    const reference = store.addUtxoVault({
      networkId,
      seed: mnemonicToSeedSync(PUBLIC_MNEMONIC),
      accountIndex: 0
    })
    try {
      await expect(
        store.derivePublicAccount({
          chainId: config.chainId,
          networkId,
          engine: 'chain-native',
          key: reference,
          derivationPath: "m/84'/2'/1'/0/0",
          coinType: config.definition.coinType,
          options: { addressType: 'native-segwit' }
        })
      ).rejects.toMatchObject({ code: 'verification_failed' })
    } finally {
      store.disposeAll()
    }
  })

  it('shares an opaque active-vault account across receive and live-data services', async () => {
    const config = getUtxoProductNetwork('dogecoin-mainnet')
    const esploraUrl = 'https://dogecoin.example.invalid'
    const requestedUrls: string[] = []
    let tlsCalls = 0
    const transport: NetworkTransport = {
      async fetch(input) {
        const url = new URL(input)
        requestedUrls.push(url.toString())
        if (url.pathname === '/block-height/0') {
          return new Response(
            config.definition.networks[config.networkId].genesisHash
          )
        }
        if (
          /^\/scripthash\/[0-9a-f]{64}\/txs$/u.test(url.pathname) ||
          /^\/scripthash\/[0-9a-f]{64}\/utxo$/u.test(url.pathname)
        ) {
          return new Response('[]', {
            headers: { 'content-type': 'application/json' }
          })
        }
        throw new Error(`Unexpected product Esplora path ${url.pathname}`)
      },
      async getEthersUrl() {
        throw new Error('Ethers transport is outside this test')
      },
      async connectTls() {
        tlsCalls += 1
        throw new Error('Dogecoin mainnet must not attempt Electrum TLS')
      }
    }
    const service = new TransactionService(transport)
    const portfolio = new PortfolioService(
      transport,
      undefined,
      service.accountDeriver
    )
    const registry = await createWalletChainRegistry(
      transport,
      service.accountDeriver
    )
    const seed = mnemonicToSeedSync(PUBLIC_MNEMONIC)
    const profileSeed = Buffer.from(seed)
    const profile = derivePublicProfile(profileSeed)
    profileSeed.fill(0)
    const lease = await service.acquireUtxoProductAccountLease(
      profile,
      seed,
      config.networkId
    )
    try {
      await service.initialize()
      await portfolio.initialize()
      const receive = await portfolio.getReceiveAddress(
        profile,
        config.networkId,
        lease.account
      )
      expect(receive.address).toBe(lease.account.address)

      const adapter = await registry.getAdapter(config.chainId)
      const endpoint = { esploraUrl }
      await expect(
        adapter.refreshBalances({
          networkId: config.networkId,
          account: lease.account,
          assets: [config.adapterAssetId],
          ...endpoint
        })
      ).resolves.toMatchObject({
        balances: [{ assetId: 'doge', amountAtomic: '0' }]
      })
      await expect(
        adapter.refreshHistory({
          networkId: config.networkId,
          account: lease.account,
          assets: [config.adapterAssetId],
          ...endpoint
        })
      ).resolves.toMatchObject({ items: [], complete: true })

      expect(tlsCalls).toBe(0)
      expect(requestedUrls.length).toBeGreaterThan(40)
      expect(
        requestedUrls.every((url) => url.startsWith(`${esploraUrl}/`))
      ).toBe(true)
    } finally {
      service.releaseUtxoProductAccountLease(lease)
      service.dispose()
      portfolio.dispose()
      registry.dispose()
    }
  })
})
