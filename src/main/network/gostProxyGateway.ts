import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect, createServer, isIP } from 'node:net'

import type {
  ARXProxyConfiguration,
  ARXProxyEndpoint
} from '../../shared/proxy'
import type { ProxyGateway } from './proxyService'
import { isWindowsLoopbackListenerOwnedBy } from './windowsLoopbackOwner'

const GOST_VERSION = '3.2.6'
const GOST_COMMIT = '340ba32ef0bebc7293908007cc423dd5f33dd88c'
const GOST_EXECUTABLE_SHA256 =
  '0276a24b765cdf05ed60e7d9c026de11cbfd5600cc8b7a39a0b2c36565103c50'
const GATEWAY_START_TIMEOUT_MS = 6_000
const GATEWAY_STOP_TIMEOUT_MS = 2_000

interface GostManifest {
  readonly schemaVersion: 1
  readonly name: 'gost'
  readonly version: string
  readonly upstreamCommit: string
  readonly files: {
    readonly 'gost.exe': string
  }
}

export interface GostGatewayUpstream {
  readonly protocol: ARXProxyConfiguration['protocol']
  readonly host: string
  readonly port: number
  readonly username?: string
  readonly password?: string
}

export interface GostProxyGatewayOptions {
  readonly executablePath: string
  readonly manifestPath: string
}

function formatHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host
}

function connectorType(
  protocol: GostGatewayUpstream['protocol']
): 'http' | 'socks4' | 'socks5' {
  if (protocol === 'http' || protocol === 'https') return 'http'
  if (protocol === 'socks4a') return 'socks4'
  return 'socks5'
}

/**
 * Build GOST's in-memory configuration. Credentials are sent over stdin and
 * never appear in a process command line or plaintext configuration file.
 */
export function createGostGatewayConfiguration(
  listenPort: number,
  upstream?: GostGatewayUpstream
): Record<string, unknown> {
  const handler: Record<string, unknown> = { type: 'socks5' }
  if (upstream) handler.chain = 'arx-upstream'

  const configuration: Record<string, unknown> = {
    services: [
      {
        name: 'arx-local-socks',
        addr: `127.0.0.1:${listenPort}`,
        handler,
        listener: { type: 'tcp' }
      }
    ]
  }
  if (!upstream) return configuration

  const connector: Record<string, unknown> = {
    type: connectorType(upstream.protocol)
  }
  if (upstream.username !== undefined) {
    connector.auth = {
      username: upstream.username,
      password: upstream.password ?? ''
    }
  }
  const dialer: Record<string, unknown> = {
    type: upstream.protocol === 'https' ? 'tls' : 'tcp'
  }
  if (upstream.protocol === 'https') {
    dialer.tls = {
      secure: true,
      serverName: upstream.host
    }
  }

  configuration.chains = [
    {
      name: 'arx-upstream',
      hops: [
        {
          name: 'arx-upstream-hop',
          nodes: [
            {
              name: 'arx-upstream-node',
              addr: `${formatHost(upstream.host)}:${upstream.port}`,
              connector,
              dialer
            }
          ]
        }
      ]
    }
  ]
  return configuration
}

async function chooseLoopbackPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('ARX could not reserve a local proxy port'))
        return
      }
      server.close((error) => {
        if (error) reject(error)
        else resolve(address.port)
      })
    })
  })
}

async function canConnect(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (connected: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(connected)
    }
    socket.setTimeout(250, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitForGateway(child: ChildProcess, port: number): Promise<void> {
  const deadline = Date.now() + GATEWAY_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('ARX local proxy gateway exited during startup')
    }
    if (
      (await canConnect(port)) &&
      (await isWindowsLoopbackListenerOwnedBy(port, child.pid ?? 0))
    ) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('ARX local proxy gateway timed out during startup')
}

async function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  await Promise.race([
    new Promise<void>((resolve) => child.once('exit', () => resolve())),
    new Promise<void>((resolve) =>
      setTimeout(resolve, GATEWAY_STOP_TIMEOUT_MS)
    )
  ])
}

function parseManifest(value: unknown): GostManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('The GOST native manifest is malformed')
  }
  const manifest = value as Partial<GostManifest>
  if (
    manifest.schemaVersion !== 1 ||
    manifest.name !== 'gost' ||
    manifest.version !== GOST_VERSION ||
    manifest.upstreamCommit !== GOST_COMMIT ||
    manifest.files?.['gost.exe'] !== GOST_EXECUTABLE_SHA256
  ) {
    throw new Error('The GOST native manifest is not the pinned ARX release')
  }
  return manifest as GostManifest
}

export class GostProxyGateway implements ProxyGateway {
  readonly #options: GostProxyGatewayOptions
  #process: ChildProcess | null = null
  #verified: Promise<void> | null = null
  #exitListeners = new Set<() => void>()

  constructor(options: GostProxyGatewayOptions) {
    this.#options = options
  }

  onUnexpectedExit(listener: () => void): () => void {
    this.#exitListeners.add(listener)
    return () => {
      this.#exitListeners.delete(listener)
    }
  }

  async start(
    upstream?: GostGatewayUpstream
  ): Promise<ARXProxyEndpoint> {
    await this.stop()
    if (!this.#verified) {
      this.#verified = this.#verifyExecutable().catch((error: unknown) => {
        this.#verified = null
        throw error
      })
    }
    await this.#verified
    const port = await chooseLoopbackPort()
    let spawnError: Error | null = null
    const child = spawn(this.#options.executablePath, ['-C', '-'], {
      windowsHide: true,
      shell: false,
      detached: false,
      stdio: ['pipe', 'ignore', 'pipe']
    })
    this.#process = child

    child.on('error', (error: Error) => {
      spawnError = error
    })
    child.stdin?.on('error', () => undefined)
    // Consume diagnostics so a noisy child cannot block on a full pipe. Never
    // surface it because GOST may include upstream authentication metadata.
    child.stderr?.on('data', () => undefined)
    let started = false
    child.once('exit', () => {
      if (this.#process === child) {
        this.#process = null
        if (started) {
          for (const listener of this.#exitListeners) {
            try {
              listener()
            } catch {
              // Listener failures must not crash the process.
            }
          }
        }
      }
    })
    child.stdin?.end(
      JSON.stringify(createGostGatewayConfiguration(port, upstream))
    )

    try {
      await waitForGateway(child, port)
      if (spawnError) throw spawnError
      started = true
    } catch (error) {
      if (this.#process === child) this.#process = null
      if (child.exitCode === null) child.kill()
      await waitForExit(child)
      throw spawnError ?? error
    }

    return {
      protocol: 'socks5',
      host: '127.0.0.1',
      port
    }
  }

  async stop(): Promise<void> {
    const child = this.#process
    this.#process = null
    if (!child || child.exitCode !== null) return
    child.kill()
    await waitForExit(child)
    if (child.exitCode === null) child.kill('SIGKILL')
  }

  async #verifyExecutable(): Promise<void> {
    const [serialized, executable] = await Promise.all([
      readFile(this.#options.manifestPath, 'utf8'),
      readFile(this.#options.executablePath)
    ])
    const manifest = parseManifest(JSON.parse(serialized))
    const actual = createHash('sha256').update(executable).digest('hex')
    if (
      actual !== GOST_EXECUTABLE_SHA256 ||
      actual !== manifest.files['gost.exe']
    ) {
      throw new Error('The GOST native executable failed SHA-256 verification')
    }
  }
}
