import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk/base'
import { derivePath } from 'ed25519-hd-key'
import { mnemonicToSeedSync } from 'bip39'
import { describe, expect, it } from 'vitest'

import {
  STELLAR_INT64_MAX,
  addStellarAmounts,
  parseStellarAtomic,
  stellarAtomicToDecimal,
  stellarDecimalToAtomic
} from '../src/main/chains/stellar/amount'
import {
  createStellarMemo,
  decodeStellarAddress,
  encodeStellarMuxedAddress,
  inspectStellarEnvelopeVector
} from '../src/main/chains/stellar/codec'
import { stellarDerivationPath } from '../src/main/chains/stellar/network'
import { calculateStellarReserve } from '../src/main/chains/stellar/reserve'
import {
  STELLAR_VECTOR_SOURCE,
  STELLAR_VECTOR_SEED_HEX
} from './fixtures/stellar'
import { verifyDeterministicVectors } from '../src/main/chains/foundation/testing/vectors'

const SEP5_MNEMONIC =
  'illness spike retreat truth genius clock brain pass fit cave bargain toe'
const SEP5_SEED_HEX =
  'e4a5a632e70943ae7f07659df1332160937fad82587216a4c64315a0fb39497ee4a01f76ddab4cba68147977f3a147b6ad584c41808e8238a07f6cc4b582f186'

const WALLET_CORE_TEXT_XDR =
  'AAAAAAmpZryqzBA+OIlrquP4wvBsIf1H3U+GT/DTP5gZ31yiAAAD6AAAAAAAAAACAAAAAAAAAAEAAAANSGVsbG8sIHdvcmxkIQAAAAAAAAEAAAAAAAAAAQAAAADFgLYxeg6zm/f81Po8Gf2rS4m7q79hCV7kUFr27O16rgAAAAAAAAAAAJiWgAAAAAAAAAABGd9cogAAAEBQQldEkYJ6rMvOHilkwFCYyroGGUvrNeWVqr/sn3iFFqgz91XxgUT0ou7bMSPRgPROfBYDfQCFfFxbcDPrrCwB'
const WALLET_CORE_ID_XDR =
  'AAAAAAmpZryqzBA+OIlrquP4wvBsIf1H3U+GT/DTP5gZ31yiAAAD6AAAAAAAAAACAAAAAAAAAAIAAAAASZYC0gAAAAEAAAAAAAAAAQAAAADFgLYxeg6zm/f81Po8Gf2rS4m7q79hCV7kUFr27O16rgAAAAAAAAAAAJiWgAAAAAAAAAABGd9cogAAAEAOJ8wwCizQPf6JmkCsCNZolQeqet2qN7fgLUUQlwx3TNzM0+/GJ6Qc2faTybjKy111rE60IlnfaPeMl/nyxKIB'
const WALLET_CORE_HASH_XDR =
  'AAAAAAmpZryqzBA+OIlrquP4wvBsIf1H3U+GT/DTP5gZ31yiAAAD6AAAAAAAAAACAAAAAAAAAAMxX1vbdtB4xDuKwAZOSgFkYSsfznfIaTRb/JTHWJTt0wAAAAEAAAAAAAAAAQAAAADFgLYxeg6zm/f81Po8Gf2rS4m7q79hCV7kUFr27O16rgAAAAAAAAAAAJiWgAAAAAAAAAABGd9cogAAAECIyh1BG+hER5W+dgHDKe49X6VEYRWIjajM4Ufq3DUG/yw7Xv1MMF4eax3U0TRi7Qwj2fio/DRD3+/Ljtvip2MD'
const WALLET_CORE_RETURN_XDR =
  'AAAAAAmpZryqzBA+OIlrquP4wvBsIf1H3U+GT/DTP5gZ31yiAAAD6AAAAAAAAAACAAAAAAAAAAQxX1vbdtB4xDuKwAZOSgFkYSsfznfIaTRb/JTHWJTt0wAAAAEAAAAAAAAAAQAAAADFgLYxeg6zm/f81Po8Gf2rS4m7q79hCV7kUFr27O16rgAAAAAAAAAAAJiWgAAAAAAAAAABGd9cogAAAEBd77iui04quoaoWMfeJO06nRfn3Z9bptbAj7Ol44j3ApU8c9dJwVhJbQ7La4mKgIkYviEhGx3AIulFYCkokb8M'

describe('Stellar SEP-0005 and StrKey vectors', () => {
  it('matches independent SEP-0005 account and secret StrKey vectors', async () => {
    const seed = mnemonicToSeedSync(SEP5_MNEMONIC)
    expect(seed.toString('hex')).toBe(SEP5_SEED_HEX)
    const vectors = [
      {
        name: 'SEP-0005 account 0',
        input: { accountIndex: 0 },
        expected: {
          address: 'GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6',
          secret: 'SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN'
        }
      },
      {
        name: 'SEP-0005 account 1',
        input: { accountIndex: 1 },
        expected: {
          address: 'GBAW5XGWORWVFE2XTJYDTLDHXTY2Q2MO73HYCGB3XMFMQ562Q2W2GJQX',
          secret: 'SCEPFFWGAG5P2VX5DHIYK3XEMZYLTYWIPWYEKXFHSK25RVMIUNJ7CTIS'
        }
      }
    ]
    await expect(
      verifyDeterministicVectors({
        vectors,
        execute: ({ accountIndex }) => {
          const path = stellarDerivationPath(accountIndex)
          const derived = derivePath(path, seed.toString('hex'))
          const keypair = Keypair.fromRawEd25519Seed(derived.key)
          return { address: keypair.publicKey(), secret: keypair.secret() }
        }
      })
    ).resolves.toHaveLength(2)
    expect(stellarDerivationPath(0)).toBe("m/44'/148'/0'")
    expect(() => stellarDerivationPath(-1)).toThrow(/account index/u)
  })

  it('validates G and M StrKeys including official muxed-account examples', () => {
    expect(decodeStellarAddress(STELLAR_VECTOR_SOURCE)).toEqual({
      kind: 'account',
      address: STELLAR_VECTOR_SOURCE,
      baseAddress: STELLAR_VECTOR_SOURCE
    })
    const base = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ'
    expect(encodeStellarMuxedAddress(base, '0')).toBe(
      'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ'
    )
    const muxed420 = encodeStellarMuxedAddress(base, '420')
    expect(muxed420).toBe(
      'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAABUTGI4'
    )
    expect(decodeStellarAddress(muxed420)).toMatchObject({
      kind: 'muxed',
      baseAddress: base,
      muxedId: '420'
    })
    expect(() =>
      decodeStellarAddress(`${STELLAR_VECTOR_SOURCE.slice(0, -1)}A`)
    ).toThrow(/G-account or M-muxed/u)
    const secret = Keypair.fromRawEd25519Seed(
      Buffer.from(STELLAR_VECTOR_SEED_HEX, 'hex')
    ).secret()
    expect(() => decodeStellarAddress(secret)).toThrow(/G-account or M-muxed/u)
  })
})

describe('Stellar amount, memo, reserve, XDR, signature, and hash vectors', () => {
  it('converts seven-decimal amounts exactly and rejects fractional/overflow loss', () => {
    expect(stellarDecimalToAtomic('1.0000001')).toBe(10_000_001n)
    expect(stellarAtomicToDecimal('10000001')).toBe('1.0000001')
    expect(stellarAtomicToDecimal('10000000', { trim: true })).toBe('1')
    expect(parseStellarAtomic(STELLAR_INT64_MAX.toString())).toBe(
      STELLAR_INT64_MAX
    )
    expect(() => stellarDecimalToAtomic('0.00000001')).toThrow(/base-unit/u)
    expect(() => parseStellarAtomic('9223372036854775808')).toThrow(/limit/u)
    expect(() => parseStellarAtomic('1e7')).toThrow(/base-unit/u)
    expect(() => addStellarAmounts(-1n, 1n)).toThrow(/must not be negative/u)
  })

  it('enforces text, ID, hash, and return-memo protocol boundaries', () => {
    expect(createStellarMemo({ type: 'text', value: 'é'.repeat(14) }).type).toBe(
      'text'
    )
    expect(() =>
      createStellarMemo({ type: 'text', value: `${'a'.repeat(27)}é` })
    ).toThrow(/28 UTF-8 bytes/u)
    expect(createStellarMemo({ type: 'id', value: '18446744073709551615' }).type).toBe(
      'id'
    )
    expect(() =>
      createStellarMemo({ type: 'id', value: '18446744073709551616' })
    ).toThrow(/limit/u)
    const hash = '31'.repeat(32)
    expect(createStellarMemo({ type: 'hash', value: hash }).type).toBe('hash')
    expect(createStellarMemo({ type: 'return', value: hash }).type).toBe('return')
    expect(() => createStellarMemo({ type: 'hash', value: '31'.repeat(31) })).toThrow(
      /32 hexadecimal bytes/u
    )
    expect(() =>
      createStellarMemo({ type: 'unsupported' as 'none' })
    ).toThrow(/memo type is unsupported/u)
  })

  it('accounts for sponsored reserves and native selling liabilities', () => {
    expect(
      calculateStellarReserve(
        {
          subentry_count: 3,
          num_sponsoring: 2,
          num_sponsored: 1,
          balances: [
            {
              asset_type: 'native',
              balance: '10.0000000',
              selling_liabilities: '0.2500000'
            }
          ]
        },
        5_000_000n
      )
    ).toEqual({
      reserveUnits: 6n,
      minimumBalanceAtomic: 32_500_000n,
      nativeBalanceAtomic: 100_000_000n,
      nativeSellingLiabilitiesAtomic: 2_500_000n,
      spendableNativeAtomic: 67_500_000n
    })
  })

  it.each([
    ['text', WALLET_CORE_TEXT_XDR, '1e8786a0162630b2393e0f6c51f16a2d7860715023cb19bf25cad14490b1f8f3'],
    ['id', WALLET_CORE_ID_XDR, 'af4e7d8084cd82808e5b1078d541fc39f86f3b3f31d0f1687d002dbae4e7b405'],
    ['hash', WALLET_CORE_HASH_XDR, 'aeaf6c45d0d184f5eb71ed3c439c10574227b6d841b371d4610b11c74ea07395'],
    ['return', WALLET_CORE_RETURN_XDR, '78fe1cceccff4fd269f1df7e0f2d5c5066b15d5c66e02dc111705b611039825d']
  ])('matches Wallet Core %s-memo XDR/signature/hash vector', (_type, xdr, hash) => {
    const inspected = inspectStellarEnvelopeVector(xdr, Networks.PUBLIC)
    expect(inspected).toMatchObject({ hash, signatureCount: 1, feeBump: false })
    const transaction = TransactionBuilder.fromXDR(xdr, Networks.PUBLIC)
    expect(
      Keypair.fromPublicKey(STELLAR_VECTOR_SOURCE).verify(
        transaction.hash(),
        transaction.signatures[0].signature()
      )
    ).toBe(true)
    expect(Buffer.from(transaction.signatures[0].hint())).toEqual(
      Keypair.fromPublicKey(STELLAR_VECTOR_SOURCE).signatureHint()
    )
  })
})
