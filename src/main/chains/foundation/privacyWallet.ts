import type { JsonObject } from './adapter'
import { ChainAdapterError } from './errors'
import { SensitiveBytes } from './walletCore'

const UINT64_MAX = 0xffff_ffff_ffff_ffffn
const MAX_NATIVE_BYTES = 16 * 1024 * 1024

export type PrivacyChainId = 'monero' | 'zcash'

export type PrivacyWalletScanPolicy =
  | { kind: 'generated'; birthday: string }
  | { kind: 'restored' }
  | { kind: 'transaction'; transactionId: string }

export interface PrivacyWalletHandshake {
  protocolVersion: 1
  chainId: PrivacyChainId
  engine: string
  engineVersion: string
  engineCommit: string
  hostMode: 'sidecar'
  networkAccess: 'proxy-only'
  supportedNetworks: readonly string[]
}

export interface PrivacyWalletOpenRequest {
  leaseId: string
  chainId: PrivacyChainId
  networkId: string
  profileId: string
  accountIndex: number
  /** Missing policies are treated as restored wallets and scan conservatively. */
  scanPolicy?: PrivacyWalletScanPolicy
  /** Canonical 64-byte BIP39 seed. The host must copy and wipe it in-call. */
  seed: Uint8Array
}

export interface PrivacyWalletDeriveAddressRequest {
  chainId: PrivacyChainId
  networkId: string
  accountIndex: number
  addressIndex: number
  receiverPolicy: 'sapling'
  /** Canonical 64-byte BIP39 seed. The host must copy and wipe it in-call. */
  seed: Uint8Array
}

export interface PrivacyWalletSession {
  sessionId: string
  chainId: PrivacyChainId
  networkId: string
  address: string
  publicKey?: Uint8Array
  metadata?: JsonObject
}

export interface PrivacyWalletBalanceResult {
  amountAtomic: string
  unlockedAtomic: string
  /** Zcash-only exact split; absent for privacy chains without public pools. */
  shieldedAtomic?: string
  shieldedUnlockedAtomic?: string
  transparentAtomic?: string
  transparentUnlockedAtomic?: string
  observedAt: string
  blockReference?: string
  metadata?: JsonObject
}

export interface PrivacyWalletHistoryItem {
  transactionId: string
  status: 'pending' | 'confirmed' | 'failed'
  direction: 'received' | 'sent' | 'self'
  amountAtomic: string
  counterparty?: string
  blockReference?: string
  timestamp?: string
  metadata?: JsonObject
}

export interface PrivacyWalletHistoryResult {
  items: readonly PrivacyWalletHistoryItem[]
  nextCursor?: string
  complete: boolean
  observedAt: string
}

export interface PrivacyWalletAddressValidation {
  valid: boolean
  normalizedAddress?: string
  reason?: string
  metadata?: JsonObject
}

export interface PrivacyWalletPreparedResult {
  payload: Uint8Array
  payloadFormat: string
  signedFormat: string
  transactionId: string
  amountAtomic: string
  feeAtomic: string
  expiresAtMs: number
  warnings: readonly string[]
  metadata?: JsonObject
}

export interface PrivacyWalletSendEstimate {
  feeAtomic: string
  maximumAmountAtomic: string
}

export interface PrivacyWalletFinalizedResult {
  encoded: Uint8Array
  format: string
  transactionId: string
}

export interface PrivacyWalletBroadcastResult {
  transactionId: string
  acceptedAt: string
  metadata?: JsonObject
}

export interface PrivacyWalletHost {
  readonly chainId: PrivacyChainId
  handshake(): Promise<PrivacyWalletHandshake>
  openSession(request: PrivacyWalletOpenRequest): Promise<PrivacyWalletSession>
  deriveReceiveAddress?(
    request: PrivacyWalletDeriveAddressRequest
  ): Promise<{ address: string; metadata?: JsonObject }>
  closeSession(sessionId: string): Promise<void>
  validateAddress(
    networkId: string,
    address: string,
    receiverPolicy?: 'shielded' | 'transparent'
  ): Promise<PrivacyWalletAddressValidation>
  refreshBalance(sessionId: string): Promise<PrivacyWalletBalanceResult>
  refreshHistory(
    sessionId: string,
    request: { cursor?: string; limit?: number }
  ): Promise<PrivacyWalletHistoryResult>
  getReceiveAddress(
    sessionId: string,
    addressIndex?: number,
    receiverPolicy?: 'shielded' | 'sapling'
  ): Promise<{ address: string; metadata?: JsonObject }>
  getTransparentAddress?(
    sessionId: string
  ): Promise<{ address: string; metadata?: JsonObject }>
  prepareSend(
    sessionId: string,
    request: {
      to: string
      amountAtomic: string
      memo?: string
      memoRecipient?: string
    }
  ): Promise<PrivacyWalletPreparedResult>
  estimateSend?(
    sessionId: string,
    request: { to: string; amountAtomic: string; memo?: string; memoRecipient?: string }
  ): Promise<PrivacyWalletSendEstimate>
  prepareShield?(
    sessionId: string
  ): Promise<PrivacyWalletPreparedResult>
  prepareTransparentSend?(
    sessionId: string,
    request: {
      to: string
      amountAtomic: string
      memo?: string
    }
  ): Promise<PrivacyWalletPreparedResult>
  prepareUnshield?(
    sessionId: string
  ): Promise<PrivacyWalletPreparedResult>
  finalizePrepared(
    sessionId: string,
    request: {
      payload: Uint8Array
      payloadFormat: string
      signedFormat: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletFinalizedResult>
  broadcast(
    sessionId: string,
    request: {
      encoded: Uint8Array
      format: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletBroadcastResult>
  dispose(): Promise<void>
}

interface BoundLease {
  readonly host: PrivacyWalletHost
  readonly session: PrivacyWalletSession
}

const privacyWalletAdapterBridgeBrand: unique symbol = Symbol(
  'ARXPrivacyWalletAdapterBridge'
)

export interface PrivacyWalletAdapterBridge {
  readonly [privacyWalletAdapterBridgeBrand]: true
  validateAddress(
    chainId: PrivacyChainId,
    networkId: string,
    address: string,
    receiverPolicy?: 'shielded' | 'transparent'
  ): Promise<PrivacyWalletAddressValidation>
  refreshBalance(leaseId: string): Promise<PrivacyWalletBalanceResult>
  refreshHistory(
    leaseId: string,
    request: { cursor?: string; limit?: number }
  ): Promise<PrivacyWalletHistoryResult>
  getReceiveAddress(
    leaseId: string,
    addressIndex?: number,
    receiverPolicy?: 'shielded' | 'transparent' | 'sapling'
  ): Promise<{ address: string; metadata?: JsonObject }>
  prepareSend(
    leaseId: string,
    request: {
      to: string
      amountAtomic: string
      memo?: string
      memoRecipient?: string
    }
  ): Promise<PrivacyWalletPreparedResult>
  prepareShield(leaseId: string): Promise<PrivacyWalletPreparedResult>
  prepareTransparentSend(
    leaseId: string,
    request: { to: string; amountAtomic: string; memo?: string }
  ): Promise<PrivacyWalletPreparedResult>
  prepareUnshield(leaseId: string): Promise<PrivacyWalletPreparedResult>
  broadcast(
    leaseId: string,
    request: {
      encoded: Uint8Array
      format: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletBroadcastResult>
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[a-z0-9][a-z0-9:-]{0,255}$/u.test(value)) {
    throw new ChainAdapterError('invalid_request', `${label} is invalid`)
  }
}

function assertAtomic(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]{0,19})$/u.test(value) ||
    BigInt(value) > UINT64_MAX
  ) {
    throw new ChainAdapterError('invalid_amount', `${label} is invalid`)
  }
}

function assertTimestamp(value: string, label: string): void {
  if (
    typeof value !== 'string' ||
    value.length > 64 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `The privacy wallet host returned an invalid ${label}`
    )
  }
}

function assertScanPolicy(policy: PrivacyWalletScanPolicy | undefined): void {
  if (policy === undefined || policy.kind === 'restored') return
  if (policy.kind === 'generated') {
    assertTimestamp(policy.birthday, 'scan birthday')
    return
  }
  if (
    policy.kind === 'transaction' &&
    /^[a-fA-F0-9]{64}$/u.test(policy.transactionId)
  ) {
    return
  }
  throw new ChainAdapterError(
    'invalid_request',
    'Privacy wallet scan policy is invalid'
  )
}

function cloneMetadata(metadata: JsonObject | undefined): JsonObject | undefined {
  if (metadata === undefined) return undefined
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The privacy wallet host returned malformed metadata'
    )
  }
  try {
    return structuredClone(metadata)
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'The privacy wallet host returned uncloneable metadata',
      { cause }
    )
  }
}

function assertSession(
  request: Omit<PrivacyWalletOpenRequest, 'seed'>,
  session: PrivacyWalletSession
): void {
  if (
    !session.sessionId ||
    session.sessionId.length > 256 ||
    session.chainId !== request.chainId ||
    session.networkId !== request.networkId ||
    !session.address ||
    session.address.length > 512 ||
    (session.publicKey !== undefined &&
      (!(session.publicKey instanceof Uint8Array) ||
        session.publicKey.byteLength === 0 ||
        session.publicKey.byteLength > 1_024))
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The privacy wallet host returned a mismatched session'
    )
  }
}

export class PrivacyWalletBridge {
  readonly #hosts = new Map<PrivacyChainId, PrivacyWalletHost>()
  readonly #handshakes = new Map<PrivacyChainId, PrivacyWalletHandshake>()
  readonly #leases = new Map<string, BoundLease>()
  readonly #closingLeases = new Set<Promise<void>>()

  constructor(hosts: readonly PrivacyWalletHost[]) {
    for (const host of hosts) {
      if (this.#hosts.has(host.chainId)) {
        throw new ChainAdapterError(
          'invalid_request',
          `Privacy wallet host ${host.chainId} is registered twice`
        )
      }
      this.#hosts.set(host.chainId, host)
    }
  }

  async initialize(): Promise<void> {
    if (this.#leases.size > 0) {
      throw new ChainAdapterError(
        'verification_failed',
        'Privacy wallet hosts cannot be reinitialized with active leases'
      )
    }
    this.#handshakes.clear()
    const verified = new Map<PrivacyChainId, PrivacyWalletHandshake>()
    for (const [chainId, host] of this.#hosts) {
      const handshake = await host.handshake()
      if (
        handshake.protocolVersion !== 1 ||
        handshake.chainId !== chainId ||
        handshake.hostMode !== 'sidecar' ||
        handshake.networkAccess !== 'proxy-only' ||
        !handshake.engine.trim() ||
        !handshake.engineVersion.trim() ||
        !/^[a-f0-9]{7,64}$/u.test(handshake.engineCommit) ||
        !Array.isArray(handshake.supportedNetworks) ||
        handshake.supportedNetworks.length === 0 ||
        handshake.supportedNetworks.length > 16 ||
        handshake.supportedNetworks.some(
          (networkId) =>
            typeof networkId !== 'string' ||
            !/^[a-z0-9][a-z0-9-]{0,127}$/u.test(networkId)
        ) ||
        new Set(handshake.supportedNetworks).size !==
          handshake.supportedNetworks.length
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          `Privacy wallet host ${chainId} failed its handshake`
        )
      }
      verified.set(chainId, Object.freeze({
        ...handshake,
        supportedNetworks: Object.freeze([...handshake.supportedNetworks])
      }))
    }
    for (const [chainId, handshake] of verified) {
      this.#handshakes.set(chainId, handshake)
    }
  }

  /** Derive a deterministic receiver without opening or scanning wallet state. */
  async deriveReceiveAddress(request: {
    chainId: PrivacyChainId
    networkId: string
    accountIndex: number
    addressIndex?: number
    receiverPolicy: 'sapling'
    seed: SensitiveBytes
  }): Promise<{ address: string; metadata?: JsonObject }> {
    assertIdentifier(request.networkId, 'Privacy wallet network ID')
    const addressIndex = request.addressIndex ?? 0
    if (
      !(request.seed instanceof SensitiveBytes) ||
      !Number.isSafeInteger(request.accountIndex) ||
      request.accountIndex < 0 ||
      request.accountIndex > 0x7fff_ffff ||
      !Number.isSafeInteger(addressIndex) ||
      addressIndex < 0 ||
      addressIndex > 0x7fff_ffff
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Privacy wallet address derivation is invalid'
      )
    }
    const host = this.#hosts.get(request.chainId)
    const handshake = this.#handshakes.get(request.chainId)
    if (
      !host ||
      !handshake?.supportedNetworks.includes(request.networkId) ||
      !host.deriveReceiveAddress
    ) {
      throw new ChainAdapterError(
        'unsupported',
        `${request.chainId} does not support stateless receive-address derivation`
      )
    }
    if (request.seed.byteLength !== 64) {
      throw new ChainAdapterError(
        'invalid_request',
        'Privacy wallet address derivation requires a 64-byte BIP39 seed'
      )
    }
    const result = await request.seed.withBytes((seed) =>
      host.deriveReceiveAddress!({
        chainId: request.chainId,
        networkId: request.networkId,
        accountIndex: request.accountIndex,
        addressIndex,
        receiverPolicy: request.receiverPolicy,
        seed
      })
    )
    if (
      typeof result.address !== 'string' ||
      !result.address.trim() ||
      result.address.length > 512
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The privacy wallet host returned an invalid derived address'
      )
    }
    const metadata = cloneMetadata(result.metadata)
    return {
      address: result.address,
      ...(metadata ? { metadata } : {})
    }
  }

  adapterBridge(): PrivacyWalletAdapterBridge {
    const bridge = this
    return Object.freeze({
      [privacyWalletAdapterBridgeBrand]: true as const,
      validateAddress(
        chainId: PrivacyChainId,
        networkId: string,
        address: string,
        receiverPolicy?: 'shielded' | 'transparent'
      ) {
        return bridge.validateAddress(
          chainId,
          networkId,
          address,
          receiverPolicy
        )
      },
      refreshBalance(leaseId: string) {
        return bridge.refreshBalance(leaseId)
      },
      refreshHistory(
        leaseId: string,
        request: { cursor?: string; limit?: number }
      ) {
        return bridge.refreshHistory(leaseId, request)
      },
      getReceiveAddress(
        leaseId: string,
        addressIndex?: number,
        receiverPolicy?: 'shielded' | 'transparent' | 'sapling'
      ) {
        return bridge.getReceiveAddress(leaseId, addressIndex, receiverPolicy)
      },
      prepareSend(
        leaseId: string,
        request: {
          to: string
          amountAtomic: string
          memo?: string
          memoRecipient?: string
        }
      ) {
        return bridge.prepareSend(leaseId, request)
      },
      prepareShield(leaseId: string) {
        return bridge.prepareShield(leaseId)
      },
      prepareTransparentSend(
        leaseId: string,
        request: { to: string; amountAtomic: string; memo?: string }
      ) {
        return bridge.prepareTransparentSend(leaseId, request)
      },
      prepareUnshield(leaseId: string) {
        return bridge.prepareUnshield(leaseId)
      },
      broadcast(
        leaseId: string,
        request: {
          encoded: Uint8Array
          format: string
          expectedTransactionId: string
        }
      ) {
        return bridge.broadcast(leaseId, request)
      }
    })
  }

  async refreshBalance(leaseId: string): Promise<PrivacyWalletBalanceResult> {
    const lease = this.#requireLease(leaseId)
    const result = await lease.host.refreshBalance(lease.session.sessionId)
    assertAtomic(result.amountAtomic, 'Privacy wallet balance')
    assertAtomic(result.unlockedAtomic, 'Privacy wallet unlocked balance')
    const splitValues = [
      result.shieldedAtomic,
      result.shieldedUnlockedAtomic,
      result.transparentAtomic,
      result.transparentUnlockedAtomic
    ]
    const hasSplit = splitValues.some((value) => value !== undefined)
    if (hasSplit && splitValues.some((value) => value === undefined)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The privacy wallet host returned an incomplete balance split'
      )
    }
    if (hasSplit) {
      assertAtomic(result.shieldedAtomic, 'Privacy wallet shielded balance')
      assertAtomic(
        result.shieldedUnlockedAtomic,
        'Privacy wallet confirmed shielded balance'
      )
      assertAtomic(
        result.transparentAtomic,
        'Privacy wallet transparent balance'
      )
      assertAtomic(
        result.transparentUnlockedAtomic,
        'Privacy wallet confirmed transparent balance'
      )
      if (
        BigInt(result.shieldedAtomic) + BigInt(result.transparentAtomic) !==
          BigInt(result.amountAtomic) ||
        BigInt(result.shieldedUnlockedAtomic) +
            BigInt(result.transparentUnlockedAtomic) !==
          BigInt(result.unlockedAtomic)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The privacy wallet host returned contradictory split balances'
        )
      }
    }
    assertTimestamp(result.observedAt, 'balance timestamp')
    if (
      result.blockReference !== undefined &&
      (typeof result.blockReference !== 'string' ||
        result.blockReference.length < 1 ||
        result.blockReference.length > 256)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The privacy wallet host returned an invalid block reference'
      )
    }
    const metadata = cloneMetadata(result.metadata)
    return {
      amountAtomic: result.amountAtomic,
      unlockedAtomic: result.unlockedAtomic,
      ...(hasSplit
        ? {
            shieldedAtomic: result.shieldedAtomic,
            shieldedUnlockedAtomic: result.shieldedUnlockedAtomic,
            transparentAtomic: result.transparentAtomic,
            transparentUnlockedAtomic: result.transparentUnlockedAtomic
          }
        : {}),
      observedAt: result.observedAt,
      ...(result.blockReference
        ? { blockReference: result.blockReference }
        : {}),
      ...(metadata ? { metadata } : {})
    }
  }

  async refreshHistory(
    leaseId: string,
    request: { cursor?: string; limit?: number }
  ): Promise<PrivacyWalletHistoryResult> {
    if (
      (request.cursor !== undefined &&
        (typeof request.cursor !== 'string' || request.cursor.length > 256)) ||
      (request.limit !== undefined &&
        (!Number.isSafeInteger(request.limit) ||
          request.limit < 1 ||
          request.limit > 100))
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Privacy wallet history page is invalid'
      )
    }
    const lease = this.#requireLease(leaseId)
    const result = await lease.host.refreshHistory(
      lease.session.sessionId,
      request
    )
    if (
      !Array.isArray(result.items) ||
      result.items.length > (request.limit ?? 100) ||
      typeof result.complete !== 'boolean' ||
      (result.nextCursor !== undefined &&
        (typeof result.nextCursor !== 'string' ||
          result.nextCursor.length > 256))
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The privacy wallet host returned malformed history'
      )
    }
    assertTimestamp(result.observedAt, 'history timestamp')
    const items = result.items.map((item) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The privacy wallet host returned a malformed history item'
        )
      }
      assertAtomic(item.amountAtomic, 'Privacy wallet history amount')
      if (
        typeof item.transactionId !== 'string' ||
        !/^[a-fA-F0-9]{64}$/u.test(item.transactionId) ||
        !['pending', 'confirmed', 'failed'].includes(item.status) ||
        !['received', 'sent', 'self'].includes(item.direction) ||
        (item.counterparty !== undefined &&
          (typeof item.counterparty !== 'string' ||
            item.counterparty.length > 512)) ||
        (item.blockReference !== undefined &&
          (typeof item.blockReference !== 'string' ||
            item.blockReference.length > 256))
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The privacy wallet host returned a malformed history item'
        )
      }
      if (item.timestamp !== undefined) {
        assertTimestamp(item.timestamp, 'transaction timestamp')
      }
      const metadata = cloneMetadata(item.metadata)
      return {
        transactionId: item.transactionId.toLowerCase(),
        status: item.status,
        direction: item.direction,
        amountAtomic: item.amountAtomic,
        ...(item.counterparty ? { counterparty: item.counterparty } : {}),
        ...(item.blockReference
          ? { blockReference: item.blockReference }
          : {}),
        ...(item.timestamp ? { timestamp: item.timestamp } : {}),
        ...(metadata ? { metadata } : {})
      }
    })
    return {
      items,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      complete: result.complete,
      observedAt: result.observedAt
    }
  }

  async getReceiveAddress(
    leaseId: string,
    addressIndex?: number,
    receiverPolicy: 'shielded' | 'transparent' | 'sapling' = 'shielded'
  ): Promise<{ address: string; metadata?: JsonObject }> {
    if (
      addressIndex !== undefined &&
      (!Number.isSafeInteger(addressIndex) ||
        addressIndex < 0 ||
        addressIndex > 0x7fff_ffff)
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Privacy wallet receive index is invalid'
      )
    }
    const lease = this.#requireLease(leaseId)
    const result =
      receiverPolicy === 'transparent'
        ? await (() => {
            if (!lease.host.getTransparentAddress) {
              throw new ChainAdapterError(
                'unsupported',
                `${lease.session.chainId} does not expose a transparent receiver`
              )
            }
            return lease.host.getTransparentAddress(lease.session.sessionId)
          })()
        : await lease.host.getReceiveAddress(
            lease.session.sessionId,
            addressIndex,
            receiverPolicy
          )
    if (
      typeof result.address !== 'string' ||
      !result.address.trim() ||
      result.address.length > 512
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The privacy wallet host returned an invalid receive address'
      )
    }
    const metadata = cloneMetadata(result.metadata)
    return {
      address: result.address,
      ...(metadata ? { metadata } : {})
    }
  }

  async estimateSend(
    leaseId: string,
    request: { to: string; amountAtomic: string; memo?: string; memoRecipient?: string }
  ): Promise<PrivacyWalletSendEstimate> {
    assertAtomic(request.amountAtomic, 'Privacy wallet send amount')
    if (
      request.amountAtomic === '0' ||
      typeof request.to !== 'string' || !request.to.trim() || request.to.length > 512 ||
      (request.memo !== undefined && (typeof request.memo !== 'string' || request.memo.length > 512)) ||
      (request.memoRecipient !== undefined &&
        (typeof request.memoRecipient !== 'string' || !request.memoRecipient.trim() || request.memoRecipient.length > 512))
    ) {
      throw new ChainAdapterError('invalid_request', 'Privacy wallet fee request is invalid')
    }
    const lease = this.#requireLease(leaseId)
    if (!lease.host.estimateSend) {
      throw new ChainAdapterError('unsupported', 'This privacy wallet cannot estimate send fees')
    }
    const result = await lease.host.estimateSend(lease.session.sessionId, request)
    assertAtomic(result.feeAtomic, 'Privacy wallet estimated fee')
    assertAtomic(result.maximumAmountAtomic, 'Privacy wallet maximum send amount')
    if (result.feeAtomic === '0') {
      throw new ChainAdapterError('verification_failed', 'The privacy wallet returned a zero send fee')
    }
    return { ...result }
  }

  async prepareSend(
    leaseId: string,
    request: {
      to: string
      amountAtomic: string
      memo?: string
      memoRecipient?: string
    }
  ): Promise<PrivacyWalletPreparedResult> {
    if (
      typeof request.to !== 'string' ||
      !request.to.trim() ||
      request.to.length > 512 ||
      (request.memoRecipient !== undefined &&
        (typeof request.memoRecipient !== 'string' ||
          !request.memoRecipient.trim() ||
          request.memoRecipient.length > 512)) ||
      (request.memo !== undefined &&
        (typeof request.memo !== 'string' || request.memo.length > 512))
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Privacy wallet send request is invalid'
      )
    }
    assertAtomic(request.amountAtomic, 'Privacy wallet send amount')
    if (request.amountAtomic === '0') {
      throw new ChainAdapterError(
        'invalid_amount',
        'Privacy wallet send amount must be positive'
      )
    }
    const lease = this.#requireLease(leaseId)
    const prepared = await lease.host.prepareSend(
      lease.session.sessionId,
      request
    )
    try {
      assertPrivacyPreparedResult(prepared)
      if (prepared.amountAtomic !== request.amountAtomic) {
        throw new ChainAdapterError(
          'verification_failed',
          'The privacy wallet host prepared a different amount'
        )
      }
      const metadata = cloneMetadata(prepared.metadata)
      return {
        ...prepared,
        payload: Uint8Array.from(prepared.payload),
        transactionId: prepared.transactionId.toLowerCase(),
        warnings: Object.freeze([...prepared.warnings]),
        ...(metadata ? { metadata } : {})
      }
    } finally {
      if (prepared.payload instanceof Uint8Array) prepared.payload.fill(0)
    }
  }

  async prepareShield(
    leaseId: string
  ): Promise<PrivacyWalletPreparedResult> {
    const lease = this.#requireLease(leaseId)
    if (!lease.host.prepareShield) {
      throw new ChainAdapterError(
        'unsupported',
        `${lease.session.chainId} does not support transparent shielding`
      )
    }
    const prepared = await lease.host.prepareShield(
      lease.session.sessionId
    )
    try {
      assertPrivacyPreparedResult(prepared)
      const metadata = cloneMetadata(prepared.metadata)
      return {
        ...prepared,
        payload: Uint8Array.from(prepared.payload),
        transactionId: prepared.transactionId.toLowerCase(),
        warnings: Object.freeze([...prepared.warnings]),
        ...(metadata ? { metadata } : {})
      }
    } finally {
      if (prepared.payload instanceof Uint8Array) prepared.payload.fill(0)
    }
  }

  async prepareTransparentSend(
    leaseId: string,
    request: { to: string; amountAtomic: string; memo?: string }
  ): Promise<PrivacyWalletPreparedResult> {
    if (
      typeof request.to !== 'string' ||
      !request.to.trim() ||
      request.to.length > 512
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Transparent privacy-wallet send request is invalid'
      )
    }
    assertAtomic(request.amountAtomic, 'Transparent privacy-wallet send amount')
    if (request.amountAtomic === '0') {
      throw new ChainAdapterError(
        'invalid_amount',
        'Transparent privacy-wallet send amount must be positive'
      )
    }
    const lease = this.#requireLease(leaseId)
    if (!lease.host.prepareTransparentSend) {
      throw new ChainAdapterError(
        'unsupported',
        `${lease.session.chainId} does not support transparent-source sends`
      )
    }
    const prepared = await lease.host.prepareTransparentSend(
      lease.session.sessionId,
      request
    )
    try {
      assertPrivacyPreparedResult(prepared)
      if (prepared.amountAtomic !== request.amountAtomic) {
        throw new ChainAdapterError(
          'verification_failed',
          'The privacy wallet host prepared a different transparent amount'
        )
      }
      const metadata = cloneMetadata(prepared.metadata)
      return {
        ...prepared,
        payload: Uint8Array.from(prepared.payload),
        transactionId: prepared.transactionId.toLowerCase(),
        warnings: Object.freeze([...prepared.warnings]),
        ...(metadata ? { metadata } : {})
      }
    } finally {
      if (prepared.payload instanceof Uint8Array) prepared.payload.fill(0)
    }
  }

  async prepareUnshield(
    leaseId: string
  ): Promise<PrivacyWalletPreparedResult> {
    const lease = this.#requireLease(leaseId)
    if (!lease.host.prepareUnshield) {
      throw new ChainAdapterError(
        'unsupported',
        `${lease.session.chainId} does not support shielded-to-transparent transfers`
      )
    }
    const prepared = await lease.host.prepareUnshield(
      lease.session.sessionId
    )
    try {
      assertPrivacyPreparedResult(prepared)
      const metadata = cloneMetadata(prepared.metadata)
      return {
        ...prepared,
        payload: Uint8Array.from(prepared.payload),
        transactionId: prepared.transactionId.toLowerCase(),
        warnings: Object.freeze([...prepared.warnings]),
        ...(metadata ? { metadata } : {})
      }
    } finally {
      if (prepared.payload instanceof Uint8Array) prepared.payload.fill(0)
    }
  }

  async broadcast(
    leaseId: string,
    request: {
      encoded: Uint8Array
      format: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletBroadcastResult> {
    if (
      !(request.encoded instanceof Uint8Array) ||
      request.encoded.byteLength < 1 ||
      request.encoded.byteLength > MAX_NATIVE_BYTES ||
      typeof request.format !== 'string' ||
      !request.format ||
      !/^[a-fA-F0-9]{64}$/u.test(request.expectedTransactionId)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Privacy wallet broadcast metadata is invalid'
      )
    }
    const lease = this.#requireLease(leaseId)
    const encoded = Uint8Array.from(request.encoded)
    try {
      const result = await lease.host.broadcast(lease.session.sessionId, {
        ...request,
        encoded
      })
      if (
        typeof result.transactionId !== 'string' ||
        result.transactionId.toLowerCase() !==
          request.expectedTransactionId.toLowerCase()
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The privacy wallet host broadcast a different transaction'
        )
      }
      assertTimestamp(result.acceptedAt, 'broadcast timestamp')
      const metadata = cloneMetadata(result.metadata)
      return {
        transactionId: result.transactionId.toLowerCase(),
        acceptedAt: result.acceptedAt,
        ...(metadata ? { metadata } : {})
      }
    } finally {
      encoded.fill(0)
    }
  }

  async openLease(request: {
    leaseId: string
    chainId: PrivacyChainId
    networkId: string
    profileId: string
    accountIndex: number
    scanPolicy?: PrivacyWalletScanPolicy
    seed: SensitiveBytes
  }): Promise<PrivacyWalletSession> {
    assertIdentifier(request.leaseId, 'Privacy wallet lease ID')
    assertIdentifier(request.networkId, 'Privacy wallet network ID')
    assertIdentifier(request.profileId, 'Privacy wallet profile ID')
    assertScanPolicy(request.scanPolicy)
    if (
      !(request.seed instanceof SensitiveBytes) ||
      !Number.isSafeInteger(request.accountIndex) ||
      request.accountIndex < 0 ||
      request.accountIndex > 0x7fff_ffff
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Privacy wallet lease binding is invalid'
      )
    }
    if (this.#leases.has(request.leaseId)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Privacy wallet lease is already open'
      )
    }
    const host = this.#hosts.get(request.chainId)
    const handshake = this.#handshakes.get(request.chainId)
    if (!host || !handshake) {
      throw new ChainAdapterError(
        'signer_unavailable',
        `The ${request.chainId} privacy wallet host is unavailable`
      )
    }
    if (!handshake.supportedNetworks.includes(request.networkId)) {
      throw new ChainAdapterError(
        'unsupported',
        `${request.networkId} is not supported by the pinned privacy wallet host`
      )
    }
    if (request.seed.byteLength !== 64) {
      throw new ChainAdapterError(
        'invalid_request',
        'Privacy wallet leases require a 64-byte BIP39 seed'
      )
    }
    const session = await request.seed.withBytes((seed) =>
      host.openSession({
        leaseId: request.leaseId,
        chainId: request.chainId,
        networkId: request.networkId,
        profileId: request.profileId,
        accountIndex: request.accountIndex,
        ...(request.scanPolicy
          ? { scanPolicy: structuredClone(request.scanPolicy) }
          : {}),
        seed
      })
    )
    try {
      assertSession(request, session)
      const metadata = cloneMetadata(session.metadata)
      this.#leases.set(request.leaseId, { host, session })
      return {
        ...session,
        publicKey: session.publicKey
          ? Uint8Array.from(session.publicKey)
          : undefined,
        ...(metadata ? { metadata } : {})
      }
    } catch (error) {
      await host.closeSession(session.sessionId).catch(() => undefined)
      throw error
    }
  }

  async finalizePrepared(
    leaseId: string,
    request: {
      payload: Uint8Array
      payloadFormat: string
      signedFormat: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletFinalizedResult> {
    const lease = this.#requireLease(leaseId)
    if (
      !(request.payload instanceof Uint8Array) ||
      request.payload.byteLength === 0 ||
      request.payload.byteLength > 16 * 1024 * 1024 ||
      !request.payloadFormat ||
      !request.signedFormat ||
      !/^[a-fA-F0-9]{64}$/u.test(request.expectedTransactionId)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Privacy wallet prepared transaction metadata is invalid'
      )
    }
    const payload = Uint8Array.from(request.payload)
    let finalized: PrivacyWalletFinalizedResult | undefined
    try {
      finalized = await lease.host.finalizePrepared(
        lease.session.sessionId,
        { ...request, payload }
      )
      if (
        finalized.format !== request.signedFormat ||
        finalized.transactionId.toLowerCase() !==
          request.expectedTransactionId.toLowerCase() ||
        !(finalized.encoded instanceof Uint8Array) ||
        finalized.encoded.byteLength === 0 ||
        finalized.encoded.byteLength > 16 * 1024 * 1024
      ) {
        finalized.encoded?.fill(0)
        throw new ChainAdapterError(
          'verification_failed',
          'The privacy wallet host finalized a different transaction'
        )
      }
      return {
        ...finalized,
        encoded: Uint8Array.from(finalized.encoded)
      }
    } finally {
      payload.fill(0)
      if (finalized?.encoded instanceof Uint8Array) finalized.encoded.fill(0)
    }
  }

  async validateAddress(
    chainId: PrivacyChainId,
    networkId: string,
    address: string,
    receiverPolicy?: 'shielded' | 'transparent'
  ): Promise<PrivacyWalletAddressValidation> {
    const host = this.#hosts.get(chainId)
    const handshake = this.#handshakes.get(chainId)
    if (!host || !handshake?.supportedNetworks.includes(networkId)) {
      throw new ChainAdapterError(
        'unsupported',
        `${networkId} has no initialized privacy wallet host`
      )
    }
    if (!address.trim() || address.length > 512) {
      return { valid: false, reason: 'Address is empty or too long' }
    }
    const result = await host.validateAddress(
      networkId,
      address,
      receiverPolicy
    )
    if (
      typeof result.valid !== 'boolean' ||
      (result.normalizedAddress !== undefined &&
        (typeof result.normalizedAddress !== 'string' ||
          !result.normalizedAddress.trim() ||
          result.normalizedAddress.length > 512)) ||
      (result.reason !== undefined &&
        (typeof result.reason !== 'string' || result.reason.length > 512)) ||
      (result.valid && !result.normalizedAddress)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The privacy wallet host returned malformed address validation'
      )
    }
    const metadata = cloneMetadata(result.metadata)
    return {
      valid: result.valid,
      ...(result.normalizedAddress
        ? { normalizedAddress: result.normalizedAddress }
        : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(metadata ? { metadata } : {})
    }
  }

  async releaseLease(leaseId: string): Promise<void> {
    const lease = this.#leases.get(leaseId)
    if (!lease) return
    this.#leases.delete(leaseId)
    const closing = lease.host.closeSession(lease.session.sessionId)
    this.#closingLeases.add(closing)
    try {
      await closing
    } finally {
      this.#closingLeases.delete(closing)
    }
  }

  async flushReleasedLeases(): Promise<void> {
    while (this.#closingLeases.size > 0) {
      await Promise.allSettled([...this.#closingLeases])
    }
  }

  async dispose(): Promise<void> {
    const leases = [...this.#leases.keys()]
    await Promise.allSettled(leases.map((leaseId) => this.releaseLease(leaseId)))
    await this.flushReleasedLeases()
    await Promise.allSettled(
      [...this.#hosts.values()].map((host) => host.dispose())
    )
    this.#handshakes.clear()
  }

  /** Stop native runtimes after locking without invalidating verified handshakes. */
  async suspend(): Promise<void> {
    if (this.#leases.size > 0) {
      throw new ChainAdapterError(
        'verification_failed',
        'Privacy wallet hosts cannot suspend with active leases'
      )
    }
    await this.flushReleasedLeases()
    await Promise.allSettled(
      [...this.#hosts.values()].map((host) => host.dispose())
    )
  }

  #requireLease(leaseId: string): BoundLease {
    const lease = this.#leases.get(leaseId)
    if (!lease) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'Privacy wallet session is missing, expired, or already disposed'
      )
    }
    return lease
  }
}

export function assertPrivacyWalletAdapterBridge(
  value: unknown
): asserts value is PrivacyWalletAdapterBridge {
  if (
    typeof value !== 'object' ||
    value === null ||
    !(privacyWalletAdapterBridgeBrand in value) ||
    value[privacyWalletAdapterBridgeBrand] !== true
  ) {
    throw new ChainAdapterError(
      'signer_unavailable',
      'Chain modules require the privacy wallet adapter bridge'
    )
  }
}

export function assertPrivacyPreparedResult(
  prepared: PrivacyWalletPreparedResult
): void {
  if (typeof prepared !== 'object' || prepared === null) {
    throw new ChainAdapterError(
      'verification_failed',
      'The privacy wallet host returned malformed prepared transaction data'
    )
  }
  assertAtomic(prepared.amountAtomic, 'Privacy wallet amount')
  assertAtomic(prepared.feeAtomic, 'Privacy wallet fee')
  if (
    !(prepared.payload instanceof Uint8Array) ||
    prepared.payload.byteLength === 0 ||
    prepared.payload.byteLength > MAX_NATIVE_BYTES ||
    typeof prepared.payloadFormat !== 'string' ||
    !prepared.payloadFormat ||
    prepared.payloadFormat.length > 128 ||
    typeof prepared.signedFormat !== 'string' ||
    !prepared.signedFormat ||
    prepared.signedFormat.length > 128 ||
    !/^[a-fA-F0-9]{64}$/u.test(prepared.transactionId) ||
    !Number.isSafeInteger(prepared.expiresAtMs) ||
    prepared.expiresAtMs < 1 ||
    !Array.isArray(prepared.warnings) ||
    prepared.warnings.length > 32 ||
    prepared.warnings.some(
      (warning) => typeof warning !== 'string' || warning.length > 512
    )
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The privacy wallet host returned malformed prepared transaction data'
    )
  }
}
