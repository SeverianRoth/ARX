import { mkdir, readFile, rm } from 'node:fs/promises'
import { isIP } from 'node:net'
import { dirname } from 'node:path'
import { connect, type TLSSocket } from 'node:tls'

import type { Session } from 'electron'
import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'
import { SocksClient } from 'socks'
import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

import type {
  ARXConfiguredProxy,
  ARXProxyConfiguration,
  ARXProxyEndpoint,
  ARXProxyStatus,
  ARXSystemNetworkMode
} from '../../shared/proxy'
import {
  DEFAULT_NETWORK_FETCH_TIMEOUT_MS,
  MAX_EXPLICIT_NETWORK_RESPONSE_BYTES,
  type NetworkFetchInit,
  type NetworkTransport
} from './transport'

const PROXY_CHECK_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
const PROXY_CHECK_TIMEOUT_MS = 12_000
const TLS_CONNECT_TIMEOUT_MS = 18_000
const FAIL_CLOSED_PROXY = 'socks5://127.0.0.1:9'
export const DEFAULT_MAX_NETWORK_RESPONSE_BYTES = 32 * 1024 * 1024

const hostnameLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu

function isValidProxyHost(value: string): boolean {
  if (isIP(value) !== 0 || value.toLowerCase() === 'localhost') return true
  return (
    value.length <= 253 &&
    value.includes('.') &&
    value.split('.').every((label) => hostnameLabel.test(label))
  )
}

const proxyRouteSchema = z
  .object({
    protocol: z.enum(['http', 'https', 'socks4a', 'socks5']),
    host: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .refine(
        isValidProxyHost,
        'Enter a valid proxy hostname, IPv4 address, or IPv6 address'
      ),
    port: z.number().int().min(1).max(65_535)
  })
  .strict()

const proxyConfigurationSchema = proxyRouteSchema
  .extend({
    username: z.string().min(1).max(256).optional(),
    password: z.string().max(1_024).optional(),
    reuseSavedCredentials: z.boolean().optional()
  })
  .strict()
  .superRefine((configuration, context) => {
    if (configuration.password !== undefined && !configuration.username) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['username'],
        message: 'Enter the proxy username before its password'
      })
    }
    if (
      configuration.reuseSavedCredentials &&
      (configuration.username !== undefined || configuration.password !== undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reuseSavedCredentials'],
        message: 'Saved and replacement proxy credentials cannot be used together'
      })
    }
    if (configuration.protocol === 'socks4a' && configuration.password) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['password'],
        message: 'SOCKS4a supports a user ID but not password authentication'
      })
    }
  })

const credentialsSchema = z
  .object({
    username: z.string().min(1).max(256),
    password: z.string().max(1_024).optional()
  })
  .strict()

const persistedProxySchema = proxyRouteSchema
  .extend({
    protectedCredentials: z.string().min(1).max(16_384).optional()
  })
  .strict()

const persistedPolicySchema = z
  .object({
    version: z.literal(2),
    mode: z.enum(['proxy', 'vpn', 'direct']),
    proxy: persistedProxySchema.optional(),
    selectedAt: z.string().datetime(),
    verifiedAt: z.string().datetime().optional(),
    exitIp: z.string().refine((value) => isIP(value) !== 0).optional()
  })
  .strict()
  .superRefine((policy, context) => {
    if (policy.mode === 'proxy' && !policy.proxy) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proxy'],
        message: 'A proxy policy requires an upstream proxy'
      })
    }
    if (policy.mode !== 'proxy' && policy.proxy) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proxy'],
        message: 'A system-network policy cannot contain a proxy'
      })
    }
  })

const legacyProxySchema = z
  .object({
    version: z.literal(1),
    endpoint: z
      .object({
        protocol: z.literal('socks5'),
        host: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .refine((value) => isIP(value) !== 0),
        port: z.number().int().min(1).max(65_535)
      })
      .strict(),
    verifiedAt: z.string().datetime(),
    exitIp: z.string().refine((value) => isIP(value) !== 0).optional()
  })
  .strict()

type PersistedPolicy = z.infer<typeof persistedPolicySchema>
type PersistedProxy = z.infer<typeof persistedProxySchema>
type ProxyCredentials = z.infer<typeof credentialsSchema>

export interface ProxySecretProtector {
  protect(value: string): Promise<string>
  unprotect(value: string): Promise<string>
}

export interface ProxyGateway {
  start(upstream?: {
    readonly protocol: ARXProxyConfiguration['protocol']
    readonly host: string
    readonly port: number
    readonly username?: string
    readonly password?: string
  }): Promise<ARXProxyEndpoint>
  stop(): Promise<void>
  onUnexpectedExit?(listener: () => void): () => void
}

interface ProxyServiceOptions {
  readonly gateway: ProxyGateway
  readonly secretProtector: ProxySecretProtector
  readonly maxResponseBytes?: number
}

type ProxySession = Pick<
  Session,
  'setProxy' | 'closeAllConnections' | 'resolveProxy' | 'fetch'
>

function isFileMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  )
}

function formatProxyHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host
}

function cleanProxyError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
      .replaceAll(/(?:https?|socks4a?|socks5h?):\/\/\S+/giu, '[endpoint]')
      .replaceAll(/\s+/gu, ' ')
      .trim()
      .slice(0, 240)
  }
  return 'Connection setup failed'
}

function parseExitIp(trace: string): string | undefined {
  const value = trace
    .split(/\r?\n/gu)
    .find((line) => line.startsWith('ip='))
    ?.slice(3)
    .trim()
  return value && isIP(value) !== 0 ? value : undefined
}

function copyResponseMetadata(source: Response, target: Response): void {
  Object.defineProperties(target, {
    url: { configurable: true, value: source.url },
    redirected: { configurable: true, value: source.redirected },
    type: { configurable: true, value: source.type }
  })
}

/** Bound decompressed streaming bodies before any caller can buffer them. */
export function limitNetworkResponse(
  response: Response,
  maxBytes = DEFAULT_MAX_NETWORK_RESPONSE_BYTES
): Response {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('The ARX network response limit is invalid')
  }
  const declaredLength = response.headers.get('content-length')
  if (
    declaredLength !== null &&
    /^\d+$/u.test(declaredLength) &&
    BigInt(declaredLength) > BigInt(maxBytes)
  ) {
    void response.body?.cancel()
    throw new Error('Network response exceeded the ARX byte limit')
  }
  if (!response.body) return response

  const reader = response.body.getReader()
  let received = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          controller.close()
          return
        }
        received += next.value.byteLength
        if (received > maxBytes) {
          await reader.cancel()
          controller.error(
            new Error('Network response exceeded the ARX byte limit')
          )
          return
        }
        controller.enqueue(next.value)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel(reason) {
      await reader.cancel(reason)
    }
  })
  const bounded = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
  copyResponseMetadata(response, bounded)
  return bounded
}

function sameProxyRoute(
  left: Pick<PersistedProxy, 'protocol' | 'host' | 'port'>,
  right: Pick<PersistedProxy, 'protocol' | 'host' | 'port'>
): boolean {
  return (
    left.protocol === right.protocol &&
    left.host.toLowerCase() === right.host.toLowerCase() &&
    left.port === right.port
  )
}

function publicProxy(proxy: PersistedProxy): ARXConfiguredProxy {
  return {
    protocol: proxy.protocol,
    host: proxy.host,
    port: proxy.port,
    hasAuthentication: proxy.protectedCredentials !== undefined
  }
}

function migrateLegacyPolicy(value: unknown): {
  policy: PersistedPolicy
  migrated: boolean
} {
  const version =
    typeof value === 'object' && value !== null && 'version' in value
      ? value.version
      : undefined
  if (version === 1) {
    const legacy = legacyProxySchema.parse(value)
    return {
      policy: persistedPolicySchema.parse({
        version: 2,
        mode: 'proxy',
        proxy: legacy.endpoint,
        selectedAt: legacy.verifiedAt,
        verifiedAt: legacy.verifiedAt,
        exitIp: legacy.exitIp
      }),
      migrated: true
    }
  }
  return {
    policy: persistedPolicySchema.parse(value),
    migrated: false
  }
}

export function parseProxyConfiguration(value: unknown): ARXProxyConfiguration {
  return proxyConfigurationSchema.parse(value)
}

export function parseSystemNetworkMode(value: unknown): ARXSystemNetworkMode {
  return z.enum(['vpn', 'direct']).parse(value)
}

export class ProxyService implements NetworkTransport {
  readonly #session: ProxySession
  readonly #filePath: string
  readonly #gateway: ProxyGateway
  readonly #secretProtector: ProxySecretProtector
  readonly #maxResponseBytes: number
  #persisted: PersistedPolicy | null = null
  #activeEndpoint: ARXProxyEndpoint | null = null
  #ready = false
  #error: string | undefined
  #mutationQueue: Promise<void> = Promise.resolve()
  readonly #routeListeners = new Set<(status: ARXProxyStatus) => void>()
  #unsubscribeGatewayExit: (() => void) | null = null

  constructor(
    session: ProxySession,
    filePath: string,
    options: ProxyServiceOptions
  ) {
    this.#session = session
    this.#filePath = filePath
    this.#gateway = options.gateway
    this.#secretProtector = options.secretProtector
    this.#maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MAX_NETWORK_RESPONSE_BYTES
    if (
      !Number.isSafeInteger(this.#maxResponseBytes) ||
      this.#maxResponseBytes < 1 ||
      this.#maxResponseBytes > DEFAULT_MAX_NETWORK_RESPONSE_BYTES
    ) {
      throw new Error('The ARX network response limit is invalid')
    }
    this.#unsubscribeGatewayExit =
      this.#gateway.onUnexpectedExit?.(() => {
        this.#ready = false
        this.#activeEndpoint = null
        this.#error =
          'The local ARX proxy gateway exited unexpectedly. Reconnect in Network settings.'
        void this.#applyFailClosed().catch(() => undefined)
        this.#notifyRouteChanged()
      }) ?? null
  }

  onRouteChange(listener: (status: ARXProxyStatus) => void): () => void {
    this.#routeListeners.add(listener)
    return () => {
      this.#routeListeners.delete(listener)
    }
  }

  #notifyRouteChanged(): void {
    const status = this.getStatus()
    for (const listener of this.#routeListeners) {
      try {
        listener(status)
      } catch {
        // Route change listener errors must not break proxy transitions.
      }
    }
  }

  async initialize(): Promise<void> {
    await this.#applyFailClosed()

    try {
      const serialized = await readFile(this.#filePath, 'utf8')
      const parsed = migrateLegacyPolicy(JSON.parse(serialized))
      await this.#activateRoute(parsed.policy)
      await this.#assertElectronRoute()
      this.#persisted = parsed.policy
      this.#ready = true
      this.#error = undefined
      if (parsed.migrated) await this.#write(parsed.policy)
      this.#notifyRouteChanged()
    } catch (error) {
      await this.#gateway.stop()
      this.#persisted = null
      this.#activeEndpoint = null
      this.#ready = false
      if (!isFileMissing(error)) {
        this.#error =
          'Saved connection settings are unavailable. Choose a connection mode again.'
      }
    }
  }

  getStatus(): ARXProxyStatus {
    return {
      mode: this.#persisted?.mode ?? 'unconfigured',
      configured: this.#persisted !== null,
      ready: this.#ready,
      endpoint: this.#activeEndpoint
        ? structuredClone(this.#activeEndpoint)
        : undefined,
      proxy:
        this.#persisted?.mode === 'proxy' && this.#persisted.proxy
          ? publicProxy(this.#persisted.proxy)
          : undefined,
      verifiedAt: this.#persisted?.verifiedAt,
      exitIp: this.#persisted?.exitIp,
      error: this.#error
    }
  }

  async requireSelection(): Promise<ARXProxyStatus> {
    return await this.#runMutation(async () => {
      const previous = this.#persisted
      try {
        // In-memory callers stop first; deleting the policy next also makes an
        // interrupted restart fail closed instead of silently restoring Direct.
        this.#ready = false
        this.#activeEndpoint = null
        await rm(this.#filePath, { force: true })
        await this.#applyFailClosed()
        await this.#gateway.stop()
        this.#persisted = null
        this.#error = undefined
        this.#notifyRouteChanged()
        return this.getStatus()
      } catch (error) {
        await this.#restore(previous)
        if (previous && this.#ready) await this.#write(previous)
        throw new Error(cleanProxyError(error), { cause: error })
      }
    })
  }

  async configureAndCheck(
    configurationValue: unknown
  ): Promise<ARXProxyStatus> {
    const configuration = parseProxyConfiguration(configurationValue)
    return await this.#runMutation(async () => {
      const previous = this.#persisted
      const credentials = await this.#credentialsForConfiguration(
        configuration,
        previous
      )
      const protectedCredentials = credentials
        ? await this.#secretProtector.protect(JSON.stringify(credentials))
        : undefined
      const now = new Date().toISOString()
      const candidate = persistedPolicySchema.parse({
        version: 2,
        mode: 'proxy',
        proxy: {
          protocol: configuration.protocol,
          host: configuration.host,
          port: configuration.port,
          protectedCredentials
        },
        selectedAt: now
      })

      try {
        this.#ready = false
        this.#activeEndpoint = null
        this.#notifyRouteChanged()
        await this.#applyFailClosed()
        await this.#gateway.stop()
        await this.#activateRoute(candidate, credentials)
        const exitIp = await this.#checkActiveProxy()
        const verified = persistedPolicySchema.parse({
          ...candidate,
          verifiedAt: new Date().toISOString(),
          exitIp
        })
        await this.#write(verified)
        this.#persisted = verified
        this.#ready = true
        this.#error = undefined
        this.#notifyRouteChanged()
        return this.getStatus()
      } catch (error) {
        await this.#restore(previous)
        throw new Error(cleanProxyError(error), { cause: error })
      }
    })
  }

  async useSystemNetwork(modeValue: unknown): Promise<ARXProxyStatus> {
    const mode = parseSystemNetworkMode(modeValue)
    return await this.#runMutation(async () => {
      const previous = this.#persisted
      const candidate = persistedPolicySchema.parse({
        version: 2,
        mode,
        selectedAt: new Date().toISOString()
      })
      try {
        this.#ready = false
        this.#activeEndpoint = null
        this.#notifyRouteChanged()
        await this.#applyFailClosed()
        await this.#gateway.stop()
        await this.#activateRoute(candidate)
        await this.#assertElectronRoute()
        await this.#write(candidate)
        this.#persisted = candidate
        this.#ready = true
        this.#error = undefined
        this.#notifyRouteChanged()
        return this.getStatus()
      } catch (error) {
        await this.#restore(previous)
        throw new Error(cleanProxyError(error), { cause: error })
      }
    })
  }

  async fetch(input: string, init?: NetworkFetchInit): Promise<Response> {
    this.#assertReady()
    const maxBytes = init?.maxResponseBytes ?? this.#maxResponseBytes
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > MAX_EXPLICIT_NETWORK_RESPONSE_BYTES
    ) {
      throw new Error('The ARX network response limit is invalid')
    }
    const {
      maxResponseBytes: _maxResponseBytes,
      timeoutMs: requestedTimeoutMs,
      ...requestInit
    } = init ?? {}
    const timeoutMs = requestedTimeoutMs ?? DEFAULT_NETWORK_FETCH_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | null = null
    let effectiveSignal = requestInit.signal
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      const controller = new AbortController()
      timer = setTimeout(() => controller.abort(), timeoutMs)
      effectiveSignal = requestInit.signal
        ? AbortSignal.any([requestInit.signal, controller.signal])
        : controller.signal
    }
    try {
      return limitNetworkResponse(
        await this.#session.fetch(
          input,
          effectiveSignal
            ? { ...requestInit, signal: effectiveSignal }
            : requestInit
        ),
        maxBytes
      )
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    this.#assertReady()
    signal?.checkSignal()

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), request.timeout)
    signal?.addListener(() => controller.abort())
    const requestHeaders = { ...request.headers }
    delete requestHeaders['accept-encoding']
    delete requestHeaders['content-length']

    try {
      const response = limitNetworkResponse(
        await this.#session.fetch(request.url, {
          method: request.method,
          headers: requestHeaders,
          body: request.body ? Buffer.from(request.body) : undefined,
          redirect: 'manual',
          signal: controller.signal
        }),
        this.#maxResponseBytes
      )
      const responseHeaders = Object.fromEntries(response.headers.entries())
      const body = new Uint8Array(await response.arrayBuffer())
      return {
        statusCode: response.status,
        statusMessage: response.statusText,
        headers: responseHeaders,
        body
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async connectTls(host: string, port: number): Promise<TLSSocket> {
    this.#assertReady()
    const endpoint = this.#activeEndpoint
    if (!endpoint) throw new Error('The active ARX network route is unavailable')

    const established = await SocksClient.createConnection({
      command: 'connect',
      proxy: {
        host: endpoint.host,
        port: endpoint.port,
        type: 5
      },
      destination: {
        host,
        port
      },
      timeout: TLS_CONNECT_TIMEOUT_MS,
      set_tcp_nodelay: true
    })

    return new Promise((resolve, reject) => {
      const socket = connect({
        socket: established.socket,
        ...(isIP(host) === 0 ? { servername: host } : {}),
        rejectUnauthorized: true
      })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('TLS connection through the ARX route timed out'))
      }, TLS_CONNECT_TIMEOUT_MS)

      const fail = (error: Error): void => {
        clearTimeout(timer)
        socket.destroy()
        reject(error)
      }
      socket.once('secureConnect', () => {
        clearTimeout(timer)
        socket.removeListener('error', fail)
        resolve(socket)
      })
      socket.once('error', fail)
    })
  }

  async dispose(): Promise<void> {
    this.#unsubscribeGatewayExit?.()
    this.#unsubscribeGatewayExit = null
    this.#ready = false
    this.#activeEndpoint = null
    this.#notifyRouteChanged()
    this.#routeListeners.clear()
    await Promise.allSettled([this.#applyFailClosed(), this.#gateway.stop()])
  }

  async #credentialsForConfiguration(
    configuration: ARXProxyConfiguration,
    previous: PersistedPolicy | null
  ): Promise<ProxyCredentials | undefined> {
    if (configuration.reuseSavedCredentials) {
      if (
        previous?.mode !== 'proxy' ||
        !previous.proxy?.protectedCredentials ||
        !sameProxyRoute(previous.proxy, configuration)
      ) {
        throw new Error(
          'Saved proxy credentials can only be reused for the same proxy'
        )
      }
      return await this.#unprotectCredentials(
        previous.proxy.protectedCredentials
      )
    }
    if (!configuration.username) return undefined
    return credentialsSchema.parse({
      username: configuration.username,
      password:
        configuration.protocol === 'socks4a'
          ? undefined
          : configuration.password
    })
  }

  async #unprotectCredentials(value: string): Promise<ProxyCredentials> {
    return credentialsSchema.parse(
      JSON.parse(await this.#secretProtector.unprotect(value))
    )
  }

  async #activateRoute(
    policy: PersistedPolicy,
    credentials?: ProxyCredentials
  ): Promise<void> {
    const resolvedCredentials =
      credentials ??
      (policy.mode === 'proxy' && policy.proxy?.protectedCredentials
        ? await this.#unprotectCredentials(policy.proxy.protectedCredentials)
        : undefined)
    const upstream =
      policy.mode === 'proxy' && policy.proxy
        ? {
            protocol: policy.proxy.protocol,
            host: policy.proxy.host,
            port: policy.proxy.port,
            username: resolvedCredentials?.username,
            password: resolvedCredentials?.password
          }
        : undefined
    const endpoint = await this.#gateway.start(upstream)
    this.#activeEndpoint = endpoint
    try {
      await this.#applyEndpoint(endpoint)
    } catch (error) {
      this.#activeEndpoint = null
      this.#ready = false
      await this.#gateway.stop()
      throw error
    }
  }

  async #restore(previous: PersistedPolicy | null): Promise<void> {
    this.#ready = false
    this.#activeEndpoint = null
    this.#persisted = null
    await this.#applyFailClosed()
    await this.#gateway.stop()
    if (!previous) {
      this.#notifyRouteChanged()
      return
    }

    try {
      await this.#activateRoute(previous)
      await this.#assertElectronRoute()
      this.#persisted = previous
      this.#ready = true
      this.#error = undefined
      this.#notifyRouteChanged()
    } catch {
      this.#ready = false
      this.#activeEndpoint = null
      await this.#applyFailClosed()
      await this.#gateway.stop()
      this.#error =
        'The previous connection route could not be restored. Choose a connection mode again.'
      this.#notifyRouteChanged()
    }
  }

  async #checkActiveProxy(): Promise<string | undefined> {
    await this.#assertElectronRoute()
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      PROXY_CHECK_TIMEOUT_MS
    )
    try {
      const response = limitNetworkResponse(
        await this.#session.fetch(PROXY_CHECK_URL, {
          cache: 'no-store',
          headers: { Accept: 'text/plain' },
          signal: controller.signal
        }),
        this.#maxResponseBytes
      )
      if (!response.ok) {
        throw new Error(`Proxy check returned HTTP ${response.status}`)
      }
      return parseExitIp(await response.text())
    } finally {
      clearTimeout(timer)
    }
  }

  async #assertElectronRoute(): Promise<void> {
    const endpoint = this.#activeEndpoint
    if (!endpoint) throw new Error('The active ARX network route is unavailable')
    const resolution = await this.#session.resolveProxy(PROXY_CHECK_URL)
    const normalized = resolution.toUpperCase()
    const expectedHost = endpoint.host.toUpperCase()
    if (
      !normalized.startsWith('SOCKS5 ') ||
      normalized.includes('DIRECT') ||
      !normalized.includes(expectedHost) ||
      !normalized.includes(String(endpoint.port))
    ) {
      throw new Error('Electron did not resolve through the active ARX route')
    }
  }

  async #applyEndpoint(endpoint: ARXProxyEndpoint): Promise<void> {
    const proxyUri = `socks5://${formatProxyHost(endpoint.host)}:${endpoint.port}`
    await this.#session.setProxy({
      mode: 'fixed_servers',
      proxyRules: proxyUri,
      proxyBypassRules: '<-loopback>'
    })
    await this.#session.closeAllConnections()
  }

  async #applyFailClosed(): Promise<void> {
    await this.#session.setProxy({
      mode: 'fixed_servers',
      proxyRules: FAIL_CLOSED_PROXY,
      proxyBypassRules: '<-loopback>'
    })
    await this.#session.closeAllConnections()
  }

  async #write(policy: PersistedPolicy): Promise<void> {
    await mkdir(dirname(this.#filePath), {
      recursive: true,
      mode: 0o700
    })
    await writeFileAtomic(
      this.#filePath,
      `${JSON.stringify(persistedPolicySchema.parse(policy), null, 2)}\n`,
      {
        encoding: 'utf8',
        mode: 0o600
      }
    )
  }

  async #runMutation<T>(operation: () => Promise<T>): Promise<T> {
    let result: T | undefined
    let failure: unknown
    const queued = this.#mutationQueue.then(async () => {
      try {
        result = await operation()
      } catch (error) {
        failure = error
      }
    })
    this.#mutationQueue = queued.then(
      () => undefined,
      () => undefined
    )
    await queued
    if (failure !== undefined) throw failure
    if (result === undefined) throw new Error('Connection setup produced no result')
    return result
  }

  #assertReady(): void {
    if (!this.#ready || !this.#activeEndpoint) {
      throw new Error(
        'Network access is blocked until a connection privacy mode is selected'
      )
    }
  }
}
