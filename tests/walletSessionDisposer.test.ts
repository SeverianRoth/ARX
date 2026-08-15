import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { WalletEngine } from '../src/main/wallet/engine'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import {
  type DeviceKeyProtector,
  WalletVaultStore
} from '../src/main/wallet/walletVault'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const directories: string[] = []

class TestDeviceKeyProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    return key.toString('base64')
  }

  async unwrapKey(wrappedKey: string): Promise<{ key: Buffer }> {
    return { key: Buffer.from(wrappedKey, 'base64') }
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('wallet session extension cleanup', () => {
  it('awaits registered cleanup before clearing wallet entropy', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-session-disposer-'))
    directories.push(directory)
    const engine = new WalletEngine(
      new PublicStateStore(join(directory, 'state.json')),
      new WalletVaultStore(
        join(directory, 'wallet-vault.json'),
        new TestDeviceKeyProtector(),
        { memoryKiB: 8_192, passes: 1, parallelism: 1, tagLength: 32 }
      )
    )
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const disposer = vi.fn(async () => {
      expect(engine.getSessionEntropy()).toHaveLength(16)
      await Promise.resolve()
    })
    const unregister = engine.registerSessionDisposer(disposer)

    await engine.lockWallet()
    expect(disposer).toHaveBeenCalledTimes(1)
    expect(() => engine.getSessionEntropy()).toThrow('Wallet is locked')

    unregister()
    await engine.unlockWallet({ method: 'device' })
    await engine.lockWallet()
    expect(disposer).toHaveBeenCalledTimes(1)
  })
})
