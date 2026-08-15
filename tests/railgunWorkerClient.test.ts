import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MessageChannel, Worker } from 'node:worker_threads'

import { describe, expect, it } from 'vitest'

import {
  copyEntropyForRailgunWorker,
  RAILGUN_INITIALIZE_TIMEOUT_MS,
  railgunWorkerBootstrapOptions
} from '../src/main/privacy/railgunWorkerClient'

describe('Anonymous RAILGUN worker secret transfer', () => {
  it('allows the bounded official first sync to outlive the old five-minute deadline', () => {
    expect(RAILGUN_INITIALIZE_TIMEOUT_MS).toBe(30 * 60_000)
  })

  it('copies entropy into a dedicated transferable and detaches the sender', async () => {
    const source = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    const expected = Uint8Array.from(source)
    const transfer = copyEntropyForRailgunWorker(source)
    source.fill(0)
    expect(transfer.bytes).toEqual(expected)

    const channel = new MessageChannel()
    try {
      const received = new Promise<Uint8Array>((resolve) => {
        channel.port2.once('message', (value: ArrayBuffer) => {
          resolve(new Uint8Array(value))
        })
      })
      channel.port1.postMessage(transfer.buffer, [transfer.buffer])
      expect(transfer.buffer.byteLength).toBe(0)
      expect(transfer.bytes.byteLength).toBe(0)
      await expect(received).resolves.toEqual(expected)
    } finally {
      channel.port1.close()
      channel.port2.close()
      transfer.wipe()
      expected.fill(0)
    }
  })

  it('rejects entropy lengths that cannot encode a BIP39 backup', () => {
    expect(() => copyEntropyForRailgunWorker(new Uint8Array(31))).toThrow(
      'invalid BIP39 length'
    )
  })

  it('boots the pinned official web-worker shim inside the outer SDK worker', async () => {
    const webWorkerModule = pathToFileURL(
      join(
        process.cwd(),
        'resources',
        'railgun-runtime',
        'node_modules',
        'web-worker',
        'src',
        'node',
        'index.js'
      )
    ).href
    const worker = new Worker(
      `import(${JSON.stringify(webWorkerModule)}).then(() => require('node:worker_threads').parentPort.postMessage('ready'))`,
      { eval: true, ...railgunWorkerBootstrapOptions() }
    )
    try {
      await expect(
        new Promise<string>((resolve, reject) => {
          worker.once('message', resolve)
          worker.once('error', reject)
        })
      ).resolves.toBe('ready')
    } finally {
      await worker.terminate()
    }
  })
})
