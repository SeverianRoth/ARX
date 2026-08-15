import {
  isValidSuiObjectId,
  isValidTransactionDigest,
  normalizeStructTag,
  normalizeSuiObjectId
} from '@mysten/sui/utils'

import { ChainAdapterError } from '../foundation/errors'
import {
  SUI_COIN_PAGE_SIZE,
  SUI_MAX_COIN_OBJECTS,
  SUI_MAX_TRANSACTION_COIN_OBJECTS,
  SUI_OBJECT_QUERY_CHUNK_SIZE
} from './constants'
import type { SuiRpcClient } from './rpc'
import type {
  SuiCoinObject,
  SuiObjectRef,
  SuiSelectedCoins
} from './types'
import {
  normalizeAccountAddress,
  normalizeCoinType,
  parseAtomicAmount
} from './validation'

const U64_MAX = (1n << 64n) - 1n

function toCoinObject(
  value: {
    objectId: string
    version: string
    digest: string
    balance: string
    type: string
  },
  expectedCoinType: string
): SuiCoinObject {
  if (
    !isValidSuiObjectId(value.objectId) ||
    !isValidTransactionDigest(value.digest)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned a malformed coin object reference'
    )
  }
  let objectType: string
  try {
    objectType = normalizeStructTag(value.type)
  } catch {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned a malformed coin object type'
    )
  }
  if (objectType !== expectedCoinObjectType(expectedCoinType)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned a coin object of the wrong type'
    )
  }
  parseAtomicAmount(value.version, { allowZero: true, label: 'Object version' })
  const balance = parseAtomicAmount(value.balance, {
    allowZero: true,
    label: 'Coin balance'
  })
  return {
    objectId: normalizeSuiObjectId(value.objectId),
    version: value.version,
    digest: value.digest,
    balance,
    coinType: expectedCoinType
  }
}

export async function collectSuiCoinObjects(
  client: SuiRpcClient,
  owner: string,
  requestedCoinType: string
): Promise<readonly SuiCoinObject[]> {
  const normalizedOwner = normalizeAccountAddress(owner)
  const coinType = normalizeCoinType(requestedCoinType)
  const coins: SuiCoinObject[] = []
  const objectIds = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | null | undefined

  do {
    if (cursor) {
      if (cursors.has(cursor)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui node repeated a coin pagination cursor'
        )
      }
      cursors.add(cursor)
    }
    const page = await client.listCoins({
      owner: normalizedOwner,
      coinType,
      cursor,
      limit: SUI_COIN_PAGE_SIZE
    })
    if (!Array.isArray(page.objects)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node returned malformed coin pagination data'
      )
    }
    for (const rawCoin of page.objects) {
      const coin = toCoinObject(rawCoin, coinType)
      if (objectIds.has(coin.objectId)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui node returned a duplicate coin object'
        )
      }
      objectIds.add(coin.objectId)
      coins.push(coin)
      if (coins.length > SUI_MAX_COIN_OBJECTS) {
        throw new ChainAdapterError(
          'unsupported',
          'The account has too many Sui coin objects for a safe local plan'
        )
      }
    }
    if (page.hasNextPage && !page.cursor) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node omitted the next coin pagination cursor'
      )
    }
    cursor = page.hasNextPage ? page.cursor : undefined
  } while (cursor)

  return coins
}

function deterministicCoinOrder(
  left: SuiCoinObject,
  right: SuiCoinObject
): number {
  if (left.balance !== right.balance) return left.balance > right.balance ? -1 : 1
  return left.objectId.localeCompare(right.objectId)
}

export function selectSuiCoins(
  available: readonly SuiCoinObject[],
  required: bigint,
  options: {
    excludeObjectIds?: ReadonlySet<string>
    useAll?: boolean
    resourceLabel?: string
  } = {}
): SuiSelectedCoins {
  const excluded = options.excludeObjectIds ?? new Set<string>()
  const candidates = available
    .filter((coin) => !excluded.has(coin.objectId) && coin.balance > 0n)
    .sort(deterministicCoinOrder)
  const selected: SuiCoinObject[] = []
  let total = 0n
  for (const coin of candidates) {
    selected.push(coin)
    total += coin.balance
    if (total > U64_MAX) {
      throw new ChainAdapterError(
        'unsupported',
        'The selected Sui coin objects exceed the u64 balance limit'
      )
    }
    if (!options.useAll && total >= required) break
  }
  if (total < required) {
    throw new ChainAdapterError(
      'insufficient_balance',
      `Insufficient ${options.resourceLabel ?? 'coin'} balance`
    )
  }
  if (selected.length === 0) {
    throw new ChainAdapterError(
      'insufficient_balance',
      `No spendable ${options.resourceLabel ?? 'coin'} objects are available`
    )
  }
  if (selected.length > SUI_MAX_TRANSACTION_COIN_OBJECTS) {
    throw new ChainAdapterError(
      'unsupported',
      'The Sui transaction requires too many coin objects'
    )
  }
  return { coins: selected, total }
}

function expectedCoinObjectType(coinType: string): string {
  return normalizeStructTag(`0x2::coin::Coin<${coinType}>`)
}

export async function assertFreshSuiObjectRefs(
  client: SuiRpcClient,
  owner: string,
  refs: readonly SuiObjectRef[]
): Promise<void> {
  const normalizedOwner = normalizeAccountAddress(owner)
  const expected = new Map<string, SuiObjectRef>()
  const seenResponses = new Set<string>()
  for (const ref of refs) {
    if (expected.has(ref.objectId)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui transaction reused a coin object as both gas and input'
      )
    }
    expected.set(ref.objectId, ref)
  }

  for (let offset = 0; offset < refs.length; offset += SUI_OBJECT_QUERY_CHUNK_SIZE) {
    const chunk = refs.slice(offset, offset + SUI_OBJECT_QUERY_CHUNK_SIZE)
    const chunkIds = new Set(chunk.map((ref) => ref.objectId))
    const { objects: responses } = await client.getObjects({
      objectIds: chunk.map((ref) => ref.objectId)
    })
    if (!Array.isArray(responses) || responses.length !== chunk.length) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node returned an incomplete object freshness response'
      )
    }
    for (const data of responses) {
      if (data instanceof Error) {
        throw new ChainAdapterError(
          'stale_state',
          'A Sui coin object is no longer available'
        )
      }
      const objectId = normalizeSuiObjectId(data.objectId)
      const ref = expected.get(objectId)
      if (
        !ref ||
        !chunkIds.has(objectId) ||
        seenResponses.has(objectId)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui node returned an unexpected object freshness result'
        )
      }
      seenResponses.add(objectId)
      const addressOwner =
        data.owner.$kind === 'AddressOwner'
          ? normalizeAccountAddress(data.owner.AddressOwner)
          : undefined
      let objectType: string | undefined
      try {
        objectType = data.type ? normalizeStructTag(data.type) : undefined
      } catch {
        objectType = undefined
      }
      if (
        data.version !== ref.version ||
        data.digest !== ref.digest ||
        addressOwner !== normalizedOwner ||
        objectType !== expectedCoinObjectType(ref.coinType)
      ) {
        throw new ChainAdapterError(
          'stale_state',
          'A Sui coin object changed after selection'
        )
      }
    }
  }
  if (seenResponses.size !== refs.length) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node omitted an object freshness result'
    )
  }
}

export function toPreparedObjectRef(
  coin: SuiCoinObject,
  role: SuiObjectRef['role']
): SuiObjectRef {
  return {
    objectId: coin.objectId,
    version: coin.version,
    digest: coin.digest,
    balance: coin.balance.toString(),
    coinType: coin.coinType,
    role
  }
}
