import {
  crypto,
  payments,
  script as bitcoinScript,
  Transaction
} from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'

import { ChainAdapterError } from '../foundation/errors'
import { SensitiveBytes } from '../foundation/walletCore'
import type {
  HydratedUtxo,
  UtxoSigningInput,
  UtxoSigningOutput,
  UtxoSigningRequestV1
} from './types'

const MAX_TRANSACTION_BYTES = 16 * 1024 * 1024
const MAX_INPUTS = 100_000
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

export type UtxoPrivateKeyResolver = (
  derivationPath: string
) => Promise<SensitiveBytes> | SensitiveBytes

function isHex(value: unknown, bytes?: number): value is string {
  return (
    typeof value === 'string' &&
    (bytes === undefined ? value.length > 0 : value.length === bytes * 2) &&
    value.length % 2 === 0 &&
    /^[0-9a-f]+$/u.test(value)
  )
}

function isAtomic(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value)
}

function atomic(value: string, label: string): bigint {
  if (!isAtomic(value)) {
    throw new ChainAdapterError('verification_failed', `${label} is not an integer`)
  }
  return BigInt(value)
}

function inputOutpoint(transaction: Transaction, index: number): string {
  return Buffer.from(transaction.ins[index].hash).reverse().toString('hex')
}

function assertSigningInput(value: unknown): asserts value is UtxoSigningInput {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('txid' in value) ||
    !isHex(value.txid, 32) ||
    !('vout' in value) ||
    !Number.isSafeInteger(value.vout) ||
    (value.vout as number) < 0 ||
    (value.vout as number) > 0xffff_ffff ||
    !('valueAtomic' in value) ||
    !isAtomic(value.valueAtomic) ||
    !('scriptPubKeyHex' in value) ||
    !isHex(value.scriptPubKeyHex) ||
    !('derivationPath' in value) ||
    typeof value.derivationPath !== 'string' ||
    !/^m(?:\/[0-9]+'?)+$/u.test(value.derivationPath) ||
    !('addressType' in value) ||
    !['legacy', 'nested-segwit', 'native-segwit'].includes(
      value.addressType as string
    ) ||
    !('sighashType' in value) ||
    !Number.isSafeInteger(value.sighashType) ||
    (value.sighashType as number) < 1 ||
    (value.sighashType as number) > 0xffff_ffff
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'UTXO signing input is malformed'
    )
  }
}

function assertSigningOutput(value: unknown): asserts value is UtxoSigningOutput {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('valueAtomic' in value) ||
    !isAtomic(value.valueAtomic) ||
    !('scriptPubKeyHex' in value) ||
    !isHex(value.scriptPubKeyHex)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'UTXO signing output is malformed'
    )
  }
}

function assertSighashDomain(request: UtxoSigningRequestV1): void {
  for (const [index, input] of request.inputs.entries()) {
    const baseType = input.sighashType & 0x03
    const unknownBits = input.sighashType & ~(0x03 | 0x40 | 0x80)
    const forkId = (input.sighashType & 0x40) !== 0
    if (
      input.sighashType > 0xff ||
      baseType < 1 ||
      baseType > 3 ||
      unknownBits !== 0 ||
      forkId !== (request.sighashMode === 'forkid')
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `UTXO signing input ${index} uses an invalid sighash domain`
      )
    }
  }
}

function assertSigningAccounting(request: UtxoSigningRequestV1): void {
  const outpoints = new Set<string>()
  let inputTotal = 0n
  for (const [index, input] of request.inputs.entries()) {
    const value = atomic(input.valueAtomic, `Input ${index} value`)
    if (value > MAX_UINT64) {
      throw new ChainAdapterError(
        'verification_failed',
        `UTXO signing input ${index} value exceeds uint64`
      )
    }
    const outpoint = `${input.txid}:${input.vout}`
    if (outpoints.has(outpoint)) {
      throw new ChainAdapterError(
        'verification_failed',
        'UTXO signing request contains a duplicate outpoint'
      )
    }
    outpoints.add(outpoint)
    inputTotal += value
  }
  let outputTotal = 0n
  for (const [index, output] of request.outputs.entries()) {
    const value = atomic(output.valueAtomic, `Output ${index} value`)
    if (value > MAX_UINT64) {
      throw new ChainAdapterError(
        'verification_failed',
        `UTXO signing output ${index} value exceeds uint64`
      )
    }
    outputTotal += value
  }
  if (outputTotal > inputTotal) {
    throw new ChainAdapterError(
      'verification_failed',
      'UTXO signing request outputs exceed its inputs'
    )
  }
}

export function encodeUtxoSigningRequest(
  request: UtxoSigningRequestV1
): Uint8Array {
  assertUtxoSigningRequest(request)
  return Buffer.from(JSON.stringify(request), 'utf8')
}

export function decodeUtxoSigningRequest(
  payload: Uint8Array
): UtxoSigningRequestV1 {
  if (payload.byteLength === 0 || payload.byteLength > MAX_TRANSACTION_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      'UTXO signing request is empty or oversized'
    )
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(payload).toString('utf8'))
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'UTXO signing request is not valid JSON',
      { cause: error }
    )
  }
  assertUtxoSigningRequest(value)
  return value
}

export function assertUtxoSigningRequest(
  value: unknown
): asserts value is UtxoSigningRequestV1 {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== 1 ||
    !('chainId' in value) ||
    typeof value.chainId !== 'string' ||
    !value.chainId ||
    !('networkId' in value) ||
    typeof value.networkId !== 'string' ||
    !value.networkId ||
    !('transactionVersion' in value) ||
    !Number.isSafeInteger(value.transactionVersion) ||
    (value.transactionVersion as number) < -0x8000_0000 ||
    (value.transactionVersion as number) > 0x7fff_ffff ||
    !('locktime' in value) ||
    !Number.isSafeInteger(value.locktime) ||
    (value.locktime as number) < 0 ||
    (value.locktime as number) > 0xffff_ffff ||
    !('sighashMode' in value) ||
    (value.sighashMode !== 'legacy' && value.sighashMode !== 'forkid') ||
    !('unsignedTransactionHex' in value) ||
    !isHex(value.unsignedTransactionHex) ||
    !('inputs' in value) ||
    !Array.isArray(value.inputs) ||
    value.inputs.length === 0 ||
    value.inputs.length > MAX_INPUTS ||
    !('outputs' in value) ||
    !Array.isArray(value.outputs) ||
    value.outputs.length === 0 ||
    value.outputs.length > MAX_INPUTS
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'UTXO signing request envelope is malformed'
    )
  }
  value.inputs.forEach(assertSigningInput)
  value.outputs.forEach(assertSigningOutput)
  assertSighashDomain(value as UtxoSigningRequestV1)
  assertSigningAccounting(value as UtxoSigningRequestV1)
  assertUnsignedSkeleton(value as UtxoSigningRequestV1)
}

function assertUnsignedSkeleton(request: UtxoSigningRequestV1): Transaction {
  let transaction: Transaction
  try {
    transaction = Transaction.fromHex(request.unsignedTransactionHex)
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Unsigned UTXO transaction cannot be decoded',
      { cause: error }
    )
  }
  if (transaction.toHex() !== request.unsignedTransactionHex) {
    throw new ChainAdapterError(
      'verification_failed',
      'Unsigned UTXO transaction uses a non-canonical serialization'
    )
  }
  if (
    transaction.version !== request.transactionVersion ||
    transaction.locktime !== request.locktime ||
    transaction.ins.length !== request.inputs.length ||
    transaction.outs.length !== request.outputs.length
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Unsigned UTXO transaction does not match its signing manifest'
    )
  }
  request.inputs.forEach((input, index) => {
    if (
      inputOutpoint(transaction, index) !== input.txid ||
      transaction.ins[index].index !== input.vout ||
      transaction.ins[index].script.byteLength !== 0 ||
      transaction.ins[index].witness.length !== 0
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `Unsigned UTXO input ${index} does not match its manifest`
      )
    }
  })
  request.outputs.forEach((output, index) => {
    if (
      transaction.outs[index].value !== atomic(output.valueAtomic, 'Output value') ||
      Buffer.from(transaction.outs[index].script).toString('hex') !==
        output.scriptPubKeyHex
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `Unsigned UTXO output ${index} does not match its manifest`
      )
    }
  })
  return transaction
}

export function buildUnsignedUtxoTransaction(options: {
  transactionVersion: number
  locktime?: number
  inputs: readonly HydratedUtxo[]
  outputs: readonly { value: bigint; scriptPubKey: Uint8Array }[]
  sequence: number
}): Transaction {
  if (options.inputs.length === 0 || options.outputs.length === 0) {
    throw new ChainAdapterError(
      'invalid_request',
      'A UTXO transaction requires inputs and outputs'
    )
  }
  if (
    !Number.isSafeInteger(options.transactionVersion) ||
    options.transactionVersion < -0x8000_0000 ||
    options.transactionVersion > 0x7fff_ffff ||
    !Number.isSafeInteger(options.locktime ?? 0) ||
    (options.locktime ?? 0) < 0 ||
    (options.locktime ?? 0) > 0xffff_ffff ||
    !Number.isSafeInteger(options.sequence) ||
    options.sequence < 0 ||
    options.sequence > 0xffff_ffff
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'UTXO transaction version, locktime, or sequence is invalid'
    )
  }
  const transaction = new Transaction()
  transaction.version = options.transactionVersion
  transaction.locktime = options.locktime ?? 0
  for (const input of options.inputs) {
    if (!isHex(input.txid, 32) || input.vout < 0 || input.vout > 0xffff_ffff) {
      throw new ChainAdapterError('invalid_request', 'UTXO outpoint is invalid')
    }
    transaction.addInput(
      Buffer.from(input.txid, 'hex').reverse(),
      input.vout,
      options.sequence
    )
  }
  for (const output of options.outputs) {
    if (output.value < 0n) {
      throw new ChainAdapterError('invalid_amount', 'UTXO output is negative')
    }
    transaction.addOutput(output.scriptPubKey, output.value)
  }
  return transaction
}

export function createUtxoSigningRequest(options: {
  chainId: string
  networkId: string
  transaction: Transaction
  sighashMode: UtxoSigningRequestV1['sighashMode']
  inputs: readonly HydratedUtxo[]
  sighashType: number
}): UtxoSigningRequestV1 {
  const request: UtxoSigningRequestV1 = {
    version: 1,
    chainId: options.chainId,
    networkId: options.networkId,
    transactionVersion: options.transaction.version,
    locktime: options.transaction.locktime,
    sighashMode: options.sighashMode,
    unsignedTransactionHex: options.transaction.toHex(),
    inputs: options.inputs.map((input) => ({
      txid: input.txid,
      vout: input.vout,
      valueAtomic: input.value.toString(),
      scriptPubKeyHex: Buffer.from(input.scriptPubKey).toString('hex'),
      derivationPath: input.derivationPath,
      addressType: input.addressType,
      sighashType: options.sighashType
    })),
    outputs: options.transaction.outs.map((output) => ({
      valueAtomic: output.value.toString(),
      scriptPubKeyHex: Buffer.from(output.script).toString('hex')
    }))
  }
  assertUtxoSigningRequest(request)
  return request
}

function expectedScripts(
  publicKey: Uint8Array,
  addressType: UtxoSigningInput['addressType']
): { prevout: Uint8Array; scriptCode: Uint8Array; redeem?: Uint8Array } {
  const p2pkh = payments.p2pkh({ pubkey: publicKey })
  if (!p2pkh.output) throw new Error('Unable to build P2PKH script')
  if (addressType === 'legacy') {
    return { prevout: p2pkh.output, scriptCode: p2pkh.output }
  }
  const witness = payments.p2wpkh({ pubkey: publicKey })
  if (!witness.output) throw new Error('Unable to build P2WPKH script')
  if (addressType === 'native-segwit') {
    return { prevout: witness.output, scriptCode: p2pkh.output }
  }
  const nested = payments.p2sh({ redeem: witness })
  if (!nested.output) throw new Error('Unable to build nested SegWit script')
  return {
    prevout: nested.output,
    scriptCode: p2pkh.output,
    redeem: witness.output
  }
}

function signingHash(
  transaction: Transaction,
  request: UtxoSigningRequestV1,
  input: UtxoSigningInput,
  index: number,
  scriptCode: Uint8Array
): Uint8Array {
  if (request.sighashMode === 'forkid' || input.addressType !== 'legacy') {
    return transaction.hashForWitnessV0(
      index,
      scriptCode,
      atomic(input.valueAtomic, 'Input value'),
      input.sighashType
    )
  }
  return transaction.hashForSignature(index, scriptCode, input.sighashType)
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right))
}

function encodeTransactionSignature(
  compactSignature: Uint8Array,
  hashType: number
): Uint8Array {
  // bitcoinjs-lib intentionally accepts only Bitcoin's base hash-type byte.
  // BCH's 0x40 ForkID flag is a signing-domain flag, so encode the canonical
  // DER pair with the base type and restore the committed one-byte suffix.
  const baseHashType = hashType & ~0x40
  const encoded = Uint8Array.from(
    bitcoinScript.signature.encode(compactSignature, baseHashType)
  )
  encoded[encoded.length - 1] = hashType & 0xff
  return encoded
}

function decodeTransactionSignature(signature: Uint8Array): {
  signature: Uint8Array
  hashType: number
} {
  if (signature.byteLength < 2) throw new Error('Signature is empty')
  const hashType = signature[signature.byteLength - 1]
  const normalized = Uint8Array.from(signature)
  normalized[normalized.length - 1] = hashType & ~0x40
  const decoded = bitcoinScript.signature.decode(normalized)
  return { signature: decoded.signature, hashType }
}

export async function signUtxoTransaction(
  payload: Uint8Array,
  resolvePrivateKey: UtxoPrivateKeyResolver
): Promise<Uint8Array> {
  const request = decodeUtxoSigningRequest(payload)
  const transaction = assertUnsignedSkeleton(request)
  for (const [index, input] of request.inputs.entries()) {
    const resolved = await resolvePrivateKey(input.derivationPath)
    if (!(resolved instanceof SensitiveBytes)) {
      throw new ChainAdapterError(
        'signing_failed',
        `Signer returned an invalid key for input ${index}`
      )
    }
    try {
      if (resolved.byteLength !== 32) {
        throw new ChainAdapterError(
          'signing_failed',
          `Signer returned an invalid key for input ${index}`
        )
      }
      await resolved.withBytes((privateKey) => {
        if (!ecc.isPrivate(privateKey)) {
          throw new ChainAdapterError('signing_failed', 'Signer returned an invalid key')
        }
        const publicKey = ecc.pointFromScalar(privateKey, true)
        if (!publicKey) throw new ChainAdapterError('signing_failed', 'Public key failed')
        const scripts = expectedScripts(publicKey, input.addressType)
        const prevout = Buffer.from(input.scriptPubKeyHex, 'hex')
        if (!equalBytes(prevout, scripts.prevout)) {
          throw new ChainAdapterError(
            'signing_failed',
            `Input ${index} is not controlled by the resolved derivation key`
          )
        }
        const hash = signingHash(transaction, request, input, index, scripts.scriptCode)
        const compactSignature = ecc.sign(hash, privateKey)
        const signature = encodeTransactionSignature(
          compactSignature,
          input.sighashType
        )
        if (input.addressType === 'legacy') {
          // Compile the canonical pushes directly. bitcoinjs-lib's P2PKH payment
          // helper intentionally accepts Bitcoin hash-type bytes only and rejects
          // BCH's required 0x41 SIGHASH_ALL|FORKID suffix.
          transaction.setInputScript(
            index,
            bitcoinScript.compile([signature, publicKey])
          )
        } else {
          if (input.addressType === 'nested-segwit') {
            if (!scripts.redeem) throw new Error('Missing nested SegWit redeem script')
            transaction.setInputScript(index, bitcoinScript.compile([scripts.redeem]))
          }
          transaction.setWitness(index, [signature, publicKey])
        }
      })
    } finally {
      resolved.dispose()
    }
  }
  const encoded = transaction.toBuffer()
  verifySignedUtxoTransaction(payload, encoded)
  return Uint8Array.from(encoded)
}

function readSignatureAndKey(
  transaction: Transaction,
  input: UtxoSigningInput,
  index: number
): { signature: Uint8Array; publicKey: Uint8Array; redeem?: Uint8Array } {
  if (input.addressType === 'legacy') {
    const chunks = bitcoinScript.decompile(transaction.ins[index].script)
    if (
      !chunks ||
      chunks.length !== 2 ||
      !(chunks[0] instanceof Uint8Array) ||
      !(chunks[1] instanceof Uint8Array) ||
      transaction.ins[index].witness.length !== 0
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed legacy input ${index} is malformed`
      )
    }
    if (
      !equalBytes(
        transaction.ins[index].script,
        bitcoinScript.compile([chunks[0], chunks[1]])
      )
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed legacy input ${index} uses non-minimal pushes`
      )
    }
    return { signature: chunks[0], publicKey: chunks[1] }
  }
  const witness = transaction.ins[index].witness
  if (witness.length !== 2) {
    throw new ChainAdapterError(
      'verification_failed',
      `Signed SegWit input ${index} has an invalid witness`
    )
  }
  const chunks = bitcoinScript.decompile(transaction.ins[index].script)
  if (input.addressType === 'native-segwit') {
    if (transaction.ins[index].script.byteLength !== 0) {
      throw new ChainAdapterError(
        'verification_failed',
        `Native SegWit input ${index} has a scriptSig`
      )
    }
    return { signature: witness[0], publicKey: witness[1] }
  }
  if (!chunks || chunks.length !== 1 || !(chunks[0] instanceof Uint8Array)) {
    throw new ChainAdapterError(
      'verification_failed',
      `Nested SegWit input ${index} has an invalid redeem script`
    )
  }
  if (
    !equalBytes(
      transaction.ins[index].script,
      bitcoinScript.compile([chunks[0]])
    )
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `Nested SegWit input ${index} uses a non-minimal redeem-script push`
    )
  }
  return { signature: witness[0], publicKey: witness[1], redeem: chunks[0] }
}

export function verifySignedUtxoTransaction(
  payload: Uint8Array,
  encoded: Uint8Array
): string {
  const request = decodeUtxoSigningRequest(payload)
  if (encoded.byteLength === 0 || encoded.byteLength > MAX_TRANSACTION_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed UTXO transaction is empty or oversized'
    )
  }
  let transaction: Transaction
  try {
    transaction = Transaction.fromBuffer(encoded)
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed UTXO transaction cannot be decoded',
      { cause: error }
    )
  }
  if (!equalBytes(transaction.toBuffer(), encoded)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed UTXO transaction uses a non-canonical serialization'
    )
  }
  const unsigned = assertUnsignedSkeleton(request)
  if (
    transaction.version !== unsigned.version ||
    transaction.locktime !== unsigned.locktime ||
    transaction.ins.length !== unsigned.ins.length ||
    transaction.outs.length !== unsigned.outs.length
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed UTXO transaction changed the prepared skeleton'
    )
  }
  transaction.outs.forEach((output, index) => {
    if (
      output.value !== unsigned.outs[index].value ||
      !equalBytes(output.script, unsigned.outs[index].script)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed UTXO output ${index} changed after preview`
      )
    }
  })

  request.inputs.forEach((input, index) => {
    if (
      inputOutpoint(transaction, index) !== input.txid ||
      transaction.ins[index].index !== input.vout ||
      transaction.ins[index].sequence !== unsigned.ins[index].sequence
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed UTXO input ${index} changed its outpoint or sequence`
      )
    }
    const signed = readSignatureAndKey(transaction, input, index)
    const scripts = expectedScripts(signed.publicKey, input.addressType)
    const prevout = Buffer.from(input.scriptPubKeyHex, 'hex')
    if (
      !equalBytes(prevout, scripts.prevout) ||
      (signed.redeem !== undefined &&
        (!scripts.redeem || !equalBytes(signed.redeem, scripts.redeem)))
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed UTXO input ${index} does not match the prepared prevout`
      )
    }
    let decoded: ReturnType<typeof decodeTransactionSignature>
    try {
      decoded = decodeTransactionSignature(signed.signature)
    } catch (error) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed UTXO input ${index} has a non-canonical signature`,
        { cause: error }
      )
    }
    if (decoded.hashType !== (input.sighashType & 0xff)) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed UTXO input ${index} used a different sighash type`
      )
    }
    const hash = signingHash(
      transaction,
      request,
      input,
      index,
      scripts.scriptCode
    )
    if (!ecc.verify(hash, signed.publicKey, decoded.signature, true)) {
      throw new ChainAdapterError(
        'verification_failed',
        `Signed UTXO input ${index} failed signature verification`
      )
    }
  })
  return transaction.getId()
}

export function transactionIdFromBytes(encoded: Uint8Array): string {
  try {
    const transaction = Transaction.fromBuffer(encoded)
    if (!equalBytes(transaction.toBuffer(), encoded)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Transaction bytes use a non-canonical serialization'
      )
    }
    return transaction.getId()
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'verification_failed',
      'Transaction bytes cannot be decoded for txid verification',
      { cause: error }
    )
  }
}

export function signingRequestAccounting(payload: Uint8Array): {
  chainId: string
  networkId: string
  inputCount: number
  outputCount: number
  sequences: readonly number[]
  outputScriptPubKeyHexes: readonly string[]
  outputValues: readonly bigint[]
  inputTotal: bigint
  outputTotal: bigint
  fee: bigint
  recipientAmount: bigint
  change: bigint
} {
  const request = decodeUtxoSigningRequest(payload)
  const inputTotal = request.inputs.reduce(
    (total, input) => total + atomic(input.valueAtomic, 'Input value'),
    0n
  )
  const outputTotal = request.outputs.reduce(
    (total, output) => total + atomic(output.valueAtomic, 'Output value'),
    0n
  )
  const outputValues = request.outputs.map((output) =>
    atomic(output.valueAtomic, 'Output value')
  )
  return {
    chainId: request.chainId,
    networkId: request.networkId,
    inputCount: request.inputs.length,
    outputCount: request.outputs.length,
    sequences: Transaction.fromHex(request.unsignedTransactionHex).ins.map(
      (input) => input.sequence
    ),
    outputScriptPubKeyHexes: request.outputs.map(
      (output) => output.scriptPubKeyHex
    ),
    outputValues,
    inputTotal,
    outputTotal,
    fee: inputTotal - outputTotal,
    recipientAmount: outputValues[0],
    change:
      request.outputs.length >= 2 &&
      !request.outputs[1].scriptPubKeyHex.startsWith('6a')
        ? outputValues[1]
        : 0n
  }
}

export function transactionVirtualSizeFromBytes(encoded: Uint8Array): number {
  transactionIdFromBytes(encoded)
  return Transaction.fromBuffer(encoded).virtualSize()
}

export function electrumScriptHash(scriptPubKey: Uint8Array): string {
  return Buffer.from(crypto.sha256(scriptPubKey)).reverse().toString('hex')
}
