import { script as bitcoinScript, Transaction } from 'bitcoinjs-lib'
import { describe, expect, it } from 'vitest'

import { SensitiveBytes } from '../../src/main/chains/foundation/walletCore'
import {
  buildUnsignedUtxoTransaction,
  createUtxoSigningRequest,
  decodeUtxoSigningRequest,
  encodeUtxoSigningRequest,
  signUtxoTransaction,
  transactionIdFromBytes,
  verifySignedUtxoTransaction
} from '../../src/main/chains/utxo/transaction'
import type { HydratedUtxo } from '../../src/main/chains/utxo/types'
import {
  SIGNING_VECTORS,
  type SigningVector
} from './fixtures/signingVectors'

const SECP256K1_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

function fixture(vector: SigningVector): {
  input: HydratedUtxo
  payload: Uint8Array
} {
  const input: HydratedUtxo = {
    txid: vector.input.txid,
    vout: vector.input.vout,
    value: BigInt(vector.input.valueAtomic),
    scriptPubKey: Buffer.from(vector.input.scriptPubKeyHex, 'hex'),
    height: 1,
    addressType: vector.input.addressType,
    derivationPath: vector.derivationPath,
    tokenStatus: 'none'
  }
  const transaction = buildUnsignedUtxoTransaction({
    transactionVersion: vector.transactionVersion,
    inputs: [input],
    outputs: vector.outputs.map((output) => ({
      value: BigInt(output.valueAtomic),
      scriptPubKey: Buffer.from(output.scriptPubKeyHex, 'hex')
    })),
    sequence: vector.input.sequence
  })
  return {
    input,
    payload: encodeUtxoSigningRequest(
      createUtxoSigningRequest({
        chainId: vector.chainId,
        networkId: vector.networkId,
        transaction,
        sighashMode: vector.sighashMode,
        inputs: [input],
        sighashType: vector.sighashType
      })
    )
  }
}

function legacyChunks(transaction: Transaction): [Uint8Array, Uint8Array] {
  const chunks = bitcoinScript.decompile(transaction.ins[0].script)
  if (
    !chunks ||
    chunks.length !== 2 ||
    !(chunks[0] instanceof Uint8Array) ||
    !(chunks[1] instanceof Uint8Array)
  ) {
    throw new Error('Test vector does not contain a P2PKH scriptSig')
  }
  return [chunks[0], chunks[1]]
}

describe('UTXO signed-byte and manifest verification', () => {
  const dogecoin = SIGNING_VECTORS[0]
  const dogecoinFixture = fixture(dogecoin)

  it('rejects high-S signatures even when the ECDSA equation is valid', () => {
    const transaction = Transaction.fromHex(dogecoin.expectedSignedHex)
    const [encodedSignature, publicKey] = legacyChunks(transaction)
    const decoded = bitcoinScript.signature.decode(encodedSignature)
    const s = BigInt(
      `0x${Buffer.from(decoded.signature.slice(32)).toString('hex')}`
    )
    const highS = Buffer.from(
      (SECP256K1_ORDER - s).toString(16).padStart(64, '0'),
      'hex'
    )
    const compact = Buffer.concat([
      Buffer.from(decoded.signature.slice(0, 32)),
      highS
    ])
    const signature = bitcoinScript.signature.encode(compact, decoded.hashType)
    transaction.setInputScript(
      0,
      bitcoinScript.compile([signature, publicKey])
    )

    expect(() =>
      verifySignedUtxoTransaction(
        dogecoinFixture.payload,
        transaction.toBuffer()
      )
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
  })

  it('rejects non-minimal script pushes with otherwise valid signatures', () => {
    const transaction = Transaction.fromHex(dogecoin.expectedSignedHex)
    const [signature, publicKey] = legacyChunks(transaction)
    const nonMinimal = Buffer.concat([
      Buffer.from([0x4c, signature.byteLength]),
      signature,
      Buffer.from([publicKey.byteLength]),
      publicKey
    ])
    transaction.setInputScript(0, nonMinimal)

    expect(() =>
      verifySignedUtxoTransaction(
        dogecoinFixture.payload,
        transaction.toBuffer()
      )
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
  })

  it('rejects non-minimal transaction CompactSize before computing a txid', () => {
    const canonical = Buffer.from(dogecoin.expectedSignedHex, 'hex')
    const nonCanonical = Buffer.concat([
      canonical.subarray(0, 4),
      Buffer.from([0xfd, 0x01, 0x00]),
      canonical.subarray(5)
    ])

    expect(() => transactionIdFromBytes(nonCanonical)).toThrowError(
      expect.objectContaining({ code: 'verification_failed' })
    )
    expect(() =>
      verifySignedUtxoTransaction(dogecoinFixture.payload, nonCanonical)
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
  })

  it('binds ForkID mode and hash-type flags in both directions', () => {
    const decoded = decodeUtxoSigningRequest(dogecoinFixture.payload)
    const forkFlagOnLegacy = {
      ...decoded,
      inputs: decoded.inputs.map((input) => ({
        ...input,
        sighashType: 0x41
      }))
    }
    expect(() => encodeUtxoSigningRequest(forkFlagOnLegacy)).toThrowError(
      expect.objectContaining({ code: 'verification_failed' })
    )

    const bitcoinCash = fixture(SIGNING_VECTORS[4])
    const cashDecoded = decodeUtxoSigningRequest(bitcoinCash.payload)
    const forkFlagMissing = {
      ...cashDecoded,
      inputs: cashDecoded.inputs.map((input) => ({
        ...input,
        sighashType: 0x01
      }))
    }
    expect(() => encodeUtxoSigningRequest(forkFlagMissing)).toThrowError(
      expect.objectContaining({ code: 'verification_failed' })
    )
  })

  it('never serializes private key material into the signing request', async () => {
    const privateKey = Buffer.from(dogecoin.privateKeyHex, 'hex')
    const text = Buffer.from(dogecoinFixture.payload).toString('utf8')
    expect(text).not.toContain(dogecoin.privateKeyHex)

    const resolved = new SensitiveBytes(privateKey)
    const signed = await signUtxoTransaction(dogecoinFixture.payload, () => resolved)
    expect(Buffer.from(signed).toString('hex')).toBe(dogecoin.expectedSignedHex)
    expect(privateKey.toString('hex')).toBe(dogecoin.privateKeyHex)
    await expect(resolved.withBytes(() => undefined)).rejects.toMatchObject({
      code: 'signer_unavailable'
    })
  })
})
