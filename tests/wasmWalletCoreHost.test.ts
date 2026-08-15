import { createHash } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { entropyToMnemonic, wordlists } from 'bip39'
import { networks } from 'bitcoinjs-lib'

import {
  PinnedWalletCoreBridge,
  SensitiveBytes
} from '../src/main/chains/foundation/walletCore'
import {
  verifyPinnedWalletCorePackage,
  WasmWalletCoreHost
} from '../src/main/chains/foundation/wasmWalletCoreHost'
import {
  decodeTronAddress,
  tronAddressFromPublicKey
} from '../src/main/chains/tron/address'
import {
  createPreparedTransaction,
  verifySignedPreparedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import { verifySignedTronTransaction } from '../src/main/chains/tron/codec'
import { parseTronJson } from '../src/main/chains/tron/json'
import {
  decodeWalletCoreTronSigningOutput,
  encodeWalletCoreTronSigningInput,
  TRON_PREPARED_FORMAT,
  TRON_SIGNED_FORMAT
} from '../src/main/chains/tron/walletCoreCodec'
import {
  TRON_SOURCE,
  TRON_TRANSACTION_RECIPIENT,
  TRX_SIGNATURE,
  TRX_RAW_DATA_HEX,
  TRX_TRANSACTION_ID,
  signedTrxTransaction,
  unsignedTrxTransaction
} from './chains/tron/fixtures'
import {
  deriveBtcAddressFromXpub,
  deriveBtcPublicKeyFromXpub,
  deriveBtcPublicAccount,
  deriveEvmAddress,
  derivePublicProfile,
  deriveSolanaKeypair,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { SessionSigningKeyStore } from '../src/main/wallet/signingKeyStore'
import { TransactionService } from '../src/main/wallet/transactions'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type { NetworkTransport } from '../src/main/network/transport'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import {
  BTC_ADDRESS_TYPES,
  BTC_ADDRESS_TYPE_NETWORK_IDS
} from '../src/shared/wallet'

const TEST_ENTROPY = Buffer.alloc(16)

describe('pinned Wallet Core WASM host', () => {
  let bridge: PinnedWalletCoreBridge

  beforeAll(async () => {
    bridge = new PinnedWalletCoreBridge(new WasmWalletCoreHost())
    await bridge.initialize()
  })

  afterAll(async () => {
    await bridge.dispose()
  })

  async function derive(
    coinType: number,
    derivationPath: string
  ): Promise<Awaited<ReturnType<PinnedWalletCoreBridge['derivePublicAccount']>>> {
    const entropy = new SensitiveBytes(TEST_ENTROPY)
    try {
      return await bridge.derivePublicAccount({
        coinType,
        derivationPath,
        entropy
      })
    } finally {
      entropy.dispose()
    }
  }

  it('loads only the exact audited npm package assets', async () => {
    await expect(verifyPinnedWalletCorePackage()).resolves.toBeUndefined()
  })

  it('matches ARX Bitcoin, EVM, and Solana derivation from the same entropy', async () => {
    const mnemonic = entropyToMnemonic(TEST_ENTROPY, wordlists.english)
    const seed = mnemonicToSeed(mnemonic)
    try {
      const bitcoin = await derive(0, "m/84'/0'/0'/0/0")
      const bitcoinAccount = deriveBtcPublicAccount(
        seed,
        'nativeSegwit'
      )
      expect(bitcoin.address).toBe(
        deriveBtcAddressFromXpub(bitcoinAccount)
      )

      const purposes = {
        taproot: 86,
        nativeSegwit: 84,
        nestedSegwit: 49,
        legacy: 44
      } as const
      for (const addressType of BTC_ADDRESS_TYPES) {
        const path = `m/${purposes[addressType]}'/0'/0'/0/0`
        const walletCore = await derive(0, path)
        const bitcoinAccount = deriveBtcPublicAccount(
          seed,
          addressType,
          0,
          networks.bitcoin,
          0
        )
        expect(
          walletCore.publicKey,
          BTC_ADDRESS_TYPE_NETWORK_IDS[addressType]
        ).toEqual(
          deriveBtcPublicKeyFromXpub(
            bitcoinAccount,
            0,
            0,
            networks.bitcoin
          )
        )
      }

      const evm = await derive(60, "m/44'/60'/0'/0/0")
      expect(evm.address).toBe(deriveEvmAddress(seed))

      const solana = await derive(501, "m/44'/501'/0'/0'")
      const solanaPair = deriveSolanaKeypair(seed)
      try {
        expect(solana.address).toBe(solanaPair.publicKey.toBase58())
        expect(solana.publicKey).toEqual(solanaPair.publicKey.toBytes())
      } finally {
        solanaPair.secretKey.fill(0)
      }
    } finally {
      seed.fill(0)
    }
  })

  it('executes the official deterministic TRON signing vector', async () => {
    const privateKey = Buffer.from(
      '2d8f68944bdbfbc0769542fba8fc2d2a3de67393334471624364c7006da2aa54',
      'hex'
    )
    const encodedInput = encodeWalletCoreTronSigningInput(
      JSON.stringify(unsignedTrxTransaction()),
      privateKey
    )
    privateKey.fill(0)
    const signingInput = new SensitiveBytes(encodedInput)
    encodedInput.fill(0)
    try {
      const output = decodeWalletCoreTronSigningOutput(
        await bridge.sign({ coinType: 195, signingInput })
      )
      expect(Buffer.from(output.transactionId).toString('hex')).toBe(
        TRX_TRANSACTION_ID
      )
      expect(Buffer.from(output.signature).toString('hex')).toBe(TRX_SIGNATURE)
      expect(JSON.parse(output.json)).toEqual(signedTrxTransaction())
    } finally {
      signingInput.dispose()
    }
  })

  it('resolves entropy only through an exact opaque coin/path binding', async () => {
    const store = new SessionSigningKeyStore(bridge)
    const callerEntropy = Buffer.from(TEST_ENTROPY)
    const key = store.addWalletCoreVault({
      chainId: 'tron',
      entropy: callerEntropy,
      accountIndex: 0,
      coinType: 195,
      derivationPath: "m/44'/195'/0'/0/0"
    })
    expect([...callerEntropy]).toEqual(new Array(16).fill(0))
    expect(key).toEqual({
      id: expect.stringMatching(/^vault:tron:/u),
      kind: 'vault-profile'
    })
    expect(key).not.toHaveProperty('entropy')

    const derived = await store.derivePublicAccount({
      chainId: 'tron',
      networkId: 'tron-mainnet',
      engine: 'wallet-core',
      key,
      derivationPath: "m/44'/195'/0'/0/0",
      coinType: 195
    })
    expect(derived.address).toBe(
      tronAddressFromPublicKey(derived.publicKey ?? new Uint8Array()).base58
    )
    expect(derived.address).not.toBe(TRON_SOURCE.base58)

    await expect(
      store.derivePublicAccount({
        chainId: 'tron',
        networkId: 'tron-mainnet',
        engine: 'wallet-core',
        key,
        derivationPath: "m/44'/195'/0'/0/1",
        coinType: 195
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })

    store.dispose(key)
    await expect(
      store.derivePublicAccount({
        chainId: 'tron',
        networkId: 'tron-mainnet',
        engine: 'wallet-core',
        key,
        derivationPath: "m/44'/195'/0'/0/0",
        coinType: 195
      })
    ).rejects.toMatchObject({ code: 'signer_unavailable' })
  })

  it('derives the TRON product account through a consumed main-process entropy lease', async () => {
    const service = new TransactionService(
      BLOCKED_NETWORK_TRANSPORT,
      Date.now,
      bridge
    )
    await service.initialize()
    const callerEntropy = Buffer.from(TEST_ENTROPY)
    try {
      const account = await service.deriveTronPublicAccount(
        { accountIndex: 0 },
        callerEntropy,
        'tron-mainnet'
      )
      expect(callerEntropy).toEqual(Buffer.alloc(16))
      expect(account).toMatchObject({
        chainId: 'tron',
        networkId: 'tron-mainnet',
        address: tronAddressFromPublicKey(
          Buffer.from(account.publicKey ?? '', 'hex')
        ).base58
      })
    } finally {
      callerEntropy.fill(0)
      service.dispose()
    }
  })

  it('signs and verifies a prepared TRON transaction through the opaque entropy lease', async () => {
    const store = new SessionSigningKeyStore(bridge)
    const key = store.addWalletCoreVault({
      chainId: 'tron',
      entropy: Buffer.from(TEST_ENTROPY),
      accountIndex: 0,
      coinType: 195,
      derivationPath: "m/44'/195'/0'/0/0"
    })
    try {
      const derived = await store.derivePublicAccount({
        chainId: 'tron',
        networkId: 'tron-mainnet',
        engine: 'wallet-core',
        key,
        derivationPath: "m/44'/195'/0'/0/0",
        coinType: 195
      })
      const owner = decodeTronAddress(derived.address)
      const rawDataHex = TRX_RAW_DATA_HEX.replace(TRON_SOURCE.hex, owner.hex)
      expect(rawDataHex).not.toBe(TRX_RAW_DATA_HEX)
      const transactionId = createHash('sha256')
        .update(Buffer.from(rawDataHex, 'hex'))
        .digest('hex')
      const unsigned = unsignedTrxTransaction() as {
        raw_data: {
          contract: Array<{
            parameter: { value: { owner_address: string } }
          }>
        }
        raw_data_hex: string
        txID: string
        visible: false
      }
      unsigned.raw_data.contract[0].parameter.value.owner_address = owner.hex
      unsigned.raw_data_hex = rawDataHex
      unsigned.txID = transactionId
      const signingJson = JSON.stringify(unsigned)
      const prepared = createPreparedTransaction({
        chainId: 'tron',
        networkId: 'tron-mainnet',
        operation: 'send',
        createdAtMs: 0,
        expiresAtMs: 60_000,
        intent: {
          from: owner.base58,
          to: TRON_TRANSACTION_RECIPIENT.base58,
          assetId: 'tron:trx',
          amountAtomic: '2000000',
          warnings: []
        },
        signing: {
          engine: 'wallet-core',
          format: TRON_PREPARED_FORMAT,
          signedFormat: TRON_SIGNED_FORMAT,
          key,
          payload: new TextEncoder().encode(signingJson)
        },
        chainData: {
          transactionId,
          rawDataHex,
          refBlockBytes: '7b3b',
          refBlockHash: 'b21ace8d6ac20e7e',
          nodeExpirationMs: '1539331479000',
          transactionType: 'TransferContract',
          feeLimitAtomic: '0',
          bandwidthBytes: '267',
          recipientActivated: true
        }
      })

      const signed = await store.signPrepared(prepared)
      expect(signed.transactionId).toBe(transactionId)
      expect(
        verifySignedPreparedTransaction(prepared, signed, 1)
      ).toMatchObject({
        signed: { format: TRON_SIGNED_FORMAT, transactionId }
      })
      expect(
        verifySignedTronTransaction({
          encoded: signed.encoded,
          expectedTransactionId: transactionId,
          expectedRawDataHex: rawDataHex,
          expectedRawData: (parseTronJson(signingJson) as { raw_data: unknown })
            .raw_data
        })
      ).toMatchObject({ txID: transactionId })
      signed.encoded.fill(0)

      const wrongSender = createPreparedTransaction({
        ...prepared,
        intent: { ...prepared.intent, from: TRON_SOURCE.base58 },
        signing: {
          ...prepared.signing,
          payload: Uint8Array.from(prepared.signing.payload)
        }
      })
      await expect(store.signPrepared(wrongSender)).rejects.toMatchObject({
        code: 'verification_failed'
      })
    } finally {
      store.dispose(key)
    }
  })

  it('connects the active-vault entropy lease through mainnet preview and fail-closed confirmation', async () => {
    const entropy = new SensitiveBytes(TEST_ENTROPY)
    const derived = await bridge.derivePublicAccount({
      coinType: 195,
      derivationPath: "m/44'/195'/0'/0/0",
      entropy
    })
    entropy.dispose()
    const owner = decodeTronAddress(derived.address)
    derived.publicKey.fill(0)
    const rawDataHex = TRX_RAW_DATA_HEX.replace(TRON_SOURCE.hex, owner.hex)
    const transactionId = createHash('sha256')
      .update(Buffer.from(rawDataHex, 'hex'))
      .digest('hex')
    const unsigned = unsignedTrxTransaction() as {
      raw_data: {
        contract: Array<{
          parameter: { value: { owner_address: string } }
        }>
      }
      raw_data_hex: string
      txID: string
      visible: false
    }
    unsigned.raw_data.contract[0].parameter.value.owner_address = owner.hex
    unsigned.raw_data_hex = rawDataHex
    unsigned.txID = transactionId

    const calls: string[] = []
    const transport: NetworkTransport = {
      async fetch(input, init) {
        const url = new URL(input)
        const path = url.pathname
        calls.push(path)
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >
        if (path.endsWith('/walletsolidity/getaccount')) {
          return Response.json(
            body.address === owner.hex
              ? { address: owner.hex, balance: '10000000' }
              : {
                  address: TRON_TRANSACTION_RECIPIENT.hex,
                  balance: '0'
                }
          )
        }
        if (path.endsWith('/wallet/getaccountresource')) {
          return Response.json({
            freeNetLimit: '1000',
            freeNetUsed: '0',
            NetLimit: '0',
            NetUsed: '0',
            EnergyLimit: '0',
            EnergyUsed: '0'
          })
        }
        if (path.endsWith('/wallet/getchainparameters')) {
          return Response.json({
            chainParameter: [
              { key: 'getTransactionFee', value: '1000' },
              { key: 'getEnergyFee', value: '100' },
              { key: 'getMaxFeeLimit', value: '15000000000' },
              { key: 'getCreateAccountFee', value: '100000' },
              {
                key: 'getCreateNewAccountFeeInSystemContract',
                value: '1000000'
              }
            ]
          })
        }
        if (path.endsWith('/wallet/createtransaction')) {
          expect(body.owner_address).toBe(owner.hex)
          return Response.json(unsigned)
        }
        throw new Error(`Unexpected fake TRON request ${path}`)
      },
      async getEthersUrl() {
        throw new Error('Ethers transport is forbidden in the TRON test')
      },
      async connectTls() {
        throw new Error('Direct TLS is forbidden in the TRON test')
      }
    }
    const directory = await mkdtemp(join(tmpdir(), 'arx-tron-service-journal-'))
    const publicStore = new PublicStateStore(join(directory, 'public-state.json'))
    const profileSeed = mnemonicToSeed(
      entropyToMnemonic(TEST_ENTROPY, wordlists.english)
    )
    const profile = derivePublicProfile(profileSeed, {
      createdAt: new Date(1_539_295_479_000).toISOString()
    })
    profileSeed.fill(0)
    await publicStore.setWalletProfile(profile)
    const service = new TransactionService(
      transport,
      () => 1_539_295_479_000,
      bridge,
      publicStore
    )
    await service.initialize()
    const callerEntropy = Buffer.from(TEST_ENTROPY)
    try {
      const preview = await service.previewTronSend(
        { id: profile.id, accountIndex: 0 },
        callerEntropy,
        {
          networkId: 'tron-mainnet',
          assetId: 'tron:trx',
          to: TRON_TRANSACTION_RECIPIENT.base58,
          amountAtomic: '2000000'
        }
      )
      expect([...callerEntropy]).toEqual(new Array(16).fill(0))
      expect(preview).toMatchObject({
        chainId: 'tron',
        networkId: 'tron-mainnet',
        intent: { from: owner.base58, amountAtomic: '2000000' }
      })
      await expect(service.confirm(preview.id)).rejects.toThrow(
        /chain endpoint is unavailable through the configured proxy|broadcasting is unavailable|broadcasting is disabled/iu
      )
      expect(await publicStore.getTronTransactions(profile.id)).toEqual([
        expect.objectContaining({
          networkId: 'tron-mainnet',
          status: 'signed',
          txid: transactionId
        })
      ])
      expect(calls).toEqual([
        '/walletsolidity/getaccount',
        '/wallet/getaccountresource',
        '/wallet/getchainparameters',
        '/walletsolidity/getaccount',
        '/wallet/createtransaction',
        '/wallet/broadcasttransaction'
      ])
    } finally {
      callerEntropy.fill(0)
      service.dispose()
    }
  })

  it('rejects unsupported coin types without exposing host internals', async () => {
    await expect(derive(0xffff_fffe, "m/44'/1'/0'/0/0")).rejects.toMatchObject({
      code: 'signer_unavailable'
    })
  })
})
