import {
  Address,
  beginCell,
  Cell,
  loadMessage,
  storeMessage
} from '@ton/core'
import { describe, expect, it } from 'vitest'

import { createPreparedTransaction } from '../src/main/chains/foundation/preparedTransaction'
import {
  TON_MAINNET_ID,
  TON_NATIVE_ASSET_ID,
  TON_SIGNED_FORMAT,
  TON_SIGNING_FORMAT,
  TON_WALLET_ID_V4R2,
  TON_WALLET_VERSION
} from '../src/main/chains/ton/constants'
import { parseTonAddress } from '../src/main/chains/ton/address'
import {
  buildTonWalletV4R2State,
  createTonCommentCell,
  createTonInternalTransfer,
  createTonWalletV4R2UnsignedBody,
  tonCellToBase64
} from '../src/main/chains/ton/codec'
import {
  compileTonSignedTransaction,
  verifyTonEd25519Signature,
  verifyTonSignedTransaction
} from '../src/main/chains/ton/signing'
import type {
  TonNetworkConfig,
  TonPreparedData
} from '../src/main/chains/ton/types'

const MAINNET: TonNetworkConfig = {
  id: TON_MAINNET_ID,
  endpoint: 'https://ton.example.invalid/rpc',
  testOnly: false,
  allowBroadcast: false
}

function vectorPrepared() {
  const publicKeyHex =
    'f42c77f931bea20ec5d0150731276bbb2e2860947661245b2319ef8133ee8d41'
  const wallet = buildTonWalletV4R2State(Buffer.from(publicKeyHex, 'hex'))
  const destination = Address.parse(
    'EQDYW_1eScJVxtitoBRksvoV9cCYo4uKGWLVNIHB1JqRR3n0'
  )
  const internalMessage = createTonInternalTransfer({
    destination,
    valueAtomic: 10n,
    bounce: true
  })
  const unsignedBody = createTonWalletV4R2UnsignedBody({
    validUntil: 0xffff_ffff,
    seqno: 0,
    sendMode: 3,
    internalMessage
  })
  const chainData: TonPreparedData = {
    walletVersion: TON_WALLET_VERSION,
    walletId: TON_WALLET_ID_V4R2,
    publicKeyHex,
    senderRawAddress: wallet.address.toRawString(),
    recipientRawAddress: destination.toRawString(),
    seqno: 0,
    accountState: 'uninitialized',
    validUntil: 0xffff_ffff,
    bounce: true,
    sendMode: 3,
    messageKind: 'native',
    unsignedBodyBoc: tonCellToBase64(unsignedBody),
    stateInitBoc: wallet.stateInitBoc,
    stateInitCodeBoc: wallet.codeBoc,
    stateInitDataBoc: wallet.dataBoc,
    senderBalanceAtomic: '10',
    requiredTonAtomic: '10',
    attachedTonAtomic: '10',
    estimatedFeeAtomic: '0',
    maximumFeeAtomic: '0',
    storageFeeAtomic: '0',
    forwardFeeAtomic: '0',
    gasFeeAtomic: '0',
    inboundForwardFeeAtomic: '0',
    jettonAssetId: null,
    jettonMasterRawAddress: null,
    jettonWalletRawAddress: null,
    jettonForwardTonAtomic: null,
    jettonBalanceAtomic: null,
    queryId: null
  }
  return {
    publicKeyHex,
    wallet,
    unsignedBody,
    prepared: createPreparedTransaction({
      chainId: 'ton',
      networkId: TON_MAINNET_ID,
      operation: 'send',
      createdAtMs: 1_671_130_000_000,
      expiresAtMs: 1_671_130_060_000,
      intent: {
        from: wallet.address.toString({ bounceable: false }),
        to: destination.toString({ bounceable: true }),
        assetId: TON_NATIVE_ASSET_ID,
        amountAtomic: '10',
        warnings: []
      },
      signing: {
        engine: 'chain-native',
        format: TON_SIGNING_FORMAT,
        signedFormat: TON_SIGNED_FORMAT,
        key: { id: 'published-vector', kind: 'watch-only' },
        payload: Uint8Array.from(unsignedBody.hash())
      },
      chainData
    })
  }
}

describe('TON V4R2 deterministic vectors', () => {
  it('matches pinned Wallet Core state-init and address vectors', () => {
    const first = buildTonWalletV4R2State(
      Buffer.from(
        'f229a9371fa7c2108b3d90ea22c9be705ff5d0cfeaee9cbb9366ff0171579357',
        'hex'
      )
    )
    expect(first.stateInitCell.hash().toString('hex')).toBe(
      '0008a25f1087c8e6f921b7fc3735893c93e394e5797f8eaf573669a470f6943b'
    )
    expect(first.address.toRawString()).toBe(
      '0:0008a25f1087c8e6f921b7fc3735893c93e394e5797f8eaf573669a470f6943b'
    )
    expect(first.address.toString({ bounceable: false })).toBe(
      'UQAACKJfEIfI5vkht_w3NYk8k-OU5Xl_jq9XNmmkcPaUO-tB'
    )

    const second = buildTonWalletV4R2State(
      Buffer.from(
        'f42c77f931bea20ec5d0150731276bbb2e2860947661245b2319ef8133ee8d41',
        'hex'
      )
    )
    expect(second.address.toRawString()).toBe(
      '0:66fbe3c5c03bf5c82792f904c9f8bf28894a6aa3d213d41c20569b654aadedb3'
    )
    expect(second.address.toString({ bounceable: false })).toBe(
      'UQBm--PFwDv1yCeS-QTJ-L8oiUpqo9IT1BwgVptlSq3ts4DV'
    )
  })

  it('matches raw, bounceable, non-bounceable, and testnet address vectors', () => {
    const raw =
      '0:8a8627861a5dd96c9db3ce0807b122da5ed473934ce7568a5b4b1c361cbb28ae'
    const main = parseTonAddress(raw, MAINNET)
    expect(main.bounceableFriendly).toBe(
      'EQCKhieGGl3ZbJ2zzggHsSLaXtRzk0znVopbSxw2HLsorkdl'
    )
    expect(main.nonBounceableFriendly).toBe(
      'UQCKhieGGl3ZbJ2zzggHsSLaXtRzk0znVopbSxw2HLsorhqg'
    )
    const testTaggedNetwork: TonNetworkConfig = {
      id: TON_MAINNET_ID,
      endpoint: MAINNET.endpoint,
      testOnly: true,
      allowBroadcast: true
    }
    expect(parseTonAddress(raw, testTaggedNetwork).bounceableFriendly).toBe(
      'kQCKhieGGl3ZbJ2zzggHsSLaXtRzk0znVopbSxw2HLsorvzv'
    )
    expect(parseTonAddress(raw, testTaggedNetwork).nonBounceableFriendly).toBe(
      '0QCKhieGGl3ZbJ2zzggHsSLaXtRzk0znVopbSxw2HLsorqEq'
    )
    expect(() =>
      parseTonAddress(main.bounceableFriendly, testTaggedNetwork)
    ).toThrowError(expect.objectContaining({ code: 'chain_mismatch' }))
    expect(() =>
      parseTonAddress('EQCKhieGGl3ZbJ2zzggHsSLaXtRzk0znVopbSxw2HLsorkdI', MAINNET)
    ).toThrowError(expect.objectContaining({ code: 'invalid_address' }))
  })

  it('enforces the 123-byte Wallet V4R2 comment boundary in UTF-8 bytes', () => {
    expect(createTonCommentCell('x'.repeat(123))).not.toBeNull()
    expect(() => createTonCommentCell('x'.repeat(124))).toThrowError(
      expect.objectContaining({ code: 'invalid_request' })
    )
    expect(() => createTonCommentCell('💣'.repeat(31))).toThrowError(
      expect.objectContaining({ code: 'invalid_request' })
    )
  })

  it('matches the pinned Wallet Core V4R2 signing hash, signature, and message hash', () => {
    const vector = vectorPrepared()
    const signature = Buffer.from(
      'e7c6f18186845784fa20c4d63c4261e58a1256c60e6de8aa6da9c008665564b35afe67eaf56af0963427aa78b0bfa1a895378983c7f135f99862df71b6e6b708',
      'hex'
    )
    expect(vector.unsignedBody.hash().toString('hex')).toBe(
      '9da0ab29120fd96b48b2bb76843e77c0a1770b47c2f78da23299e2c32f50192e'
    )
    expect(
      verifyTonEd25519Signature({
        publicKeyHex: vector.publicKeyHex,
        message: vector.unsignedBody.hash(),
        signature
      })
    ).toBe(true)
    const signed = compileTonSignedTransaction(vector.prepared, signature)
    expect(Cell.fromBoc(Buffer.from(signed.encoded))[0].hash().toString('hex')).toBe(
      'b3d9462c13a8c67e19b62002447839c386de51415ace3ff6473b1e6294299819'
    )
    expect(verifyTonSignedTransaction({ prepared: vector.prepared, signed })).toEqual({
      transactionId: signed.transactionId,
      boc: Buffer.from(signed.encoded).toString('base64')
    })
    const canonicalRoot = Cell.fromBoc(Buffer.from(signed.encoded))[0]
    const canonicalMessage = loadMessage(canonicalRoot.beginParse())
    if (canonicalMessage.info.type !== 'external-in') {
      throw new Error('Expected an external-in vector')
    }
    const alternateEnvelope = beginCell()
      .store(
        storeMessage(
          {
            ...canonicalMessage,
            info: {
              ...canonicalMessage.info,
              importFee: 1n
            }
          },
          { forceRef: true }
        )
      )
      .endCell()
    const repacked = {
      ...signed,
      encoded: Uint8Array.from(
        alternateEnvelope.toBoc({ idx: false, crc32: true })
      ),
      transactionId: alternateEnvelope.hash().toString('base64url')
    }
    expect(() =>
      verifyTonSignedTransaction({ prepared: vector.prepared, signed: repacked })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
    signed.encoded[10] ^= 0xff
    expect(() =>
      verifyTonSignedTransaction({ prepared: vector.prepared, signed })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))
  })
})
