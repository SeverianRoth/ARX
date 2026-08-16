import { entropyToMnemonic, wordlists } from 'bip39'
import { describe, expect, it } from 'vitest'

import {
  redactRailgunRecoveryMaterial,
  safeRailgunError
} from '../src/main/privacy/railgunError'

describe('RAILGUN error sanitization', () => {
  it('preserves ordinary provider diagnostics with twelve or more words', () => {
    const diagnostic =
      'The broadcaster rejected this transaction because its quoted fee no longer covers the current gas cost'

    expect(safeRailgunError(new Error(diagnostic))).toBe(diagnostic)
  })

  it('redacts a checksum-valid deterministic BIP39 test vector', () => {
    const mnemonic = entropyToMnemonic('00000000000000000000000000000000', wordlists.english)
    const diagnostic = `Provider echoed ${mnemonic} after rejecting the request`
    const sanitized = redactRailgunRecoveryMaterial(diagnostic)

    expect(sanitized).toBe(
      'Provider echoed [recovery material] after rejecting the request'
    )
    expect(sanitized).not.toContain(mnemonic)
  })

  it('still removes endpoints, paths, and private addresses', () => {
    const sanitized = safeRailgunError(
      new Error(
        `Failed at https://rpc.example/path from D:\\private\\runtime for 0zk${'a'.repeat(100)}`
      )
    )

    expect(sanitized).not.toContain('rpc.example')
    expect(sanitized).not.toContain('private')
    expect(sanitized).not.toContain(`0zk${'a'.repeat(100)}`)
  })
})
