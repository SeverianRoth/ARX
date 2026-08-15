import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import type {
  AnonymousFundingOperation,
  AnonymousFundingSourceAsset,
  AnonymousFundingSourceProfile,
  AnonymousFundingStage
} from '../../shared/privacy'
import {
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON
} from './railgunStorage'

const FUNDED_TEST_PRINCIPAL_ATOMIC = 10_000_000n

const NEXT_STAGES: Readonly<
  Record<AnonymousFundingStage, readonly AnonymousFundingStage[]>
> = Object.freeze({
  reviewed: ['authorized', 'failed'],
  authorized: ['public-swap-submitting', 'approval-reset-submitting', 'approval-submitting', 'shield-submitting', 'failed'],
  'public-swap-submitting': ['public-swap-confirming', 'public-swap-confirmed', 'failed'],
  'public-swap-confirming': ['public-swap-confirmed', 'failed'],
  'public-swap-confirmed': ['approval-reset-submitting', 'approval-submitting', 'shield-submitting', 'failed'],
  'approval-reset-submitting': ['approval-reset-confirming', 'approval-reset-confirmed', 'failed'],
  'approval-reset-confirming': ['approval-reset-confirmed', 'failed'],
  'approval-reset-confirmed': ['approval-submitting', 'failed'],
  'approval-submitting': ['approval-confirming', 'approval-confirmed', 'failed'],
  'approval-confirming': ['approval-confirmed', 'failed'],
  'approval-confirmed': ['shield-submitting', 'failed'],
  'shield-submitting': ['shield-confirming', 'shield-confirmed', 'failed'],
  'shield-confirming': ['shield-confirmed', 'failed'],
  'shield-confirmed': ['poi-standby', 'poi-generating', 'spendable', 'failed'],
  'poi-standby': ['poi-generating', 'spendable', 'failed'],
  'poi-generating': ['poi-standby', 'spendable', 'failed'],
  spendable: [],
  failed: [
    'authorized',
    'public-swap-submitting',
    'public-swap-confirming',
    'public-swap-confirmed',
    'approval-reset-submitting',
    'approval-reset-confirming',
    'approval-reset-confirmed',
    'approval-submitting',
    'approval-confirming',
    'approval-confirmed',
    'shield-submitting',
    'shield-confirming',
    'shield-confirmed',
    'poi-standby',
    'poi-generating',
    'spendable'
  ]
})

interface StoredFundingJournal {
  readonly version: 1
  readonly profileId: string
  readonly operations: readonly AnonymousFundingOperation[]
}

type FundingOperationPatch = Partial<
  Omit<
    AnonymousFundingOperation,
    | 'version'
    | 'id'
    | 'authorizationScope'
    | 'sourceProfile'
    | 'destinationProfile'
    | 'sourceAsset'
    | 'sourceAmount'
    | 'principalAtomic'
    | 'principalUsdtAtomic'
    | 'terminalAsset'
    | 'automaticUnshield'
    | 'stage'
    | 'createdAt'
  >
>

function cleanError(error: string): string {
  return error
    .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 240)
}

function assertAtomic(value: string, label: string): bigint {
  let parsed: bigint
  try {
    parsed = BigInt(value)
  } catch {
    throw new Error(`${label} is invalid`)
  }
  if (parsed <= 0n) throw new Error(`${label} must be positive`)
  return parsed
}

function assertOperation(value: unknown): AnonymousFundingOperation {
  if (!value || typeof value !== 'object') {
    throw new Error('Encrypted Anonymous funding operation is invalid')
  }
  const operation = value as AnonymousFundingOperation
  if (
    operation.version !== 1 ||
    typeof operation.id !== 'string' ||
    !['funded-test', 'user'].includes(operation.authorizationScope) ||
    !['main', 'agent', 'anonymous'].includes(operation.sourceProfile) ||
    operation.destinationProfile !== 'anonymous' ||
    !['eth', 'usdt'].includes(operation.sourceAsset) ||
    !['0zk-usdt', '0zk-weth'].includes(operation.terminalAsset) ||
    operation.automaticUnshield !== false ||
    !(operation.stage in NEXT_STAGES) ||
    !Array.isArray(operation.decodedActions)
  ) {
    throw new Error('Encrypted Anonymous funding operation is invalid')
  }
  const principal = assertAtomic(
    operation.principalAtomic ?? operation.principalUsdtAtomic,
    'Anonymous funding principal'
  )
  if (
    operation.authorizationScope === 'funded-test' &&
    (operation.sourceProfile !== 'agent' ||
      operation.terminalAsset !== '0zk-usdt' ||
      principal !== FUNDED_TEST_PRINCIPAL_ATOMIC)
  ) {
    throw new Error('Funded-test Anonymous operation exceeds its authority')
  }
  if (
    (operation.publicSwapRetryCount !== undefined &&
      (!Number.isInteger(operation.publicSwapRetryCount) ||
        operation.publicSwapRetryCount < 0 ||
        operation.publicSwapRetryCount > 100)) ||
    (operation.lastPublicSwapRetryError !== undefined &&
      (typeof operation.lastPublicSwapRetryError !== 'string' ||
        operation.lastPublicSwapRetryError.length > 240)) ||
    (operation.nextPublicSwapRetryAt !== undefined &&
      !Number.isFinite(Date.parse(operation.nextPublicSwapRetryAt)))
  ) {
    throw new Error('Anonymous funding retry state is invalid')
  }
  if (
    operation.shieldConfirmedAt !== undefined &&
    !Number.isFinite(Date.parse(operation.shieldConfirmedAt))
  ) {
    throw new Error('Anonymous funding shield confirmation time is invalid')
  }
  return structuredClone(operation)
}

function parseJournal(value: unknown, profileId: string): StoredFundingJournal {
  if (
    !value ||
    typeof value !== 'object' ||
    Reflect.get(value, 'version') !== 1 ||
    Reflect.get(value, 'profileId') !== profileId ||
    !Array.isArray(Reflect.get(value, 'operations'))
  ) {
    throw new Error('Encrypted Anonymous funding journal is invalid')
  }
  return {
    version: 1,
    profileId,
    operations: (Reflect.get(value, 'operations') as unknown[]).map(
      assertOperation
    )
  }
}

export class AnonymousFundingJournal {
  readonly #filePath: string
  readonly #profileId: string
  #queue: Promise<void> = Promise.resolve()

  constructor(railgunDirectory: string, profileId: string) {
    this.#filePath = join(railgunDirectory, 'funding-operations.json.enc')
    this.#profileId = profileId
  }

  async list(entropy: Uint8Array): Promise<readonly AnonymousFundingOperation[]> {
    const journal = await this.#load(entropy)
    return journal.operations.map((operation) => structuredClone(operation))
  }

  async create(
    entropy: Uint8Array,
    input: {
      readonly authorizationScope: 'funded-test' | 'user'
      readonly sourceProfile: AnonymousFundingSourceProfile
      readonly sourceAsset: AnonymousFundingSourceAsset
      readonly sourceAmount: string
      readonly terminalAsset?: '0zk-usdt' | '0zk-weth'
      readonly principalAtomic?: string
      readonly principalUsdtAtomic: string
      readonly expectedPrivateAtomic?: string
      readonly minimumPrivateAtomic?: string
      readonly baselinePrivateAtomic?: string
      readonly baselinePrivateWethAtomic?: string
      readonly expectedPrivateUsdtAtomic?: string
      readonly minimumPrivateUsdtAtomic?: string
      readonly baselinePrivateUsdtAtomic?: string
      readonly quoteId?: string
      readonly quoteProvider?: string
      readonly quoteExpiresAt?: string
      readonly maximumPublicSwapNetworkFeeWei?: string
      readonly publicSwapRouteCommitment?: string
    }
  ): Promise<AnonymousFundingOperation> {
    if (
      input.sourceAsset === 'eth' &&
      (input.terminalAsset ?? '0zk-usdt') === '0zk-usdt' &&
      (!input.quoteId ||
        !input.quoteProvider ||
        !input.quoteExpiresAt ||
        !input.maximumPublicSwapNetworkFeeWei ||
        !/^0x[a-fA-F0-9]{64}$/u.test(
          input.publicSwapRouteCommitment ?? ''
        ))
    ) {
      throw new Error('Anonymous ETH funding review policy is incomplete')
    }
    if (input.maximumPublicSwapNetworkFeeWei) {
      assertAtomic(
        input.maximumPublicSwapNetworkFeeWei,
        'Anonymous public swap maximum fee'
      )
    }
    const now = new Date().toISOString()
    const operation = assertOperation({
      version: 1,
      id: randomUUID(),
      ...input,
      destinationProfile: 'anonymous',
      terminalAsset: input.terminalAsset ?? '0zk-usdt',
      automaticUnshield: false,
      stage: 'reviewed',
      createdAt: now,
      updatedAt: now,
      decodedActions: []
    })
    await this.#mutate(entropy, (journal) => ({
      ...journal,
      operations: [...journal.operations, operation]
    }))
    return operation
  }

  async transition(
    entropy: Uint8Array,
    id: string,
    stage: AnonymousFundingStage,
    patch: FundingOperationPatch = {}
  ): Promise<AnonymousFundingOperation> {
    let updated: AnonymousFundingOperation | undefined
    await this.#mutate(entropy, (journal) => {
      const current = journal.operations.find((operation) => operation.id === id)
      if (!current) throw new Error('Anonymous funding operation was not found')
      if (!NEXT_STAGES[current.stage].includes(stage)) {
        throw new Error(
          `Anonymous funding cannot transition from ${current.stage} to ${stage}`
        )
      }
      updated = assertOperation({
        ...current,
        ...patch,
        stage,
        updatedAt: new Date().toISOString(),
        ...(stage === 'failed'
          ? {
              error: cleanError(patch.error ?? 'Anonymous funding failed'),
              recoverable: patch.recoverable ?? false
            }
          : { error: undefined, recoverable: undefined })
      })
      return {
        ...journal,
        operations: journal.operations.map((operation) =>
          operation.id === id ? updated! : operation
        )
      }
    })
    if (!updated) throw new Error('Anonymous funding operation was not updated')
    return structuredClone(updated)
  }

  async patch(
    entropy: Uint8Array,
    id: string,
    patch: FundingOperationPatch
  ): Promise<AnonymousFundingOperation> {
    let updated: AnonymousFundingOperation | undefined
    await this.#mutate(entropy, (journal) => {
      const current = journal.operations.find((operation) => operation.id === id)
      if (!current) throw new Error('Anonymous funding operation was not found')
      updated = assertOperation({
        ...current,
        ...patch,
        updatedAt: new Date().toISOString()
      })
      return {
        ...journal,
        operations: journal.operations.map((operation) =>
          operation.id === id ? updated! : operation
        )
      }
    })
    if (!updated) throw new Error('Anonymous funding operation was not patched')
    return structuredClone(updated)
  }

  async recover(
    entropy: Uint8Array,
    id: string,
    stage: Exclude<AnonymousFundingStage, 'reviewed' | 'failed' | 'spendable'>,
    patch: FundingOperationPatch = {}
  ): Promise<AnonymousFundingOperation> {
    let updated: AnonymousFundingOperation | undefined
    await this.#mutate(entropy, (journal) => {
      const current = journal.operations.find((operation) => operation.id === id)
      if (!current) throw new Error('Anonymous funding operation was not found')
      if (current.stage === 'reviewed' || current.stage === 'spendable') {
        throw new Error(`Anonymous funding ${current.stage} state is immutable`)
      }
      updated = assertOperation({
        ...current,
        ...patch,
        stage,
        error: undefined,
        recoverable: undefined,
        updatedAt: new Date().toISOString()
      })
      return {
        ...journal,
        operations: journal.operations.map((operation) =>
          operation.id === id ? updated! : operation
        )
      }
    })
    if (!updated) throw new Error('Anonymous funding operation was not recovered')
    return structuredClone(updated)
  }

  async #mutate(
    entropy: Uint8Array,
    mutation: (journal: StoredFundingJournal) => StoredFundingJournal
  ): Promise<void> {
    const entropyCopy = Uint8Array.from(entropy)
    const operation = this.#queue.then(async () => {
      const journal = await this.#load(entropyCopy)
      await this.#write(entropyCopy, mutation(journal))
    })
    this.#queue = operation.then(
      () => undefined,
      () => undefined
    )
    try {
      await operation
    } finally {
      entropyCopy.fill(0)
    }
  }

  async #load(entropy: Uint8Array): Promise<StoredFundingJournal> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      const stored = await readEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'funding-operations'
      )
      if (stored === undefined) {
        return { version: 1, profileId: this.#profileId, operations: [] }
      }
      return parseJournal(stored, this.#profileId)
    } finally {
      keys.wipe()
    }
  }

  async #write(
    entropy: Uint8Array,
    journal: StoredFundingJournal
  ): Promise<void> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      await writeEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'funding-operations',
        journal
      )
    } finally {
      keys.wipe()
    }
  }
}
