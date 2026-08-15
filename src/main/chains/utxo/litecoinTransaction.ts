import { blake3 } from '@noble/hashes/blake3.js'
import { crypto, Transaction } from 'bitcoinjs-lib'

import { ChainAdapterError } from '../foundation/errors'

const MAX_COMPACT_SIZE = 0x0200_0000
const MAX_SIGNED_64 = (1n << 63n) - 1n
const MAX_SIGNED_32 = (1n << 31n) - 1n

export interface LitecoinMwebPegOut {
  amountAtomic: bigint
  scriptPubKey: Uint8Array
}

export interface ParsedLitecoinTransaction {
  transaction: Transaction
  txid: string
  hasMweb: boolean
  isHogEx: boolean
  isMwebOnly: boolean
  mwebInputCount: number
  mwebOutputCount: number
  mwebKernelCount: number
  mwebPegInAtomic: bigint
  mwebPegOuts: readonly LitecoinMwebPegOut[]
}

interface MwebSummary {
  inputCount: number
  outputCount: number
  kernelCount: number
  pegInAtomic: bigint
  pegOuts: LitecoinMwebPegOut[]
  firstKernelBytes: Uint8Array
}

function malformed(message: string, cause?: unknown): ChainAdapterError {
  return new ChainAdapterError(
    'verification_failed',
    `Litecoin transaction ${message}`,
    { cause }
  )
}

class ByteReader {
  readonly bytes: Uint8Array
  offset = 0

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset
  }

  readByte(label: string): number {
    this.require(1, label)
    return this.bytes[this.offset++]
  }

  readBytes(length: number, label: string): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0) {
      throw malformed(`${label} has an invalid length`)
    }
    this.require(length, label)
    const value = this.bytes.slice(this.offset, this.offset + length)
    this.offset += length
    return value
  }

  readUint16Le(label: string): number {
    const value = this.readBytes(2, label)
    return value[0] | (value[1] << 8)
  }

  readUint32Le(label: string): number {
    const value = this.readBytes(4, label)
    return (
      value[0] +
      value[1] * 0x100 +
      value[2] * 0x1_0000 +
      value[3] * 0x100_0000
    )
  }

  readUint64Le(label: string): bigint {
    const value = this.readBytes(8, label)
    let result = 0n
    for (let index = 7; index >= 0; index -= 1) {
      result = (result << 8n) | BigInt(value[index])
    }
    return result
  }

  readCompactSize(label: string): number {
    const marker = this.readByte(label)
    let value: bigint
    if (marker < 253) {
      value = BigInt(marker)
    } else if (marker === 253) {
      value = BigInt(this.readUint16Le(label))
      if (value < 253n) throw malformed(`${label} is not canonical`)
    } else if (marker === 254) {
      value = BigInt(this.readUint32Le(label))
      if (value < 0x1_0000n) throw malformed(`${label} is not canonical`)
    } else {
      value = this.readUint64Le(label)
      if (value < 0x1_0000_0000n) throw malformed(`${label} is not canonical`)
    }
    if (value > BigInt(MAX_COMPACT_SIZE)) {
      throw malformed(`${label} exceeds Litecoin Core's serialization limit`)
    }
    return Number(value)
  }

  readCoreVarInt(label: string, maximum: bigint): bigint {
    let value = 0n
    for (let bytesRead = 0; ; bytesRead += 1) {
      if (bytesRead >= 10) throw malformed(`${label} is too large`)
      const encoded = this.readByte(label)
      if (value > maximum >> 7n) throw malformed(`${label} is too large`)
      value = (value << 7n) | BigInt(encoded & 0x7f)
      if ((encoded & 0x80) === 0) return value
      if (value === maximum) throw malformed(`${label} is too large`)
      value += 1n
    }
  }

  readVector(
    label: string,
    minimumItemBytes: number,
    readItem: (index: number) => void
  ): number {
    const count = this.readCompactSize(`${label} count`)
    if (count > Math.floor(this.remaining / minimumItemBytes)) {
      throw malformed(`${label} count exceeds the remaining bytes`)
    }
    for (let index = 0; index < count; index += 1) readItem(index)
    return count
  }

  readByteVector(label: string, requireNonEmpty = false): Uint8Array {
    const length = this.readCompactSize(`${label} length`)
    if (requireNonEmpty && length === 0) {
      throw malformed(`${label} must not be empty`)
    }
    return this.readBytes(length, label)
  }

  require(length: number, label: string): void {
    if (length > this.remaining) {
      throw malformed(`${label} is truncated`)
    }
  }
}

function parseTransparentInput(reader: ByteReader): void {
  reader.readBytes(32, 'input transaction ID')
  reader.readBytes(4, 'input output index')
  reader.readByteVector('input script')
  reader.readBytes(4, 'input sequence')
}

function parseTransparentOutput(reader: ByteReader): void {
  reader.readBytes(8, 'output value')
  reader.readByteVector('output script')
}

function parseWitnesses(reader: ByteReader, inputCount: number): void {
  let hasWitness = false
  for (let input = 0; input < inputCount; input += 1) {
    reader.readVector(`input ${input} witness`, 1, (index) => {
      const item = reader.readByteVector(`input ${input} witness item ${index}`)
      if (item.byteLength > 0) hasWitness = true
    })
  }
  if (!hasWitness) throw malformed('has a superfluous witness record')
}

function parseMwebInput(reader: ByteReader): void {
  const features = reader.readByte('MWEB input features')
  reader.readBytes(32, 'MWEB input output ID')
  reader.readBytes(33, 'MWEB input commitment')
  reader.readBytes(33, 'MWEB input output public key')
  if ((features & 0x01) !== 0) {
    reader.readBytes(33, 'MWEB input stealth public key')
  }
  if ((features & 0x02) !== 0) {
    reader.readByteVector('MWEB input extra data')
  }
  reader.readBytes(64, 'MWEB input signature')
}

function parseMwebOutput(reader: ByteReader): void {
  reader.readBytes(33, 'MWEB output commitment')
  reader.readBytes(33, 'MWEB output sender public key')
  reader.readBytes(33, 'MWEB output receiver public key')
  const features = reader.readByte('MWEB output message features')
  if ((features & 0x01) !== 0) {
    reader.readBytes(33, 'MWEB output key-exchange public key')
    reader.readByte('MWEB output view tag')
    reader.readBytes(8, 'MWEB output masked value')
    reader.readBytes(16, 'MWEB output masked nonce')
  }
  if ((features & 0x02) !== 0) {
    reader.readByteVector('MWEB output extra data')
  }
  reader.readBytes(675, 'MWEB output range proof')
  reader.readBytes(64, 'MWEB output signature')
}

function parseMwebKernel(
  reader: ByteReader,
  pegOuts: LitecoinMwebPegOut[]
): bigint {
  const features = reader.readByte('MWEB kernel features')
  if ((features & 0x01) !== 0) {
    reader.readCoreVarInt('MWEB kernel fee', MAX_SIGNED_64)
  }
  let pegIn = 0n
  if ((features & 0x02) !== 0) {
    pegIn = reader.readCoreVarInt('MWEB kernel peg-in', MAX_SIGNED_64)
  }
  if ((features & 0x04) !== 0) {
    reader.readVector('MWEB kernel peg-outs', 3, () => {
      const amountAtomic = reader.readCoreVarInt(
        'MWEB kernel peg-out amount',
        MAX_SIGNED_64
      )
      const scriptPubKey = reader.readByteVector(
        'MWEB kernel peg-out script',
        true
      )
      pegOuts.push({ amountAtomic, scriptPubKey })
    })
  }
  if ((features & 0x08) !== 0) {
    reader.readCoreVarInt('MWEB kernel lock height', MAX_SIGNED_32)
  }
  if ((features & 0x10) !== 0) {
    reader.readBytes(33, 'MWEB kernel stealth excess')
  }
  if ((features & 0x20) !== 0) {
    reader.readByteVector('MWEB kernel extra data')
  }
  reader.readBytes(33, 'MWEB kernel excess')
  reader.readBytes(64, 'MWEB kernel signature')
  return pegIn
}

function parseMwebTransaction(reader: ByteReader): MwebSummary | undefined {
  const present = reader.readByte('MWEB optional marker')
  if (present === 0) return undefined
  if (present !== 1) throw malformed('MWEB optional marker is not canonical')

  reader.readBytes(32, 'MWEB kernel offset')
  reader.readBytes(32, 'MWEB stealth offset')
  const inputCount = reader.readVector('MWEB inputs', 163, () =>
    parseMwebInput(reader)
  )
  const outputCount = reader.readVector('MWEB outputs', 839, () =>
    parseMwebOutput(reader)
  )
  const pegOuts: LitecoinMwebPegOut[] = []
  let pegInAtomic = 0n
  let firstKernelBytes = new Uint8Array()
  const kernelCount = reader.readVector('MWEB kernels', 98, (index) => {
    const start = reader.offset
    pegInAtomic += parseMwebKernel(reader, pegOuts)
    if (index === 0) firstKernelBytes = reader.bytes.slice(start, reader.offset)
  })
  if (kernelCount === 0) {
    throw malformed('MWEB payload does not contain a kernel')
  }
  return {
    inputCount,
    outputCount,
    kernelCount,
    pegInAtomic,
    pegOuts,
    firstKernelBytes
  }
}

function txidFromHashBytes(hash: Uint8Array): string {
  return Buffer.from(hash).reverse().toString('hex')
}

/**
 * Parses Litecoin Core's extended transaction serialization. In particular,
 * flag 0x08 carries either a null MWEB payload (the on-chain HogEx) or a full
 * MWEB transaction. The returned bitcoinjs transaction contains only the
 * canonical inputs/outputs and witnesses, which are the only spendable surface
 * ARX exposes.
 */
export function parseLitecoinTransaction(
  encodedValue: Uint8Array
): ParsedLitecoinTransaction {
  const encoded = Uint8Array.from(encodedValue)
  if (encoded.byteLength < 10) throw malformed('bytes are truncated')

  if (encoded[4] !== 0 || (encoded[5] & 0x08) === 0) {
    let transaction: Transaction
    try {
      transaction = Transaction.fromBuffer(Buffer.from(encoded))
    } catch (error) {
      throw malformed('bytes cannot be decoded', error)
    }
    if (!Buffer.from(transaction.toBuffer()).equals(Buffer.from(encoded))) {
      throw malformed('uses a non-canonical serialization')
    }
    return {
      transaction,
      txid: transaction.getId(),
      hasMweb: false,
      isHogEx: false,
      isMwebOnly: false,
      mwebInputCount: 0,
      mwebOutputCount: 0,
      mwebKernelCount: 0,
      mwebPegInAtomic: 0n,
      mwebPegOuts: []
    }
  }

  const reader = new ByteReader(encoded)
  const version = reader.readBytes(4, 'version')
  const marker = reader.readByte('extended marker')
  const flags = reader.readByte('extended flags')
  if (marker !== 0 || flags === 0 || (flags & ~0x09) !== 0 || (flags & 0x08) === 0) {
    throw malformed('has unsupported extended flags')
  }

  const inputsStart = reader.offset
  const inputCount = reader.readVector('transparent inputs', 41, () =>
    parseTransparentInput(reader)
  )
  const inputs = encoded.slice(inputsStart, reader.offset)
  const outputsStart = reader.offset
  const outputCount = reader.readVector('transparent outputs', 9, () =>
    parseTransparentOutput(reader)
  )
  const outputs = encoded.slice(outputsStart, reader.offset)

  const witnessStart = reader.offset
  if ((flags & 0x01) !== 0) parseWitnesses(reader, inputCount)
  const witnesses = encoded.slice(witnessStart, reader.offset)
  const mweb = parseMwebTransaction(reader)
  if (!mweb && outputCount === 0) {
    throw malformed('HogEx has no transparent output')
  }
  const locktime = reader.readBytes(4, 'locktime')
  if (reader.remaining !== 0) throw malformed('contains trailing bytes')

  const transparentEncoding =
    (flags & 0x01) !== 0
      ? Buffer.concat([
          Buffer.from(version),
          Buffer.from([0, 1]),
          Buffer.from(inputs),
          Buffer.from(outputs),
          Buffer.from(witnesses),
          Buffer.from(locktime)
        ])
      : Buffer.concat([
          Buffer.from(version),
          Buffer.from(inputs),
          Buffer.from(outputs),
          Buffer.from(locktime)
        ])
  let transaction: Transaction
  try {
    transaction = Transaction.fromBuffer(transparentEncoding)
  } catch (error) {
    throw malformed('transparent inputs or outputs cannot be decoded', error)
  }
  if (!Buffer.from(transaction.toBuffer()).equals(transparentEncoding)) {
    throw malformed('transparent fields use a non-canonical serialization')
  }

  const isMwebOnly =
    mweb !== undefined && inputCount === 0 && outputCount === 0
  const txid = isMwebOnly
    ? txidFromHashBytes(blake3(mweb.firstKernelBytes))
    : txidFromHashBytes(
        crypto.hash256(
          Buffer.concat([
            Buffer.from(version),
            Buffer.from(inputs),
            Buffer.from(outputs),
            Buffer.from(locktime)
          ])
        )
      )

  return {
    transaction,
    txid,
    hasMweb: true,
    isHogEx: mweb === undefined,
    isMwebOnly,
    mwebInputCount: mweb?.inputCount ?? 0,
    mwebOutputCount: mweb?.outputCount ?? 0,
    mwebKernelCount: mweb?.kernelCount ?? 0,
    mwebPegInAtomic: mweb?.pegInAtomic ?? 0n,
    mwebPegOuts: mweb?.pegOuts ?? []
  }
}
