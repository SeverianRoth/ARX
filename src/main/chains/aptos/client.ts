import type { ChainOperation } from '../foundation/errors'
import { ChainAdapterError } from '../foundation/errors'
import type {
  ChainEndpointClass,
  ChainTransport
} from '../foundation/transport'
import {
  APTOS_NATIVE_ASSET_ID,
  APTOS_NATIVE_DECIMALS,
  APTOS_NATIVE_SYMBOL,
  MAX_APTOS_U64,
  MAX_RESPONSE_BYTES
} from './constants'
import {
  aptosAssetMatches,
  aptosFungibleMetadataAddress,
  aptosPrimaryFungibleStoreAddress,
  normalizeAptosAddress,
  normalizeAptosAddressLong,
  normalizeAptosNodeAddress,
  normalizeAptosTransactionHash,
  parseAptosU64
} from './codec'
import type {
  AptosAccountInfo,
  AptosAssetMetadata,
  AptosHistoryActivity,
  AptosLedgerInfo,
  AptosNetworkConfig,
  AptosParsedAsset,
  AptosSimulationResult,
  AptosTransactionByVersion
} from './types'

const BALANCE_METADATA_QUERY = `
query ArxAptosAssetMetadata($assetTypes: [String!]!) {
  ledger_infos {
    chain_id
  }
  fungible_asset_metadata(where: { asset_type: { _in: $assetTypes } }) {
    asset_type
    decimals
    name
    symbol
    token_standard
  }
}`

const HISTORY_QUERY = `
query ArxAptosHistory(
  $whereCondition: fungible_asset_activities_bool_exp!
  $limit: Int!
) {
  ledger_infos {
    chain_id
  }
  processor_status(
    where: { processor: { _eq: "fungible_asset_processor" } }
  ) {
    last_success_version
    processor
  }
  fungible_asset_activities(
    where: $whereCondition
    order_by: [
      { transaction_version: desc }
      { event_index: desc }
    ]
    limit: $limit
  ) {
    amount
    asset_type
    event_index
    is_gas_fee
    is_transaction_success
    owner_address
    storage_id
    token_standard
    transaction_version
    type
  }
}`

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
  allowEmpty = false
): string {
  const value = record[key]
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} returned malformed ${key}`,
      { chainId: 'aptos' }
    )
  }
  return value
}

function booleanField(
  record: Record<string, unknown>,
  key: string,
  label: string
): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} returned malformed ${key}`,
      { chainId: 'aptos' }
    )
  }
  return value
}

function jsonU64(value: unknown, label: string): string {
  const candidate =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? value.toString()
        : undefined
  if (candidate !== undefined) {
    try {
      parseAptosU64(candidate, label)
      return candidate
    } catch (error) {
      throw new ChainAdapterError(
        'verification_failed',
        `${label} is not an exact Aptos u64`,
        { chainId: 'aptos', cause: error }
      )
    }
  }
  throw new ChainAdapterError(
    'verification_failed',
    `${label} is not an exact Aptos u64`,
    { chainId: 'aptos' }
  )
}

function eventHandleGuid(value: unknown):
  | { accountAddress: string; creationNumber: string }
  | undefined {
  if (!isRecord(value) || !isRecord(value.guid) || !isRecord(value.guid.id)) {
    return undefined
  }
  const id = value.guid.id
  if (typeof id.addr !== 'string') return undefined
  try {
    return {
      accountAddress: normalizeAptosNodeAddress(id.addr),
      creationNumber: jsonU64(
        id.creation_num,
        'CoinStore event-handle creation number'
      )
    }
  } catch {
    return undefined
  }
}

function ensureEndpoint(urlString: string, label: string): string {
  let url: URL
  try {
    url = new URL(urlString)
  } catch (error) {
    throw new ChainAdapterError('invalid_request', `${label} is invalid`, {
      chainId: 'aptos',
      cause: error
    })
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  ) {
    throw new ChainAdapterError(
      'network_policy_violation',
      `${label} violates the Aptos endpoint policy`,
      { chainId: 'aptos' }
    )
  }
  return url.toString().replace(/\/$/u, '')
}

function endpointPath(base: string, ...segments: readonly string[]): string {
  return `${base}/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`
}

function diagnosticMessage(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const code = typeof value.error_code === 'string' ? value.error_code : undefined
  const message = typeof value.message === 'string' ? value.message : undefined
  const vmCode =
    typeof value.vm_error_code === 'string' || typeof value.vm_error_code === 'number'
      ? String(value.vm_error_code)
      : undefined
  return [code, vmCode, message]
    .filter((entry): entry is string => Boolean(entry))
    .join(': ')
    .slice(0, 2_000)
}

function numericVmErrorCode(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined
  const code = value.vm_error_code
  if (typeof code === 'number' && Number.isSafeInteger(code) && code >= 0) {
    return code
  }
  if (
    typeof code === 'string' &&
    /^(0|[1-9][0-9]*)$/u.test(code) &&
    Number.isSafeInteger(Number(code))
  ) {
    return Number(code)
  }
  return undefined
}

export function aptosVmStatusError(args: {
  vmStatus: string
  chainId?: string
  networkId?: string
  operation: ChainOperation
}): ChainAdapterError {
  const normalized = args.vmStatus.toUpperCase()
  let code:
    | 'stale_state'
    | 'preview_expired'
    | 'insufficient_balance'
    | 'fee_unavailable'
    | 'signing_failed'
    | 'broadcast_rejected' = 'broadcast_rejected'
  let message = 'The Aptos VM rejected the transaction'

  if (/SEQUENCE_NUMBER_TOO_(?:OLD|NEW)|SEQUENCE NUMBER/u.test(normalized)) {
    code = 'stale_state'
    message = 'The Aptos account sequence changed; rebuild the transaction'
  } else if (/TRANSACTION_EXPIRED|EXPIRED TRANSACTION|EXPIRATION/u.test(normalized)) {
    code = 'preview_expired'
    message = 'The Aptos transaction expired before execution'
  } else if (
    /INSUFFICIENT_BALANCE|EINSUFFICIENT|INSUFFICIENT.*(?:COIN|FEE|FUND)/u.test(
      normalized
    )
  ) {
    code = 'insufficient_balance'
    message = 'The Aptos account has insufficient balance or resources'
  } else if (/OUT_OF_GAS|MAX_GAS|GAS.*TOO_LOW/u.test(normalized)) {
    code = 'fee_unavailable'
    message = 'The Aptos maximum gas amount is insufficient'
  } else if (/INVALID_SIGNATURE|INVALID_AUTH_KEY|AUTHENTICATION_KEY/u.test(normalized)) {
    code = 'signing_failed'
    message = 'The Aptos signer no longer authenticates this account'
  }

  return new ChainAdapterError(code, message, {
    chainId: args.chainId ?? 'aptos',
    networkId: args.networkId,
    operation: args.operation,
    diagnostic: args.vmStatus.slice(0, 2_000)
  })
}

function httpError(args: {
  status: number
  body: unknown
  networkId: string
  operation: ChainOperation
  endpointClass: ChainEndpointClass
}): ChainAdapterError {
  const diagnostic = diagnosticMessage(args.body)
  const combined = diagnostic?.toUpperCase() ?? ''
  const vmErrorCode = numericVmErrorCode(args.body)
  if (args.status === 429 || args.status >= 500) {
    return new ChainAdapterError(
      'network_unavailable',
      'The Aptos endpoint is temporarily unavailable through the proxy',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        diagnostic
      }
    )
  }
  if (vmErrorCode === 23) {
    return new ChainAdapterError(
      'chain_mismatch',
      'The signed transaction targets a different Aptos chain ID',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        diagnostic
      }
    )
  }
  if (vmErrorCode === 3 || vmErrorCode === 4 || vmErrorCode === 24) {
    return new ChainAdapterError(
      'stale_state',
      'The Aptos account sequence changed; rebuild the transaction',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        diagnostic
      }
    )
  }
  if (vmErrorCode === 6 || vmErrorCode === 44) {
    return new ChainAdapterError(
      'preview_expired',
      'The Aptos transaction expired or violates the ledger expiration policy',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        diagnostic
      }
    )
  }
  if (vmErrorCode === 5 || vmErrorCode === 7 || vmErrorCode === 37) {
    return new ChainAdapterError(
      'insufficient_balance',
      'The Aptos account has insufficient balance or resources',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        diagnostic
      }
    )
  }
  if (
    vmErrorCode === 13 ||
    vmErrorCode === 14 ||
    vmErrorCode === 15 ||
    vmErrorCode === 16 ||
    vmErrorCode === 41 ||
    vmErrorCode === 53 ||
    vmErrorCode === 54
  ) {
    return new ChainAdapterError(
      'fee_unavailable',
      'The Aptos gas fields violate the current ledger policy',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        diagnostic
      }
    )
  }
  if (vmErrorCode === 1 || vmErrorCode === 2) {
    return new ChainAdapterError(
      'signing_failed',
      'The Aptos signature or authentication key is invalid',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        diagnostic
      }
    )
  }
  if (
    /SEQUENCE|EXPIRED|INSUFFICIENT|OUT_OF_GAS|MAX_GAS|INVALID_SIGNATURE|AUTHENTICATION/u.test(
      combined
    )
  ) {
    return aptosVmStatusError({
      vmStatus: diagnostic as string,
      networkId: args.networkId,
      operation: args.operation
    })
  }
  return new ChainAdapterError(
    args.endpointClass === 'broadcast' ? 'broadcast_rejected' : 'invalid_request',
    args.endpointClass === 'broadcast'
      ? 'The Aptos node rejected the signed transaction'
      : 'The Aptos endpoint rejected the request',
    {
      chainId: 'aptos',
      networkId: args.networkId,
      operation: args.operation,
      diagnostic
    }
  )
}

interface JsonRequestOptions {
  readonly endpointClass: ChainEndpointClass
  readonly url: string
  readonly operation: ChainOperation
  readonly init?: RequestInit
  readonly notFoundErrorCode?: string
}

async function readBoundedResponseText(args: {
  response: Response
  networkId: string
  operation: ChainOperation
}): Promise<string> {
  const reader = args.response.body?.getReader()
  if (!reader) return ''

  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      totalBytes += result.value.byteLength
      if (totalBytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos endpoint response exceeded the safety limit',
          {
            chainId: 'aptos',
            networkId: args.networkId,
            operation: args.operation
          }
        )
      }
      chunks.push(Uint8Array.from(result.value))
    }
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'network_unavailable',
      'The Aptos response body failed while reading through the proxy',
      {
        chainId: 'aptos',
        networkId: args.networkId,
        operation: args.operation,
        cause: error
      }
    )
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

function endpointAtLedgerVersion(
  endpoint: string,
  ledgerVersion?: string
): string {
  if (ledgerVersion === undefined) return endpoint
  parseAptosU64(ledgerVersion, 'Ledger version')
  const url = new URL(endpoint)
  url.searchParams.set('ledger_version', ledgerVersion)
  return url.toString()
}

export class AptosProxyClient {
  readonly #transport: ChainTransport
  readonly #network: AptosNetworkConfig
  readonly #fullnodeUrl: string
  readonly #indexerUrl: string

  constructor(transport: ChainTransport, network: AptosNetworkConfig) {
    this.#transport = transport
    this.#network = network
    this.#fullnodeUrl = ensureEndpoint(network.fullnodeUrl, 'Aptos fullnode URL')
    this.#indexerUrl = ensureEndpoint(network.indexerUrl, 'Aptos indexer URL')
  }

  async #requestJson(
    options: JsonRequestOptions
  ): Promise<unknown | undefined> {
    let response: Response
    try {
      response = await this.#transport.fetch(
        options.endpointClass,
        options.url,
        options.init
      )
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      throw new ChainAdapterError(
        'network_unavailable',
        'The Aptos request failed through the configured proxy',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: options.operation,
          cause: error
        }
      )
    }

    const contentLength = response.headers.get('content-length')
    if (
      contentLength &&
      /^\d+$/u.test(contentLength) &&
      BigInt(contentLength) > BigInt(MAX_RESPONSE_BYTES)
    ) {
      await response.body?.cancel().catch(() => undefined)
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos endpoint response exceeded the safety limit',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: options.operation
        }
      )
    }

    const text = await readBoundedResponseText({
      response,
      networkId: this.#network.networkId,
      operation: options.operation
    })

    let body: unknown
    try {
      body = text ? JSON.parse(text) : undefined
    } catch (error) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos endpoint returned malformed JSON',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: options.operation,
          cause: error
        }
      )
    }

    if (
      options.notFoundErrorCode &&
      response.status === 404 &&
      isRecord(body) &&
      body.error_code === options.notFoundErrorCode
    ) {
      return undefined
    }
    if (!response.ok) {
      throw httpError({
        status: response.status,
        body,
        networkId: this.#network.networkId,
        operation: options.operation,
        endpointClass: options.endpointClass
      })
    }
    return body
  }

  async #graphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    operation: ChainOperation
  ): Promise<Record<string, unknown>> {
    const response = await this.#requestJson({
      endpointClass: 'indexer',
      url: this.#indexerUrl,
      operation,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables })
      }
    })
    if (!isRecord(response)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer returned a malformed GraphQL envelope',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    if (Array.isArray(response.errors) && response.errors.length > 0) {
      const diagnostics = response.errors
        .slice(0, 10)
        .map((entry) =>
          isRecord(entry) && typeof entry.message === 'string'
            ? entry.message
            : 'unknown GraphQL error'
        )
        .join('; ')
      throw new ChainAdapterError(
        'network_unavailable',
        'The Aptos indexer rejected the GraphQL query',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation,
          diagnostic: diagnostics.slice(0, 2_000)
        }
      )
    }
    if (!isRecord(response.data)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer omitted GraphQL data',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    const ledgerInfos = response.data.ledger_infos
    if (!Array.isArray(ledgerInfos) || ledgerInfos.length !== 1) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer omitted its ledger identity',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    const ledgerInfo = ledgerInfos[0]
    if (!isRecord(ledgerInfo)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer returned malformed ledger identity',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    const chainId =
      typeof ledgerInfo.chain_id === 'number'
        ? ledgerInfo.chain_id
        : typeof ledgerInfo.chain_id === 'string' &&
            /^(0|[1-9][0-9]*)$/u.test(ledgerInfo.chain_id)
          ? Number(ledgerInfo.chain_id)
          : Number.NaN
    if (!Number.isSafeInteger(chainId) || chainId !== this.#network.chainId) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'The Aptos indexer belongs to a different chain ID',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    return response.data
  }

  async getLedgerInfo(operation: ChainOperation): Promise<AptosLedgerInfo> {
    const response = await this.#requestJson({
      endpointClass: 'node',
      url: this.#fullnodeUrl,
      operation
    })
    if (!isRecord(response)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos fullnode returned malformed ledger information',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    const chainIdValue = response.chain_id
    if (!Number.isSafeInteger(chainIdValue) || (chainIdValue as number) < 0) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos fullnode returned a malformed chain ID',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    const chainId = chainIdValue as number
    if (chainId !== this.#network.chainId) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'The Aptos endpoint belongs to a different chain ID',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    return {
      chainId,
      ledgerVersion: jsonU64(response.ledger_version, 'Ledger version'),
      ledgerTimestampMicros: jsonU64(
        response.ledger_timestamp,
        'Ledger timestamp'
      )
    }
  }

  async getAccountInfo(
    address: string,
    operation: ChainOperation,
    ledgerVersion?: string
  ): Promise<AptosAccountInfo | undefined> {
    const normalized = normalizeAptosAddressLong(address)
    const response = await this.#requestJson({
      endpointClass: 'node',
      url: endpointAtLedgerVersion(
        endpointPath(this.#fullnodeUrl, 'accounts', normalized),
        ledgerVersion
      ),
      operation,
      notFoundErrorCode: 'account_not_found'
    })
    if (response === undefined) return undefined
    if (!isRecord(response)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos fullnode returned malformed account information',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    return {
      sequenceNumber: jsonU64(response.sequence_number, 'Account sequence'),
      authenticationKey: normalizeAptosAddress(
        stringField(response, 'authentication_key', 'Aptos account')
      )
    }
  }

  async getGasUnitPrice(operation: ChainOperation): Promise<string> {
    const response = await this.#requestJson({
      endpointClass: 'node',
      url: endpointPath(this.#fullnodeUrl, 'estimate_gas_price'),
      operation
    })
    if (!isRecord(response)) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The Aptos gas estimator returned malformed data',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    return jsonU64(response.gas_estimate, 'Gas unit price')
  }

  async getBalance(
    address: string,
    asset: AptosParsedAsset,
    operation: ChainOperation,
    ledgerVersion?: string
  ): Promise<string> {
    const payload =
      asset.standard === 'fungible-asset'
        ? {
            function: '0x1::primary_fungible_store::balance',
            type_arguments: ['0x1::fungible_asset::Metadata'],
            arguments: [
              normalizeAptosAddress(address),
              normalizeAptosAddress(asset.metadataAddress as string)
            ]
          }
        : {
            function: '0x1::coin::balance',
            type_arguments: [asset.coinType as string],
            arguments: [normalizeAptosAddress(address)]
          }
    const response = await this.#requestJson({
      endpointClass: 'node',
      url: endpointAtLedgerVersion(
        endpointPath(this.#fullnodeUrl, 'view'),
        ledgerVersion
      ),
      operation,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      }
    })
    if (!Array.isArray(response) || response.length !== 1) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos balance view returned malformed data',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    return jsonU64(response[0], 'Asset balance')
  }

  async getAssetMetadata(
    assets: readonly AptosParsedAsset[],
    operation: ChainOperation,
    options?: { readonly allowMissingNonNative?: boolean }
  ): Promise<ReadonlyMap<string, AptosAssetMetadata>> {
    const result = new Map<string, AptosAssetMetadata>()
    for (const asset of assets) {
      if (asset.assetId === APTOS_NATIVE_ASSET_ID) {
        result.set(asset.assetId, {
          assetId: asset.assetId,
          standard: 'native',
          lookupKey: asset.lookupKey,
          name: 'Aptos Coin',
          symbol: APTOS_NATIVE_SYMBOL,
          decimals: APTOS_NATIVE_DECIMALS,
          tokenStandard: 'native'
        })
      }
    }
    const nonNative = assets.filter(
      (asset) => asset.assetId !== APTOS_NATIVE_ASSET_ID
    )
    if (nonNative.length === 0) return result

    const aliases = [...new Set(nonNative.flatMap((asset) => asset.balanceAliases))]
    const data = await this.#graphql(
      BALANCE_METADATA_QUERY,
      { assetTypes: aliases },
      operation
    )
    const rows = data.fungible_asset_metadata
    if (!Array.isArray(rows)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer returned malformed asset metadata',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }

    for (const asset of nonNative) {
      const row = rows.find(
        (candidate) =>
          isRecord(candidate) &&
          typeof candidate.asset_type === 'string' &&
          aptosAssetMatches(asset, candidate.asset_type)
      )
      if (!isRecord(row)) {
        if (options?.allowMissingNonNative) continue
        throw new ChainAdapterError(
          'invalid_request',
          'The Aptos asset metadata could not be verified by the indexer',
          { chainId: 'aptos', networkId: this.#network.networkId, operation }
        )
      }
      const decimals = row.decimals
      if (
        !Number.isSafeInteger(decimals) ||
        (decimals as number) < 0 ||
        (decimals as number) > 255
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos indexer returned invalid asset decimals',
          { chainId: 'aptos', networkId: this.#network.networkId, operation }
        )
      }
      const name = stringField(row, 'name', 'Aptos asset metadata').trim()
      const symbol = stringField(row, 'symbol', 'Aptos asset metadata').trim()
      const tokenStandard = stringField(
        row,
        'token_standard',
        'Aptos asset metadata'
      )
      if (name.length > 256 || symbol.length > 64 || tokenStandard.length > 64) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos asset metadata exceeds display safety limits',
          { chainId: 'aptos', networkId: this.#network.networkId, operation }
        )
      }
      result.set(asset.assetId, {
        assetId: asset.assetId,
        standard: asset.standard,
        lookupKey: asset.lookupKey,
        name,
        symbol,
        decimals: decimals as number,
        tokenStandard
      })
    }
    return result
  }

  async getHistoryActivities(args: {
    address: string
    assets: readonly AptosParsedAsset[]
    limit: number
    snapshotVersion: string
    allowProcessorLag?: boolean
    before?: {
      transactionVersion: string
      eventIndex: string
    }
  }): Promise<{
    readonly activities: readonly AptosHistoryActivity[]
    readonly snapshotVersion: string
  }> {
    const aliases = [
      ...new Set(args.assets.flatMap((asset) => asset.balanceAliases))
    ]
    const storageIds = [
      ...new Set(
        args.assets.map((asset) =>
          normalizeAptosAddressLong(
            aptosPrimaryFungibleStoreAddress(
              args.address,
              aptosFungibleMetadataAddress(asset)
            )
          )
        )
      )
    ]
    parseAptosU64(args.snapshotVersion, 'History snapshot version')
    if (args.before) {
      parseAptosU64(
        args.before.transactionVersion,
        'History cursor transaction version'
      )
      parseAptosU64(args.before.eventIndex, 'History cursor event index')
    }
    const whereCondition = {
      _and: [
        { owner_address: { _eq: normalizeAptosAddressLong(args.address) } },
        { asset_type: { _in: aliases } },
        { storage_id: { _in: storageIds } },
        { amount: { _is_null: false } },
        { is_gas_fee: { _eq: false } },
        { transaction_version: { _lte: args.snapshotVersion } },
        ...(args.before
          ? [
              {
                _or: [
                  {
                    transaction_version: {
                      _lt: args.before.transactionVersion
                    }
                  },
                  {
                    _and: [
                      {
                        transaction_version: {
                          _eq: args.before.transactionVersion
                        }
                      },
                      { event_index: { _lt: args.before.eventIndex } }
                    ]
                  }
                ]
              }
            ]
          : [])
      ]
    }
    const data = await this.#graphql(
      HISTORY_QUERY,
      {
        whereCondition,
        limit: args.limit
      },
      'refreshHistory'
    )
    const rows = data.fungible_asset_activities
    const processorStatus = data.processor_status
    if (
      !Array.isArray(processorStatus) ||
      processorStatus.length !== 1 ||
      !isRecord(processorStatus[0]) ||
      processorStatus[0].processor !== 'fungible_asset_processor'
    ) {
      throw new ChainAdapterError(
        'network_unavailable',
        'The Aptos fungible-asset indexer has not reached the history snapshot',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: 'refreshHistory'
        }
      )
    }
    const requestedSnapshotVersion = parseAptosU64(
      args.snapshotVersion,
      'History snapshot version'
    )
    const processorVersion = parseAptosU64(
      jsonU64(
        processorStatus[0].last_success_version,
        'Fungible-asset processor version'
      ),
      'Fungible-asset processor version'
    )
    if (processorVersion < requestedSnapshotVersion && !args.allowProcessorLag) {
      throw new ChainAdapterError(
        'network_unavailable',
        'The Aptos fungible-asset indexer has not reached the history snapshot',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: 'refreshHistory'
        }
      )
    }
    if (processorVersion < requestedSnapshotVersion) {
      // Hasura resolves processor_status and activity rows independently. A
      // first-page query can therefore observe rows newer than the processor
      // watermark returned in the same response. Reissue the page with the
      // verified watermark as the SQL ceiling instead of accepting or sorting
      // a cross-snapshot result locally.
      return await this.getHistoryActivities({
        ...args,
        snapshotVersion: processorVersion.toString(),
        allowProcessorLag: false
      })
    }
    const effectiveSnapshotVersion =
      processorVersion < requestedSnapshotVersion
        ? processorVersion
        : requestedSnapshotVersion
    if (!Array.isArray(rows)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer returned malformed activity history',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: 'refreshHistory'
        }
      )
    }
    if (rows.length > args.limit) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer exceeded the requested history page size',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: 'refreshHistory'
        }
      )
    }
    const activities = rows.map((row): AptosHistoryActivity => {
      if (!isRecord(row)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos indexer returned a malformed history row',
          {
            chainId: 'aptos',
            networkId: this.#network.networkId,
            operation: 'refreshHistory'
          }
        )
      }
      return {
        amount: jsonU64(row.amount, 'History amount'),
        assetType: stringField(row, 'asset_type', 'Aptos history'),
        eventIndex: jsonU64(row.event_index, 'History event index'),
        isGasFee: booleanField(row, 'is_gas_fee', 'Aptos history'),
        success: booleanField(
          row,
          'is_transaction_success',
          'Aptos history'
        ),
        ownerAddress: normalizeAptosAddress(
          stringField(row, 'owner_address', 'Aptos history')
        ),
        storageId: normalizeAptosAddress(
          stringField(row, 'storage_id', 'Aptos history')
        ),
        transactionVersion: jsonU64(
          row.transaction_version,
          'History transaction version'
        ),
        tokenStandard: stringField(
          row,
          'token_standard',
          'Aptos history'
        ),
        type: stringField(row, 'type', 'Aptos history')
      }
    }).map((activity) => {
      if (
        activity.isGasFee ||
        normalizeAptosAddressLong(activity.ownerAddress) !==
        normalizeAptosAddressLong(args.address)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos indexer returned out-of-scope account activity',
          {
            chainId: 'aptos',
            networkId: this.#network.networkId,
            operation: 'refreshHistory'
          }
        )
      }
      return activity
    })
    const beforeTransactionVersion = args.before
      ? parseAptosU64(
          args.before.transactionVersion,
          'History cursor transaction version'
        )
      : undefined
    const beforeEventIndex = args.before
      ? parseAptosU64(args.before.eventIndex, 'History cursor event index')
      : undefined
    for (let index = 0; index < activities.length; index += 1) {
      const activity = activities[index]
      const transactionVersion = parseAptosU64(
        activity.transactionVersion,
        'History transaction version'
      )
      const eventIndex = parseAptosU64(
        activity.eventIndex,
        'History event index'
      )
      const outsideSnapshot = transactionVersion > effectiveSnapshotVersion
      const outsideCursor =
        beforeTransactionVersion !== undefined &&
        beforeEventIndex !== undefined &&
        (transactionVersion > beforeTransactionVersion ||
          (transactionVersion === beforeTransactionVersion &&
            eventIndex >= beforeEventIndex))
      const previous = index > 0 ? activities[index - 1] : undefined
      const previousTransactionVersion = previous
        ? parseAptosU64(
            previous.transactionVersion,
            'History transaction version'
          )
        : undefined
      const previousEventIndex = previous
        ? parseAptosU64(previous.eventIndex, 'History event index')
        : undefined
      const outOfOrder =
        previousTransactionVersion !== undefined &&
        previousEventIndex !== undefined &&
        (transactionVersion > previousTransactionVersion ||
          (transactionVersion === previousTransactionVersion &&
            eventIndex >= previousEventIndex))
      if (outsideSnapshot || outsideCursor || outOfOrder) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos indexer violated the history snapshot/keyset order',
          {
            chainId: 'aptos',
            networkId: this.#network.networkId,
            operation: 'refreshHistory'
          }
        )
      }
    }
    return {
      activities,
      snapshotVersion: effectiveSnapshotVersion.toString()
    }
  }

  async getTransactionByVersion(
    version: string
  ): Promise<AptosTransactionByVersion> {
    parseAptosU64(version, 'Transaction version')
    const response = await this.#requestJson({
      endpointClass: 'node',
      url: endpointPath(this.#fullnodeUrl, 'transactions', 'by_version', version),
      operation: 'refreshHistory'
    })
    if (!isRecord(response)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos fullnode returned a malformed transaction',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: 'refreshHistory'
        }
      )
    }
    return {
      hash: normalizeAptosTransactionHash(
        stringField(response, 'hash', 'Aptos transaction')
      ),
      version: jsonU64(response.version, 'Transaction version'),
      sender: normalizeAptosNodeAddress(
        stringField(response, 'sender', 'Aptos transaction')
      ),
      success: booleanField(response, 'success', 'Aptos transaction'),
      vmStatus: stringField(response, 'vm_status', 'Aptos transaction', true),
      timestampMicros: jsonU64(response.timestamp, 'Transaction timestamp'),
      gasUsed: jsonU64(response.gas_used, 'Transaction gas used'),
      events: (() => {
        if (!Array.isArray(response.events)) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Aptos fullnode transaction omitted its events',
            {
              chainId: 'aptos',
              networkId: this.#network.networkId,
              operation: 'refreshHistory'
            }
          )
        }
        return response.events.map((event) => {
          if (!isRecord(event) || !isRecord(event.data)) {
            throw new ChainAdapterError(
              'verification_failed',
              'The Aptos fullnode returned a malformed transaction event',
              {
                chainId: 'aptos',
                networkId: this.#network.networkId,
                operation: 'refreshHistory'
              }
            )
          }
          const guid = event.guid
          const guidCreationNumber =
            isRecord(guid) &&
            (typeof guid.creation_number === 'string' ||
              typeof guid.creation_number === 'number')
              ? jsonU64(
                  guid.creation_number,
                  'Transaction event GUID creation number'
                )
              : undefined
          return {
            type: stringField(event, 'type', 'Aptos transaction event'),
            data: event.data,
            guidAccountAddress:
              isRecord(guid) && typeof guid.account_address === 'string'
                ? normalizeAptosNodeAddress(guid.account_address)
                : undefined,
            guidCreationNumber
          }
        })
      })(),
      writtenResources: (() => {
        if (!Array.isArray(response.changes)) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Aptos fullnode transaction omitted its state changes',
            {
              chainId: 'aptos',
              networkId: this.#network.networkId,
              operation: 'refreshHistory'
            }
          )
        }
        return response.changes.flatMap((change) => {
          if (
            !isRecord(change) ||
            change.type !== 'write_resource' ||
            !isRecord(change.data) ||
            typeof change.address !== 'string' ||
            typeof change.data.type !== 'string'
          ) {
            return []
          }
          try {
            const resourceData = isRecord(change.data.data)
              ? change.data.data
              : undefined
            return [{
              address: normalizeAptosNodeAddress(change.address),
              resourceType: change.data.type,
              depositEventGuid: eventHandleGuid(
                resourceData?.deposit_events
              ),
              withdrawEventGuid: eventHandleGuid(
                resourceData?.withdraw_events
              )
            }]
          } catch {
            return []
          }
        })
      })()
    }
  }

  async simulate(
    signedSimulationBytes: Uint8Array,
    operation: 'previewSend' | 'previewSweep'
  ): Promise<AptosSimulationResult> {
    const url = new URL(endpointPath(this.#fullnodeUrl, 'transactions', 'simulate'))
    url.searchParams.set('estimate_gas_unit_price', 'false')
    url.searchParams.set('estimate_max_gas_amount', 'false')
    const response = await this.#requestJson({
      endpointClass: 'node',
      url: url.toString(),
      operation,
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/x.aptos.signed_transaction+bcs'
        },
        body: Uint8Array.from(signedSimulationBytes)
      }
    })
    if (!Array.isArray(response) || response.length !== 1 || !isRecord(response[0])) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos simulator returned malformed results',
        { chainId: 'aptos', networkId: this.#network.networkId, operation }
      )
    }
    const result = response[0]
    return {
      success: booleanField(result, 'success', 'Aptos simulation'),
      vmStatus: stringField(result, 'vm_status', 'Aptos simulation', true),
      gasUsed: jsonU64(result.gas_used, 'Simulated gas used'),
      gasUnitPrice: jsonU64(
        result.gas_unit_price,
        'Simulated gas unit price'
      ),
      maxGasAmount: jsonU64(
        result.max_gas_amount,
        'Simulated maximum gas amount'
      ),
      version: jsonU64(result.version, 'Simulation ledger version')
    }
  }

  async submitSignedTransaction(args: {
    signedTransactionBytes: Uint8Array
    operation: 'broadcastPrepared'
  }): Promise<{ hash: string; vmStatus?: string; success?: boolean }> {
    const response = await this.#requestJson({
      endpointClass: 'broadcast',
      url: endpointPath(this.#fullnodeUrl, 'transactions'),
      operation: args.operation,
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/x.aptos.signed_transaction+bcs'
        },
        body: Uint8Array.from(args.signedTransactionBytes)
      }
    })
    if (!isRecord(response)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos broadcast response is malformed',
        {
          chainId: 'aptos',
          networkId: this.#network.networkId,
          operation: args.operation
        }
      )
    }
    const success =
      response.success === undefined
        ? undefined
        : booleanField(response, 'success', 'Aptos broadcast')
    const vmStatus =
      response.vm_status === undefined
        ? undefined
        : stringField(response, 'vm_status', 'Aptos broadcast', true)
    if (success === false) {
      throw aptosVmStatusError({
        vmStatus: vmStatus ?? 'Unknown Aptos VM failure',
        networkId: this.#network.networkId,
        operation: args.operation
      })
    }
    return {
      hash: normalizeAptosTransactionHash(
        stringField(response, 'hash', 'Aptos broadcast')
      ),
      success,
      vmStatus
    }
  }
}

export function assertAptosNetworkConfig(config: AptosNetworkConfig): void {
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(config.networkId) ||
    !config.displayName.trim() ||
    !Number.isInteger(config.chainId) ||
    config.chainId < 0 ||
    config.chainId > 255 ||
    !Number.isInteger(config.transactionExpirationSeconds) ||
    config.transactionExpirationSeconds < 30 ||
    config.transactionExpirationSeconds > 600 ||
    !Number.isInteger(config.maximumClockSkewSeconds) ||
    config.maximumClockSkewSeconds < 0 ||
    config.maximumClockSkewSeconds > 120
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'The Aptos network configuration is invalid',
      { chainId: 'aptos', networkId: config.networkId }
    )
  }
  ensureEndpoint(config.fullnodeUrl, 'Aptos fullnode URL')
  ensureEndpoint(config.indexerUrl, 'Aptos indexer URL')
  const defaultMax = parseAptosU64(
    config.defaultMaxGasAmount,
    'Default maximum gas amount'
  )
  const maximumGas = parseAptosU64(
    config.maximumGasAmount,
    'Maximum gas amount'
  )
  const maximumPrice = parseAptosU64(
    config.maximumGasUnitPrice,
    'Maximum gas unit price'
  )
  const maximumFee = parseAptosU64(config.maximumFeeOctas, 'Maximum fee')
  if (
    defaultMax === 0n ||
    maximumGas < defaultMax ||
    maximumPrice === 0n ||
    maximumFee === 0n ||
    maximumGas > MAX_APTOS_U64
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'The Aptos gas policy is invalid',
      { chainId: 'aptos', networkId: config.networkId }
    )
  }
}
