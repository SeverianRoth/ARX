import { deriveKeypair, deriveAddress, sign } from 'ripple-keypairs'
import { describe, expect, it } from 'vitest'

import type { JsonObject } from '../../foundation/adapter'
import { createPreparedTransaction } from '../../foundation/preparedTransaction'
import {
  compileXrpSignature,
  encodeXrpSigningPayload,
  verifyXrpSignedBlob,
  xrpTransactionId
} from '../codec'
import type { XrpPreparedData } from '../types'

const PRIVATE_KEY =
  'ACF1BBF6264E699DA0CC65D17AC03FCCA6DED1522D19529DF7762DB46097FF9F'
const PUBLIC_KEY =
  '027EFC5F15071D2AE5E73EE09A0C17456C5D9170A41D67E3297C554829199BE80B'
const ACCOUNT = 'rGV1v1xw23PHcRn4Km4tF8R2mfh6yTZkcP'
const EXPECTED_PREIMAGE =
  '535458001200002200000000240482B3A6201B0482B4AD6140000000000F424068400000000000000A7321027EFC5F15071D2AE5E73EE09A0C17456C5D9170A41D67E3297C554829199BE80B8114AA000C09C692EF1F82787E51E22833149941EA2083149232EF60695ADD51F0F84534CC4084E4FDFC698E'
const EXPECTED_SIGNED =
  '1200002200000000240482B3A6201B0482B4AD6140000000000F424068400000000000000A7321027EFC5F15071D2AE5E73EE09A0C17456C5D9170A41D67E3297C554829199BE80B74473045022100E1C746C3AEEBC8278C627EE4C2CE5CAE97E3856292C7FE5388F803920230A37B02207D2ECCB76CD35DD379D6B24C2CABD786E62D34A564CF083E863176109C5B6BB48114AA000C09C692EF1F82787E51E22833149941EA2083149232EF60695ADD51F0F84534CC4084E4FDFC698E'
const EXPECTED_HASH =
  '4B9D022E8C77D798B7D11C41FDFDCF468F03A5564151C520EECA1E96FF1A1610'

function unsignedTransaction(): JsonObject {
  return {
    TransactionType: 'Payment',
    Flags: 0,
    Sequence: 75_674_534,
    LastLedgerSequence: 75_674_797,
    Amount: '1000000',
    Fee: '10',
    SigningPubKey: PUBLIC_KEY,
    Account: ACCOUNT,
    Destination: 'rNLpgsBTCwiaZAnHe2ZViAN1GcXZtYW6rg'
  }
}

describe('XRP canonical binary signing', () => {
  it('matches the pinned Wallet Core preimage, signature, blob, and transaction hash', () => {
    const transaction = unsignedTransaction()
    const preimage = encodeXrpSigningPayload(transaction)
    expect(Buffer.from(preimage).toString('hex').toUpperCase()).toBe(
      EXPECTED_PREIMAGE
    )
    const signature = sign(EXPECTED_PREIMAGE, `00${PRIVATE_KEY}`)
    const signed = compileXrpSignature(transaction, signature)
    expect(Buffer.from(signed).toString('hex').toUpperCase()).toBe(EXPECTED_SIGNED)
    expect(xrpTransactionId(signed)).toBe(EXPECTED_HASH)
  })

  it('verifies family-seed and public-key address vectors independently', () => {
    const pair = deriveKeypair('snoPBrXtMeMyMHUVTgbuqAfg1SUTb')
    expect(deriveAddress(pair.publicKey)).toBe(
      'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'
    )
    expect(
      deriveAddress(
        '0303E20EC6B4A39A629815AE02C0A1393B9225E3B890CAE45B59F42FA29BE9668D'
      )
    ).toBe('rnBFvgZphmN39GWzUJeUitaP22Fr9be75H')
  })

  it('rejects signer hash claims or bytes that differ from the prepared preimage', () => {
    const transaction = unsignedTransaction()
    const preimage = encodeXrpSigningPayload(transaction)
    const prepared = createPreparedTransaction<XrpPreparedData>({
      chainId: 'xrp',
      networkId: 'xrp-mainnet',
      operation: 'send',
      createdAtMs: 1_700_000_000_000,
      expiresAtMs: 1_700_000_060_000,
      intent: {
        from: ACCOUNT,
        to: 'rNLpgsBTCwiaZAnHe2ZViAN1GcXZtYW6rg',
        assetId: 'xrp',
        amountAtomic: '1000000',
        warnings: []
      },
      signing: {
        engine: 'chain-native',
        format: 'xrpl-signing-preimage-v1',
        signedFormat: 'xrpl-binary-transaction-v1',
        key: { id: 'fixture', kind: 'vault-profile' },
        payload: preimage
      },
      chainData: {
        transaction,
        transactionType: 'Payment',
        sequence: 75_674_534,
        firstLedgerSequence: 75_674_535,
        lastLedgerSequence: 75_674_797,
        feeDrops: '10',
        expectedPublicKey: PUBLIC_KEY
      }
    })
    const encoded = Uint8Array.from(Buffer.from(EXPECTED_SIGNED, 'hex'))
    expect(
      verifyXrpSignedBlob(prepared, {
        chainId: 'xrp',
        networkId: 'xrp-mainnet',
        preparedCommitment: prepared.commitment,
        signingPayloadHash: prepared.signing.payloadHash,
        format: 'xrpl-binary-transaction-v1',
        encoded,
        transactionId: EXPECTED_HASH
      }).transactionId
    ).toBe(EXPECTED_HASH)
    expect(() =>
      verifyXrpSignedBlob(prepared, {
        chainId: 'xrp',
        networkId: 'xrp-mainnet',
        preparedCommitment: prepared.commitment,
        signingPayloadHash: prepared.signing.payloadHash,
        format: 'xrpl-binary-transaction-v1',
        encoded,
        transactionId: '0'.repeat(64)
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
    const changed = { ...transaction, Amount: '1000001' }
    const changedPreimage = encodeXrpSigningPayload(changed)
    const changedEncoded = compileXrpSignature(
      changed,
      sign(
        Buffer.from(changedPreimage).toString('hex').toUpperCase(),
        `00${PRIVATE_KEY}`
      )
    )
    expect(() =>
      verifyXrpSignedBlob(prepared, {
        chainId: 'xrp',
        networkId: 'xrp-mainnet',
        preparedCommitment: prepared.commitment,
        signingPayloadHash: prepared.signing.payloadHash,
        format: 'xrpl-binary-transaction-v1',
        encoded: changedEncoded
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
    expect(() =>
      verifyXrpSignedBlob(prepared, {
        chainId: 'xrp',
        networkId: 'xrp-mainnet',
        preparedCommitment: prepared.commitment,
        signingPayloadHash: prepared.signing.payloadHash,
        format: 'xrpl-binary-transaction-v1',
        encoded: Uint8Array.from([...encoded, 0])
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
  })
})
