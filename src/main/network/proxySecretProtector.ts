import { safeStorage } from 'electron'

import type { ProxySecretProtector } from './proxyService'

export class ElectronProxySecretProtector implements ProxySecretProtector {
  async protect(value: string): Promise<string> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('Windows protected storage is unavailable')
    }
    return (await safeStorage.encryptStringAsync(value)).toString('base64')
  }

  async unprotect(value: string): Promise<string> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('Windows protected storage is unavailable')
    }
    const encrypted = Buffer.from(value, 'base64')
    if (encrypted.length === 0 || encrypted.toString('base64') !== value) {
      encrypted.fill(0)
      throw new Error('Saved proxy credentials are invalid')
    }
    try {
      return (await safeStorage.decryptStringAsync(encrypted)).result
    } finally {
      encrypted.fill(0)
    }
  }
}
