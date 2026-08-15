import { sha3_256 } from '@noble/hashes/sha3.js'
import {
  AccountAddress,
  ChainId,
  Deserializer,
  Ed25519PublicKey,
  Ed25519Signature,
  EntryFunction,
  RawTransaction,
  SimpleTransaction,
  SignedTransaction,
  TransactionAuthenticatorEd25519,
  TransactionPayloadEntryFunction,
  TypeTagStruct,
  U64,
  createObjectAddress,
  generateSigningMessageForTransaction,
  generateSignedTransactionForSimulation,
  parseTypeTag
} from '@aptos-labs/ts-sdk'

import { ChainAdapterError } from '../foundation/errors'
import {
  APTOS_COIN_TYPE,
  APTOS_COIN_TYPE_NUMBER,
  APTOS_DERIVATION_PURPOSE,
  APTOS_NATIVE_ASSET_ID,
  MAX_ACCOUNT_INDEX,
  MAX_APTOS_U64
} from './constants'
import type { AptosParsedAsset } from './types'

const textEncoder = new TextEncoder()

function invalidAddress(cause?: unknown): ChainAdapterError {
  return new ChainAdapterError(
    'invalid_address',
    'The Aptos address is not in canonical AIP-40 form',
    { chainId: 'aptos', cause }
  )
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  let difference = 0
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index] ^ right[index]
  }
  return difference === 0
}

export function bytesToAptosHex(bytes: Uint8Array): `0x${string}` {
  return `0x${Buffer.from(bytes).toString('hex')}`
}

export function aptosHexToBytes(
  value: string,
  label: string,
  expectedLength?: number
): Uint8Array {
  if (!/^0x(?:[0-9a-f]{2})*$/u.test(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} is not canonical lowercase hexadecimal`
    )
  }
  const bytes = Uint8Array.from(Buffer.from(value.slice(2), 'hex'))
  if (expectedLength !== undefined && bytes.byteLength !== expectedLength) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} has an unexpected byte length`
    )
  }
  return bytes
}

export function parseAptosU64(value: string, label: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} must be a canonical non-negative integer`
    )
  }
  const parsed = BigInt(value)
  if (parsed > MAX_APTOS_U64) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} exceeds the Aptos u64 limit`
    )
  }
  return parsed
}

export function normalizeAptosAddress(address: string): string {
  try {
    return AccountAddress.fromStringStrict(address).toString()
  } catch (error) {
    throw invalidAddress(error)
  }
}

export function normalizeAptosAddressLong(address: string): string {
  try {
    return AccountAddress.fromStringStrict(address).toStringLong()
  } catch (error) {
    throw invalidAddress(error)
  }
}

/**
 * Aptos REST/fullnode payloads still emit relaxed, leading-zero-trimmed forms
 * for some event and resource addresses. Accept that form only at the trusted
 * node parsing boundary, then immediately return canonical AIP-40 text. User
 * input continues to use normalizeAptosAddress() and remains strict.
 */
export function normalizeAptosNodeAddress(address: string): string {
  if (!/^0x[0-9a-f]{1,64}$/u.test(address)) throw invalidAddress()
  try {
    return AccountAddress.fromString(address, { maxMissingChars: 63 }).toString()
  } catch (error) {
    throw invalidAddress(error)
  }
}

export function aptosPrimaryFungibleStoreAddress(
  ownerAddress: string,
  metadataAddress: string
): string {
  const owner = AccountAddress.fromStringStrict(
    normalizeAptosAddress(ownerAddress)
  ).toUint8Array()
  const metadata = AccountAddress.fromStringStrict(
    normalizeAptosAddress(metadataAddress)
  ).toUint8Array()
  const derivationInput = new Uint8Array(65)
  derivationInput.set(owner, 0)
  derivationInput.set(metadata, 32)
  derivationInput[64] = 0xfc
  return bytesToAptosHex(sha3_256(derivationInput))
}

export function aptosFungibleMetadataAddress(
  asset: AptosParsedAsset
): string {
  if (asset.metadataAddress) return normalizeAptosAddress(asset.metadataAddress)
  const addressAlias = asset.balanceAliases.find((alias) => !alias.includes('::'))
  if (!addressAlias) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos asset has no fungible metadata alias',
      { chainId: 'aptos' }
    )
  }
  return normalizeAptosAddress(addressAlias)
}

export function aptosTypeTagsEqual(left: string, right: string): boolean {
  try {
    return parseTypeTag(left).toString() === parseTypeTag(right).toString()
  } catch {
    return false
  }
}

export function aptosAuthenticationKeyFromPublicKey(
  publicKey: Uint8Array
): { authenticationKey: string; address: string } {
  try {
    const key = new Ed25519PublicKey(publicKey)
    const authenticationKey = key.authKey()
    return {
      authenticationKey: bytesToAptosHex(authenticationKey.toUint8Array()),
      address: authenticationKey.derivedAddress().toString()
    }
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos Ed25519 public key is malformed',
      { chainId: 'aptos', cause: error }
    )
  }
}

export function aptosDerivationPath(
  accountIndex: number,
  addressIndex = 0
): string {
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > MAX_ACCOUNT_INDEX ||
    !Number.isSafeInteger(addressIndex) ||
    addressIndex < 0 ||
    addressIndex > MAX_ACCOUNT_INDEX
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Aptos derivation indexes must be hardened 31-bit integers',
      { chainId: 'aptos', operation: 'derivePublicAccount' }
    )
  }
  return `m/${APTOS_DERIVATION_PURPOSE}'/${APTOS_COIN_TYPE_NUMBER}'/${accountIndex}'/0'/${addressIndex}'`
}

function canonicalCoinType(coinType: string): string {
  try {
    const typeTag = parseTypeTag(coinType)
    if (!(typeTag instanceof TypeTagStruct)) throw new Error('not a struct type')
    return typeTag.toString()
  } catch (error) {
    throw new ChainAdapterError(
      'invalid_request',
      'The Aptos legacy Coin type is malformed',
      { chainId: 'aptos', cause: error }
    )
  }
}

function pairedFungibleAssetAddress(coinType: string): string {
  return createObjectAddress(AccountAddress.A, coinType).toStringLong()
}

export function createAptosCoinAssetId(coinType: string): string {
  const canonical = canonicalCoinType(coinType)
  return canonical === APTOS_COIN_TYPE
    ? APTOS_NATIVE_ASSET_ID
    : `aptos:coin:${canonical}`
}

export function createAptosFungibleAssetId(metadataAddress: string): string {
  const canonical = normalizeAptosAddress(metadataAddress)
  return canonical === AccountAddress.A.toString()
    ? APTOS_NATIVE_ASSET_ID
    : `aptos:fa:${canonical}`
}

export function parseAptosAssetId(assetId: string): AptosParsedAsset {
  if (assetId === APTOS_NATIVE_ASSET_ID) {
    return {
      assetId,
      standard: 'native',
      lookupKey: APTOS_COIN_TYPE,
      coinType: APTOS_COIN_TYPE,
      balanceAliases: Object.freeze([
        APTOS_COIN_TYPE,
        AccountAddress.A.toStringLong()
      ])
    }
  }

  const coinPrefix = 'aptos:coin:'
  if (assetId.startsWith(coinPrefix)) {
    const coinType = canonicalCoinType(assetId.slice(coinPrefix.length))
    if (coinType === APTOS_COIN_TYPE) return parseAptosAssetId(APTOS_NATIVE_ASSET_ID)
    return {
      assetId: `aptos:coin:${coinType}`,
      standard: 'coin',
      lookupKey: coinType,
      coinType,
      balanceAliases: Object.freeze([
        coinType,
        pairedFungibleAssetAddress(coinType)
      ])
    }
  }

  const fungibleAssetPrefix = 'aptos:fa:'
  if (assetId.startsWith(fungibleAssetPrefix)) {
    const metadataAddress = normalizeAptosAddress(
      assetId.slice(fungibleAssetPrefix.length)
    )
    if (metadataAddress === AccountAddress.A.toString()) {
      return parseAptosAssetId(APTOS_NATIVE_ASSET_ID)
    }
    const metadataAddressLong = AccountAddress.fromStringStrict(
      metadataAddress
    ).toStringLong()
    return {
      assetId: `aptos:fa:${metadataAddress}`,
      standard: 'fungible-asset',
      lookupKey: metadataAddressLong,
      metadataAddress,
      balanceAliases: Object.freeze([metadataAddressLong])
    }
  }

  throw new ChainAdapterError('invalid_request', 'The Aptos asset ID is unsupported', {
    chainId: 'aptos'
  })
}

function normalizeIndexerAssetType(value: string): string | undefined {
  try {
    if (value.includes('::')) return canonicalCoinType(value)
    return AccountAddress.fromString(value).toStringLong()
  } catch {
    return undefined
  }
}

export function aptosAssetMatches(
  asset: AptosParsedAsset,
  indexerAssetType: string
): boolean {
  const normalized = normalizeIndexerAssetType(indexerAssetType)
  if (!normalized) return false
  return asset.balanceAliases.some((alias) => {
    const normalizedAlias = normalizeIndexerAssetType(alias)
    return normalizedAlias === normalized
  })
}

export interface AptosTransferPayload {
  readonly payload: TransactionPayloadEntryFunction
  readonly entryFunction: string
}

export function buildAptosTransferPayload(
  asset: AptosParsedAsset,
  recipient: string,
  amount: bigint
): AptosTransferPayload {
  if (amount <= 0n || amount > MAX_APTOS_U64) {
    throw new ChainAdapterError(
      'invalid_amount',
      'The Aptos transfer amount must be between 1 and 2^64-1 octas/units',
      { chainId: 'aptos' }
    )
  }
  const recipientAddress = AccountAddress.fromStringStrict(
    normalizeAptosAddress(recipient)
  )

  if (asset.standard === 'fungible-asset') {
    const metadataAddress = AccountAddress.fromStringStrict(
      asset.metadataAddress as string
    )
    const entryFunction = '0x1::aptos_account::transfer_fungible_assets'
    return {
      entryFunction,
      payload: new TransactionPayloadEntryFunction(
        EntryFunction.build(
          '0x1::aptos_account',
          'transfer_fungible_assets',
          [],
          [metadataAddress, recipientAddress, new U64(amount)]
        )
      )
    }
  }

  if (asset.standard === 'native') {
    const entryFunction = '0x1::aptos_account::transfer'
    return {
      entryFunction,
      payload: new TransactionPayloadEntryFunction(
        EntryFunction.build('0x1::aptos_account', 'transfer', [], [
          recipientAddress,
          new U64(amount)
        ])
      )
    }
  }

  const entryFunction = '0x1::aptos_account::transfer_coins'
  return {
    entryFunction,
    payload: new TransactionPayloadEntryFunction(
      EntryFunction.build(
        '0x1::aptos_account',
        'transfer_coins',
        [parseTypeTag(asset.coinType as string)],
        [recipientAddress, new U64(amount)]
      )
    )
  }
}

export interface BuiltAptosRawTransaction {
  readonly rawTransaction: RawTransaction
  readonly rawTransactionBytes: Uint8Array
  readonly signingMessage: Uint8Array
}

export function buildAptosRawTransaction(args: {
  sender: string
  sequenceNumber: bigint
  payload: TransactionPayloadEntryFunction
  maxGasAmount: bigint
  gasUnitPrice: bigint
  expirationTimestampSecs: bigint
  chainId: number
}): BuiltAptosRawTransaction {
  const rawTransaction = new RawTransaction(
    AccountAddress.fromStringStrict(normalizeAptosAddress(args.sender)),
    args.sequenceNumber,
    args.payload,
    args.maxGasAmount,
    args.gasUnitPrice,
    args.expirationTimestampSecs,
    new ChainId(args.chainId)
  )
  return {
    rawTransaction,
    rawTransactionBytes: rawTransaction.bcsToBytes(),
    signingMessage: generateSigningMessageForTransaction(
      new SimpleTransaction(rawTransaction)
    )
  }
}

export function deserializeAptosRawTransaction(bytes: Uint8Array): RawTransaction {
  try {
    const rawTransaction = RawTransaction.deserialize(new Deserializer(bytes))
    if (!equalBytes(rawTransaction.bcsToBytes(), bytes)) {
      throw new Error('raw transaction contains trailing or non-canonical bytes')
    }
    return rawTransaction
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos raw transaction bytes are malformed',
      { chainId: 'aptos', cause: error }
    )
  }
}

export function buildAptosSimulationTransaction(
  rawTransaction: RawTransaction,
  publicKeyBytes: Uint8Array
): Uint8Array {
  try {
    return generateSignedTransactionForSimulation({
      transaction: new SimpleTransaction(rawTransaction),
      signerPublicKey: new Ed25519PublicKey(publicKeyBytes)
    })
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos simulation transaction could not be serialized',
      { chainId: 'aptos', cause: error }
    )
  }
}

export function assembleAptosSignedTransaction(args: {
  rawTransactionBytes: Uint8Array
  publicKeyBytes: Uint8Array
  signatureBytes: Uint8Array
}): Uint8Array {
  try {
    const rawTransaction = deserializeAptosRawTransaction(args.rawTransactionBytes)
    const publicKey = new Ed25519PublicKey(args.publicKeyBytes)
    const signature = new Ed25519Signature(args.signatureBytes)
    return new SignedTransaction(
      rawTransaction,
      new TransactionAuthenticatorEd25519(publicKey, signature)
    ).bcsToBytes()
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'signing_failed',
      'The Aptos signature could not be assembled',
      { chainId: 'aptos', cause: error }
    )
  }
}

export interface VerifiedAptosSignedTransaction {
  readonly signedTransaction: SignedTransaction
  readonly rawTransactionBytes: Uint8Array
  readonly publicKeyBytes: Uint8Array
  readonly signatureBytes: Uint8Array
  readonly transactionHash: string
}

export function computeAptosTransactionHash(
  signedTransactionBytes: Uint8Array
): string {
  const transactionPrefix = sha3_256(textEncoder.encode('APTOS::Transaction'))
  const hashMaterial = new Uint8Array(
    transactionPrefix.byteLength + 1 + signedTransactionBytes.byteLength
  )
  hashMaterial.set(transactionPrefix)
  hashMaterial[transactionPrefix.byteLength] = 0
  hashMaterial.set(signedTransactionBytes, transactionPrefix.byteLength + 1)
  return bytesToAptosHex(sha3_256(hashMaterial))
}

export function normalizeAptosTransactionHash(hash: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/u.test(hash)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos transaction hash is malformed',
      { chainId: 'aptos' }
    )
  }
  return hash.toLowerCase()
}

export function verifyAptosSignedTransaction(args: {
  signedTransactionBytes: Uint8Array
  expectedRawTransactionBytes: Uint8Array
  expectedSigningMessage: Uint8Array
  expectedPublicKeyBytes: Uint8Array
  expectedSender: string
}): VerifiedAptosSignedTransaction {
  try {
    const signedTransaction = SignedTransaction.deserialize(
      new Deserializer(args.signedTransactionBytes)
    )
    if (!equalBytes(signedTransaction.bcsToBytes(), args.signedTransactionBytes)) {
      throw new Error('signed transaction contains trailing or non-canonical bytes')
    }
    const rawTransactionBytes = signedTransaction.raw_txn.bcsToBytes()
    if (!equalBytes(rawTransactionBytes, args.expectedRawTransactionBytes)) {
      throw new Error('signed raw transaction differs from the preview')
    }
    const canonicalSigningMessage = generateSigningMessageForTransaction(
      new SimpleTransaction(signedTransaction.raw_txn)
    )
    if (!equalBytes(canonicalSigningMessage, args.expectedSigningMessage)) {
      throw new Error('prepared signing bytes are not the raw transaction preimage')
    }
    if (!(signedTransaction.authenticator instanceof TransactionAuthenticatorEd25519)) {
      throw new Error('only legacy Ed25519 authenticators are accepted')
    }

    const publicKey = signedTransaction.authenticator.public_key
    const signature = signedTransaction.authenticator.signature
    const publicKeyBytes = publicKey.toUint8Array()
    const signatureBytes = signature.toUint8Array()
    if (!equalBytes(publicKeyBytes, args.expectedPublicKeyBytes)) {
      throw new Error('the signing public key differs from the derived account')
    }
    const derived = aptosAuthenticationKeyFromPublicKey(publicKeyBytes)
    if (derived.address !== normalizeAptosAddress(args.expectedSender)) {
      throw new Error('the signer authentication key does not match the sender')
    }
    if (
      !publicKey.verifySignature({
        message: args.expectedSigningMessage,
        signature
      })
    ) {
      throw new Error('the Ed25519 signature is invalid or non-canonical')
    }

    return {
      signedTransaction,
      rawTransactionBytes,
      publicKeyBytes,
      signatureBytes,
      transactionHash: computeAptosTransactionHash(args.signedTransactionBytes)
    }
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'verification_failed',
      'The signed Aptos transaction does not match the prepared transaction',
      { chainId: 'aptos', cause: error }
    )
  }
}
