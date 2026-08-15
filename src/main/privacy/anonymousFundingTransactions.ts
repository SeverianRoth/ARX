import { join } from 'node:path'

import { Transaction } from 'ethers'

import {
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON
} from './railgunStorage'

export type AnonymousFundingTransactionKind =
  | 'wrap'
  | 'approval-reset'
  | 'approval'
  | 'shield'

export type AnonymousFundingTransactionStatus =
  | 'signed'
  | 'submitted'
  | 'confirmed'
  | 'failed'

export interface AnonymousFundingTransactionCheckpoint {
  readonly version: 1
  readonly operationId: string
  readonly kind: AnonymousFundingTransactionKind
  readonly rawTransaction: string
  readonly transactionHash: string
  readonly nonce: number
  readonly status: AnonymousFundingTransactionStatus
  readonly signedAt: string
  readonly updatedAt: string
  readonly blockNumber?: number
  readonly feePaidAtomic?: string
  readonly error?: string
}

interface StoredCheckpoints {
  readonly version: 1
  readonly profileId: string
  readonly checkpoints: readonly AnonymousFundingTransactionCheckpoint[]
}

function cleanError(value: string): string {
  return value
    .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 240)
}

function validateCheckpoint(
  value: unknown
): AnonymousFundingTransactionCheckpoint {
  if (!value || typeof value !== 'object') {
    throw new Error('Encrypted Anonymous funding transaction is invalid')
  }
  const checkpoint = value as AnonymousFundingTransactionCheckpoint
  if (
    checkpoint.version !== 1 ||
    typeof checkpoint.operationId !== 'string' ||
    !['wrap', 'approval-reset', 'approval', 'shield'].includes(checkpoint.kind) ||
    !['signed', 'submitted', 'confirmed', 'failed'].includes(
      checkpoint.status
    ) ||
    !Number.isSafeInteger(checkpoint.nonce) ||
    checkpoint.nonce < 0 ||
    typeof checkpoint.rawTransaction !== 'string'
  ) {
    throw new Error('Encrypted Anonymous funding transaction is invalid')
  }
  const transaction = Transaction.from(checkpoint.rawTransaction)
  if (
    !transaction.hash ||
    transaction.hash.toLowerCase() !== checkpoint.transactionHash.toLowerCase()
  ) {
    throw new Error('Encrypted Anonymous funding transaction hash is invalid')
  }
  return structuredClone(checkpoint)
}

export class AnonymousFundingTransactionStore {
  readonly #filePath: string
  readonly #profileId: string
  #queue: Promise<void> = Promise.resolve()

  constructor(railgunDirectory: string, profileId: string) {
    this.#filePath = join(
      railgunDirectory,
      'funding-transactions.json.enc'
    )
    this.#profileId = profileId
  }

  async list(
    entropy: Uint8Array,
    operationId: string
  ): Promise<readonly AnonymousFundingTransactionCheckpoint[]> {
    const stored = await this.#load(entropy)
    return stored.checkpoints
      .filter((checkpoint) => checkpoint.operationId === operationId)
      .map((checkpoint) => structuredClone(checkpoint))
  }

  async saveSigned(
    entropy: Uint8Array,
    input: {
      readonly operationId: string
      readonly kind: AnonymousFundingTransactionKind
      readonly rawTransaction: string
    }
  ): Promise<AnonymousFundingTransactionCheckpoint> {
    const transaction = Transaction.from(input.rawTransaction)
    if (!transaction.hash) {
      throw new Error('Signed Anonymous funding transaction has no hash')
    }
    let result: AnonymousFundingTransactionCheckpoint | undefined
    await this.#mutate(entropy, (stored) => {
      const existing = stored.checkpoints.find(
        (checkpoint) =>
          checkpoint.operationId === input.operationId &&
          checkpoint.kind === input.kind
      )
      if (existing) {
        if (existing.rawTransaction !== input.rawTransaction) {
          throw new Error('Anonymous funding transaction checkpoint conflicts')
        }
        result = existing
        return stored
      }
      const now = new Date().toISOString()
      result = validateCheckpoint({
        version: 1,
        ...input,
        transactionHash: transaction.hash,
        nonce: transaction.nonce,
        status: 'signed',
        signedAt: now,
        updatedAt: now
      })
      return {
        ...stored,
        checkpoints: [...stored.checkpoints, result]
      }
    })
    if (!result) throw new Error('Anonymous funding transaction was not saved')
    return structuredClone(result)
  }

  markSubmitted(
    entropy: Uint8Array,
    operationId: string,
    kind: AnonymousFundingTransactionKind
  ): Promise<AnonymousFundingTransactionCheckpoint> {
    return this.#mark(entropy, operationId, kind, 'submitted')
  }

  markConfirmed(
    entropy: Uint8Array,
    operationId: string,
    kind: AnonymousFundingTransactionKind,
    confirmation: { readonly blockNumber: number; readonly feePaidAtomic: string }
  ): Promise<AnonymousFundingTransactionCheckpoint> {
    return this.#mark(
      entropy,
      operationId,
      kind,
      'confirmed',
      confirmation
    )
  }

  markFailed(
    entropy: Uint8Array,
    operationId: string,
    kind: AnonymousFundingTransactionKind,
    error: string
  ): Promise<AnonymousFundingTransactionCheckpoint> {
    return this.#mark(entropy, operationId, kind, 'failed', {
      error: cleanError(error)
    })
  }

  async #mark(
    entropy: Uint8Array,
    operationId: string,
    kind: AnonymousFundingTransactionKind,
    status: AnonymousFundingTransactionStatus,
    patch: Partial<AnonymousFundingTransactionCheckpoint> = {}
  ): Promise<AnonymousFundingTransactionCheckpoint> {
    let result: AnonymousFundingTransactionCheckpoint | undefined
    await this.#mutate(entropy, (stored) => {
      const current = stored.checkpoints.find(
        (checkpoint) =>
          checkpoint.operationId === operationId && checkpoint.kind === kind
      )
      if (!current) {
        throw new Error('Anonymous funding transaction checkpoint was not found')
      }
      if (current.status === 'confirmed' && status !== 'confirmed') {
        throw new Error('Confirmed Anonymous funding transaction is immutable')
      }
      result = validateCheckpoint({
        ...current,
        ...patch,
        status,
        updatedAt: new Date().toISOString()
      })
      return {
        ...stored,
        checkpoints: stored.checkpoints.map((checkpoint) =>
          checkpoint.operationId === operationId && checkpoint.kind === kind
            ? result!
            : checkpoint
        )
      }
    })
    if (!result) throw new Error('Anonymous funding transaction was not updated')
    return structuredClone(result)
  }

  async #mutate(
    entropy: Uint8Array,
    mutation: (stored: StoredCheckpoints) => StoredCheckpoints
  ): Promise<void> {
    const entropyCopy = Uint8Array.from(entropy)
    const operation = this.#queue.then(async () => {
      const stored = await this.#load(entropyCopy)
      await this.#write(entropyCopy, mutation(stored))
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

  async #load(entropy: Uint8Array): Promise<StoredCheckpoints> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      const value = await readEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'funding-transactions'
      )
      if (value === undefined) {
        return { version: 1, profileId: this.#profileId, checkpoints: [] }
      }
      if (
        !value ||
        typeof value !== 'object' ||
        Reflect.get(value, 'version') !== 1 ||
        Reflect.get(value, 'profileId') !== this.#profileId ||
        !Array.isArray(Reflect.get(value, 'checkpoints'))
      ) {
        throw new Error('Encrypted Anonymous funding transactions are invalid')
      }
      return {
        version: 1,
        profileId: this.#profileId,
        checkpoints: (
          Reflect.get(value, 'checkpoints') as unknown[]
        ).map(validateCheckpoint)
      }
    } finally {
      keys.wipe()
    }
  }

  async #write(
    entropy: Uint8Array,
    stored: StoredCheckpoints
  ): Promise<void> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      await writeEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'funding-transactions',
        stored
      )
    } finally {
      keys.wipe()
    }
  }
}
