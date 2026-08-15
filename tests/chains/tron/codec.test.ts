import { describe, expect, it } from 'vitest'

import {
  decodeAbiString,
  encodeTrc20TransferData,
  signedTronTransactionBytes,
  validateUnsignedTronTransaction,
  verifySignedTronTransaction
} from '../../../src/main/chains/tron/codec'
import {
  parseTronJson,
  stringifyTronJson
} from '../../../src/main/chains/tron/json'
import {
  decodeWalletCoreTronSigningOutput,
  decodeWalletCorePreSigningOutput,
  encodeWalletCoreTronSigningInput,
  encodeWalletCoreTronUnsignedInput
} from '../../../src/main/chains/tron/walletCoreCodec'
import {
  signedTrxTransaction,
  TRON_SOURCE,
  TRON_TRANSACTION_RECIPIENT,
  TRON_VECTOR_NOW,
  TRX_RAW_DATA_HEX,
  TRX_SIGNATURE,
  TRX_TRANSACTION_ID,
  unsignedTrxTransaction
} from './fixtures'

function varint(value: number): Uint8Array {
  const output: number[] = []
  let remaining = value
  do {
    let byte = remaining % 128
    remaining = Math.floor(remaining / 128)
    if (remaining > 0) byte |= 0x80
    output.push(byte)
  } while (remaining > 0)
  return Uint8Array.from(output)
}

function bytesField(tag: number, value: Uint8Array): Uint8Array {
  return Buffer.concat([varint((tag << 3) | 2), varint(value.byteLength), value])
}

describe('TRON transaction and Wallet Core codec', () => {
  it('preserves every JSON integer exactly and emits java-tron int64 fields as numbers', () => {
    expect(
      parseTronJson(
        '{"balance":9223372036854775807,"negative":-9223372036854775808,"fraction":1.5}'
      )
    ).toEqual({
      balance: '9223372036854775807',
      negative: '-9223372036854775808',
      fraction: 1.5
    })
    expect(
      stringifyTronJson({
        visible: false,
        amount: '9223372036854775807',
        address: '41aa'
      })
    ).toBe(
      '{"address":"41aa","amount":9223372036854775807,"visible":false}'
    )
  })

  it('validates the pinned Wallet Core TRX raw-data and signed-JSON vector', () => {
    const unsigned = unsignedTrxTransaction()
    const validated = validateUnsignedTronTransaction(
      unsigned,
      {
        type: 'TransferContract',
        ownerHex: TRON_SOURCE.hex,
        toHex: TRON_TRANSACTION_RECIPIENT.hex,
        amount: 2_000_000n
      },
      TRON_VECTOR_NOW
    )
    expect(validated).toMatchObject({
      transactionId: TRX_TRANSACTION_ID,
      rawDataHex: TRX_RAW_DATA_HEX,
      refBlockBytes: '7b3b',
      refBlockHash: 'b21ace8d6ac20e7e',
      feeLimit: 0n,
      transactionType: 'TransferContract'
    })
    expect(signedTronTransactionBytes(validated.rawDataBytes.byteLength)).toBe(
      267n
    )

    expect(
      verifySignedTronTransaction({
        encoded: new TextEncoder().encode(JSON.stringify(signedTrxTransaction())),
        expectedTransactionId: TRX_TRANSACTION_ID,
        expectedRawDataHex: TRX_RAW_DATA_HEX,
        expectedRawData: parseTronJson(JSON.stringify(unsigned.raw_data))
      })
    ).toMatchObject({ txID: TRX_TRANSACTION_ID, signature: [TRX_SIGNATURE] })
  })

  it('rejects stale, mutated, type-confused, and wrong-owner transactions', () => {
    expect(() =>
      validateUnsignedTronTransaction(
        unsignedTrxTransaction(),
        {
          type: 'TransferContract',
          ownerHex: TRON_SOURCE.hex,
          toHex: TRON_TRANSACTION_RECIPIENT.hex,
          amount: 2_000_000n
        },
        1_539_331_479_000
      )
    ).toThrowError(expect.objectContaining({ code: 'stale_state' }))

    const badHash = unsignedTrxTransaction()
    badHash.txID = `${TRX_TRANSACTION_ID.slice(0, -1)}0`
    expect(() =>
      validateUnsignedTronTransaction(
        badHash,
        {
          type: 'TransferContract',
          ownerHex: TRON_SOURCE.hex,
          toHex: TRON_TRANSACTION_RECIPIENT.hex,
          amount: 2_000_000n
        },
        TRON_VECTOR_NOW
      )
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))

    const confused = unsignedTrxTransaction()
    const raw = confused.raw_data as {
      contract: Array<{ parameter: { type_url: string } }>
    }
    raw.contract[0].parameter.type_url =
      'type.googleapis.com/protocol.TriggerSmartContract'
    expect(() =>
      validateUnsignedTronTransaction(
        confused,
        {
          type: 'TransferContract',
          ownerHex: TRON_SOURCE.hex,
          toHex: TRON_TRANSACTION_RECIPIENT.hex,
          amount: 2_000_000n
        },
        TRON_VECTOR_NOW
      )
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))

    const signed = signedTrxTransaction()
    signed.signature = [`${TRX_SIGNATURE.slice(0, -2)}01`]
    expect(() =>
      verifySignedTronTransaction({
        encoded: new TextEncoder().encode(JSON.stringify(signed)),
        expectedTransactionId: TRX_TRANSACTION_ID,
        expectedRawDataHex: TRX_RAW_DATA_HEX,
        expectedRawData: parseTronJson(
          JSON.stringify(unsignedTrxTransaction().raw_data)
        )
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
  })

  it('encodes the Wallet Core-compatible 21-byte TRC-20 address word', () => {
    expect(
      encodeTrc20TransferData(TRON_TRANSACTION_RECIPIENT.base58, 1_000n)
    ).toBe(
      `a9059cbb${TRON_TRANSACTION_RECIPIENT.hex.padStart(64, '0')}${'3e8'.padStart(64, '0')}`
    )
  })

  it('rejects noncanonical ABI metadata with hidden bytes after a terminator', () => {
    const hidden = Buffer.concat([
      Buffer.from('USDT'),
      Uint8Array.of(0),
      Buffer.from('EVIL')
    ])
      .toString('hex')
      .padEnd(64, '0')
    expect(() => decodeAbiString(hidden, 'USDT symbol')).toThrowError(
      expect.objectContaining({ code: 'verification_failed' })
    )
  })

  it('encodes SigningInput fields 2/4 and decodes the pinned SigningOutput schema', () => {
    const privateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    const rawJson = JSON.stringify(unsignedTrxTransaction())
    const input = encodeWalletCoreTronSigningInput(rawJson, privateKey)
    expect(input[0]).toBe(0x12)
    expect(input[1]).toBe(32)
    expect(input.slice(2, 34)).toEqual(privateKey)
    expect(input[34]).toBe(0x22)
    const unsignedInput = encodeWalletCoreTronUnsignedInput(rawJson)
    const encodedRawJson = new TextEncoder().encode(rawJson)
    expect(unsignedInput[0]).toBe(0x22)
    expect(unsignedInput.slice(-encodedRawJson.byteLength)).toEqual(
      encodedRawJson
    )

    const preSigningOutput = Buffer.concat([
      bytesField(1, Buffer.from(TRX_TRANSACTION_ID, 'hex')),
      bytesField(2, Buffer.from(TRX_RAW_DATA_HEX, 'hex'))
    ])
    expect(decodeWalletCorePreSigningOutput(preSigningOutput)).toMatchObject({
      dataHash: Buffer.from(TRX_TRANSACTION_ID, 'hex'),
      data: Buffer.from(TRX_RAW_DATA_HEX, 'hex'),
      error: 0,
      errorMessage: ''
    })

    const output = Buffer.concat([
      bytesField(1, Buffer.from(TRX_TRANSACTION_ID, 'hex')),
      bytesField(2, Buffer.from(TRX_SIGNATURE, 'hex')),
      bytesField(3, Buffer.from('7b3b', 'hex')),
      bytesField(4, Buffer.from('b21ace8d6ac20e7e', 'hex')),
      bytesField(5, Buffer.from(JSON.stringify(signedTrxTransaction())))
    ])
    expect(decodeWalletCoreTronSigningOutput(output)).toMatchObject({
      json: JSON.stringify(signedTrxTransaction()),
      error: 0,
      errorMessage: ''
    })

    const failed = Buffer.concat([
      Uint8Array.of(0x30, 0x05),
      bytesField(7, Buffer.from('bad signing input'))
    ])
    expect(() => decodeWalletCoreTronSigningOutput(failed)).toThrowError(
      expect.objectContaining({ code: 'signing_failed' })
    )
  })
})
