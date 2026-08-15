import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createPersistentRailgunArtifactStore,
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  resolveRailgunArtifactPath,
  writeEncryptedRailgunJSON,
  type RailgunArtifactStoreLike
} from '../src/main/privacy/railgunStorage'

const testDirectories: string[] = []

async function testDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'arx-railgun-storage-'))
  testDirectories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    testDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('Anonymous RAILGUN persistent storage', () => {
  it('derives deterministic domain-separated keys from Anonymous entropy', () => {
    const entropy = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    const first = deriveRailgunKeys(entropy, 'anonymous-profile-01234567')
    const second = deriveRailgunKeys(entropy, 'anonymous-profile-01234567')

    expect(first.databaseEncryptionKey).toBe(second.databaseEncryptionKey)
    expect(first.stateKey.equals(second.stateKey)).toBe(true)
    expect(first.journalKey.equals(second.journalKey)).toBe(true)
    expect(first.stateKey.equals(first.journalKey)).toBe(false)
    expect(first.databaseEncryptionKey).not.toBe(first.stateKey.toString('hex'))

    first.wipe()
    second.wipe()
    expect(first.stateKey.every((byte) => byte === 0)).toBe(true)
    expect(first.journalKey.every((byte) => byte === 0)).toBe(true)
  })

  it('authenticates encrypted records while permitting backup relocation', async () => {
    const directory = await testDirectory()
    const source = join(directory, 'profile-a', 'state.json')
    const restored = join(directory, 'profile-restored', 'state.json')
    const keys = deriveRailgunKeys(
      Uint8Array.from({ length: 32 }, (_, index) => 255 - index),
      'anonymous-profile-89abcdef'
    )
    const value = { walletId: 'private-wallet-id', block: 12_345_678 }

    await writeEncryptedRailgunJSON(source, keys.stateKey, 'wallet-state', value)
    await expect(
      readEncryptedRailgunJSON(source, keys.stateKey, 'wallet-state')
    ).resolves.toEqual(value)

    await expect(
      readEncryptedRailgunJSON(source, keys.journalKey, 'wallet-state')
    ).rejects.toThrow('could not be authenticated')
    await expect(
      readEncryptedRailgunJSON(source, keys.stateKey, 'operation-journal')
    ).rejects.toThrow('could not be authenticated')

    await mkdir(join(directory, 'profile-restored'), { recursive: true })
    await copyFile(source, restored)
    await expect(
      readEncryptedRailgunJSON(restored, keys.stateKey, 'wallet-state')
    ).resolves.toEqual(value)

    const serialized = await readFile(source, 'utf8')
    expect(serialized).not.toContain('private-wallet-id')
    expect(serialized).not.toContain('12345678')
    keys.wipe()
  })

  it('confines every artifact path to the persistent Anonymous directory', async () => {
    const directory = await testDirectory()
    expect(resolveRailgunArtifactPath(directory, 'zkey/01/test.zkey')).toBe(
      join(directory, 'zkey', '01', 'test.zkey')
    )

    for (const path of [
      '',
      '.',
      '..',
      '../outside',
      'zkey/../outside',
      '/absolute',
      'C:/absolute',
      'zkey\\outside',
      'zkey//outside',
      'zkey/./outside',
      'zkey\0outside'
    ]) {
      expect(() => resolveRailgunArtifactPath(directory, path)).toThrow()
    }
  })

  it('round-trips proving artifacts without using a temporary store', async () => {
    const directory = await testDirectory()
    class TestArtifactStore implements RailgunArtifactStoreLike {
      constructor(
        readonly get: RailgunArtifactStoreLike['get'],
        readonly store: RailgunArtifactStoreLike['store'],
        readonly exists: RailgunArtifactStoreLike['exists']
      ) {}
    }
    const store = createPersistentRailgunArtifactStore(
      TestArtifactStore,
      join(directory, 'anonymous', 'railgun', 'artifacts')
    )

    await expect(store.exists('zkey/01/test.zkey')).resolves.toBe(false)
    await store.store(
      'zkey/01',
      'zkey/01/test.zkey',
      new Uint8Array([1, 2, 3, 4])
    )
    await expect(store.exists('zkey/01/test.zkey')).resolves.toBe(true)
    await expect(store.get('zkey/01/test.zkey')).resolves.toEqual(
      Buffer.from([1, 2, 3, 4])
    )
    await expect(
      store.store('zkey/01', 'zkey/02/wrong.zkey', 'forbidden')
    ).rejects.toThrow('does not match its directory')
  })
})
