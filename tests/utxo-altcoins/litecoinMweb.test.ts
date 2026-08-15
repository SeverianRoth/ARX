import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { parseLitecoinTransaction } from '../../src/main/chains/utxo/litecoinTransaction'

// Litecoin mainnet block 3,151,361, fetched independently from Litecoin Space.
// The 0x08 payload marker is null, so this is the block's canonical HogEx.
const HOGEX_TXID =
  '6eaa1cab98b9fa7a881ff1ac55bf10f4002f4ae08fd20093b49dcd3b32b960a4'
const HOGEX_HEX =
  '02000000000801c196844142d570eff173e088eb55692a901df67147565d42de243e831eac6f6a0000000000ffffffff02eb90de5d6e2600002258207d29a07043c031da3bcf6b495a7d5500e3654f114f6166d01040f7679273785c5410aa000000000017a91489114a09592f0ad6aacca4606386d549b981e8e2870000000000'

// Complete Litecoin Core v0.21.2.1 vectors published independently at:
// https://qiita.com/shu-kob/items/1141bb90a84c32991185
const PEGIN_TXID =
  'ab038a763ad4c604093e6fe375628077ed77f7a8bdc916cd16ba02710ab8759c'
const MWEB_ONLY_TXID =
  'd65904953df67c326fa25289e6d07cbfcc21ca35c76c083fae5f5f52fb31d53f'
const MWEB_ONLY_KERNEL =
  '119d3c03e70edafb6ec0064485db29e875a797ea7d95ac664b7f20d958afeaa82f7d45fe08b2a9ddf4380c77d4bb070001927b7bfb8e2a2655f41e34932eae97f1e86fd16787d0c943be11708fd18813b3bd1cdb781d25d94b296654072796f719dfdbcd94cc5d9e445e4f96788a94b0dd4f580c94de6a47ba4cccc424b7c5b79509154054'

const PEGOUT_TXID =
  'acbb3a2956f01f09a7b5a1b4bf7258842b7ced9c15d0a7681a88ff5122395c7d'

function completeVector(txid: string, sha256: string): Buffer {
  const hex = readFileSync(
    new URL(`./fixtures/${txid}.hex`, import.meta.url),
    'utf8'
  ).trim()
  expect(hex).toMatch(/^[0-9a-f]+$/u)
  const encoded = Buffer.from(hex, 'hex')
  expect(createHash('sha256').update(encoded).digest('hex')).toBe(sha256)
  return encoded
}

function compactMwebVector(options: {
  flags: 8 | 9
  inputs?: string
  outputs?: string
  witnesses?: string
  kernel: string
  locktime?: string
  mwebInputs?: Uint8Array
  mwebOutputs?: Uint8Array
}): Buffer {
  return Buffer.concat([
    Buffer.from('02000000', 'hex'),
    Buffer.from([0, options.flags]),
    Buffer.from(options.inputs ?? '00', 'hex'),
    Buffer.from(options.outputs ?? '00', 'hex'),
    Buffer.from(options.witnesses ?? '', 'hex'),
    Buffer.from([1]),
    Buffer.alloc(64),
    Buffer.from(options.mwebInputs ?? [0]),
    Buffer.from(options.mwebOutputs ?? [0]),
    Buffer.from([1]),
    Buffer.from(options.kernel, 'hex'),
    Buffer.from(options.locktime ?? '00000000', 'hex')
  ])
}

describe('Litecoin MWEB transaction parser', () => {
  it('matches complete independent peg-in, MWEB-only, and peg-out vectors', () => {
    const pegIn = parseLitecoinTransaction(
      completeVector(
        PEGIN_TXID,
        '1226c5708a222d2b10fc2abcfa1c1a811bc25c65170779b3a03b623ad258bd63'
      )
    )
    expect(pegIn).toMatchObject({
      txid: PEGIN_TXID,
      hasMweb: true,
      isHogEx: false,
      isMwebOnly: false,
      mwebKernelCount: 1,
      mwebPegInAtomic: 334_005n
    })
    expect(pegIn.transaction.ins).toHaveLength(3)
    expect(pegIn.transaction.outs).toHaveLength(1)
    expect(pegIn.transaction.hasWitnesses()).toBe(true)

    const mwebOnly = parseLitecoinTransaction(
      completeVector(
        MWEB_ONLY_TXID,
        'ad030b7f4d8bfb1834961f7d22661949c73375aba937edf5c04d205e3c5b098c'
      )
    )
    expect(mwebOnly).toMatchObject({
      txid: MWEB_ONLY_TXID,
      isMwebOnly: true,
      mwebKernelCount: 1
    })

    const pegOut = parseLitecoinTransaction(
      completeVector(
        PEGOUT_TXID,
        'd4d6db37bf1c85ba2ccef7bdd2182dad8f940c77f5290053efdbbaac2fa866f8'
      )
    )
    expect(pegOut).toMatchObject({
      txid: PEGOUT_TXID,
      isMwebOnly: true,
      mwebKernelCount: 1
    })
    expect(pegOut.mwebPegOuts).toHaveLength(1)
    expect(pegOut.mwebPegOuts[0]).toMatchObject({ amountAtomic: 330_000n })
    expect(Buffer.from(pegOut.mwebPegOuts[0].scriptPubKey).toString('hex')).toBe(
      '001473237cd4e6375bded220db63c5118de52e3b24a3'
    )
  })

  it('parses a real HogEx and computes the no-MWEB txid', () => {
    const parsed = parseLitecoinTransaction(Buffer.from(HOGEX_HEX, 'hex'))

    expect(parsed).toMatchObject({
      txid: HOGEX_TXID,
      hasMweb: true,
      isHogEx: true,
      isMwebOnly: false,
      mwebInputCount: 0,
      mwebOutputCount: 0,
      mwebKernelCount: 0
    })
    expect(parsed.transaction.ins).toHaveLength(1)
    expect(parsed.transaction.outs.map((output) => output.value)).toEqual([
      42_255_463_125_227n,
      11_145_300n
    ])
  })

  it('rejects non-canonical MWEB option markers and trailing bytes', () => {
    const optionOffset = HOGEX_HEX.length / 2 - 5
    const nonCanonical = Buffer.from(HOGEX_HEX, 'hex')
    nonCanonical[optionOffset] = 2
    expect(() => parseLitecoinTransaction(nonCanonical)).toThrow(
      /optional marker is not canonical/iu
    )
    expect(() =>
      parseLitecoinTransaction(Buffer.from(`${HOGEX_HEX}00`, 'hex'))
    ).toThrow(/trailing bytes/iu)
  })

  it('consumes MWEB input/output structures exactly and rejects truncation', () => {
    const mwebInput = Buffer.alloc(164)
    mwebInput[0] = 1
    const mwebOutput = Buffer.alloc(840)
    mwebOutput[0] = 1
    const encoded = compactMwebVector({
      flags: 8,
      kernel: MWEB_ONLY_KERNEL,
      mwebInputs: mwebInput,
      mwebOutputs: mwebOutput
    })
    const parsed = parseLitecoinTransaction(encoded)
    expect(parsed.mwebInputCount).toBe(1)
    expect(parsed.mwebOutputCount).toBe(1)
    expect(() =>
      parseLitecoinTransaction(encoded.subarray(0, encoded.byteLength - 1))
    ).toThrow(/truncated/iu)
  })
})
