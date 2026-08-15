import { createHash } from 'node:crypto'

import { bech32 } from '@scure/base'

import { ChainAdapterError } from '../foundation/errors'

export type ThorMayaAddressPrefix = 'thor' | 'maya'

function accountHash(publicKey: Uint8Array): Buffer {
  if (
    publicKey.byteLength !== 33 ||
    (publicKey[0] !== 0x02 && publicKey[0] !== 0x03)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'THORChain/MAYAChain derivation requires a compressed secp256k1 public key'
    )
  }
  return createHash('ripemd160')
    .update(createHash('sha256').update(publicKey).digest())
    .digest()
}

export function thorMayaAddressFromPublicKey(
  publicKey: Uint8Array,
  prefix: ThorMayaAddressPrefix
): string {
  const hash = accountHash(publicKey)
  try {
    return bech32.encode(prefix, bech32.toWords(hash))
  } finally {
    hash.fill(0)
  }
}

export function normalizeThorMayaAddress(
  address: string,
  prefix: ThorMayaAddressPrefix
): string {
  const candidate = address.trim()
  try {
    const decoded = bech32.decode(candidate as `${string}1${string}`)
    const payload = bech32.fromWords(decoded.words)
    if (decoded.prefix !== prefix || payload.byteLength !== 20) {
      throw new Error('wrong address network or payload length')
    }
    return bech32.encode(prefix, decoded.words)
  } catch (error) {
    throw new ChainAdapterError(
      'invalid_address',
      `Enter a valid ${prefix === 'thor' ? 'THORChain' : 'MAYAChain'} mainnet address`,
      { cause: error }
    )
  }
}

export function thorMayaAddressPayload(
  address: string,
  prefix: ThorMayaAddressPrefix
): Uint8Array {
  const normalized = normalizeThorMayaAddress(address, prefix)
  const decoded = bech32.decode(normalized as `${string}1${string}`)
  const payload = bech32.fromWords(decoded.words)
  if (payload.byteLength !== 20) {
    throw new ChainAdapterError(
      'invalid_address',
      'THORChain/MAYAChain account payload must be 20 bytes'
    )
  }
  return Uint8Array.from(payload)
}
