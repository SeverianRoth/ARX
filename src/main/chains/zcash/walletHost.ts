import {
  createHash,
  randomUUID,
  timingSafeEqual
} from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { ARXProxyEndpoint, ARXProxyStatus } from '../../../shared/proxy'
import type { JsonObject } from '../foundation/adapter'
import {
  CHAIN_ERROR_CODES,
  ChainAdapterError,
  type ChainErrorCode
} from '../foundation/errors'
import type {
  PrivacyWalletAddressValidation,
  PrivacyWalletBalanceResult,
  PrivacyWalletBroadcastResult,
  PrivacyWalletDeriveAddressRequest,
  PrivacyWalletFinalizedResult,
  PrivacyWalletHandshake,
  PrivacyWalletHistoryItem,
  PrivacyWalletHistoryResult,
  PrivacyWalletHost,
  PrivacyWalletOpenRequest,
  PrivacyWalletPreparedResult,
  PrivacyWalletScanPolicy,
  PrivacyWalletSession
} from '../foundation/privacyWallet'
import {
  getZcashNetwork,
  ZCASH_NETWORK_IDS,
  type ZcashNetworkConfig
} from './network'
import {
  ZcashSidecarRemoteError,
  spawnZcashSidecar
} from './sidecarClient'
import {
  deriveZcashStateSecret,
  ZcashStateStore,
  type ZcashNetworkId,
  type ZcashStateContext
} from './stateStore'

const ZCASH_CHAIN_ID = 'zcash'
const ENGINE_NAME = 'zingolib'
const ENGINE_VERSION = '5.0.0'
const ENGINE_COMMIT = 'aa7e8e861de76c388f23fcf4acb96a6fc8a5ce5a'
const SIDE_CAR_PROTOCOL_VERSION = 1
const PREVIEW_TTL_MS = 5 * 60_000
const SYNC_TIMEOUT_MS = 10 * 60_000
const SEND_TIMEOUT_MS = 10 * 60_000
const DEFAULT_IDLE_GRACE_MS = 60_000
const VALIDATION_IDLE_GRACE_MS = 30_000
const MAX_STATE_BYTES = 384 * 1024 * 1024
const MAX_PREPARED_BYTES = 16 * 1024 * 1024
const UINT64_MAX = 0xffff_ffff_ffff_ffffn
// Zingo 5.0's official mainnet library birthday. Only ARX-generated wallets
// created on/after this release boundary may use this birthday or migrate an
// earlier over-conservative birthday; pre-boundary and imported wallets must
// never have their persisted state replaced or fast-forwarded.
const ZINGO_GENERATED_MAINNET_BIRTHDAY = 3_411_499
const ZINGO_GENERATED_MAINNET_BIRTHDAY_MIN_MS = Date.UTC(2026, 7, 1)
const EXPECTED_PATCH_SHA256 =
  '4530f3c830f3e68fb3752c105f39bf670760ab9c1a63333cc1bfc20a0976451d'
const EXPECTED_SOURCE_SHA256 =
  '47f1ea42c425e2753138ee88f39b998ab48945815423ddf85a25d119c91047d0'
const EXPECTED_EXECUTABLE_SHA256 =
  '74ea70eb025eb6667c9c4a297822074922b53cc7705b0f68a6b2af1ce44f9eeb'

interface ZcashManifest {
  schemaVersion: 2
  name: 'arx-zcash-sidecar'
  version: string
  protocolVersion: 1
  upstream: {
    name: 'zingolib'
    version: '5.0.0'
    commit: string
  }
  patchSha256: string
  sourceSha256: string
  files: Record<'arx-zcash-sidecar.exe', string>
}

interface VerifiedRuntime {
  manifest: ZcashManifest
  executable: string
}

export interface ZcashNativeClient {
  call(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<unknown>
  dispose(): Promise<void>
}

interface ZcashWalletHostOptions {
  manifestPath: string
  runtimeDirectory: string
  stateDirectory: string
  getProxyStatus: () => ARXProxyStatus
  now?: () => number
  idleGraceMs?: number
  validationIdleGraceMs?: number
  startSidecar?: (executable: string, runtimeDirectory: string) => ZcashNativeClient
  stateStore?: ZcashStateStore
}

interface OpenResult {
  address: string
  transparentAddress: string
  initialState: Buffer | null
  stateReplaced: boolean
}

interface HostSession {
  runtime: ZcashWalletRuntime
  walletKey: string
  networkId: ZcashNetworkId
  syncInFlight?: Promise<void>
}

interface PreparedRecord {
  sessionId: string
  walletKey: string
  payloadHash: string
  transactionId: string
  amountAtomic: string
  feeAtomic: string
  expiresAtMs: number
  state: 'prepared' | 'finalized'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
  label: string
): Record<string, unknown> {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned malformed ${label}`
    )
  }
  return value
}

function stringField(
  value: unknown,
  label: string,
  maximum = 512
): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > maximum ||
    /[\r\n\t]/u.test(value)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned an invalid ${label}`
    )
  }
  return value
}

function hexField(value: unknown, bytes: number, label: string): string {
  const normalized = stringField(value, label, bytes * 2)
  if (normalized.length !== bytes * 2 || !/^[a-fA-F0-9]+$/u.test(normalized)) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned an invalid ${label}`
    )
  }
  return normalized.toLowerCase()
}

function atomic(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/u.test(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned an invalid ${label}`
    )
  }
  if (BigInt(value) > UINT64_MAX) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned an overflowing ${label}`
    )
  }
  return value
}

function requestedAtomic(value: string, label: string): string {
  if (!/^[1-9][0-9]{0,19}$/u.test(value) || BigInt(value) > UINT64_MAX) {
    throw new ChainAdapterError('invalid_amount', `${label} is invalid`)
  }
  return value
}

function exactInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned an invalid ${label}`
    )
  }
  return value
}

function decodeCanonicalBase64(
  value: unknown,
  label: string,
  maximumBytes: number,
  exactBytes?: number
): Buffer {
  if (
    typeof value !== 'string' ||
    value.length < 4 ||
    value.length > Math.ceil(maximumBytes / 3) * 4 + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      value
    )
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned invalid ${label}`
    )
  }
  const decoded = Buffer.from(value, 'base64')
  if (
    decoded.byteLength < 1 ||
    decoded.byteLength > maximumBytes ||
    decoded.toString('base64') !== value ||
    (exactBytes !== undefined && decoded.byteLength !== exactBytes)
  ) {
    decoded.fill(0)
    throw new ChainAdapterError(
      'verification_failed',
      `The Zcash sidecar returned invalid ${label}`
    )
  }
  return decoded
}

function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function sha256File(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.once('error', reject)
    stream.on('data', (chunk: Buffer) => hash.update(chunk))
    stream.once('end', () => resolve(hash.digest('hex')))
  })
}

function readManifest(value: unknown): ZcashManifest {
  const manifest = exactRecord(
    value,
    [
      'schemaVersion',
      'name',
      'version',
      'protocolVersion',
      'upstream',
      'patchSha256',
      'sourceSha256',
      'files'
    ],
    'native manifest'
  )
  const upstream = exactRecord(
    manifest.upstream,
    ['name', 'version', 'commit'],
    'native upstream manifest'
  )
  const files = exactRecord(
    manifest.files,
    ['arx-zcash-sidecar.exe'],
    'native file manifest'
  )
  if (
    manifest.schemaVersion !== 2 ||
    manifest.name !== 'arx-zcash-sidecar' ||
    typeof manifest.version !== 'string' ||
    !/^[0-9]+\.[0-9]+\.[0-9]+$/u.test(manifest.version) ||
    manifest.protocolVersion !== SIDE_CAR_PROTOCOL_VERSION ||
    upstream.name !== ENGINE_NAME ||
    upstream.version !== ENGINE_VERSION ||
    upstream.commit !== ENGINE_COMMIT ||
    typeof manifest.patchSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(manifest.patchSha256) ||
    typeof manifest.sourceSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(manifest.sourceSha256) ||
    typeof files['arx-zcash-sidecar.exe'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(files['arx-zcash-sidecar.exe'])
  ) {
    throw new Error('The Zcash native manifest failed validation')
  }
  return manifest as unknown as ZcashManifest
}

async function verifyRuntime(
  manifestPath: string,
  runtimeDirectory: string,
  enforcePinnedArtifact: boolean
): Promise<VerifiedRuntime> {
  const manifest = readManifest(JSON.parse(await readFile(manifestPath, 'utf8')))
  const executable = join(runtimeDirectory, 'arx-zcash-sidecar.exe')
  if (
    enforcePinnedArtifact &&
    (manifest.patchSha256 !== EXPECTED_PATCH_SHA256 ||
      manifest.sourceSha256 !== EXPECTED_SOURCE_SHA256 ||
      manifest.files['arx-zcash-sidecar.exe'] !== EXPECTED_EXECUTABLE_SHA256)
  ) {
    throw new Error('The Zcash native manifest does not match the compiled pin')
  }
  if ((await sha256File(executable)) !== manifest.files['arx-zcash-sidecar.exe']) {
    throw new Error('The pinned Zcash sidecar failed SHA-256 verification')
  }
  return { manifest, executable }
}

function formatSocks5Address(endpoint: ARXProxyEndpoint): string {
  const host = endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host
  return `${host}:${endpoint.port}`
}

function proxyFingerprint(endpoint: ARXProxyEndpoint): string {
  return `${endpoint.protocol}\0${endpoint.host}\0${endpoint.port}`
}

function walletKey(context: ZcashStateContext): string {
  return sha256(
    [
      context.profileId,
      context.networkId,
      String(context.accountIndex),
      context.scanTransactionId?.toLowerCase() ?? ''
    ].join('\0')
  )
}

function scanPolicyOpenParameters(
  policy: PrivacyWalletScanPolicy | undefined,
  hasPersistedState: boolean
): {
  birthdayHeight: number | null
  scanTransactionId: string | null
  allowBirthdayMigration: boolean
} {
  if (policy?.kind === 'transaction') {
    return {
      birthdayHeight: null,
      scanTransactionId: policy.transactionId.toLowerCase(),
      allowBirthdayMigration: false
    }
  }
  if (policy?.kind === 'generated') {
    const birthdayMs = Date.parse(policy.birthday)
    if (
      Number.isFinite(birthdayMs) &&
      birthdayMs >= ZINGO_GENERATED_MAINNET_BIRTHDAY_MIN_MS
    ) {
      return {
        birthdayHeight: ZINGO_GENERATED_MAINNET_BIRTHDAY,
        scanTransactionId: null,
        allowBirthdayMigration: hasPersistedState
      }
    }
  }
  return {
    birthdayHeight: null,
    scanTransactionId: null,
    allowBirthdayMigration: false
  }
}

function mapNativeError(error: unknown, operation: string): ChainAdapterError {
  if (error instanceof ChainAdapterError) return error
  if (!(error instanceof ZcashSidecarRemoteError)) {
    return new ChainAdapterError(
      'signer_unavailable',
      `The pinned Zcash sidecar failed during ${operation}`,
      { cause: error }
    )
  }
  const direct = new Set<string>(CHAIN_ERROR_CODES)
  if (direct.has(error.code) && error.code !== 'internal') {
    const code = error.code as ChainErrorCode
    const publicMessages: Partial<Record<ChainErrorCode, string>> = {
      invalid_address: 'The Zcash address is invalid for this network',
      invalid_amount: 'The Zcash amount is invalid',
      insufficient_balance: 'Not enough spendable ZEC to cover the amount and Zcash network fee. Use Max or enter a smaller amount.',
      network_blocked: 'Zcash network access was blocked by the proxy policy',
      unsupported: error.message,
      verification_failed: 'The Zcash native wallet rejected mismatched state',
      signer_unavailable: 'The Zcash native wallet session is unavailable'
    }
    return new ChainAdapterError(
      code,
      publicMessages[code] ?? `The Zcash ${operation} operation failed`,
      { cause: error }
    )
  }
  const code: ChainErrorCode =
    operation === 'broadcast'
      ? 'broadcast_rejected'
      : operation === 'prepare'
        ? 'signing_failed'
        : 'network_unavailable'
  return new ChainAdapterError(code, `The Zcash ${operation} operation failed`, {
    cause: error
  })
}

function parseHandshake(value: unknown): PrivacyWalletHandshake {
  const result = exactRecord(
    value,
    [
      'protocolVersion',
      'chainId',
      'engine',
      'engineVersion',
      'engineCommit',
      'hostMode',
      'networkAccess',
      'supportedNetworks'
    ],
    'handshake'
  )
  if (
    result.protocolVersion !== SIDE_CAR_PROTOCOL_VERSION ||
    result.chainId !== ZCASH_CHAIN_ID ||
    result.engine !== ENGINE_NAME ||
    result.engineVersion !== ENGINE_VERSION ||
    result.engineCommit !== ENGINE_COMMIT ||
    result.hostMode !== 'sidecar' ||
    result.networkAccess !== 'proxy-only' ||
    !Array.isArray(result.supportedNetworks) ||
    result.supportedNetworks.length !== ZCASH_NETWORK_IDS.length ||
    !ZCASH_NETWORK_IDS.every((networkId) =>
      (result.supportedNetworks as unknown[]).includes(networkId)
    )
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The pinned Zcash sidecar failed its protocol handshake'
    )
  }
  return Object.freeze({
    protocolVersion: 1,
    chainId: 'zcash',
    engine: ENGINE_NAME,
    engineVersion: ENGINE_VERSION,
    engineCommit: ENGINE_COMMIT,
    hostMode: 'sidecar',
    networkAccess: 'proxy-only',
    supportedNetworks: Object.freeze([...ZCASH_NETWORK_IDS])
  })
}

function parseOpen(
  value: unknown,
  network: ZcashNetworkConfig,
  accountIndex: number
): OpenResult {
  const result = exactRecord(
    value,
    [
      'networkId',
      'address',
      'transparentAddress',
      'accountIndex',
      'walletStateBase64',
      'stateReplaced',
      'recoveryScheme',
      'defaultReceiver'
    ],
    'open result'
  )
  if (
    result.networkId !== network.id ||
    result.accountIndex !== accountIndex ||
    typeof result.stateReplaced !== 'boolean' ||
    result.recoveryScheme !== 'bip39-seed-zip32-unified-v1' ||
    result.defaultReceiver !== 'ironwood'
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Zcash sidecar opened a mismatched wallet'
    )
  }
  const address = stringField(result.address, 'unified address')
  const transparentAddress = stringField(
    result.transparentAddress,
    'transparent fallback address'
  )
  if (!/^t1[123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]{33}$/u.test(
    transparentAddress
  )) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Zcash sidecar returned an invalid transparent fallback address'
    )
  }
  const initialState =
    result.walletStateBase64 === null
      ? null
      : decodeCanonicalBase64(
          result.walletStateBase64,
          'initial wallet state',
          MAX_STATE_BYTES
        )
  result.walletStateBase64 = ''
  return {
    address,
    transparentAddress,
    initialState,
    stateReplaced: result.stateReplaced
  }
}

class ZcashWalletRuntime {
  readonly walletKey: string
  readonly network: ZcashNetworkConfig
  readonly address: string
  readonly transparentAddress: string
  readonly recoveredState: boolean
  readonly #context: ZcashStateContext
  readonly #client: ZcashNativeClient
  readonly #stateStore: ZcashStateStore
  readonly #getProxyStatus: () => ARXProxyStatus
  readonly #proxyFingerprint: string
  readonly #stateSecret: Buffer
  readonly #idleGraceMs: number
  readonly #onStop?: (runtime: ZcashWalletRuntime) => void
  #references = 1
  #queue: Promise<void> = Promise.resolve()
  #disposed = false
  #idleTimer: NodeJS.Timeout | undefined

  private constructor(input: {
    walletKey: string
    network: ZcashNetworkConfig
    address: string
    transparentAddress: string
    recoveredState: boolean
    context: ZcashStateContext
    client: ZcashNativeClient
    stateStore: ZcashStateStore
    stateSecret: Buffer
    getProxyStatus: () => ARXProxyStatus
    proxyFingerprint: string
    idleGraceMs: number
    onStop?: (runtime: ZcashWalletRuntime) => void
  }) {
    this.walletKey = input.walletKey
    this.network = input.network
    this.address = input.address
    this.transparentAddress = input.transparentAddress
    this.recoveredState = input.recoveredState
    this.#context = input.context
    this.#client = input.client
    this.#stateStore = input.stateStore
    this.#stateSecret = input.stateSecret
    this.#getProxyStatus = input.getProxyStatus
    this.#proxyFingerprint = input.proxyFingerprint
    this.#idleGraceMs = input.idleGraceMs
    this.#onStop = input.onStop
  }

  get isDisposed(): boolean {
    return this.#disposed
  }

  get proxyFingerprint(): string {
    return this.#proxyFingerprint
  }

  static async create(input: {
    context: ZcashStateContext
    seed: Uint8Array
    network: ZcashNetworkConfig
    client: ZcashNativeClient
    startClient: () => ZcashNativeClient
    stateStore: ZcashStateStore
    getProxyStatus: () => ARXProxyStatus
    proxy: ARXProxyEndpoint
    scanPolicy?: PrivacyWalletScanPolicy
    idleGraceMs?: number
    onStop?: (runtime: ZcashWalletRuntime) => void
  }): Promise<ZcashWalletRuntime> {
    const stateSecret = deriveZcashStateSecret(input.context, input.seed)
    let state: Buffer | null = null
    let initialState: Buffer | null = null
    let activeClient = input.client
    let recoveredState = false
    let savedStateFailure: unknown
    const open = async (
      client: ZcashNativeClient,
      restoredState: Buffer | null,
      scan: ReturnType<typeof scanPolicyOpenParameters>
    ): Promise<OpenResult> => {
      let seedBytes: Buffer | undefined
      let seedBase64 = ''
      let stateBase64: string | undefined
      let params: Record<string, unknown> | undefined
      try {
        seedBytes = Buffer.from(input.seed)
        seedBase64 = seedBytes.toString('base64')
        stateBase64 = restoredState?.toString('base64')
        params = {
          network_id: input.network.id,
          seed_base64: seedBase64,
          account_index: input.context.accountIndex,
          indexer_uri: input.network.indexerUri,
          socks5_address: formatSocks5Address(input.proxy),
          wallet_state_base64: stateBase64 ?? null,
          birthday_height: scan.birthdayHeight,
          scan_transaction_id: scan.scanTransactionId,
          allow_birthday_migration: scan.allowBirthdayMigration
        }
        return parseOpen(
          await client.call('open', params, 60_000),
          input.network,
          input.context.accountIndex
        )
      } finally {
        seedBytes?.fill(0)
        if (params) {
          params.seed_base64 = ''
          params.wallet_state_base64 = null
        }
        seedBase64 = ''
        stateBase64 = undefined
      }
    }
    try {
      parseHandshake(await activeClient.call('handshake'))
      try {
        state = await input.stateStore.read(input.context, stateSecret)
      } catch (error) {
        savedStateFailure = error
      }
      const scan = scanPolicyOpenParameters(input.scanPolicy, state !== null)
      let opened: OpenResult | undefined
      if (!savedStateFailure) {
        try {
          opened = await open(activeClient, state, scan)
        } catch (error) {
          if (state === null) throw error
          savedStateFailure = error
        }
      }
      if (savedStateFailure) {
        await activeClient.dispose().catch(() => undefined)
        activeClient = input.startClient()
        parseHandshake(await activeClient.call('handshake'))
        opened = await open(
          activeClient,
          null,
          scanPolicyOpenParameters(input.scanPolicy, false)
        )
        initialState = opened.initialState
        if (!initialState || opened.stateReplaced) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Zcash sidecar did not return seed-recovered state'
          )
        }
        await input.stateStore.replacePreservingExisting(
          input.context,
          stateSecret,
          initialState
        )
        recoveredState = true
      }
      if (!opened) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar did not open a wallet'
        )
      }
      initialState = opened.initialState
      if (recoveredState) {
        // The fresh state was installed above only after a same-seed open
        // succeeded. The unreadable/unsupported envelope remains preserved.
      } else if (state === null) {
        if (!initialState || opened.stateReplaced) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Zcash sidecar did not return initial encrypted state'
          )
        }
        await input.stateStore.write(
          input.context,
          stateSecret,
          initialState
        )
      } else if (opened.stateReplaced) {
        if (!scan.allowBirthdayMigration || !initialState) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Zcash sidecar replaced state outside an authorized migration'
          )
        }
        await input.stateStore.replacePreservingExisting(
          input.context,
          stateSecret,
          initialState
        )
        recoveredState = true
      } else if (initialState !== null) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned unexpected replacement state'
        )
      }
      return new ZcashWalletRuntime({
        walletKey: walletKey(input.context),
        network: input.network,
        address: opened.address,
        transparentAddress: opened.transparentAddress,
        recoveredState,
        context: input.context,
        client: activeClient,
        stateStore: input.stateStore,
        stateSecret,
        getProxyStatus: input.getProxyStatus,
        proxyFingerprint: proxyFingerprint(input.proxy),
        idleGraceMs: input.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS,
        onStop: input.onStop
      })
    } catch (error) {
      stateSecret.fill(0)
      await activeClient.dispose().catch(() => undefined)
      if (activeClient !== input.client) {
        await input.client.dispose().catch(() => undefined)
      }
      throw mapNativeError(error, 'open')
    } finally {
      state?.fill(0)
      initialState?.fill(0)
    }
  }

  acquire(seed: Uint8Array): void {
    if (this.#disposed) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Zcash native wallet session is disposed'
      )
    }
    const candidate = deriveZcashStateSecret(this.#context, seed)
    try {
      if (!timingSafeEqual(candidate, this.#stateSecret)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash wallet lease belongs to another recovery seed'
        )
      }
      this.#clearIdleTimer()
      this.#references += 1
    } finally {
      candidate.fill(0)
    }
  }

  async release(): Promise<boolean> {
    if (this.#references > 0) this.#references -= 1
    if (this.#references > 0) return false
    if (this.#disposed) return true
    if (this.#idleGraceMs <= 0) {
      await this.stop()
      return true
    }
    this.#clearIdleTimer()
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#references === 0 && !this.#disposed) {
        void this.stop().catch(() => undefined)
      }
    }, this.#idleGraceMs)
    this.#idleTimer.unref()
    return false
  }

  run<TResult>(
    operation: (runtime: ZcashWalletRuntime) => Promise<TResult>,
    requireProxy = true
  ): Promise<TResult> {
    const pending = this.#queue.then(async () => {
      if (this.#disposed) {
        throw new ChainAdapterError(
          'signer_unavailable',
          'The Zcash native wallet session is disposed'
        )
      }
      if (requireProxy) this.#assertProxy()
      return await operation(this)
    })
    this.#queue = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<unknown> {
    try {
      return await this.#client.call(method, params, timeoutMs)
    } catch (error) {
      throw mapNativeError(error, method)
    }
  }

  async callWithState<TResult>(
    method: string,
    params: Record<string, unknown> = {},
    validate: (result: Record<string, unknown>) => TResult,
    timeoutMs?: number
  ): Promise<TResult> {
    let state: Buffer | undefined
    let persisted = false
    try {
      const result = await this.#client.call(method, params, timeoutMs)
      if (!isRecord(result)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned malformed changed state'
        )
      }
      const expectedHash = hexField(result.stateSha256, 32, 'state digest')
      state = decodeCanonicalBase64(
        result.walletStateBase64,
        'wallet state',
        MAX_STATE_BYTES
      )
      result.walletStateBase64 = ''
      if (sha256(state) !== expectedHash) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar state digest does not match its bytes'
        )
      }
      const validated = validate(result)
      await this.#stateStore.write(this.#context, this.#stateSecret, state)
      persisted = true
      const committed = exactRecord(
        await this.#client.call('commit', {
          expected_state_sha256: expectedHash
        }),
        ['committed'],
        'state commit'
      )
      if (committed.committed !== true) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar did not commit encrypted state'
        )
      }
      return validated
    } catch (error) {
      if (persisted) {
        await this.stop()
      } else {
        try {
          await this.#client.call('discard', {}, 60_000)
        } catch {
          await this.stop()
        }
      }
      throw mapNativeError(error, method)
    } finally {
      state?.fill(0)
    }
  }

  async discard(): Promise<void> {
    if (this.#disposed) return
    await this.run(async (runtime) => {
      const discarded = exactRecord(
        await runtime.call('discard', {}, 60_000),
        ['discarded'],
        'discard result'
      )
      if (discarded.discarded !== true) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar did not discard its prepared state'
        )
      }
    }, false)
  }

  async stop(): Promise<void> {
    this.#clearIdleTimer()
    if (this.#disposed) return
    this.#disposed = true
    this.#onStop?.(this)
    this.#stateSecret.fill(0)
    await this.#client.dispose()
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
  }

  #assertProxy(): void {
    const status = this.#getProxyStatus()
    if (
      !status.ready ||
      !status.endpoint ||
      proxyFingerprint(status.endpoint) !== this.#proxyFingerprint
    ) {
      throw new ChainAdapterError(
        'network_blocked',
        'Zcash network access is blocked until the configured SOCKS5 proxy is verified'
      )
    }
  }
}

export class ZcashWalletHost implements PrivacyWalletHost {
  readonly chainId = ZCASH_CHAIN_ID
  readonly #options: ZcashWalletHostOptions
  readonly #now: () => number
  readonly #startSidecar: (
    executable: string,
    runtimeDirectory: string
  ) => ZcashNativeClient
  readonly #stateStore: ZcashStateStore
  readonly #sessions = new Map<string, HostSession>()
  readonly #runtimes = new Map<string, ZcashWalletRuntime>()
  readonly #openingRuntimes = new Map<string, Promise<ZcashWalletRuntime>>()
  readonly #prepared = new Map<string, PreparedRecord>()
  #verified: VerifiedRuntime | undefined
  #validationClient: ZcashNativeClient | undefined
  #validationIdleTimer: NodeJS.Timeout | undefined

  constructor(options: ZcashWalletHostOptions) {
    this.#options = options
    this.#now = options.now ?? Date.now
    this.#startSidecar =
      options.startSidecar ??
      ((executable, runtimeDirectory) =>
        spawnZcashSidecar(executable, runtimeDirectory).client)
    this.#stateStore = options.stateStore ?? new ZcashStateStore(options.stateDirectory)
  }

  #scheduleValidationIdleDispose(): void {
    this.#clearValidationIdleTimer()
    const graceMs =
      this.#options.validationIdleGraceMs ?? VALIDATION_IDLE_GRACE_MS
    if (graceMs <= 0 || !this.#validationClient) return
    const client = this.#validationClient
    this.#validationIdleTimer = setTimeout(() => {
      this.#validationIdleTimer = undefined
      if (this.#validationClient === client) {
        this.#validationClient = undefined
        void client.dispose().catch(() => undefined)
      }
    }, graceMs)
    this.#validationIdleTimer.unref()
  }

  #clearValidationIdleTimer(): void {
    if (this.#validationIdleTimer) {
      clearTimeout(this.#validationIdleTimer)
      this.#validationIdleTimer = undefined
    }
  }

  #evictRuntime(runtime: ZcashWalletRuntime): void {
    if (this.#runtimes.get(runtime.walletKey) === runtime) {
      this.#runtimes.delete(runtime.walletKey)
    }
    for (const [sessionId, session] of this.#sessions.entries()) {
      if (session.runtime === runtime) {
        this.#sessions.delete(sessionId)
      }
    }
    for (const [recordKey, record] of this.#prepared.entries()) {
      if (record.walletKey === runtime.walletKey) {
        this.#prepared.delete(recordKey)
      }
    }
  }

  async handshake(): Promise<PrivacyWalletHandshake> {
    this.#verified ??= await verifyRuntime(
      this.#options.manifestPath,
      this.#options.runtimeDirectory,
      this.#options.startSidecar === undefined
    )
    this.#clearValidationIdleTimer()
    this.#validationClient ??= this.#startSidecar(
      this.#verified.executable,
      this.#options.runtimeDirectory
    )
    try {
      const handshake = parseHandshake(
        await this.#validationClient.call('handshake')
      )
      this.#scheduleValidationIdleDispose()
      return handshake
    } catch (error) {
      this.#clearValidationIdleTimer()
      await this.#validationClient.dispose().catch(() => undefined)
      this.#validationClient = undefined
      throw mapNativeError(error, 'handshake')
    }
  }

  async deriveReceiveAddress(
    request: PrivacyWalletDeriveAddressRequest
  ): Promise<{ address: string; metadata?: JsonObject }> {
    if (
      request.chainId !== ZCASH_CHAIN_ID ||
      request.seed.byteLength !== 64 ||
      !Number.isSafeInteger(request.accountIndex) ||
      request.accountIndex < 0 ||
      request.accountIndex > 0x7fff_ffff ||
      !Number.isSafeInteger(request.addressIndex) ||
      request.addressIndex < 0 ||
      request.addressIndex > 10_000 ||
      request.receiverPolicy !== 'sapling'
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Zcash stateless address derivation is invalid'
      )
    }
    const network = getZcashNetwork(request.networkId)
    const verified = this.#verified ?? (await this.handshake().then(() => this.#verified))
    if (!verified) throw new Error('Zcash runtime verification did not complete')
    const client = this.#startSidecar(
      verified.executable,
      this.#options.runtimeDirectory
    )
    let seedBytes: Buffer | undefined
    let seedBase64 = ''
    let params: Record<string, unknown> | undefined
    try {
      parseHandshake(await client.call('handshake'))
      seedBytes = Buffer.from(request.seed)
      seedBase64 = seedBytes.toString('base64')
      params = {
        network_id: network.id,
        seed_base64: seedBase64,
        account_index: request.accountIndex,
        address_index: request.addressIndex,
        receiver_policy: 'sapling'
      }
      const result = exactRecord(
        await client.call('derive_address', params, 60_000),
        ['networkId', 'address', 'accountIndex', 'addressIndex', 'receiver'],
        'derived address'
      )
      if (
        result.networkId !== network.id ||
        result.accountIndex !== request.accountIndex ||
        result.addressIndex !== request.addressIndex ||
        result.receiver !== 'sapling'
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar derived a mismatched receiver'
        )
      }
      const address = stringField(result.address, 'derived address')
      if (!/^zs1[0-9a-z]+$/u.test(address)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned the wrong derived-address encoding'
        )
      }
      return {
        address,
        metadata: {
          addressIndex: request.addressIndex,
          receiver: 'sapling',
          derivation: 'stateless-offline'
        }
      }
    } catch (error) {
      throw mapNativeError(error, 'address derivation')
    } finally {
      seedBytes?.fill(0)
      if (params) params.seed_base64 = ''
      seedBase64 = ''
      await client.dispose().catch(() => undefined)
    }
  }

  async openSession(request: PrivacyWalletOpenRequest): Promise<PrivacyWalletSession> {
    if (
      request.chainId !== ZCASH_CHAIN_ID ||
      request.seed.byteLength !== 64 ||
      !/^[a-f0-9]{24}$/u.test(request.profileId) ||
      !Number.isSafeInteger(request.accountIndex) ||
      request.accountIndex < 0 ||
      request.accountIndex > 0x7fff_ffff
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Zcash native-session binding is invalid'
      )
    }
    const network = getZcashNetwork(request.networkId)
    const status = this.#options.getProxyStatus()
    if (!status.ready || !status.endpoint) {
      throw new ChainAdapterError(
        'network_blocked',
        'Zcash network access is blocked until the SOCKS5 proxy is verified'
      )
    }
    const verified = this.#verified ?? (await this.handshake().then(() => this.#verified))
    if (!verified) throw new Error('Zcash runtime verification did not complete')
    const context: ZcashStateContext = {
      profileId: request.profileId,
      networkId: network.id,
      accountIndex: request.accountIndex,
      ...(request.scanPolicy?.kind === 'transaction'
        ? {
            scanTransactionId:
              request.scanPolicy.transactionId.toLowerCase()
          }
        : {})
    }
    const key = walletKey(context)
    const currentProxyFingerprint = proxyFingerprint(status.endpoint)
    let runtime = this.#runtimes.get(key)
    if (
      runtime &&
      (runtime.isDisposed ||
        runtime.proxyFingerprint !== currentProxyFingerprint)
    ) {
      this.#evictRuntime(runtime)
      await runtime.stop().catch(() => undefined)
      runtime = undefined
    }
    if (runtime) {
      runtime.acquire(request.seed)
    } else {
      const opening = this.#openingRuntimes.get(key)
      if (opening) {
        const openedRuntime = await opening
        if (
          !openedRuntime.isDisposed &&
          openedRuntime.proxyFingerprint === currentProxyFingerprint
        ) {
          openedRuntime.acquire(request.seed)
          runtime = openedRuntime
        } else {
          this.#evictRuntime(openedRuntime)
          await openedRuntime.stop().catch(() => undefined)
        }
      }
      if (!runtime) {
        const startClient = (): ZcashNativeClient =>
          this.#startSidecar(
            verified.executable,
            this.#options.runtimeDirectory
          )
        const pending = ZcashWalletRuntime.create({
          context,
          seed: request.seed,
          network,
          client: startClient(),
          startClient,
          stateStore: this.#stateStore,
          getProxyStatus: this.#options.getProxyStatus,
          proxy: status.endpoint,
          scanPolicy: request.scanPolicy,
          idleGraceMs: this.#options.idleGraceMs,
          onStop: (stopped) => this.#evictRuntime(stopped)
        })
        this.#openingRuntimes.set(key, pending)
        try {
          runtime = await pending
          this.#runtimes.set(key, runtime)
        } finally {
          if (this.#openingRuntimes.get(key) === pending) {
            this.#openingRuntimes.delete(key)
          }
        }
      }
    }
    const sessionId = `zcash:${randomUUID()}`
    this.#sessions.set(sessionId, {
      runtime,
      walletKey: key,
      networkId: network.id
    })
    return {
      sessionId,
      chainId: ZCASH_CHAIN_ID,
      networkId: network.id,
      address: runtime.address,
      metadata: {
        recoveryScheme: 'bip39-seed-zip32-unified-v1',
        nativeEngine: verified.manifest.upstream.name,
        nativeEngineVersion: verified.manifest.upstream.version,
        defaultReceiver: 'ironwood',
        transparentFallbackAddress: runtime.transparentAddress,
        stateRecoveredFromSeed: runtime.recoveredState
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId)
    if (!session) return
    this.#sessions.delete(sessionId)
    const records = [...this.#prepared.entries()].filter(
      ([, record]) => record.sessionId === sessionId
    )
    for (const [key] of records) this.#prepared.delete(key)
    if (records.length > 0) {
      await session.runtime.discard().catch(() => session.runtime.stop())
    }
    if (
      await session.runtime.release() &&
      this.#runtimes.get(session.walletKey) === session.runtime
    ) {
      this.#runtimes.delete(session.walletKey)
    }
  }

  async validateAddress(
    networkId: string,
    address: string,
    receiverPolicy: 'shielded' | 'transparent' = 'shielded'
  ): Promise<PrivacyWalletAddressValidation> {
    const network = getZcashNetwork(networkId)
    if (!address.trim() || address.length > 512) {
      return { valid: false, reason: 'Address is empty or too long' }
    }
    await this.handshake()
    this.#clearValidationIdleTimer()
    const client = this.#validationClient
    if (!client) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Zcash validation sidecar is unavailable'
      )
    }
    try {
      const rawResult = await client.call('validate', {
        network_id: network.id,
        address,
        receiver_policy: receiverPolicy
      })
      this.#scheduleValidationIdleDispose()
      if (!isRecord(rawResult) || typeof rawResult.valid !== 'boolean') {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned malformed address validation'
        )
      }
      const result = exactRecord(
        rawResult,
        rawResult.valid
          ? ['valid', 'normalizedAddress', 'networkId']
          : ['valid', 'reason', 'networkId'],
        'address validation'
      )
      if (result.networkId !== network.id || typeof result.valid !== 'boolean') {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned mismatched address validation'
        )
      }
      if (result.valid) {
        return {
          valid: true,
          normalizedAddress: stringField(
            result.normalizedAddress,
            'normalized address'
          ),
          metadata: { receiverPolicy }
        }
      }
      return {
        valid: false,
        reason: stringField(result.reason, 'address rejection reason'),
        metadata: { receiverPolicy }
      }
    } catch (error) {
      if (!(error instanceof ZcashSidecarRemoteError) && this.#validationClient) {
        this.#clearValidationIdleTimer()
        await this.#validationClient.dispose().catch(() => undefined)
        this.#validationClient = undefined
      } else {
        this.#scheduleValidationIdleDispose()
      }
      throw mapNativeError(error, 'validate')
    }
  }

  async refreshBalance(sessionId: string): Promise<PrivacyWalletBalanceResult> {
    const session = this.#requireSession(sessionId)
    await this.#syncSession(session)
    return await session.runtime.run(async (runtime) => {
      const balance = exactRecord(
        await runtime.call('balance'),
        [
          'amountAtomic',
          'unlockedAtomic',
          'shieldedAtomic',
          'shieldedUnlockedAtomic',
          'transparentAtomic',
          'transparentUnlockedAtomic',
          'blockReference'
        ],
        'balance'
      )
      return {
        amountAtomic: atomic(balance.amountAtomic, 'balance'),
        unlockedAtomic: atomic(balance.unlockedAtomic, 'confirmed balance'),
        shieldedAtomic: atomic(balance.shieldedAtomic, 'shielded balance'),
        shieldedUnlockedAtomic: atomic(
          balance.shieldedUnlockedAtomic,
          'confirmed shielded balance'
        ),
        transparentAtomic: atomic(
          balance.transparentAtomic,
          'transparent balance'
        ),
        transparentUnlockedAtomic: atomic(
          balance.transparentUnlockedAtomic,
          'confirmed transparent balance'
        ),
        blockReference: atomic(balance.blockReference, 'wallet height'),
        observedAt: new Date(this.#now()).toISOString(),
        metadata: { indexer: 'untrusted-proxy-only' }
      }
    })
  }

  async refreshHistory(
    sessionId: string,
    request: { cursor?: string; limit?: number }
  ): Promise<PrivacyWalletHistoryResult> {
    const session = this.#requireSession(sessionId)
    const offset = request.cursor === undefined ? 0 : Number(request.cursor)
    const limit = request.limit ?? 50
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 1_000_000 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw new ChainAdapterError('invalid_request', 'Zcash history page is invalid')
    }
    await this.#syncSession(session)
    return await session.runtime.run(async (runtime) => {
      const result = exactRecord(
        await runtime.call('history', { offset, limit }),
        ['items', 'complete', 'nextCursor'],
        'history'
      )
      if (
        !Array.isArray(result.items) ||
        result.items.length > limit ||
        typeof result.complete !== 'boolean'
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned malformed history'
        )
      }
      const items = result.items.map((value): PrivacyWalletHistoryItem => {
        const item = exactRecord(
          value,
          [
            'transactionId',
            'status',
            'direction',
            'amountAtomic',
            'counterparty',
            'blockReference',
            'timestampUnix',
            'feeAtomic',
            'poolsSentFrom',
            'poolsReceived'
          ],
          'history item'
        )
        if (
          !['pending', 'confirmed', 'failed'].includes(String(item.status)) ||
          !['received', 'sent', 'self'].includes(String(item.direction)) ||
          (item.counterparty !== null && typeof item.counterparty !== 'string') ||
          !Array.isArray(item.poolsSentFrom) ||
          item.poolsSentFrom.length > 8 ||
          !item.poolsSentFrom.every(
            (pool) =>
              typeof pool === 'string' &&
              pool.length > 0 &&
              pool.length <= 64 &&
              /^[A-Za-z0-9_-]+$/u.test(pool)
          ) ||
          !Array.isArray(item.poolsReceived) ||
          item.poolsReceived.length > 8 ||
          !item.poolsReceived.every(
            (pool) =>
              typeof pool === 'string' &&
              pool.length > 0 &&
              pool.length <= 64 &&
              /^[A-Za-z0-9_-]+$/u.test(pool)
          )
        ) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Zcash sidecar returned malformed history metadata'
          )
        }
        let timestamp: string | undefined
        if (item.timestampUnix !== null) {
          const timestampAtomic = atomic(
            item.timestampUnix,
            'history timestamp'
          )
          const seconds = exactInteger(
            Number(timestampAtomic),
            1,
            0xffff_ffff,
            'history timestamp'
          )
          timestamp = new Date(seconds * 1_000).toISOString()
        }
        return {
          transactionId: hexField(item.transactionId, 32, 'transaction ID'),
          status: item.status as PrivacyWalletHistoryItem['status'],
          direction: item.direction as PrivacyWalletHistoryItem['direction'],
          amountAtomic: atomic(item.amountAtomic, 'history amount'),
          ...(typeof item.counterparty === 'string' && item.counterparty
            ? { counterparty: stringField(item.counterparty, 'counterparty') }
            : {}),
          blockReference: atomic(item.blockReference, 'history height'),
          ...(timestamp ? { timestamp } : {}),
          metadata: {
            feeAtomic: atomic(item.feeAtomic, 'history fee'),
            poolsSentFrom: item.poolsSentFrom as string[],
            poolsReceived: item.poolsReceived as string[]
          }
        }
      })
      const nextCursor =
        result.nextCursor === null
          ? undefined
          : atomic(result.nextCursor, 'history cursor')
      if (result.complete === (nextCursor !== undefined)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned contradictory history pagination'
        )
      }
      return {
        items,
        ...(nextCursor ? { nextCursor } : {}),
        complete: result.complete,
        observedAt: new Date(this.#now()).toISOString()
      }
    })
  }

  async getReceiveAddress(
    sessionId: string,
    addressIndex = 0,
    receiverPolicy: 'shielded' | 'sapling' = 'shielded'
  ): Promise<{ address: string; metadata?: JsonObject }> {
    const session = this.#requireSession(sessionId)
    if (
      !Number.isSafeInteger(addressIndex) ||
      addressIndex < 0 ||
      addressIndex > 10_000
    ) {
      throw new ChainAdapterError('invalid_request', 'Zcash address index is invalid')
    }
    return await session.runtime.run(async (runtime) => {
      const address = await runtime.callWithState(
        'receive',
        {
          address_index: addressIndex,
          receiver_policy: receiverPolicy === 'sapling' ? 'sapling' : 'ironwood'
        },
        (raw) => {
          const result = exactRecord(
            raw,
            [
              'address',
              'addressIndex',
              'receiver',
              'walletStateBase64',
              'stateSha256'
            ],
            'receive address'
          )
          if (
            result.addressIndex !== addressIndex ||
            result.receiver !==
              (receiverPolicy === 'sapling' ? 'sapling' : 'ironwood')
          ) {
            throw new ChainAdapterError(
              'verification_failed',
              'The Zcash sidecar returned a mismatched receive address'
            )
          }
          const address = stringField(result.address, 'receive address')
          if (
            (receiverPolicy === 'sapling' && !/^zs1[0-9a-z]+$/u.test(address)) ||
            (receiverPolicy === 'shielded' && !/^u1[0-9a-z]+$/u.test(address))
          ) {
            throw new ChainAdapterError(
              'verification_failed',
              'The Zcash sidecar returned the wrong receive-address encoding'
            )
          }
          return address
        }
      )
      return {
        address,
        metadata: {
          addressIndex,
          receiver: receiverPolicy === 'sapling' ? 'sapling' : 'ironwood'
        }
      }
    })
  }

  async getTransparentAddress(
    sessionId: string
  ): Promise<{ address: string; metadata?: JsonObject }> {
    const session = this.#requireSession(sessionId)
    return {
      address: session.runtime.transparentAddress,
      metadata: { receiver: 'transparent', addressIndex: 0 }
    }
  }

  async estimateSend(
    sessionId: string,
    request: { to: string; amountAtomic: string; memo?: string; memoRecipient?: string }
  ): Promise<{ feeAtomic: string; maximumAmountAtomic: string }> {
    const session = this.#requireSession(sessionId)
    const amountAtomic = requestedAtomic(request.amountAtomic, 'Zcash amount')
    try {
      return await session.runtime.run(async (runtime) => {
        const result = exactRecord(
          await runtime.call('estimate_send', {
            to: request.to,
            amount_atomic: amountAtomic,
            memo: request.memo ?? null,
            memo_to: request.memoRecipient ?? null
          }, SEND_TIMEOUT_MS),
          ['feeAtomic', 'maximumAmountAtomic'],
          'send estimate'
        )
        return {
          feeAtomic: atomic(result.feeAtomic, 'estimated transaction fee'),
          maximumAmountAtomic: atomic(result.maximumAmountAtomic, 'maximum send amount')
        }
      })
    } catch (error) {
      throw mapNativeError(error, 'estimate')
    }
  }

  async prepareSend(
    sessionId: string,
    request: {
      to: string
      amountAtomic: string
      memo?: string
      memoRecipient?: string
    }
  ): Promise<PrivacyWalletPreparedResult> {
    const session = this.#requireSession(sessionId)
    const amountAtomic = requestedAtomic(request.amountAtomic, 'Zcash amount')
    if (request.memo !== undefined && Buffer.byteLength(request.memo, 'utf8') > 512) {
      throw new ChainAdapterError('invalid_request', 'Zcash memo is too long')
    }
    await this.#discardExpiredForRuntime(session.runtime)
    try {
      return await session.runtime.run(async (runtime) => {
      let result: Record<string, unknown>
      try {
        result = exactRecord(
          await runtime.call(
            'prepare',
            {
              to: request.to,
              amount_atomic: amountAtomic,
              memo: request.memo ?? null,
              memo_to: request.memoRecipient ?? null
            },
            SEND_TIMEOUT_MS
          ),
          [
            'tokenBase64',
            'transactionId',
            'amountAtomic',
            'feeAtomic',
            'warnings'
          ],
          'prepared transaction'
        )
      } catch (error) {
        throw mapNativeError(error, 'prepare')
      }
      const payload = decodeCanonicalBase64(
        result.tokenBase64,
        'prepared token',
        32,
        32
      )
      result.tokenBase64 = ''
      const transactionId = hexField(
        result.transactionId,
        32,
        'transaction ID'
      )
      const returnedAmount = atomic(result.amountAtomic, 'prepared amount')
      const feeAtomic = atomic(result.feeAtomic, 'transaction fee')
      if (returnedAmount !== amountAtomic) {
        payload.fill(0)
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar prepared a different amount'
        )
      }
      if (
        !Array.isArray(result.warnings) ||
        result.warnings.length > 8 ||
        !result.warnings.every(
          (warning) =>
            typeof warning === 'string' &&
            warning.length > 0 &&
            warning.length <= 512 &&
            !/[\r\n\t]/u.test(warning)
        )
      ) {
        payload.fill(0)
        throw new ChainAdapterError(
          'verification_failed',
          'The Zcash sidecar returned malformed transaction warnings'
        )
      }
      const payloadHash = sha256(payload)
      const expiresAtMs = this.#now() + PREVIEW_TTL_MS
      this.#prepared.set(`${sessionId}:${payloadHash}`, {
        sessionId,
        walletKey: session.walletKey,
        payloadHash,
        transactionId,
        amountAtomic,
        feeAtomic,
        expiresAtMs,
        state: 'prepared'
      })
      return {
        payload,
        payloadFormat: 'zcash-sidecar-preview-token-v1',
        signedFormat: 'zcash-sidecar-finalized-token-v1',
        transactionId,
        amountAtomic,
        feeAtomic,
        expiresAtMs,
        warnings: Object.freeze([...(result.warnings as string[])]),
        metadata: { receiverPolicy: 'unified-address' }
      }
      })
    } catch (error) {
      await session.runtime.discard().catch(() => session.runtime.stop())
      throw mapNativeError(error, 'prepare')
    }
  }

  async prepareShield(
    sessionId: string
  ): Promise<PrivacyWalletPreparedResult> {
    const session = this.#requireSession(sessionId)
    await this.#discardExpiredForRuntime(session.runtime)
    try {
      return await session.runtime.run(async (runtime) => {
        let result: Record<string, unknown>
        try {
          result = exactRecord(
            await runtime.call('prepare_shield', {}, SEND_TIMEOUT_MS),
            [
              'tokenBase64',
              'transactionId',
              'amountAtomic',
              'feeAtomic',
              'warnings'
            ],
            'prepared shield transaction'
          )
        } catch (error) {
          throw mapNativeError(error, 'prepare shield')
        }
        const payload = decodeCanonicalBase64(
          result.tokenBase64,
          'prepared shield token',
          32,
          32
        )
        result.tokenBase64 = ''
        const transactionId = hexField(
          result.transactionId,
          32,
          'shield transaction ID'
        )
        const amountAtomic = atomic(
          result.amountAtomic,
          'shielded amount'
        )
        const feeAtomic = atomic(result.feeAtomic, 'shield transaction fee')
        if (amountAtomic === '0') {
          payload.fill(0)
          throw new ChainAdapterError(
            'verification_failed',
            'The Zcash sidecar prepared an empty shield transaction'
          )
        }
        if (
          !Array.isArray(result.warnings) ||
          result.warnings.length > 8 ||
          !result.warnings.every(
            (warning) =>
              typeof warning === 'string' &&
              warning.length > 0 &&
              warning.length <= 512 &&
              !/[\r\n\t]/u.test(warning)
          )
        ) {
          payload.fill(0)
          throw new ChainAdapterError(
            'verification_failed',
            'The Zcash sidecar returned malformed shield warnings'
          )
        }
        const payloadHash = sha256(payload)
        const expiresAtMs = this.#now() + PREVIEW_TTL_MS
        this.#prepared.set(`${sessionId}:${payloadHash}`, {
          sessionId,
          walletKey: session.walletKey,
          payloadHash,
          transactionId,
          amountAtomic,
          feeAtomic,
          expiresAtMs,
          state: 'prepared'
        })
        return {
          payload,
          payloadFormat: 'zcash-sidecar-preview-token-v1',
          signedFormat: 'zcash-sidecar-finalized-token-v1',
          transactionId,
          amountAtomic,
          feeAtomic,
          expiresAtMs,
          warnings: Object.freeze([...(result.warnings as string[])]),
          metadata: { receiverPolicy: 'ironwood-auto-shield' }
        }
      })
    } catch (error) {
      await session.runtime.discard().catch(() => session.runtime.stop())
      throw mapNativeError(error, 'prepare shield')
    }
  }

  async prepareTransparentSend(
    sessionId: string,
    request: { to: string; amountAtomic: string; memo?: string }
  ): Promise<PrivacyWalletPreparedResult> {
    const amountAtomic = requestedAtomic(
      request.amountAtomic,
      'Transparent Zcash amount'
    )
    return this.#preparePoolTransaction(sessionId, {
      method: 'prepare_transparent',
      params: { to: request.to, amount_atomic: amountAtomic, ...(request.memo !== undefined ? { memo: request.memo } : {}) },
      label: 'transparent send',
      expectedAmount: amountAtomic,
      metadata: (runtime) => ({
        receiverPolicy: 'transparent',
        sourceAddress: runtime.transparentAddress,
        sourcePool: 'transparent'
      })
    })
  }

  async prepareUnshield(
    sessionId: string
  ): Promise<PrivacyWalletPreparedResult> {
    return this.#preparePoolTransaction(sessionId, {
      method: 'prepare_unshield',
      params: {},
      label: 'unshield',
      metadata: (runtime) => ({
        receiverPolicy: 'transparent',
        sourceAddress: runtime.address,
        destinationAddress: runtime.transparentAddress,
        sourcePool: 'shielded',
        destinationPool: 'transparent'
      })
    })
  }

  async #preparePoolTransaction(
    sessionId: string,
    operation: {
      method: 'prepare_transparent' | 'prepare_unshield'
      params: Record<string, unknown>
      label: string
      expectedAmount?: string
      metadata: (runtime: ZcashWalletRuntime) => JsonObject
    }
  ): Promise<PrivacyWalletPreparedResult> {
    const session = this.#requireSession(sessionId)
    await this.#discardExpiredForRuntime(session.runtime)
    try {
      return await session.runtime.run(async (runtime) => {
        const result = exactRecord(
          await runtime.call(
            operation.method,
            operation.params,
            SEND_TIMEOUT_MS
          ),
          [
            'tokenBase64',
            'transactionId',
            'amountAtomic',
            'feeAtomic',
            'warnings'
          ],
          `prepared ${operation.label} transaction`
        )
        const payload = decodeCanonicalBase64(
          result.tokenBase64,
          `prepared ${operation.label} token`,
          32,
          32
        )
        result.tokenBase64 = ''
        const transactionId = hexField(
          result.transactionId,
          32,
          `${operation.label} transaction ID`
        )
        const amountAtomic = atomic(
          result.amountAtomic,
          `${operation.label} amount`
        )
        const feeAtomic = atomic(
          result.feeAtomic,
          `${operation.label} transaction fee`
        )
        if (
          amountAtomic === '0' ||
          (operation.expectedAmount !== undefined &&
            amountAtomic !== operation.expectedAmount)
        ) {
          payload.fill(0)
          throw new ChainAdapterError(
            'verification_failed',
            `The Zcash sidecar prepared a mismatched ${operation.label} amount`
          )
        }
        if (
          !Array.isArray(result.warnings) ||
          result.warnings.length > 8 ||
          !result.warnings.every(
            (warning) =>
              typeof warning === 'string' &&
              warning.length > 0 &&
              warning.length <= 512 &&
              !/[\r\n\t]/u.test(warning)
          )
        ) {
          payload.fill(0)
          throw new ChainAdapterError(
            'verification_failed',
            `The Zcash sidecar returned malformed ${operation.label} warnings`
          )
        }
        const payloadHash = sha256(payload)
        const expiresAtMs = this.#now() + PREVIEW_TTL_MS
        this.#prepared.set(`${sessionId}:${payloadHash}`, {
          sessionId,
          walletKey: session.walletKey,
          payloadHash,
          transactionId,
          amountAtomic,
          feeAtomic,
          expiresAtMs,
          state: 'prepared'
        })
        return {
          payload,
          payloadFormat: 'zcash-sidecar-preview-token-v1',
          signedFormat: 'zcash-sidecar-finalized-token-v1',
          transactionId,
          amountAtomic,
          feeAtomic,
          expiresAtMs,
          warnings: Object.freeze([...(result.warnings as string[])]),
          metadata: operation.metadata(runtime)
        }
      })
    } catch (error) {
      await session.runtime.discard().catch(() => session.runtime.stop())
      throw mapNativeError(error, operation.label)
    }
  }

  async finalizePrepared(
    sessionId: string,
    request: {
      payload: Uint8Array
      payloadFormat: string
      signedFormat: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletFinalizedResult> {
    const session = this.#requireSession(sessionId)
    const transactionId = hexField(
      request.expectedTransactionId,
      32,
      'expected transaction ID'
    )
    if (
      request.payloadFormat !== 'zcash-sidecar-preview-token-v1' ||
      request.signedFormat !== 'zcash-sidecar-finalized-token-v1' ||
      request.payload.byteLength !== 32 ||
      request.payload.byteLength > MAX_PREPARED_BYTES
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Zcash prepared-transaction format is invalid'
      )
    }
    const payloadHash = sha256(request.payload)
    const record = this.#prepared.get(`${sessionId}:${payloadHash}`)
    if (
      !record ||
      record.walletKey !== session.walletKey ||
      record.transactionId !== transactionId ||
      record.state !== 'prepared' ||
      record.expiresAtMs <= this.#now()
    ) {
      if (record?.expiresAtMs !== undefined && record.expiresAtMs <= this.#now()) {
        this.#prepared.delete(`${sessionId}:${payloadHash}`)
        await session.runtime.discard().catch(() => session.runtime.stop())
        throw new ChainAdapterError(
          'preview_expired',
          'The Zcash transaction preview expired'
        )
      }
      throw new ChainAdapterError(
        'verification_failed',
        'The Zcash prepared transaction is missing or mismatched'
      )
    }
    try {
      return await session.runtime.run(async (runtime) => {
      let tokenBase64 = Buffer.from(request.payload).toString('base64')
      const expectedToken = Buffer.from(request.payload)
      const params: Record<string, unknown> = {
        token_base64: tokenBase64,
        expected_transaction_id: transactionId
      }
      try {
        const result = exactRecord(
          await runtime.call('finalize', params),
          ['tokenBase64', 'transactionId'],
          'finalized transaction'
        )
        const encoded = decodeCanonicalBase64(
          result.tokenBase64,
          'finalized token',
          32,
          32
        )
        result.tokenBase64 = ''
        if (
          hexField(result.transactionId, 32, 'finalized transaction ID') !==
            transactionId ||
          !timingSafeEqual(encoded, expectedToken)
        ) {
          encoded.fill(0)
          throw new ChainAdapterError(
            'verification_failed',
            'The Zcash finalized transaction does not match its preview'
          )
        }
        record.state = 'finalized'
        return {
          encoded,
          format: request.signedFormat,
          transactionId
        }
      } catch (error) {
        throw mapNativeError(error, 'finalize')
      } finally {
        expectedToken.fill(0)
        params.token_base64 = ''
        tokenBase64 = ''
      }
      }, false)
    } catch (error) {
      this.#prepared.delete(`${sessionId}:${payloadHash}`)
      await session.runtime.discard().catch(() => session.runtime.stop())
      throw mapNativeError(error, 'finalize')
    }
  }

  async broadcast(
    sessionId: string,
    request: {
      encoded: Uint8Array
      format: string
      expectedTransactionId: string
    }
  ): Promise<PrivacyWalletBroadcastResult> {
    const session = this.#requireSession(sessionId)
    const network = getZcashNetwork(session.networkId)
    if (!network.broadcastEnabled) {
      throw new ChainAdapterError(
        'unsupported',
        'Zcash mainnet broadcast remains disabled until packaged Windows release verification'
      )
    }
    const transactionId = hexField(
      request.expectedTransactionId,
      32,
      'expected transaction ID'
    )
    if (
      request.format !== 'zcash-sidecar-finalized-token-v1' ||
      request.encoded.byteLength !== 32 ||
      request.encoded.byteLength > MAX_PREPARED_BYTES
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Zcash finalized-transaction format is invalid'
      )
    }
    const payloadHash = sha256(request.encoded)
    const recordKey = `${sessionId}:${payloadHash}`
    const record = this.#prepared.get(recordKey)
    if (
      !record ||
      record.walletKey !== session.walletKey ||
      record.transactionId !== transactionId ||
      record.state !== 'finalized' ||
      record.expiresAtMs <= this.#now()
    ) {
      if (record?.expiresAtMs !== undefined && record.expiresAtMs <= this.#now()) {
        this.#prepared.delete(recordKey)
        await session.runtime.discard().catch(() => session.runtime.stop())
        throw new ChainAdapterError(
          'preview_expired',
          'The Zcash finalized transaction expired before broadcast'
        )
      }
      throw new ChainAdapterError(
        'verification_failed',
        'Zcash broadcast token does not match the finalized preview'
      )
    }
    try {
      return await session.runtime.run(async (runtime) => {
      let tokenBase64 = Buffer.from(request.encoded).toString('base64')
      const params: Record<string, unknown> = {
        token_base64: tokenBase64,
        expected_transaction_id: transactionId
      }
      try {
        const acceptedAtMs = await runtime.callWithState(
          'broadcast',
          params,
          (raw) => {
            const result = exactRecord(
              raw,
              [
                'transactionId',
                'walletStateBase64',
                'stateSha256',
                'acceptedAtUnixMs'
              ],
              'broadcast result'
            )
            if (
              hexField(
                result.transactionId,
                32,
                'broadcast transaction ID'
              ) !== transactionId
            ) {
              throw new ChainAdapterError(
                'verification_failed',
                'The Zcash indexer accepted a different transaction ID'
              )
            }
            const acceptedAtAtomic = atomic(
              result.acceptedAtUnixMs,
              'broadcast timestamp'
            )
            return exactInteger(
              Number(acceptedAtAtomic),
              0,
              8_640_000_000_000_000,
              'broadcast timestamp'
            )
          },
          SEND_TIMEOUT_MS
        )
        this.#prepared.delete(recordKey)
        return {
          transactionId,
          acceptedAt: new Date(acceptedAtMs).toISOString(),
          metadata: { indexer: 'untrusted-proxy-only' }
        }
      } catch (error) {
        throw mapNativeError(error, 'broadcast')
      } finally {
        params.token_base64 = ''
        tokenBase64 = ''
      }
      })
    } catch (error) {
      this.#prepared.delete(recordKey)
      await session.runtime.discard().catch(() => session.runtime.stop())
      throw mapNativeError(error, 'broadcast')
    }
  }

  async dispose(): Promise<void> {
    this.#clearValidationIdleTimer()
    this.#sessions.clear()
    this.#prepared.clear()
    const validationClient = this.#validationClient
    this.#validationClient = undefined
    const opening = [...this.#openingRuntimes.values()]
    this.#openingRuntimes.clear()
    const opened = await Promise.allSettled(opening)
    const openingRuntimes = opened.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : []
    )
    const runtimes = new Set([
      ...this.#runtimes.values(),
      ...openingRuntimes
    ])
    await Promise.allSettled([
      ...(validationClient ? [validationClient.dispose()] : []),
      ...[...runtimes].map((runtime) => runtime.stop())
    ])
    this.#runtimes.clear()
  }

  #requireSession(sessionId: string): HostSession {
    const session = this.#sessions.get(sessionId)
    if (!session) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Zcash native wallet session is missing or locked'
      )
    }
    return session
  }

  #syncSession(session: HostSession): Promise<void> {
    if (session.syncInFlight) return session.syncInFlight

    const pending = session.runtime.run(async (runtime) => {
      await runtime.callWithState(
        'sync',
        {},
        (raw) => {
          const synced = exactRecord(
            raw,
            ['walletStateBase64', 'stateSha256', 'synced'],
            'sync result'
          )
          if (synced.synced !== true) {
            throw new ChainAdapterError(
              'verification_failed',
              'The Zcash sidecar did not complete synchronization'
            )
          }
        },
        SYNC_TIMEOUT_MS
      )
    })
    session.syncInFlight = pending
    void pending.then(
      () => {
        if (session.syncInFlight === pending) session.syncInFlight = undefined
      },
      () => {
        if (session.syncInFlight === pending) session.syncInFlight = undefined
      }
    )
    return pending
  }

  async #discardExpiredForRuntime(runtime: ZcashWalletRuntime): Promise<void> {
    const expired = [...this.#prepared.entries()].filter(
      ([, record]) =>
        record.walletKey === runtime.walletKey && record.expiresAtMs <= this.#now()
    )
    if (expired.length > 0) {
      for (const [key] of expired) this.#prepared.delete(key)
      await runtime.discard()
    }
    const active = [...this.#prepared.values()].some(
      (record) => record.walletKey === runtime.walletKey
    )
    if (active) {
      throw new ChainAdapterError(
        'preview_already_used',
        'Another Zcash transaction preview is still active'
      )
    }
  }
}

export const ZCASH_NATIVE_ENGINE = Object.freeze({
  name: ENGINE_NAME,
  version: ENGINE_VERSION,
  commit: ENGINE_COMMIT,
  executable: 'arx-zcash-sidecar.exe'
})
