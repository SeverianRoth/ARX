import { ChainAdapterError } from '../foundation/errors'
import { isPrivate } from 'tiny-secp256k1'
import { TRON_COIN_TYPE } from './types'

export const TRON_PREPARED_FORMAT = 'tron.node-transaction-json@1'
export const TRON_SIGNED_FORMAT = 'tron.signed-node-transaction-json@1'
export const TRON_WALLET_CORE_SIGNING_INPUT = 'TW.Tron.Proto.SigningInput'
export const TRON_WALLET_CORE_SIGNING_OUTPUT = 'TW.Tron.Proto.SigningOutput'
export const TRON_WALLET_CORE_COIN_TYPE = TRON_COIN_TYPE

const MAX_PROTOBUF_BYTES = 16 * 1024 * 1024

function encodeVarint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ChainAdapterError('invalid_request', 'The protobuf length is invalid')
  }
  const output: number[] = []
  let remaining = value
  do {
    let byte = remaining % 128
    remaining = Math.floor(remaining / 128)
    if (remaining > 0) byte |= 0x80
    output.push(byte)
  } while (remaining > 0)
  return Uint8Array.from(output)
}

function field(tag: number, bytes: Uint8Array): Uint8Array {
  const key = encodeVarint((tag << 3) | 2)
  const length = encodeVarint(bytes.byteLength)
  const output = new Uint8Array(key.byteLength + length.byteLength + bytes.byteLength)
  output.set(key)
  output.set(length, key.byteLength)
  output.set(bytes, key.byteLength + length.byteLength)
  return output
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.byteLength, 0)
  if (length > MAX_PROTOBUF_BYTES) {
    throw new ChainAdapterError(
      'invalid_request',
      'The Wallet Core Tron payload exceeds the local host limit'
    )
  }
  const output = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

function encodeRawJson(rawJson: string): Uint8Array {
  const json = new TextEncoder().encode(rawJson)
  if (json.byteLength === 0 || json.byteLength > 1024 * 1024) {
    throw new ChainAdapterError(
      'signing_failed',
      'The Wallet Core TRON raw JSON has an invalid size'
    )
  }
  return json
}

/** Compiler input contains public transaction JSON only; no secret field. */
export function encodeWalletCoreTronUnsignedInput(rawJson: string): Uint8Array {
  return field(4, encodeRawJson(rawJson))
}

/**
 * Main-process signer helper. The caller owns and must wipe both the private
 * key and returned SigningInput only inside the pinned native signer boundary.
 */
export function encodeWalletCoreTronSigningInput(
  rawJson: string,
  privateKey: Uint8Array
): Uint8Array {
  if (privateKey.byteLength !== 32 || !isPrivate(privateKey)) {
    throw new ChainAdapterError(
      'signing_failed',
      'Wallet Core requires a 32-byte TRON private key'
    )
  }
  const secretField = field(2, privateKey)
  const unsignedInput = encodeWalletCoreTronUnsignedInput(rawJson)
  try {
    return concat([secretField, unsignedInput])
  } finally {
    secretField.fill(0)
    unsignedInput.fill(0)
  }
}

function readVarint(bytes: Uint8Array, start: number): {
  readonly value: number
  readonly offset: number
} {
  let value = 0
  let multiplier = 1
  let offset = start
  for (let count = 0; count < 10; count += 1) {
    if (offset >= bytes.byteLength) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned truncated protobuf data'
      )
    }
    const byte = bytes[offset]
    offset += 1
    value += (byte & 0x7f) * multiplier
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(value)) {
        throw new ChainAdapterError(
          'verification_failed',
          'Wallet Core returned an oversized protobuf integer'
        )
      }
      return { value, offset }
    }
    multiplier *= 128
  }
  throw new ChainAdapterError(
    'verification_failed',
    'Wallet Core returned an invalid protobuf varint'
  )
}

export interface WalletCorePreSigningOutput {
  readonly dataHash: Uint8Array
  readonly data: Uint8Array
  readonly error: number
  readonly errorMessage: string
}

/** Decodes TW.TxCompiler.Proto.PreSigningOutput without loading protobuf code. */
export function decodeWalletCorePreSigningOutput(
  payload: Uint8Array
): WalletCorePreSigningOutput {
  if (payload.byteLength === 0 || payload.byteLength > MAX_PROTOBUF_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned an invalid pre-signing output size'
    )
  }
  const lengthFields = new Map<number, Uint8Array>()
  const seen = new Set<number>()
  let error = 0
  let offset = 0
  while (offset < payload.byteLength) {
    const key = readVarint(payload, offset)
    offset = key.offset
    const tag = Math.floor(key.value / 8)
    const wire = key.value % 8
    if (tag < 1 || tag > 4 || seen.has(tag)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned a noncanonical pre-signing output'
      )
    }
    seen.add(tag)
    if ((tag === 1 || tag === 2 || tag === 4) && wire === 2) {
      const length = readVarint(payload, offset)
      offset = length.offset
      const end = offset + length.value
      if (end > payload.byteLength) {
        throw new ChainAdapterError(
          'verification_failed',
          'Wallet Core returned a truncated pre-signing output'
        )
      }
      lengthFields.set(tag, payload.slice(offset, end))
      offset = end
    } else if (tag === 3 && wire === 0) {
      const value = readVarint(payload, offset)
      error = value.value
      offset = value.offset
    } else {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned an invalid pre-signing protobuf field'
      )
    }
  }
  let errorMessage = ''
  try {
    if (lengthFields.has(4)) {
      errorMessage = new TextDecoder('utf-8', { fatal: true }).decode(
        lengthFields.get(4)
      )
    }
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned invalid UTF-8 in its pre-signing output',
      { cause }
    )
  }
  if (error !== 0) {
    throw new ChainAdapterError(
      'signing_failed',
      'Wallet Core rejected the TRON compiler input',
      { diagnostic: errorMessage || `Wallet Core signing error ${error}` }
    )
  }
  const dataHash = lengthFields.get(1) ?? new Uint8Array()
  if (dataHash.byteLength !== 32) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned an invalid TRON signing digest'
    )
  }
  return Object.freeze({
    dataHash,
    data: lengthFields.get(2) ?? new Uint8Array(),
    error,
    errorMessage
  })
}

export interface WalletCoreTronSigningOutput {
  readonly transactionId: Uint8Array
  readonly signature: Uint8Array
  readonly refBlockBytes: Uint8Array
  readonly refBlockHash: Uint8Array
  readonly json: string
  readonly error: number
  readonly errorMessage: string
}

export function decodeWalletCoreTronSigningOutput(
  payload: Uint8Array
): WalletCoreTronSigningOutput {
  if (payload.byteLength === 0 || payload.byteLength > MAX_PROTOBUF_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned an invalid TRON SigningOutput size'
    )
  }
  const lengthFields = new Map<number, Uint8Array>()
  let error = 0
  let offset = 0
  while (offset < payload.byteLength) {
    const key = readVarint(payload, offset)
    offset = key.offset
    const tag = Math.floor(key.value / 8)
    const wire = key.value % 8
    if (wire === 2) {
      const length = readVarint(payload, offset)
      offset = length.offset
      const end = offset + length.value
      if (end > payload.byteLength) {
        throw new ChainAdapterError(
          'verification_failed',
          'Wallet Core returned a truncated TRON SigningOutput'
        )
      }
      lengthFields.set(tag, payload.slice(offset, end))
      offset = end
    } else if (wire === 0) {
      const value = readVarint(payload, offset)
      offset = value.offset
      if (tag === 6) error = value.value
    } else {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned an unsupported TRON protobuf wire type'
      )
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const transactionId = lengthFields.get(1) ?? new Uint8Array()
  const signature = lengthFields.get(2) ?? new Uint8Array()
  const refBlockBytes = lengthFields.get(3) ?? new Uint8Array()
  const refBlockHash = lengthFields.get(4) ?? new Uint8Array()
  let json = ''
  let errorMessage = ''
  try {
    if (lengthFields.has(5)) json = decoder.decode(lengthFields.get(5))
    if (lengthFields.has(7)) errorMessage = decoder.decode(lengthFields.get(7))
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned invalid UTF-8 in TRON SigningOutput',
      { cause }
    )
  }
  if (error !== 0) {
    throw new ChainAdapterError(
      'signing_failed',
      'Wallet Core rejected the TRON signing input',
      { diagnostic: errorMessage || `Wallet Core signing error ${error}` }
    )
  }
  if (
    transactionId.byteLength !== 32 ||
    signature.byteLength !== 65 ||
    refBlockBytes.byteLength !== 2 ||
    refBlockHash.byteLength !== 8 ||
    !json
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned an incomplete TRON SigningOutput'
    )
  }
  return Object.freeze({
    transactionId,
    signature,
    refBlockBytes,
    refBlockHash,
    json,
    error,
    errorMessage
  })
}
