import { Agent, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { type Duplex } from 'node:stream'
import {
  connect as connectTLS,
  type ConnectionOptions,
  type TLSSocket
} from 'node:tls'
import { pathToFileURL } from 'node:url'

import type { ARXProxyEndpoint } from '../../shared/proxy'
import {
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  RAILGUN_WAKU_DIRECT_PEERS,
  type RailgunBroadcasterQuote
} from './railgunProtocol'

const WAKU_TLS_TIMEOUT_MS = 30_000
const WAKU_TLS_HANDSHAKE_TIMEOUT_MS = 20_000
export const RAILGUN_BROADCASTER_READY_TIMEOUT_MS = 60_000
export const RAILGUN_BROADCASTER_TOKEN_READY_TIMEOUT_MS = 15_000
const RAILGUN_BROADCASTER_READY_POLL_MS = 250

/**
 * WETH and Ethereum use the same 18-decimal unit. A nominal 1:1 quote covers
 * the reviewed buffered gas exactly, but a live broadcaster can refresh its
 * gas price during proof generation and reject that now-underfunded payload.
 * Require ten percent economic headroom before review while retaining the
 * official client's candidate discovery and fee calculation. Raising this
 * admission floor further can exclude every live WETH broadcaster and force a
 * USDT-fee fallback even when the private WETH balance is sufficient.
 */
export const RAILGUN_WETH_MINIMUM_BROADCASTER_FEE_PER_UNIT_GAS =
  1_100_000_000_000_000_000n
export const RAILGUN_BROADCASTER_SELECTION_MINIMUM_TTL_MS = 40_000
export const RAILGUN_BROADCASTER_SEND_MINIMUM_TTL_MS = 5_000
const RAILGUN_BROADCASTER_FEE_RATIO_SCALE = 10_000n
const RAILGUN_USDT_MINIMUM_AUTHORIZED_FEE_RATIO_BASIS_POINTS = 10_000n
const RAILGUN_WETH_MINIMUM_AUTHORIZED_FEE_RATIO_BASIS_POINTS = 11_000n

export interface RailgunWakuBroadcasterCandidate {
  readonly railgunAddress: string
  readonly tokenAddress: string
  readonly tokenFee: {
    readonly feePerUnitGas: string
    readonly expiration: number
    readonly feesID: string
    readonly availableWallets: number
    readonly relayAdapt: string
    readonly reliability: number
  }
}

export function selectRailgunBroadcasterForFeeToken(
  candidates: readonly RailgunWakuBroadcasterCandidate[] | undefined,
  feeTokenAddress: string,
  authorizedFeePerUnitGas?: bigint
): RailgunWakuBroadcasterCandidate | undefined {
  const expectedToken = feeTokenAddress.toLowerCase()
  const fixedMinimumFeePerUnitGas =
    expectedToken === RAILGUN_ETHEREUM_WETH_ADDRESS.toLowerCase()
      ? RAILGUN_WETH_MINIMUM_BROADCASTER_FEE_PER_UNIT_GAS
      : 1n
  const authorizedRatioBasisPoints =
    expectedToken === RAILGUN_ETHEREUM_WETH_ADDRESS.toLowerCase()
      ? RAILGUN_WETH_MINIMUM_AUTHORIZED_FEE_RATIO_BASIS_POINTS
      : RAILGUN_USDT_MINIMUM_AUTHORIZED_FEE_RATIO_BASIS_POINTS
  const authorizedMinimumFeePerUnitGas =
    authorizedFeePerUnitGas && authorizedFeePerUnitGas > 0n
      ? (
          authorizedFeePerUnitGas * authorizedRatioBasisPoints +
          RAILGUN_BROADCASTER_FEE_RATIO_SCALE -
          1n
        ) / RAILGUN_BROADCASTER_FEE_RATIO_SCALE
      : 1n
  const minimumFeePerUnitGas =
    fixedMinimumFeePerUnitGas > authorizedMinimumFeePerUnitGas
      ? fixedMinimumFeePerUnitGas
      : authorizedMinimumFeePerUnitGas
  const viable = (candidates ?? []).flatMap((candidate) => {
    let feePerUnitGas: bigint
    try {
      feePerUnitGas = BigInt(candidate.tokenFee.feePerUnitGas)
    } catch {
      return []
    }
    if (
      candidate.tokenAddress.toLowerCase() !== expectedToken ||
      feePerUnitGas < minimumFeePerUnitGas ||
      !Number.isFinite(candidate.tokenFee.reliability) ||
      candidate.tokenFee.reliability < 0 ||
      !Number.isFinite(candidate.tokenFee.availableWallets) ||
      candidate.tokenFee.availableWallets <= 0
    ) {
      return []
    }
    return [{ candidate, feePerUnitGas }]
  })
  viable.sort((left, right) => {
    if (left.feePerUnitGas < right.feePerUnitGas) return -1
    if (left.feePerUnitGas > right.feePerUnitGas) return 1
    return right.candidate.tokenFee.reliability -
      left.candidate.tokenFee.reliability
  })
  return viable[0]?.candidate
}

/**
 * A RAILGUN proof binds the broadcaster address and exact fee payment, but it
 * does not bind the broadcaster's short-lived fee-cache identifier. The
 * official broadcaster reference rotates that identifier every fee broadcast
 * and keeps it for only five minutes. After a slow first proof, reuse only a
 * newer quote from the same broadcaster whose required unit fee is no higher
 * than the amount already proved. This preserves every reviewed economic term
 * while avoiding expiry between proof completion and submission.
 */
export function selectCompatibleRailgunBroadcasterRefresh(
  candidates: readonly RailgunWakuBroadcasterCandidate[] | undefined,
  reviewed: RailgunBroadcasterQuote,
  now = Date.now()
): RailgunWakuBroadcasterCandidate | undefined {
  const reviewedFeePerUnitGas = BigInt(reviewed.feePerUnitGas)
  const expectedAddress = reviewed.railgunAddress.toLowerCase()
  const expectedToken = reviewed.tokenAddress.toLowerCase()
  const expectedRelayAdapt = reviewed.relayAdapt.toLowerCase()
  const viable = (candidates ?? []).flatMap((candidate) => {
    let feePerUnitGas: bigint
    try {
      feePerUnitGas = BigInt(candidate.tokenFee.feePerUnitGas)
    } catch {
      return []
    }
    if (
      candidate.railgunAddress.toLowerCase() !== expectedAddress ||
      candidate.tokenAddress.toLowerCase() !== expectedToken ||
      feePerUnitGas <= 0n ||
      feePerUnitGas > reviewedFeePerUnitGas ||
      !/^[a-zA-Z0-9:_-]{1,160}$/u.test(candidate.tokenFee.feesID) ||
      !Number.isFinite(candidate.tokenFee.expiration) ||
      candidate.tokenFee.expiration <
        now + RAILGUN_BROADCASTER_SEND_MINIMUM_TTL_MS ||
      !Number.isFinite(candidate.tokenFee.availableWallets) ||
      candidate.tokenFee.availableWallets <= 0 ||
      !Number.isFinite(candidate.tokenFee.reliability) ||
      candidate.tokenFee.reliability < 0 ||
      (reviewed.useRelayAdapt &&
        (candidate.tokenFee.relayAdapt.toLowerCase() !== expectedRelayAdapt ||
          candidate.tokenFee.relayAdapt.toLowerCase() !==
            RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS.toLowerCase()))
    ) {
      return []
    }
    return [{ candidate, feePerUnitGas }]
  })
  viable.sort((left, right) => {
    if (
      left.candidate.tokenFee.expiration !==
      right.candidate.tokenFee.expiration
    ) {
      return (
        right.candidate.tokenFee.expiration -
        left.candidate.tokenFee.expiration
      )
    }
    if (left.feePerUnitGas > right.feePerUnitGas) return -1
    if (left.feePerUnitGas < right.feePerUnitGas) return 1
    return right.candidate.tokenFee.reliability -
      left.candidate.tokenFee.reliability
  })
  return viable[0]?.candidate
}

export function safeRailgunWakuDiagnostic(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error)
  return (
    value
      .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
      .replaceAll(/\b(?:\d{1,3}\.){3}\d{1,3}:\d+\b/gu, '[endpoint]')
      .replaceAll(/[A-Za-z]:\\[^\r\n]+/gu, '[path]')
      .replaceAll(/\s+/gu, ' ')
      .trim()
      .slice(0, 200) || 'RAILGUN Waku connection failed'
  )
}

export async function waitForRailgunBroadcasterStatus(
  readStatus: () => string | undefined,
  connectedStatus: string,
  options: {
    readonly timeoutMs?: number
    readonly pollIntervalMs?: number
    readonly now?: () => number
    readonly sleep?: (milliseconds: number) => Promise<void>
    readonly continueWhile?: (status: string | undefined) => boolean
  } = {}
): Promise<string | undefined> {
  const timeoutMs =
    options.timeoutMs ?? RAILGUN_BROADCASTER_READY_TIMEOUT_MS
  const pollIntervalMs =
    options.pollIntervalMs ?? RAILGUN_BROADCASTER_READY_POLL_MS
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
  const continueWhile = options.continueWhile ?? (() => true)
  const startedAt = now()
  let current = readStatus()
  while (
    current !== connectedStatus &&
    continueWhile(current) &&
    now() - startedAt < timeoutMs
  ) {
    await sleep(pollIntervalMs)
    current = readStatus()
  }
  return current
}

/**
 * Global Waku `Connected` means at least one fee announcement is usable; it
 * does not guarantee that the requested fee token has arrived. Poll the
 * official client's token-specific cache for one short bounded window.
 */
export async function waitForRailgunBroadcasterSelection<T>(
  readSelection: () => T | undefined,
  options: {
    readonly timeoutMs?: number
    readonly pollIntervalMs?: number
    readonly now?: () => number
    readonly sleep?: (milliseconds: number) => Promise<void>
    readonly continueWhile?: () => boolean
  } = {}
): Promise<T | undefined> {
  const timeoutMs =
    options.timeoutMs ?? RAILGUN_BROADCASTER_TOKEN_READY_TIMEOUT_MS
  const pollIntervalMs =
    options.pollIntervalMs ?? RAILGUN_BROADCASTER_READY_POLL_MS
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
  const continueWhile = options.continueWhile ?? (() => true)
  const startedAt = now()
  let current = readSelection()
  while (
    current === undefined &&
    continueWhile() &&
    now() - startedAt < timeoutMs
  ) {
    await sleep(pollIntervalMs)
    current = readSelection()
  }
  return current
}

export const RAILGUN_WAKU_ALLOWED_DESTINATIONS = Object.freeze(
  RAILGUN_WAKU_DIRECT_PEERS.map((peer) => {
    const match = /^\/dns4\/([^/]+)\/tcp\/(\d+)\/wss\/p2p\/[^/]+$/u.exec(
      peer
    )
    if (!match) throw new Error('Pinned RAILGUN Waku peer is invalid')
    return Object.freeze({ host: match[1].toLowerCase(), port: Number(match[2]) })
  })
)

interface SocksConnectionOptions {
  readonly command: 'connect'
  readonly proxy: {
    readonly host: string
    readonly port: number
    readonly type: 5
  }
  readonly destination: {
    readonly host: string
    readonly port: number
  }
  readonly timeout: number
  readonly set_tcp_nodelay: true
}

interface SocksConnectionResult {
  readonly socket: Duplex
}

interface SocksConnector {
  createConnection(
    options: SocksConnectionOptions
  ): Promise<SocksConnectionResult>
}

type TLSConnector = (
  options: ConnectionOptions & { readonly socket: Duplex }
) => TLSSocket

function cleanWakuError(error: unknown): Error {
  return new Error(safeRailgunWakuDiagnostic(error))
}

function validateProxyEndpoint(endpoint: ARXProxyEndpoint): void {
  if (
    endpoint.protocol !== 'socks5' ||
    isIP(endpoint.host) === 0 ||
    !Number.isSafeInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65_535
  ) {
    throw new Error('RAILGUN Waku requires a verified numeric SOCKS5 endpoint')
  }
}

function destination(options: RequestOptions): { host: string; port: number } {
  const host = String(options.servername ?? options.hostname ?? options.host ?? '')
    .replace(/^\[|\]$/gu, '')
    .toLowerCase()
  const port = Number(options.port ?? 443)
  const admitted = RAILGUN_WAKU_ALLOWED_DESTINATIONS.some(
    (candidate) => candidate.host === host && candidate.port === port
  )
  if (!admitted) {
    throw new Error('RAILGUN Waku attempted an unapproved peer connection')
  }
  return { host, port }
}

export class RailgunSocksHttpsAgent extends Agent {
  readonly #endpoint: ARXProxyEndpoint
  readonly #socks: SocksConnector
  readonly #connectTLS: TLSConnector
  readonly #tlsHandshakeTimeoutMs: number

  constructor(
    endpoint: ARXProxyEndpoint,
    socks: SocksConnector,
    tlsConnector: TLSConnector = connectTLS,
    tlsHandshakeTimeoutMs = WAKU_TLS_HANDSHAKE_TIMEOUT_MS
  ) {
    validateProxyEndpoint(endpoint)
    super({
      keepAlive: true,
      maxSockets: 5,
      maxFreeSockets: 2,
      scheduling: 'fifo',
      timeout: WAKU_TLS_TIMEOUT_MS,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2'
    })
    this.#endpoint = structuredClone(endpoint)
    this.#socks = socks
    this.#connectTLS = tlsConnector
    this.#tlsHandshakeTimeoutMs = tlsHandshakeTimeoutMs
  }

  override createConnection(
    options: RequestOptions,
    callback?: (error: Error | null, stream: Duplex) => void
  ): Duplex | null | undefined {
    if (!callback) {
      throw new Error('RAILGUN Waku proxy connections require async callbacks')
    }
    let target: { host: string; port: number }
    try {
      target = destination(options)
    } catch (error) {
      queueMicrotask(() => callback(cleanWakuError(error), undefined as never))
      return undefined
    }

    let completed = false
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (error: Error | null, socket?: Duplex): void => {
      if (completed) return
      completed = true
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
      }
      if (error || !socket) {
        callback(
          cleanWakuError(error ?? new Error('RAILGUN Waku TLS socket is missing')),
          undefined as never
        )
        return
      }
      callback(null, socket)
    }

    void this.#socks
      .createConnection({
        command: 'connect',
        proxy: {
          host: this.#endpoint.host,
          port: this.#endpoint.port,
          type: 5
        },
        destination: target,
        timeout: WAKU_TLS_TIMEOUT_MS,
        set_tcp_nodelay: true
      })
      .then(({ socket }) => {
        let secureSocket: TLSSocket
        try {
          secureSocket = this.#connectTLS({
            socket,
            servername: target.host,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2'
          })
        } catch (error) {
          socket.destroy()
          finish(cleanWakuError(error))
          return
        }
        const cleanup = (): void => {
          secureSocket.removeListener('secureConnect', onSecureConnect)
          secureSocket.removeListener('error', onError)
          secureSocket.removeListener('close', onClose)
        }
        const onSecureConnect = (): void => {
          cleanup()
          finish(null, secureSocket)
        }
        const onError = (error: Error): void => {
          cleanup()
          secureSocket.destroy()
          finish(error)
        }
        const onClose = (): void => {
          cleanup()
          finish(
            new Error('RAILGUN Waku TLS socket closed before handshake completed')
          )
        }
        handshakeTimer = setTimeout(() => {
          cleanup()
          secureSocket.destroy()
          finish(new Error('RAILGUN Waku TLS handshake timed out'))
        }, this.#tlsHandshakeTimeoutMs)
        secureSocket.once('secureConnect', onSecureConnect)
        secureSocket.once('error', onError)
        secureSocket.once('close', onClose)
      })
      .catch((error) => finish(cleanWakuError(error)))
    return undefined
  }
}

interface WakuCoreClass {
  getDefaultPeers(): readonly string[]
  getBaseLibp2pOptions(): unknown
  getEnrTrees(): unknown
  createDnsPeerDiscovery(...args: unknown[]): unknown
  createPeerExchangeDiscovery(...args: unknown[]): unknown
}

interface BroadcasterConfigClass {
  useDNSDiscovery: boolean
  customDNS: unknown
  additionalDirectPeers: string[]
  storePeers: string[]
  configurePeerConnections(options: unknown): void
  shouldUseDefaultBootstrap(): boolean
}

interface WebSocketsModule {
  webSockets(options: {
    websocket: {
      agent: Agent
      rejectUnauthorized: true
    }
  }): unknown
}

function runtimeModuleURL(runtimeDirectory: string, ...segments: string[]): string {
  return pathToFileURL(join(runtimeDirectory, 'node_modules', ...segments)).href
}

export interface RailgunWakuProxyConfiguration {
  readonly agent: RailgunSocksHttpsAgent
  readonly directPeers: readonly string[]
  readonly dnsDiscovery: false
  readonly peerExchange: false
  readonly defaultBootstrap: false
  readonly rawTcpTransport: false
}

export async function configureRailgunWakuProxy(
  runtimeDirectory: string,
  runtimeRequire: NodeRequire,
  proxyEndpoint: ARXProxyEndpoint
): Promise<RailgunWakuProxyConfiguration> {
  const socks = runtimeRequire('socks') as { SocksClient: SocksConnector }
  const [webSocketsModule, coreModule, configModule] = await Promise.all([
    import(
      runtimeModuleURL(
        runtimeDirectory,
        '@libp2p',
        'websockets',
        'dist',
        'src',
        'index.js'
      )
    ) as Promise<WebSocketsModule>,
    import(
      runtimeModuleURL(
        runtimeDirectory,
        '@railgun-community',
        'waku-broadcaster-client-node',
        'dist',
        'waku',
        'waku-broadcaster-waku-core.js'
      )
    ) as Promise<{ WakuBroadcasterWakuCore: WakuCoreClass }>,
    import(
      runtimeModuleURL(
        runtimeDirectory,
        '@railgun-community',
        'waku-broadcaster-client-node',
        'dist',
        'models',
        'broadcaster-config.js'
      )
    ) as Promise<{ BroadcasterConfig: BroadcasterConfigClass }>
  ])
  const agent = new RailgunSocksHttpsAgent(proxyEndpoint, socks.SocksClient)
  const directPeers = [...RAILGUN_WAKU_DIRECT_PEERS]
  const { WakuBroadcasterWakuCore: core } = coreModule
  const { BroadcasterConfig: config } = configModule

  core.getDefaultPeers = () => [...directPeers]
  core.getBaseLibp2pOptions = () => ({
    hideWebSocketInfo: true,
    transports: [
      webSocketsModule.webSockets({
        websocket: { agent, rejectUnauthorized: true }
      })
    ]
  })
  core.getEnrTrees = () => []
  core.createDnsPeerDiscovery = () => {
    throw new Error('RAILGUN Waku DNS discovery is disabled by ARX')
  }
  core.createPeerExchangeDiscovery = () => {
    throw new Error('RAILGUN Waku peer exchange is disabled by ARX')
  }

  config.configurePeerConnections = () => {
    config.useDNSDiscovery = false
    config.customDNS = undefined
    config.additionalDirectPeers = [...directPeers]
    config.storePeers = [...directPeers]
  }
  config.shouldUseDefaultBootstrap = () => false
  config.configurePeerConnections({})

  return Object.freeze({
    agent,
    directPeers: Object.freeze(directPeers),
    dnsDiscovery: false,
    peerExchange: false,
    defaultBootstrap: false,
    rawTcpTransport: false
  })
}
