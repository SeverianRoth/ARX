import { createHash } from 'node:crypto'

import { keccak_256 } from '@noble/hashes/sha3.js'
import bs58 from 'bs58'
import { isPoint, pointCompress } from 'tiny-secp256k1'

import { ChainAdapterError } from '../foundation/errors'

export const TRON_ADDRESS_PREFIX = 0x41
export const TRON_ADDRESS_BYTES = 21
export const TRON_BASE58CHECK_BYTES = 25

const HEX_ADDRESS = /^(?:0x)?41[0-9a-fA-F]{40}$/u

function doubleSha256(bytes: Uint8Array): Uint8Array {
  const first = createHash('sha256').update(bytes).digest()
  return createHash('sha256').update(first).digest()
}

function checksum(payload: Uint8Array): Uint8Array {
  return doubleSha256(payload).subarray(0, 4)
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  let difference = 0
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index] ^ right[index]
  }
  return difference === 0
}

export interface TronAddress {
  readonly bytes: Uint8Array
  readonly base58: string
  readonly hex: string
}

export function tronAddressFromBytes(bytes: Uint8Array): TronAddress {
  if (
    bytes.byteLength !== TRON_ADDRESS_BYTES ||
    bytes[0] !== TRON_ADDRESS_PREFIX
  ) {
    throw new ChainAdapterError(
      'invalid_address',
      'TRON addresses must be 21 bytes with the 0x41 network prefix'
    )
  }
  const payload = Uint8Array.from(bytes)
  const encoded = new Uint8Array(TRON_BASE58CHECK_BYTES)
  encoded.set(payload)
  encoded.set(checksum(payload), payload.byteLength)
  return Object.freeze({
    bytes: payload,
    base58: bs58.encode(encoded),
    hex: Buffer.from(payload).toString('hex')
  })
}

export function decodeTronAddress(value: string): TronAddress {
  const address = value.trim()
  if (HEX_ADDRESS.test(address)) {
    const normalized = address.replace(/^0x/u, '').toLowerCase()
    return tronAddressFromBytes(Buffer.from(normalized, 'hex'))
  }

  let decoded: Uint8Array
  try {
    decoded = bs58.decode(address)
  } catch (error) {
    throw new ChainAdapterError('invalid_address', 'The TRON address is malformed', {
      cause: error
    })
  }
  if (decoded.byteLength !== TRON_BASE58CHECK_BYTES) {
    throw new ChainAdapterError(
      'invalid_address',
      'The TRON Base58Check address has the wrong length'
    )
  }
  const payload = decoded.subarray(0, TRON_ADDRESS_BYTES)
  const suppliedChecksum = decoded.subarray(TRON_ADDRESS_BYTES)
  if (!equalBytes(checksum(payload), suppliedChecksum)) {
    throw new ChainAdapterError(
      'invalid_address',
      'The TRON Base58Check checksum is invalid'
    )
  }
  return tronAddressFromBytes(payload)
}

export function isValidTronAddress(value: string): boolean {
  try {
    decodeTronAddress(value)
    return true
  } catch {
    return false
  }
}

export function tronAddressFromPublicKey(publicKey: Uint8Array): TronAddress {
  let uncompressed: Uint8Array
  try {
    if (publicKey.byteLength === 64) {
      uncompressed = new Uint8Array(65)
      uncompressed[0] = 0x04
      uncompressed.set(publicKey, 1)
    } else {
      uncompressed = pointCompress(publicKey, false)
    }
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON account deriver returned an invalid secp256k1 public key',
      { cause: error }
    )
  }
  if (
    uncompressed.byteLength !== 65 ||
    uncompressed[0] !== 0x04 ||
    !isPoint(uncompressed)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'TRON requires an uncompressed secp256k1 public key for address derivation'
    )
  }
  const digest = keccak_256(uncompressed.subarray(1))
  const address = new Uint8Array(TRON_ADDRESS_BYTES)
  address[0] = TRON_ADDRESS_PREFIX
  address.set(digest.subarray(digest.byteLength - 20), 1)
  return tronAddressFromBytes(address)
}
