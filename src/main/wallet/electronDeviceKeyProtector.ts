import { safeStorage } from 'electron'

import type {
  DeviceKeyProtector,
  DeviceKeyUnwrapResult
} from './walletVault'

const DEVICE_KEY_BYTES = 32

export class ElectronDeviceKeyProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    if (key.length !== DEVICE_KEY_BYTES) {
      throw new Error('ARX device keys must contain exactly 32 bytes')
    }
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('Windows protected storage is unavailable')
    }
    return (await safeStorage.encryptStringAsync(key.toString('base64'))).toString(
      'base64'
    )
  }

  async unwrapKey(wrappedKey: string): Promise<DeviceKeyUnwrapResult> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('Windows protected storage is unavailable')
    }
    const encrypted = Buffer.from(wrappedKey, 'base64')
    if (
      encrypted.length === 0 ||
      encrypted.toString('base64') !== wrappedKey
    ) {
      encrypted.fill(0)
      throw new Error('ARX contains an invalid Windows-wrapped device key')
    }
    let result: Awaited<ReturnType<typeof safeStorage.decryptStringAsync>>
    try {
      result = await safeStorage.decryptStringAsync(encrypted)
    } finally {
      encrypted.fill(0)
    }
    const key = Buffer.from(result.result, 'base64')
    if (
      key.length !== DEVICE_KEY_BYTES ||
      key.toString('base64') !== result.result
    ) {
      key.fill(0)
      throw new Error('Windows returned an invalid ARX device key')
    }
    return {
      key,
      shouldRewrap: result.shouldReEncrypt
    }
  }
}
