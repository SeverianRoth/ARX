import { describe, expect, it } from 'vitest'

import { BITCOIN_CASH_DEFINITION } from '../../src/main/chains/bitcoinCash/module'
import { DOGECOIN_DEFINITION } from '../../src/main/chains/dogecoin/module'
import { LITECOIN_DEFINITION } from '../../src/main/chains/litecoin/module'
import {
  addressFromPublicKey,
  cashAddressToLegacy,
  decodeCashAddress,
  decodeUtxoAddress,
  encodeCashAddress
} from '../../src/main/chains/utxo/address'
import { parseCashTokenPrefix } from '../../src/main/chains/utxo/cashTokens'

const dogecoinMainnet = DOGECOIN_DEFINITION.networks['dogecoin-mainnet']
const litecoinMainnet = LITECOIN_DEFINITION.networks['litecoin-mainnet']
const bitcoinCashMainnet =
  BITCOIN_CASH_DEFINITION.networks['bitcoin-cash-mainnet']

function publicKey(hex: string): Uint8Array {
  return Buffer.from(hex, 'hex')
}

function bytes(hex: string): Uint8Array {
  return Buffer.from(hex, 'hex')
}

function expectInvalidAddress(action: () => unknown, message?: RegExp): void {
  expect(action).toThrowError(
    expect.objectContaining({
      code: 'invalid_address'
    })
  )
  if (message) expect(action).toThrow(message)
}

describe('Dogecoin address vectors', () => {
  it('matches the pinned independent BIP44 public-key vector', () => {
    const derived = addressFromPublicKey(
      DOGECOIN_DEFINITION,
      dogecoinMainnet,
      publicKey(
        '028df5c5ff4af74130220bc00d3ec5a6c08a587f7bf9038be679e47980a63ff871'
      ),
      'legacy'
    )

    expect(derived).toBe('DTdKu8YgcxoXyjFCDtCeKimaZzsK27rcwT')
    expect(
      decodeUtxoAddress(DOGECOIN_DEFINITION, dogecoinMainnet, derived)
    ).toMatchObject({
      normalizedAddress: 'DTdKu8YgcxoXyjFCDtCeKimaZzsK27rcwT',
      outputKind: 'p2pkh'
    })
  })

  it('rejects unsupported formats, malformed checksums, and other networks', () => {
    expectInvalidAddress(() =>
      addressFromPublicKey(
        DOGECOIN_DEFINITION,
        dogecoinMainnet,
        publicKey(
          '028df5c5ff4af74130220bc00d3ec5a6c08a587f7bf9038be679e47980a63ff871'
        ),
        'native-segwit'
      )
    )
    expectInvalidAddress(() =>
      decodeUtxoAddress(
        DOGECOIN_DEFINITION,
        dogecoinMainnet,
        'DTdKu8YgcxoXyjFCDtCeKimaZzsK27rcwU'
      )
    )
    expectInvalidAddress(
      () =>
        decodeUtxoAddress(
          DOGECOIN_DEFINITION,
          dogecoinMainnet,
          'LW6HjAU6GL9fK2LZWUA6VZCzomTdrpx3nr'
        ),
      /different network/iu
    )
  })
})

describe('Litecoin address vectors and MWEB rejection', () => {
  it('matches independent legacy, nested SegWit, and native SegWit vectors', () => {
    expect(
      addressFromPublicKey(
        LITECOIN_DEFINITION,
        litecoinMainnet,
        publicKey(
          '03b49081a4d7ad24b20e209bc6fe10491aadb5607777baf0509a036cce96025db0'
        ),
        'legacy'
      )
    ).toBe('LW6HjAU6GL9fK2LZWUA6VZCzomTdrpx3nr')

    expect(
      addressFromPublicKey(
        LITECOIN_DEFINITION,
        litecoinMainnet,
        publicKey(
          '039987a37562a942b11dd5401fc66688e61789469379435fdd5f7760ece8e4ff53'
        ),
        'nested-segwit'
      )
    ).toBe('MCtPFWzDadmSdGAJXnrE4KpcHTuMpqn14m')

    expect(
      addressFromPublicKey(
        LITECOIN_DEFINITION,
        litecoinMainnet,
        publicKey(
          '030fc2fdd1a0b5d43b31227a4b1cd57e7d35a6edc93fb12f9315e67762abeb8be0'
        ),
        'native-segwit'
      )
    ).toBe('ltc1q3m3ujh350qrqdl33pv7pjw0d0m9qnm6qjcjpga')
  })

  it('decodes official locking-script vectors for all supported formats', () => {
    const legacy = decodeUtxoAddress(
      LITECOIN_DEFINITION,
      litecoinMainnet,
      'LgKiekick9Ka7gYoYzAWGrEq8rFBJzYiyf'
    )
    expect(legacy.outputKind).toBe('p2pkh')
    expect(Buffer.from(legacy.scriptPubKey).toString('hex')).toBe(
      '76a914e771c6695c5dd189ccc4ef00cd0f3db3096d79bd88ac'
    )

    const nested = decodeUtxoAddress(
      LITECOIN_DEFINITION,
      litecoinMainnet,
      'MHhghmmCTASDnuwpgsPUNJVPTFaj61GzaG'
    )
    expect(nested.outputKind).toBe('p2sh')
    expect(Buffer.from(nested.scriptPubKey).toString('hex')).toBe(
      'a9146b85b3dac9340f36b9d32bbacf2ffcb0851ef17987'
    )

    const native = decodeUtxoAddress(
      LITECOIN_DEFINITION,
      litecoinMainnet,
      'ltc1qs32zgdhe2tpzcnz55r7d9jvhce33063sfht3q0'
    )
    expect(native.outputKind).toBe('p2wpkh')
    expect(Buffer.from(native.scriptPubKey).toString('hex')).toBe(
      '001484542436f952c22c4c54a0fcd2c997c66317ea30'
    )
  })

  it('accepts Litecoin Taproot recipients but does not derive Taproot accounts', () => {
    const taproot =
      'ltc1pqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs8khnlu'
    const decoded = decodeUtxoAddress(
      LITECOIN_DEFINITION,
      litecoinMainnet,
      taproot
    )

    expect(decoded).toMatchObject({
      normalizedAddress: taproot,
      outputKind: 'p2tr'
    })
    expect(Buffer.from(decoded.scriptPubKey).toString('hex')).toBe(
      `5120${'01'.repeat(32)}`
    )
  })

  it('accepts the older Litecoin P2SH recipient prefix without generating it', () => {
    const oldPrefix = decodeUtxoAddress(
      LITECOIN_DEFINITION,
      litecoinMainnet,
      '35ZqQJcBQMZ1rsv8aSuJ2wkC7ohUCQMJbT'
    )

    expect(oldPrefix.outputKind).toBe('p2sh')
    expect(oldPrefix.normalizedAddress).toBe('35ZqQJcBQMZ1rsv8aSuJ2wkC7ohUCQMJbT')
  })

  it('rejects official mainnet MWEB samples explicitly', () => {
    const mainnetMweb =
      'ltcmweb1qq20e2arnhvxw97katjkmsd35agw3capxjkrkh7dk8d30rczm8ypxuq329nwh2twmchhqn3jqh7ua4ps539f6aazh79jy76urqht4qa59ts3at6gf'
    expectInvalidAddress(
      () =>
        decodeUtxoAddress(
          LITECOIN_DEFINITION,
          litecoinMainnet,
          mainnetMweb
        ),
      /MWEB addresses are not supported/iu
    )
  })

  it('rejects malformed checksums and network-mismatched SegWit/Base58 addresses', () => {
    expectInvalidAddress(() =>
      decodeUtxoAddress(
        LITECOIN_DEFINITION,
        litecoinMainnet,
        'ltc1q3m3ujh350qrqdl33pv7pjw0d0m9qnm6qjcjpgq'
      )
    )
    expectInvalidAddress(
      () =>
        decodeUtxoAddress(
          LITECOIN_DEFINITION,
          litecoinMainnet,
          'bc1qhkfq3zahaqkkzx5mjnamwjsfpq2jk7z00ppggv'
        ),
      /different network/iu
    )
    expectInvalidAddress(
      () =>
        decodeUtxoAddress(
          LITECOIN_DEFINITION,
          litecoinMainnet,
          'DTdKu8YgcxoXyjFCDtCeKimaZzsK27rcwT'
        ),
      /different network/iu
    )
  })
})

describe('Bitcoin Cash CashAddr and legacy conversion', () => {
  it('matches the pinned independent BIP44 public-key vector', () => {
    const address = addressFromPublicKey(
      BITCOIN_CASH_DEFINITION,
      bitcoinCashMainnet,
      publicKey(
        '023342708de6a3557949806aa20f4a2d37e4e3e8a3314ebc211e0ef99b98234763'
      ),
      'legacy'
    )

    expect(address).toBe(
      'bitcoincash:qpj2p3ykvwktp9uvx5dpkq3uv3zqd5n67qcjtlynnp'
    )
  })

  it('round-trips known CashAddr, prefixless, and legacy P2PKH forms', () => {
    const cashAddress =
      'bitcoincash:qruxj7zq6yzpdx8dld0e9hfvt7u47zrw9gfr5hy0vh'
    const prefixless = cashAddress.slice('bitcoincash:'.length)
    const legacy = '1PeUvjuxyf31aJKX6kCXuaqxhmG78ZUdL1'

    expect(cashAddressToLegacy(cashAddress, bitcoinCashMainnet)).toBe(legacy)
    expect(
      decodeUtxoAddress(
        BITCOIN_CASH_DEFINITION,
        bitcoinCashMainnet,
        prefixless
      ).normalizedAddress
    ).toBe(cashAddress)
    expect(
      decodeUtxoAddress(
        BITCOIN_CASH_DEFINITION,
        bitcoinCashMainnet,
        legacy
      ).normalizedAddress
    ).toBe(cashAddress)
  })

  it('encodes known P2PKH and P2SH script-hash vectors', () => {
    expect(
      encodeCashAddress(
        'bitcoincash',
        'p2pkh',
        bytes('6cfa0e96c34fce09c0e4e671fcd43338c14812e5')
      )
    ).toBe('bitcoincash:qpk05r5kcd8uuzwqunn8rlx5xvuvzjqju5rch3tc0u')

    const p2sh = encodeCashAddress(
      'bitcoincash',
      'p2sh',
      bytes('b9604b7820876bc510009b8247316c4b801aff8a')
    )
    expect(p2sh).toBe(
      'bitcoincash:pzukqjmcyzrkh3gsqzdcy3e3d39cqxhl3g0f405k5l'
    )
    expect(
      Buffer.from(
        decodeUtxoAddress(
          BITCOIN_CASH_DEFINITION,
          bitcoinCashMainnet,
          p2sh
        ).scriptPubKey
      ).toString('hex')
    ).toBe('a914b9604b7820876bc510009b8247316c4b801aff8a87')
  })

  it('accepts the official BCHN P2SH32 vector without legacy conversion', () => {
    const address =
      'bitcoincash:pwqwzrf7z06m7nn58tkdjyxqfewanlhyrpxysack85xvf3mt0rv02l9dxc5uf'
    const hash =
      '80e10d3e13f5bf4e743aecd910c04e5dd9fee4184c4877163d0cc4c76b78d8f5'
    const decoded = decodeUtxoAddress(
      BITCOIN_CASH_DEFINITION,
      bitcoinCashMainnet,
      address
    )

    expect(decoded).toMatchObject({
      normalizedAddress: address,
      outputKind: 'p2sh32'
    })
    expect(Buffer.from(decoded.scriptPubKey).toString('hex')).toBe(
      `aa20${hash}87`
    )
    expect(encodeCashAddress('bitcoincash', 'p2sh', bytes(hash))).toBe(address)
    expectInvalidAddress(
      () => cashAddressToLegacy(address, bitcoinCashMainnet),
      /no legacy Base58 representation/iu
    )
  })

  it('rejects nonstandard CashAddr hash lengths even with valid checksums', () => {
    expectInvalidAddress(
      () =>
        decodeCashAddress(
          encodeCashAddress('bitcoincash', 'p2pkh', new Uint8Array(32)),
          'bitcoincash'
        ),
      /hash length is unsupported/iu
    )
    expectInvalidAddress(
      () =>
        decodeCashAddress(
          encodeCashAddress('bitcoincash', 'p2sh', new Uint8Array(24)),
          'bitcoincash'
        ),
      /hash length is unsupported/iu
    )
  })

  it('normalizes all-uppercase CashAddr but rejects mixed case', () => {
    const lower =
      'bitcoincash:qruxj7zq6yzpdx8dld0e9hfvt7u47zrw9gfr5hy0vh'

    expect(
      decodeCashAddress(lower.toUpperCase(), 'bitcoincash').normalizedAddress
    ).toBe(lower)
    expectInvalidAddress(() =>
      decodeCashAddress(
        'bitcoincash:Qruxj7zq6yzpdx8dld0e9hfvt7u47zrw9gfr5hy0vh',
        'bitcoincash'
      )
    )
  })

  it('rejects wrong prefixes, networks, checksums, characters, and compressed-key violations', () => {
    expectInvalidAddress(
      () =>
        decodeCashAddress(
          'ecash:pqx578nanz2h2estzmkr53zqdg6qt8xyqvh683mrz0',
          'bitcoincash'
        ),
      /different network/iu
    )
    expectInvalidAddress(() =>
      decodeCashAddress(
        'bitcoincash:pqx578nanz2h2estzmkr53zqdg6qt8xyqvffffffff',
        'bitcoincash'
      )
    )
    expectInvalidAddress(() =>
      decodeCashAddress(
        'bitcoincash:poi578nanz2h2estzmkr53zqdg6qt8xyqvwhn6qeyc',
        'bitcoincash'
      )
    )
    expectInvalidAddress(
      () =>
        decodeCashAddress(
          'bitcoincash:zr7fzmep8g7h7ymfxy74lgc0v950j3r295z4y4gq0v',
          'bitcoincash'
        ),
      /type is unsupported/iu
    )
    expectInvalidAddress(() =>
      addressFromPublicKey(
        BITCOIN_CASH_DEFINITION,
        bitcoinCashMainnet,
        new Uint8Array(65),
        'legacy'
      )
    )
  })
})

describe('CashTokens prefix parser', () => {
  const category =
    '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'
  const reversedCategory =
    '1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100'
  const p2pkh =
    '76a9146cfa0e96c34fce09c0e4e671fcd43338c14812e588ac'

  it('leaves ordinary locking bytecode token-free and unchanged', () => {
    const script = bytes(p2pkh)
    const result = parseCashTokenPrefix(script)

    expect(result.status).toBe('none')
    expect(Buffer.from(result.lockingBytecode).toString('hex')).toBe(p2pkh)
  })

  it('parses a fungible-token prefix and strips it from locking bytecode', () => {
    const result = parseCashTokenPrefix(
      bytes(`ef${category}102a${p2pkh}`)
    )

    expect(result.status).toBe('present')
    expect(result.categoryHex).toBe(reversedCategory)
    expect(result.amount).toBe(42n)
    expect(result.nftCapability).toBeUndefined()
    expect(result.commitmentHex).toBeUndefined()
    expect(Buffer.from(result.lockingBytecode).toString('hex')).toBe(p2pkh)
  })

  it('parses NFT capability, commitment, and minimally encoded amount', () => {
    const result = parseCashTokenPrefix(
      bytes(`ef${category}71030102fffdfd0051`)
    )

    expect(result.status).toBe('present')
    expect(result.categoryHex).toBe(reversedCategory)
    expect(result.amount).toBe(253n)
    expect(result.nftCapability).toBe('mutable')
    expect(result.commitmentHex).toBe('0102ff')
    expect(Buffer.from(result.lockingBytecode).toString('hex')).toBe('51')
  })

  it.each([
    ['truncated category', 'ef'],
    ['reserved bit', `ef${category}9051`],
    ['empty prefix', `ef${category}0051`],
    ['zero amount', `ef${category}100051`],
    ['missing locking bytecode', `ef${category}102a`],
    ['non-minimal amount CompactSize', `ef${category}10fd010051`],
    ['commitment without NFT', `ef${category}40015151`],
    ['unknown NFT capability', `ef${category}2351`]
  ])('marks %s as malformed and preserves all bytes', (_name, scriptHex) => {
    const result = parseCashTokenPrefix(bytes(scriptHex))

    expect(result.status).toBe('malformed')
    expect(Buffer.from(result.lockingBytecode).toString('hex')).toBe(scriptHex)
  })
})
