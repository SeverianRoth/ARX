import { randomUUID } from 'node:crypto'
import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams
} from 'node:child_process'
import { env as processEnv } from 'node:process'
import type { Readable, Writable } from 'node:stream'

const MAX_FRAME_BYTES = 512 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000
const PROCESS_EXIT_TIMEOUT_MS = 3_000

export interface ZcashSidecarProcess {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly pid?: number
  readonly exitCode: number | null
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'error', listener: (error: Error) => void): this
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
}

export type ZcashSidecarTerminator = (
  sidecarProcess: ZcashSidecarProcess
) => Promise<void>

interface PendingCall {
  id: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface SidecarErrorBody {
  code: string
  message: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writeBytes(stream: Writable, bytes: Buffer): Promise<void> {
  if (stream.destroyed || stream.writableEnded) {
    return Promise.reject(new Error('Zcash sidecar stdin stream is closed'))
  }
  return new Promise((resolve, reject) => {
    try {
      stream.write(bytes, (error?: Error | null) => {
        if (error) reject(error)
        else resolve()
      })
    } catch (error) {
      reject(error)
    }
  })
}

function waitForProcessExit(
  sidecarProcess: ZcashSidecarProcess,
  timeoutMs = PROCESS_EXIT_TIMEOUT_MS
): Promise<void> {
  if (sidecarProcess.exitCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const onExit = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sidecarProcess.off('exit', onExit)
      resolve()
    }
    const timer = setTimeout(onExit, timeoutMs)
    timer.unref()
    sidecarProcess.once('exit', onExit)
    if (sidecarProcess.exitCode !== null) onExit()
  })
}

/** Force the exact native helper tree down without opening a console window. */
export async function terminateZcashSidecarProcessTree(
  sidecarProcess: ZcashSidecarProcess
): Promise<void> {
  if (sidecarProcess.exitCode !== null) return
  if (
    process.platform === 'win32' &&
    Number.isSafeInteger(sidecarProcess.pid) &&
    (sidecarProcess.pid ?? 0) > 0
  ) {
    await new Promise<void>((resolve) => {
      execFile(
        'taskkill.exe',
        ['/PID', String(sidecarProcess.pid), '/T', '/F'],
        {
          windowsHide: true,
          timeout: PROCESS_EXIT_TIMEOUT_MS,
          maxBuffer: 1_024
        },
        () => resolve()
      )
    })
    return
  }
  sidecarProcess.kill('SIGKILL')
}

export class ZcashSidecarRemoteError extends Error {
  readonly code: string

  constructor(body: SidecarErrorBody) {
    super(body.message)
    this.name = 'ZcashSidecarRemoteError'
    this.code = body.code
  }
}

/** One-request-at-a-time, bounded, length-prefixed JSON client. */
export class ZcashSidecarClient {
  readonly #process: ZcashSidecarProcess
  readonly #terminateProcess: ZcashSidecarTerminator
  #queue: Promise<void> = Promise.resolve()
  #pending: PendingCall | undefined
  #chunks: Buffer[] = []
  #bufferedBytes = 0
  #expectedBodyBytes: number | undefined
  #fatalError: Error | undefined
  #disposing = false
  #termination: Promise<void> | undefined

  constructor(
    process: ZcashSidecarProcess,
    terminateProcess: ZcashSidecarTerminator = terminateZcashSidecarProcessTree
  ) {
    this.#process = process
    this.#terminateProcess = terminateProcess
    process.stdin.on('error', (error) => {
      if (!this.#disposing || this.#pending) {
        this.#fail(
          new Error('The Zcash sidecar stdin stream failed', { cause: error })
        )
      }
    })
    process.stdout.on('error', (error) => {
      if (!this.#disposing || this.#pending) {
        this.#fail(
          new Error('The Zcash sidecar stdout stream failed', { cause: error })
        )
      }
    })
    process.stdout.on('data', (chunk: Buffer | Uint8Array | string) => {
      try {
        this.#receive(Buffer.from(chunk))
      } catch (error) {
        this.#fail(
          new Error('The Zcash sidecar framing parser failed', { cause: error })
        )
      }
    })
    process.once('error', (error) => {
      this.#fail(new Error('The Zcash sidecar process failed', { cause: error }))
    })
    process.once('exit', (code, signal) => {
      if (!this.#disposing || this.#pending) {
        this.#fail(
          new Error(
            `The Zcash sidecar exited unexpectedly (${code ?? signal ?? 'unknown'})`
          )
        )
      }
    })
  }

  call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<unknown> {
    if (!/^[a-z][a-z0-9_]{0,31}$/u.test(method)) {
      return Promise.reject(new Error('Zcash sidecar method is invalid'))
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30 * 60_000) {
      return Promise.reject(new Error('Zcash sidecar timeout is invalid'))
    }
    const pending = this.#queue.then(() => this.#call(method, params, timeoutMs))
    this.#queue = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }

  async dispose(): Promise<void> {
    if (this.#disposing) return
    this.#disposing = true
    if (!this.#fatalError && this.#process.exitCode === null) {
      try {
        await this.call('close', {}, 3_000)
      } catch {
        // The process is killed below. No fallback transport is permitted.
      }
    }
    await this.#terminate()
    this.#wipeChunks()
  }

  async #call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (this.#disposing && method !== 'close') {
      throw new Error('The Zcash sidecar client is disposed')
    }
    if (this.#fatalError) throw this.#fatalError
    if (this.#process.exitCode !== null) {
      throw new Error('The Zcash sidecar process is not running')
    }
    if (this.#pending || this.#bufferedBytes !== 0 || this.#expectedBodyBytes !== undefined) {
      this.#fail(new Error('The Zcash sidecar framing state is inconsistent'))
      throw this.#fatalError
    }

    const id = randomUUID()
    const body = Buffer.from(JSON.stringify({ id, method, params }), 'utf8')
    if (body.byteLength < 1 || body.byteLength > MAX_FRAME_BYTES) {
      body.fill(0)
      throw new Error('Zcash sidecar request exceeds the IPC boundary')
    }
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32BE(body.byteLength)
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#fail(new Error(`The Zcash sidecar ${method} request timed out`))
      }, timeoutMs)
      timer.unref()
      this.#pending = { id, resolve, reject, timer }
    })
    try {
      await writeBytes(this.#process.stdin, header)
      await writeBytes(this.#process.stdin, body)
    } catch (error) {
      this.#fail(new Error('ARX could not write to the Zcash sidecar', { cause: error }))
    } finally {
      header.fill(0)
      body.fill(0)
    }
    return await response
  }

  #receive(chunk: Buffer): void {
    if (this.#fatalError) {
      chunk.fill(0)
      return
    }
    if (!this.#pending) {
      chunk.fill(0)
      this.#fail(new Error('The Zcash sidecar sent an unsolicited response'))
      return
    }
    const maximumBuffered = (this.#expectedBodyBytes ?? MAX_FRAME_BYTES) + 4
    if (chunk.byteLength > maximumBuffered - this.#bufferedBytes) {
      chunk.fill(0)
      this.#fail(new Error('The Zcash sidecar response exceeds the IPC boundary'))
      return
    }
    this.#chunks.push(chunk)
    this.#bufferedBytes += chunk.byteLength

    if (this.#expectedBodyBytes === undefined && this.#bufferedBytes >= 4) {
      const header = this.#consume(4)
      const length = header.readUInt32BE(0)
      header.fill(0)
      if (length < 1 || length > MAX_FRAME_BYTES) {
        this.#fail(new Error('The Zcash sidecar returned an invalid frame length'))
        return
      }
      this.#expectedBodyBytes = length
    }
    const expected = this.#expectedBodyBytes
    if (expected === undefined || this.#bufferedBytes < expected) return
    const body = this.#consume(expected)
    this.#expectedBodyBytes = undefined
    if (this.#bufferedBytes !== 0) {
      body.fill(0)
      this.#fail(new Error('The Zcash sidecar returned multiple responses for one request'))
      return
    }
    this.#deliver(body)
  }

  #consume(length: number): Buffer {
    const output = Buffer.allocUnsafe(length)
    let outputOffset = 0
    while (outputOffset < length) {
      const chunk = this.#chunks.shift()
      if (!chunk) throw new Error('Zcash sidecar framing buffer underflow')
      const needed = length - outputOffset
      const copied = Math.min(needed, chunk.byteLength)
      chunk.copy(output, outputOffset, 0, copied)
      outputOffset += copied
      this.#bufferedBytes -= copied
      if (copied < chunk.byteLength) {
        const remainder = Buffer.from(chunk.subarray(copied))
        chunk.fill(0)
        this.#chunks.unshift(remainder)
      } else {
        chunk.fill(0)
      }
    }
    return output
  }

  #deliver(body: Buffer): void {
    const pending = this.#pending
    this.#pending = undefined
    if (!pending) {
      body.fill(0)
      this.#fail(new Error('The Zcash sidecar response has no matching request'))
      return
    }
    clearTimeout(pending.timer)
    let decoded: unknown
    try {
      decoded = JSON.parse(body.toString('utf8')) as unknown
    } catch (error) {
      body.fill(0)
      pending.reject(new Error('The Zcash sidecar returned malformed JSON', { cause: error }))
      this.#fail(new Error('The Zcash sidecar protocol is malformed'))
      return
    } finally {
      body.fill(0)
    }
    if (!isRecord(decoded) || decoded.id !== pending.id || typeof decoded.ok !== 'boolean') {
      pending.reject(new Error('The Zcash sidecar returned a mismatched response'))
      this.#fail(new Error('The Zcash sidecar protocol is mismatched'))
      return
    }
    if (decoded.ok) {
      if (
        !('result' in decoded) ||
        'error' in decoded ||
        Object.keys(decoded).sort().join(',') !== 'id,ok,result'
      ) {
        pending.reject(new Error('The Zcash sidecar returned a malformed success response'))
        this.#fail(new Error('The Zcash sidecar protocol is malformed'))
        return
      }
      pending.resolve(decoded.result)
      return
    }
    if (
      !isRecord(decoded.error) ||
      Object.keys(decoded).sort().join(',') !== 'error,id,ok' ||
      Object.keys(decoded.error).sort().join(',') !== 'code,message'
    ) {
      pending.reject(new Error('The Zcash sidecar returned a malformed error response'))
      this.#fail(new Error('The Zcash sidecar protocol is malformed'))
      return
    }
    const code = decoded.error.code
    const message = decoded.error.message
    if (
      typeof code !== 'string' ||
      !/^[a-z_]{1,64}$/u.test(code) ||
      typeof message !== 'string' ||
      message.length < 1 ||
      message.length > 512 ||
      /[\r\n\t]/u.test(message)
    ) {
      pending.reject(new Error('The Zcash sidecar returned an unsafe error response'))
      this.#fail(new Error('The Zcash sidecar protocol is malformed'))
      return
    }
    pending.reject(new ZcashSidecarRemoteError({ code, message }))
  }

  #fail(error: Error): void {
    if (!this.#fatalError) this.#fatalError = error
    const pending = this.#pending
    this.#pending = undefined
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(this.#fatalError)
    }
    this.#expectedBodyBytes = undefined
    this.#wipeChunks()
    void this.#terminate()
  }

  async #terminate(): Promise<void> {
    if (this.#process.exitCode !== null) return
    this.#termination ??= (async () => {
      try {
        await this.#terminateProcess(this.#process)
      } catch {
        if (this.#process.exitCode === null) this.#process.kill('SIGKILL')
      }
      await waitForProcessExit(this.#process)
      if (this.#process.exitCode === null) {
        this.#process.kill('SIGKILL')
        await waitForProcessExit(this.#process, 1_000)
      }
    })()
    await this.#termination
  }

  #wipeChunks(): void {
    for (const chunk of this.#chunks) chunk.fill(0)
    this.#chunks = []
    this.#bufferedBytes = 0
  }
}

export function spawnZcashSidecar(
  executable: string,
  runtimeDirectory: string
): { process: ChildProcessWithoutNullStreams; client: ZcashSidecarClient } {
  const process = spawn(executable, [], {
    cwd: runtimeDirectory,
    // Zingolib uses both Tokio and Rayon. Their defaults scale each pool to
    // every logical CPU, which can monopolize a desktop during initial sync.
    // Bound both upstream-supported pools while preserving parallel scanning.
    env: {
      ...processEnv,
      RAYON_NUM_THREADS: '4',
      TOKIO_WORKER_THREADS: '2'
    },
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  // Never surface native stderr in production logs; it may contain wallet or
  // endpoint diagnostics. Drain it only to avoid child-process backpressure.
  process.stderr.on('data', (chunk: Buffer | Uint8Array | string) => {
    if (Buffer.isBuffer(chunk)) chunk.fill(0)
  })
  return { process, client: new ZcashSidecarClient(process) }
}
