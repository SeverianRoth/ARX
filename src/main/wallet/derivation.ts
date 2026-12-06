import { createHash, createHmac, randomBytes } from 'node:crypto'

import { BIP32Factory, type BIP32Interface } from 'bip32'
import {
  initEccLib,
  networks,
  payments,
  type Network as BitcoinNetwork
} from 'bitcoinjs-lib'
import { computeAddress, hexlify } from 'ethers'
import {
  entropyToMnemonic,
  mnemonicToEntropy,
  mnemonicToSeedSync,
  validateMnemonic as validateBip39Mnemonic,
  wordlists
} from 'bip39'
import { Keypair } from '@solana/web3.js'
import * as ecc from 'tiny-secp256k1'

import {
  BTC_ADDRESS_TYPES,
  type BtcAddressType,
  type BtcPublicAccount,
  type WalletPublicProfile
} from '../../shared/wallet'

const bip32 = BIP32Factory(ecc)
initEccLib(ecc)

const BIP39_ENTROPY_STRENGTHS = [128, 160, 192, 224, 256] as const
const MAX_DERIVATION_INDEX = 0x7fff_ffff

const BITCOIN_PURPOSE: Record<BtcAddressType, number> = {
  taproot: 86,
  nativeSegwit: 84,
  nestedSegwit: 49,
  legacy: 44
}

export function normalizeMnemonic(mnemonic: string): string {
  return mnemonic
    .normalize('NFKD')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ')
}

function toXOnly(publicKey: Uint8Array): Uint8Array {
  return publicKey.length === 32 ? publicKey : publicKey.slice(1, 33)
}

function getBitcoinAddress(
  node: Pick<BIP32Interface, 'publicKey'>,
  addressType: BtcAddressType,
  network: BitcoinNetwork = networks.bitcoin
): string {
  const publicKey = Buffer.from(node.publicKey)
  let address: string | undefined

  if (addressType === 'taproot') {
    address = payments.p2tr({
      internalPubkey: toXOnly(publicKey),
      network
    }).address
  } else if (addressType === 'nativeSegwit') {
    address = payments.p2wpkh({ pubkey: publicKey, network }).address
  } else if (addressType === 'nestedSegwit') {
    address = payments.p2sh({
      redeem: payments.p2wpkh({ pubkey: publicKey, network }),
      network
    }).address
  } else {
    address = payments.p2pkh({ pubkey: publicKey, network }).address
  }

  if (!address) {
    throw new Error(`Unable to derive ${addressType} Bitcoin address`)
  }
  return address
}

export function generateMnemonic(strength = 128): string {
  if (
    !Number.isSafeInteger(strength) ||
    !(BIP39_ENTROPY_STRENGTHS as readonly number[]).includes(strength)
  ) {
    throw new Error('BIP39 entropy strength must be 128, 160, 192, 224, or 256 bits')
  }
  const entropy = randomBytes(strength / 8)
  try {
    return entropyToMnemonic(entropy, wordlists.english)
  } finally {
    entropy.fill(0)
  }
}

export function validateMnemonic(mnemonic: string): boolean {
  return validateBip39Mnemonic(normalizeMnemonic(mnemonic), wordlists.english)
}

export function mnemonicToSeed(mnemonic: string): Buffer {
  const normalized = normalizeMnemonic(mnemonic)
  if (!validateBip39Mnemonic(normalized, wordlists.english)) {
    throw new Error('Invalid BIP39 recovery phrase')
  }
  return mnemonicToSeedSync(normalized)
}

export function mnemonicToEntropyBytes(mnemonic: string): Buffer {
  const normalized = normalizeMnemonic(mnemonic)
  if (!validateBip39Mnemonic(normalized, wordlists.english)) {
    throw new Error('Invalid BIP39 recovery phrase')
  }
  return Buffer.from(mnemonicToEntropy(normalized, wordlists.english), 'hex')
}

export function wipeBtcPrivateNode(node: BIP32Interface): void {
  node.privateKey?.fill(0)
  node.chainCode.fill(0)
}

export function deriveSecp256k1PrivatePath(
  seed: Uint8Array,
  path: string,
  network: BitcoinNetwork = networks.bitcoin
): BIP32Interface {
  const ownedSeed = Buffer.from(seed)
  let node: BIP32Interface | null = null
  try {
    node = bip32.fromSeed(ownedSeed, network)
    const segments = path.split('/')
    if (segments.shift() !== 'm') {
      throw new Error('Private derivation requires an absolute path')
    }
    for (const segment of segments) {
      const hardened = segment.endsWith("'")
      const value = Number.parseInt(
        hardened ? segment.slice(0, -1) : segment,
        10
      )
      if (!Number.isSafeInteger(value) || value < 0 || value >= 0x8000_0000) {
        throw new Error('Private derivation path contains an invalid index')
      }
      const parent: BIP32Interface = node
      node = hardened
        ? parent.deriveHardened(value)
        : parent.derive(value)
      wipeBtcPrivateNode(parent)
    }
    if (!node) {
      throw new Error('Private derivation did not produce a key')
    }
    return node
  } catch (error) {
    if (node) wipeBtcPrivateNode(node)
    throw error
  } finally {
    ownedSeed.fill(0)
  }
}

export function getBtcAccountPath(
  addressType: BtcAddressType,
  accountIndex = 0,
  coinType = 0
): string {
  assertDerivationIndex(accountIndex, 'Bitcoin account')
  if (coinType !== 0 && coinType !== 1) {
    throw new Error('Bitcoin coin type must be mainnet (0) or testnet (1)')
  }
  return `m/${BITCOIN_PURPOSE[addressType]}'/${coinType}'/${accountIndex}'`
}

export function getBtcAddressPath(
  addressType: BtcAddressType,
  accountIndex = 0,
  change = 0,
  addressIndex = 0,
  coinType = 0
): string {
  assertDerivationIndex(addressIndex, 'Bitcoin address')
  if (change !== 0 && change !== 1) {
    throw new Error('Bitcoin change branch must be 0 or 1')
  }
  return `${getBtcAccountPath(addressType, accountIndex, coinType)}/${change}/${addressIndex}`
}

export function deriveBtcPublicAccount(
  seed: Uint8Array,
  addressType: BtcAddressType,
  accountIndex = 0,
  network: BitcoinNetwork = networks.bitcoin,
  coinType = 0
): BtcPublicAccount {
  const accountPath = getBtcAccountPath(addressType, accountIndex, coinType)
  const account = deriveSecp256k1PrivatePath(seed, accountPath, network)
  try {
    return {
      addressType,
      accountPath,
      xpub: account.neutered().toBase58(),
      receiveIndex: 0
    }
  } finally {
    wipeBtcPrivateNode(account)
  }
}

const MAX_CACHED_XPUB_BRANCHES = 64
const cachedXpubBranches = new Map<string, BIP32Interface>()

function getXpubBranchNode(
  xpub: string,
  change: 0 | 1,
  network: BitcoinNetwork
): BIP32Interface {
  const key = `${network.bech32 ?? ''}:${network.pubKeyHash}:${xpub}:${change}`
  const existing = cachedXpubBranches.get(key)
  if (existing) return existing
  const branch = bip32.fromBase58(xpub, network).derive(change)
  if (cachedXpubBranches.size >= MAX_CACHED_XPUB_BRANCHES) {
    const oldest = cachedXpubBranches.keys().next().value
    if (oldest !== undefined) cachedXpubBranches.delete(oldest)
  }
  cachedXpubBranches.set(key, branch)
  return branch
}

export function deriveBtcAddressFromXpub(
  account: Pick<BtcPublicAccount, 'addressType' | 'xpub'>,
  change = 0,
  addressIndex = 0,
  network: BitcoinNetwork = networks.bitcoin
): string {
  if (change !== 0 && change !== 1) {
    throw new Error('Bitcoin change branch must be 0 or 1')
  }
  if (!Number.isSafeInteger(addressIndex) || addressIndex < 0) {
    throw new Error('Bitcoin address index must be a non-negative integer')
  }

  const child = getXpubBranchNode(account.xpub, change, network).derive(
    addressIndex
  )
  return getBitcoinAddress(child, account.addressType, network)
}

export function deriveBtcPublicKeyFromXpub(
  account: Pick<BtcPublicAccount, 'xpub'>,
  change = 0,
  addressIndex = 0,
  network: BitcoinNetwork = networks.bitcoin
): Uint8Array {
  if (change !== 0 && change !== 1) {
    throw new Error('Bitcoin change branch must be 0 or 1')
  }
  if (!Number.isSafeInteger(addressIndex) || addressIndex < 0) {
    throw new Error('Bitcoin address index must be a non-negative integer')
  }
  return Uint8Array.from(
    getXpubBranchNode(account.xpub, change, network).derive(addressIndex)
      .publicKey
  )
}

export function deriveBtcPrivateNode(
  seed: Uint8Array,
  addressType: BtcAddressType,
  accountIndex = 0,
  change = 0,
  addressIndex = 0,
  coinType = 0,
  network: BitcoinNetwork = networks.bitcoin
): BIP32Interface {
  return deriveSecp256k1PrivatePath(
    seed,
    getBtcAddressPath(addressType, accountIndex, change, addressIndex, coinType),
    network
  )
}

export function deriveEvmPrivateKey(
  seed: Uint8Array,
  addressIndex = 0
): Buffer {
  assertDerivationIndex(addressIndex, 'EVM address')
  const node = deriveSecp256k1PrivatePath(
    seed,
    `m/44'/60'/0'/0/${addressIndex}`
  )
  try {
    if (!node.privateKey) {
      throw new Error('EVM private derivation did not produce a key')
    }
    return Buffer.from(node.privateKey)
  } finally {
    wipeBtcPrivateNode(node)
  }
}

export function deriveEvmAddress(seed: Uint8Array, addressIndex = 0): string {
  const privateKey = deriveEvmPrivateKey(seed, addressIndex)
  try {
    const publicKey = ecc.pointFromScalar(privateKey, false)
    if (!publicKey) {
      throw new Error('EVM public key derivation failed')
    }
    return computeAddress(hexlify(publicKey))
  } finally {
    privateKey.fill(0)
  }
}

const SLIP0010_ED25519_CURVE = Buffer.from('ed25519 seed', 'utf8')
const HARDENED_OFFSET = 0x8000_0000

/**
 * Pure Buffer SLIP-0010 Ed25519 hardened path derivation. Avoids converting the
 * BIP-39 master seed into an immutable JavaScript hex string.
 */
function deriveSlip0010Ed25519Path(
  path: string,
  seed: Uint8Array
): { key: Buffer; chainCode: Buffer } {
  const segments = path.split('/')
  if (segments[0] !== 'm') {
    throw new Error('SLIP-0010 Ed25519 derivation path must start with m/')
  }
  let digest = createHmac('sha512', SLIP0010_ED25519_CURVE)
    .update(seed)
    .digest()
  let key = Buffer.from(digest.subarray(0, 32))
  let chainCode = Buffer.from(digest.subarray(32, 64))
  digest.fill(0)

  const data = Buffer.alloc(37)
  try {
    for (let i = 1; i < segments.length; i += 1) {
      const segment = segments[i]
      if (!segment.endsWith("'")) {
        throw new Error('SLIP-0010 Ed25519 supports hardened indices only')
      }
      const index = Number.parseInt(segment.slice(0, -1), 10)
      if (!Number.isSafeInteger(index) || index < 0 || index > MAX_DERIVATION_INDEX) {
        throw new Error('Invalid SLIP-0010 derivation index')
      }
      data[0] = 0x00
      key.copy(data, 1, 0, 32)
      data.writeUInt32BE((index + HARDENED_OFFSET) >>> 0, 33)
      digest = createHmac('sha512', chainCode).update(data).digest()
      key.fill(0)
      chainCode.fill(0)
      key = Buffer.from(digest.subarray(0, 32))
      chainCode = Buffer.from(digest.subarray(32, 64))
      digest.fill(0)
    }
    return { key, chainCode }
  } catch (error) {
    key.fill(0)
    chainCode.fill(0)
    throw error
  } finally {
    data.fill(0)
  }
}

export function deriveSolanaKeypair(seed: Uint8Array, accountIndex = 0): Keypair {
  assertDerivationIndex(accountIndex, 'Solana account')
  const path = `m/44'/501'/${accountIndex}'/0'`
  const ownedSeed = Buffer.from(seed)
  let derived: { key: Buffer; chainCode: Buffer } | null = null
  try {
    derived = deriveSlip0010Ed25519Path(path, ownedSeed)
    return Keypair.fromSeed(derived.key)
  } finally {
    ownedSeed.fill(0)
    derived?.key.fill(0)
    derived?.chainCode.fill(0)
  }
}

function assertDerivationIndex(value: number, label: string): void {
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_DERIVATION_INDEX
  ) {
    throw new Error(
      `${label} index must be an integer between 0 and ${MAX_DERIVATION_INDEX}`
    )
  }
}

function createProfileId(profile: Omit<WalletPublicProfile, 'id'>): string {
  const publicIdentity = JSON.stringify({
    accountIndex: profile.accountIndex,
    evmAddress: profile.evmAddress.toLowerCase(),
    solanaAddress: profile.solanaAddress,
    bitcoin: BTC_ADDRESS_TYPES.map((addressType) => ({
      addressType,
      xpub: profile.bitcoin[addressType].xpub
    }))
  })
  return createHash('sha256').update(publicIdentity).digest('hex').slice(0, 24)
}

export function derivePublicProfile(
  seed: Uint8Array,
  options?: {
    accountIndex?: number
    createdAt?: string
    moneroBirthday?: string
  }
): WalletPublicProfile {
  const accountIndex = options?.accountIndex ?? 0
  const bitcoin = Object.fromEntries(
    BTC_ADDRESS_TYPES.map((addressType) => [
      addressType,
      deriveBtcPublicAccount(seed, addressType, accountIndex)
    ])
  ) as Record<BtcAddressType, BtcPublicAccount>

  const solanaKeypair = deriveSolanaKeypair(seed, accountIndex)
  try {
    const profileWithoutId: Omit<WalletPublicProfile, 'id'> = {
      version: 1,
      accountIndex,
      createdAt: options?.createdAt ?? new Date().toISOString(),
      ...(options?.moneroBirthday
        ? { moneroBirthday: options.moneroBirthday }
        : {}),
      evmAddress: deriveEvmAddress(seed),
      solanaAddress: solanaKeypair.publicKey.toBase58(),
      bitcoin
    }

    return {
      ...profileWithoutId,
      id: createProfileId(profileWithoutId)
    }
  } finally {
    solanaKeypair.secretKey.fill(0)
  }
}

export function getInitialBtcAddresses(
  profile: WalletPublicProfile
): Record<BtcAddressType, string> {
  return Object.fromEntries(
    BTC_ADDRESS_TYPES.map((addressType) => [
      addressType,
      deriveBtcAddressFromXpub(profile.bitcoin[addressType])
    ])
  ) as Record<BtcAddressType, string>
}
