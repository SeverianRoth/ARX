import {
  address as bitcoinAddress,
  crypto,
  payments,
  script as bitcoinScript
} from 'bitcoinjs-lib'

import { ChainAdapterError } from '../foundation/errors'
import type {
  UtxoAddressType,
  UtxoChainDefinition,
  UtxoNetworkDefinition
} from './types'

const CASHADDR_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const CASHADDR_GENERATORS = [
  0x98f2bc8e61n,
  0x79b76d99e2n,
  0xf33e5fb3c4n,
  0xae2eabe2a8n,
  0x1e4f43e470n
] as const

export type UtxoOutputKind =
  | 'p2pkh'
  | 'p2sh'
  | 'p2sh32'
  | 'p2wpkh'
  | 'p2wsh'
  | 'p2tr'

export interface DecodedUtxoAddress {
  normalizedAddress: string
  scriptPubKey: Uint8Array
  outputKind: UtxoOutputKind
}

function invalidAddress(message: string, cause?: unknown): ChainAdapterError {
  return new ChainAdapterError('invalid_address', message, { cause })
}

function convertBits(
  values: readonly number[],
  fromBits: number,
  toBits: number,
  pad: boolean
): number[] {
  let accumulator = 0
  let bitCount = 0
  const result: number[] = []
  const maxOutput = (1 << toBits) - 1
  const maxAccumulator = (1 << (fromBits + toBits - 1)) - 1

  for (const value of values) {
    if (!Number.isInteger(value) || value < 0 || value >> fromBits !== 0) {
      throw invalidAddress('CashAddr contains an invalid data value')
    }
    accumulator = ((accumulator << fromBits) | value) & maxAccumulator
    bitCount += fromBits
    while (bitCount >= toBits) {
      bitCount -= toBits
      result.push((accumulator >> bitCount) & maxOutput)
    }
  }

  if (pad) {
    if (bitCount > 0) result.push((accumulator << (toBits - bitCount)) & maxOutput)
  } else if (
    bitCount >= fromBits ||
    ((accumulator << (toBits - bitCount)) & maxOutput) !== 0
  ) {
    throw invalidAddress('CashAddr has invalid padding')
  }
  return result
}

function cashAddrPrefixWords(prefix: string): number[] {
  return [...prefix].map((character) => character.charCodeAt(0) & 0x1f)
}

function cashAddrPolymod(values: readonly number[]): bigint {
  let checksum = 1n
  for (const value of values) {
    const high = checksum >> 35n
    checksum = ((checksum & 0x07ffffffffn) << 5n) ^ BigInt(value)
    for (let index = 0; index < CASHADDR_GENERATORS.length; index += 1) {
      if (((high >> BigInt(index)) & 1n) !== 0n) {
        checksum ^= CASHADDR_GENERATORS[index]
      }
    }
  }
  return checksum ^ 1n
}

function cashAddrChecksum(prefix: string, payload: readonly number[]): number[] {
  const polymod = cashAddrPolymod([
    ...cashAddrPrefixWords(prefix),
    0,
    ...payload,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0
  ])
  return Array.from({ length: 8 }, (_, index) =>
    Number((polymod >> BigInt(5 * (7 - index))) & 31n)
  )
}

function cashAddrSize(version: number): number {
  return [20, 24, 28, 32, 40, 48, 56, 64][version & 7] ?? 0
}

export function encodeCashAddress(
  prefix: string,
  kind: Extract<UtxoOutputKind, 'p2pkh' | 'p2sh'>,
  hash: Uint8Array
): string {
  const normalizedPrefix = prefix.toLowerCase()
  if (!/^[a-z0-9]+$/u.test(normalizedPrefix)) {
    throw invalidAddress('CashAddr prefix is invalid')
  }
  const sizeCode = [20, 24, 28, 32, 40, 48, 56, 64].indexOf(hash.byteLength)
  if (sizeCode < 0) throw invalidAddress('CashAddr hash length is unsupported')
  const version = (kind === 'p2sh' ? 8 : 0) | sizeCode
  const payload = convertBits([version, ...hash], 8, 5, true)
  const encoded = [...payload, ...cashAddrChecksum(normalizedPrefix, payload)]
    .map((value) => CASHADDR_CHARSET[value])
    .join('')
  return `${normalizedPrefix}:${encoded}`
}

export function decodeCashAddress(
  value: string,
  expectedPrefix: string
): {
  normalizedAddress: string
  kind: Extract<UtxoOutputKind, 'p2pkh' | 'p2sh'>
  hash: Uint8Array
} {
  const trimmed = value.trim()
  if (!trimmed || (trimmed !== trimmed.toLowerCase() && trimmed !== trimmed.toUpperCase())) {
    throw invalidAddress('CashAddr must use one letter case')
  }
  const lower = trimmed.toLowerCase()
  const separator = lower.lastIndexOf(':')
  const prefix = separator < 0 ? expectedPrefix.toLowerCase() : lower.slice(0, separator)
  const encoded = separator < 0 ? lower : lower.slice(separator + 1)
  if (prefix !== expectedPrefix.toLowerCase()) {
    throw invalidAddress('CashAddr belongs to a different network')
  }
  if (encoded.length < 8 || encoded.length > 120) {
    throw invalidAddress('CashAddr length is invalid')
  }
  const words = [...encoded].map((character) => {
    const index = CASHADDR_CHARSET.indexOf(character)
    if (index < 0) throw invalidAddress('CashAddr contains an invalid character')
    return index
  })
  if (cashAddrPolymod([...cashAddrPrefixWords(prefix), 0, ...words]) !== 0n) {
    throw invalidAddress('CashAddr checksum is invalid')
  }
  const payload = words.slice(0, -8)
  const decoded = Uint8Array.from(convertBits(payload, 5, 8, false))
  if (decoded.byteLength < 1) throw invalidAddress('CashAddr payload is empty')
  const version = decoded[0]
  if ((version & 0x80) !== 0 || (version >> 3) > 1) {
    throw invalidAddress('CashAddr address type is unsupported')
  }
  const hash = decoded.slice(1)
  if (hash.byteLength !== cashAddrSize(version)) {
    throw invalidAddress('CashAddr hash length does not match its version')
  }
  const kind = (version >> 3) === 0 ? 'p2pkh' : 'p2sh'
  if (
    (kind === 'p2pkh' && hash.byteLength !== 20) ||
    (kind === 'p2sh' && hash.byteLength !== 20 && hash.byteLength !== 32)
  ) {
    throw invalidAddress('Bitcoin Cash address hash length is unsupported')
  }
  return {
    normalizedAddress: encodeCashAddress(prefix, kind, hash),
    kind,
    hash
  }
}

function cashAddressFromLegacy(
  value: string,
  network: UtxoNetworkDefinition
): ReturnType<typeof decodeCashAddress> {
  if (!network.cashAddressPrefix) throw invalidAddress('CashAddr is not enabled')
  let decoded: ReturnType<typeof bitcoinAddress.fromBase58Check>
  try {
    decoded = bitcoinAddress.fromBase58Check(value)
  } catch (error) {
    throw invalidAddress('Bitcoin Cash address is malformed', error)
  }
  let kind: Extract<UtxoOutputKind, 'p2pkh' | 'p2sh'>
  if (decoded.version === network.bitcoinJs.pubKeyHash) kind = 'p2pkh'
  else if (decoded.version === network.bitcoinJs.scriptHash) kind = 'p2sh'
  else throw invalidAddress('Bitcoin Cash address belongs to a different network')
  return decodeCashAddress(
    encodeCashAddress(network.cashAddressPrefix, kind, decoded.hash),
    network.cashAddressPrefix
  )
}

export function cashAddressToLegacy(
  value: string,
  network: UtxoNetworkDefinition
): string {
  if (!network.cashAddressPrefix) throw invalidAddress('CashAddr is not enabled')
  const decoded = decodeCashAddress(value, network.cashAddressPrefix)
  if (decoded.hash.byteLength !== 20) {
    throw invalidAddress('P2SH32 CashAddr has no legacy Base58 representation')
  }
  return bitcoinAddress.toBase58Check(
    decoded.hash,
    decoded.kind === 'p2pkh'
      ? network.bitcoinJs.pubKeyHash
      : network.bitcoinJs.scriptHash
  )
}

function cashAddressScript(
  decoded: ReturnType<typeof decodeCashAddress>
): Uint8Array {
  if (decoded.kind === 'p2sh' && decoded.hash.byteLength === 32) {
    return Uint8Array.from(
      bitcoinScript.compile([
        bitcoinScript.OPS.OP_HASH256,
        decoded.hash,
        bitcoinScript.OPS.OP_EQUAL
      ])
    )
  }
  const payment =
    decoded.kind === 'p2pkh'
      ? payments.p2pkh({ hash: decoded.hash })
      : payments.p2sh({ hash: decoded.hash })
  if (!payment.output) throw invalidAddress('Unable to create Bitcoin Cash script')
  return Uint8Array.from(payment.output)
}

function decodeCashRecipient(
  value: string,
  network: UtxoNetworkDefinition
): DecodedUtxoAddress {
  if (!network.cashAddressPrefix) throw invalidAddress('CashAddr is not enabled')
  const decoded = value.includes(':') || !/^[123mn2]/u.test(value)
    ? decodeCashAddress(value, network.cashAddressPrefix)
    : cashAddressFromLegacy(value, network)
  return {
    normalizedAddress: decoded.normalizedAddress,
    scriptPubKey: cashAddressScript(decoded),
    outputKind:
      decoded.kind === 'p2sh' && decoded.hash.byteLength === 32
        ? 'p2sh32'
        : decoded.kind
  }
}

function decodeBase58Recipient(
  value: string,
  network: UtxoNetworkDefinition
): DecodedUtxoAddress | undefined {
  let decoded: ReturnType<typeof bitcoinAddress.fromBase58Check>
  try {
    decoded = bitcoinAddress.fromBase58Check(value)
  } catch {
    return undefined
  }
  let outputKind: UtxoOutputKind
  if (decoded.version === network.bitcoinJs.pubKeyHash) outputKind = 'p2pkh'
  else if (
    decoded.version === network.bitcoinJs.scriptHash ||
    network.alternateScriptHashVersions?.includes(decoded.version)
  ) outputKind = 'p2sh'
  else throw invalidAddress('Address belongs to a different network')
  let output: Uint8Array | undefined
  if (outputKind === 'p2pkh') output = payments.p2pkh({ hash: decoded.hash }).output
  else output = payments.p2sh({ hash: decoded.hash }).output
  if (!output) throw invalidAddress('Unable to create address script')
  return {
    normalizedAddress: bitcoinAddress.toBase58Check(decoded.hash, decoded.version),
    scriptPubKey: Uint8Array.from(output),
    outputKind
  }
}

function decodeSegwitRecipient(
  value: string,
  network: UtxoNetworkDefinition
): DecodedUtxoAddress {
  let decoded: ReturnType<typeof bitcoinAddress.fromBech32>
  try {
    decoded = bitcoinAddress.fromBech32(value)
  } catch (error) {
    throw invalidAddress('SegWit address is malformed', error)
  }
  if (decoded.prefix !== network.bitcoinJs.bech32) {
    throw invalidAddress('SegWit address belongs to a different network')
  }
  if (
    !(
      (decoded.version === 0 &&
        (decoded.data.length === 20 || decoded.data.length === 32)) ||
      (decoded.version === 1 && decoded.data.length === 32)
    )
  ) {
    throw invalidAddress(
      'Only standard Litecoin SegWit v0 and Taproot v1 addresses are supported; MWEB and other witness versions are rejected'
    )
  }
  const outputKind: UtxoOutputKind =
    decoded.version === 1
      ? 'p2tr'
      : decoded.data.length === 20
        ? 'p2wpkh'
        : 'p2wsh'
  const output = bitcoinScript.compile([
    bitcoinScript.number.encode(decoded.version),
    decoded.data
  ])
  return {
    normalizedAddress: bitcoinAddress.toBech32(
      decoded.data,
      decoded.version,
      decoded.prefix
    ),
    scriptPubKey: Uint8Array.from(output),
    outputKind
  }
}

export function decodeUtxoAddress(
  definition: UtxoChainDefinition,
  network: UtxoNetworkDefinition,
  value: string
): DecodedUtxoAddress {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 200) throw invalidAddress('Address is empty or too long')
  if (definition.cashTokens) return decodeCashRecipient(trimmed, network)

  const base58 = decodeBase58Recipient(trimmed, network)
  if (base58) return base58
  if (definition.chainId !== 'litecoin') {
    throw invalidAddress(`${definition.displayName} supports Base58 addresses only`)
  }
  if (/mweb/iu.test(trimmed)) {
    throw invalidAddress('Litecoin MWEB addresses are not supported and are rejected safely')
  }
  return decodeSegwitRecipient(trimmed, network)
}

export function addressFromPublicKey(
  definition: UtxoChainDefinition,
  network: UtxoNetworkDefinition,
  publicKey: Uint8Array,
  addressType: UtxoAddressType
): string {
  if (publicKey.byteLength !== 33) {
    throw invalidAddress('A compressed secp256k1 public key is required')
  }
  if (!network.supportedAddressTypes.includes(addressType)) {
    throw invalidAddress(`${addressType} is not supported on ${network.id}`)
  }
  if (definition.cashTokens) {
    if (!network.cashAddressPrefix) throw invalidAddress('CashAddr is not configured')
    return encodeCashAddress(
      network.cashAddressPrefix,
      'p2pkh',
      crypto.hash160(publicKey)
    )
  }
  const payment =
    addressType === 'legacy'
      ? payments.p2pkh({ pubkey: publicKey, network: network.bitcoinJs })
      : addressType === 'nested-segwit'
        ? payments.p2sh({
            redeem: payments.p2wpkh({
              pubkey: publicKey,
              network: network.bitcoinJs
            }),
            network: network.bitcoinJs
          })
        : payments.p2wpkh({ pubkey: publicKey, network: network.bitcoinJs })
  if (!payment.address) throw invalidAddress('Unable to derive address')
  return payment.address
}

export function scriptHashForElectrum(scriptPubKey: Uint8Array): string {
  return Buffer.from(crypto.sha256(scriptPubKey)).reverse().toString('hex')
}
