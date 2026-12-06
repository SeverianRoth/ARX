import { join } from 'node:path'

import type {
  AnonymousPrivateOperation,
  AnonymousPrivateOperationPreview,
  AnonymousPrivateOperationStage
} from '../../shared/privacy'
import type {
  RailgunPreparedPrivateTransaction,
  RailgunPrivateSwapEstimate,
  RailgunPrivateTransferEstimate,
  RailgunUnshieldEstimate
} from './railgunProtocol'
import type { RailgunPrivateSwapRoutePlan } from './railgunPrivateSwap'
import {
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  withRailgunFileMutation,
  writeEncryptedRailgunJSON
} from './railgunStorage'

const NEXT_STAGE: Readonly<
  Record<AnonymousPrivateOperationStage, readonly AnonymousPrivateOperationStage[]>
> = Object.freeze({
  reviewed: ['authorized', 'failed'],
  authorized: ['proof-generating', 'failed'],
  'proof-generating': ['proof-ready', 'failed'],
  'proof-ready': ['broadcasting', 'failed'],
  broadcasting: ['confirming', 'failed'],
  confirming: ['confirmed', 'failed'],
  confirmed: [],
  failed: [
    'authorized',
    'proof-generating',
    'proof-ready',
    'broadcasting',
    'confirming',
    'confirmed'
  ]
})

export type PrivateReviewOrigin = 'desktop' | 'agent-bridge'

export interface AnonymousPrivateOperationRecord {
  readonly reviewOrigin?: PrivateReviewOrigin
  readonly version: 1
  readonly operation: AnonymousPrivateOperation
  readonly baselineUsdtSpendableAtomic: string
  readonly baselineWethSpendableAtomic: string
  readonly baselineUsdtTotalAtomic: string
  readonly baselineWethTotalAtomic: string
  readonly privateSwap?: {
    readonly plan: RailgunPrivateSwapRoutePlan
    readonly estimate: RailgunPrivateSwapEstimate
  }
  readonly privateTransfer?: {
    readonly estimate: RailgunPrivateTransferEstimate
    readonly baselineHistoryTxids: readonly string[]
  }
  readonly unshield?: {
    readonly estimate: RailgunUnshieldEstimate
  }
  readonly prepared?: RailgunPreparedPrivateTransaction
}

interface StoredPrivateOperations {
  readonly version: 1
  readonly profileId: string
  readonly records: readonly AnonymousPrivateOperationRecord[]
}

type OperationPatch = Partial<
  Omit<
    AnonymousPrivateOperation,
    'version' | 'id' | 'kind' | 'preview' | 'stage' | 'createdAt'
  >
>

function cleanError(value: string): string {
  return value
    .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
    .replaceAll(/0zk[0-9a-z]{40,}/giu, '[private address]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 240)
}

function positive(value: string, label: string): void {
  if (!/^\d+$/u.test(value) || BigInt(value) <= 0n) {
    throw new Error(`${label} is invalid`)
  }
}

function nonnegative(value: string, label: string): void {
  if (!/^\d+$/u.test(value)) throw new Error(`${label} is invalid`)
}

function validatePreview(value: unknown): AnonymousPrivateOperationPreview {
  if (!value || typeof value !== 'object') {
    throw new Error('Encrypted private-operation preview is invalid')
  }
  const preview = value as AnonymousPrivateOperationPreview
  if (
    preview.version !== 1 ||
    !/^[a-zA-Z0-9:_-]{8,160}$/u.test(preview.id) ||
    ![
      'private-usdt-to-weth',
      'private-weth-to-usdt',
      'private-usdt-transfer',
      'private-weth-transfer',
      'usdt',
      'weth-to-native-eth',
      'usdt-to-native-eth'
    ].includes(
      preview.kind
    ) ||
    preview.userAuthorizationRequired !== true ||
    preview.automaticFundingStage !== false ||
    !Array.isArray(preview.protocolFees) ||
    !Array.isArray(preview.routeHops) ||
    (preview.broadcasterFeeAsset !== undefined &&
      !['usdt', 'weth'].includes(preview.broadcasterFeeAsset)) ||
    Number.isNaN(Date.parse(preview.expiresAt)) ||
    (preview.privateRecipientAddress !== undefined) !==
      ['private-usdt-transfer', 'private-weth-transfer'].includes(preview.kind) ||
    (['private-usdt-transfer', 'private-weth-transfer'].includes(preview.kind) &&
      (preview.recipientAddress !== undefined ||
        !/^0zk[0-9a-z]+$/u.test(preview.privateRecipientAddress ?? ''))) ||
    (preview.recipientAddress !== undefined) !==
      ['usdt', 'weth-to-native-eth', 'usdt-to-native-eth'].includes(
        preview.kind
      ) ||
    (preview.recipientAddress !== undefined &&
      !/^0x[a-fA-F0-9]{40}$/u.test(preview.recipientAddress)) ||
    (preview.withdrawalActivity !== undefined &&
      (!['usdt', 'weth-to-native-eth'].includes(preview.kind) ||
        preview.withdrawalActivity.version !== 1 ||
        (preview.withdrawalActivity.asset !== undefined &&
          preview.withdrawalActivity.asset !==
            (preview.kind === 'usdt' ? '0zk-usdt' : '0zk-weth')) ||
        preview.withdrawalActivity.cards.length !== 3))
  ) {
    throw new Error('Encrypted private-operation preview is invalid')
  }
  positive(preview.inputAmountAtomic, 'Private-operation input')
  positive(preview.outputAmountAtomic, 'Private-operation output')
  positive(preview.minimumOutputAtomic, 'Private-operation minimum output')
  nonnegative(preview.protocolFeeAtomic, 'Private-operation protocol fee')
  nonnegative(preview.broadcasterFeeUsdtAtomic, 'Private-operation broadcaster fee')
  positive(preview.gasEstimate, 'Private-operation gas estimate')
  positive(preview.gasPrice, 'Private-operation gas price')
  return structuredClone(preview)
}

function validateOperation(value: unknown): AnonymousPrivateOperation {
  if (!value || typeof value !== 'object') {
    throw new Error('Encrypted private operation is invalid')
  }
  const operation = value as AnonymousPrivateOperation
  const preview = validatePreview(operation.preview)
  if (
    operation.version !== 1 ||
    operation.id !== preview.id ||
    operation.kind !== preview.kind ||
    !(operation.stage in NEXT_STAGE) ||
    Number.isNaN(Date.parse(operation.createdAt)) ||
    Number.isNaN(Date.parse(operation.updatedAt))
  ) {
    throw new Error('Encrypted private operation is invalid')
  }
  if (
    operation.publicTransactionHash !== undefined &&
    !/^0x[a-fA-F0-9]{64}$/u.test(operation.publicTransactionHash)
  ) {
    throw new Error('Encrypted private-operation hash is invalid')
  }
  if (operation.settledOutputAtomic !== undefined) {
    positive(operation.settledOutputAtomic, 'Settled private-operation output')
  }
  if (operation.settledPrivateUsdtDebitAtomic !== undefined) {
    nonnegative(
      operation.settledPrivateUsdtDebitAtomic,
      'Settled private USDT debit'
    )
  }
  if (operation.settledPrivateWethDebitAtomic !== undefined) {
    positive(operation.settledPrivateWethDebitAtomic, 'Settled private WETH debit')
  }
  if (operation.settledPrivateUsdtRemainderAtomic !== undefined) {
    nonnegative(
      operation.settledPrivateUsdtRemainderAtomic,
      'Settled private USDT remainder'
    )
  }
  if (operation.settledPrivateWethRemainderAtomic !== undefined) {
    nonnegative(
      operation.settledPrivateWethRemainderAtomic,
      'Settled private WETH remainder'
    )
  }
  if (
    operation.settledPrivateHistoryTxids !== undefined &&
    (!Array.isArray(operation.settledPrivateHistoryTxids) ||
      operation.settledPrivateHistoryTxids.length === 0 ||
      new Set(operation.settledPrivateHistoryTxids).size !==
        operation.settledPrivateHistoryTxids.length ||
      operation.settledPrivateHistoryTxids.some(
        (txid) => !/^0x[a-fA-F0-9]{64}$/u.test(txid)
      ))
  ) {
    throw new Error('Settled private history evidence is invalid')
  }
  const expectsWethDebit =
    [
      'weth-to-native-eth',
      'private-weth-transfer',
      'private-weth-to-usdt'
    ].includes(operation.kind) ||
    (operation.kind === 'usdt' &&
      operation.preview.broadcasterFeeAsset === 'weth')
  if (
    operation.stage === 'confirmed' &&
    (operation.settledOutputAtomic === undefined ||
      operation.settledPrivateUsdtDebitAtomic === undefined ||
      operation.settledPrivateUsdtRemainderAtomic === undefined ||
      operation.settledPrivateWethRemainderAtomic === undefined ||
      (['private-usdt-transfer', 'private-weth-transfer'].includes(
        operation.kind
      )) !==
        (operation.settledPrivateHistoryTxids !== undefined) ||
      expectsWethDebit !== (operation.settledPrivateWethDebitAtomic !== undefined))
  ) {
    throw new Error('Confirmed private-operation settlement evidence is incomplete')
  }
  return structuredClone(operation)
}

function validatePrepared(
  value: RailgunPreparedPrivateTransaction,
  operation: AnonymousPrivateOperation
): RailgunPreparedPrivateTransaction {
  if (
    value.version !== 1 ||
    value.operationId !== operation.id ||
    value.operationKind !== operation.kind ||
    value.transaction.chainId !== 1 ||
    !/^0x[a-fA-F0-9]{40}$/u.test(value.transaction.to) ||
    !/^0x(?:[a-fA-F0-9]{2})+$/u.test(value.transaction.data) ||
    !Array.isArray(value.nullifiers) ||
    value.nullifiers.length === 0 ||
    (['private-usdt-to-weth', 'private-weth-to-usdt'].includes(operation.kind) &&
      !/^0x[a-fA-F0-9]{64}$/u.test(value.expectedShieldNpk ?? '')) ||
    (!['private-usdt-to-weth', 'private-weth-to-usdt'].includes(operation.kind) &&
      value.expectedShieldNpk !== undefined) ||
    Number.isNaN(Date.parse(value.generatedAt))
  ) {
    throw new Error('Encrypted private proof checkpoint is invalid')
  }
  return structuredClone(value)
}

function validateRecord(value: unknown): AnonymousPrivateOperationRecord {
  if (!value || typeof value !== 'object') {
    throw new Error('Encrypted private-operation record is invalid')
  }
  const record = value as AnonymousPrivateOperationRecord
  if (record.reviewOrigin !== undefined && !['desktop', 'agent-bridge'].includes(record.reviewOrigin)) {
    throw new Error('Encrypted private-operation origin is invalid')
  }
  const operation = validateOperation(record.operation)
  nonnegative(record.baselineUsdtSpendableAtomic, 'Baseline private USDT')
  nonnegative(record.baselineWethSpendableAtomic, 'Baseline private WETH')
  nonnegative(record.baselineUsdtTotalAtomic, 'Baseline total private USDT')
  nonnegative(record.baselineWethTotalAtomic, 'Baseline total private WETH')
  if (
    (record.privateSwap ? 1 : 0) +
      (record.privateTransfer ? 1 : 0) +
      (record.unshield ? 1 : 0) !==
    1
  ) {
    throw new Error('Encrypted private-operation review is ambiguous')
  }
  if (
    [
      'private-usdt-to-weth',
      'private-weth-to-usdt',
      'usdt-to-native-eth'
    ].includes(operation.kind) &&
    (!record.privateSwap || record.privateTransfer || record.unshield)
  ) {
    throw new Error('Encrypted private swap review is invalid')
  }
  if (
    ['private-usdt-transfer', 'private-weth-transfer'].includes(operation.kind) &&
    (!record.privateTransfer || record.privateSwap || record.unshield)
  ) {
    throw new Error('Encrypted private transfer review is invalid')
  }
  if (
    ![
      'private-usdt-to-weth',
      'private-weth-to-usdt',
      'usdt-to-native-eth',
      'private-usdt-transfer',
      'private-weth-transfer'
    ].includes(
      operation.kind
    ) &&
    (!record.unshield || record.privateSwap || record.privateTransfer)
  ) {
    throw new Error('Encrypted unshield review is invalid')
  }
  if (record.privateSwap) {
    const direction = record.privateSwap.plan.direction ?? 'usdt-to-weth'
    const outputMode = record.privateSwap.plan.outputMode ?? 'private'
    const publicNative = outputMode === 'public-native'
    const expectedKind = publicNative
      ? 'usdt-to-native-eth'
      : direction === 'weth-to-usdt'
        ? 'private-weth-to-usdt'
        : 'private-usdt-to-weth'
    const planRecipient = record.privateSwap.plan.recipientAddress
    const estimateRecipient = record.privateSwap.estimate.recipientAddress
    if (
      record.privateSwap.plan.operationId !== operation.id ||
      record.privateSwap.estimate.operationId !== operation.id ||
      (record.privateSwap.estimate.direction ?? 'usdt-to-weth') !== direction ||
      (record.privateSwap.estimate.outputMode ?? 'private') !== outputMode ||
      operation.kind !== expectedKind ||
      operation.preview.inputAsset !==
        (direction === 'weth-to-usdt' ? '0zk-weth' : '0zk-usdt') ||
      operation.preview.outputAsset !==
        (publicNative
          ? 'eth'
          : direction === 'weth-to-usdt'
            ? '0zk-usdt'
            : '0zk-weth') ||
      (publicNative &&
        (direction !== 'usdt-to-weth' ||
          !planRecipient ||
          !estimateRecipient ||
          operation.preview.recipientAddress?.toLowerCase() !==
            planRecipient.toLowerCase() ||
          estimateRecipient.toLowerCase() !== planRecipient.toLowerCase())) ||
      (!publicNative &&
        (planRecipient !== undefined ||
          estimateRecipient !== undefined ||
          operation.preview.recipientAddress !== undefined))
    ) {
      throw new Error('Encrypted private swap identity is invalid')
    }
  }
  if (
    record.privateTransfer &&
    (record.privateTransfer.estimate.operationId !== operation.id ||
      operation.kind !==
        ((record.privateTransfer.estimate.asset ?? '0zk-usdt') === '0zk-weth'
          ? 'private-weth-transfer'
          : 'private-usdt-transfer') ||
      operation.preview.inputAsset !==
        (record.privateTransfer.estimate.asset ?? '0zk-usdt') ||
      operation.preview.outputAsset !==
        (record.privateTransfer.estimate.asset ?? '0zk-usdt') ||
      !Array.isArray(record.privateTransfer.baselineHistoryTxids) ||
      new Set(record.privateTransfer.baselineHistoryTxids).size !==
        record.privateTransfer.baselineHistoryTxids.length ||
      record.privateTransfer.baselineHistoryTxids.some(
        (txid) => !/^0x[a-fA-F0-9]{64}$/u.test(txid)
      ))
  ) {
    throw new Error('Encrypted private transfer identity is invalid')
  }
  if (
    record.unshield &&
    (record.unshield.estimate.operationId !== operation.id ||
      record.unshield.estimate.kind !== operation.kind)
  ) {
    throw new Error('Encrypted unshield identity is invalid')
  }
  return {
    ...structuredClone(record),
    operation,
    ...(record.prepared
      ? { prepared: validatePrepared(record.prepared, operation) }
      : {})
  }
}

export class AnonymousPrivateOperationJournal {
  readonly #filePath: string
  readonly #profileId: string

  constructor(railgunDirectory: string, profileId: string) {
    this.#filePath = join(railgunDirectory, 'private-operations.json.enc')
    this.#profileId = profileId
  }

  async list(entropy: Uint8Array): Promise<readonly AnonymousPrivateOperationRecord[]> {
    return (await this.#load(entropy)).records.map((record) =>
      structuredClone(record)
    )
  }

  async get(
    entropy: Uint8Array,
    operationId: string
  ): Promise<AnonymousPrivateOperationRecord | undefined> {
    const record = (await this.#load(entropy)).records.find(
      (candidate) => candidate.operation.id === operationId
    )
    return record ? structuredClone(record) : undefined
  }

  async create(
    entropy: Uint8Array,
    record: AnonymousPrivateOperationRecord
  ): Promise<AnonymousPrivateOperationRecord> {
    const candidate = validateRecord(record)
    await this.#mutate(entropy, (stored) => {
      if (
        stored.records.some(
          (current) => current.operation.id === candidate.operation.id
        )
      ) {
        throw new Error('Private operation identity already exists')
      }
      return { ...stored, records: [...stored.records, candidate] }
    })
    return structuredClone(candidate)
  }

  async transition(
    entropy: Uint8Array,
    operationId: string,
    stage: AnonymousPrivateOperationStage,
    patch: OperationPatch = {}
  ): Promise<AnonymousPrivateOperationRecord> {
    let result: AnonymousPrivateOperationRecord | undefined
    await this.#mutate(entropy, (stored) => {
      const current = stored.records.find(
        (record) => record.operation.id === operationId
      )
      if (!current) throw new Error('Private operation was not found')
      if (stage === 'authorized' && current.operation.stage === 'reviewed' &&
        Date.parse(current.operation.preview.expiresAt) <= Date.now() + 40_000) {
        throw new Error('Private operation review expired; request a fresh quote')
      }
      if (stage === 'authorized' && stored.records.some(({ operation }) =>
        operation.id !== operationId && !['reviewed', 'confirmed', 'failed'].includes(operation.stage)
      )) {
        throw new Error('Another Anonymous private operation is still active')
      }
      if (!NEXT_STAGE[current.operation.stage].includes(stage)) {
        throw new Error(
          `Private operation cannot transition from ${current.operation.stage} to ${stage}`
        )
      }
      result = validateRecord({
        ...current,
        operation: {
          ...current.operation,
          ...patch,
          stage,
          updatedAt: new Date().toISOString(),
          ...(stage === 'failed'
            ? {
                error: cleanError(patch.error ?? 'Private operation failed'),
                recoverable: patch.recoverable ?? false
              }
            : { error: undefined, recoverable: undefined })
        }
      })
      return {
        ...stored,
        records: stored.records.map((record) =>
          record.operation.id === operationId ? result! : record
        )
      }
    })
    if (!result) throw new Error('Private operation was not updated')
    return structuredClone(result)
  }

  async savePrepared(
    entropy: Uint8Array,
    operationId: string,
    prepared: RailgunPreparedPrivateTransaction
  ): Promise<AnonymousPrivateOperationRecord> {
    let result: AnonymousPrivateOperationRecord | undefined
    await this.#mutate(entropy, (stored) => {
      const current = stored.records.find(
        (record) => record.operation.id === operationId
      )
      if (!current) throw new Error('Private operation was not found')
      if (current.operation.stage !== 'proof-generating') {
        throw new Error('Private proof can only checkpoint while generating')
      }
      const checked = validatePrepared(prepared, current.operation)
      if (
        current.prepared &&
        JSON.stringify(current.prepared) !== JSON.stringify(checked)
      ) {
        throw new Error('Private proof checkpoint conflicts')
      }
      result = validateRecord({
        ...current,
        prepared: checked,
        operation: {
          ...current.operation,
          stage: 'proof-ready',
          proofGeneratedAt: checked.generatedAt,
          updatedAt: new Date().toISOString()
        }
      })
      return {
        ...stored,
        records: stored.records.map((record) =>
          record.operation.id === operationId ? result! : record
        )
      }
    })
    if (!result) throw new Error('Private proof was not checkpointed')
    return structuredClone(result)
  }

  async #mutate(
    entropy: Uint8Array,
    mutation: (stored: StoredPrivateOperations) => StoredPrivateOperations
  ): Promise<void> {
    await withRailgunFileMutation(this.#filePath, entropy, async (copy) => {
      const stored = await this.#load(copy)
      await this.#write(copy, mutation(stored))
    })
  }

  async #load(entropy: Uint8Array): Promise<StoredPrivateOperations> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      const value = await readEncryptedRailgunJSON<unknown>(
        this.#filePath,
        keys.journalKey,
        'private-operations'
      )
      if (value === undefined) {
        return { version: 1, profileId: this.#profileId, records: [] }
      }
      if (
        !value ||
        typeof value !== 'object' ||
        Reflect.get(value, 'version') !== 1 ||
        Reflect.get(value, 'profileId') !== this.#profileId ||
        !Array.isArray(Reflect.get(value, 'records'))
      ) {
        throw new Error('Encrypted private-operation journal is invalid')
      }
      return {
        version: 1,
        profileId: this.#profileId,
        records: (Reflect.get(value, 'records') as unknown[]).map(validateRecord)
      }
    } finally {
      keys.wipe()
    }
  }

  async #write(
    entropy: Uint8Array,
    stored: StoredPrivateOperations
  ): Promise<void> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      await writeEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'private-operations',
        stored
      )
    } finally {
      keys.wipe()
    }
  }
}
