import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { recover } from 'tiny-secp256k1'

import { ChainAdapterError } from '../foundation/errors'
import {
  decodeTronAddress,
  tronAddressFromBytes,
  tronAddressFromPublicKey
} from './address'
import { parseTronJson, stringifyTronJson } from './json'

const HEX = /^[0-9a-fA-F]*$/u
const TRANSACTION_ID = /^[0-9a-fA-F]{64}$/u
const SIGNATURE = /^[0-9a-fA-F]{130}$/u
const ATOMIC = /^(?:0|[1-9][0-9]*)$/u
const MAX_UINT256 = (1n << 256n) - 1n
const MAX_SIGNING_JSON_BYTES = 1024 * 1024

export type TronJsonObject = Record<string, unknown>

export interface ValidatedTronTransaction {
  readonly transaction: TronJsonObject
  readonly signingJson: string
  readonly transactionId: string
  readonly rawDataHex: string
  readonly rawDataBytes: Uint8Array
  readonly refBlockBytes: string
  readonly refBlockHash: string
  readonly timestampMs: bigint
  readonly expirationMs: bigint
  readonly feeLimit: bigint
  readonly transactionType: 'TransferContract' | 'TriggerSmartContract'
}

export type TronTransactionExpectation =
  | {
      readonly type: 'TransferContract'
      readonly ownerHex: string
      readonly toHex: string
      readonly amount: bigint
      readonly memoHex?: string
    }
  | {
      readonly type: 'TriggerSmartContract'
      readonly ownerHex: string
      readonly contractHex: string
      readonly dataHex: string
      readonly feeLimit: bigint
      readonly memoHex?: string
    }

export function asObject(value: unknown, label: string): TronJsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} must be a JSON object`
    )
  }
  return value as TronJsonObject
}

export function asArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new ChainAdapterError('verification_failed', `${label} must be an array`)
  }
  return value
}

export function asString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new ChainAdapterError('verification_failed', `${label} must be a string`)
  }
  return value
}

export function parseInteger(
  value: unknown,
  label: string,
  options: { readonly signed?: boolean; readonly maximum?: bigint } = {}
): bigint {
  let decimal: string
  if (typeof value === 'string') {
    decimal = value
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    decimal = String(value)
  } else {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} is not an exact integer`
    )
  }
  const pattern = options.signed ? /^-?(?:0|[1-9][0-9]*)$/u : ATOMIC
  if (!pattern.test(decimal)) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} is not an exact integer`
    )
  }
  const result = BigInt(decimal)
  if (options.maximum !== undefined && result > options.maximum) {
    throw new ChainAdapterError('invalid_amount', `${label} exceeds its protocol limit`)
  }
  return result
}

export function parseAtomicAmount(value: string, label = 'Amount'): bigint {
  if (!ATOMIC.test(value)) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} must be a non-negative base-unit integer`
    )
  }
  return BigInt(value)
}

export function decodeHex(
  value: string,
  label: string,
  expectedBytes?: number
): Uint8Array {
  const normalized = value.replace(/^0x/u, '')
  if (
    normalized.length % 2 !== 0 ||
    !HEX.test(normalized) ||
    (expectedBytes !== undefined && normalized.length !== expectedBytes * 2)
  ) {
    throw new ChainAdapterError('verification_failed', `${label} is malformed`)
  }
  return Buffer.from(normalized, 'hex')
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function encodeTrc20TransferData(
  recipient: string,
  amount: bigint
): string {
  if (amount < 0n || amount > MAX_UINT256) {
    throw new ChainAdapterError(
      'invalid_amount',
      'The TRC-20 amount does not fit uint256'
    )
  }
  const address = decodeTronAddress(recipient)
  return `a9059cbb${address.hex.padStart(64, '0')}${amount
    .toString(16)
    .padStart(64, '0')}`
}

export function decodeAbiUint256(value: string, label: string): bigint {
  const bytes = decodeHex(value, label)
  if (bytes.byteLength !== 32) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} must contain one ABI uint256 word`
    )
  }
  return BigInt(`0x${Buffer.from(bytes).toString('hex')}`)
}

export function decodeAbiString(value: string, label: string): string {
  const bytes = decodeHex(value, label)
  if (bytes.byteLength === 32) {
    const end = bytes.indexOf(0)
    if (
      end !== -1 &&
      bytes.subarray(end).some((byte) => byte !== 0)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `${label} has nonzero bytes after its terminator`
      )
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(
        end === -1 ? bytes : bytes.subarray(0, end)
      )
    } catch (cause) {
      throw new ChainAdapterError(
        'verification_failed',
        `${label} is not valid UTF-8`,
        { cause }
      )
    }
  }
  if (bytes.byteLength < 64 || bytes.byteLength % 32 !== 0) {
    throw new ChainAdapterError('verification_failed', `${label} is not ABI text`)
  }
  const offset = Number(BigInt(`0x${Buffer.from(bytes.subarray(0, 32)).toString('hex')}`))
  if (offset !== 32) {
    throw new ChainAdapterError('verification_failed', `${label} has an invalid ABI offset`)
  }
  const length = Number(
    BigInt(`0x${Buffer.from(bytes.subarray(offset, offset + 32)).toString('hex')}`)
  )
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    offset + 32 + length > bytes.byteLength
  ) {
    throw new ChainAdapterError('verification_failed', `${label} has an invalid ABI length`)
  }
  const paddedLength = Math.ceil(length / 32) * 32
  if (
    bytes.byteLength !== offset + 32 + paddedLength ||
    bytes
      .subarray(offset + 32 + length)
      .some((byte) => byte !== 0)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} has noncanonical ABI padding`
    )
  }
  try {
    return new TextDecoder('utf-8', { fatal: true })
      .decode(bytes.subarray(offset + 32, offset + 32 + length))
  } catch (error) {
    throw new ChainAdapterError('verification_failed', `${label} is not valid UTF-8`, {
      cause: error
    })
  }
}

function normalizedHexAddress(value: unknown, label: string): string {
  return decodeTronAddress(asString(value, label)).hex
}

function transactionContract(transaction: TronJsonObject): {
  type: string
  value: TronJsonObject
  permissionId: bigint
} {
  const rawData = asObject(transaction.raw_data, 'TRON raw_data')
  const contracts = asArray(rawData.contract, 'TRON raw_data.contract')
  if (contracts.length !== 1) {
    throw new ChainAdapterError(
      'verification_failed',
      'TRON transactions must contain exactly one contract'
    )
  }
  const contract = asObject(contracts[0], 'TRON contract')
  const permissionId =
    contract.Permission_id === undefined && contract.permission_id === undefined
      ? 0n
      : parseInteger(
          contract.Permission_id ?? contract.permission_id,
          'TRON permission ID'
        )
  if (permissionId !== 0n) {
    throw new ChainAdapterError(
      'unsupported',
      'TRON active-permission and multisignature transactions are not implemented'
    )
  }
  const parameter = asObject(contract.parameter, 'TRON contract parameter')
  const type = asString(contract.type, 'TRON contract type')
  const typeUrl = asString(parameter.type_url, 'TRON contract type URL')
  if (typeUrl !== `type.googleapis.com/protocol.${type}`) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON contract type URL does not match its declared type'
    )
  }
  return {
    type,
    value: asObject(parameter.value, 'TRON contract value'),
    permissionId
  }
}

export function validateUnsignedTronTransaction(
  value: unknown,
  expected: TronTransactionExpectation,
  nowMs: number
): ValidatedTronTransaction {
  const transaction = asObject(value, 'TRON unsigned transaction')
  if (
    transaction.signature !== undefined &&
    asArray(transaction.signature, 'TRON unsigned signatures').length !== 0
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON node returned an already-signed transaction'
    )
  }
  const transactionId = asString(transaction.txID, 'TRON transaction ID').toLowerCase()
  if (!TRANSACTION_ID.test(transactionId)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON transaction ID is malformed'
    )
  }
  const rawDataHex = asString(transaction.raw_data_hex, 'TRON raw_data_hex').toLowerCase()
  const rawDataBytes = decodeHex(rawDataHex, 'TRON raw_data_hex')
  if (rawDataBytes.byteLength === 0 || sha256Hex(rawDataBytes) !== transactionId) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON transaction ID does not match raw_data_hex'
    )
  }
  const rawData = asObject(transaction.raw_data, 'TRON raw_data')
  const refBlockBytes = asString(
    rawData.ref_block_bytes,
    'TRON reference block bytes'
  ).toLowerCase()
  const refBlockHash = asString(
    rawData.ref_block_hash,
    'TRON reference block hash'
  ).toLowerCase()
  decodeHex(refBlockBytes, 'TRON reference block bytes', 2)
  decodeHex(refBlockHash, 'TRON reference block hash', 8)
  const timestampMs = parseInteger(rawData.timestamp, 'TRON timestamp')
  const expirationMs = parseInteger(rawData.expiration, 'TRON expiration')
  const now = BigInt(nowMs)
  if (
    expirationMs <= now + 1_000n ||
    expirationMs <= timestampMs ||
    expirationMs - timestampMs > 86_400_000n ||
    timestampMs > now + 300_000n
  ) {
    throw new ChainAdapterError(
      'stale_state',
      'The TRON node returned a stale or invalid transaction expiration'
    )
  }
  const feeLimit =
    rawData.fee_limit === undefined
      ? 0n
      : parseInteger(rawData.fee_limit, 'TRON fee limit')
  const contract = transactionContract(transaction)
  if (contract.type !== expected.type) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON node changed the requested transaction type'
    )
  }
  if (expected.type === 'TransferContract') {
    if (
      normalizedHexAddress(contract.value.owner_address, 'TRON owner address') !==
        expected.ownerHex ||
      normalizedHexAddress(contract.value.to_address, 'TRON recipient address') !==
        expected.toHex ||
      parseInteger(contract.value.amount, 'TRON transfer amount') !== expected.amount ||
      feeLimit !== 0n
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TRON node changed the requested TRX transfer'
      )
    }
    const actualMemo =
      rawData.data === undefined
        ? undefined
        : asString(rawData.data, 'TRON transaction memo').toLowerCase()
    if (actualMemo !== expected.memoHex?.toLowerCase()) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TRON node changed the requested transaction memo'
      )
    }
  } else if (
    normalizedHexAddress(contract.value.owner_address, 'TRON owner address') !==
      expected.ownerHex ||
    normalizedHexAddress(
      contract.value.contract_address,
      'TRON smart-contract address'
    ) !== expected.contractHex ||
    asString(contract.value.data, 'TRON smart-contract data').toLowerCase() !==
      expected.dataHex.toLowerCase() ||
    parseInteger(contract.value.call_value ?? 0, 'TRON call value') !== 0n ||
    parseInteger(
      contract.value.call_token_value ?? 0,
      'TRON call token value'
    ) !== 0n ||
    parseInteger(contract.value.token_id ?? 0, 'TRON call token ID') !== 0n ||
    (rawData.data === undefined
      ? undefined
      : asString(rawData.data, 'TRON transaction memo').toLowerCase()) !==
      expected.memoHex?.toLowerCase() ||
    feeLimit !== expected.feeLimit
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON node changed the requested TRC-20 transfer'
    )
  }

  const signingTransaction: TronJsonObject = {
    raw_data: rawData,
    raw_data_hex: rawDataHex,
    txID: transactionId,
    visible: false
  }
  const signingJson = stringifyTronJson(signingTransaction)
  if (Buffer.byteLength(signingJson, 'utf8') > MAX_SIGNING_JSON_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON signing transaction exceeds Wallet Core limits'
    )
  }
  return Object.freeze({
    transaction: signingTransaction,
    signingJson,
    transactionId,
    rawDataHex,
    rawDataBytes,
    refBlockBytes,
    refBlockHash,
    timestampMs,
    expirationMs,
    feeLimit,
    transactionType: expected.type
  })
}

export function verifySignedTronTransaction(options: {
  readonly encoded: Uint8Array
  readonly expectedTransactionId: string
  readonly expectedRawDataHex: string
  readonly expectedRawData: unknown
}): TronJsonObject {
  if (options.encoded.byteLength === 0 || options.encoded.byteLength > 2 * 1024 * 1024) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TRON transaction has an invalid size'
    )
  }
  let value: unknown
  try {
    value = parseTronJson(
      new TextDecoder('utf-8', { fatal: true }).decode(options.encoded)
    )
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer returned malformed TRON transaction JSON',
      { cause: error }
    )
  }
  const signed = asObject(value, 'Signed TRON transaction')
  const transactionId = asString(signed.txID, 'Signed TRON transaction ID').toLowerCase()
  const rawDataHex = asString(signed.raw_data_hex, 'Signed TRON raw_data_hex').toLowerCase()
  if (
    transactionId !== options.expectedTransactionId.toLowerCase() ||
    rawDataHex !== options.expectedRawDataHex.toLowerCase() ||
    sha256Hex(decodeHex(rawDataHex, 'Signed TRON raw_data_hex')) !== transactionId ||
    !isDeepStrictEqual(signed.raw_data, options.expectedRawData)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TRON transaction does not match the prepared raw data'
    )
  }
  const signatures = asArray(signed.signature, 'Signed TRON signatures')
  if (signatures.length !== 1) {
    throw new ChainAdapterError(
      'unsupported',
      'ARX currently requires exactly one TRON transaction signature'
    )
  }
  const signature = asString(signatures[0], 'TRON signature')
  if (!SIGNATURE.test(signature) || !/[01]$/u.test(signature.toLowerCase())) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON signature is not a 65-byte r-s-v signature'
    )
  }
  if (signed.visible !== undefined && signed.visible !== false) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TRON transaction changed address-encoding mode'
    )
  }
  const signatureBytes = decodeHex(signature, 'TRON signature', 65)
  let publicKey: Uint8Array | null
  try {
    publicKey = recover(
      decodeHex(transactionId, 'TRON transaction hash', 32),
      signatureBytes.subarray(0, 64),
      signatureBytes[64] as 0 | 1,
      false
    )
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON signature cannot recover a secp256k1 public key',
      { cause }
    )
  }
  const owner = decodeTronAddress(
    asString(
      transactionContract(signed).value.owner_address,
      'Signed TRON owner address'
    )
  )
  if (!publicKey || tronAddressFromPublicKey(publicKey).hex !== owner.hex) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON signature does not belong to the transaction owner'
    )
  }
  return signed
}

function varintSize(value: number): number {
  let remaining = value
  let size = 1
  while (remaining >= 0x80) {
    size += 1
    remaining = Math.floor(remaining / 128)
  }
  return size
}

export function signedTronTransactionBytes(rawDataBytes: number): bigint {
  if (!Number.isSafeInteger(rawDataBytes) || rawDataBytes < 1) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON raw transaction size is invalid'
    )
  }
  // Transaction.raw_data + one 65-byte signature + java-tron's fixed
  // MAX_RESULT_SIZE_IN_TX allowance used for Bandwidth accounting.
  return BigInt(
    1 + varintSize(rawDataBytes) + rawDataBytes + 1 + 1 + 65 + 64
  )
}

export function topicToTronAddress(value: string): string {
  const bytes = decodeHex(value, 'TRC-20 event address', 32)
  const payload = new Uint8Array(21)
  payload[0] = 0x41
  payload.set(bytes.subarray(12), 1)
  return tronAddressFromBytes(payload).base58
}
