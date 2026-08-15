import type { UtxoTokenStatus } from './types'

const TOKEN_PREFIX = 0xef
const HAS_AMOUNT = 0x10
const HAS_NFT = 0x20
const HAS_COMMITMENT_LENGTH = 0x40
const RESERVED_BIT = 0x80
const MAX_COMMITMENT_BYTES = 40
const MAX_TOKEN_AMOUNT = 0x7fff_ffff_ffff_ffffn

interface CompactSizeResult {
  value: bigint
  nextOffset: number
}

export interface CashTokenPrefixResult {
  status: Extract<UtxoTokenStatus, 'none' | 'present' | 'malformed'>
  lockingBytecode: Uint8Array
  categoryHex?: string
  amount?: bigint
  nftCapability?: 'none' | 'mutable' | 'minting'
  commitmentHex?: string
}

function readCompactSize(bytes: Uint8Array, offset: number): CompactSizeResult {
  if (offset >= bytes.byteLength) throw new Error('missing CompactSize')
  const marker = bytes[offset]
  if (marker < 0xfd) return { value: BigInt(marker), nextOffset: offset + 1 }
  const width = marker === 0xfd ? 2 : marker === 0xfe ? 4 : 8
  if (offset + 1 + width > bytes.byteLength) throw new Error('truncated CompactSize')
  let value = 0n
  for (let index = 0; index < width; index += 1) {
    value |= BigInt(bytes[offset + 1 + index]) << BigInt(index * 8)
  }
  if (
    (marker === 0xfd && value < 0xfdn) ||
    (marker === 0xfe && value <= 0xffffn) ||
    (marker === 0xff && value <= 0xffff_ffffn)
  ) {
    throw new Error('non-minimal CompactSize')
  }
  return { value, nextOffset: offset + 1 + width }
}

/**
 * Parses the consensus CashTokens prefix without interpreting the underlying
 * locking bytecode. Any malformed 0xef-prefixed output is kept unspendable.
 */
export function parseCashTokenPrefix(scriptPubKey: Uint8Array): CashTokenPrefixResult {
  if (scriptPubKey[0] !== TOKEN_PREFIX) {
    return { status: 'none', lockingBytecode: Uint8Array.from(scriptPubKey) }
  }
  try {
    let offset = 1
    if (scriptPubKey.byteLength < offset + 33) throw new Error('truncated prefix')
    const category = scriptPubKey.slice(offset, offset + 32)
    offset += 32
    const bitfield = scriptPubKey[offset]
    offset += 1
    if ((bitfield & RESERVED_BIT) !== 0) throw new Error('reserved bit set')

    const hasAmount = (bitfield & HAS_AMOUNT) !== 0
    const hasNft = (bitfield & HAS_NFT) !== 0
    const hasCommitment = (bitfield & HAS_COMMITMENT_LENGTH) !== 0
    const capability = bitfield & 0x0f
    if (!hasNft && capability !== 0) throw new Error('capability without NFT')
    if (hasNft && capability > 2) throw new Error('unknown NFT capability')
    if (hasCommitment && !hasNft) throw new Error('commitment without NFT')
    if (!hasAmount && !hasNft) throw new Error('empty token prefix')

    let commitment: Uint8Array | undefined
    if (hasCommitment) {
      const length = readCompactSize(scriptPubKey, offset)
      offset = length.nextOffset
      if (length.value < 1n || length.value > BigInt(MAX_COMMITMENT_BYTES)) {
        throw new Error('invalid commitment length')
      }
      const size = Number(length.value)
      if (offset + size > scriptPubKey.byteLength) throw new Error('truncated commitment')
      commitment = scriptPubKey.slice(offset, offset + size)
      offset += size
    }

    let amount: bigint | undefined
    if (hasAmount) {
      const encoded = readCompactSize(scriptPubKey, offset)
      offset = encoded.nextOffset
      if (encoded.value < 1n || encoded.value > MAX_TOKEN_AMOUNT) {
        throw new Error('invalid token amount')
      }
      amount = encoded.value
    }

    if (offset >= scriptPubKey.byteLength) throw new Error('missing locking bytecode')
    const nftCapability = !hasNft
      ? undefined
      : capability === 0
        ? 'none'
        : capability === 1
          ? 'mutable'
          : 'minting'
    return {
      status: 'present',
      lockingBytecode: scriptPubKey.slice(offset),
      categoryHex: Buffer.from(category).reverse().toString('hex'),
      amount,
      nftCapability,
      commitmentHex: commitment ? Buffer.from(commitment).toString('hex') : undefined
    }
  } catch {
    return { status: 'malformed', lockingBytecode: Uint8Array.from(scriptPubKey) }
  }
}
