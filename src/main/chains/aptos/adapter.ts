import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainBalance,
  ChainDescriptor,
  ChainHistoryItem,
  HistorySnapshot,
  ReceiveAddress,
  SigningKeyReference
} from '../foundation/adapter'
import {
  assertChainAccountDeriver,
  defineChainCapabilities
} from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import { assertChainTransport } from '../foundation/transport'
import { AptosProxyClient, aptosVmStatusError, assertAptosNetworkConfig } from './client'
import {
  aptosAssetMatches,
  aptosAuthenticationKeyFromPublicKey,
  aptosDerivationPath,
  aptosFungibleMetadataAddress,
  aptosHexToBytes,
  aptosPrimaryFungibleStoreAddress,
  aptosTypeTagsEqual,
  buildAptosRawTransaction,
  buildAptosSimulationTransaction,
  buildAptosTransferPayload,
  bytesToAptosHex,
  normalizeAptosAddress,
  normalizeAptosAddressLong,
  normalizeAptosNodeAddress,
  normalizeAptosTransactionHash,
  parseAptosAssetId,
  parseAptosU64,
  verifyAptosSignedTransaction
} from './codec'
import {
  APTOS_CHAIN_ID,
  APTOS_COIN_TYPE_NUMBER,
  APTOS_NATIVE_ASSET_ID,
  APTOS_SIGNED_FORMAT,
  APTOS_SIGNING_FORMAT,
  DEFAULT_HISTORY_LIMIT,
  MAX_ACCOUNT_INDEX,
  MAX_HISTORY_LIMIT
} from './constants'
import type {
  AptosAdapterTypeMap,
  AptosBalanceRequest,
  AptosDeriveRequest,
  AptosHistoryActivity,
  AptosHistoryRequest,
  AptosNetworkConfig,
  AptosParsedAsset,
  AptosPreparedData,
  AptosPublicAccount,
  AptosReceiveRequest,
  AptosSendRequest,
  AptosSimulationResult,
  AptosTransactionByVersion,
  AptosSweepRequest,
  AptosTransactionOptions
} from './types'

const MAX_PREVIEW_TTL_MS = 15 * 60_000

function accountKey(networkId: string, address: string): string {
  return `${networkId}:${normalizeAptosAddressLong(address)}`
}

function isoTimestamp(timestampMs: number): string {
  if (!Number.isSafeInteger(timestampMs)) {
    throw new ChainAdapterError(
      'internal',
      'The Aptos adapter clock returned an invalid timestamp',
      { chainId: APTOS_CHAIN_ID }
    )
  }
  const value = new Date(timestampMs)
  if (!Number.isFinite(value.getTime())) {
    throw new ChainAdapterError(
      'internal',
      'The Aptos adapter clock returned an invalid date',
      { chainId: APTOS_CHAIN_ID }
    )
  }
  return value.toISOString()
}

function microsToIso(timestampMicros: string): string {
  const micros = parseAptosU64(timestampMicros, 'Transaction timestamp')
  const millis = micros / 1_000n
  if (millis > 8_640_000_000_000_000n) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos transaction timestamp is outside the supported date range',
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }
  return new Date(Number(millis)).toISOString()
}

function deduplicateAssets(assetIds?: readonly string[]): readonly AptosParsedAsset[] {
  const requested = assetIds && assetIds.length > 0 ? assetIds : [APTOS_NATIVE_ASSET_ID]
  const assets = new Map<string, AptosParsedAsset>()
  for (const assetId of requested) {
    const parsed = parseAptosAssetId(assetId)
    const overlapsExisting = [...assets.values()].some((existing) =>
      parsed.balanceAliases.some((alias) => aptosAssetMatches(existing, alias))
    )
    if (assets.has(parsed.assetId) || overlapsExisting) {
      throw new ChainAdapterError(
        'invalid_request',
        'The Aptos asset list contains a duplicate canonical asset',
        { chainId: APTOS_CHAIN_ID }
      )
    }
    assets.set(parsed.assetId, parsed)
  }
  return [...assets.values()]
}

interface AptosHistoryCursor {
  readonly snapshotVersion: string
  readonly transactionVersion: string
  readonly eventIndex: string
}

function historyCursor(cursor?: string): AptosHistoryCursor | undefined {
  if (cursor === undefined) return undefined
  const match = /^v1:(0|[1-9][0-9]*):(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/u.exec(
    cursor
  )
  if (!match) {
    throw new ChainAdapterError(
      'invalid_request',
      'The Aptos history cursor is invalid',
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }
  try {
    parseAptosU64(match[1], 'History cursor snapshot version')
    parseAptosU64(match[2], 'History cursor transaction version')
    parseAptosU64(match[3], 'History cursor event index')
  } catch (error) {
    throw new ChainAdapterError(
      'invalid_request',
      'The Aptos history cursor is outside the supported range',
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory', cause: error }
    )
  }
  return {
    snapshotVersion: match[1],
    transactionVersion: match[2],
    eventIndex: match[3]
  }
}

function historyLimit(limit?: number): number {
  const resolved = limit ?? DEFAULT_HISTORY_LIMIT
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > MAX_HISTORY_LIMIT) {
    throw new ChainAdapterError(
      'invalid_request',
      `Aptos history limits must be between 1 and ${MAX_HISTORY_LIMIT}`,
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }
  return resolved
}

function parseTransactionOptions(
  options: AptosSendRequest['options'],
  network: AptosNetworkConfig
): AptosTransactionOptions {
  if (options === undefined) return {}
  const allowed = new Set(['gasUnitPrice', 'maxGasAmount', 'expirationSeconds'])
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      throw new ChainAdapterError(
        'invalid_request',
        `Unsupported Aptos transaction option: ${key}`,
        { chainId: APTOS_CHAIN_ID, networkId: network.networkId }
      )
    }
  }

  const gasUnitPrice = options.gasUnitPrice
  const maxGasAmount = options.maxGasAmount
  const expirationSeconds = options.expirationSeconds
  if (gasUnitPrice !== undefined && typeof gasUnitPrice !== 'string') {
    throw new ChainAdapterError(
      'invalid_request',
      'Aptos gasUnitPrice must be an exact decimal string',
      { chainId: APTOS_CHAIN_ID, networkId: network.networkId }
    )
  }
  if (maxGasAmount !== undefined && typeof maxGasAmount !== 'string') {
    throw new ChainAdapterError(
      'invalid_request',
      'Aptos maxGasAmount must be an exact decimal string',
      { chainId: APTOS_CHAIN_ID, networkId: network.networkId }
    )
  }
  if (
    expirationSeconds !== undefined &&
    (!Number.isSafeInteger(expirationSeconds) ||
      (expirationSeconds as number) < 30 ||
      (expirationSeconds as number) > network.transactionExpirationSeconds)
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      `Aptos expirationSeconds must be between 30 and ${network.transactionExpirationSeconds}`,
      { chainId: APTOS_CHAIN_ID, networkId: network.networkId }
    )
  }
  if (gasUnitPrice !== undefined) parseAptosU64(gasUnitPrice, 'Gas unit price')
  if (maxGasAmount !== undefined) parseAptosU64(maxGasAmount, 'Maximum gas amount')
  return {
    gasUnitPrice,
    maxGasAmount,
    expirationSeconds: expirationSeconds as number | undefined
  }
}

function recommendedMaxGas(gasUsed: bigint): bigint {
  const ratioMargin = (gasUsed * 125n + 99n) / 100n
  const fixedMargin = gasUsed + 100n
  return ratioMargin > fixedMargin ? ratioMargin : fixedMargin
}

function directionForActivity(type: string): ChainHistoryItem['direction'] {
  if (
    aptosTypeTagsEqual(type, '0x1::fungible_asset::Deposit') ||
    aptosTypeTagsEqual(type, '0x1::coin::DepositEvent')
  ) {
    return 'received'
  }
  if (
    aptosTypeTagsEqual(type, '0x1::fungible_asset::Withdraw') ||
    aptosTypeTagsEqual(type, '0x1::coin::WithdrawEvent')
  ) {
    return 'sent'
  }
  throw new ChainAdapterError(
    'verification_failed',
    'The Aptos indexer returned an unsupported asset activity type',
    { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
  )
}

function historyEventU64(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new ChainAdapterError(
      'verification_failed',
      `The Aptos fullnode event omitted its exact ${label}`,
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }
  try {
    parseAptosU64(value, `Fullnode event ${label}`)
    return value
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Aptos fullnode event returned a malformed ${label}`,
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory', cause: error }
    )
  }
}

function verifyHistoryActivity(args: {
  activity: AptosHistoryActivity
  asset: AptosParsedAsset
  transaction: AptosTransactionByVersion
}): ChainHistoryItem['direction'] {
  const { activity, asset, transaction } = args
  if (!activity.success || !transaction.success) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos indexer attributed asset activity to a failed transaction',
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }
  const eventIndex = parseAptosU64(activity.eventIndex, 'History event index')
  if (eventIndex > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos history event index is outside the supported range',
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }
  const event = transaction.events[Number(eventIndex)]
  if (
    !event ||
    !aptosTypeTagsEqual(event.type, activity.type) ||
    historyEventU64(event.data.amount, 'amount') !== activity.amount
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos indexer activity does not match the fullnode event',
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }

  const direction = directionForActivity(activity.type)
  const owner = normalizeAptosAddress(activity.ownerAddress)
  const storageId = normalizeAptosAddress(activity.storageId)
  if (
    aptosTypeTagsEqual(activity.type, '0x1::fungible_asset::Deposit') ||
    aptosTypeTagsEqual(activity.type, '0x1::fungible_asset::Withdraw')
  ) {
    if (activity.tokenStandard !== 'v2' || typeof event.data.store !== 'string') {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos fungible-asset activity has malformed store evidence',
        { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
      )
    }
    const expectedStore = aptosPrimaryFungibleStoreAddress(
      owner,
      aptosFungibleMetadataAddress(asset)
    )
    if (
      normalizeAptosNodeAddress(event.data.store) !== expectedStore ||
      storageId !== expectedStore
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos fungible-asset event belongs to another primary store',
        { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
      )
    }
    return direction
  }

  const coinType = asset.coinType
  const expectedResourceType = coinType
    ? `0x1::coin::CoinStore<${coinType}>`
    : undefined
  const expectedStorage = aptosPrimaryFungibleStoreAddress(
    owner,
    aptosFungibleMetadataAddress(asset)
  )
  const resource = expectedResourceType
    ? transaction.writtenResources.find(
        (candidate) =>
          normalizeAptosAddress(candidate.address) === owner &&
          aptosTypeTagsEqual(
            candidate.resourceType,
            expectedResourceType
          )
      )
    : undefined
  const eventHandle =
    direction === 'received'
      ? resource?.depositEventGuid
      : resource?.withdrawEventGuid
  const deletionEvent = transaction.events.find(
    (candidate) =>
      aptosTypeTagsEqual(candidate.type, '0x1::coin::CoinStoreDeletion') &&
      typeof candidate.data.coin_type === 'string' &&
      coinType !== undefined &&
      aptosTypeTagsEqual(candidate.data.coin_type, coinType)
  )
  const deletedHandleCreationNumber = deletionEvent
    ? historyEventU64(
        deletionEvent.data[
          direction === 'received'
            ? 'deleted_deposit_event_handle_creation_number'
            : 'deleted_withdraw_event_handle_creation_number'
        ],
        'deleted CoinStore handle creation number'
      )
    : undefined
  const deletionHandle =
    deletionEvent &&
    typeof deletionEvent.data.event_handle_creation_address === 'string' &&
    deletedHandleCreationNumber
      ? {
          accountAddress: normalizeAptosAddress(
            deletionEvent.data.event_handle_creation_address
          ),
          creationNumber: deletedHandleCreationNumber
        }
      : undefined
  const matchingHandle = eventHandle ?? deletionHandle
  if (
    activity.tokenStandard !== 'v1' ||
    !expectedResourceType ||
    !event.guidAccountAddress ||
    !event.guidCreationNumber ||
    normalizeAptosAddress(event.guidAccountAddress) !== owner ||
    storageId !== expectedStorage ||
    !matchingHandle ||
    normalizeAptosAddress(matchingHandle.accountAddress) !== owner ||
    matchingHandle.creationNumber !== event.guidCreationNumber
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Aptos legacy Coin activity lacks matching fullnode resource evidence',
      { chainId: APTOS_CHAIN_ID, operation: 'refreshHistory' }
    )
  }
  return direction
}

export function createAptosDescriptor(
  networks: readonly AptosNetworkConfig[]
): ChainDescriptor {
  return Object.freeze({
    chainId: APTOS_CHAIN_ID,
    displayName: 'Aptos',
    networkIds: Object.freeze(networks.map((network) => network.networkId)),
    capabilities: defineChainCapabilities([
      'derivePublicAccount',
      'validateAddress',
      'refreshBalances',
      'refreshHistory',
      'getReceiveAddress',
      'previewSend',
      'previewSweep',
      'broadcastPrepared'
    ])
  })
}

interface SimulatedBuild {
  readonly amount: bigint
  readonly maxGasAmount: bigint
  readonly rawTransactionBytes: Uint8Array
  readonly signingMessage: Uint8Array
  readonly entryFunction: string
  readonly simulation: AptosSimulationResult
}

export class AptosChainAdapter implements ChainAdapter<AptosAdapterTypeMap> {
  readonly descriptor: ChainDescriptor
  readonly #context: ChainAdapterContext
  readonly #networks = new Map<string, AptosNetworkConfig>()
  readonly #clients = new Map<string, AptosProxyClient>()
  readonly #signingKeys = new Map<string, SigningKeyReference>()

  constructor(context: ChainAdapterContext, networks: readonly AptosNetworkConfig[]) {
    assertChainTransport(context.transport)
    assertChainAccountDeriver(context.deriver)
    if (typeof context.now !== 'function' || networks.length === 0) {
      throw new ChainAdapterError(
        'invalid_request',
        'The Aptos adapter context or network set is incomplete',
        { chainId: APTOS_CHAIN_ID }
      )
    }
    for (const network of networks) {
      assertAptosNetworkConfig(network)
      if (this.#networks.has(network.networkId)) {
        throw new ChainAdapterError(
          'invalid_request',
          'The Aptos network set contains a duplicate network ID',
          { chainId: APTOS_CHAIN_ID, networkId: network.networkId }
        )
      }
      const frozen = Object.freeze({ ...network })
      this.#networks.set(network.networkId, frozen)
      this.#clients.set(
        network.networkId,
        new AptosProxyClient(context.transport, frozen)
      )
    }
    this.#context = context
    this.descriptor = createAptosDescriptor([...this.#networks.values()])
  }

  #network(networkId: string): AptosNetworkConfig {
    const network = this.#networks.get(networkId)
    if (!network) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'The Aptos network is not configured in this adapter',
        { chainId: APTOS_CHAIN_ID, networkId }
      )
    }
    return network
  }

  #client(networkId: string): AptosProxyClient {
    this.#network(networkId)
    return this.#clients.get(networkId) as AptosProxyClient
  }

  #validateAccount(
    account: AptosPublicAccount,
    networkId: string
  ): { address: string; publicKeyBytes: Uint8Array; authenticationKey: string } {
    this.#network(networkId)
    if (
      account.chainId !== APTOS_CHAIN_ID ||
      account.networkId !== networkId ||
      typeof account.accountId !== 'string' ||
      !account.accountId ||
      typeof account.derivationPath !== 'string' ||
      !account.derivationPath ||
      typeof account.publicKey !== 'string' ||
      account.metadata?.signingScheme !== 'ed25519'
    ) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'The public account does not belong to this Aptos network',
        { chainId: APTOS_CHAIN_ID, networkId }
      )
    }
    const address = normalizeAptosAddress(account.address)
    const publicKeyBytes = aptosHexToBytes(
      account.publicKey,
      'Aptos public key',
      32
    )
    const derived = aptosAuthenticationKeyFromPublicKey(publicKeyBytes)
    if (
      derived.address !== address ||
      normalizeAptosAddress(account.metadata.authenticationKey) !== address ||
      account.accountId !== accountKey(networkId, address)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos account identity does not match its Ed25519 authentication key',
        { chainId: APTOS_CHAIN_ID, networkId }
      )
    }
    if (
      !Number.isSafeInteger(account.metadata.accountIndex) ||
      !Number.isSafeInteger(account.metadata.addressIndex) ||
      account.metadata.accountIndex < 0 ||
      account.metadata.accountIndex > MAX_ACCOUNT_INDEX ||
      account.metadata.addressIndex < 0 ||
      account.metadata.addressIndex > MAX_ACCOUNT_INDEX ||
      account.derivationPath !==
        aptosDerivationPath(
          account.metadata.accountIndex,
          account.metadata.addressIndex
        )
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos derivation path does not match the public account metadata',
        { chainId: APTOS_CHAIN_ID, networkId }
      )
    }
    return {
      address,
      publicKeyBytes,
      authenticationKey: derived.authenticationKey
    }
  }

  async derivePublicAccount(
    request: AptosDeriveRequest
  ): Promise<AptosPublicAccount> {
    this.#network(request.networkId)
    const addressIndex = request.addressIndex ?? 0
    const derivationPath = aptosDerivationPath(request.accountIndex, addressIndex)
    const result = await this.#context.deriver.derivePublicAccount({
      chainId: APTOS_CHAIN_ID,
      networkId: request.networkId,
      engine: 'wallet-core',
      key: request.key,
      derivationPath,
      coinType: APTOS_COIN_TYPE_NUMBER,
      options: {
        curve: 'ed25519-slip10',
        signingScheme: 'legacy-ed25519'
      }
    })
    if (!result.publicKey || result.publicKey.byteLength !== 32) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos account deriver did not return a 32-byte Ed25519 public key',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'derivePublicAccount'
        }
      )
    }
    const derived = aptosAuthenticationKeyFromPublicKey(result.publicKey)
    if (normalizeAptosAddress(result.address) !== derived.address) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos account deriver returned an address/public-key mismatch',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'derivePublicAccount'
        }
      )
    }
    const accountId = accountKey(request.networkId, derived.address)
    this.#signingKeys.set(accountId, { ...request.key })
    return {
      chainId: APTOS_CHAIN_ID,
      networkId: request.networkId,
      accountId,
      address: derived.address,
      derivationPath,
      publicKey: bytesToAptosHex(result.publicKey),
      metadata: {
        authenticationKey: derived.authenticationKey,
        signingScheme: 'ed25519',
        accountIndex: request.accountIndex,
        addressIndex
      }
    }
  }

  async validateAddress(request: {
    networkId: string
    address: string
  }): Promise<AddressValidation> {
    this.#network(request.networkId)
    try {
      const normalizedAddress = normalizeAptosAddress(request.address)
      return {
        valid: true,
        normalizedAddress,
        networkId: request.networkId,
        metadata: { standard: 'AIP-40' }
      }
    } catch (error) {
      if (error instanceof ChainAdapterError && error.code === 'invalid_address') {
        return {
          valid: false,
          networkId: request.networkId,
          reason: 'Address must be AIP-40 long form or a short special address'
        }
      }
      throw error
    }
  }

  async refreshBalances(request: AptosBalanceRequest): Promise<BalanceSnapshot> {
    const account = this.#validateAccount(request.account, request.networkId)
    const client = this.#client(request.networkId)
    const assets = deduplicateAssets(request.assets)
    const ledger = await client.getLedgerInfo('refreshBalances')
    const [accountInfo, metadata] = await Promise.all([
      client.getAccountInfo(
        account.address,
        'refreshBalances',
        ledger.ledgerVersion
      ),
      client.getAssetMetadata(assets, 'refreshBalances', {
        allowMissingNonNative: true
      })
    ])
    const balances: ChainBalance[] = []
    for (const asset of assets) {
      const assetMetadata = metadata.get(asset.assetId)
      if (!assetMetadata) {
        // Optional non-native asset absent from indexer metadata must not
        // break native APT or other verified asset balance refreshes.
        continue
      }
      // Primary fungible stores (e.g. native USDC/USDT) can hold balances
      // before an 0x1::account::Account resource exists on-chain.
      const shouldQueryBalance =
        accountInfo !== undefined || asset.standard === 'fungible-asset'
      const amountAtomic = shouldQueryBalance
        ? await client.getBalance(
            account.address,
            asset,
            'refreshBalances',
            ledger.ledgerVersion
          )
        : '0'
      balances.push({
        assetId: asset.assetId,
        symbol: assetMetadata.symbol,
        decimals: assetMetadata.decimals,
        amountAtomic,
        metadata: {
          name: assetMetadata.name,
          standard: assetMetadata.standard,
          lookupKey: assetMetadata.lookupKey,
          accountCreated: accountInfo !== undefined,
          tokenStandard: assetMetadata.tokenStandard
        }
      })
    }
    return {
      chainId: APTOS_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: isoTimestamp(this.#context.now()),
      blockReference: ledger.ledgerVersion,
      balances
    }
  }

  async refreshHistory(request: AptosHistoryRequest): Promise<HistorySnapshot> {
    const account = this.#validateAccount(request.account, request.networkId)
    const client = this.#client(request.networkId)
    const assets = deduplicateAssets(request.assets)
    const limit = historyLimit(request.limit)
    const cursor = historyCursor(request.cursor)
    const ledger = await client.getLedgerInfo('refreshHistory')
    const currentLedgerVersion = parseAptosU64(
      ledger.ledgerVersion,
      'Ledger version'
    )
    const requestedSnapshotVersion =
      cursor?.snapshotVersion ?? ledger.ledgerVersion
    if (
      parseAptosU64(requestedSnapshotVersion, 'History snapshot version') >
      currentLedgerVersion
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos history cursor points beyond the verified node ledger',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'refreshHistory'
        }
      )
    }
    // Still verify account endpoint health, but do not skip history when
    // 0x1::account::Account returns 404 because primary fungible stores can
    // receive FA transfers before account creation.
    await client.getAccountInfo(
      account.address,
      'refreshHistory',
      requestedSnapshotVersion
    )
    const page = await client.getHistoryActivities({
      address: account.address,
      assets,
      limit,
      snapshotVersion: requestedSnapshotVersion,
      allowProcessorLag: cursor === undefined,
      before: cursor
        ? {
            transactionVersion: cursor.transactionVersion,
            eventIndex: cursor.eventIndex
          }
        : undefined
    })
    const snapshotVersion = page.snapshotVersion
    const activities = page.activities
    const ledgerVersion = parseAptosU64(snapshotVersion, 'Ledger version')
    if (
      activities.some(
        (activity) =>
          parseAptosU64(
            activity.transactionVersion,
            'History transaction version'
          ) > ledgerVersion
      )
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos indexer returned activity beyond the verified node snapshot',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'refreshHistory'
        }
      )
    }
    const transactions = new Map<
      string,
      Awaited<ReturnType<AptosProxyClient['getTransactionByVersion']>>
    >()
    const uniqueVersions: string[] = []
    const seenVersions = new Set<string>()
    for (const activity of activities) {
      if (!seenVersions.has(activity.transactionVersion)) {
        seenVersions.add(activity.transactionVersion)
        uniqueVersions.push(activity.transactionVersion)
      }
    }
    const HISTORY_TX_FETCH_CONCURRENCY = 5
    for (
      let start = 0;
      start < uniqueVersions.length;
      start += HISTORY_TX_FETCH_CONCURRENCY
    ) {
      const batch = uniqueVersions.slice(
        start,
        start + HISTORY_TX_FETCH_CONCURRENCY
      )
      const fetched = await Promise.all(
        batch.map(async (version) => [
          version,
          await client.getTransactionByVersion(version)
        ] as const)
      )
      for (const [version, transaction] of fetched) {
        transactions.set(version, transaction)
      }
    }

    const items: ChainHistoryItem[] = activities.map((activity) => {
      const asset = assets.find((candidate) =>
        aptosAssetMatches(candidate, activity.assetType)
      )
      const transaction = transactions.get(activity.transactionVersion)
      if (!asset || !transaction || transaction.version !== activity.transactionVersion) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos history activity could not be matched to its asset/transaction',
          {
            chainId: APTOS_CHAIN_ID,
            networkId: request.networkId,
            operation: 'refreshHistory'
          }
        )
      }
      return {
        id: `${activity.transactionVersion}:${activity.eventIndex}:${asset.assetId}`,
        transactionId: transaction.hash,
        status: 'confirmed',
        direction: verifyHistoryActivity({
          activity,
          asset,
          transaction
        }),
        assetId: asset.assetId,
        amountAtomic: activity.amount,
        timestamp: microsToIso(transaction.timestampMicros),
        metadata: {
          transactionVersion: activity.transactionVersion,
          eventIndex: activity.eventIndex,
          activityType: activity.type,
          tokenStandard: activity.tokenStandard,
          vmStatus: transaction.vmStatus,
          gasUsed: transaction.gasUsed
        }
      }
    })
    const complete = activities.length < limit
    const lastActivity = activities.at(-1)
    return {
      chainId: APTOS_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: isoTimestamp(this.#context.now()),
      items,
      nextCursor:
        complete || !lastActivity
          ? undefined
          : `v1:${snapshotVersion}:${lastActivity.transactionVersion}:${lastActivity.eventIndex}`,
      complete
    }
  }

  async getReceiveAddress(request: AptosReceiveRequest): Promise<ReceiveAddress> {
    const account = this.#validateAccount(request.account, request.networkId)
    if (request.addressIndex !== undefined && request.addressIndex !== 0) {
      throw new ChainAdapterError(
        'unsupported',
        'Aptos accounts expose one receive address per derived account',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'getReceiveAddress'
        }
      )
    }
    return {
      chainId: APTOS_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      address: account.address,
      derivationPath: request.account.derivationPath,
      metadata: { standard: 'AIP-40' }
    }
  }

  #signingKeyFor(account: AptosPublicAccount): SigningKeyReference {
    const key = this.#signingKeys.get(accountKey(account.networkId, account.address))
    if (!key || key.kind === 'watch-only') {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Aptos signing key is unavailable; re-derive from an unlocked signer',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: account.networkId
        }
      )
    }
    return { ...key }
  }

  async previewSend(
    request: AptosSendRequest
  ): Promise<PreparedTransaction<AptosPreparedData>> {
    const source = this.#validateAccount(request.account, request.networkId)
    if (request.memo !== undefined && request.memo.length > 0) {
      throw new ChainAdapterError(
        'unsupported',
        'Aptos coin transfers do not carry an ARX memo',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'previewSend'
        }
      )
    }
    const amount = parseAptosU64(request.amountAtomic, 'Transfer amount')
    if (amount === 0n) {
      throw new ChainAdapterError(
        'invalid_amount',
        'The Aptos transfer amount must be greater than zero',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'previewSend'
        }
      )
    }
    return await this.#prepareTransfer({
      networkId: request.networkId,
      sourceAccount: request.account,
      source,
      signingKey: this.#signingKeyFor(request.account),
      destination: request.to,
      asset: parseAptosAssetId(request.assetId),
      requestedAmount: amount,
      sweep: false,
      options: parseTransactionOptions(
        request.options,
        this.#network(request.networkId)
      ),
      operation: 'previewSend'
    })
  }

  async previewSweep(
    request: AptosSweepRequest
  ): Promise<PreparedTransaction<AptosPreparedData>> {
    const source = this.#validateAccount(request.sourceAccount, request.networkId)
    const destination = this.#validateAccount(
      request.destinationAccount,
      request.networkId
    )
    if (source.address === destination.address) {
      throw new ChainAdapterError(
        'invalid_request',
        'An Aptos sweep destination must differ from its source',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'previewSweep'
        }
      )
    }
    if (request.sourceKey.kind === 'watch-only') {
      throw new ChainAdapterError(
        'signer_unavailable',
        'A watch-only Aptos account cannot be swept',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'previewSweep'
        }
      )
    }
    const remembered = this.#signingKeys.get(
      accountKey(request.networkId, source.address)
    )
    if (
      remembered &&
      (remembered.id !== request.sourceKey.id ||
        remembered.kind !== request.sourceKey.kind)
    ) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Aptos sweep key does not match the derived source account',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'previewSweep'
        }
      )
    }
    if (request.memo !== undefined && request.memo.length > 0) {
      throw new ChainAdapterError(
        'unsupported',
        'Aptos coin transfers do not carry an ARX memo',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: request.networkId,
          operation: 'previewSweep'
        }
      )
    }
    return await this.#prepareTransfer({
      networkId: request.networkId,
      sourceAccount: request.sourceAccount,
      source,
      signingKey: { ...request.sourceKey },
      destination: destination.address,
      asset: parseAptosAssetId(request.assetId),
      sweep: true,
      options: parseTransactionOptions(
        request.options,
        this.#network(request.networkId)
      ),
      operation: 'previewSweep'
    })
  }

  async #prepareTransfer(args: {
    networkId: string
    sourceAccount: AptosPublicAccount
    source: {
      address: string
      publicKeyBytes: Uint8Array
      authenticationKey: string
    }
    signingKey: SigningKeyReference
    destination: string
    asset: AptosParsedAsset
    requestedAmount?: bigint
    sweep: boolean
    options: AptosTransactionOptions
    operation: 'previewSend' | 'previewSweep'
  }): Promise<PreparedTransaction<AptosPreparedData>> {
    const network = this.#network(args.networkId)
    const client = this.#client(args.networkId)
    const destination = normalizeAptosAddress(args.destination)
    const createdAtMs = this.#context.now()
    isoTimestamp(createdAtMs)

    const ledger = await client.getLedgerInfo(args.operation)
    const accountInfo = await client.getAccountInfo(
      args.source.address,
      args.operation
    )
    if (!accountInfo) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The Aptos source account does not yet exist on-chain',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }
    if (
      normalizeAptosAddress(accountInfo.authenticationKey) !==
      normalizeAptosAddress(args.source.authenticationKey)
    ) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Aptos account authentication key was rotated outside ARX',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }
    const recipientInfo =
      destination === args.source.address
        ? accountInfo
        : await client.getAccountInfo(destination, args.operation)

    const gasUnitPrice = parseAptosU64(
      args.options.gasUnitPrice ?? (await client.getGasUnitPrice(args.operation)),
      'Gas unit price'
    )
    const maximumGasUnitPrice = parseAptosU64(
      network.maximumGasUnitPrice,
      'Maximum gas unit price policy'
    )
    if (gasUnitPrice === 0n || gasUnitPrice > maximumGasUnitPrice) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The Aptos gas unit price is outside ARX safety policy',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }

    const maximumGasPolicy = parseAptosU64(
      network.maximumGasAmount,
      'Maximum gas policy'
    )
    let maxGasAmount = parseAptosU64(
      args.options.maxGasAmount ?? network.defaultMaxGasAmount,
      'Maximum gas amount'
    )
    if (maxGasAmount === 0n || maxGasAmount > maximumGasPolicy) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The Aptos maximum gas amount is outside ARX safety policy',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }

    const ledgerSeconds =
      parseAptosU64(ledger.ledgerTimestampMicros, 'Ledger timestamp') / 1_000_000n
    const localSeconds = BigInt(Math.floor(createdAtMs / 1_000))
    const clockDifference =
      ledgerSeconds >= localSeconds
        ? ledgerSeconds - localSeconds
        : localSeconds - ledgerSeconds
    if (clockDifference > BigInt(network.maximumClockSkewSeconds)) {
      throw new ChainAdapterError(
        'stale_state',
        'The local clock disagrees with the Aptos ledger clock',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }
    const expirationBase =
      ledgerSeconds > localSeconds ? ledgerSeconds : localSeconds
    const expirationTimestampSecs =
      expirationBase +
      BigInt(
        args.options.expirationSeconds ?? network.transactionExpirationSeconds
      )
    const expiresAtMs = Number(expirationTimestampSecs * 1_000n)
    if (
      !Number.isSafeInteger(expiresAtMs) ||
      expiresAtMs <= createdAtMs ||
      expiresAtMs - createdAtMs > MAX_PREVIEW_TTL_MS
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'The Aptos transaction expiry is outside the prepared-transaction limit',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }

    const nativeAsset = parseAptosAssetId(APTOS_NATIVE_ASSET_ID)
    const nativeBalance = parseAptosU64(
      await client.getBalance(args.source.address, nativeAsset, args.operation),
      'APT balance'
    )
    const assetBalance =
      args.asset.assetId === APTOS_NATIVE_ASSET_ID
        ? nativeBalance
        : parseAptosU64(
            await client.getBalance(args.source.address, args.asset, args.operation),
            'Asset balance'
          )
    if (assetBalance === 0n) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The Aptos source account has no spendable asset balance',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }
    if (!args.sweep && (args.requestedAmount as bigint) > assetBalance) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The Aptos asset balance is insufficient for the requested transfer',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }

    if (args.options.maxGasAmount === undefined) {
      const nativeTransferAmount =
        args.asset.assetId === APTOS_NATIVE_ASSET_ID
          ? args.sweep
            ? 1n
            : (args.requestedAmount as bigint)
          : 0n
      if (nativeBalance <= nativeTransferAmount) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'The Aptos balance leaves no amount available for gas',
          {
            chainId: APTOS_CHAIN_ID,
            networkId: args.networkId,
            operation: args.operation
          }
        )
      }
      const affordableGas =
        (nativeBalance - nativeTransferAmount) / gasUnitPrice
      if (affordableGas === 0n) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'The Aptos balance cannot pay one gas unit',
          {
            chainId: APTOS_CHAIN_ID,
            networkId: args.networkId,
            operation: args.operation
          }
        )
      }
      if (maxGasAmount > affordableGas) maxGasAmount = affordableGas
    }

    const amountForMaxGas = (gasMaximum: bigint): bigint => {
      const maximumFee = gasMaximum * gasUnitPrice
      if (args.sweep && args.asset.assetId === APTOS_NATIVE_ASSET_ID) {
        if (nativeBalance <= maximumFee) {
          throw new ChainAdapterError(
            'insufficient_balance',
            'The Aptos balance cannot cover the reserved sweep fee',
            {
              chainId: APTOS_CHAIN_ID,
              networkId: args.networkId,
              operation: args.operation
            }
          )
        }
        return nativeBalance - maximumFee
      }
      return args.sweep ? assetBalance : (args.requestedAmount as bigint)
    }

    const simulateBuild = async (
      gasMaximum: bigint
    ): Promise<SimulatedBuild> => {
      const amount = amountForMaxGas(gasMaximum)
      const transfer = buildAptosTransferPayload(args.asset, destination, amount)
      const raw = buildAptosRawTransaction({
        sender: args.source.address,
        sequenceNumber: parseAptosU64(
          accountInfo.sequenceNumber,
          'Account sequence'
        ),
        payload: transfer.payload,
        maxGasAmount: gasMaximum,
        gasUnitPrice,
        expirationTimestampSecs,
        chainId: network.chainId
      })
      const simulation = await client.simulate(
        buildAptosSimulationTransaction(
          raw.rawTransaction,
          args.source.publicKeyBytes
        ),
        args.operation
      )
      if (!simulation.success) {
        throw aptosVmStatusError({
          vmStatus: simulation.vmStatus,
          networkId: args.networkId,
          operation: args.operation
        })
      }
      const simulatedPrice = parseAptosU64(
        simulation.gasUnitPrice,
        'Simulated gas unit price'
      )
      const simulatedMaximum = parseAptosU64(
        simulation.maxGasAmount,
        'Simulated maximum gas amount'
      )
      const gasUsed = parseAptosU64(simulation.gasUsed, 'Simulated gas used')
      if (
        simulatedPrice !== gasUnitPrice ||
        simulatedMaximum !== gasMaximum ||
        gasUsed > gasMaximum
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos simulation changed committed gas fields',
          {
            chainId: APTOS_CHAIN_ID,
            networkId: args.networkId,
            operation: args.operation
          }
        )
      }
      return {
        amount,
        maxGasAmount: gasMaximum,
        rawTransactionBytes: raw.rawTransactionBytes,
        signingMessage: raw.signingMessage,
        entryFunction: transfer.entryFunction,
        simulation
      }
    }

    let built = await simulateBuild(maxGasAmount)
    if (args.options.maxGasAmount === undefined) {
      let recommended = recommendedMaxGas(
        parseAptosU64(built.simulation.gasUsed, 'Simulated gas used')
      )
      if (recommended > maximumGasPolicy) {
        throw new ChainAdapterError(
          'fee_unavailable',
          'The simulated Aptos transaction exceeds the maximum gas policy',
          {
            chainId: APTOS_CHAIN_ID,
            networkId: args.networkId,
            operation: args.operation
          }
        )
      }
      if (recommended !== maxGasAmount) {
        maxGasAmount = recommended
        built = await simulateBuild(maxGasAmount)
      }
      for (let adjustment = 0; adjustment < 3; adjustment += 1) {
        recommended = recommendedMaxGas(
          parseAptosU64(built.simulation.gasUsed, 'Simulated gas used')
        )
        if (recommended <= built.maxGasAmount) break
        if (recommended > maximumGasPolicy) {
          throw new ChainAdapterError(
            'fee_unavailable',
            'The simulated Aptos transaction exceeds the maximum gas policy',
            {
              chainId: APTOS_CHAIN_ID,
              networkId: args.networkId,
              operation: args.operation
            }
          )
        }
        maxGasAmount = recommended
        built = await simulateBuild(maxGasAmount)
      }
      if (
        recommendedMaxGas(
          parseAptosU64(built.simulation.gasUsed, 'Simulated gas used')
        ) > built.maxGasAmount
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Aptos gas simulation did not converge on a safe maximum',
          {
            chainId: APTOS_CHAIN_ID,
            networkId: args.networkId,
            operation: args.operation
          }
        )
      }
    }

    const maximumFee = built.maxGasAmount * gasUnitPrice
    const maximumFeePolicy = parseAptosU64(
      network.maximumFeeOctas,
      'Maximum Aptos fee policy'
    )
    if (maximumFee > maximumFeePolicy) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The Aptos maximum fee exceeds ARX safety policy',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }
    if (
      nativeBalance < maximumFee ||
      (args.asset.assetId === APTOS_NATIVE_ASSET_ID &&
        nativeBalance < built.amount + maximumFee)
    ) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The Aptos balance cannot cover the transfer and reserved fee',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: args.networkId,
          operation: args.operation
        }
      )
    }

    const warnings: string[] = []
    if (!recipientInfo) {
      warnings.push(
        'The recipient has no on-chain Aptos account; the simulated transfer creates the required account state.'
      )
    }
    if (args.sweep) {
      warnings.push(
        args.asset.assetId === APTOS_NATIVE_ASSET_ID
          ? 'The sweep reserves the full maximum gas fee; unused gas remains at the source address.'
          : 'The token sweep transfers the complete token balance and preserves APT for the maximum gas fee.'
      )
    }

    return createPreparedTransaction<AptosPreparedData>({
      chainId: APTOS_CHAIN_ID,
      networkId: args.networkId,
      operation: args.sweep ? 'sweep' : 'send',
      createdAtMs,
      expiresAtMs,
      intent: {
        from: args.source.address,
        to: destination,
        assetId: args.asset.assetId,
        amountAtomic: built.amount.toString(),
        fee: {
          assetId: APTOS_NATIVE_ASSET_ID,
          amountAtomic: maximumFee.toString(),
          maximum: true
        },
        warnings
      },
      signing: {
        engine: 'chain-native',
        format: APTOS_SIGNING_FORMAT,
        signedFormat: APTOS_SIGNED_FORMAT,
        key: { ...args.signingKey },
        payload: built.signingMessage
      },
      chainData: {
        rawTransactionHex: bytesToAptosHex(built.rawTransactionBytes),
        publicKeyHex: bytesToAptosHex(args.source.publicKeyBytes),
        sequenceNumber: accountInfo.sequenceNumber,
        chainId: network.chainId,
        gasUnitPrice: gasUnitPrice.toString(),
        maxGasAmount: built.maxGasAmount.toString(),
        gasUsed: built.simulation.gasUsed,
        expirationTimestampSecs: expirationTimestampSecs.toString(),
        assetStandard: args.asset.standard,
        assetLookupKey: args.asset.lookupKey,
        entryFunction: built.entryFunction,
        recipientAccountExisted: recipientInfo !== undefined,
        simulationVmStatus: built.simulation.vmStatus,
        simulationLedgerVersion: built.simulation.version
      }
    })
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<AptosPreparedData>
  ): Promise<BroadcastResult> {
    const prepared = transaction.prepared
    const signed = transaction.signed
    if (prepared.chainId !== APTOS_CHAIN_ID || signed.chainId !== APTOS_CHAIN_ID) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'The prepared transaction is not an Aptos transaction',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }
    const network = this.#network(prepared.networkId)
    const client = this.#client(prepared.networkId)
    const rawTransactionBytes = aptosHexToBytes(
      prepared.chainData.rawTransactionHex,
      'Prepared Aptos raw transaction'
    )
    const publicKeyBytes = aptosHexToBytes(
      prepared.chainData.publicKeyHex,
      'Prepared Aptos public key',
      32
    )
    const signedTransactionBytes = Uint8Array.from(signed.encoded)
    const verified = verifyAptosSignedTransaction({
      signedTransactionBytes,
      expectedRawTransactionBytes: rawTransactionBytes,
      expectedSigningMessage: prepared.signing.payload,
      expectedPublicKeyBytes: publicKeyBytes,
      expectedSender: prepared.intent.from
    })
    const locallyDerivedHash = normalizeAptosTransactionHash(
      verified.transactionHash
    )
    if (
      signed.transactionId !== undefined &&
      normalizeAptosTransactionHash(signed.transactionId) !== locallyDerivedHash
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The signer returned a different Aptos transaction hash',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }

    const raw = verified.signedTransaction.raw_txn
    if (
      raw.sender.toString() !== normalizeAptosAddress(prepared.intent.from) ||
      raw.sequence_number.toString() !== prepared.chainData.sequenceNumber ||
      raw.max_gas_amount.toString() !== prepared.chainData.maxGasAmount ||
      raw.gas_unit_price.toString() !== prepared.chainData.gasUnitPrice ||
      raw.expiration_timestamp_secs.toString() !==
        prepared.chainData.expirationTimestampSecs ||
      raw.chain_id.chainId !== network.chainId
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The signed Aptos transaction fields differ from the committed preview',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }

    const ledger = await client.getLedgerInfo('broadcastPrepared')
    const ledgerSeconds =
      parseAptosU64(ledger.ledgerTimestampMicros, 'Ledger timestamp') / 1_000_000n
    if (ledgerSeconds >= raw.expiration_timestamp_secs) {
      throw new ChainAdapterError(
        'preview_expired',
        'The Aptos transaction expired before broadcast',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }
    const accountInfo = await client.getAccountInfo(
      prepared.intent.from,
      'broadcastPrepared'
    )
    if (
      !accountInfo ||
      accountInfo.sequenceNumber !== prepared.chainData.sequenceNumber
    ) {
      throw new ChainAdapterError(
        'stale_state',
        'The Aptos account sequence changed after preview',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }
    const expectedAuthenticationKey =
      aptosAuthenticationKeyFromPublicKey(publicKeyBytes).authenticationKey
    if (
      normalizeAptosAddress(accountInfo.authenticationKey) !==
      normalizeAptosAddress(expectedAuthenticationKey)
    ) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Aptos account authentication key changed after preview',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }

    const response = await client.submitSignedTransaction({
      signedTransactionBytes,
      operation: 'broadcastPrepared'
    })
    if (response.hash !== locallyDerivedHash) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Aptos node returned a transaction hash that does not match signed BCS',
        {
          chainId: APTOS_CHAIN_ID,
          networkId: prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }
    return {
      transactionId: locallyDerivedHash,
      acceptedAt: isoTimestamp(this.#context.now()),
      endpointClass: 'broadcast',
      metadata: {
        sequenceNumber: prepared.chainData.sequenceNumber,
        simulationVmStatus: prepared.chainData.simulationVmStatus,
        simulationLedgerVersion: prepared.chainData.simulationLedgerVersion
      }
    }
  }

  dispose(): void {
    this.#signingKeys.clear()
  }
}
