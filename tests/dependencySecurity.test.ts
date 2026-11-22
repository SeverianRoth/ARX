import { createRequire } from 'node:module'

import { bigInt, u64 } from '@solana/buffer-layout-utils'
import { Connection } from '@solana/web3.js'
import { Interface } from 'ethers'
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

  it('sends and decodes a Solana JSON-RPC request with the installed client', async () => {
    const connection = new Connection('http://127.0.0.1:8899', {
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init?.body))
        expect(request).toMatchObject({ jsonrpc: '2.0', method: 'getVersion', params: [] })
        return Response.json({ jsonrpc: '2.0', id: request.id, result: { 'solana-core': '1.18.0' } })
      }
    })
    await expect(connection.getVersion()).resolves.toEqual({ 'solana-core': '1.18.0' })
  })

  it('parses an Anchor workspace table through the SDK dependency', () => {
    const application = createRequire(import.meta.url)
    const anchor = createRequire(application.resolve('@coral-xyz/anchor'))
    const { parse } = anchor('toml')
    expect(parse('[provider]\ncluster = "localnet"\n[programs.localnet]\nfixture = "test"')).toEqual({
      provider: { cluster: 'localnet' },
      programs: { localnet: { fixture: 'test' } }
    })
  })

  it('preserves Uniswap V3 ABI selectors, calldata and indexed string topics', () => {
    const application = createRequire(import.meta.url)
    const uniswap = createRequire(application.resolve('@uniswap/v3-sdk'))
    const abi = ['function transfer(address to, uint256 amount)', 'event Note(string indexed label)']
    const sdk = new (uniswap('@ethersproject/abi').Interface)(abi)
    const reference = new Interface(abi)
    const args = ['0x0000000000000000000000000000000000000001', 42]
    expect(sdk.getSighash('transfer')).toBe('0xa9059cbb')
    expect(sdk.encodeFunctionData('transfer', args)).toBe(reference.encodeFunctionData('transfer', args))
    expect(sdk.encodeFilterTopics('Note', ['fixture'])).toEqual(reference.encodeFilterTopics('Note', ['fixture']))
  })
})
