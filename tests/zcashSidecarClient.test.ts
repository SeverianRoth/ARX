import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import {
  ZcashSidecarClient,
  ZcashSidecarRemoteError,
  type ZcashSidecarProcess
} from '../src/main/chains/zcash/sidecarClient'

class FakeSidecarProcess extends EventEmitter implements ZcashSidecarProcess {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  exitCode: number | null = null
  killed = false

  kill(): boolean {
    if (this.exitCode !== null) return false
    this.killed = true
    this.exitCode = 1
    queueMicrotask(() => this.emit('exit', 1, null))
    return true
  }
}

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.byteLength)
  return Buffer.concat([header, body])
}

function captureRequest(process: FakeSidecarProcess): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    process.stdin.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.byteLength < 4) return
      const length = buffer.readUInt32BE(0)
      if (buffer.byteLength < length + 4) return
      try {
        resolve(JSON.parse(buffer.subarray(4, length + 4).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
  })
}

describe('Zcash sidecar IPC client', () => {
  it('writes one bounded frame and accepts a fragmented matching response', async () => {
    const process = new FakeSidecarProcess()
    const client = new ZcashSidecarClient(process)
    const requestPromise = captureRequest(process)
    const call = client.call('handshake', {})
    const request = await requestPromise
    expect(request.method).toBe('handshake')
    const response = frame({ id: request.id, ok: true, result: { engine: 'zingolib' } })
    process.stdout.write(response.subarray(0, 2))
    process.stdout.write(response.subarray(2, 9))
    process.stdout.write(response.subarray(9))
    await expect(call).resolves.toEqual({ engine: 'zingolib' })
    expect(process.killed).toBe(false)
    response.fill(0)
  })

  it('returns a validated native error without killing a healthy sidecar', async () => {
    const process = new FakeSidecarProcess()
    const client = new ZcashSidecarClient(process)
    const requestPromise = captureRequest(process)
    const call = client.call('validate', {})
    const request = await requestPromise
    process.stdout.write(
      frame({
        id: request.id,
        ok: false,
        error: { code: 'invalid_address', message: 'Invalid Zcash address' }
      })
    )
    await expect(call).rejects.toBeInstanceOf(ZcashSidecarRemoteError)
    expect(process.killed).toBe(false)
  })

  it.each([
    ['mismatched ID', (id: unknown) => frame({ id: `${String(id)}-wrong`, ok: true, result: {} })],
    ['extra response field', (id: unknown) => frame({ id, ok: true, result: {}, extra: true })],
    ['zero frame', () => Buffer.alloc(4)],
    [
      'oversized frame',
      () => {
        const header = Buffer.alloc(4)
        header.writeUInt32BE(512 * 1024 * 1024 + 1)
        return header
      }
    ]
  ])('kills the process for a %s', async (_label, responseFor) => {
    const process = new FakeSidecarProcess()
    const client = new ZcashSidecarClient(process)
    const requestPromise = captureRequest(process)
    const call = client.call('handshake', {})
    const request = await requestPromise
    const response = responseFor(request.id)
    process.stdout.write(response)
    await expect(call).rejects.toThrow(/sidecar|frame|response|protocol/iu)
    expect(process.killed).toBe(true)
    response.fill(0)
  })

  it('kills the process when two responses arrive for one request', async () => {
    const process = new FakeSidecarProcess()
    const client = new ZcashSidecarClient(process)
    const requestPromise = captureRequest(process)
    const call = client.call('handshake', {})
    const request = await requestPromise
    const response = frame({ id: request.id, ok: true, result: {} })
    const doubled = Buffer.concat([response, response])
    process.stdout.write(doubled)
    await expect(call).rejects.toThrow(/multiple responses/iu)
    expect(process.killed).toBe(true)
    response.fill(0)
    doubled.fill(0)
  })

  it('kills a silent sidecar at the request deadline', async () => {
    const process = new FakeSidecarProcess()
    const client = new ZcashSidecarClient(process)
    await expect(client.call('handshake', {}, 100)).rejects.toThrow(/timed out/iu)
    expect(process.killed).toBe(true)
  })

  it('rejects unsolicited bytes before any request', async () => {
    const process = new FakeSidecarProcess()
    new ZcashSidecarClient(process)
    process.stdout.write(Buffer.from([1]))
    await new Promise((resolve) => setImmediate(resolve))
    expect(process.killed).toBe(true)
  })

  it('waits for the native process to exit when disposed', async () => {
    const process = new FakeSidecarProcess()
    const client = new ZcashSidecarClient(process)
    const requestPromise = captureRequest(process)
    const disposed = client.dispose()
    const request = await requestPromise
    expect(request.method).toBe('close')
    process.stdout.write(frame({ id: request.id, ok: true, result: { closed: true } }))
    await disposed
    expect(process.killed).toBe(true)
    expect(process.exitCode).not.toBeNull()
  })
})
