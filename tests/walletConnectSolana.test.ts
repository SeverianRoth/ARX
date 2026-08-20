import bs58 from 'bs58'
import {
  Keypair,
  SystemProgram,
  Transaction,
  VersionedTransaction
} from '@solana/web3.js'
import nacl from 'tweetnacl'
import { describe, expect, it } from 'vitest'

import { createPreparedTransaction } from '../src/main/chains/foundation/preparedTransaction'
import {
  SOLANA_WALLETCONNECT_SIGNED_FORMAT,
  SOLANA_WALLETCONNECT_SIGNING_FORMAT,
  signSolanaPreparedTransaction
} from '../src/main/wallet/solanaTransactions'
import { parseSolanaTransaction } from '../src/main/walletConnect/walletConnectService'

const SENDER_SEED = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const RECEIVER_SEED = Uint8Array.from(
  { length: 32 },
  (_, index) => 255 - index
)

function unsignedTransaction(): {
  sender: Keypair
  serialized: Uint8Array
} {
  const sender = Keypair.fromSeed(SENDER_SEED)
  const recipient = Keypair.fromSeed(RECEIVER_SEED).publicKey
  const transaction = new Transaction({
    feePayer: sender.publicKey,
    recentBlockhash: bs58.encode(Uint8Array.from({ length: 32 }, () => 7))
  }).add(
    SystemProgram.transfer({
      fromPubkey: sender.publicKey,
      toPubkey: recipient,
      lamports: 1
    })
  )
  return {
    sender,
    serialized: transaction.serialize({
      requireAllSignatures: false,
      verifySignatures: false
    })
  }
}

describe('WalletConnect Solana transaction boundary', () => {
  it('admits only canonical base64 bound to the exact Solana account', () => {
    const { sender, serialized } = unsignedTransaction()
    const encoded = Buffer.from(serialized).toString('base64')
    const parsed = parseSolanaTransaction(
      { transaction: encoded, pubkey: sender.publicKey.toBase58() },
      sender.publicKey.toBase58(),
      false
    )

    expect(parsed).toMatchObject({
      type: 'solana-transaction',
      expectedSigner: sender.publicKey.toBase58(),
      broadcast: false
    })
    expect(Buffer.from(parsed.serializedTransaction)).toEqual(
      Buffer.from(serialized)
    )
    expect(() =>
      parseSolanaTransaction(
        { transaction: encoded, pubkey: sender.publicKey.toBase58() },
        Keypair.generate().publicKey.toBase58(),
        false
      )
    ).toThrow(/bound account/u)
    expect(() =>
      parseSolanaTransaction(
        { transaction: encoded.replace(/=$/u, ''), pubkey: sender.publicKey.toBase58() },
        sender.publicKey.toBase58(),
        false
      )
    ).toThrow(/canonical/u)
  })

  it('signs the exact reviewed wire transaction and returns signed bytes', () => {
    const { sender, serialized } = unsignedTransaction()
    const now = Date.now()
    const prepared = createPreparedTransaction({
      chainId: 'solana',
      networkId: 'solana',
      operation: 'send',
      createdAtMs: now,
      expiresAtMs: now + 60_000,
      intent: {
        from: sender.publicKey.toBase58(),
        to: SystemProgram.programId.toBase58(),
        assetId: 'sol',
        amountAtomic: '1',
        warnings: []
      },
      signing: {
        engine: 'chain-native',
        format: SOLANA_WALLETCONNECT_SIGNING_FORMAT,
        signedFormat: SOLANA_WALLETCONNECT_SIGNED_FORMAT,
        key: { id: 'test-solana-key', kind: 'vault-profile' },
        payload: serialized
      },
      chainData: {
        recentBlockhash: bs58.encode(Uint8Array.from({ length: 32 }, () => 7))
      }
    })

    const signed = signSolanaPreparedTransaction(prepared, sender.secretKey)
    const transaction = VersionedTransaction.deserialize(signed.encoded)
    const message = transaction.message.serialize()

    expect(signed.format).toBe(SOLANA_WALLETCONNECT_SIGNED_FORMAT)
    expect(signed.transactionId).toBe(bs58.encode(transaction.signatures[0]))
    expect(
      nacl.sign.detached.verify(
        message,
        transaction.signatures[0],
        sender.publicKey.toBytes()
      )
    ).toBe(true)
  })
})
