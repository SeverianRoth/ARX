import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Memo,
  MuxedAccount,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  extractBaseAddress,
  type xdr
} from '@stellar/stellar-sdk/base'

import { ChainAdapterError } from '../foundation/errors'
import {
  STELLAR_INT64_MAX,
  parseStellarAtomic,
  parseStellarUint64,
  stellarAtomicToDecimal
} from './amount'
import {
  STELLAR_CHAIN_ID,
  STELLAR_NATIVE_ASSET_ID,
  type StellarNetworkConfig
} from './network'
import type { StellarAddressKind, StellarMemoInput } from './types'

export interface DecodedStellarAddress {
  readonly kind: StellarAddressKind
  readonly address: string
  readonly baseAddress: string
  readonly muxedId?: string
}

export interface ParsedStellarAsset {
  readonly id: string
  readonly native: boolean
  readonly code: string
  readonly issuer?: string
  readonly asset: Asset
}

export interface BuiltStellarTransaction {
  readonly transaction: Transaction | FeeBumpTransaction
  readonly unsignedEnvelopeXdr: string
  readonly signatureBase: Uint8Array
  readonly transactionHash: string
  readonly totalFeeAtomic: string
  readonly operationCount: number
}

export function decodeStellarAddress(address: string): DecodedStellarAddress {
  if (typeof address !== 'string' || address !== address.trim()) {
    throw new ChainAdapterError('invalid_address', 'Stellar address is malformed', {
      chainId: STELLAR_CHAIN_ID
    })
  }
  if (StrKey.isValidEd25519PublicKey(address)) {
    return { kind: 'account', address, baseAddress: address }
  }
  if (StrKey.isValidMed25519PublicKey(address)) {
    try {
      const muxed = MuxedAccount.fromAddress(address, '0')
      return {
        kind: 'muxed',
        address,
        baseAddress: extractBaseAddress(address),
        muxedId: muxed.id()
      }
    } catch (error) {
      throw new ChainAdapterError('invalid_address', 'Stellar muxed address is malformed', {
        chainId: STELLAR_CHAIN_ID,
        cause: error
      })
    }
  }
  throw new ChainAdapterError(
    'invalid_address',
    'Expected a Stellar G-account or M-muxed address',
    { chainId: STELLAR_CHAIN_ID }
  )
}

export function encodeStellarMuxedAddress(
  baseAddress: string,
  muxedId: string
): string {
  const decoded = decodeStellarAddress(baseAddress)
  if (decoded.kind !== 'account') {
    throw new ChainAdapterError(
      'invalid_address',
      'A muxed address must be created from a G-account'
    )
  }
  parseStellarUint64(muxedId, 'Muxed account ID')
  try {
    return new MuxedAccount(new Account(baseAddress, '0'), muxedId).accountId()
  } catch (error) {
    throw new ChainAdapterError('invalid_address', 'Muxed account ID is invalid', {
      cause: error
    })
  }
}

export function encodeStellarPublicKey(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32) {
    throw new ChainAdapterError(
      'verification_failed',
      'Stellar Ed25519 public keys must contain 32 bytes'
    )
  }
  return StrKey.encodeEd25519PublicKey(Buffer.from(publicKey))
}

export function parseStellarAssetId(assetId: string): ParsedStellarAsset {
  if (typeof assetId !== 'string') {
    throw new ChainAdapterError(
      'invalid_request',
      'Stellar asset identifier must be a string'
    )
  }
  if (assetId === STELLAR_NATIVE_ASSET_ID) {
    return {
      id: STELLAR_NATIVE_ASSET_ID,
      native: true,
      code: 'XLM',
      asset: Asset.native()
    }
  }
  const parts = assetId.split(':')
  if (parts.length !== 3 || parts[0] !== 'stellar') {
    throw new ChainAdapterError(
      'invalid_request',
      'Issued Stellar assets use stellar:CODE:ISSUER identifiers'
    )
  }
  const [, code, issuer] = parts
  if (!/^[A-Za-z0-9]{1,12}$/u.test(code)) {
    throw new ChainAdapterError('invalid_request', 'Stellar asset code is invalid')
  }
  const decodedIssuer = decodeStellarAddress(issuer)
  if (decodedIssuer.kind !== 'account') {
    throw new ChainAdapterError(
      'invalid_address',
      'A classic Stellar asset issuer must be a G-account'
    )
  }
  try {
    return {
      id: `stellar:${code}:${issuer}`,
      native: false,
      code,
      issuer,
      asset: new Asset(code, issuer)
    }
  } catch (error) {
    throw new ChainAdapterError('invalid_request', 'Stellar asset is malformed', {
      cause: error
    })
  }
}

export function stellarAssetIdFromHorizon(balance: {
  readonly asset_type: string
  readonly asset_code?: string
  readonly asset_issuer?: string
}): string {
  if (balance.asset_type === 'native') return STELLAR_NATIVE_ASSET_ID
  if (!balance.asset_code || !balance.asset_issuer) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon returned an incomplete issued-asset balance'
    )
  }
  return parseStellarAssetId(
    `stellar:${balance.asset_code}:${balance.asset_issuer}`
  ).id
}

export function assertTrustedStellarAsset(
  network: StellarNetworkConfig,
  asset: ParsedStellarAsset
): void {
  if (asset.native || asset.code !== 'USDC') return
  if (asset.issuer !== network.trustedUsdcIssuer) {
    throw new ChainAdapterError(
      'verification_failed',
      `USDC issuer does not match the pinned ${network.displayName} metadata`,
      { chainId: STELLAR_CHAIN_ID, networkId: network.id }
    )
  }
}

export function createStellarMemo(input?: StellarMemoInput): Memo {
  const memo = input ?? { type: 'none' as const }
  try {
    switch (memo.type) {
      case 'none':
        if (memo.value !== undefined && memo.value !== '') {
          throw new ChainAdapterError(
            'invalid_request',
            'A none memo cannot contain a value'
          )
        }
        return Memo.none()
      case 'text': {
        if (memo.value === undefined) {
          throw new ChainAdapterError('invalid_request', 'Memo text is required')
        }
        if (Buffer.byteLength(memo.value, 'utf8') > 28) {
          throw new ChainAdapterError(
            'invalid_request',
            'Stellar text memos are limited to 28 UTF-8 bytes'
          )
        }
        return Memo.text(memo.value)
      }
      case 'id':
        if (memo.value === undefined) {
          throw new ChainAdapterError('invalid_request', 'Memo ID is required')
        }
        parseStellarUint64(memo.value, 'Memo ID')
        return Memo.id(memo.value)
      case 'hash':
      case 'return': {
        if (memo.value === undefined || !/^[0-9a-fA-F]{64}$/u.test(memo.value)) {
          throw new ChainAdapterError(
            'invalid_request',
            'Stellar hash memos require exactly 32 hexadecimal bytes'
          )
        }
        const bytes = Buffer.from(memo.value, 'hex')
        return memo.type === 'hash' ? Memo.hash(bytes) : Memo.return(bytes)
      }
      default:
        throw new ChainAdapterError(
          'invalid_request',
          'Stellar memo type is unsupported'
        )
    }
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError('invalid_request', 'Stellar memo is invalid', {
      cause: error
    })
  }
}

function sourceFor(address: string, sequence: string): Account | MuxedAccount {
  const decoded = decodeStellarAddress(address)
  parseStellarAtomic(sequence, 'Account sequence', {
    maximum: STELLAR_INT64_MAX
  })
  return decoded.kind === 'muxed'
    ? MuxedAccount.fromAddress(address, sequence)
    : new Account(address, sequence)
}

export interface BuildStellarTransactionInput {
  readonly network: StellarNetworkConfig
  readonly sourceAddress: string
  /** Current ledger sequence; TransactionBuilder commits current + 1. */
  readonly currentSequence: string
  readonly baseFeeAtomic: string
  readonly minTime: string
  readonly maxTime: string
  readonly memo?: StellarMemoInput
  readonly operations: readonly xdr.Operation[]
}

export function buildStellarTransaction(
  input: BuildStellarTransactionInput
): BuiltStellarTransaction {
  if (input.operations.length < 1 || input.operations.length > 100) {
    throw new ChainAdapterError(
      'invalid_request',
      'A Stellar transaction requires between 1 and 100 operations'
    )
  }
  parseStellarAtomic(input.baseFeeAtomic, 'Base fee', {
    positive: true,
    maximum: STELLAR_INT64_MAX
  })
  parseStellarUint64(input.minTime, 'Minimum time bound')
  parseStellarUint64(input.maxTime, 'Maximum time bound')
  if (BigInt(input.maxTime) === 0n || BigInt(input.maxTime) <= BigInt(input.minTime)) {
    throw new ChainAdapterError(
      'invalid_request',
      'Stellar transactions require a finite increasing time bound'
    )
  }

  try {
    const builder = new TransactionBuilder(
      sourceFor(input.sourceAddress, input.currentSequence),
      {
        fee: input.baseFeeAtomic,
        networkPassphrase: input.network.networkPassphrase,
        memo: createStellarMemo(input.memo),
        timebounds: { minTime: input.minTime, maxTime: input.maxTime }
      }
    )
    for (const operation of input.operations) builder.addOperation(operation)
    const transaction = builder.build()
    return snapshotBuiltTransaction(transaction)
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'invalid_request',
      'Stellar transaction construction failed',
      { chainId: STELLAR_CHAIN_ID, networkId: input.network.id, cause: error }
    )
  }
}

export function createStellarPaymentOperation(input: {
  readonly destination: string
  readonly asset: ParsedStellarAsset
  readonly amountAtomic: string
  readonly createAccount: boolean
}): xdr.Operation {
  parseStellarAtomic(input.amountAtomic, 'Payment amount', {
    positive: true,
    maximum: STELLAR_INT64_MAX
  })
  const destination = decodeStellarAddress(input.destination)
  if (input.createAccount) {
    if (!input.asset.native || destination.kind !== 'account') {
      throw new ChainAdapterError(
        'invalid_request',
        'Only native XLM can create a destination G-account'
      )
    }
    return Operation.createAccount({
      destination: destination.address,
      startingBalance: stellarAtomicToDecimal(input.amountAtomic)
    })
  }
  return Operation.payment({
    destination: destination.address,
    asset: input.asset.asset,
    amount: stellarAtomicToDecimal(input.amountAtomic)
  })
}

export function createStellarChangeTrustOperation(input: {
  readonly asset: ParsedStellarAsset
  readonly limitAtomic: string
}): xdr.Operation {
  if (input.asset.native) {
    throw new ChainAdapterError('invalid_request', 'XLM does not use trustlines')
  }
  parseStellarAtomic(input.limitAtomic, 'Trustline limit', {
    maximum: STELLAR_INT64_MAX
  })
  return Operation.changeTrust({
    asset: input.asset.asset,
    limit: stellarAtomicToDecimal(input.limitAtomic)
  })
}

function snapshotBuiltTransaction(
  transaction: Transaction | FeeBumpTransaction
): BuiltStellarTransaction {
  const operationCount = transaction.operations.length
  return {
    transaction,
    unsignedEnvelopeXdr: transaction.toXDR(),
    signatureBase: Uint8Array.from(transaction.signatureBase()),
    transactionHash: transaction.hash().toString('hex'),
    totalFeeAtomic: transaction.fee,
    operationCount
  }
}

function hasValidDecoratedSignature(
  signatures: readonly xdr.DecoratedSignature[],
  signer: Keypair,
  payload: Uint8Array
): boolean {
  const expectedHint = signer.signatureHint()
  return signatures.some(
    (signature) =>
      Buffer.from(signature.hint()).equals(expectedHint) &&
      signer.verify(Buffer.from(payload), signature.signature())
  )
}

export function buildStellarFeeBump(input: {
  readonly network: StellarNetworkConfig
  readonly feeSource: string
  readonly innerEnvelopeXdr: string
  readonly baseFeeAtomic: string
  readonly replacement: boolean
}): BuiltStellarTransaction {
  const feeSource = decodeStellarAddress(input.feeSource)
  const baseFee = parseStellarAtomic(input.baseFeeAtomic, 'Fee-bump base fee', {
    positive: true,
    maximum: STELLAR_INT64_MAX
  })
  let inner: Transaction | FeeBumpTransaction
  try {
    inner = TransactionBuilder.fromXDR(
      input.innerEnvelopeXdr,
      input.network.networkPassphrase
    )
  } catch (error) {
    throw new ChainAdapterError(
      'invalid_request',
      'Inner Stellar transaction XDR is invalid',
      { cause: error }
    )
  }
  if (inner instanceof FeeBumpTransaction) {
    throw new ChainAdapterError('invalid_request', 'Nested fee-bump transactions are invalid')
  }
  if (inner.signatures.length === 0) {
    throw new ChainAdapterError(
      'invalid_request',
      'Fee bump requires a signed inner transaction'
    )
  }
  const innerSource = decodeStellarAddress(inner.source)
  const innerVerifier = Keypair.fromPublicKey(innerSource.baseAddress)
  if (!hasValidDecoratedSignature(inner.signatures, innerVerifier, inner.hash())) {
    throw new ChainAdapterError(
      'verification_failed',
      'Fee-bump inner transaction lacks a valid source-account signature'
    )
  }
  const innerOperations = BigInt(Math.max(1, inner.operations.length))
  const innerBaseFee = (BigInt(inner.fee) + innerOperations - 1n) / innerOperations
  const minimum = input.replacement ? innerBaseFee * 10n : innerBaseFee
  if (baseFee < minimum) {
    throw new ChainAdapterError(
      'fee_unavailable',
      input.replacement
        ? 'Replacement fee bump must bid at least ten times the inner base fee'
        : 'Fee-bump base fee is below the inner transaction base fee'
    )
  }
  try {
    return snapshotBuiltTransaction(
      TransactionBuilder.buildFeeBumpTransaction(
        feeSource.address,
        baseFee.toString(),
        inner,
        input.network.networkPassphrase
      )
    )
  } catch (error) {
    throw new ChainAdapterError('invalid_request', 'Fee-bump construction failed', {
      cause: error
    })
  }
}

export interface VerifiedStellarEnvelope {
  readonly transaction: Transaction | FeeBumpTransaction
  readonly transactionHash: string
  readonly envelopeXdr: string
  readonly feeBump: boolean
}

export function verifyStellarSignedEnvelope(input: {
  readonly network: StellarNetworkConfig
  readonly encodedEnvelope: Uint8Array
  readonly expectedSignatureBase: Uint8Array
  readonly expectedHash: string
  readonly expectedSigner: string
  readonly expectedFeeBump: boolean
}): VerifiedStellarEnvelope {
  const envelopeXdr = Buffer.from(input.encodedEnvelope).toString('base64')
  let transaction: Transaction | FeeBumpTransaction
  try {
    transaction = TransactionBuilder.fromXDR(
      envelopeXdr,
      input.network.networkPassphrase
    )
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signer returned invalid Stellar envelope XDR',
      { cause: error }
    )
  }
  const feeBump = transaction instanceof FeeBumpTransaction
  if (feeBump !== input.expectedFeeBump) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed Stellar envelope type changed after preview'
    )
  }
  if (
    !Buffer.from(transaction.signatureBase()).equals(
      Buffer.from(input.expectedSignatureBase)
    )
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed Stellar envelope does not match the prepared transaction'
    )
  }
  const transactionHash = transaction.hash().toString('hex')
  if (transactionHash !== input.expectedHash) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed Stellar transaction hash differs from preview'
    )
  }
  const signer = decodeStellarAddress(input.expectedSigner)
  const verifier = Keypair.fromPublicKey(signer.baseAddress)
  if (
    transaction.signatures.length !== 1 ||
    !hasValidDecoratedSignature(transaction.signatures, verifier, transaction.hash())
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Stellar envelope must contain exactly one valid prepared-account signature'
    )
  }
  return { transaction, transactionHash, envelopeXdr, feeBump }
}

export function inspectStellarEnvelopeVector(
  envelopeXdr: string,
  networkPassphrase: string
): {
  readonly hash: string
  readonly signatureBaseHex: string
  readonly signatureCount: number
  readonly feeBump: boolean
} {
  try {
    const transaction = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase)
    return {
      hash: transaction.hash().toString('hex'),
      signatureBaseHex: transaction.signatureBase().toString('hex'),
      signatureCount: transaction.signatures.length,
      feeBump: transaction instanceof FeeBumpTransaction
    }
  } catch (error) {
    throw new ChainAdapterError('invalid_request', 'Stellar envelope vector is invalid', {
      cause: error
    })
  }
}
