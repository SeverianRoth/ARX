import type { SuiClientTypes } from '@mysten/sui/client'
import { parseSerializedSignature } from '@mysten/sui/cryptography'
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import {
  Transaction,
  TransactionDataBuilder,
  type ObjectRef
} from '@mysten/sui/transactions'
import {
  isValidTransactionDigest,
  normalizeSuiAddress
} from '@mysten/sui/utils'
import { verifyTransactionSignature } from '@mysten/sui/verify'

import { ChainAdapterError } from '../foundation/errors'
import {
  SUI_ED25519_FLAG,
  SUI_GAS_SAFE_OVERHEAD_UNITS
} from './constants'
import {
  isInsufficientSuiDiagnostic,
  isStaleSuiDiagnostic
} from './rpc'
import type {
  SuiCoinObject,
  SuiGasSummary,
  SuiSelectedCoins
} from './types'
import {
  normalizeAccountAddress,
  parseAtomicAmount
} from './validation'

export interface SuiTransferShape {
  sender: string
  recipient: string
  amount: bigint
  native: boolean
  sendAll: boolean
  assetCoins: SuiSelectedCoins
}

function sdkObjectRef(coin: SuiCoinObject): ObjectRef {
  return {
    objectId: coin.objectId,
    version: coin.version,
    digest: coin.digest
  }
}

export function createSuiTransferTransaction(
  shape: SuiTransferShape
): Transaction {
  const transaction = new Transaction()
  transaction.setSender(normalizeAccountAddress(shape.sender))
  const recipient = normalizeAccountAddress(shape.recipient)

  if (shape.native) {
    if (shape.sendAll) {
      transaction.transferObjects([transaction.gas], recipient)
    } else {
      const [transferCoin] = transaction.splitCoins(transaction.gas, [shape.amount])
      transaction.transferObjects([transferCoin], recipient)
    }
    return transaction
  }

  const [primaryCoin, ...mergeCoins] = shape.assetCoins.coins
  if (!primaryCoin) {
    throw new ChainAdapterError(
      'insufficient_balance',
      'No Sui coin objects are available for this asset'
    )
  }
  const primary = transaction.objectRef(sdkObjectRef(primaryCoin))
  if (mergeCoins.length > 0) {
    transaction.mergeCoins(
      primary,
      mergeCoins.map((coin) => transaction.objectRef(sdkObjectRef(coin)))
    )
  }
  if (shape.sendAll || shape.assetCoins.total === shape.amount) {
    transaction.transferObjects([primary], recipient)
  } else {
    const [transferCoin] = transaction.splitCoins(primary, [shape.amount])
    transaction.transferObjects([transferCoin], recipient)
  }
  return transaction
}

export async function buildSuiTransactionKind(
  shape: SuiTransferShape
): Promise<Uint8Array> {
  return await createSuiTransferTransaction(shape).build({
    onlyTransactionKind: true
  })
}

export async function buildSuiTransactionData(
  shape: SuiTransferShape,
  gas: SuiSelectedCoins,
  gasPrice: bigint,
  gasBudget: bigint
): Promise<Uint8Array> {
  const transaction = createSuiTransferTransaction(shape)
  transaction.setGasPrice(gasPrice)
  transaction.setGasBudget(gasBudget)
  transaction.setGasPayment(gas.coins.map(sdkObjectRef))
  return await transaction.build()
}

function parseGasValue(value: string, label: string): bigint {
  return parseAtomicAmount(value, { allowZero: true, label })
}

export function parseSuiGasSummary(
  value: SuiClientTypes.GasCostSummary,
  gasPrice: bigint
): SuiGasSummary {
  const computationCost = parseGasValue(value.computationCost, 'Computation cost')
  const storageCost = parseGasValue(value.storageCost, 'Storage cost')
  const storageRebate = parseGasValue(value.storageRebate, 'Storage rebate')
  const nonRefundableStorageFee = parseGasValue(
    value.nonRefundableStorageFee,
    'Non-refundable storage fee'
  )
  const charged = computationCost + storageCost - storageRebate
  const netFee = charged > 0n ? charged : 0n
  const baseWithOverhead =
    computationCost + gasPrice * SUI_GAS_SAFE_OVERHEAD_UNITS
  const withStorage = baseWithOverhead + storageCost - storageRebate
  const safeBudget = withStorage > baseWithOverhead ? withStorage : baseWithOverhead
  parseAtomicAmount(safeBudget.toString(), {
    allowZero: true,
    label: 'Safe gas budget'
  })
  return {
    computationCost: computationCost.toString(),
    storageCost: storageCost.toString(),
    storageRebate: storageRebate.toString(),
    nonRefundableStorageFee: nonRefundableStorageFee.toString(),
    netFee: netFee.toString(),
    safeBudget: safeBudget.toString()
  }
}

function effectsFailure(message: string, phase: string): never {
  if (isStaleSuiDiagnostic(message)) {
    throw new ChainAdapterError(
      'stale_state',
      'Sui object state changed while preparing the transaction',
      { chainId: 'sui', diagnostic: message }
    )
  }
  if (isInsufficientSuiDiagnostic(message)) {
    throw new ChainAdapterError(
      'insufficient_balance',
      'Insufficient SUI for the transfer and network gas',
      { chainId: 'sui', diagnostic: message }
    )
  }
  throw new ChainAdapterError(
    phase === 'broadcast' ? 'broadcast_rejected' : 'invalid_request',
    phase === 'broadcast'
      ? 'The Sui node rejected the signed transaction'
      : 'The Sui node simulation rejected the transaction',
    { chainId: 'sui', diagnostic: message }
  )
}

export function assertSuiEffectsSucceeded(
  effects: SuiClientTypes.TransactionEffects,
  phase: 'dev-inspect' | 'dry-run' | 'broadcast'
): void {
  if (!effects.status.success) {
    effectsFailure(
      effects.status.error?.message ?? 'unknown Sui execution failure',
      phase
    )
  }
}

type SimulationWithEffects = SuiClientTypes.SimulateTransactionResult<{
  effects: true
}>

function simulationEffects(
  result: SimulationWithEffects,
  phase: 'dev-inspect' | 'dry-run'
): SuiClientTypes.TransactionEffects {
  const transaction =
    result.$kind === 'Transaction'
      ? result.Transaction
      : result.FailedTransaction
  if (!transaction.effects) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui simulation omitted transaction effects'
    )
  }
  assertSuiEffectsSucceeded(transaction.effects, phase)
  return transaction.effects
}

export function parseDevInspectGas(
  result: SimulationWithEffects,
  gasPrice: bigint
): SuiGasSummary {
  return parseSuiGasSummary(
    simulationEffects(result, 'dev-inspect').gasUsed,
    gasPrice
  )
}

export function parseDryRunGas(
  result: SimulationWithEffects,
  gasPrice: bigint
): SuiGasSummary {
  return parseSuiGasSummary(
    simulationEffects(result, 'dry-run').gasUsed,
    gasPrice
  )
}

export function calculateSuiTransactionDigest(bytes: Uint8Array): string {
  let digest: string
  try {
    digest = TransactionDataBuilder.getDigestFromBytes(bytes)
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The prepared Sui transaction bytes are malformed',
      { cause: error }
    )
  }
  if (!isValidTransactionDigest(digest)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui transaction digest is invalid'
    )
  }
  return digest
}

export async function verifySuiSerializedSignature(
  transactionBytes: Uint8Array,
  encodedSignature: Uint8Array,
  expectedAddress: string
): Promise<string> {
  if (
    encodedSignature.byteLength !== 97 ||
    encodedSignature[0] !== SUI_ED25519_FLAG
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer returned a malformed Sui Ed25519 signature'
    )
  }
  const serializedSignature = Buffer.from(encodedSignature).toString('base64')
  let parsed: ReturnType<typeof parseSerializedSignature>
  try {
    parsed = parseSerializedSignature(serializedSignature)
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer returned an invalid Sui serialized signature',
      { cause: error }
    )
  }
  if (
    parsed.signatureScheme !== 'ED25519' ||
    parsed.signature.byteLength !== 64 ||
    parsed.publicKey.byteLength !== 32
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signer returned the wrong Sui signature scheme'
    )
  }
  const publicKey = new Ed25519PublicKey(parsed.publicKey)
  if (
    normalizeSuiAddress(publicKey.toSuiAddress()) !==
    normalizeAccountAddress(expectedAddress)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui signature public key does not match the sender'
    )
  }
  let verified = false
  try {
    await verifyTransactionSignature(transactionBytes, serializedSignature, {
      address: normalizeAccountAddress(expectedAddress)
    })
    verified = true
  } catch {
    verified = false
  }
  if (!verified) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui transaction signature is invalid'
    )
  }
  return serializedSignature
}
