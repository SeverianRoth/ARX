import { messageWithIntent } from '@mysten/sui/cryptography'
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { SUI_TYPE_ARG } from '@mysten/sui/utils'
import { describe, expect, it } from 'vitest'

import { SUI_COIN_TYPE } from '../src/main/chains/sui/constants'
import {
  calculateSuiTransactionDigest,
  verifySuiSerializedSignature
} from '../src/main/chains/sui/transaction'
import {
  SUI_TEST_ADDRESS,
  SUI_TEST_MNEMONIC,
  SUI_TEST_PUBLIC_KEY
} from './fixtures/sui'

const WALLET_CORE_UNSIGNED =
  'AAACAAgQJwAAAAAAAAAgJZ/4B0q0Jcu0ifI24Y4I8D8aeFa998eih3vWT3OLUBUCAgABAQAAAQEDAAAAAAEBANV1rX8Y6UhGKlz2mPVk7zlKdSpx/sYkk6+KBVwBLA1QAQbywsjB2JZN8QGdZhbpcFcZvrq9kx2idVy5SM635olk7AIAAAAAAAAgYEVuxmf1zRBGdoDr+VDtMpIFF12s2Ua7I2ru1XyGF8/Vda1/GOlIRipc9pj1ZO85SnUqcf7GJJOvigVcASwNUAEAAAAAAAAA0AcAAAAAAAAA'
const WALLET_CORE_PRIVATE_KEY =
  '3823dce5288ab55dd1c00d97e91933c613417fdb282a0b8b01a7f5f5a533b266'
const WALLET_CORE_SIGNATURE =
  'APxPduNVvHj2CcRcHOtiP2aBR9qP3vO2Cb0g12PI64QofDB6ks33oqe/i/iCTLcop2rBrkczwrayZuJOdi7gvwNqfN7sFqdcD/Z4e8I1YQlGkDMCK7EOgmydRDqfH8C9jg=='
const WALLET_CORE_DIGEST =
  'HkPo6rYPyDY53x1MBszvSZVZyixVN7CHvCJGX381czAh'
const WALLET_CORE_INTENT_DATA =
  '000000000002000810270000000000000020259ff8074ab425cbb489f236e18e08f03f1a7856bdf7c7a2877bd64f738b50150202000101000001010300000000010100d575ad7f18e948462a5cf698f564ef394a752a71fec62493af8a055c012c0d500106f2c2c8c1d8964df1019d6616e9705719bebabd931da2755cb948ceb7e68964ec020000000000002060456ec667f5cd10467680ebf950ed329205175dacd946bb236aeed57c8617cfd575ad7f18e948462a5cf698f564ef394a752a71fec62493af8a055c012c0d500100000000000000d00700000000000000'

describe('Sui Ed25519 and transaction vectors', () => {
  it('matches the independent OneKey hardened BIP44 derivation vector', () => {
    expect(SUI_COIN_TYPE).toBe(SUI_TYPE_ARG)
    const keypair = Ed25519Keypair.deriveKeypair(
      SUI_TEST_MNEMONIC,
      "m/44'/784'/0'/0'/0'"
    )
    expect(Buffer.from(keypair.getPublicKey().toRawBytes()).toString('hex')).toBe(
      SUI_TEST_PUBLIC_KEY
    )
    expect(keypair.toSuiAddress()).toBe(SUI_TEST_ADDRESS)
  })

  it('keeps every Ed25519 path component hardened', () => {
    const keypair = Ed25519Keypair.deriveKeypair(
      SUI_TEST_MNEMONIC,
      "m/44'/784'/1'/0'/0'"
    )
    expect(Buffer.from(keypair.getPublicKey().toRawBytes()).toString('hex')).toBe(
      'b726c8b108e9b7a83c18ba5f2c173f6b571e975edc23bf4165a89bebb7877c52'
    )
    expect(keypair.toSuiAddress()).toBe(
      '0x0eb51856f9fdb0f662bcf182c1c7c936621c83ed669f433adc6daae1c75b2dcd'
    )
  })

  it('matches two pinned Wallet Core raw-key address vectors', () => {
    const first = Ed25519Keypair.fromSecretKey(
      Buffer.from(
        '088baa019f081d6eab8dff5c447f9ce2f83c1babf3d03686299eaf6a1e89156e',
        'hex'
      )
    )
    const second = Ed25519Keypair.fromSecretKey(
      new Uint8Array(32).fill(0x46)
    )
    expect(first.toSuiAddress()).toBe(
      '0x259ff8074ab425cbb489f236e18e08f03f1a7856bdf7c7a2877bd64f738b5015'
    )
    expect(second.toSuiAddress()).toBe(
      '0x870deb25d5c0a4d7250d52d5cd58dacca2d51eb2a120a979b13384cd52e21e1b'
    )
  })

  it('matches Wallet Core intent bytes, serialized signature, and typed digest', async () => {
    const bytes = Buffer.from(WALLET_CORE_UNSIGNED, 'base64')
    const keypair = Ed25519Keypair.fromSecretKey(
      Buffer.from(WALLET_CORE_PRIVATE_KEY, 'hex')
    )
    expect(
      Buffer.from(messageWithIntent('TransactionData', bytes)).toString('hex')
    ).toBe(WALLET_CORE_INTENT_DATA)
    const signed = await keypair.signTransaction(bytes)
    expect(signed.bytes).toBe(WALLET_CORE_UNSIGNED)
    expect(signed.signature).toBe(WALLET_CORE_SIGNATURE)
    expect(calculateSuiTransactionDigest(bytes)).toBe(WALLET_CORE_DIGEST)
    await expect(
      verifySuiSerializedSignature(
        bytes,
        Buffer.from(WALLET_CORE_SIGNATURE, 'base64'),
        keypair.toSuiAddress()
      )
    ).resolves.toBe(WALLET_CORE_SIGNATURE)
  })

  it('rejects a mutated signature and a mismatched sender', async () => {
    const bytes = Buffer.from(WALLET_CORE_UNSIGNED, 'base64')
    const signature = Buffer.from(WALLET_CORE_SIGNATURE, 'base64')
    signature[20] ^= 0x01
    await expect(
      verifySuiSerializedSignature(
        bytes,
        signature,
        Ed25519Keypair.fromSecretKey(
          Buffer.from(WALLET_CORE_PRIVATE_KEY, 'hex')
        ).toSuiAddress()
      )
    ).rejects.toMatchObject({ code: 'verification_failed' })
    await expect(
      verifySuiSerializedSignature(
        bytes,
        Buffer.from(WALLET_CORE_SIGNATURE, 'base64'),
        SUI_TEST_ADDRESS
      )
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })
})
