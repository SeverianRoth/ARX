import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { execFile, spawn, type ChildProcess } from 'node:child_process'

import type { ARXProxyEndpoint, ARXProxyStatus } from '../../../shared/proxy'
import type { NetworkTransport } from '../../network/transport'
import { isWindowsLoopbackListenerOwnedBy } from '../../network/windowsLoopbackOwner'
import type { JsonObject } from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import type {
  PrivacyWalletAddressValidation,
  PrivacyWalletBalanceResult,
  PrivacyWalletBroadcastResult,
  PrivacyWalletFinalizedResult,
  PrivacyWalletHandshake,
  PrivacyWalletHistoryItem,
  PrivacyWalletHistoryResult,
  PrivacyWalletHost,
  PrivacyWalletOpenRequest,
  PrivacyWalletPreparedResult,
  PrivacyWalletSession
} from '../foundation/privacyWallet'
import { moneroLegacySeedFromBip39Seed } from './seed'
import { getMoneroNetwork, type MoneroNetworkConfig } from './network'
import {
  MoneroWalletRpcClient,
  moneroRpcInteger
} from './rpcClient'
import {
  MONERO_CHAIN_ID,
  MONERO_NETWORK_IDS,
  type MoneroNetworkId
} from './types'

const RPC_START_TIMEOUT_MS = 20_000
const RPC_STOP_TIMEOUT_MS = 30_000
const DAEMON_HEIGHT_TIMEOUT_MS = 15_000
const WALLET_REFRESH_TIMEOUT_MS = 20 * 60_000
const SYNC_AUTO_REFRESH_PERIOD_SECONDS = 2
const IDLE_AUTO_REFRESH_PERIOD_SECONDS = 20
const MONERO_BLOCK_TARGET_MS = 2 * 60_000
const GENERATED_WALLET_SAFETY_MS = 14 * 24 * 60 * 60_000
const GENERATED_CACHE_REPAIR_MIN_BLOCK_GAP = 100
const WALLET_RESTORE_TIMEOUT_MS = 5 * 60_000
const TRANSFER_BUILD_TIMEOUT_MS = 10 * 60_000
const RELAY_TIMEOUT_MS = 60_000
const PREVIEW_TTL_MS = 30 * 60_000
const MAX_PREPARED_BYTES = 16 * 1024 * 1024
const UINT64_MAX = 0xffff_ffff_ffff_ffffn
const ENGINE_VERSION = '0.18.5.1'
const ENGINE_COMMIT = '4f92268d7c16741cfb41e5bbe2aa46cc260a9ea5'
const RPC_EXECUTABLE_SHA256 =
  'f79594585ad0e094aa104c1aaa246ad5605ad256989f086712f7e9e91cf6ac1d'
const CA_BUNDLE_SHA256 =
  'f66dff1bdf8f96060b8177976f8b7d9254bc89bc4db933d769f7384d28480bc9'

interface MoneroManifest {
  schemaVersion: 1
  name: 'monero-wallet-rpc'
  version: string
  upstreamCommit: string
  files: Record<'monero-wallet-rpc.exe' | 'cacert.pem', string>
}

interface RuntimePaths {
  executable: string
  caBundle: string
}

interface RuntimeWallet {
  walletKey: string
  address: string
  referenceCount: number
  seedBinding: Buffer
}

interface HostSession {
  runtime: MoneroWalletRuntime
  walletKey: string
  networkId: MoneroNetworkId
  synced?: boolean
  targetHeight?: number
  lastBalance?: PrivacyWalletBalanceResult
}

interface PreparedRecord {
  sessionId: string
  transactionId: string
  payloadHash: string
  to: string
  amountAtomic: string
  feeAtomic: string
  expiresAtMs: number
  state: 'prepared' | 'finalized'
}

interface GetVersionResult {
  version?: string
  release?: boolean
}

interface RestoreWalletResult {
  address?: string
  seed?: string
  info?: string
  was_deprecated?: boolean
}

interface GetAddressResult {
  address?: string
  addresses?: Array<{
    address?: string
    address_index?: string
    used?: boolean
  }>
}

export function latestUnusedMoneroSubaddress(
  entries: readonly {
    address?: string
    address_index?: string
    used?: boolean
  }[]
): { address: string; addressIndex: number } | undefined {
  return entries
    .flatMap((entry) => {
      const addressIndex = Number(entry.address_index)
      return entry.used !== true &&
        Number.isSafeInteger(addressIndex) &&
        addressIndex > 0 &&
        addressIndex <= 10_000 &&
        validAddressShape(entry.address)
        ? [{ address: entry.address, addressIndex }]
        : []
    })
    .sort((left, right) => right.addressIndex - left.addressIndex)[0]
}

function highestMoneroSubaddressIndex(
  entries: readonly { address_index?: string }[]
): number {
  return Math.max(
    0,
    ...entries.flatMap((entry) => {
      const addressIndex = Number(entry.address_index)
      return Number.isSafeInteger(addressIndex) && addressIndex >= 0
        ? [addressIndex]
        : []
    })
  )
}

interface GetBalanceResult {
  balance?: string
  unlocked_balance?: string
  blocks_to_unlock?: string
  time_to_unlock?: string
}

interface GetHeightResult {
  height?: string
}

interface RefreshWalletResult {
  blocks_fetched?: string
  received_money?: boolean
}

interface TransferDestination {
  address?: string
  amount?: string
}

interface TransferEntry {
  txid?: string
  height?: string
  timestamp?: string
  amount?: string
  fee?: string
  destinations?: TransferDestination[]
  type?: string
  address?: string
  locked?: boolean
  confirmations?: string
}

interface GetTransfersResult {
  in?: TransferEntry[]
  out?: TransferEntry[]
  pending?: TransferEntry[]
  failed?: TransferEntry[]
  pool?: TransferEntry[]
}

interface ValidateAddressResult {
  valid?: boolean
  integrated?: boolean
  subaddress?: boolean
  nettype?: string
}

interface TransferResult {
  tx_hash?: string
  amount?: string
  amounts_by_dest?: { amounts?: string[] }
  fee?: string
  weight?: string
  tx_blob?: string
  tx_metadata?: string
}

interface RelayResult {
  tx_hash?: string
}

interface MoneroWalletRpcHostOptions {
  manifestPath: string
  runtimeDirectory: string
  walletDirectory: string
  getProxyStatus: () => ARXProxyStatus
  fetch: NetworkTransport['fetch']
  now?: () => number
}

interface DaemonHeightResponse {
  height?: number | string
  status?: string
}

export function generatedMoneroRestoreHeight(
  targetHeight: number,
  birthday: string,
  nowMs = Date.now()
): number {
  const birthdayMs = Date.parse(birthday)
  if (
    !Number.isSafeInteger(targetHeight) ||
    targetHeight < 1 ||
    !Number.isFinite(birthdayMs) ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 1
  ) {
    throw new Error('Monero generated-wallet scan birthday is invalid')
  }
  const safeBirthday = Math.min(birthdayMs, nowMs) - GENERATED_WALLET_SAFETY_MS
  const blocksSinceBirthday = Math.ceil(
    Math.max(0, nowMs - safeBirthday) / MONERO_BLOCK_TARGET_MS
  )
  return Math.max(1, targetHeight - blocksSinceBirthday)
}

export function moneroWalletNeedsSync(input: {
  walletHeight: number
  targetHeight?: number
}): boolean {
  return (
    input.targetHeight !== undefined &&
    input.walletHeight < input.targetHeight
  )
}

export function shouldRepairGeneratedMoneroCache(input: {
  walletHeight: number
  restoreHeight: number
  balanceAtomic: string
  unlockedAtomic: string
  subaddresses: readonly { used?: boolean }[]
  transferCounts?: readonly number[]
}): boolean {
  return (
    Number.isSafeInteger(input.walletHeight) &&
    Number.isSafeInteger(input.restoreHeight) &&
    input.walletHeight >= 0 &&
    input.restoreHeight >= 1 &&
    input.restoreHeight - input.walletHeight >=
      GENERATED_CACHE_REPAIR_MIN_BLOCK_GAP &&
    input.balanceAtomic === '0' &&
    input.unlockedAtomic === '0' &&
    input.subaddresses.every((entry) => entry.used !== true) &&
    (input.transferCounts === undefined ||
      input.transferCounts.every((count) => count === 0))
  )
}

function cleanIdentifier(value: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/u.test(value)) {
    throw new ChainAdapterError('invalid_request', `${label} is invalid`)
  }
  return value
}

function assertHex(value: unknown, bytes: number, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length !== bytes * 2 ||
    !/^[a-fA-F0-9]+$/u.test(value)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `Monero wallet RPC returned an invalid ${label}`
    )
  }
  return value.toLowerCase()
}

function assertVariableHex(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 2 !== 0 ||
    value.length > MAX_PREPARED_BYTES * 2 ||
    !/^[a-fA-F0-9]+$/u.test(value)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `Monero wallet RPC returned invalid ${label}`
    )
  }
  return value.toLowerCase()
}

function atomic(value: unknown, label: string): string {
  const normalized =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isSafeInteger(value)
        ? String(value)
        : ''
  if (!/^(0|[1-9][0-9]{0,19})$/u.test(normalized)) {
    throw new ChainAdapterError(
      'verification_failed',
      `Monero wallet RPC returned an invalid ${label}`
    )
  }
  const parsed = BigInt(normalized)
  if (parsed > UINT64_MAX) {
    throw new ChainAdapterError(
      'verification_failed',
      `Monero wallet RPC returned an overflowing ${label}`
    )
  }
  return normalized
}

function safeInteger(value: unknown, label: string): number {
  const normalized = atomic(value, label)
  const parsed = Number(normalized)
  if (!Number.isSafeInteger(parsed)) {
    throw new ChainAdapterError(
      'verification_failed',
      `Monero wallet RPC returned an unsafe ${label}`
    )
  }
  return parsed
}

function validAddressShape(address: unknown): address is string {
  return (
    typeof address === 'string' &&
    (address.length === 95 || address.length === 106) &&
    /^[1-9A-HJ-NP-Za-km-z]+$/u.test(address)
  )
}

function isRpcTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === 'Monero wallet RPC request timed out'
  )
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

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return false
    }
    throw error
  }
}

function readManifest(value: unknown): MoneroManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('The Monero native manifest is malformed')
  }
  const manifest = value as Partial<MoneroManifest>
  if (
    manifest.schemaVersion !== 1 ||
    manifest.name !== 'monero-wallet-rpc' ||
    manifest.version !== ENGINE_VERSION ||
    manifest.upstreamCommit !== ENGINE_COMMIT ||
    typeof manifest.files !== 'object' ||
    manifest.files === null ||
    manifest.files['monero-wallet-rpc.exe'] !== RPC_EXECUTABLE_SHA256 ||
    manifest.files['cacert.pem'] !== CA_BUNDLE_SHA256
  ) {
    throw new Error('The Monero native manifest failed validation')
  }
  return manifest as MoneroManifest
}

async function verifyRuntime(
  manifestPath: string,
  runtimeDirectory: string
): Promise<{ manifest: MoneroManifest; paths: RuntimePaths }> {
  const manifest = readManifest(JSON.parse(await readFile(manifestPath, 'utf8')))
  const executable = join(runtimeDirectory, 'monero-wallet-rpc.exe')
  const caBundle = join(runtimeDirectory, 'cacert.pem')
  const [executableHash, caHash] = await Promise.all([
    sha256File(executable),
    sha256File(caBundle)
  ])
  if (
    executableHash !== manifest.files['monero-wallet-rpc.exe'] ||
    caHash !== manifest.files['cacert.pem']
  ) {
    throw new Error('The pinned Monero native runtime failed SHA-256 verification')
  }
  return { manifest, paths: { executable, caBundle } }
}

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer()
  return await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Unable to reserve a loopback RPC port'))
        return
      }
      server.close((error) => {
        if (error) reject(error)
        else resolve(address.port)
      })
    })
  })
}

async function waitForProcessExit(
  child: ChildProcess,
  timeoutMs: number
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (exited: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolve(exited)
    }
    const onExit = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref()
    child.once('exit', onExit)
  })
}

/** Force the exact native wallet-RPC tree down without opening a console. */
export async function terminateMoneroWalletRpcProcessTree(
  child: ChildProcess
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (
    process.platform === 'win32' &&
    Number.isSafeInteger(child.pid) &&
    (child.pid ?? 0) > 0
  ) {
    await new Promise<void>((resolve) => {
      execFile(
        'taskkill.exe',
        ['/PID', String(child.pid), '/T', '/F'],
        {
          windowsHide: true,
          timeout: RPC_STOP_TIMEOUT_MS,
          maxBuffer: 1_024
        },
        () => resolve()
      )
    })
    return
  }
  child.kill('SIGKILL')
}

function formatProxy(endpoint: ARXProxyEndpoint): string {
  const host = endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host
  return `socks5://${host}:${endpoint.port}`
}

/**
 * Pin SOCKS5 explicitly. In Monero 0.18.5.1 an unqualified host:port is
 * intentionally parsed as SOCKS4a; ARX's verified proxy endpoint is SOCKS5.
 */
export function formatMoneroDaemonProxy(endpoint: ARXProxyEndpoint): string {
  const host = endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host
  return `socks5://${host}:${endpoint.port}`
}

/**
 * Preserve the URL scheme required by Monero's HTTP client's parse_url()
 * boundary. --daemon-ssl chooses the TLS policy; it does not replace the URL.
 */
export function formatMoneroDaemonAddress(address: string): string {
  const endpoint = new URL(address)
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    (endpoint.pathname !== '' && endpoint.pathname !== '/') ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error('The pinned Monero daemon address is invalid')
  }
  return `${endpoint.protocol}//${endpoint.host}`
}

/** Use the bundled PEM as a CA chain, not as a leaf-certificate allowlist. */
export function moneroDaemonTlsArgs(
  address: string,
  caBundle: string
): readonly string[] {
  const protocol = new URL(address).protocol
  return [
    '--daemon-ssl-ca-certificates',
    caBundle,
    '--daemon-ssl',
    protocol === 'https:' ? 'enabled' : 'disabled',
    ...(protocol === 'https:' ? ['--daemon-ssl-allow-chained'] : [])
  ]
}

export function createMoneroWalletRpcLaunchConfiguration(input: {
  readonly walletDirectory: string
  readonly port: number
  readonly username: string
  readonly password: string
  readonly daemonAddress: string
  readonly proxyEndpoint: ARXProxyEndpoint
  readonly caBundle: string
  readonly inheritedEnvironment?: NodeJS.ProcessEnv
}): { readonly args: string[]; readonly env: NodeJS.ProcessEnv } {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(input.username)) {
    throw new Error('The Monero wallet RPC username is invalid')
  }
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(input.password)) {
    throw new Error('The Monero wallet RPC password is invalid')
  }
  if (!Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65_535) {
    throw new Error('The Monero wallet RPC port is invalid')
  }
  return {
    args: [
      '--wallet-dir',
      input.walletDirectory,
      '--rpc-bind-ip',
      '127.0.0.1',
      '--rpc-bind-port',
      String(input.port),
      '--daemon-address',
      formatMoneroDaemonAddress(input.daemonAddress),
      '--proxy',
      formatMoneroDaemonProxy(input.proxyEndpoint),
      ...moneroDaemonTlsArgs(input.daemonAddress, input.caBundle),
      '--untrusted-daemon',
      '--no-initial-sync',
      '--non-interactive',
      '--log-level',
      '0'
    ],
    // Monero 0.18.5.1 officially reads RPC_LOGIN when --rpc-login is absent.
    // The environment keeps the random local credential out of process argv.
    env: {
      ...(input.inheritedEnvironment ?? process.env),
      RPC_LOGIN: `${input.username}:${input.password}`
    }
  }
}

function deriveCacheBinding(
  seed: Uint8Array,
  profileId: string,
  networkId: MoneroNetworkId,
  accountIndex: number
): Buffer {
  return createHmac('sha256', seed)
    .update('ARX monero encrypted cache v1\0', 'utf8')
    .update(profileId, 'utf8')
    .update('\0', 'utf8')
    .update(networkId, 'utf8')
    .update('\0', 'utf8')
    .update(String(accountIndex), 'utf8')
    .digest()
}

function walletFileName(
  profileId: string,
  networkId: MoneroNetworkId,
  accountIndex: number
): string {
  return `arx-${sha256(`${profileId}\0${networkId}\0${accountIndex}`).slice(0, 40)}`
}

class MoneroWalletRuntime {
  readonly #network: MoneroNetworkConfig
  readonly #paths: RuntimePaths
  readonly #walletDirectory: string
  readonly #getProxyStatus: () => ARXProxyStatus
  readonly #getDaemonHeight: () => Promise<number>
  #process: ChildProcess | undefined
  #client: MoneroWalletRpcClient | undefined
  #wallet: RuntimeWallet | undefined
  #proxyBinding: string | undefined
  #queue: Promise<void> = Promise.resolve()

  constructor(options: {
    network: MoneroNetworkConfig
    paths: RuntimePaths
    walletDirectory: string
    getProxyStatus: () => ARXProxyStatus
    getDaemonHeight: () => Promise<number>
  }) {
    this.#network = options.network
    this.#paths = options.paths
    this.#walletDirectory = options.walletDirectory
    this.#getProxyStatus = options.getProxyStatus
    this.#getDaemonHeight = options.getDaemonHeight
  }

  get available(): boolean {
    return Boolean(
      this.#client &&
      this.#process &&
      this.#process.exitCode === null
    )
  }

  run<TResult>(operation: (client: MoneroWalletRpcClient) => Promise<TResult>): Promise<TResult> {
    return this.#enqueue(async () => {
      const client = this.#client
      if (!client || !this.#process || this.#process.exitCode !== null) {
        throw new ChainAdapterError(
          'signer_unavailable',
          'The Monero wallet sidecar is not running'
        )
      }
      this.#assertProxy()
      return await operation(client)
    })
  }

  openWallet(input: {
    profileId: string
    accountIndex: number
    seed: Uint8Array
    scanPolicy: PrivacyWalletOpenRequest['scanPolicy']
  }): Promise<{ walletKey: string; address: string }> {
    return this.#enqueue(() => this.#openWallet(input))
  }

  async #openWallet(input: {
    profileId: string
    accountIndex: number
    seed: Uint8Array
    scanPolicy: PrivacyWalletOpenRequest['scanPolicy']
  }): Promise<{ walletKey: string; address: string }> {
    const walletKey = walletFileName(
      input.profileId,
      this.#network.id,
      input.accountIndex
    )
    const seedBinding = deriveCacheBinding(
      input.seed,
      input.profileId,
      this.#network.id,
      input.accountIndex
    )
    if (this.#wallet && !this.available) {
      await this.stop()
    }
    const openWallet = this.#wallet
    if (openWallet) {
      const matchesWallet = openWallet.walletKey === walletKey
      const matchesSeed = timingSafeEqual(openWallet.seedBinding, seedBinding)
      if (matchesWallet && matchesSeed) {
        try {
          this.#assertProxy()
          openWallet.referenceCount += 1
          seedBinding.fill(0)
          return { walletKey, address: openWallet.address }
        } catch (error) {
          if (openWallet.referenceCount > 0) {
            seedBinding.fill(0)
            throw error
          }
          await this.stop()
        }
      } else if (openWallet.referenceCount > 0) {
        seedBinding.fill(0)
        throw new ChainAdapterError(
          matchesWallet ? 'verification_failed' : 'signer_unavailable',
          matchesWallet
            ? 'The Monero wallet lease belongs to another recovery seed'
            : 'Another Monero profile is still using this native wallet process'
        )
      } else {
        await this.stop()
      }
    }

    let retainedBinding = false
    let password = seedBinding.toString('base64url')
    let address: string
    try {
      await this.#start()
      this.#assertProxy()
      const client = this.#client
      if (!client) throw new Error('Monero wallet RPC did not initialize')
      const walletPath = join(this.#walletDirectory, walletKey)
      const [walletCacheExists, walletKeysExist] = await Promise.all([
        pathExists(walletPath),
        pathExists(`${walletPath}.keys`)
      ])
      if (walletCacheExists !== walletKeysExist) {
        throw new ChainAdapterError(
          'verification_failed',
          'The encrypted Monero wallet cache is incomplete'
        )
      }
      if (walletCacheExists) {
        await client.call('open_wallet', {
          filename: walletKey,
          password,
          autosave_current: true
        })
        const result = await client.call<GetAddressResult>('get_address', {
          account_index: 0,
          address_index: []
        })
        address = result.address ?? ''
        if (input.scanPolicy?.kind === 'generated') {
          let repairRestoreHeight: number | undefined
          try {
            repairRestoreHeight = generatedMoneroRestoreHeight(
              await this.#getDaemonHeight(),
              input.scanPolicy.birthday
            )
          } catch {
            // Keep the existing encrypted wallet intact when the daemon cannot
            // currently provide a trustworthy height. A later open retries the
            // repair check instead of mutating files from incomplete state.
          }
          if (repairRestoreHeight !== undefined) {
            const currentWalletHeight = safeInteger(
              (await client.call<GetHeightResult>('get_height')).height,
              'wallet height'
            )
            if (currentWalletHeight < repairRestoreHeight) {
              try {
                await client.call('auto_refresh', { enable: false })
                await client.call<RefreshWalletResult>(
                  'refresh',
                  {},
                  WALLET_REFRESH_TIMEOUT_MS
                )
              } catch {
                // A cache that cannot scan is evaluated by the conservative
                // repair gate below. The encrypted original is retained as a
                // rollback backup before any deterministic rebuild.
              }
            }
            address = await this.#repairGeneratedWalletCacheIfNeeded({
              client,
              walletKey,
              walletPath,
              password,
              seed: input.seed,
              accountIndex: input.accountIndex,
              expectedPrimaryAddress: address,
              restoreHeight: repairRestoreHeight
            })
          }
        }
      } else {
        let restoreHeight = 0
        if (input.scanPolicy?.kind === 'generated') {
          try {
            restoreHeight = generatedMoneroRestoreHeight(
              await this.#getDaemonHeight(),
              input.scanPolicy.birthday
            )
          } catch (error) {
            throw new ChainAdapterError(
              'network_unavailable',
              'Monero wallet creation is waiting for a current daemon height',
              { cause: error }
            )
          }
        }
        let legacySeed = moneroLegacySeedFromBip39Seed(
          input.seed,
          input.accountIndex
        )
        try {
          const restored = await client.call<RestoreWalletResult>(
            'restore_deterministic_wallet',
            {
              restore_height: restoreHeight,
              filename: walletKey,
              seed: legacySeed,
              seed_offset: '',
              password,
              language: 'English',
              autosave_current: true,
              enable_multisig_experimental: false
            },
            WALLET_RESTORE_TIMEOUT_MS
          )
          address = restored.address ?? ''
        } finally {
          legacySeed = ''
        }
      }
      if (!validAddressShape(address)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Monero wallet sidecar returned an invalid primary address'
        )
      }
      await client.call('auto_refresh', {
        enable: true,
        period: SYNC_AUTO_REFRESH_PERIOD_SECONDS
      })
      this.#wallet = { walletKey, address, referenceCount: 1, seedBinding }
      retainedBinding = true
      return { walletKey, address }
    } catch (error) {
      await this.stop()
      throw error
    } finally {
      password = ''
      if (!retainedBinding) seedBinding.fill(0)
    }
  }

  async #repairGeneratedWalletCacheIfNeeded(input: {
    client: MoneroWalletRpcClient
    walletKey: string
    walletPath: string
    password: string
    seed: Uint8Array
    accountIndex: number
    expectedPrimaryAddress: string
    restoreHeight: number
  }): Promise<string> {
    const [height, balance, addresses] = await Promise.all([
      input.client.call<GetHeightResult>('get_height'),
      input.client.call<GetBalanceResult>('get_balance', {
        account_index: 0,
        address_indices: [],
        all_accounts: false,
        strict: true
      }),
      input.client.call<GetAddressResult>('get_address', {
        account_index: 0,
        address_index: []
      })
    ])
    let transferCounts: number[] | undefined
    try {
      const transfers = await input.client.call<GetTransfersResult>('get_transfers', {
        in: true,
        out: true,
        pending: true,
        failed: true,
        pool: true,
        filter_by_height: false,
        min_height: 0,
        max_height: moneroRpcInteger(UINT64_MAX.toString()),
        account_index: 0,
        subaddr_indices: [],
        all_accounts: false
      })
      transferCounts = [
        transfers.in?.length ?? 0,
        transfers.out?.length ?? 0,
        transfers.pending?.length ?? 0,
        transfers.failed?.length ?? 0,
        transfers.pool?.length ?? 0
      ]
    } catch {
      // monero-wallet-rpc can reject get_transfers while a wallet restored from
      // an incorrect height is still materially behind the daemon. The repair
      // remains safe for a generated wallet whose balances are zero and whose
      // deterministic subaddresses are unused: the original encrypted cache
      // is retained as a rollback backup before any replacement is created.
    }
    const walletHeight = safeInteger(height.height, 'wallet height')
    const balanceAtomic = atomic(balance.balance, 'balance')
    const unlockedAtomic = atomic(balance.unlocked_balance, 'unlocked balance')
    if (
      !shouldRepairGeneratedMoneroCache({
        walletHeight,
        restoreHeight: input.restoreHeight,
        balanceAtomic,
        unlockedAtomic,
        subaddresses: addresses.addresses ?? [],
        transferCounts
      })
    ) {
      return input.expectedPrimaryAddress
    }

    if (!validAddressShape(input.expectedPrimaryAddress)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Monero cache repair cannot verify the existing primary address'
      )
    }
    const priorSubaddresses = new Map<number, string>()
    for (const entry of addresses.addresses ?? []) {
      const addressIndex = Number(entry.address_index)
      if (
        !Number.isSafeInteger(addressIndex) ||
        addressIndex < 0 ||
        addressIndex > 10_000 ||
        !validAddressShape(entry.address)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Monero cache repair cannot verify the existing subaddresses'
        )
      }
      priorSubaddresses.set(addressIndex, entry.address)
    }
    priorSubaddresses.set(0, input.expectedPrimaryAddress)
    const highestSubaddress = Math.max(0, ...priorSubaddresses.keys())
    const suffix = `.arx-pre-birthday-repair-${Date.now()}-${randomBytes(6).toString('hex')}`
    const keysPath = `${input.walletPath}.keys`
    const backupWalletPath = `${input.walletPath}${suffix}`
    const backupKeysPath = `${keysPath}${suffix}`
    let cacheMoved = false
    let keysMoved = false
    let replacementStarted = false
    let legacySeed = ''
    try {
      await input.client.call('auto_refresh', { enable: false })
      await input.client.call('close_wallet', { autosave_current: true })
      await rename(input.walletPath, backupWalletPath)
      cacheMoved = true
      await rename(keysPath, backupKeysPath)
      keysMoved = true
      replacementStarted = true

      legacySeed = moneroLegacySeedFromBip39Seed(input.seed, input.accountIndex)
      const restored = await input.client.call<RestoreWalletResult>(
        'restore_deterministic_wallet',
        {
          restore_height: input.restoreHeight,
          filename: input.walletKey,
          seed: legacySeed,
          seed_offset: '',
          password: input.password,
          language: 'English',
          autosave_current: true,
          enable_multisig_experimental: false
        },
        WALLET_RESTORE_TIMEOUT_MS
      )
      const restoredAddress = restored.address ?? ''
      restored.seed = ''
      if (restoredAddress !== input.expectedPrimaryAddress) {
        throw new ChainAdapterError(
          'verification_failed',
          'The rebuilt Monero wallet does not match the existing account'
        )
      }
      if (highestSubaddress > 0) {
        await input.client.call('create_address', {
          account_index: 0,
          count: highestSubaddress,
          label: ''
        })
      }
      const rebuiltAddresses = await input.client.call<GetAddressResult>(
        'get_address',
        { account_index: 0, address_index: [] }
      )
      const rebuiltByIndex = new Map(
        (rebuiltAddresses.addresses ?? []).map((entry) => [
          Number(entry.address_index),
          entry.address ?? ''
        ])
      )
      for (const [addressIndex, expectedAddress] of priorSubaddresses) {
        if (rebuiltByIndex.get(addressIndex) !== expectedAddress) {
          throw new ChainAdapterError(
            'verification_failed',
            'The rebuilt Monero subaddresses do not match the existing account'
          )
        }
      }
      await input.client.call('store')
      return restoredAddress
    } catch (error) {
      try {
        if (replacementStarted) {
          try {
            await input.client.call('close_wallet', { autosave_current: false })
          } catch {
            // A restore failure can leave no wallet open.
          }
          await Promise.all([
            rm(input.walletPath, { force: true }),
            rm(keysPath, { force: true })
          ])
        }
        if (keysMoved) await rename(backupKeysPath, keysPath)
        if (cacheMoved) await rename(backupWalletPath, input.walletPath)
      } catch (rollbackError) {
        throw new ChainAdapterError(
          'signer_unavailable',
          'The Monero cache repair failed and its file rollback did not complete',
          { cause: rollbackError }
        )
      }
      throw new ChainAdapterError(
        'verification_failed',
        'The Monero cache repair failed and the original wallet was restored',
        { cause: error }
      )
    } finally {
      legacySeed = ''
    }
  }

  openForValidation(): Promise<void> {
    return this.#enqueue(async () => {
      await this.#start()
      this.#assertProxy()
    })
  }

  releaseWallet(walletKey: string): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#wallet || this.#wallet.walletKey !== walletKey) return
      this.#wallet.referenceCount -= 1
      if (this.#wallet.referenceCount < 0) {
        this.#wallet.referenceCount = 0
        throw new ChainAdapterError(
          'verification_failed',
          'Monero native wallet lease reference count underflowed'
        )
      }
    })
  }

  async stop(): Promise<void> {
    const child = this.#process
    const client = this.#client
    const hadWallet = this.#wallet !== undefined
    this.#process = undefined
    this.#client = undefined
    this.#proxyBinding = undefined
    this.#wallet?.seedBinding.fill(0)
    this.#wallet = undefined
    if (!child || child.exitCode !== null) return
    if (client && hadWallet) {
      try {
        await client.call('auto_refresh', { enable: false }, RPC_STOP_TIMEOUT_MS)
        await client.call('stop_wallet', {}, RPC_STOP_TIMEOUT_MS)
      } catch {
        // Validation-only runtimes have no open wallet; a wedged daemon request
        // is still bounded by the process fallback below.
      }
    }
    if (await waitForProcessExit(child, hadWallet ? 5_000 : 250)) return
    await terminateMoneroWalletRpcProcessTree(child)
    await waitForProcessExit(child, 3_000)
  }

  async #start(): Promise<void> {
    if (this.#process && this.#client && this.#process.exitCode === null) return
    const status = this.#getProxyStatus()
    if (!status.ready || !status.endpoint) {
      throw new ChainAdapterError(
        'network_blocked',
        'Monero network access is blocked until the SOCKS5 proxy is verified'
      )
    }
    await mkdir(this.#walletDirectory, { recursive: true, mode: 0o700 })
    const port = await reserveLoopbackPort()
    const daemonProtocol = new URL(this.#network.daemonAddress).protocol
    if (daemonProtocol !== 'http:' && daemonProtocol !== 'https:') {
      throw new ChainAdapterError(
        'verification_failed',
        'The pinned Monero daemon uses an unsupported protocol'
      )
    }
    const username = `arx-${randomBytes(12).toString('hex')}`
    const password = randomBytes(32).toString('base64url')
    const launch = createMoneroWalletRpcLaunchConfiguration({
      walletDirectory: this.#walletDirectory,
      port,
      username,
      password,
      daemonAddress: this.#network.daemonAddress,
      proxyEndpoint: status.endpoint,
      caBundle: this.#paths.caBundle
    })
    const child = spawn(this.#paths.executable, launch.args, {
      cwd: this.#walletDirectory,
      windowsHide: true,
      shell: false,
      stdio: 'ignore',
      env: launch.env
    })
    this.#process = child
    this.#proxyBinding = formatProxy(status.endpoint)
    const client = new MoneroWalletRpcClient(port, username, password)
    this.#client = client
    const deadline = Date.now() + RPC_START_TIMEOUT_MS
    let lastError: unknown
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break
      try {
        if (!(await isWindowsLoopbackListenerOwnedBy(port, child.pid ?? 0))) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          continue
        }
      } catch (error) {
        lastError = error
        break
      }
      try {
        const version = await client.call<GetVersionResult>('get_version', {}, 1_000)
        if (!version.version) {
          throw new Error('Monero wallet RPC did not report its protocol version')
        }
        await client.call('auto_refresh', { enable: false }, 1_000)
        return
      } catch (error) {
        lastError = error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    await this.stop()
    throw new ChainAdapterError(
      'signer_unavailable',
      `The pinned Monero wallet sidecar failed to start (${basename(this.#paths.executable)})`,
      { cause: lastError }
    )
  }

  #assertProxy(): void {
    const status = this.#getProxyStatus()
    if (
      !status.ready ||
      !status.endpoint ||
      formatProxy(status.endpoint) !== this.#proxyBinding
    ) {
      throw new ChainAdapterError(
        'network_blocked',
        'Monero network access is blocked because the verified proxy changed'
      )
    }
  }

  /**
   * Destroy a sidecar after a timed-out do-not-relay build. Ending the local
   * HTTP request does not cancel the native RPC method, so keeping that process
   * alive would leave later wallet actions trapped behind discarded work.
   */
  async resetAfterHungRequest(): Promise<void> {
    const child = this.#process
    this.#process = undefined
    this.#client = undefined
    this.#proxyBinding = undefined
    this.#wallet?.seedBinding.fill(0)
    this.#wallet = undefined
    if (!child || child.exitCode !== null) return
    await terminateMoneroWalletRpcProcessTree(child)
    await waitForProcessExit(child, 3_000)
  }

  #enqueue<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const pending = this.#queue.then(operation)
    this.#queue = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }
}

export class MoneroWalletRpcHost implements PrivacyWalletHost {
  readonly chainId = MONERO_CHAIN_ID
  readonly #options: MoneroWalletRpcHostOptions
  readonly #now: () => number
  readonly #sessions = new Map<string, HostSession>()
  readonly #prepared = new Map<string, PreparedRecord>()
  readonly #runtimes = new Map<MoneroNetworkId, MoneroWalletRuntime>()
  readonly #daemonHeightCache = new Map<
    MoneroNetworkId,
    { height: number; expiresAtMs: number }
  >()
  #verified:
    | { manifest: MoneroManifest; paths: RuntimePaths }
    | undefined

  constructor(options: MoneroWalletRpcHostOptions) {
    this.#options = options
    this.#now = options.now ?? Date.now
  }

  async #daemonHeight(network: MoneroNetworkConfig): Promise<number> {
    const cached = this.#daemonHeightCache.get(network.id)
    if (cached && cached.expiresAtMs > this.#now()) return cached.height
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      DAEMON_HEIGHT_TIMEOUT_MS
    )
    timer.unref()
    try {
      const endpoint = new URL('/get_height', network.daemonAddress)
      const response = await this.#options.fetch(endpoint.toString(), {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      })
      if (!response.ok) {
        throw new Error(`Monero daemon height returned HTTP ${response.status}`)
      }
      const decoded = (await response.json()) as DaemonHeightResponse
      if (decoded.status !== undefined && decoded.status !== 'OK') {
        throw new Error('Monero daemon height response was not OK')
      }
      const height =
        typeof decoded.height === 'number'
          ? decoded.height
          : typeof decoded.height === 'string' && /^\d+$/u.test(decoded.height)
            ? Number(decoded.height)
            : Number.NaN
      if (!Number.isSafeInteger(height) || height < 1) {
        throw new Error('Monero daemon returned an invalid height')
      }
      this.#daemonHeightCache.set(network.id, {
        height,
        expiresAtMs: this.#now() + 10_000
      })
      return height
    } finally {
      clearTimeout(timer)
    }
  }

  async handshake(): Promise<PrivacyWalletHandshake> {
    this.#verified ??= await verifyRuntime(
      this.#options.manifestPath,
      this.#options.runtimeDirectory
    )
    return Object.freeze({
      protocolVersion: 1 as const,
      chainId: MONERO_CHAIN_ID,
      engine: this.#verified.manifest.name,
      engineVersion: this.#verified.manifest.version,
      engineCommit: this.#verified.manifest.upstreamCommit,
      hostMode: 'sidecar' as const,
      networkAccess: 'proxy-only' as const,
      supportedNetworks: Object.freeze([...MONERO_NETWORK_IDS])
    })
  }

  async openSession(request: PrivacyWalletOpenRequest): Promise<PrivacyWalletSession> {
    if (
      request.chainId !== MONERO_CHAIN_ID ||
      request.seed.byteLength !== 64 ||
      !Number.isSafeInteger(request.accountIndex) ||
      request.accountIndex < 0 ||
      request.accountIndex > 0x7fff_ffff
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Monero native-session binding is invalid'
      )
    }
    cleanIdentifier(request.networkId, 'Monero network ID')
    cleanIdentifier(request.profileId, 'Monero profile ID')
    const network = getMoneroNetwork(request.networkId)
    const verified = this.#verified ?? (await this.handshake().then(() => this.#verified))
    if (!verified) throw new Error('Monero runtime verification did not complete')
    let runtime = this.#runtimes.get(network.id)
    if (runtime && !runtime.available) {
      this.#evictRuntime(network.id, runtime)
      await runtime.stop().catch(() => undefined)
      runtime = undefined
    }
    if (!runtime) {
      runtime = new MoneroWalletRuntime({
        network,
        paths: verified.paths,
        walletDirectory: join(this.#options.walletDirectory, network.id),
        getProxyStatus: this.#options.getProxyStatus,
        getDaemonHeight: () => this.#daemonHeight(network)
      })
      this.#runtimes.set(network.id, runtime)
    }
    const opened = await runtime.openWallet({
      profileId: request.profileId,
      accountIndex: request.accountIndex,
      seed: request.seed,
      scanPolicy: request.scanPolicy
    })
    const sessionId = `monero:${randomUUID()}`
    this.#sessions.set(sessionId, {
      runtime,
      walletKey: opened.walletKey,
      networkId: network.id,
      synced: false
    })
    return {
      sessionId,
      chainId: MONERO_CHAIN_ID,
      networkId: network.id,
      address: opened.address,
      metadata: {
        recoveryScheme: 'cake-bip39-monero-v1',
        nativeEngine: verified.manifest.name,
        nativeEngineVersion: verified.manifest.version
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId)
    if (!session) return
    this.#sessions.delete(sessionId)
    for (const [key, record] of this.#prepared) {
      if (record.sessionId === sessionId) this.#prepared.delete(key)
    }
    await session.runtime.releaseWallet(session.walletKey)
  }

  async validateAddress(
    networkId: string,
    address: string
  ): Promise<PrivacyWalletAddressValidation> {
    const network = getMoneroNetwork(networkId)
    const candidateRuntime = this.#runtimes.get(network.id)
    const activeRuntime = candidateRuntime?.available
      ? candidateRuntime
      : undefined
    const runtime = activeRuntime ?? (await this.#validationRuntime(network))
    try {
      const result = await runtime.run((client) =>
        client.call<ValidateAddressResult>('validate_address', {
          address,
          any_net_type: true,
          allow_openalias: false
        })
      )
      const valid = result.valid === true && result.nettype === network.nettype
      return {
        valid,
        ...(valid ? { normalizedAddress: address } : {}),
        ...(!valid ? { reason: `Address is not valid on Monero ${network.nettype}` } : {}),
        metadata: {
          integrated: result.integrated === true,
          subaddress: result.subaddress === true,
          nettype: result.nettype ?? ''
        }
      }
    } finally {
      if (!activeRuntime) await runtime.stop()
    }
  }

  async refreshBalance(sessionId: string): Promise<PrivacyWalletBalanceResult> {
    const session = this.#requireSession(sessionId)
    const targetHeight = await this.#daemonHeight(
      getMoneroNetwork(session.networkId)
    ).then(
      (height) => {
        session.targetHeight = height
        return height
      },
      () => undefined
    )
    try {
      const result = await session.runtime.run(async (client) => {
        const [balance, height] = await Promise.all([
          client.call<GetBalanceResult>('get_balance', {
            account_index: 0,
            address_indices: [],
            all_accounts: false,
            strict: true
          }),
          client.call<GetHeightResult>('get_height')
        ])
        await client.call('store')
        const walletHeight = safeInteger(height.height, 'wallet height')
        session.synced =
          targetHeight === undefined ? undefined : walletHeight >= targetHeight
        await client.call('auto_refresh', {
          enable: true,
          period: moneroWalletNeedsSync({ walletHeight, targetHeight })
            ? SYNC_AUTO_REFRESH_PERIOD_SECONDS
            : IDLE_AUTO_REFRESH_PERIOD_SECONDS
        })
        return {
          amountAtomic: atomic(balance.balance, 'balance'),
          unlockedAtomic: atomic(balance.unlocked_balance, 'unlocked balance'),
          observedAt: new Date(this.#now()).toISOString(),
          blockReference: String(walletHeight),
          metadata: {
            blocksToUnlock: atomic(
              balance.blocks_to_unlock ?? '0',
              'unlock blocks'
            ),
            secondsToUnlock: atomic(
              balance.time_to_unlock ?? '0',
              'unlock time'
            ),
            ...(targetHeight === undefined
              ? {}
              : {
                  targetHeight: String(targetHeight),
                  syncing: !session.synced
                })
          }
        } satisfies PrivacyWalletBalanceResult
      })
      session.lastBalance = structuredClone(result)
      return result
    } catch (error) {
      if (!isRpcTimeout(error) || session.targetHeight === undefined) throw error
      session.synced = false
      return {
        amountAtomic: session.lastBalance?.amountAtomic ?? '0',
        unlockedAtomic: session.lastBalance?.unlockedAtomic ?? '0',
        observedAt: new Date(this.#now()).toISOString(),
        ...(session.lastBalance?.blockReference
          ? { blockReference: session.lastBalance.blockReference }
          : {}),
        metadata: {
          ...(session.lastBalance?.metadata ?? {}),
          targetHeight: String(session.targetHeight),
          syncing: true
        }
      }
    }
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
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw new ChainAdapterError('invalid_request', 'Monero history page is invalid')
    }
    try {
      return await session.runtime.run(async (client) => {
        const addresses = await client.call<GetAddressResult>('get_address', {
          account_index: 0,
          address_index: []
        })
        const ownAddresses = new Set<string>()
        if (validAddressShape(addresses.address)) {
          ownAddresses.add(addresses.address)
        }
        for (const entry of addresses.addresses ?? []) {
          if (validAddressShape(entry.address)) ownAddresses.add(entry.address)
        }

        const result = await client.call<GetTransfersResult>('get_transfers', {
          in: true,
          out: true,
          pending: true,
          failed: true,
          pool: true,
          filter_by_height: false,
          min_height: 0,
          max_height: moneroRpcInteger(UINT64_MAX.toString()),
          account_index: 0,
          subaddr_indices: [],
          all_accounts: false
        })
        const entries: Array<{
          entry: TransferEntry
          status: PrivacyWalletHistoryItem['status']
          direction: PrivacyWalletHistoryItem['direction']
        }> = [
          ...(result.in ?? []).map((entry) => ({
            entry,
            status: 'confirmed' as const,
            direction: 'received' as const
          })),
          ...(result.out ?? []).map((entry) => ({
            entry,
            status: 'confirmed' as const,
            direction: 'sent' as const
          })),
          ...(result.pending ?? []).map((entry) => ({
            entry,
            status: 'pending' as const,
            direction: 'sent' as const
          })),
          ...(result.failed ?? []).map((entry) => ({
            entry,
            status: 'failed' as const,
            direction: 'sent' as const
          })),
          ...(result.pool ?? []).map((entry) => ({
            entry,
            status: 'pending' as const,
            direction: 'received' as const
          }))
        ]
        const unique = new Map<string, PrivacyWalletHistoryItem>()
        const statusRank: Record<PrivacyWalletHistoryItem['status'], number> = {
          failed: 0,
          pending: 1,
          confirmed: 2
        }
        const directionRank: Record<PrivacyWalletHistoryItem['direction'], number> = {
          received: 0,
          sent: 1,
          self: 2
        }
        for (const candidate of entries) {
          const transactionId = assertHex(
            candidate.entry.txid,
            32,
            'transaction ID'
          )
          const validDestinations = (candidate.entry.destinations ?? []).filter(
            (destination): destination is TransferDestination & { address: string } =>
              validAddressShape(destination.address)
          )
          const ownDestinations = validDestinations.filter((destination) =>
            ownAddresses.has(destination.address)
          )
          const direction: PrivacyWalletHistoryItem['direction'] =
            candidate.direction === 'sent' && ownDestinations.length > 0
              ? 'self'
              : candidate.direction
          let amountAtomic = atomic(candidate.entry.amount, 'history amount')
          if (direction === 'self' && amountAtomic === '0') {
            let ownedAmount = 0n
            for (const destination of ownDestinations) {
              ownedAmount += BigInt(
                atomic(destination.amount, 'self-transfer destination amount')
              )
              if (ownedAmount > UINT64_MAX) {
                throw new ChainAdapterError(
                  'verification_failed',
                  'Monero wallet RPC returned an overflowing self-transfer amount'
                )
              }
            }
            amountAtomic = ownedAmount.toString()
          }
          const timestampSeconds = safeInteger(
            candidate.entry.timestamp ?? '0',
            'history timestamp'
          )
          const destination = validDestinations[0]?.address
          const item: PrivacyWalletHistoryItem = {
            transactionId,
            status: candidate.status,
            direction,
            amountAtomic,
            ...((direction === 'sent' || direction === 'self') && destination
              ? { counterparty: destination }
              : {}),
            blockReference: atomic(
              candidate.entry.height ?? '0',
              'history height'
            ),
            ...(timestampSeconds > 0
              ? { timestamp: new Date(timestampSeconds * 1_000).toISOString() }
              : {}),
            metadata: {
              feeAtomic: atomic(candidate.entry.fee ?? '0', 'history fee'),
              confirmations: atomic(
                candidate.entry.confirmations ?? '0',
                'history confirmations'
              ),
              locked: candidate.entry.locked === true,
              transferType: candidate.entry.type ?? ''
            }
          }
          const prior = unique.get(transactionId)
          if (
            !prior ||
            statusRank[item.status] > statusRank[prior.status] ||
            (statusRank[item.status] === statusRank[prior.status] &&
              directionRank[item.direction] > directionRank[prior.direction])
          ) {
            unique.set(transactionId, item)
          }
        }
        const sorted = [...unique.values()].sort((left, right) =>
          (right.timestamp ?? '').localeCompare(left.timestamp ?? '')
        )
        const items = sorted.slice(offset, offset + limit)
        const nextOffset = offset + items.length
        const pageComplete = nextOffset >= sorted.length
        return {
          items,
          ...(nextOffset < sorted.length
            ? { nextCursor: String(nextOffset) }
            : {}),
          complete: pageComplete && session.synced !== false,
          observedAt: new Date(this.#now()).toISOString()
        }
      })
    } catch (error) {
      if (!isRpcTimeout(error) || session.synced !== false) throw error
      return {
        items: [],
        complete: false,
        observedAt: new Date(this.#now()).toISOString()
      }
    }
  }

  async getReceiveAddress(
    sessionId: string,
    addressIndex?: number
  ): Promise<{ address: string; metadata?: JsonObject }> {
    const session = this.#requireSession(sessionId)
    if (
      addressIndex !== undefined &&
      (!Number.isSafeInteger(addressIndex) ||
        addressIndex < 0 ||
        addressIndex > 10_000)
    ) {
      throw new ChainAdapterError('invalid_request', 'Monero subaddress index is invalid')
    }
    return await session.runtime.run(async (client) => {
      let addresses = await client.call<GetAddressResult>('get_address', {
        account_index: 0,
        address_index: []
      })
      let selectedIndex = addressIndex
      let selected: string | undefined

      if (selectedIndex === undefined) {
        const current = latestUnusedMoneroSubaddress(addresses.addresses ?? [])
        if (current) {
          selectedIndex = current.addressIndex
          selected = current.address
        } else {
          const highest = highestMoneroSubaddressIndex(addresses.addresses ?? [])
          selectedIndex = highest + 1
          if (selectedIndex > 10_000) {
            throw new ChainAdapterError(
              'unsupported',
              'Monero receive subaddress limit has been reached'
            )
          }
          await client.call('create_address', {
            account_index: 0,
            count: 1,
            label: ''
          })
          await client.call('store')
          addresses = await client.call<GetAddressResult>('get_address', {
            account_index: 0,
            address_index: [selectedIndex]
          })
          selected = addresses.addresses?.find(
            (entry) => Number(entry.address_index) === selectedIndex
          )?.address
        }
      }
      selected ??= addresses.addresses?.find(
        (entry) => Number(entry.address_index) === selectedIndex
      )?.address
      if (!selected && selectedIndex > 0) {
        const highest = highestMoneroSubaddressIndex(addresses.addresses ?? [])
        const missing = selectedIndex - highest
        if (missing > 0) {
          await client.call('create_address', {
            account_index: 0,
            count: missing,
            label: ''
          })
          await client.call('store')
        }
        addresses = await client.call<GetAddressResult>('get_address', {
          account_index: 0,
          address_index: [selectedIndex]
        })
        selected = addresses.addresses?.find(
          (entry) => Number(entry.address_index) === selectedIndex
        )?.address
      }
      selected ??= selectedIndex === 0 ? addresses.address : undefined
      if (!validAddressShape(selected)) {
        throw new ChainAdapterError(
          'verification_failed',
          'Monero wallet RPC did not return the requested receive address'
        )
      }
      return {
        address: selected,
        metadata: { accountIndex: 0, subaddressIndex: selectedIndex }
      }
    })
  }

  async prepareSend(
    sessionId: string,
    request: { to: string; amountAtomic: string; memo?: string }
  ): Promise<PrivacyWalletPreparedResult> {
    if (request.memo) {
      throw new ChainAdapterError(
        'unsupported',
        'Monero payment IDs and free-form memos are not supported'
      )
    }
    const amountAtomic = atomic(request.amountAtomic, 'send amount')
    if (amountAtomic === '0') {
      throw new ChainAdapterError('invalid_amount', 'Monero amount must be positive')
    }
    const session = this.#requireSession(sessionId)
    const validation = await this.#validateWithSession(session, request.to)
    if (!validation.valid) {
      throw new ChainAdapterError('invalid_address', validation.reason ?? 'Invalid Monero address')
    }
    try {
      return await session.runtime.run(async (client) => {
        // Do not let a background scan compete with decoy selection and proof
        // construction. Restore incremental syncing before exposing the preview.
        await client.call('auto_refresh', { enable: false })
        let result: TransferResult
        try {
          result = await client.call<TransferResult>(
            'transfer',
            {
              destinations: [
                { amount: moneroRpcInteger(amountAtomic), address: request.to }
              ],
              account_index: 0,
              subaddr_indices: [],
              subtract_fee_from_outputs: [],
              priority: 0,
              ring_size: 0,
              unlock_time: 0,
              payment_id: '',
              get_tx_key: false,
              do_not_relay: true,
              get_tx_hex: false,
              get_tx_metadata: true
            },
            TRANSFER_BUILD_TIMEOUT_MS
          )
        } finally {
          await client.call('auto_refresh', {
            enable: true,
            period: IDLE_AUTO_REFRESH_PERIOD_SECONDS
          }).catch(() => undefined)
        }
        const transactionId = assertHex(result.tx_hash, 32, 'transaction ID')
        let metadataHex = ''
        let payload: Buffer | undefined
        try {
          const returnedAmount = atomic(result.amount, 'prepared amount')
          const destinationAmount = atomic(
            result.amounts_by_dest?.amounts?.[0] ?? returnedAmount,
            'destination amount'
          )
          if (returnedAmount !== amountAtomic || destinationAmount !== amountAtomic) {
            throw new ChainAdapterError(
              'verification_failed',
              'Monero wallet RPC prepared a different transfer amount'
            )
          }
          const feeAtomic = atomic(result.fee, 'transaction fee')
          metadataHex = assertVariableHex(result.tx_metadata, 'pending metadata')
          payload = Buffer.from(metadataHex, 'hex')
          const payloadHash = sha256(payload)
          const expiresAtMs = this.#now() + PREVIEW_TTL_MS
          this.#prepared.set(`${sessionId}:${payloadHash}`, {
            sessionId,
            transactionId,
            payloadHash,
            to: request.to,
            amountAtomic,
            feeAtomic,
            expiresAtMs,
            state: 'prepared'
          })
          const preparedPayload = payload
          payload = undefined
          return {
            payload: preparedPayload,
            payloadFormat: 'monero-pending-tx-metadata-v1',
            signedFormat: 'monero-pending-tx-metadata-v1',
            transactionId,
            amountAtomic,
            feeAtomic,
            expiresAtMs,
            warnings: Object.freeze([
              'Monero amounts and recipients are private on-chain; the selected remote node remains untrusted.'
            ]),
            metadata: {
              weight: atomic(result.weight ?? '0', 'transaction weight'),
              pendingMetadataHash: payloadHash
            }
          }
        } finally {
          payload?.fill(0)
          result.tx_blob = undefined
          result.tx_metadata = undefined
          metadataHex = ''
        }
      })
    } catch (error) {
      if (!isRpcTimeout(error)) throw error
      session.synced = false
      await session.runtime.resetAfterHungRequest()
      this.#evictRuntime(session.networkId, session.runtime)
      throw new ChainAdapterError(
        'network_unavailable',
        'The Monero node stalled while building the private transaction. ARX reset the native wallet; retry the transaction.',
        {
          chainId: MONERO_CHAIN_ID,
          networkId: session.networkId,
          operation: 'previewSend',
          retryable: true,
          cause: error
        }
      )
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
    this.#requireSession(sessionId)
    const transactionId = assertHex(
      request.expectedTransactionId,
      32,
      'expected transaction ID'
    )
    if (
      request.payloadFormat !== 'monero-pending-tx-metadata-v1' ||
      request.signedFormat !== 'monero-pending-tx-metadata-v1' ||
      request.payload.byteLength === 0 ||
      request.payload.byteLength > MAX_PREPARED_BYTES
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Monero prepared-transaction format is invalid'
      )
    }
    const payloadHash = sha256(request.payload)
    const record = this.#prepared.get(`${sessionId}:${payloadHash}`)
    if (
      !record ||
      record.transactionId !== transactionId ||
      record.expiresAtMs <= this.#now() ||
      record.state !== 'prepared'
    ) {
      throw new ChainAdapterError(
        record?.expiresAtMs !== undefined && record.expiresAtMs <= this.#now()
          ? 'preview_expired'
          : 'verification_failed',
        'Monero prepared transaction is missing, expired, or mismatched'
      )
    }
    record.state = 'finalized'
    return {
      encoded: Uint8Array.from(request.payload),
      format: request.signedFormat,
      transactionId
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
    const network = getMoneroNetwork(session.networkId)
    if (!network.broadcastEnabled) {
      throw new ChainAdapterError(
        'unsupported',
        'Monero mainnet broadcast remains disabled until packaged Windows release verification'
      )
    }
    const transactionId = assertHex(
      request.expectedTransactionId,
      32,
      'expected transaction ID'
    )
    if (
      request.format !== 'monero-pending-tx-metadata-v1' ||
      request.encoded.byteLength === 0 ||
      request.encoded.byteLength > MAX_PREPARED_BYTES
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Monero signed transaction format is invalid'
      )
    }
    const payloadHash = sha256(request.encoded)
    const recordKey = `${sessionId}:${payloadHash}`
    const record = this.#prepared.get(recordKey)
    if (
      !record ||
      record.state !== 'finalized' ||
      record.transactionId !== transactionId ||
      record.expiresAtMs <= this.#now()
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Monero broadcast bytes do not match the finalized preview'
      )
    }
    return await session.runtime.run(async (client) => {
      const encoded = Buffer.from(request.encoded)
      let encodedHex = encoded.toString('hex')
      try {
        const result = await client.call<RelayResult>(
          'relay_tx',
          { hex: encodedHex },
          RELAY_TIMEOUT_MS
        )
        const relayed = assertHex(result.tx_hash, 32, 'relayed transaction ID')
        if (relayed !== transactionId) {
          throw new ChainAdapterError(
            'verification_failed',
            'Monero remote node accepted a different transaction ID'
          )
        }
        this.#prepared.delete(recordKey)
        let cacheStored = true
        try {
          await client.call('store')
        } catch {
          // Relay acceptance is terminal. A later local-cache write failure must
          // not turn a successfully broadcast transaction into a retryable error.
          cacheStored = false
        }
        return {
          transactionId,
          acceptedAt: new Date(this.#now()).toISOString(),
          metadata: { daemon: 'untrusted-proxy-only', cacheStored }
        }
      } finally {
        encoded.fill(0)
        encodedHex = ''
      }
    })
  }

  async dispose(): Promise<void> {
    this.#sessions.clear()
    this.#prepared.clear()
    await Promise.allSettled([...this.#runtimes.values()].map((runtime) => runtime.stop()))
    this.#runtimes.clear()
    this.#daemonHeightCache.clear()
  }

  #evictRuntime(
    networkId: MoneroNetworkId,
    runtime: MoneroWalletRuntime
  ): void {
    if (this.#runtimes.get(networkId) === runtime) {
      this.#runtimes.delete(networkId)
    }
    const removedSessions = new Set<string>()
    for (const [sessionId, session] of this.#sessions.entries()) {
      if (session.runtime === runtime) {
        this.#sessions.delete(sessionId)
        removedSessions.add(sessionId)
      }
    }
    for (const [recordKey, record] of this.#prepared.entries()) {
      if (removedSessions.has(record.sessionId)) {
        this.#prepared.delete(recordKey)
      }
    }
  }

  #requireSession(sessionId: string): HostSession {
    const session = this.#sessions.get(sessionId)
    if (!session) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Monero native wallet session is missing or locked'
      )
    }
    if (!session.runtime.available) {
      this.#evictRuntime(session.networkId, session.runtime)
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Monero wallet sidecar is not running'
      )
    }
    return session
  }

  async #validateWithSession(
    session: HostSession,
    address: string
  ): Promise<PrivacyWalletAddressValidation> {
    const network = getMoneroNetwork(session.networkId)
    return await session.runtime.run(async (client) => {
      const result = await client.call<ValidateAddressResult>('validate_address', {
        address,
        any_net_type: false,
        allow_openalias: false
      })
      const valid = result.valid === true && result.nettype === network.nettype
      return {
        valid,
        ...(valid ? { normalizedAddress: address } : {}),
        ...(!valid ? { reason: `Address is not valid on Monero ${network.nettype}` } : {}),
        metadata: {
          integrated: result.integrated === true,
          subaddress: result.subaddress === true,
          nettype: result.nettype ?? ''
        }
      }
    })
  }

  async #validationRuntime(
    network: MoneroNetworkConfig
  ): Promise<MoneroWalletRuntime> {
    const verified = this.#verified ?? (await this.handshake().then(() => this.#verified))
    if (!verified) throw new Error('Monero runtime verification did not complete')
    const runtime = new MoneroWalletRuntime({
      network,
      paths: verified.paths,
      walletDirectory: join(this.#options.walletDirectory, 'validation', network.id),
      getProxyStatus: this.#options.getProxyStatus,
      getDaemonHeight: () => this.#daemonHeight(network)
    })
    // Validation without an open wallet is supported with any_net_type=true.
    await runtime.openForValidation()
    return runtime
  }
}
