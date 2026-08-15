import {
  deriveSecp256k1PrivatePath,
  mnemonicToSeed,
  wipeBtcPrivateNode
} from '../../wallet/derivation'
import {
  MONERO_ENGLISH_PREFIX_LENGTH,
  MONERO_ENGLISH_WORDS
} from './englishWords'

const ED25519_SCALAR_ORDER = BigInt(
  '0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed'
)
const MAX_ACCOUNT_INDEX = 0x7fff_ffff

function crc32(input: string): number {
  let crc = 0xffff_ffff
  for (let index = 0; index < input.length; index += 1) {
    crc ^= input.charCodeAt(index)
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0)
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0
}

function reduceLittleEndianScalar(bytes: Uint8Array): Buffer {
  if (bytes.byteLength !== 32) {
    throw new Error('A Monero spend-key source must contain 32 bytes')
  }
  let scalar = 0n
  for (let index = bytes.byteLength - 1; index >= 0; index -= 1) {
    scalar = (scalar << 8n) | BigInt(bytes[index])
  }
  scalar %= ED25519_SCALAR_ORDER
  const reduced = Buffer.alloc(32)
  for (let index = 0; index < reduced.byteLength; index += 1) {
    reduced[index] = Number(scalar & 0xffn)
    scalar >>= 8n
  }
  return reduced
}

export function encodeMoneroLegacySeed(privateSpendKey: Uint8Array): string {
  if (privateSpendKey.byteLength !== 32) {
    throw new Error('A Monero legacy seed encodes exactly 32 bytes')
  }
  const words: string[] = []
  const wordCount = MONERO_ENGLISH_WORDS.length
  const bytes = Buffer.from(privateSpendKey)
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += 4) {
      const value = bytes.readUInt32LE(offset)
      const first = value % wordCount
      const second = (Math.floor(value / wordCount) + first) % wordCount
      const third =
        (Math.floor(Math.floor(value / wordCount) / wordCount) + second) %
        wordCount
      words.push(
        MONERO_ENGLISH_WORDS[first],
        MONERO_ENGLISH_WORDS[second],
        MONERO_ENGLISH_WORDS[third]
      )
    }
  } finally {
    bytes.fill(0)
  }
  const checksumSource = words
    .map((word) => word.slice(0, MONERO_ENGLISH_PREFIX_LENGTH))
    .join('')
  words.push(words[crc32(checksumSource) % words.length])
  return words.join(' ')
}

/**
 * Cake Wallet's BIP39 Monero convention. The output is an ordinary Monero
 * 25-word seed and can be restored independently of ARX.
 */
export function moneroLegacySeedFromBip39Seed(
  bip39Seed: Uint8Array,
  accountIndex = 0
): string {
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > MAX_ACCOUNT_INDEX
  ) {
    throw new Error('Monero account index is invalid')
  }
  const node = deriveSecp256k1PrivatePath(
    bip39Seed,
    `m/44'/128'/${accountIndex}'/0/0`
  )
  if (!node.privateKey) {
    wipeBtcPrivateNode(node)
    throw new Error('Monero BIP39 derivation did not produce a private key')
  }
  let reduced: Buffer | undefined
  try {
    reduced = reduceLittleEndianScalar(node.privateKey)
    return encodeMoneroLegacySeed(reduced)
  } finally {
    reduced?.fill(0)
    wipeBtcPrivateNode(node)
  }
}

export function moneroLegacySeedFromMnemonic(
  mnemonic: string,
  accountIndex = 0
): string {
  const seed = mnemonicToSeed(mnemonic)
  try {
    return moneroLegacySeedFromBip39Seed(seed, accountIndex)
  } finally {
    seed.fill(0)
  }
}
