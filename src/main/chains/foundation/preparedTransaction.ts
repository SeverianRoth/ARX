import { createHash, randomUUID } from 'node:crypto'

import type { JsonObject, SigningKeyReference } from './adapter'
import { ChainAdapterError } from './errors'

const verifiedPreparedBrand: unique symbol = Symbol('ARXVerifiedPrepared')
const preparedSignerBrand: unique symbol = Symbol('ARXPreparedSigner')
const MAX_TERMINAL_PREVIEWS = 1_024
const MAX_PREVIEW_TTL_MS = 30 * 60_000
const MAX_PREPARED_PAYLOAD_BYTES = 16 * 1024 * 1024
const TRANSACTION_OPERATIONS = ['send', 'sweep'] as const
const SIGNING_ENGINES = [
  'wallet-core',
  'ethers-v6',
  'chain-native',
  'external'
] as const
const SIGNING_KEY_KINDS = [
  'vault-profile',
  'imported-session',
  'hardware',
  'watch-only'
] as const

export type Sha256Commitment = `sha256:${string}`
export type TransactionOperation = 'send' | 'sweep'
export type SigningEngine =
  | 'wallet-core'
  | 'ethers-v6'
  | 'chain-native'
  | 'external'

export interface PreparedFee {
  assetId: string
  amountAtomic: string
  maximum: boolean
}

export interface PreparedTransactionIntent {
  from: string
  to: string
  assetId: string
  amountAtomic: string
  memo?: string
  fee?: PreparedFee
  warnings: readonly string[]
}

export interface PreparedSigningPayload {
  engine: SigningEngine
  /** Serialized input format committed at preview time. */
  format: string
  /** Signed transaction format the signer must return. */
  signedFormat: string
  key: SigningKeyReference
  /** Exact immutable-by-commitment bytes delivered to the signer. */
  payload: Uint8Array
  payloadHash: Sha256Commitment
}

export interface PreparedTransaction<TData extends JsonObject = JsonObject> {
  version: 1
  chainId: string
  networkId: string
  operation: TransactionOperation
  createdAtMs: number
  expiresAtMs: number
  intent: PreparedTransactionIntent
  signing: PreparedSigningPayload
  chainData: TData
  commitment: Sha256Commitment
}

export interface CreatePreparedTransactionInput<
  TData extends JsonObject = JsonObject
> extends Omit<PreparedTransaction<TData>, 'version' | 'commitment' | 'signing'> {
  signing: Omit<PreparedSigningPayload, 'payloadHash'>
}

export interface SignedTransaction {
  chainId: string
  networkId: string
  preparedCommitment: Sha256Commitment
  signingPayloadHash: Sha256Commitment
  format: string
  encoded: Uint8Array
  transactionId?: string
}

export interface VerifiedPreparedTransaction<
  TData extends JsonObject = JsonObject
> {
  readonly [verifiedPreparedBrand]: true
  prepared: PreparedTransaction<TData>
  signed: SignedTransaction
  verifiedAtMs: number
}

export interface PreparedTransactionPreview {
  id: string
  commitment: Sha256Commitment
  chainId: string
  networkId: string
  operation: TransactionOperation
  expiresAt: string
  intent: PreparedTransactionIntent
}

export interface PreparedTransactionSignerDelegate<
  TData extends JsonObject = JsonObject
> {
  signPrepared(transaction: PreparedTransaction<TData>): Promise<SignedTransaction>
}

/** Main-process-only signer surface accepted by the single-use store. */
export interface PreparedTransactionSigner<
  TData extends JsonObject = JsonObject
> extends PreparedTransactionSignerDelegate<TData> {
  readonly [preparedSignerBrand]: true
}

class BoundPreparedTransactionSigner<
  TData extends JsonObject
> implements PreparedTransactionSigner<TData> {
  readonly [preparedSignerBrand] = true as const
  readonly #delegate: PreparedTransactionSignerDelegate<TData>

  constructor(delegate: PreparedTransactionSignerDelegate<TData>) {
    this.#delegate = delegate
  }

  async signPrepared(
    transaction: PreparedTransaction<TData>
  ): Promise<SignedTransaction> {
    assertPreparedTransactionIntegrity(transaction)
    const signed = await this.#delegate.signPrepared(transaction)
    try {
      assertPreparedTransactionIntegrity(transaction)
      assertSignedTransactionMatchesPrepared(transaction, signed)
      return signed
    } catch (error) {
      if (
        typeof signed === 'object' &&
        signed !== null &&
        signed.encoded instanceof Uint8Array
      ) {
        signed.encoded.fill(0)
      }
      throw error
    }
  }
}

Object.freeze(BoundPreparedTransactionSigner.prototype)

export function createPreparedTransactionSigner<
  TData extends JsonObject = JsonObject
>(
  delegate: PreparedTransactionSignerDelegate<TData>
): PreparedTransactionSigner<TData> {
  return Object.freeze(new BoundPreparedTransactionSigner(delegate))
}

export function assertPreparedTransactionSigner(
  value: unknown
): asserts value is PreparedTransactionSigner {
  if (
    typeof value !== 'object' ||
    value === null ||
    !(preparedSignerBrand in value) ||
    value[preparedSignerBrand] !== true
  ) {
    throw new ChainAdapterError(
      'signer_unavailable',
      'Prepared transactions require the main-process signer boundary'
    )
  }
}

function sha256(bytes: Uint8Array | string): Sha256Commitment {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

function canonicalJson(
  value: unknown,
  ancestors: Set<object> = new Set()
): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ChainAdapterError(
        'invalid_request',
        'Prepared transaction metadata must contain finite numbers'
      )
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new ChainAdapterError(
        'invalid_request',
        'Prepared transaction metadata must not contain cycles'
      )
    }
    ancestors.add(value)
    try {
      return `[${value.map((item) => canonicalJson(item, ancestors)).join(',')}]`
    } finally {
      ancestors.delete(value)
    }
  }
  if (typeof value !== 'object') {
    throw new ChainAdapterError(
      'invalid_request',
      'Prepared transaction metadata is not JSON serializable'
    )
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ChainAdapterError(
      'invalid_request',
      'Prepared transaction metadata must contain plain JSON objects'
    )
  }
  if (ancestors.has(value)) {
    throw new ChainAdapterError(
      'invalid_request',
      'Prepared transaction metadata must not contain cycles'
    )
  }
  ancestors.add(value)
  const object = value as Readonly<Record<string, unknown>>
  try {
    return `{${Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`
      )
      .join(',')}}`
  } finally {
    ancestors.delete(value)
  }
}

function cloneJson<T extends JsonObject>(value: T): T {
  return structuredClone(value)
}

function cloneIntent(intent: PreparedTransactionIntent): PreparedTransactionIntent {
  return {
    ...intent,
    fee: intent.fee ? { ...intent.fee } : undefined,
    warnings: [...intent.warnings]
  }
}

function assertAtomicInteger(value: string, label: string): void {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} must be a non-negative base-unit integer`
    )
  }
}

function isValidDateTimestamp(value: number): boolean {
  return Number.isFinite(new Date(value).getTime())
}

function commitmentMaterial<TData extends JsonObject>(
  transaction: Omit<PreparedTransaction<TData>, 'commitment'>
): string {
  return canonicalJson({
    version: transaction.version,
    chainId: transaction.chainId,
    networkId: transaction.networkId,
    operation: transaction.operation,
    createdAtMs: transaction.createdAtMs,
    expiresAtMs: transaction.expiresAtMs,
    intent: transaction.intent,
    signing: {
      engine: transaction.signing.engine,
      format: transaction.signing.format,
      signedFormat: transaction.signing.signedFormat,
      key: transaction.signing.key,
      payloadHash: transaction.signing.payloadHash
    },
    chainData: transaction.chainData
  })
}

export function createPreparedTransaction<
  TData extends JsonObject = JsonObject
>(input: CreatePreparedTransactionInput<TData>): PreparedTransaction<TData> {
  if (!input.chainId.trim() || !input.networkId.trim()) {
    throw new ChainAdapterError(
      'invalid_request',
      'Prepared transactions require a chain and network identifier'
    )
  }
  if (
    !Number.isSafeInteger(input.createdAtMs) ||
    !Number.isSafeInteger(input.expiresAtMs) ||
    !isValidDateTimestamp(input.createdAtMs) ||
    !isValidDateTimestamp(input.expiresAtMs) ||
    input.expiresAtMs <= input.createdAtMs ||
    input.expiresAtMs - input.createdAtMs > MAX_PREVIEW_TTL_MS
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Prepared transaction expiry must be within the 15-minute safety limit'
    )
  }
  if (
    !(input.signing.payload instanceof Uint8Array) ||
    input.signing.payload.byteLength === 0 ||
    input.signing.payload.byteLength > MAX_PREPARED_PAYLOAD_BYTES
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Signing payload is empty or exceeds the safety limit'
    )
  }
  if (
    !(TRANSACTION_OPERATIONS as readonly unknown[]).includes(input.operation) ||
    !(SIGNING_ENGINES as readonly unknown[]).includes(input.signing.engine) ||
    typeof input.signing.format !== 'string' ||
    !input.signing.format.trim() ||
    typeof input.signing.signedFormat !== 'string' ||
    !input.signing.signedFormat.trim() ||
    typeof input.signing.key?.id !== 'string' ||
    !input.signing.key.id.trim() ||
    !(SIGNING_KEY_KINDS as readonly unknown[]).includes(input.signing.key?.kind) ||
    typeof input.intent.from !== 'string' ||
    !input.intent.from.trim() ||
    typeof input.intent.to !== 'string' ||
    !input.intent.to.trim() ||
    typeof input.intent.assetId !== 'string' ||
    !input.intent.assetId.trim() ||
    (input.intent.memo !== undefined && typeof input.intent.memo !== 'string') ||
    !Array.isArray(input.intent.warnings) ||
    !input.intent.warnings.every((warning) => typeof warning === 'string')
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Prepared transaction intent or signer metadata is incomplete'
    )
  }
  assertAtomicInteger(input.intent.amountAtomic, 'Transaction amount')
  if (input.intent.fee) {
    if (
      typeof input.intent.fee.assetId !== 'string' ||
      !input.intent.fee.assetId.trim() ||
      typeof input.intent.fee.maximum !== 'boolean'
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Prepared transaction fee metadata is incomplete'
      )
    }
    assertAtomicInteger(input.intent.fee.amountAtomic, 'Transaction fee')
  }

  const payload = Uint8Array.from(input.signing.payload)
  const transactionWithoutCommitment: Omit<PreparedTransaction<TData>, 'commitment'> = {
    version: 1,
    chainId: input.chainId,
    networkId: input.networkId,
    operation: input.operation,
    createdAtMs: input.createdAtMs,
    expiresAtMs: input.expiresAtMs,
    intent: cloneIntent(input.intent),
    signing: {
      ...input.signing,
      key: { ...input.signing.key },
      payload,
      payloadHash: sha256(payload)
    },
    chainData: cloneJson(input.chainData)
  }
  return {
    ...transactionWithoutCommitment,
    commitment: sha256(commitmentMaterial(transactionWithoutCommitment))
  }
}

export function assertPreparedTransactionIntegrity<
  TData extends JsonObject = JsonObject
>(transaction: PreparedTransaction<TData>): void {
  const payloadHash = sha256(transaction.signing.payload)
  if (payloadHash !== transaction.signing.payloadHash) {
    throw new ChainAdapterError(
      'verification_failed',
      'The prepared signing payload changed after preview'
    )
  }
  const { commitment, ...withoutCommitment } = transaction
  if (sha256(commitmentMaterial(withoutCommitment)) !== commitment) {
    throw new ChainAdapterError(
      'verification_failed',
      'The prepared transaction changed after preview'
    )
  }
}

export function clonePreparedTransaction<
  TData extends JsonObject = JsonObject
>(transaction: PreparedTransaction<TData>): PreparedTransaction<TData> {
  assertPreparedTransactionIntegrity(transaction)
  return {
    ...transaction,
    intent: cloneIntent(transaction.intent),
    signing: {
      ...transaction.signing,
      key: { ...transaction.signing.key },
      payload: Uint8Array.from(transaction.signing.payload)
    },
    chainData: cloneJson(transaction.chainData)
  }
}

function assertSignedTransactionMatchesPrepared<
  TData extends JsonObject = JsonObject
>(
  prepared: PreparedTransaction<TData>,
  signed: SignedTransaction
): void {
  assertPreparedTransactionIntegrity(prepared)
  if (
    typeof signed !== 'object' ||
    signed === null ||
    typeof signed.chainId !== 'string' ||
    typeof signed.networkId !== 'string' ||
    typeof signed.preparedCommitment !== 'string' ||
    typeof signed.signingPayloadHash !== 'string' ||
    typeof signed.format !== 'string' ||
    !signed.format.trim() ||
    !(signed.encoded instanceof Uint8Array) ||
    (signed.transactionId !== undefined &&
      (typeof signed.transactionId !== 'string' ||
        !signed.transactionId.trim()))
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer returned a malformed transaction'
    )
  }
  if (
    signed.chainId !== prepared.chainId ||
    signed.networkId !== prepared.networkId
  ) {
    throw new ChainAdapterError(
      'chain_mismatch',
      'The signed transaction belongs to a different chain or network',
      { chainId: prepared.chainId, networkId: prepared.networkId }
    )
  }
  if (
    signed.preparedCommitment !== prepared.commitment ||
    signed.signingPayloadHash !== prepared.signing.payloadHash ||
    signed.format !== prepared.signing.signedFormat
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer did not sign the exact prepared payload',
      { chainId: prepared.chainId, networkId: prepared.networkId }
    )
  }
  if (
    signed.encoded.byteLength === 0 ||
    signed.encoded.byteLength > MAX_PREPARED_PAYLOAD_BYTES
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer returned an empty or oversized transaction',
      { chainId: prepared.chainId, networkId: prepared.networkId }
    )
  }
}

export function verifySignedPreparedTransaction<
  TData extends JsonObject = JsonObject
>(
  prepared: PreparedTransaction<TData>,
  signed: SignedTransaction,
  verifiedAtMs = Date.now()
): VerifiedPreparedTransaction<TData> {
  assertSignedTransactionMatchesPrepared(prepared, signed)
  if (!Number.isSafeInteger(verifiedAtMs)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Prepared transaction verification time is invalid'
    )
  }
  if (verifiedAtMs < prepared.createdAtMs || verifiedAtMs >= prepared.expiresAtMs) {
    throw new ChainAdapterError(
      'preview_expired',
      'Transaction preview expired before verification',
      { chainId: prepared.chainId, networkId: prepared.networkId }
    )
  }
  return {
    [verifiedPreparedBrand]: true,
    prepared,
    signed,
    verifiedAtMs
  }
}

export function disposePreparedTransaction(transaction: PreparedTransaction): void {
  transaction.signing.payload.fill(0)
}

export function disposeSignedTransaction(transaction: SignedTransaction): void {
  transaction.encoded.fill(0)
}

type TerminalState = 'cancelled' | 'expired' | 'used'

interface StoredPrepared<TData extends JsonObject> {
  transaction: PreparedTransaction<TData>
  timer: ReturnType<typeof setTimeout>
}

/**
 * Main-process single-use store. It clones the previewed bytes, rechecks their
 * commitment immediately before signing, and wipes its copies on every exit.
 */
export class PreparedTransactionStore<
  TData extends JsonObject = JsonObject
> {
  readonly #entries = new Map<string, StoredPrepared<TData>>()
  readonly #terminal = new Map<string, TerminalState>()
  readonly #now: () => number

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  add(transaction: PreparedTransaction<TData>): PreparedTransactionPreview {
    this.prune()
    const stored = clonePreparedTransaction(transaction)
    // Registration is an ownership transfer. Keep one controlled copy only.
    disposePreparedTransaction(transaction)
    const id = randomUUID()
    const timer = setTimeout(
      () => this.#expire(id),
      Math.max(0, stored.expiresAtMs - this.#now())
    )
    timer.unref()
    this.#entries.set(id, { transaction: stored, timer })
    return {
      id,
      commitment: stored.commitment,
      chainId: stored.chainId,
      networkId: stored.networkId,
      operation: stored.operation,
      expiresAt: new Date(stored.expiresAtMs).toISOString(),
      intent: cloneIntent(stored.intent)
    }
  }

  async confirm<TResult>(
    id: string,
    signer: PreparedTransactionSigner<TData>,
    broadcast: (transaction: VerifiedPreparedTransaction<TData>) => Promise<TResult>,
    beforeSign?: (
      transaction: Readonly<PreparedTransaction<TData>>
    ) => Promise<void> | void
  ): Promise<TResult> {
    assertPreparedTransactionSigner(signer)
    const prepared = this.#take(id)
    const signerInput = clonePreparedTransaction(prepared)
    const preflightInput = beforeSign
      ? clonePreparedTransaction(prepared)
      : undefined
    let signed: SignedTransaction | undefined
    try {
      if (beforeSign && preflightInput) {
        await beforeSign(preflightInput)
        assertPreparedTransactionIntegrity(preflightInput)
      }
      signed = await signer.signPrepared(signerInput)
      assertPreparedTransactionIntegrity(signerInput)
      const verified = verifySignedPreparedTransaction(
        prepared,
        signed,
        this.#now()
      )
      return await broadcast(verified)
    } finally {
      if (preflightInput) disposePreparedTransaction(preflightInput)
      disposePreparedTransaction(signerInput)
      disposePreparedTransaction(prepared)
      if (signed) disposeSignedTransaction(signed)
    }
  }

  cancel(id: string): void {
    const entry = this.#entries.get(id)
    if (!entry) return
    this.#entries.delete(id)
    clearTimeout(entry.timer)
    disposePreparedTransaction(entry.transaction)
    this.#remember(id, 'cancelled')
  }

  prune(): void {
    const current = this.#now()
    for (const [id, entry] of this.#entries) {
      if (entry.transaction.expiresAtMs <= current) this.#expire(id)
    }
  }

  dispose(): void {
    for (const entry of this.#entries.values()) {
      clearTimeout(entry.timer)
      disposePreparedTransaction(entry.transaction)
    }
    this.#entries.clear()
    this.#terminal.clear()
  }

  #take(id: string): PreparedTransaction<TData> {
    const entry = this.#entries.get(id)
    if (entry && entry.transaction.expiresAtMs <= this.#now()) {
      this.#expire(id)
      throw new ChainAdapterError('preview_expired', 'Transaction preview expired')
    }
    if (!entry) {
      const terminal = this.#terminal.get(id)
      throw new ChainAdapterError(
        terminal === 'expired' ? 'preview_expired' : 'preview_already_used',
        terminal === 'expired'
          ? 'Transaction preview expired'
          : 'Transaction preview is missing, cancelled, or already used'
      )
    }
    this.#entries.delete(id)
    clearTimeout(entry.timer)
    this.#remember(id, 'used')
    return entry.transaction
  }

  #expire(id: string): void {
    const entry = this.#entries.get(id)
    if (!entry) return
    this.#entries.delete(id)
    clearTimeout(entry.timer)
    disposePreparedTransaction(entry.transaction)
    this.#remember(id, 'expired')
  }

  #remember(id: string, state: TerminalState): void {
    this.#terminal.set(id, state)
    while (this.#terminal.size > MAX_TERMINAL_PREVIEWS) {
      const oldest = this.#terminal.keys().next().value
      if (typeof oldest !== 'string') break
      this.#terminal.delete(oldest)
    }
  }
}
