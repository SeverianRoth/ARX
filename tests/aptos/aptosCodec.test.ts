import { describe, expect, it } from 'vitest'

import {
  aptosAuthenticationKeyFromPublicKey,
  aptosDerivationPath,
  aptosHexToBytes,
  aptosPrimaryFungibleStoreAddress,
  assembleAptosSignedTransaction,
  buildAptosRawTransaction,
  buildAptosTransferPayload,
  bytesToAptosHex,
  computeAptosTransactionHash,
  createAptosFungibleAssetId,
  normalizeAptosAddress,
  normalizeAptosNodeAddress,
  parseAptosAssetId,
  verifyAptosSignedTransaction
} from '../../src/main/chains/aptos/codec'
import { APTOS_NATIVE_ASSET_ID } from '../../src/main/chains/aptos/constants'

const TWC_ADDRESS =
  '0x07968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f30'
const TWC_PUBLIC_KEY =
  '0xea526ba1710343d953461ff68641f1b7df5f23b9042ffa2d2a798d3adb3f3d6c'
const TWC_SIGNATURE =
  '0x5707246db31e2335edc4316a7a656a11691d1d1647f6e864d1ab12f43428aaaf806cf02120d0b608cdd89c5c904af7b137432aacdd60cc53f9fad7bd33578e01'
const TWC_RAW =
  '0x07968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f3063000000000000000200000000000000000000000000000000000000000000000000000000000000010d6170746f735f6163636f756e74087472616e7366657200022007968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f3008e803000000000000fe4d3200000000006400000000000000c2276ada0000000021'
const TWC_SIGNING_MESSAGE =
  '0xb5e97db07fa0bd0e5598aa3643a9bc6f6693bddc1a9fec9e674a461eaa00b19307968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f3063000000000000000200000000000000000000000000000000000000000000000000000000000000010d6170746f735f6163636f756e74087472616e7366657200022007968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f3008e803000000000000fe4d3200000000006400000000000000c2276ada0000000021'
const TWC_SIGNED =
  '0x07968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f3063000000000000000200000000000000000000000000000000000000000000000000000000000000010d6170746f735f6163636f756e74087472616e7366657200022007968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f3008e803000000000000fe4d3200000000006400000000000000c2276ada00000000210020ea526ba1710343d953461ff68641f1b7df5f23b9042ffa2d2a798d3adb3f3d6c405707246db31e2335edc4316a7a656a11691d1d1647f6e864d1ab12f43428aaaf806cf02120d0b608cdd89c5c904af7b137432aacdd60cc53f9fad7bd33578e01'
const TWC_TRANSACTION_HASH =
  '0xb4d62afd3862116e060dd6ad9848ccb50c2bc177799819f1d29c059ae2042467'
const LEGACY_COIN_PAYLOAD_BCS =
  '0x0200000000000000000000000000000000000000000000000000000000000000010d6170746f735f6163636f756e740e7472616e736665725f636f696e73010743417434fd869edee76cca2a4d2301e528a1551b1d719b75c350c3c97d15b8b905636f696e730342544300022007968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f3008a086010000000000'
const FUNGIBLE_ASSET_PAYLOAD_BCS =
  '0x0200000000000000000000000000000000000000000000000000000000000000010d6170746f735f6163636f756e74187472616e736665725f66756e6769626c655f6173736574730003202ebb2ccac5e027a87fa0e2e5f656a3a4238d6a48d93ec9b610d570fc0aa0df122007968dab936c1bad187c60ce4082f307d030d780e91e694ae03aef16aba73f300800e1f50500000000'

describe('Aptos codec and pinned differential vectors', () => {
  it('matches independent Wallet Core and OneKey authentication-key vectors', () => {
    const vectors = [
      {
        publicKey:
          '0x633e5c7e355bdd484706436ce1f06fdf280bd7c2229a7f9b6489684412c6967c',
        address:
          '0x5dcfa687ff18a005927332aeaa51f2708eb647243a4aea5f41407539f60f6ea8'
      },
      {
        publicKey: TWC_PUBLIC_KEY,
        address: TWC_ADDRESS
      },
      {
        publicKey:
          '0x99b4709ae159e666615bdb5e0f0eb1f3738c7815c9a0c2173a824856859f1ea4',
        address:
          '0xede225b4c713e12fee5a33397834d332e7d49773e06dc9860d35c30e6a479ed6'
      }
    ]

    for (const vector of vectors) {
      expect(
        aptosAuthenticationKeyFromPublicKey(
          aptosHexToBytes(vector.publicKey, 'vector public key', 32)
        )
      ).toEqual({
        authenticationKey: vector.address,
        address: vector.address
      })
    }
    expect(aptosDerivationPath(0)).toBe("m/44'/637'/0'/0'/0'")
    expect(aptosDerivationPath(7, 3)).toBe("m/44'/637'/7'/0'/3'")
    expect(createAptosFungibleAssetId('0xa')).toBe(APTOS_NATIVE_ASSET_ID)
    expect(parseAptosAssetId('aptos:fa:0xa').assetId).toBe(
      APTOS_NATIVE_ASSET_ID
    )
    expect(
      aptosPrimaryFungibleStoreAddress(
        '0xcc405722b15c00a19d37e51d9a756de1e61b780ad0935f3363bc7fce64edbdad',
        '0xa'
      )
    ).toBe(
      '0x4a4785ecfd9027bd99be7760330dbd3be7e040318f3cdb39853d6359ae25461a'
    )
    expect(
      aptosPrimaryFungibleStoreAddress(
        '0xaf1fbd1c118239498c0fec0e5cec54a50d03250fe1aca589a6b903566ba1d4db',
        '0xa'
      )
    ).toBe(
      '0x27af54b1bb7cb1f4ef3e1ac6577616f62d94fb670fd33d385c439bc3967c49b3'
    )
  })

  it('enforces canonical AIP-40 address forms', () => {
    expect(normalizeAptosAddress('0x0')).toBe('0x0')
    expect(normalizeAptosAddress('0xa')).toBe('0xa')
    expect(normalizeAptosAddress(TWC_ADDRESS)).toBe(TWC_ADDRESS)
    expect(() => normalizeAptosAddress('0x00')).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
    expect(() => normalizeAptosAddress('0x1234')).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
    expect(() => normalizeAptosAddress('07968dab')).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
    expect(() => normalizeAptosAddress(`0x${'g'.repeat(64)}`)).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
    expect(normalizeAptosNodeAddress('0x1234')).toBe(
      `0x${'0'.repeat(60)}1234`
    )
    expect(() => normalizeAptosNodeAddress('1234')).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
  })

  it('matches Wallet Core raw, signing, signed-BCS, and hash vectors', () => {
    const transfer = buildAptosTransferPayload(
      parseAptosAssetId(APTOS_NATIVE_ASSET_ID),
      TWC_ADDRESS,
      1_000n
    )
    expect(transfer.entryFunction).toBe('0x1::aptos_account::transfer')
    const built = buildAptosRawTransaction({
      sender: TWC_ADDRESS,
      sequenceNumber: 99n,
      payload: transfer.payload,
      maxGasAmount: 3_296_766n,
      gasUnitPrice: 100n,
      expirationTimestampSecs: 3_664_390_082n,
      chainId: 33
    })
    expect(bytesToAptosHex(built.rawTransactionBytes)).toBe(TWC_RAW)
    expect(bytesToAptosHex(built.signingMessage)).toBe(TWC_SIGNING_MESSAGE)

    const signed = assembleAptosSignedTransaction({
      rawTransactionBytes: built.rawTransactionBytes,
      publicKeyBytes: aptosHexToBytes(TWC_PUBLIC_KEY, 'public key', 32),
      signatureBytes: aptosHexToBytes(TWC_SIGNATURE, 'signature', 64)
    })
    expect(bytesToAptosHex(signed)).toBe(TWC_SIGNED)
    expect(computeAptosTransactionHash(signed)).toBe(TWC_TRANSACTION_HASH)

    expect(
      verifyAptosSignedTransaction({
        signedTransactionBytes: signed,
        expectedRawTransactionBytes: built.rawTransactionBytes,
        expectedSigningMessage: built.signingMessage,
        expectedPublicKeyBytes: aptosHexToBytes(
          TWC_PUBLIC_KEY,
          'public key',
          32
        ),
        expectedSender: TWC_ADDRESS
      }).transactionHash
    ).toBe(TWC_TRANSACTION_HASH)
  })

  it('builds current account-creating legacy Coin and FA payloads', () => {
    const legacy = buildAptosTransferPayload(
      parseAptosAssetId(
        'aptos:coin:0x43417434fd869edee76cca2a4d2301e528a1551b1d719b75c350c3c97d15b8b9::coins::BTC'
      ),
      TWC_ADDRESS,
      100_000n
    )
    expect(legacy.entryFunction).toBe(
      '0x1::aptos_account::transfer_coins'
    )
    expect(bytesToAptosHex(legacy.payload.bcsToBytes())).toBe(
      LEGACY_COIN_PAYLOAD_BCS
    )

    const fungibleAsset = buildAptosTransferPayload(
      parseAptosAssetId(
        'aptos:fa:0x2ebb2ccac5e027a87fa0e2e5f656a3a4238d6a48d93ec9b610d570fc0aa0df12'
      ),
      TWC_ADDRESS,
      100_000_000n
    )
    expect(fungibleAsset.entryFunction).toBe(
      '0x1::aptos_account::transfer_fungible_assets'
    )
    expect(fungibleAsset.payload.entryFunction.type_args).toHaveLength(0)
    expect(fungibleAsset.payload.entryFunction.args).toHaveLength(3)
    expect(bytesToAptosHex(fungibleAsset.payload.bcsToBytes())).toBe(
      FUNGIBLE_ASSET_PAYLOAD_BCS
    )
  })

  it('rejects mutations of the committed signing message or signed bytes', () => {
    const signed = aptosHexToBytes(TWC_SIGNED, 'signed transaction')
    const raw = aptosHexToBytes(TWC_RAW, 'raw transaction')
    const signingMessage = aptosHexToBytes(
      TWC_SIGNING_MESSAGE,
      'signing message'
    )
    signingMessage[0] ^= 0xff
    expect(() =>
      verifyAptosSignedTransaction({
        signedTransactionBytes: signed,
        expectedRawTransactionBytes: raw,
        expectedSigningMessage: signingMessage,
        expectedPublicKeyBytes: aptosHexToBytes(
          TWC_PUBLIC_KEY,
          'public key',
          32
        ),
        expectedSender: TWC_ADDRESS
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))

    const trailing = Uint8Array.from([...signed, 0])
    expect(() => computeAptosTransactionHash(trailing)).not.toThrow()
    expect(() =>
      verifyAptosSignedTransaction({
        signedTransactionBytes: trailing,
        expectedRawTransactionBytes: raw,
        expectedSigningMessage: aptosHexToBytes(
          TWC_SIGNING_MESSAGE,
          'signing message'
        ),
        expectedPublicKeyBytes: aptosHexToBytes(
          TWC_PUBLIC_KEY,
          'public key',
          32
        ),
        expectedSender: TWC_ADDRESS
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
  })
})
