import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  deriveZcashStateSecret,
  ZcashStateStore,
  zcashStateFileName,
  type ZcashStateContext
} from '../src/main/chains/zcash/stateStore'

const CONTEXT: ZcashStateContext = {
  profileId: '0123456789abcdef01234567',
  networkId: 'zcash-mainnet',
  accountIndex: 0
}

function seed(fill: number): Buffer {
  return Buffer.alloc(64, fill)
}

async function temporaryStore(maxStateBytes = 1_024): Promise<{
  directory: string
  store: ZcashStateStore
}> {
  const directory = await mkdtemp(join(tmpdir(), 'arx-zcash-state-'))
  return {
    directory,
    store: new ZcashStateStore(directory, { maxStateBytes })
  }
}

describe('Zcash encrypted native state', () => {
  it('round-trips state without writing plaintext or identifying context', async () => {
    const { store } = await temporaryStore()
    const keySeed = seed(7)
    const plaintext = Buffer.from(
      'spending-capable-zingo-state abandon abandon private material',
      'utf8'
    )
    try {
      await store.write(CONTEXT, keySeed, plaintext)
      const path = store.filePath(CONTEXT)
      const serialized = await readFile(path)
      const restored = await store.read(CONTEXT, keySeed)
      try {
        expect(serialized.subarray(0, 8).toString('ascii')).toBe('ARXZEC01')
        expect(serialized.includes(plaintext)).toBe(false)
        expect(path).not.toContain(CONTEXT.profileId)
        expect(path).not.toContain(CONTEXT.networkId)
        expect(restored).toEqual(plaintext)
      } finally {
        serialized.fill(0)
        restored?.fill(0)
      }
    } finally {
      keySeed.fill(0)
      plaintext.fill(0)
    }
  })

  it('derives a Zcash-only state secret bound to root seed and context', () => {
    const root = seed(2)
    const otherRoot = seed(3)
    const first = deriveZcashStateSecret(CONTEXT, root)
    const repeated = deriveZcashStateSecret(CONTEXT, root)
    const otherSeed = deriveZcashStateSecret(CONTEXT, otherRoot)
    try {
      expect(first.byteLength).toBe(64)
      expect(first).toEqual(repeated)
      expect(first).not.toEqual(root)
      expect(first).not.toEqual(otherSeed)
    } finally {
      root.fill(0)
      otherRoot.fill(0)
      first.fill(0)
      repeated.fill(0)
      otherSeed.fill(0)
    }
  })

  it('isolates a transaction-scoped recovery scan from ordinary wallet state', () => {
    const transactionContext: ZcashStateContext = {
      ...CONTEXT,
      scanTransactionId: 'ab'.repeat(32)
    }
    const root = seed(6)
    const ordinary = deriveZcashStateSecret(CONTEXT, root)
    const scoped = deriveZcashStateSecret(transactionContext, root)
    try {
      expect(zcashStateFileName(transactionContext)).not.toBe(
        zcashStateFileName(CONTEXT)
      )
      expect(scoped).not.toEqual(ordinary)
    } finally {
      root.fill(0)
      ordinary.fill(0)
      scoped.fill(0)
    }
  })

  it('binds authentication to seed, profile, and account', async () => {
    const { store } = await temporaryStore()
    const keySeed = seed(3)
    const plaintext = Buffer.from('bound state', 'utf8')
    await store.write(CONTEXT, keySeed, plaintext)
    const sourcePath = store.filePath(CONTEXT)

    const wrongContexts: ZcashStateContext[] = [
      { ...CONTEXT, profileId: 'fedcba9876543210fedcba98' },
      { ...CONTEXT, accountIndex: 1 }
    ]
    for (const wrongContext of wrongContexts) {
      await copyFile(sourcePath, store.filePath(wrongContext))
      await expect(store.read(wrongContext, keySeed)).rejects.toThrow(
        /failed authentication/iu
      )
    }

    const wrongSeed = seed(4)
    await expect(store.read(CONTEXT, wrongSeed)).rejects.toThrow(
      /failed authentication/iu
    )
    keySeed.fill(0)
    wrongSeed.fill(0)
    plaintext.fill(0)
  })

  it.each([0, 8, 20, 35])('rejects envelope tampering at byte %i', async (offset) => {
    const { store } = await temporaryStore()
    const keySeed = seed(9)
    await store.write(CONTEXT, keySeed, Buffer.from('tamper target', 'utf8'))
    const path = store.filePath(CONTEXT)
    const envelope = await readFile(path)
    envelope[offset] ^= 1
    await writeFile(path, envelope)
    envelope.fill(0)
    await expect(store.read(CONTEXT, keySeed)).rejects.toThrow(
      /authentication|file boundary/iu
    )
    keySeed.fill(0)
  })

  it('rejects empty and oversized state before creating a file', async () => {
    const { store } = await temporaryStore(16)
    const keySeed = seed(1)
    expect(() => store.write(CONTEXT, keySeed, Buffer.alloc(0))).toThrow(
      /outside/iu
    )
    expect(() => store.write(CONTEXT, keySeed, Buffer.alloc(17))).toThrow(
      /outside/iu
    )
    expect(await store.read(CONTEXT, keySeed)).toBeNull()
    keySeed.fill(0)
  })

  it('serializes writes so the final complete envelope wins', async () => {
    const { store } = await temporaryStore()
    const keySeed = seed(5)
    const first = Buffer.from('first state', 'utf8')
    const second = Buffer.from('second state', 'utf8')
    await Promise.all([
      store.write(CONTEXT, keySeed, first),
      store.write(CONTEXT, keySeed, second)
    ])
    const restored = await store.read(CONTEXT, keySeed)
    try {
      expect(restored).toEqual(second)
    } finally {
      keySeed.fill(0)
      first.fill(0)
      second.fill(0)
      restored?.fill(0)
    }
  })
})
