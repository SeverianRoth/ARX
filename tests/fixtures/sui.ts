import type {
  BalanceChange,
  CoinStruct,
  DryRunTransactionBlockResponse,
  SuiObjectResponse,
  SuiTransactionBlockResponse,
  TransactionEffects
} from '@mysten/sui/jsonRpc'
import { bcs } from '@mysten/sui/bcs'
import { toBase58 } from '@mysten/sui/utils'

import type { FakeHttpExchange } from '../../src/main/chains/foundation/testing/fakeTransport'
import {
  SUI_COIN_TYPE,
  SUI_NETWORKS
} from '../../src/main/chains/sui/constants'
import type { SuiObjectRef } from '../../src/main/chains/sui/types'

export const SUI_TEST_MNEMONIC =
  'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote'
export const SUI_TEST_ADDRESS =
  '0xff7461b8d07b4633e24b4bacb86dc74224a3a903662974c0a9d06254101081c5'
export const SUI_TEST_PUBLIC_KEY =
  '2292f77c31cc7e6d3c0b97636387e66c6fb0aceb579de99f8cf3be19ea86a418'
export const SUI_RECIPIENT =
  '0x2222222222222222222222222222222222222222222222222222222222222222'
export const TEST_COIN_TYPE =
  '0x3333333333333333333333333333333333333333333333333333333333333333::usdc::USDC'

export function objectId(index: number): string {
  return `0x${index.toString(16).padStart(64, '0')}`
}

export function digest(index: number): string {
  return toBase58(new Uint8Array(32).fill(index & 0xff))
}

export function coin(
  index: number,
  balance: bigint,
  coinType = SUI_COIN_TYPE,
  version = '1'
): CoinStruct {
  return {
    coinObjectId: objectId(index),
    version,
    digest: digest(index),
    balance: balance.toString(),
    coinType,
    previousTransaction: digest(index + 100)
  }
}

export function rpcExchange(
  _id: number,
  result: unknown,
  endpointClass: 'rpc' | 'broadcast' = 'rpc'
): FakeHttpExchange {
  return {
    endpointClass,
    url: SUI_NETWORKS['sui-mainnet'].graphqlUrl,
    method: 'POST',
    response: {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: graphqlData(result) })
    }
  }
}

export function rpcFailureExchange(
  _id: number,
  message: string,
  code = -32_000,
  data?: unknown,
  endpointClass: 'rpc' | 'broadcast' = 'rpc'
): FakeHttpExchange {
  return {
    endpointClass,
    url: SUI_NETWORKS['sui-mainnet'].graphqlUrl,
    method: 'POST',
    response: {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        errors: [
          {
            message: `${message} (${code})${
              data === undefined ? '' : `: ${String(data)}`
            }`
          }
        ]
      })
    }
  }
}

function ownerNode(owner: unknown): unknown {
  if (
    typeof owner === 'object' &&
    owner !== null &&
    'AddressOwner' in owner &&
    typeof owner.AddressOwner === 'string'
  ) {
    return {
      __typename: 'AddressOwner',
      address: { address: owner.AddressOwner }
    }
  }
  return { __typename: 'Immutable' }
}

function coinNode(value: CoinStruct): unknown {
  return {
    address: value.coinObjectId,
    version: Number(value.version),
    digest: value.digest,
    owner: ownerNode({ AddressOwner: SUI_TEST_ADDRESS }),
    contents: {
      json: { balance: value.balance },
      type: { repr: `0x2::coin::Coin<${value.coinType}>` }
    }
  }
}

function objectNode(value: SuiObjectResponse): unknown {
  const data = value.data
  if (!data) return null
  return {
    address: data.objectId,
    version: Number(data.version),
    digest: data.digest,
    owner: ownerNode(data.owner),
    asMoveObject: {
      contents: {
        type: { repr: data.type }
      }
    },
    asMovePackage: null,
    previousTransaction: null
  }
}

function serializedEffects(value: TransactionEffects): string {
  const status =
    value.status.status === 'success'
      ? { Success: true }
      : {
          Failure: {
            error: /MoveAbort/iu.test(value.status.error ?? '')
              ? {
                  MoveAbort: [
                    {
                      module: { address: objectId(1), name: 'test' },
                      function: 0,
                      instruction: 0,
                      functionName: null
                    },
                    '1'
                  ]
                }
              : { InsufficientGas: true },
            command: null
          }
        }
  return Buffer.from(
    bcs.TransactionEffects.serialize({
      V2: {
        status,
        executedEpoch: value.executedEpoch,
        gasUsed: value.gasUsed,
        transactionDigest: value.transactionDigest,
        gasObjectIndex: null,
        eventsDigest: value.eventsDigest ?? null,
        dependencies: value.dependencies,
        lamportVersion: value.gasObject.reference.version,
        changedObjects: [],
        unchangedConsensusObjects: [],
        auxDataDigest: null
      }
    }).toBytes()
  ).toString('base64')
}

function transactionNode(
  transactionDigest: string,
  value: TransactionEffects
): unknown {
  return {
    digest: transactionDigest,
    signatures: [],
    effects: {
      status: value.status.status === 'success' ? 'SUCCESS' : 'FAILURE',
      executionError:
        value.status.status === 'failure'
          ? { message: value.status.error ?? 'execution failed' }
          : null,
      epoch: { epochId: Number(value.executedEpoch) },
      effectsBcs: serializedEffects(value)
    }
  }
}

function historyNode(value: SuiTransactionBlockResponse): unknown {
  const timestamp = new Date(Number(value.timestampMs)).toISOString()
  return {
    digest: value.digest,
    sender: { address: value.transaction?.data.sender },
    effects: {
      status: value.effects?.status.status === 'failure' ? 'FAILURE' : 'SUCCESS',
      executionError:
        value.effects?.status.status === 'failure'
          ? { message: value.effects.status.error ?? 'execution failed' }
          : null,
      timestamp,
      checkpoint: {
        sequenceNumber: value.checkpoint,
        timestamp
      },
      gasEffects: {
        gasSummary: value.effects?.gasUsed
      },
      balanceChanges: {
        pageInfo: { hasNextPage: false },
        nodes: (value.balanceChanges ?? []).map((change) => ({
          owner: {
            address:
              typeof change.owner === 'object' &&
              change.owner !== null &&
              'AddressOwner' in change.owner
                ? change.owner.AddressOwner
                : objectId(0)
          },
          coinType: { repr: change.coinType },
          amount: change.amount
        }))
      }
    }
  }
}

export function historyGraphqlResponse(
  transactions: readonly SuiTransactionBlockResponse[],
  hasNextPage: boolean,
  nextCursor: string | null
): Response {
  return new Response(
    JSON.stringify({
      data: {
        address: {
          transactions: {
            pageInfo: {
              hasPreviousPage: hasNextPage,
              startCursor: nextCursor,
              endCursor: nextCursor
            },
            nodes: [...transactions].reverse().map(historyNode)
          }
        }
      }
    }),
    { headers: { 'content-type': 'application/json' } }
  )
}

function graphqlData(result: unknown): unknown {
  if (typeof result === 'string') {
    return { epoch: { referenceGasPrice: result } }
  }
  if (Array.isArray(result)) {
    return { multiGetObjects: result.map((value) => objectNode(value)) }
  }
  if (typeof result !== 'object' || result === null) return result
  if ('coinType' in result && 'totalBalance' in result) {
    const value = result as {
      coinType: string
      totalBalance: string
      fundsInAddressBalance?: string
    }
    return {
      address: {
        balance: {
          coinType: { repr: value.coinType },
          totalBalance: value.totalBalance,
          addressBalance: value.fundsInAddressBalance ?? '0'
        }
      }
    }
  }
  if ('decimals' in result && 'symbol' in result) {
    const value = result as Record<string, unknown>
    return {
      coinMetadata: {
        address: value.id,
        decimals: value.decimals,
        name: value.name,
        symbol: value.symbol,
        description: value.description,
        iconUrl: value.iconUrl
      }
    }
  }
  if ('data' in result && 'hasNextPage' in result) {
    const page = result as {
      data: unknown[]
      hasNextPage: boolean
      nextCursor?: string | null
    }
    const history = page.data.every(
      (value) =>
        typeof value === 'object' &&
        value !== null &&
        'digest' in value &&
        'effects' in value
    )
    const cursor =
      page.nextCursor ??
      (history
        ? (page.data.at(-1) as SuiTransactionBlockResponse | undefined)?.digest
        : null)
    return {
      address: {
        objects: {
          pageInfo: {
            hasNextPage: page.hasNextPage,
            endCursor: page.nextCursor ?? null
          },
          nodes: history ? [] : (page.data as CoinStruct[]).map(coinNode)
        },
        transactions: {
          pageInfo: {
            hasPreviousPage: page.hasNextPage,
            startCursor: cursor,
            endCursor: cursor
          },
          nodes: history
            ? [...(page.data as SuiTransactionBlockResponse[])]
                .reverse()
                .map(historyNode)
            : []
        }
      }
    }
  }
  if ('effects' in result && ('results' in result || 'suggestedGasPrice' in result)) {
    const value = result as { effects: TransactionEffects }
    return {
      simulateTransaction: {
        effects: {
          transaction: transactionNode(
            value.effects.transactionDigest,
            value.effects
          )
        },
        outputs: []
      }
    }
  }
  if ('digest' in result && 'effects' in result) {
    const value = result as {
      digest: string
      effects: TransactionEffects
    }
    return {
      executeTransaction: {
        effects: {
          transaction: transactionNode(value.digest, value.effects)
        }
      }
    }
  }
  return result
}

export const GAS_USED = Object.freeze({
  computationCost: '1000000',
  storageCost: '2000000',
  storageRebate: '500000',
  nonRefundableStorageFee: '10000'
})

export function effects(
  transactionDigest = digest(240),
  status: TransactionEffects['status'] = { status: 'success' },
  gasCoin = coin(90, 20_000_000n)
): TransactionEffects {
  return {
    messageVersion: 'v1',
    status,
    executedEpoch: '1',
    gasUsed: { ...GAS_USED },
    transactionDigest,
    gasObject: {
      owner: { AddressOwner: SUI_TEST_ADDRESS },
      reference: {
        objectId: gasCoin.coinObjectId,
        version: gasCoin.version,
        digest: gasCoin.digest
      }
    },
    dependencies: []
  }
}

export function devInspectResult(
  status: TransactionEffects['status'] = { status: 'success' }
): unknown {
  return {
    effects: effects(digest(240), status),
    events: [],
    results: []
  }
}

export function dryRunResult(
  status: TransactionEffects['status'] = { status: 'success' },
  gasCoin = coin(90, 20_000_000n)
): DryRunTransactionBlockResponse {
  return {
    effects: effects(digest(241), status, gasCoin),
    events: [],
    balanceChanges: [],
    objectChanges: [],
    suggestedGasPrice: '1000',
    input: {
      messageVersion: 'v1',
      sender: SUI_TEST_ADDRESS,
      gasData: {
        owner: SUI_TEST_ADDRESS,
        budget: '3500000',
        price: '1000',
        payment: [
          {
            objectId: gasCoin.coinObjectId,
            version: gasCoin.version,
            digest: gasCoin.digest
          }
        ]
      },
      transaction: {
        kind: 'ProgrammableTransaction',
        inputs: [],
        transactions: []
      }
    }
  }
}

export function freshObjects(
  refs: readonly Pick<SuiObjectRef, 'objectId' | 'version' | 'digest' | 'coinType'>[],
  owner = SUI_TEST_ADDRESS
): SuiObjectResponse[] {
  return refs.map((ref) => ({
    data: {
      objectId: ref.objectId,
      version: ref.version,
      digest: ref.digest,
      owner: { AddressOwner: owner },
      type: `0x2::coin::Coin<${ref.coinType}>`
    }
  }))
}

export function historyTransaction(input: {
  transactionDigest: string
  sender: string
  balanceChanges?: BalanceChange[]
  status?: TransactionEffects['status']
  timestampMs?: string
  checkpoint?: string
}): SuiTransactionBlockResponse {
  const gasCoin = coin(90, 20_000_000n)
  return {
    digest: input.transactionDigest,
    checkpoint: input.checkpoint ?? '77',
    timestampMs: input.timestampMs ?? '1700000000000',
    balanceChanges: input.balanceChanges ?? [],
    effects: effects(input.transactionDigest, input.status, gasCoin),
    transaction: {
      txSignatures: [],
      data: {
        messageVersion: 'v1',
        sender: input.sender,
        gasData: {
          owner: input.sender,
          budget: '3500000',
          price: '1000',
          payment: [
            {
              objectId: gasCoin.coinObjectId,
              version: gasCoin.version,
              digest: gasCoin.digest
            }
          ]
        },
        transaction: {
          kind: 'ProgrammableTransaction',
          inputs: [],
          transactions: []
        }
      }
    }
  }
}
