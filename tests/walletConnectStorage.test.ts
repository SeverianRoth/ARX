import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { WalletConnectSecureStorage } from '../src/main/walletConnect/walletConnectStorage'
import type {
  DeviceKeyProtector,
  DeviceKeyUnwrapResult
} from '../src/main/wallet/walletVault'

class TestProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    return key.toString('base64')
  }

  async unwrapKey(wrappedKey: string): Promise<DeviceKeyUnwrapResult> {
    return {
      key: Buffer.from(wrappedKey, 'base64'),
      shouldRewrap: false
    }
  }
}

const createdDirectories: string[] = []

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(
    createdDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

async function fixture(): Promise<{ directory: string; file: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'arx-walletconnect-storage-'))
  createdDirectories.push(directory)
  return { directory, file: join(directory, 'walletconnect.json') }
}

describe('WalletConnect encrypted storage', () => {
  it('encrypts session material at rest and recovers it with the wrapped device key', async () => {
    const { file } = await fixture()
    const first = new WalletConnectSecureStorage(file, new TestProtector())
    await first.setItem('session', {
      topic: 'private-session-topic-marker',
      symmetricKey: 'private-symmetric-key-marker'
    })
    first.dispose()

    const serialized = await readFile(file, 'utf8')
    expect(serialized).not.toContain('private-session-topic-marker')
    expect(serialized).not.toContain('private-symmetric-key-marker')
    expect(serialized).toContain('aes-256-gcm')

    const recovered = new WalletConnectSecureStorage(file, new TestProtector())
    await expect(recovered.getItem('session')).resolves.toEqual({
      topic: 'private-session-topic-marker',
      symmetricKey: 'private-symmetric-key-marker'
    })
    recovered.dispose()
  })

  it('fails closed when ciphertext is modified', async () => {
    const { file } = await fixture()
    const storage = new WalletConnectSecureStorage(file, new TestProtector())
    await storage.setItem('session', { topic: 'topic' })
    storage.dispose()

    const persisted = JSON.parse(await readFile(file, 'utf8')) as {
      payload: { ciphertext: string }
    }
    const ciphertext = Buffer.from(persisted.payload.ciphertext, 'base64')
    ciphertext[0] ^= 1
    persisted.payload.ciphertext = ciphertext.toString('base64')
    await writeFile(file, JSON.stringify(persisted), 'utf8')

    const recovered = new WalletConnectSecureStorage(file, new TestProtector())
    await expect(recovered.getKeys()).rejects.toThrow(/unreadable/u)
    recovered.dispose()
  })

  it('rejects an oversized entry without corrupting the prior value', async () => {
    const { file } = await fixture()
    const storage = new WalletConnectSecureStorage(file, new TestProtector())
    await storage.setItem('session', { topic: 'retained' })

    await expect(
      storage.setItem('session', { payload: 'x'.repeat(4 * 1024 * 1024) })
    ).rejects.toThrow(/too large/u)
    await expect(storage.getItem('session')).resolves.toEqual({
      topic: 'retained'
    })
    storage.dispose()
  })
})
