import { createHash } from 'node:crypto'

import { decode, encode, encodeForSigning } from 'ripple-binary-codec'
import { deriveAddress, verify } from 'ripple-keypairs'

import type { JsonObject } from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import type {
  PreparedTransaction,
  SignedTransaction
} from '../foundation/preparedTransaction'
import type { XrpPreparedData } from './types'

const HEX_PATTERN = /^(?:[A-Fa-f0-9]{2})+$/u
const HASH_PREFIX_TRANSACTION_ID = Buffer.from('54584E00', 'hex')

function hexBytes(value: string, label: string): Uint8Array {
  if (!HEX_PATTERN.test(value)) {
    throw new ChainAdapterError('verification_failed', `${label} is not valid hexadecimal`)
  }
  return Uint8Array.from(Buffer.from(value, 'hex'))
}

function asJsonObject(value: unknown, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ChainAdapterError('verification_failed', `${label} is not a JSON object`)
  }
  return value as JsonObject
}

export function encodeXrpSigningPayload(transaction: JsonObject): Uint8Array {
  try {
    return hexBytes(encodeForSigning(transaction), 'XRPL signing preimage')
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'invalid_request',
      'The XRP Ledger transaction cannot be serialized for signing',
      { cause: error }
    )
  }
}

export function encodeXrpTransaction(transaction: JsonObject): Uint8Array {
  try {
    return hexBytes(encode(transaction), 'XRPL transaction blob')
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'invalid_request',
      'The signed XRP Ledger transaction cannot be serialized',
      { cause: error }
    )
  }
}

export function decodeXrpTransaction(encoded: Uint8Array): JsonObject {
  if (!(encoded instanceof Uint8Array) || encoded.byteLength === 0) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed XRP Ledger transaction is empty'
    )
  }
  try {
    const inputHex = Buffer.from(encoded).toString('hex').toUpperCase()
    const transaction = asJsonObject(
      decode(inputHex),
      'Decoded transaction'
    )
    if (encode(transaction).toUpperCase() !== inputHex) {
      throw new ChainAdapterError(
        'verification_failed',
        'The signed XRP transaction is not in canonical binary form'
      )
    }
    return transaction
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'verification_failed',
      'The signed XRP Ledger transaction is not canonical binary data',
      { cause: error }
    )
  }
}

export function compileXrpSignature(
  transaction: JsonObject,
  signatureHex: string
): Uint8Array {
  if (!HEX_PATTERN.test(signatureHex)) {
    throw new ChainAdapterError(
      'signing_failed',
      'The XRP Ledger signer returned a malformed signature'
    )
  }
  if ('TxnSignature' in transaction || 'Signers' in transaction) {
    throw new ChainAdapterError(
      'invalid_request',
      'Prepared XRP transactions must not contain pre-existing signatures'
    )
  }
  return encodeXrpTransaction({
    ...transaction,
    TxnSignature: signatureHex.toUpperCase()
  })
}

export function xrpTransactionId(encoded: Uint8Array): string {
  const digest = createHash('sha512')
    .update(HASH_PREFIX_TRANSACTION_ID)
    .update(encoded)
    .digest()
  return digest.subarray(0, 32).toString('hex').toUpperCase()
}

export interface VerifiedXrpSignedBlob {
  transactionId: string
  decoded: JsonObject
}

export function verifyXrpSignedBlob(
  prepared: PreparedTransaction<XrpPreparedData>,
  signed: SignedTransaction
): VerifiedXrpSignedBlob {
  const decoded = decodeXrpTransaction(signed.encoded)
  const signature = decoded.TxnSignature
  const publicKey = decoded.SigningPubKey
  if (
    typeof signature !== 'string' ||
    !HEX_PATTERN.test(signature) ||
    typeof publicKey !== 'string' ||
    !HEX_PATTERN.test(publicKey)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed XRP transaction is missing its public key or signature'
    )
  }
  if (publicKey.toUpperCase() !== prepared.chainData.expectedPublicKey.toUpperCase()) {
    throw new ChainAdapterError(
      'verification_failed',
      'The XRP transaction was signed by an unexpected public key'
    )
  }
  const account = decoded.Account
  if (typeof account !== 'string' || deriveAddress(publicKey) !== account) {
    throw new ChainAdapterError(
      'verification_failed',
      'The XRP signing public key does not match the sending account'
    )
  }
  const unsigned = { ...decoded }
  delete unsigned.TxnSignature
  const actualPreimage = encodeXrpSigningPayload(unsigned)
  const expectedPreimage = prepared.signing.payload
  if (!Buffer.from(actualPreimage).equals(Buffer.from(expectedPreimage))) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer changed the prepared XRP transaction fields'
    )
  }
  const preimageHex = Buffer.from(expectedPreimage).toString('hex').toUpperCase()
  if (!verify(preimageHex, signature, publicKey)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The XRP transaction signature is invalid'
    )
  }
  const transactionId = xrpTransactionId(signed.encoded)
  if (
    signed.transactionId !== undefined &&
    signed.transactionId.toUpperCase() !== transactionId
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer returned the wrong XRP transaction hash'
    )
  }
  return { transactionId, decoded }
}
