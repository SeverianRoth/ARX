import { vi, describe, expect, it } from 'vitest'

const writeFileAtomic = vi.hoisted(() => vi.fn())

vi.mock('write-file-atomic', () => ({ default: writeFileAtomic }))

import {
  deriveRailgunKeys,
  writeEncryptedRailgunJSON
} from '../src/main/privacy/railgunStorage'

function renameError(code: 'EACCES' | 'EBUSY' | 'EPERM'): Error {
  return Object.assign(new Error(`transient ${code}`), {
    code,
    syscall: 'rename'
  })
}

describe('Anonymous RAILGUN atomic storage writes', () => {
  it('retries transient destination rename contention', async () => {
    writeFileAtomic
      .mockRejectedValueOnce(renameError('EPERM'))
      .mockRejectedValueOnce(renameError('EBUSY'))
      .mockResolvedValueOnce(undefined)
    const keys = deriveRailgunKeys(
      new Uint8Array(32).fill(41),
      'anonymous-atomic-retry'
    )

    await expect(
      writeEncryptedRailgunJSON(
        'funding-operations.json.enc',
        keys.journalKey,
        'funding-operations',
        { version: 1 }
      )
    ).resolves.toBeUndefined()

    expect(writeFileAtomic).toHaveBeenCalledTimes(3)
    keys.wipe()
  })

  it('does not hide non-rename write failures', async () => {
    writeFileAtomic.mockReset()
    writeFileAtomic.mockRejectedValueOnce(
      Object.assign(new Error('disk full'), {
        code: 'ENOSPC',
        syscall: 'write'
      })
    )
    const keys = deriveRailgunKeys(
      new Uint8Array(32).fill(42),
      'anonymous-atomic-failure'
    )

    await expect(
      writeEncryptedRailgunJSON(
        'funding-operations.json.enc',
        keys.journalKey,
        'funding-operations',
        { version: 1 }
      )
    ).rejects.toThrow('disk full')

    expect(writeFileAtomic).toHaveBeenCalledTimes(1)
    keys.wipe()
  })
})
