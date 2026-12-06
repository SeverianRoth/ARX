import { createHash } from 'node:crypto'

import { TW } from '@trustwallet/wallet-core'
import { PubKey } from 'cosmjs-types/cosmos/crypto/secp256k1/keys'
import {
  AuthInfo,
  SignDoc,
  TxBody,
  TxRaw
} from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import * as ecc from 'tiny-secp256k1'

import type { PreparedTransaction } from '../foundation/preparedTransaction'
import { ChainAdapterError } from '../foundation/errors'
import { thorMayaAddressPayload } from './address'
import type { ThorMayaNativeNetworkConfig } from './config'
import type { ThorMayaPreparedData } from './types'

export const THOR_MAYA_PREPARED_FORMAT = 'TW.Cosmos.Proto.SigningInput@1'
export const THOR_MAYA_SIGNED_FORMAT = 'cosmos.tx.v1beta1.TxRaw@1'
export const THOR_MAYA_DEPOSIT_TYPE_URL = '/types.MsgDeposit'
export const THOR_MAYA_SEND_TYPE_URL = '/types.MsgSend'

const MAX_PROTOBUF_BYTES = 16 * 1024 * 1024

function exactUnsigned(value: unknown, label: string): bigint {
  const text = typeof value === 'bigint' ? value.toString() : String(value)
  if (!/^(?:0|[1-9][0-9]*)$/u.test(text)) {
    throw new ChainAdapterError(
      'verification_failed',
      `The prepared native transaction has an invalid ${label}`
    )
  }
  return BigInt(text)
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right))
}

export function encodeThorMayaSigningInput(input: {
  readonly config: ThorMayaNativeNetworkConfig
  readonly transactionKind: 'deposit' | 'send'
  readonly accountNumber: bigint
  readonly sequence: bigint
  readonly gasLimit: bigint
  readonly publicKey: Uint8Array
  readonly signerAddress: string
  readonly recipientAddress?: string
  readonly amountAtomic: bigint
  readonly memo: string
}): Uint8Array {
  if (
    input.publicKey.byteLength !== 33 ||
    ![0x02, 0x03].includes(input.publicKey[0]) ||
    input.amountAtomic <= 0n ||
    input.gasLimit <= 0n
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'The native Cosmos signing input is incomplete'
    )
  }
  const signer = thorMayaAddressPayload(
    input.signerAddress,
    input.config.addressPrefix
  )
  const recipient =
    input.transactionKind === 'send'
      ? thorMayaAddressPayload(
          input.recipientAddress ?? '',
          input.config.addressPrefix
        )
      : undefined
  try {
    const message =
      input.transactionKind === 'deposit'
        ? {
            thorchainDepositMessage: {
              coins: [
                {
                  asset: {
                    chain: input.config.protocolAssetChain,
                    symbol: input.config.symbol,
                    ticker: input.config.symbol,
                    synth: false,
                    trade: false,
                    secured: false
                  },
                  amount: input.amountAtomic.toString(),
                  decimals: '0'
                }
              ],
              memo: input.memo,
              signer
            }
          }
        : {
            thorchainSendMessage: {
              fromAddress: signer,
              toAddress: recipient!,
              amounts: [
                {
                  denom: input.config.denom,
                  amount: input.amountAtomic.toString()
                }
              ]
            }
          }
    const signingInput = TW.Cosmos.Proto.SigningInput.fromObject({
      signingMode: 'Protobuf',
      accountNumber: input.accountNumber.toString(),
      chainId: input.config.protocolChainId,
      fee: { amounts: [], gas: input.gasLimit.toString() },
      memo: input.memo,
      sequence: input.sequence.toString(),
      messages: [message],
      mode: 'SYNC',
      publicKey: input.publicKey
    })
    const validation = TW.Cosmos.Proto.SigningInput.verify(signingInput)
    if (validation) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core rejected the native Cosmos protobuf shape',
        { diagnostic: validation }
      )
    }
    return TW.Cosmos.Proto.SigningInput.encode(signingInput).finish()
  } finally {
    signer.fill(0)
    recipient?.fill(0)
  }
}

export function verifyThorMayaUnsignedInput(
  transaction: PreparedTransaction<ThorMayaPreparedData>,
  config: ThorMayaNativeNetworkConfig
): TW.Cosmos.Proto.SigningInput {
  if (
    transaction.signing.format !== THOR_MAYA_PREPARED_FORMAT ||
    transaction.signing.signedFormat !== THOR_MAYA_SIGNED_FORMAT ||
    transaction.signing.engine !== 'wallet-core' ||
    transaction.chainId !== config.chainId ||
    transaction.networkId !== config.networkId ||
    transaction.chainData.protocolChainId !== config.protocolChainId
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The prepared native Cosmos transaction is bound to another network'
    )
  }
  let decoded: TW.Cosmos.Proto.SigningInput
  try {
    decoded = TW.Cosmos.Proto.SigningInput.decode(transaction.signing.payload)
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'The prepared native Cosmos signing input is malformed',
      { cause }
    )
  }
  const reencoded = TW.Cosmos.Proto.SigningInput.encode(decoded).finish()
  const publicKey = Buffer.from(transaction.chainData.publicKeyHex, 'hex')
  const amount = exactUnsigned(transaction.intent.amountAtomic, 'amount')
  const signer = thorMayaAddressPayload(
    transaction.chainData.signerAddress,
    config.addressPrefix
  )
  const expectedRecipient =
    transaction.chainData.transactionKind === 'send'
      ? thorMayaAddressPayload(transaction.intent.to, config.addressPrefix)
      : undefined
  try {
    if (
      !sameBytes(reencoded, transaction.signing.payload) ||
      decoded.signingMode !== TW.Cosmos.Proto.SigningMode.Protobuf ||
      decoded.mode !== TW.Cosmos.Proto.BroadcastMode.SYNC ||
      decoded.chainId !== config.protocolChainId ||
      decoded.accountNumber.toString() !== transaction.chainData.accountNumber ||
      decoded.sequence.toString() !== transaction.chainData.sequence ||
      decoded.memo !== (transaction.intent.memo ?? '') ||
      decoded.privateKey.byteLength !== 0 ||
      decoded.publicKey.byteLength !== 33 ||
      !sameBytes(decoded.publicKey, publicKey) ||
      decoded.messages.length !== 1 ||
      !decoded.fee ||
      (decoded.fee.amounts?.length ?? 0) !== 0 ||
      decoded.fee.gas.toString() !== transaction.chainData.gasLimit ||
      decoded.signerInfo !== null ||
      decoded.timeoutHeight.toString() !== '0'
    ) {
      throw new Error('top-level fields changed')
    }
    const message = decoded.messages[0] as TW.Cosmos.Proto.Message
    if (transaction.chainData.transactionKind === 'deposit') {
      const deposit = message.thorchainDepositMessage
      const coins = deposit?.coins ?? []
      const coin = coins[0]
      if (
        message.messageOneof !== 'thorchainDepositMessage' ||
        !deposit ||
        coins.length !== 1 ||
        deposit.memo !== transaction.intent.memo ||
        !deposit.signer ||
        !sameBytes(deposit.signer, signer) ||
        !coin?.asset ||
        coin.amount !== amount.toString() ||
        coin.decimals.toString() !== '0' ||
        coin.asset.chain !== config.protocolAssetChain ||
        coin.asset.symbol !== config.symbol ||
        coin.asset.ticker !== config.symbol ||
        coin.asset.synth ||
        coin.asset.trade ||
        coin.asset.secured
      ) {
        throw new Error('MsgDeposit fields changed')
      }
    } else {
      const send = message.thorchainSendMessage
      const amounts = send?.amounts ?? []
      const sent = amounts[0]
      if (
        message.messageOneof !== 'thorchainSendMessage' ||
        !send ||
        amounts.length !== 1 ||
        !send.fromAddress ||
        !sameBytes(send.fromAddress, signer) ||
        !expectedRecipient ||
        !send.toAddress ||
        !sameBytes(send.toAddress, expectedRecipient) ||
        sent?.denom !== config.denom ||
        sent?.amount !== amount.toString()
      ) {
        throw new Error('MsgSend fields changed')
      }
    }
    return decoded
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'The native Cosmos signing payload differs from the reviewed intent',
      { cause }
    )
  } finally {
    reencoded.fill(0)
    publicKey.fill(0)
    signer.fill(0)
    expectedRecipient?.fill(0)
  }
}

export interface CompilerPreSigningOutput {
  readonly dataHash: Uint8Array
  readonly data: Uint8Array
}

export function decodeCompilerPreSigningOutput(
  payload: Uint8Array,
  label: string
): CompilerPreSigningOutput {
  if (payload.byteLength === 0 || payload.byteLength > MAX_PROTOBUF_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      `Wallet Core returned an invalid ${label} pre-signing output size`
    )
  }
  let output: TW.TxCompiler.Proto.PreSigningOutput
  try {
    output = TW.TxCompiler.Proto.PreSigningOutput.decode(payload)
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      `Wallet Core returned malformed ${label} pre-signing data`,
      { cause }
    )
  }
  if (output.error !== 0 || output.dataHash.byteLength !== 32) {
    throw new ChainAdapterError(
      output.error === 0 ? 'verification_failed' : 'signing_failed',
      `Wallet Core rejected the ${label} compiler input`,
      { diagnostic: output.errorMessage || `Wallet Core error ${output.error}` }
    )
  }
  return { dataHash: output.dataHash, data: output.data }
}

function parseSerializedOutput(serialized: string): Uint8Array {
  let value: unknown
  try {
    value = JSON.parse(serialized)
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned malformed Cosmos broadcast JSON',
      { cause }
    )
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    !('mode' in value) ||
    value.mode !== 'BROADCAST_MODE_SYNC' ||
    !('tx_bytes' in value) ||
    typeof value.tx_bytes !== 'string' ||
    value.tx_bytes.length > MAX_PROTOBUF_BYTES * 2
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned unexpected Cosmos broadcast fields'
    )
  }
  const bytes = Buffer.from(value.tx_bytes, 'base64')
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_PROTOBUF_BYTES ||
    bytes.toString('base64') !== value.tx_bytes
  ) {
    bytes.fill(0)
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned invalid Cosmos transaction bytes'
    )
  }
  return Uint8Array.from(bytes)
}

export function verifySignedThorMayaTransaction(input: {
  readonly transaction: PreparedTransaction<ThorMayaPreparedData>
  readonly config: ThorMayaNativeNetworkConfig
  readonly encoded: Uint8Array
  readonly expectedSignature?: Uint8Array
}): { readonly transactionId: string } {
  const { transaction, config, encoded } = input
  verifyThorMayaUnsignedInput(transaction, config)
  let raw: TxRaw
  let body: TxBody
  let auth: AuthInfo
  try {
    raw = TxRaw.decode(encoded)
    body = TxBody.decode(raw.bodyBytes)
    auth = AuthInfo.decode(raw.authInfoBytes)
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'The compiled native Cosmos transaction is malformed',
      { cause }
    )
  }
  const reencoded = TxRaw.encode(raw).finish()
  const expectedPublicKey = Buffer.from(
    transaction.chainData.publicKeyHex,
    'hex'
  )
  try {
    const signer = auth.signerInfos[0]
    const fee = auth.fee
    const signature = raw.signatures[0]
    const publicKey = signer?.publicKey
    if (
      !sameBytes(reencoded, encoded) ||
      body.messages.length !== 1 ||
      body.memo !== (transaction.intent.memo ?? '') ||
      body.timeoutHeight !== 0n ||
      body.extensionOptions.length !== 0 ||
      body.nonCriticalExtensionOptions.length !== 0 ||
      auth.signerInfos.length !== 1 ||
      !signer ||
      signer.sequence.toString() !== transaction.chainData.sequence ||
      signer.modeInfo?.single?.mode !== 1 ||
      !publicKey ||
      publicKey.typeUrl !== '/cosmos.crypto.secp256k1.PubKey' ||
      !sameBytes(PubKey.decode(publicKey.value).key, expectedPublicKey) ||
      !fee ||
      fee.amount.length !== 0 ||
      fee.gasLimit.toString() !== transaction.chainData.gasLimit ||
      fee.payer !== '' ||
      fee.granter !== '' ||
      raw.signatures.length !== 1 ||
      signature.byteLength !== 64 ||
      (input.expectedSignature !== undefined &&
        !sameBytes(signature, input.expectedSignature.subarray(0, 64)))
    ) {
      throw new Error('signed envelope fields changed')
    }
    const signDocBytes = SignDoc.encode({
      bodyBytes: raw.bodyBytes,
      authInfoBytes: raw.authInfoBytes,
      chainId: transaction.chainData.protocolChainId,
      accountNumber: BigInt(transaction.chainData.accountNumber)
    }).finish()
    const signDocDigest = createHash('sha256').update(signDocBytes).digest()
    if (!ecc.verify(signDocDigest, expectedPublicKey, signature)) {
      throw new Error('signed envelope secp256k1 signature is invalid')
    }
    const any = body.messages[0]
    if (transaction.chainData.transactionKind === 'deposit') {
      const deposit = TW.Cosmos.Proto.Message.THORChainDeposit.decode(any.value)
      const coin = deposit.coins[0]
      const signerPayload = thorMayaAddressPayload(
        transaction.chainData.signerAddress,
        config.addressPrefix
      )
      try {
        if (
          any.typeUrl !== THOR_MAYA_DEPOSIT_TYPE_URL ||
          deposit.coins.length !== 1 ||
          deposit.memo !== transaction.intent.memo ||
          !sameBytes(deposit.signer, signerPayload) ||
          !coin?.asset ||
          coin.amount !== transaction.intent.amountAtomic ||
          coin.decimals.toString() !== '0' ||
          coin.asset.chain !== config.protocolAssetChain ||
          coin.asset.symbol !== config.symbol ||
          coin.asset.ticker !== config.symbol
        ) {
          throw new Error('compiled MsgDeposit fields changed')
        }
      } finally {
        signerPayload.fill(0)
      }
    } else {
      const send = TW.Cosmos.Proto.Message.THORChainSend.decode(any.value)
      const fromPayload = thorMayaAddressPayload(
        transaction.chainData.signerAddress,
        config.addressPrefix
      )
      const toPayload = thorMayaAddressPayload(
        transaction.intent.to,
        config.addressPrefix
      )
      try {
        if (
          any.typeUrl !== THOR_MAYA_SEND_TYPE_URL ||
          !sameBytes(send.fromAddress, fromPayload) ||
          !sameBytes(send.toAddress, toPayload) ||
          send.amounts.length !== 1 ||
          send.amounts[0].denom !== config.denom ||
          send.amounts[0].amount !== transaction.intent.amountAtomic
        ) {
          throw new Error('compiled MsgSend fields changed')
        }
      } finally {
        fromPayload.fill(0)
        toPayload.fill(0)
      }
    }
    return {
      transactionId: createHash('sha256')
        .update(encoded)
        .digest('hex')
        .toUpperCase()
    }
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core compiled a different native Cosmos transaction',
      { cause }
    )
  } finally {
    reencoded.fill(0)
    expectedPublicKey.fill(0)
  }
}

export function decodeThorMayaCompilerOutput(input: {
  readonly payload: Uint8Array
  readonly transaction: PreparedTransaction<ThorMayaPreparedData>
  readonly config: ThorMayaNativeNetworkConfig
  readonly expectedSignature: Uint8Array
}): {
  readonly encoded: Uint8Array
  readonly signature: Uint8Array
  readonly transactionId: string
} {
  let output: TW.Cosmos.Proto.SigningOutput
  try {
    output = TW.Cosmos.Proto.SigningOutput.decode(input.payload)
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      'Wallet Core returned malformed native Cosmos signing output',
      { cause }
    )
  }
  if (output.error !== 0 || !output.serialized || output.json) {
    throw new ChainAdapterError(
      output.error === 0 ? 'verification_failed' : 'signing_failed',
      'Wallet Core rejected the native Cosmos signing input',
      { diagnostic: output.errorMessage || `Wallet Core error ${output.error}` }
    )
  }
  const encoded = parseSerializedOutput(output.serialized)
  const signature = Uint8Array.from(output.signature)
  try {
    if (
      signature.byteLength !== 64 ||
      !sameBytes(signature, input.expectedSignature.subarray(0, 64))
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core compiled a different native Cosmos signature'
      )
    }
    const verified = verifySignedThorMayaTransaction({
      transaction: input.transaction,
      config: input.config,
      encoded,
      expectedSignature: input.expectedSignature
    })
    return { encoded, signature, transactionId: verified.transactionId }
  } catch (error) {
    encoded.fill(0)
    signature.fill(0)
    throw error
  }
}
