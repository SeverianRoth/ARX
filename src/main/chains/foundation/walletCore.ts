import { randomUUID } from 'node:crypto'

import { ChainAdapterError } from './errors'

export const WALLET_CORE_REFERENCE = Object.freeze({
  repository: 'https://github.com/trustwallet/wallet-core',
  version: '4.7.1',
  commit: '12f09abe496937576b44ae043d9f6fbcdd52ac11',
  protocolVersion: 1,
  packageIntegrity:
    'sha512-CblrpUow9LjLw5MKFr0nVA5Z9PyCuq+UT6upkbPoEoKB8VnbfEQrzifnQ3KS3nLqWp/VVaqyu+EFfgTvGsRByw==',
  assetSha256: Object.freeze({
    'dist/index.js':
      '29b0e4210f467baafdde988e836619bf2aaad59520a3daad91878a2a0615a551',
    'dist/generated/core_proto.js':
      '15fe12cb920712f64cdaaa4f03ef4cd7cc517440c9913912b356617e09cfcb8e',
    'dist/lib/wallet-core.js':
      '48f4318878e45d416c023151529d3ea80799bbce1ff0b76bf9ebc99d51218c0c',
    'dist/lib/wallet-core.wasm':
      'ff8cd90bf1dd67aec3369f62907cb02840bf49511b1a3ea062873f3959674877'
  })
} as const)

export const WALLET_CORE_OPERATIONS = [
  'derive-public-account',
  'validate-address',
  'sign',
  'sign-digest-with-derived-key',
  'plan',
  'preimage-hashes',
  'compile-with-signatures'
] as const

export type WalletCoreOperation = (typeof WALLET_CORE_OPERATIONS)[number]
export type WalletCoreHostMode = 'wasm' | 'native' | 'sidecar'

const MAX_WALLET_CORE_PAYLOAD_BYTES = 16 * 1024 * 1024
const WALLET_CORE_HOST_TIMEOUT_MS = 30_000
const walletCoreAdapterBridgeBrand: unique symbol = Symbol(
  'ARXWalletCoreAdapterBridge'
)

function isWalletCoreOperation(value: unknown): value is WalletCoreOperation {
  return (
    typeof value === 'string' &&
    (WALLET_CORE_OPERATIONS as readonly string[]).includes(value)
  )
}

function withWalletCoreTimeout<TResult>(
  operation: Promise<TResult>,
  code: 'signer_unavailable' | 'signing_failed'
): Promise<TResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ChainAdapterError(code, 'The local Wallet Core host timed out'))
    }, WALLET_CORE_HOST_TIMEOUT_MS)
    timer.unref()
    operation.then(
      (result) => {
        clearTimeout(timer)
        resolve(result)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Mutable secret owner with deliberately redacted serialization. Callers own
 * disposal; bridge calls operate on a temporary copy and wipe that copy.
 */
export class SensitiveBytes {
  #bytes: Uint8Array | undefined

  constructor(bytes: Uint8Array) {
    if (bytes.byteLength === 0) {
      throw new ChainAdapterError('invalid_request', 'Secret bytes must not be empty')
    }
    this.#bytes = Uint8Array.from(bytes)
    Object.freeze(this)
  }

  get byteLength(): number {
    return this.#requireBytes().byteLength
  }

  async withBytes<TResult>(
    operation: (bytes: Uint8Array) => Promise<TResult> | TResult
  ): Promise<TResult> {
    const copy = Uint8Array.from(this.#requireBytes())
    try {
      return await operation(copy)
    } finally {
      copy.fill(0)
    }
  }

  dispose(): void {
    this.#bytes?.fill(0)
    this.#bytes = undefined
  }

  toJSON(): string {
    return '[REDACTED]'
  }

  #requireBytes(): Uint8Array {
    if (!this.#bytes) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'Sensitive signing material has been disposed'
      )
    }
    return this.#bytes
  }
}

Object.freeze(SensitiveBytes.prototype)

export interface WalletCoreHandshake {
  protocolVersion: 1
  walletCoreVersion: string
  walletCoreCommit: string
  hostMode: WalletCoreHostMode
  /** Wallet Core hosts must be local-only and receive no network transport. */
  networkAccess: false
  supportedOperations: readonly WalletCoreOperation[]
}

interface WalletCoreRequestBase {
  protocolVersion: 1
  requestId: string
  operation: WalletCoreOperation
  coinType: number
}

export type WalletCoreHostRequest =
  | (WalletCoreRequestBase & {
      operation: 'derive-public-account'
      derivationPath: string
      /**
       * Canonical BIP39 entropy. ARX uses an empty BIP39 passphrase and keeps
       * this value behind an opaque main-process signing-key reference.
       */
      entropy: Uint8Array
    })
  | (WalletCoreRequestBase & {
      operation: 'validate-address'
      address: string
    })
  | (WalletCoreRequestBase & {
      operation: 'sign'
      /** Serialized chain SigningInput, including any transient key field. */
      signingInput: Uint8Array
    })
  | (WalletCoreRequestBase & {
      operation: 'sign-digest-with-derived-key'
      derivationPath: string
      /** Canonical BIP39 entropy; owned only by the main-process key lease. */
      entropy: Uint8Array
      /** Exact compiler-produced digest to sign. */
      digest: Uint8Array
    })
  | (WalletCoreRequestBase & {
      operation: 'plan' | 'preimage-hashes'
      signingInput: Uint8Array
    })
  | (WalletCoreRequestBase & {
      operation: 'compile-with-signatures'
      signingInput: Uint8Array
      signatures: readonly Uint8Array[]
      publicKeys: readonly Uint8Array[]
      publicKeyType?: number
    })

export interface WalletCoreHostResult {
  address?: string
  publicKey?: Uint8Array
  publicKeyType?: number
  signature?: Uint8Array
  valid?: boolean
  payload?: Uint8Array
}

export type WalletCoreHostResponse =
  | {
      protocolVersion: 1
      requestId: string
      operation: WalletCoreOperation
      ok: true
      result: WalletCoreHostResult
    }
  | {
      protocolVersion: 1
      requestId: string
      operation: WalletCoreOperation
      ok: false
      error: {
        code: string
        message: string
      }
    }

/**
 * Binary-capable IPC channel implemented by either a direct native binding or
 * a local sidecar pipe. It is intentionally not an HTTP/RPC client.
 */
export interface WalletCoreChannel {
  handshake(): Promise<WalletCoreHandshake>
  invoke(request: WalletCoreHostRequest): Promise<WalletCoreHostResponse>
  close(): Promise<void> | void
}

export interface WalletCoreHost extends WalletCoreChannel {
  readonly mode: WalletCoreHostMode
}

abstract class DelegatingWalletCoreHost implements WalletCoreHost {
  abstract readonly mode: WalletCoreHostMode
  readonly #channel: WalletCoreChannel

  constructor(channel: WalletCoreChannel) {
    this.#channel = channel
  }

  handshake(): Promise<WalletCoreHandshake> {
    return this.#channel.handshake()
  }

  invoke(request: WalletCoreHostRequest): Promise<WalletCoreHostResponse> {
    return this.#channel.invoke(request)
  }

  close(): Promise<void> | void {
    return this.#channel.close()
  }
}

export class NativeWalletCoreHost extends DelegatingWalletCoreHost {
  readonly mode = 'native' as const
}

export class SidecarWalletCoreHost extends DelegatingWalletCoreHost {
  readonly mode = 'sidecar' as const
}

export interface WalletCoreDerivedAccount {
  address: string
  publicKey: Uint8Array
  publicKeyType?: number
}

export interface WalletCoreDerivedSignature {
  signature: Uint8Array
  publicKey: Uint8Array
  publicKeyType?: number
}

export interface WalletCoreBridge {
  readonly mode: WalletCoreHostMode
  initialize(): Promise<void>
  derivePublicAccount(request: {
    coinType: number
    derivationPath: string
    entropy: SensitiveBytes
  }): Promise<WalletCoreDerivedAccount>
  validateAddress(request: {
    coinType: number
    address: string
  }): Promise<boolean>
  sign(request: {
    coinType: number
    signingInput: SensitiveBytes
  }): Promise<Uint8Array>
  signDigestWithDerivedKey(request: {
    coinType: number
    derivationPath: string
    entropy: SensitiveBytes
    digest: Uint8Array
  }): Promise<WalletCoreDerivedSignature>
  plan(request: {
    coinType: number
    signingInput: Uint8Array
  }): Promise<Uint8Array>
  preImageHashes(request: {
    coinType: number
    signingInput: Uint8Array
  }): Promise<Uint8Array>
  compileWithSignatures(request: {
    coinType: number
    signingInput: Uint8Array
    signatures: readonly Uint8Array[]
    publicKeys: readonly Uint8Array[]
    publicKeyType?: number
  }): Promise<Uint8Array>
  dispose(): Promise<void>
}

/** Public-only Wallet Core surface exposed to chain adapters. */
export interface WalletCoreAdapterBridge
  extends Pick<
    WalletCoreBridge,
    | 'mode'
    | 'validateAddress'
    | 'plan'
    | 'preImageHashes'
    | 'compileWithSignatures'
  > {
  readonly [walletCoreAdapterBridgeBrand]: true
}

class PublicWalletCoreAdapterBridge implements WalletCoreAdapterBridge {
  readonly [walletCoreAdapterBridgeBrand] = true as const
  readonly mode: WalletCoreHostMode
  readonly #bridge: WalletCoreBridge

  constructor(bridge: WalletCoreBridge) {
    this.#bridge = bridge
    this.mode = bridge.mode
  }

  validateAddress(
    request: Parameters<WalletCoreBridge['validateAddress']>[0]
  ): Promise<boolean> {
    return this.#bridge.validateAddress(request)
  }

  plan(
    request: Parameters<WalletCoreBridge['plan']>[0]
  ): Promise<Uint8Array> {
    return this.#bridge.plan(request)
  }

  preImageHashes(
    request: Parameters<WalletCoreBridge['preImageHashes']>[0]
  ): Promise<Uint8Array> {
    return this.#bridge.preImageHashes(request)
  }

  compileWithSignatures(
    request: Parameters<WalletCoreBridge['compileWithSignatures']>[0]
  ): Promise<Uint8Array> {
    return this.#bridge.compileWithSignatures(request)
  }
}

Object.freeze(PublicWalletCoreAdapterBridge.prototype)

export function createWalletCoreAdapterBridge(
  bridge: WalletCoreBridge
): WalletCoreAdapterBridge {
  return Object.freeze(new PublicWalletCoreAdapterBridge(bridge))
}

export function assertWalletCoreAdapterBridge(
  value: unknown
): asserts value is WalletCoreAdapterBridge {
  if (
    typeof value !== 'object' ||
    value === null ||
    !(walletCoreAdapterBridgeBrand in value) ||
    value[walletCoreAdapterBridgeBrand] !== true
  ) {
    throw new ChainAdapterError(
      'signer_unavailable',
      'Chain modules require the public-only Wallet Core bridge'
    )
  }
}

function assertCoinType(coinType: number): void {
  if (!Number.isSafeInteger(coinType) || coinType < 0 || coinType > 0xffff_ffff) {
    throw new ChainAdapterError('invalid_request', 'Wallet Core coin type is invalid')
  }
}

function assertPayloadSize(
  payload: unknown,
  label: string
): asserts payload is Uint8Array {
  if (
    !(payload instanceof Uint8Array) ||
    payload.byteLength === 0 ||
    payload.byteLength > MAX_WALLET_CORE_PAYLOAD_BYTES
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      `${label} is empty or exceeds the Wallet Core IPC limit`
    )
  }
}

function cloneHostResult(result: WalletCoreHostResult): WalletCoreHostResult {
  if (
    (result.address !== undefined && typeof result.address !== 'string') ||
    (result.address?.length ?? 0) > 512 ||
    (result.publicKey !== undefined && !(result.publicKey instanceof Uint8Array)) ||
    (result.signature !== undefined && !(result.signature instanceof Uint8Array)) ||
    (result.publicKeyType !== undefined &&
      (!Number.isSafeInteger(result.publicKeyType) ||
        result.publicKeyType < 0 ||
        result.publicKeyType > 0xffff_ffff)) ||
    (result.valid !== undefined && typeof result.valid !== 'boolean') ||
    (result.payload !== undefined && !(result.payload instanceof Uint8Array))
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned malformed result fields'
    )
  }
  if (
    (result.publicKey?.byteLength ?? 0) > 1_024 ||
    (result.signature?.byteLength ?? 0) > 1_024 ||
    (result.payload?.byteLength ?? 0) > MAX_WALLET_CORE_PAYLOAD_BYTES
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core response exceeds the IPC safety limit'
    )
  }
  return {
    address: result.address,
    publicKey: result.publicKey ? Uint8Array.from(result.publicKey) : undefined,
    publicKeyType: result.publicKeyType,
    signature: result.signature ? Uint8Array.from(result.signature) : undefined,
    valid: result.valid,
    payload: result.payload ? Uint8Array.from(result.payload) : undefined
  }
}

/**
 * Revision-locked main-process client. It rejects an unpinned host before any
 * operation, validates request/response correlation, and never receives a
 * network capability.
 */
export class PinnedWalletCoreBridge implements WalletCoreBridge {
  readonly mode: WalletCoreHostMode
  readonly #host: WalletCoreHost
  #supported = new Set<WalletCoreOperation>()
  #initialized = false
  #disposed = false

  constructor(host: WalletCoreHost) {
    this.#host = host
    this.mode = host.mode
  }

  async initialize(): Promise<void> {
    if (this.#disposed) {
      throw new ChainAdapterError('signer_unavailable', 'Wallet Core is disposed')
    }
    if (this.#initialized) return
    let handshake: WalletCoreHandshake
    try {
      handshake = await withWalletCoreTimeout(
        this.#host.handshake(),
        'signer_unavailable'
      )
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'signer_unavailable',
        'The local Wallet Core host did not complete its handshake',
        { cause: error }
      )
    }
    const handshakeDiagnostic =
      typeof handshake === 'object' && handshake !== null
        ? [
            `version=${String(handshake.walletCoreVersion)}`,
            `commit=${String(handshake.walletCoreCommit)}`,
            `mode=${String(handshake.hostMode)}`
          ].join(' ')
        : `type=${typeof handshake}`
    if (
      typeof handshake !== 'object' ||
      handshake === null ||
      handshake.protocolVersion !== WALLET_CORE_REFERENCE.protocolVersion ||
      handshake.walletCoreVersion !== WALLET_CORE_REFERENCE.version ||
      handshake.walletCoreCommit !== WALLET_CORE_REFERENCE.commit ||
      handshake.hostMode !== this.#host.mode ||
      handshake.networkAccess !== false ||
      !Array.isArray(handshake.supportedOperations) ||
      handshake.supportedOperations.length > WALLET_CORE_OPERATIONS.length ||
      !handshake.supportedOperations.every(isWalletCoreOperation) ||
      new Set(handshake.supportedOperations).size !==
        handshake.supportedOperations.length
    ) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'Wallet Core host revision or security policy does not match ARX',
        {
          diagnostic: handshakeDiagnostic
        }
      )
    }
    this.#supported = new Set(handshake.supportedOperations)
    this.#initialized = true
  }

  async derivePublicAccount(request: {
    coinType: number
    derivationPath: string
    entropy: SensitiveBytes
  }): Promise<WalletCoreDerivedAccount> {
    assertCoinType(request.coinType)
    if (![16, 20, 24, 28, 32].includes(request.entropy.byteLength)) {
      throw new ChainAdapterError(
        'invalid_request',
        'Wallet Core derivation requires canonical BIP39 entropy'
      )
    }
    if (
      request.derivationPath.length > 256 ||
      !/^m(?:\/[0-9]+'?)+$/u.test(request.derivationPath)
    ) {
      throw new ChainAdapterError('invalid_request', 'Derivation path is invalid')
    }
    const result = await request.entropy.withBytes((entropy) =>
      this.#invoke({
        protocolVersion: 1,
        requestId: randomUUID(),
        operation: 'derive-public-account',
        coinType: request.coinType,
        derivationPath: request.derivationPath,
        entropy
      })
    )
    if (!result.address?.trim() || !result.publicKey?.byteLength) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned an incomplete public account'
      )
    }
    return {
      address: result.address,
      publicKey: result.publicKey,
      publicKeyType: result.publicKeyType
    }
  }

  async validateAddress(request: {
    coinType: number
    address: string
  }): Promise<boolean> {
    assertCoinType(request.coinType)
    if (!request.address.trim() || request.address.length > 512) {
      throw new ChainAdapterError(
        'invalid_address',
        'Address is empty or exceeds the Wallet Core safety limit'
      )
    }
    const result = await this.#invoke({
      protocolVersion: 1,
      requestId: randomUUID(),
      operation: 'validate-address',
      coinType: request.coinType,
      address: request.address
    })
    if (typeof result.valid !== 'boolean') {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned an invalid address-validation result'
      )
    }
    return result.valid
  }

  async sign(request: {
    coinType: number
    signingInput: SensitiveBytes
  }): Promise<Uint8Array> {
    assertCoinType(request.coinType)
    if (request.signingInput.byteLength > MAX_WALLET_CORE_PAYLOAD_BYTES) {
      throw new ChainAdapterError(
        'invalid_request',
        'Signing input exceeds the Wallet Core IPC limit'
      )
    }
    const result = await request.signingInput.withBytes((signingInput) =>
      this.#invoke({
        protocolVersion: 1,
        requestId: randomUUID(),
        operation: 'sign',
        coinType: request.coinType,
        signingInput
      })
    )
    return this.#requirePayload(result, 'Wallet Core signing')
  }

  async signDigestWithDerivedKey(request: {
    coinType: number
    derivationPath: string
    entropy: SensitiveBytes
    digest: Uint8Array
  }): Promise<WalletCoreDerivedSignature> {
    assertCoinType(request.coinType)
    if (![16, 20, 24, 28, 32].includes(request.entropy.byteLength)) {
      throw new ChainAdapterError(
        'invalid_request',
        'Wallet Core signing requires canonical BIP39 entropy'
      )
    }
    if (
      request.derivationPath.length > 256 ||
      !/^m(?:\/[0-9]+'?)+$/u.test(request.derivationPath)
    ) {
      throw new ChainAdapterError('invalid_request', 'Derivation path is invalid')
    }
    assertPayloadSize(request.digest, 'Signing digest')
    if (request.digest.byteLength > 1_024) {
      throw new ChainAdapterError(
        'invalid_request',
        'Signing digest exceeds the Wallet Core safety limit'
      )
    }
    const digest = Uint8Array.from(request.digest)
    try {
      const result = await request.entropy.withBytes((entropy) =>
        this.#invoke({
          protocolVersion: 1,
          requestId: randomUUID(),
          operation: 'sign-digest-with-derived-key',
          coinType: request.coinType,
          derivationPath: request.derivationPath,
          entropy,
          digest
        })
      )
      if (!result.signature?.byteLength || !result.publicKey?.byteLength) {
        throw new ChainAdapterError(
          'verification_failed',
          'Wallet Core returned an incomplete derived signature'
        )
      }
      return {
        signature: result.signature,
        publicKey: result.publicKey,
        publicKeyType: result.publicKeyType
      }
    } finally {
      digest.fill(0)
    }
  }

  async plan(request: {
    coinType: number
    signingInput: Uint8Array
  }): Promise<Uint8Array> {
    return this.#invokePayloadOperation('plan', request)
  }

  async preImageHashes(request: {
    coinType: number
    signingInput: Uint8Array
  }): Promise<Uint8Array> {
    return this.#invokePayloadOperation('preimage-hashes', request)
  }

  async compileWithSignatures(request: {
    coinType: number
    signingInput: Uint8Array
    signatures: readonly Uint8Array[]
    publicKeys: readonly Uint8Array[]
    publicKeyType?: number
  }): Promise<Uint8Array> {
    assertCoinType(request.coinType)
    assertPayloadSize(request.signingInput, 'Signing input')
    if (
      request.signatures.length === 0 ||
      request.signatures.length !== request.publicKeys.length
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Wallet Core signatures and public keys must be non-empty and aligned'
      )
    }
    let totalBytes = request.signingInput.byteLength
    for (const [index, signature] of request.signatures.entries()) {
      assertPayloadSize(signature, `Signature ${index + 1}`)
      totalBytes += signature.byteLength
    }
    for (const [index, publicKey] of request.publicKeys.entries()) {
      assertPayloadSize(publicKey, `Public key ${index + 1}`)
      totalBytes += publicKey.byteLength
    }
    if (totalBytes > MAX_WALLET_CORE_PAYLOAD_BYTES) {
      throw new ChainAdapterError(
        'invalid_request',
        'Wallet Core compilation request exceeds the IPC limit'
      )
    }
    if (
      request.publicKeyType !== undefined &&
      (!Number.isSafeInteger(request.publicKeyType) ||
        request.publicKeyType < 0 ||
        request.publicKeyType > 0xffff_ffff)
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Wallet Core public key type is invalid'
      )
    }
    const result = await this.#invoke({
      protocolVersion: 1,
      requestId: randomUUID(),
      operation: 'compile-with-signatures',
      coinType: request.coinType,
      signingInput: Uint8Array.from(request.signingInput),
      signatures: request.signatures.map((signature) => Uint8Array.from(signature)),
      publicKeys: request.publicKeys.map((key) => Uint8Array.from(key)),
      publicKeyType: request.publicKeyType
    })
    return this.#requirePayload(result, 'Wallet Core compilation')
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#initialized = false
    this.#supported.clear()
    await this.#host.close()
  }

  async #invokePayloadOperation(
    operation: 'plan' | 'preimage-hashes',
    request: { coinType: number; signingInput: Uint8Array }
  ): Promise<Uint8Array> {
    assertCoinType(request.coinType)
    assertPayloadSize(request.signingInput, 'Signing input')
    const result = await this.#invoke({
      protocolVersion: 1,
      requestId: randomUUID(),
      operation,
      coinType: request.coinType,
      signingInput: Uint8Array.from(request.signingInput)
    })
    return this.#requirePayload(result, `Wallet Core ${operation}`)
  }

  async #invoke(request: WalletCoreHostRequest): Promise<WalletCoreHostResult> {
    if (!this.#initialized || this.#disposed) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'Wallet Core must be initialized before use'
      )
    }
    if (!this.#supported.has(request.operation)) {
      throw new ChainAdapterError(
        'unsupported',
        `The pinned Wallet Core host does not support ${request.operation}`
      )
    }
    let response: WalletCoreHostResponse
    try {
      response = await withWalletCoreTimeout(
        this.#host.invoke(request),
        request.operation === 'sign' ||
          request.operation === 'sign-digest-with-derived-key'
          ? 'signing_failed'
          : 'signer_unavailable'
      )
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        request.operation === 'sign' ||
          request.operation === 'sign-digest-with-derived-key'
          ? 'signing_failed'
          : 'signer_unavailable',
        'The local Wallet Core host failed',
        { cause: error }
      )
    }
    if (
      typeof response !== 'object' ||
      response === null ||
      response.protocolVersion !== 1 ||
      response.requestId !== request.requestId ||
      response.operation !== request.operation
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned a mismatched response envelope'
      )
    }
    if (!response.ok) {
      const diagnostic =
        typeof response.error === 'object' && response.error !== null
          ? `${String(response.error.code)}: ${String(response.error.message)}`
          : 'Malformed Wallet Core error response'
      throw new ChainAdapterError(
        request.operation === 'sign' ||
          request.operation === 'sign-digest-with-derived-key'
          ? 'signing_failed'
          : 'signer_unavailable',
        'Wallet Core rejected the operation',
        { diagnostic }
      )
    }
    if (typeof response.result !== 'object' || response.result === null) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned a malformed result'
      )
    }
    return cloneHostResult(response.result)
  }

  #requirePayload(result: WalletCoreHostResult, label: string): Uint8Array {
    if (!result.payload?.byteLength) {
      throw new ChainAdapterError(
        'verification_failed',
        `${label} returned an empty payload`
      )
    }
    return result.payload
  }
}
