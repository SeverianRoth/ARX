import { SuiGraphQLClient } from '@mysten/sui/graphql'
import { isValidTransactionDigest } from '@mysten/sui/utils'

import { ChainAdapterError } from '../foundation/errors'
import type { ChainEndpointClass, ChainTransport } from '../foundation/transport'
import { SUI_NETWORKS, type SuiNetworkId } from './constants'
import { tryNormalizeAccountAddress } from './validation'

const MAX_GRAPHQL_REQUEST_BYTES = 4 * 1024 * 1024
const MAX_GRAPHQL_RESPONSE_BYTES = 16 * 1024 * 1024
const MAX_GRAPHQL_DIAGNOSTIC_LENGTH = 4_096
const MAX_HISTORY_BALANCE_CHANGES = 50
const STALE_OBJECT_PATTERN =
  /(?:stale|ObjectVersion|transaction needs to be rebuilt|could not find the referenced object|version (?:is )?(?:mismatch|unavailable)|version.*unavailable for consumption|object.*(?:version|digest).*(?:mismatch|changed|invalid|unavailable)|input object.*(?:deleted|not exist|unavailable))/iu
const INSUFFICIENT_PATTERN =
  /(?:insufficient|GasBalanceTooLow|InsufficientCoinBalance|No valid gas coin)/iu
const EXECUTE_MUTATION_PATTERN = /\bmutation\s+executeTransaction\b/u
const ANY_MUTATION_PATTERN = /\bmutation\s+[A-Za-z_][A-Za-z0-9_]*\b/u

const ADDRESS_HISTORY_QUERY = `
  query arxAddressHistory(
    $address: SuiAddress!
    $last: Int!
    $before: String
    $relation: AddressTransactionRelationship!
  ) {
    address(address: $address) {
      transactions(
        relation: $relation
        last: $last
        before: $before
      ) {
        pageInfo {
          hasPreviousPage
          startCursor
          endCursor
        }
        nodes {
          digest
          sender { address }
          effects {
            status
            executionError { message }
            timestamp
            checkpoint { sequenceNumber timestamp }
            gasEffects {
              gasSummary {
                computationCost
                storageCost
                storageRebate
                nonRefundableStorageFee
              }
            }
            balanceChanges(first: ${MAX_HISTORY_BALANCE_CHANGES}) {
              pageInfo { hasNextPage }
              nodes {
                owner { address }
                coinType { repr }
                amount
              }
            }
          }
        }
      }
    }
  }
`

export interface SuiHistoryBalanceChange {
  owner: string
  coinType: string
  amount: string
}

export interface SuiHistoryTransaction {
  digest: string
  checkpoint: string
  timestampMs: string
  sender: string
  status: 'success' | 'failure'
  error?: string
  gasUsed: {
    computationCost: string
    storageCost: string
    storageRebate: string
    nonRefundableStorageFee: string
  }
  balanceChanges: readonly SuiHistoryBalanceChange[]
  balanceChangesTruncated?: boolean
}

export interface SuiHistoryPage {
  data: readonly SuiHistoryTransaction[]
  hasNextPage: boolean
  nextCursor: string | null
}

interface GraphqlRequestEnvelope {
  query: string
}

interface HistoryGraphqlResult {
  address?: {
    transactions?: {
      pageInfo?: {
        hasPreviousPage?: unknown
        startCursor?: unknown
        endCursor?: unknown
      }
      nodes?: unknown
    } | null
  } | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function diagnosticText(value: unknown): string {
  let text: string
  if (typeof value === 'string') {
    text = value
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  return text.slice(0, MAX_GRAPHQL_DIAGNOSTIC_LENGTH)
}

export function isStaleSuiDiagnostic(value: unknown): boolean {
  return typeof value === 'string' && STALE_OBJECT_PATTERN.test(value)
}

export function isInsufficientSuiDiagnostic(value: unknown): boolean {
  return typeof value === 'string' && INSUFFICIENT_PATTERN.test(value)
}

function graphqlFailure(
  endpointClass: ChainEndpointClass,
  message: string,
  diagnostic?: string
): ChainAdapterError {
  const classificationText = `${message}\n${diagnostic ?? ''}`
  if (isStaleSuiDiagnostic(classificationText)) {
    return new ChainAdapterError(
      'stale_state',
      'Sui object state changed while preparing the transaction',
      { chainId: 'sui', diagnostic }
    )
  }
  if (isInsufficientSuiDiagnostic(classificationText)) {
    return new ChainAdapterError(
      'insufficient_balance',
      'Insufficient Sui balance or gas resources',
      { chainId: 'sui', diagnostic }
    )
  }
  if (endpointClass === 'broadcast') {
    return new ChainAdapterError(
      'broadcast_rejected',
      'The Sui node rejected the signed transaction',
      { chainId: 'sui', diagnostic }
    )
  }
  return new ChainAdapterError(
    'network_unavailable',
    'The Sui GraphQL request failed through the configured proxy',
    { chainId: 'sui', diagnostic }
  )
}

function requestText(body: RequestInit['body']): string {
  if (typeof body !== 'string') {
    throw new ChainAdapterError(
      'network_policy_violation',
      'The Sui SDK attempted an unsupported GraphQL request body'
    )
  }
  if (Buffer.byteLength(body, 'utf8') > MAX_GRAPHQL_REQUEST_BYTES) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'The Sui GraphQL request exceeded the safety limit'
    )
  }
  return body
}

function requestEnvelope(body: string): GraphqlRequestEnvelope {
  let decoded: unknown
  try {
    decoded = JSON.parse(body)
  } catch (error) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'The Sui SDK attempted a malformed GraphQL request',
      { cause: error }
    )
  }
  if (
    !isRecord(decoded) ||
    typeof decoded.query !== 'string' ||
    decoded.query.length === 0
  ) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'The Sui SDK omitted its GraphQL operation'
    )
  }
  return { query: decoded.query }
}

function createProxyBoundFetch(
  transport: ChainTransport,
  endpoint: string
): typeof fetch {
  const expectedUrl = new URL(endpoint).toString()
  return async (input, init): Promise<Response> => {
    const actualUrl = new URL(
      typeof input === 'string' || input instanceof URL ? input : input.url
    ).toString()
    if (actualUrl !== expectedUrl || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      throw new ChainAdapterError(
        'network_policy_violation',
        'The Sui SDK attempted an unapproved network request'
      )
    }
    const body = requestText(init?.body)
    const envelope = requestEnvelope(body)
    if (
      ANY_MUTATION_PATTERN.test(envelope.query) &&
      !EXECUTE_MUTATION_PATTERN.test(envelope.query)
    ) {
      throw new ChainAdapterError(
        'network_policy_violation',
        'The Sui SDK attempted an unapproved GraphQL mutation'
      )
    }
    const endpointClass: ChainEndpointClass = EXECUTE_MUTATION_PATTERN.test(
      envelope.query
    )
      ? 'broadcast'
      : 'rpc'

    let response: Response
    try {
      response = await transport.fetch(endpointClass, endpoint, {
        ...init,
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body
      })
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw graphqlFailure(endpointClass, 'transport failure', String(error))
    }

    const contentLength = Number(response.headers.get('content-length'))
    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_GRAPHQL_RESPONSE_BYTES
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui GraphQL response exceeded the safety limit'
      )
    }
    const responseBody = await response.text()
    if (Buffer.byteLength(responseBody, 'utf8') > MAX_GRAPHQL_RESPONSE_BYTES) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui GraphQL response exceeded the safety limit'
      )
    }
    if (!response.ok) {
      const diagnostic = diagnosticText(responseBody)
      throw graphqlFailure(
        endpointClass,
        `${response.status} ${response.statusText}`,
        diagnostic
      )
    }
    try {
      const decoded = JSON.parse(responseBody) as unknown
      if (isRecord(decoded) && Array.isArray(decoded.errors) && decoded.errors.length > 0) {
        const diagnostic = decoded.errors
          .map((error) =>
            isRecord(error) && typeof error.message === 'string'
              ? error.message
              : diagnosticText(error)
          )
          .join('; ')
        throw graphqlFailure(
          endpointClass,
          'The Sui GraphQL operation failed',
          diagnostic
        )
      }
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui GraphQL response contained malformed JSON',
        { cause: error }
      )
    }
    return new Response(responseBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    })
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Sui GraphQL response omitted ${label}`
    )
  }
  return value
}

function unsignedString(value: unknown, label: string): string {
  const text =
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value.toString()
      : requiredString(value, label)
  if (!/^(0|[1-9][0-9]*)$/u.test(text)) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Sui GraphQL response returned an invalid ${label}`
    )
  }
  return text
}

function dateTimestampMs(value: unknown): string {
  const text = requiredString(value, 'transaction timestamp')
  const timestamp = Date.parse(text)
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui GraphQL response returned an invalid transaction timestamp'
    )
  }
  return timestamp.toString()
}

function historyTransaction(
  value: unknown,
  queriedOwner?: string
): SuiHistoryTransaction {
  if (!isRecord(value) || !isRecord(value.effects)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui GraphQL response omitted transaction effects'
    )
  }
  const effects = value.effects
  if (!isRecord(value.sender) || !isRecord(effects.checkpoint)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui GraphQL response omitted finalized transaction context'
    )
  }
  if (!isRecord(effects.gasEffects) || !isRecord(effects.gasEffects.gasSummary)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui GraphQL response omitted transaction gas effects'
    )
  }
  const status = effects.status
  if (status !== 'SUCCESS' && status !== 'FAILURE') {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui GraphQL response returned an invalid transaction status'
    )
  }
  const changes = effects.balanceChanges
  if (
    !isRecord(changes) ||
    !isRecord(changes.pageInfo) ||
    !Array.isArray(changes.nodes) ||
    typeof changes.pageInfo.hasNextPage !== 'boolean'
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui GraphQL response returned malformed balance changes'
    )
  }
  const normalizedOwner =
    queriedOwner === undefined
      ? undefined
      : tryNormalizeAccountAddress(queriedOwner)
  const balanceChanges: SuiHistoryBalanceChange[] = []
  for (const change of changes.nodes) {
    if (!isRecord(change)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui GraphQL response returned a malformed balance change'
      )
    }
    if (!isRecord(change.owner) || typeof change.owner.address !== 'string') {
      continue
    }
    const changeOwner = change.owner.address.trim()
    if (changeOwner.length === 0) continue
    if (
      normalizedOwner !== undefined &&
      tryNormalizeAccountAddress(changeOwner) !== normalizedOwner
    ) {
      continue
    }
    if (!isRecord(change.coinType)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui GraphQL response returned a malformed balance change'
      )
    }
    balanceChanges.push({
      owner: changeOwner,
      coinType: requiredString(change.coinType.repr, 'balance-change coin type'),
      amount: requiredString(change.amount, 'balance-change amount')
    })
  }
  const gas = effects.gasEffects.gasSummary
  const digest = requiredString(value.digest, 'transaction digest')
  if (!isValidTransactionDigest(digest)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui GraphQL response returned an invalid transaction digest'
    )
  }
  const timestamp = effects.timestamp ?? effects.checkpoint.timestamp
  const error = isRecord(effects.executionError)
    ? requiredString(effects.executionError.message, 'execution error')
    : undefined
  return {
    digest,
    checkpoint: unsignedString(
      effects.checkpoint.sequenceNumber,
      'checkpoint sequence number'
    ),
    timestampMs: dateTimestampMs(timestamp),
    sender: requiredString(value.sender.address, 'transaction sender'),
    status: status === 'SUCCESS' ? 'success' : 'failure',
    ...(error ? { error } : {}),
    gasUsed: {
      computationCost: unsignedString(gas.computationCost, 'computation cost'),
      storageCost: unsignedString(gas.storageCost, 'storage cost'),
      storageRebate: unsignedString(gas.storageRebate, 'storage rebate'),
      nonRefundableStorageFee: unsignedString(
        gas.nonRefundableStorageFee,
        'non-refundable storage fee'
      )
    },
    balanceChanges,
    ...(changes.pageInfo.hasNextPage ? { balanceChangesTruncated: true } : {})
  }
}

export class SuiRpcClient extends SuiGraphQLClient {
  async queryAddressTransactions(input: {
    owner: string
    relation: 'SENT' | 'AFFECTED'
    cursor?: string
    limit: number
  }): Promise<SuiHistoryPage> {
    const { data, errors } = await this.query<HistoryGraphqlResult>({
      query: ADDRESS_HISTORY_QUERY,
      variables: {
        address: input.owner,
        last: input.limit,
        before: input.cursor ?? null,
        relation: input.relation
      }
    })
    if (errors?.length) {
      const diagnostic = errors.map((error) => error.message).join('; ')
      throw graphqlFailure('rpc', 'Sui history query failed', diagnostic)
    }
    const connection = data?.address?.transactions
    if (connection == null) {
      return { data: [], hasNextPage: false, nextCursor: null }
    }
    if (
      !isRecord(connection.pageInfo) ||
      typeof connection.pageInfo.hasPreviousPage !== 'boolean' ||
      !Array.isArray(connection.nodes) ||
      connection.nodes.length > input.limit
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui GraphQL response returned malformed history pagination'
      )
    }
    const startCursor = connection.pageInfo.startCursor
    if (
      connection.nodes.length > 0 &&
      (typeof startCursor !== 'string' || startCursor.length === 0)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui GraphQL response omitted its history cursor'
      )
    }
    return {
      data: [...connection.nodes]
        .reverse()
        .map((node) => historyTransaction(node, input.owner)),
      hasNextPage: connection.pageInfo.hasPreviousPage,
      nextCursor: typeof startCursor === 'string' ? startCursor : null
    }
  }
}

export function createSuiRpcClient(
  transport: ChainTransport,
  networkId: SuiNetworkId
): SuiRpcClient {
  const network = SUI_NETWORKS[networkId]
  return new SuiRpcClient({
    url: network.graphqlUrl,
    network: network.sdkNetwork,
    // Canonical coin types never require MVR. Disabling the resolver prevents
    // the SDK from creating an ambient network path outside ARX's transport.
    mvr: { url: '' },
    fetch: createProxyBoundFetch(transport, network.graphqlUrl)
  })
}
