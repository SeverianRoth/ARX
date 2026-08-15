import {
  address,
  initEccLib,
  networks,
  payments,
  Psbt,
  Transaction as BitcoinTransaction
} from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import {
  ComputeBudgetProgram,
  Keypair,
  SystemProgram,
  Transaction as SolanaTransaction
} from '@solana/web3.js'
import bs58 from 'bs58'
import {
  getBytes,
  hexlify,
  Interface,
  Transaction as EvmTransaction
} from 'ethers'
import * as ecc from 'tiny-secp256k1'
import { describe, expect, it } from 'vitest'

import { BLOCKED_CHAIN_ACCOUNT_DERIVER } from '../src/main/chains/foundation/adapter'
import {
  createPreparedTransaction,
  verifySignedPreparedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import { createDeterministicFakeTransport } from '../src/main/chains/foundation/testing/fakeTransport'
import { createBundledChainRegistry } from '../src/main/chains/modules'
import {
  WALLET_NETWORK_IDS,
  type BtcAddressType
} from '../src/shared/wallet'
import {
  createBitcoinChainAdapter,
  getBitcoinAddressForPublicKey,
  selectBitcoinCoins,
  toBitcoinActivityAmountAtomic,
  verifyLegacyBitcoinPrevout
} from '../src/main/wallet/bitcoinTransactions'
import {
  deriveBtcPrivateNode,
  deriveEvmAddress,
  derivePublicProfile,
  deriveSolanaKeypair,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import {
  createEvmReplacementRequest
} from '../src/main/wallet/evmTransactions'
import {
  selectSolanaPriorityMicroLamports
} from '../src/main/wallet/solanaTransactions'
import { walletChainAccount } from '../src/main/wallet/chainAdapterSupport'
import { SessionSigningKeyStore } from '../src/main/wallet/signingKeyStore'

initEccLib(ecc)
const ECPair = ECPairFactory(ecc)
const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const CREATED_AT = 1_700_000_000_000

function bitcoinPsbtVector(
  addressType: BtcAddressType,
  seed: Uint8Array,
  signingKey: ReturnType<SessionSigningKeyStore['addVault']>
) {
  const node = deriveBtcPrivateNode(seed, addressType, 0, 0, 0)
  if (!node.privateKey) throw new Error('Vector key is missing')
  const key = ECPair.fromPrivateKey(Buffer.from(node.privateKey), {
    network: networks.bitcoin
  })
  const inputAddress = getBitcoinAddressForPublicKey(
    key.publicKey,
    addressType
  )
  const inputScript = address.toOutputScript(inputAddress, networks.bitcoin)
  const previous = new BitcoinTransaction()
  previous.version = 2
  previous.addInput(Buffer.alloc(32), 0xffff_ffff)
  previous.addOutput(inputScript, 100_000n)
  const psbt = new Psbt({ network: networks.bitcoin })
  if (addressType === 'legacy') {
    psbt.addInput({
      hash: previous.getId(),
      index: 0,
      nonWitnessUtxo: previous.toBuffer()
    })
  } else {
    const input: Parameters<Psbt['addInput']>[0] = {
      hash: previous.getId(),
      index: 0,
      witnessUtxo: { script: inputScript, value: 100_000n }
    }
    if (addressType === 'taproot') {
      input.tapInternalKey = Buffer.from(key.publicKey.slice(1, 33))
    } else if (addressType === 'nestedSegwit') {
      input.redeemScript = payments.p2wpkh({
        pubkey: key.publicKey,
        network: networks.bitcoin
      }).output
    }
    psbt.addInput(input)
  }
  psbt.addOutput({ address: inputAddress, value: 90_000n })
  key.privateKey?.fill(0)
  return createPreparedTransaction({
    chainId: 'bitcoin',
    networkId: `bitcoin-${addressType}`,
    operation: 'send',
    createdAtMs: CREATED_AT,
    expiresAtMs: CREATED_AT + 60_000,
    intent: {
      from: inputAddress,
      to: inputAddress,
      assetId: 'btc',
      amountAtomic: '90000',
      fee: { assetId: 'btc', amountAtomic: '10000', maximum: false },
      warnings: []
    },
    signing: {
      engine: 'chain-native',
      format: 'bitcoin.psbt-v0',
      signedFormat: 'bitcoin.raw-transaction',
      key: signingKey,
      payload: psbt.toBuffer()
    },
    chainData: {
      inputKeys: [{ addressType, change: 0, index: 0 }]
    }
  })
}

describe('existing adapter module composition', () => {
  it('discovers every locally integrated chain family', async () => {
    const registry = await createBundledChainRegistry({
      transport: createDeterministicFakeTransport().transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => CREATED_AT
    })
    expect(registry.descriptors.map((descriptor) => descriptor.chainId)).toEqual([
      'aptos',
      'bitcoin',
      'bitcoin-cash',
      'dogecoin',
      'evm',
      'litecoin',
      'mayachain',
      'monero',
      'solana',
      'stellar',
      'sui',
      'thorchain',
      'ton',
      'tron',
      'xrp',
      'zcash'
    ])
    expect(registry.chainIdForNetwork('bitcoin-taproot')).toBe('bitcoin')
    expect(registry.chainIdForNetwork('bitcoin-native-segwit')).toBe('bitcoin')
    expect(registry.chainIdForNetwork('bitcoin-nested-segwit')).toBe('bitcoin')
    expect(registry.chainIdForNetwork('bitcoin-legacy')).toBe('bitcoin')
    expect(registry.chainIdForNetwork('ethereum')).toBe('evm')
    expect(registry.chainIdForNetwork('solana')).toBe('solana')
    expect(registry.chainIdForNetwork('tron-mainnet')).toBe('tron')
    expect(registry.chainIdForNetwork('litecoin-mainnet')).toBe('litecoin')
    for (const networkId of WALLET_NETWORK_IDS) {
      const chainId = registry.chainIdForNetwork(networkId)
      expect(chainId, `${networkId} has no registered chain`).toBeDefined()
      expect(
        registry.descriptors.find(
          (descriptor) => descriptor.chainId === chainId
        )?.capabilities.validateAddress,
        `${networkId} has no address-validation capability`
      ).toBe(true)
    }
    await registry.dispose()
  })

  it('signs committed PSBT bytes for all four Bitcoin address modes', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const keys = new SessionSigningKeyStore()
    const reference = keys.addVault('bitcoin', Buffer.from(seed), 0)
    try {
      for (const addressType of [
        'taproot',
        'nativeSegwit',
        'nestedSegwit',
        'legacy'
      ] as const) {
        const prepared = bitcoinPsbtVector(addressType, seed, reference)
        const signed = await keys.signPrepared(prepared)
        const raw = BitcoinTransaction.fromBuffer(signed.encoded)
        expect(signed.transactionId).toBe(raw.getId())
        expect(raw.ins).toHaveLength(1)
        expect(raw.outs).toHaveLength(1)
        signed.encoded.fill(0)
        prepared.signing.payload.fill(0)
      }
    } finally {
      keys.disposeAll()
      seed.fill(0)
    }
  })

  it('rejects malformed Bitcoin addresses and insufficient coin sets locally', async () => {
    const adapter = createBitcoinChainAdapter({
      transport: createDeterministicFakeTransport().transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => CREATED_AT
    })
    await expect(
      adapter.validateAddress({
        networkId: 'bitcoin-taproot',
        address: 'bc1p-not-a-valid-address'
      })
    ).resolves.toMatchObject({ valid: false })
    expect(() =>
      selectBitcoinCoins(
        [],
        1_000n,
        'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
        'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
        1
      )
    ).toThrow(/Insufficient spendable Bitcoin/u)
    const dustRemainder = selectBitcoinCoins(
      [
        {
          txid: '00'.repeat(32),
          vout: 0,
          value: 10_000n,
          address: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
          addressType: 'nativeSegwit',
          change: 0,
          index: 0,
          publicKey: Uint8Array.of(2, ...new Array(32).fill(1))
        }
      ],
      9_400n,
      'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      1
    )
    expect(dustRemainder).toMatchObject({ change: 0n, fee: 600n })
    expect(toBitcoinActivityAmountAtomic('0')).toBe('0')

    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const profile = derivePublicProfile(seed, {
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    const signingKey = { id: 'test:btc', kind: 'vault-profile' as const }
    const account = walletChainAccount(
      profile,
      'bitcoin-native-segwit',
      signingKey
    )
    await expect(
      adapter.previewSend({
        networkId: 'bitcoin-native-segwit',
        account,
        assetId: 'btc',
        to: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
        amountAtomic: '545',
        signingKey
      } as never)
    ).rejects.toMatchObject({ code: 'invalid_amount' })

    const legacyNode = deriveBtcPrivateNode(seed, 'legacy')
    if (!legacyNode.privateKey) throw new Error('Legacy vector key is missing')
    const legacyKey = ECPair.fromPrivateKey(Buffer.from(legacyNode.privateKey), {
      network: networks.bitcoin
    })
    const legacyAddress = getBitcoinAddressForPublicKey(
      legacyKey.publicKey,
      'legacy'
    )
    const previous = new BitcoinTransaction()
    previous.addInput(Buffer.alloc(32), 0xffff_ffff)
    previous.addOutput(
      address.toOutputScript(legacyAddress, networks.bitcoin),
      200_000n
    )
    const claim = {
      txid: previous.getId(),
      vout: 0,
      value: 200_000n,
      address: legacyAddress
    }
    expect(() =>
      verifyLegacyBitcoinPrevout(claim, previous.toBuffer())
    ).not.toThrow()
    expect(() =>
      verifyLegacyBitcoinPrevout(
        { ...claim, value: 100_000n },
        previous.toBuffer()
      )
    ).toThrow(/txid-committed previous output/u)
    expect(() =>
      verifyLegacyBitcoinPrevout(
        { ...claim, txid: '00'.repeat(32) },
        previous.toBuffer()
      )
    ).toThrow(/txid-committed previous output/u)
    expect(() =>
      verifyLegacyBitcoinPrevout(
        {
          ...claim,
          address: '1BitcoinEaterAddressDontSendf59kuE'
        },
        previous.toBuffer()
      )
    ).toThrow(/txid-committed previous output/u)
    legacyKey.privateKey?.fill(0)
    legacyNode.privateKey.fill(0)
    seed.fill(0)
  })

  it('signs legacy, EIP-1559, and ERC-20 bytes and preserves replacement nonce', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const keys = new SessionSigningKeyStore()
    const reference = keys.addVault('evm', Buffer.from(seed), 0)
    const from = deriveEvmAddress(seed)
    const erc20 = new Interface([
      'function transfer(address,uint256) returns (bool)'
    ])
    const requests = [
      {
        type: 0,
        chainId: 56,
        nonce: 7,
        gasLimit: 21_000n,
        gasPrice: 3_000_000_000n,
        to: '0x000000000000000000000000000000000000dEaD',
        value: 123n
      },
      {
        type: 2,
        chainId: 1,
        nonce: 8,
        gasLimit: 65_000n,
        maxFeePerGas: 30_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n,
        to: '0x2222222222222222222222222222222222222222',
        value: 0n,
        data: erc20.encodeFunctionData('transfer', [
          '0x3333333333333333333333333333333333333333',
          1_000_000n
        ])
      }
    ]
    try {
      for (const request of requests) {
        const unsigned = EvmTransaction.from(request).unsignedSerialized
        const prepared = createPreparedTransaction({
          chainId: 'evm',
        networkId: request.chainId === 56 ? 'bsc' : 'ethereum',
          operation: 'send',
          createdAtMs: CREATED_AT,
          expiresAtMs: CREATED_AT + 60_000,
          intent: {
            from,
            to: String(request.to),
            assetId: request.data ? 'usdt' : 'bnb',
            amountAtomic: request.data ? '1000000' : '123',
            warnings: []
          },
          signing: {
            engine: 'ethers-v6',
            format: 'evm.unsigned-transaction',
            signedFormat: 'evm.signed-transaction',
            key: reference,
            payload: getBytes(unsigned)
          },
          chainData: { nonce: String(request.nonce) }
        })
        const signed = await keys.signPrepared(prepared)
        const decoded = EvmTransaction.from(hexlify(signed.encoded))
        expect(decoded.unsignedSerialized).toBe(unsigned)
        expect(decoded.from).toBe(from)
        expect(decoded.hash).toBe(signed.transactionId)
        signed.encoded.fill(0)
        prepared.signing.payload.fill(0)
      }

      const wrongSenderUnsigned = EvmTransaction.from(requests[0])
        .unsignedSerialized
      const wrongSender = createPreparedTransaction({
        chainId: 'evm',
        networkId: 'bsc',
        operation: 'send',
        createdAtMs: CREATED_AT,
        expiresAtMs: CREATED_AT + 60_000,
        intent: {
          from: '0x000000000000000000000000000000000000dEaD',
          to: String(requests[0].to),
          assetId: 'bnb',
          amountAtomic: '123',
          warnings: []
        },
        signing: {
          engine: 'ethers-v6',
          format: 'evm.unsigned-transaction',
          signedFormat: 'evm.signed-transaction',
          key: reference,
          payload: getBytes(wrongSenderUnsigned)
        },
        chainData: { nonce: '7' }
      })
      await expect(keys.signPrepared(wrongSender)).rejects.toMatchObject({
        code: 'verification_failed'
      })
      wrongSender.signing.payload.fill(0)

      const original = requests[1]
      const replacement = createEvmReplacementRequest(
        original,
        from,
        'replace'
      )
      const cancellation = createEvmReplacementRequest(
        original,
        from,
        'cancel'
      )
      expect(replacement.nonce).toBe(original.nonce)
      expect(replacement.maxFeePerGas).toBe(33_000_000_000n)
      expect(cancellation).toMatchObject({ nonce: original.nonce, to: from, value: 0n })
    } finally {
      keys.disposeAll()
      seed.fill(0)
    }
  })

  it('signs the exact Solana message and bounds priority-fee samples', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const keys = new SessionSigningKeyStore()
    const reference = keys.addVault('solana', Buffer.from(seed), 0)
    const payer = deriveSolanaKeypair(seed, 0)
    const recipient = Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1))
    const transaction = new SolanaTransaction({
      feePayer: payer.publicKey,
      recentBlockhash: bs58.encode(Buffer.alloc(32, 7))
    }).add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000 }),
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: recipient.publicKey,
        lamports: 123_456n
      })
    )
    const prepared = createPreparedTransaction({
      chainId: 'solana',
      networkId: 'solana',
      operation: 'send',
      createdAtMs: CREATED_AT,
      expiresAtMs: CREATED_AT + 60_000,
      intent: {
        from: payer.publicKey.toBase58(),
        to: recipient.publicKey.toBase58(),
        assetId: 'sol',
        amountAtomic: '123456',
        warnings: []
      },
      signing: {
        engine: 'chain-native',
        format: 'solana.legacy-message',
        signedFormat: 'solana.signed-transaction',
        key: reference,
        payload: transaction.serializeMessage()
      },
      chainData: { lastValidBlockHeight: 123 }
    })
    try {
      const signed = await keys.signPrepared(prepared)
      const verified = verifySignedPreparedTransaction(
        prepared,
        signed,
        CREATED_AT + 1
      )
      const decoded = SolanaTransaction.from(verified.signed.encoded)
      expect(Buffer.from(decoded.serializeMessage())).toEqual(
        Buffer.from(prepared.signing.payload)
      )
      expect(bs58.encode(decoded.signature!)).toBe(signed.transactionId)
      expect(selectSolanaPriorityMicroLamports([9, 1, 5, -1, 2_000_000])).toBe(5)
      signed.encoded.fill(0)
    } finally {
      prepared.signing.payload.fill(0)
      payer.secretKey.fill(0)
      recipient.secretKey.fill(0)
      keys.disposeAll()
      seed.fill(0)
    }
  })
})
