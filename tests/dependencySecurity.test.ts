import { bigInt, u64 } from '@solana/buffer-layout-utils'
import {
  toBigIntBE,
  toBigIntLE,
  toBufferBE,
  toBufferLE
} from 'bigint-buffer'
import { describe, expect, it } from 'vitest'

describe('production dependency security shims', () => {
  it('uses the bounded pure-JavaScript bigint-buffer compatibility package', () => {
    expect(toBigIntLE(Buffer.from('efbeadde', 'hex'))).toBe(0xdeadbeefn)
    expect(toBigIntBE(Buffer.from('deadbeef', 'hex'))).toBe(0xdeadbeefn)
    expect(toBufferLE(0xdeadbeefn, 8)).toEqual(
      Buffer.from('efbeadde00000000', 'hex')
    )
    expect(toBufferBE(0xdeadbeefn, 8)).toEqual(
      Buffer.from('00000000deadbeef', 'hex')
    )
    expect(() => toBufferBE(0x100n, 1)).toThrow(/does not fit/u)
    expect(() => toBufferLE(-1n, 8)).toThrow(/negative/u)
    expect(() => toBigIntLE(Buffer.alloc(1024 * 1024 + 1))).toThrow(
      /conversion limit/u
    )
  })

  it('remains compatible with Solana fixed-width layouts', () => {
    const buffer = Buffer.alloc(24)
    expect(u64().encode(18_446_744_073_709_551_615n, buffer, 0)).toBe(8)
    expect(u64().decode(buffer, 0)).toBe(18_446_744_073_709_551_615n)
    expect(bigInt(16)().encode(2n ** 127n, buffer, 8)).toBe(16)
    expect(bigInt(16)().decode(buffer, 8)).toBe(2n ** 127n)
  })
})
