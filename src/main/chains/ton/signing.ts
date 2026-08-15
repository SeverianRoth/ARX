import { createPublicKey, verify as verifySignature } from 'node:crypto'

import { beginCell, Cell } from '@ton/core'

import type { PreparedTransaction, SignedTransaction } from '../foundation/preparedTransaction'
import { ChainAdapterError } from '../foundation/errors'

import {
  TON_CHAIN_ID,
  TON_SIGNED_FORMAT,
  TON_SIGNING_FORMAT,
  TON_WALLET_VERSION
} from './constants'
import {
  buildTonWalletV4R2State,
  createTonExternalMessage,
  createTonSignedBody,
  inspectTonExternalMessage,
  publicKeyFromHex,
  tonCellFromBase64
} from './codec'
import type { TonPreparedData } from './types'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function ed25519PublicKey(publicKey: Buffer) {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
    format: 'der',
    type: 'spki'
  })
}

export function tonTransactionId(cell: Cell): string {
  return cell.hash().toString('base64url')
}

function assertTonPrepared(
  prepared: PreparedTransaction<TonPreparedData>
): void {
  if (
    prepared.chainId !== TON_CHAIN_ID ||
    prepared.signing.format !== TON_SIGNING_FORMAT ||
    prepared.signing.signedFormat !== TON_SIGNED_FORMAT ||
    prepared.chainData.walletVersion !== TON_WALLET_VERSION ||
    prepared.signing.payload.byteLength !== 32
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The prepared transaction is not a supported TON V4R2 payload'
    )
  }
  const unsignedBody = tonCellFromBase64(
    prepared.chainData.unsignedBodyBoc,
    'Unsigned TON wallet body'
  )
  if (!unsignedBody.hash().equals(Buffer.from(prepared.signing.payload))) {
    throw new ChainAdapterError(
      'verification_failed',
      'The committed TON signing hash does not match the wallet body'
    )
  }
}

export function verifyTonEd25519Signature(options: {
  publicKeyHex: string
  message: Uint8Array
  signature: Uint8Array
}): boolean {
  if (options.signature.byteLength !== 64) return false
  const publicKey = publicKeyFromHex(options.publicKeyHex)
  return verifySignature(
    null,
    Buffer.from(options.message),
    ed25519PublicKey(publicKey),
    Buffer.from(options.signature)
  )
}

export function compileTonSignedTransaction(
  prepared: PreparedTransaction<TonPreparedData>,
  signature: Uint8Array
): SignedTransaction {
  assertTonPrepared(prepared)
  if (
    !verifyTonEd25519Signature({
      publicKeyHex: prepared.chainData.publicKeyHex,
      message: prepared.signing.payload,
      signature
    })
  ) {
    throw new ChainAdapterError(
      'signing_failed',
      'The TON signer returned an invalid Ed25519 signature'
    )
  }
  const unsignedBody = tonCellFromBase64(
    prepared.chainData.unsignedBodyBoc,
    'Unsigned TON wallet body'
  )
  const signedBody = createTonSignedBody(unsignedBody, signature)
  const publicKey = publicKeyFromHex(prepared.chainData.publicKeyHex)
  const wallet = buildTonWalletV4R2State(
    publicKey,
    prepared.chainData.walletId
  )
  if (wallet.address.toRawString() !== prepared.chainData.senderRawAddress) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TON public key does not match the prepared sender address'
    )
  }
  const externalMessage = createTonExternalMessage({
    destination: wallet.address,
    signedBody,
    stateInit:
      prepared.chainData.seqno === 0 ? wallet.stateInit : undefined
  })
  return {
    chainId: prepared.chainId,
    networkId: prepared.networkId,
    preparedCommitment: prepared.commitment,
    signingPayloadHash: prepared.signing.payloadHash,
    format: TON_SIGNED_FORMAT,
    encoded: Uint8Array.from(
      externalMessage.toBoc({ idx: false, crc32: true })
    ),
    transactionId: tonTransactionId(externalMessage)
  }
}

export function verifyTonSignedTransaction(options: {
  prepared: PreparedTransaction<TonPreparedData>
  signed: SignedTransaction
}): { transactionId: string; boc: string } {
  const { prepared, signed } = options
  assertTonPrepared(prepared)
  if (signed.format !== TON_SIGNED_FORMAT) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON transaction has the wrong format'
    )
  }
  let root: Cell
  try {
    const roots = Cell.fromBoc(Buffer.from(signed.encoded))
    if (roots.length !== 1 || roots[0].isExotic) {
      throw new Error('Expected one ordinary root cell')
    }
    root = roots[0]
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON transaction BoC is malformed',
      { cause: error }
    )
  }
  const transactionId = tonTransactionId(root)
  if (signed.transactionId && signed.transactionId !== transactionId) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON transaction hash does not match its BoC'
    )
  }
  const message = inspectTonExternalMessage(root)
  if (
    message.info.type !== 'external-in' ||
    message.info.dest.toRawString() !== prepared.chainData.senderRawAddress
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON transaction targets a different wallet'
    )
  }
  const signedBody = message.body.beginParse()
  if (signedBody.remainingBits < 512) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON wallet body is missing its signature'
    )
  }
  const signature = signedBody.loadBuffer(64)
  const unsignedBody = beginCell().storeSlice(signedBody).endCell()
  const expectedBody = tonCellFromBase64(
    prepared.chainData.unsignedBodyBoc,
    'Unsigned TON wallet body'
  )
  if (!unsignedBody.equals(expectedBody)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON wallet body differs from the prepared bytes'
    )
  }
  if (
    !verifyTonEd25519Signature({
      publicKeyHex: prepared.chainData.publicKeyHex,
      message: expectedBody.hash(),
      signature
    })
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON wallet body has an invalid Ed25519 signature'
    )
  }
  const expectedWallet = buildTonWalletV4R2State(
    publicKeyFromHex(prepared.chainData.publicKeyHex),
    prepared.chainData.walletId
  )
  if (prepared.chainData.seqno === 0) {
    if (
      !message.init?.code?.equals(expectedWallet.code) ||
      !message.init.data?.equals(expectedWallet.data)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON deployment state-init differs from the prepared wallet'
      )
    }
  } else if (message.init) {
    throw new ChainAdapterError(
      'verification_failed',
      'An active TON wallet transaction must not redeploy state-init'
    )
  }
  const expectedRoot = createTonExternalMessage({
    destination: expectedWallet.address,
    signedBody: createTonSignedBody(expectedBody, signature),
    stateInit:
      prepared.chainData.seqno === 0 ? expectedWallet.stateInit : undefined
  })
  if (!root.equals(expectedRoot)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON external-message envelope is not canonical'
    )
  }
  return {
    transactionId,
    boc: Buffer.from(signed.encoded).toString('base64')
  }
}
