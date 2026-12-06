import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainBalance,
  ChainHistoryItem,
  HistorySnapshot,
  JsonObject,
  ReceiveAddress
} from '../foundation/adapter'
import { assertChainAccountDeriver } from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import { assertChainTransport } from '../foundation/transport'
import {
  STELLAR_INT64_MAX,
  addStellarAmounts,
  parseStellarAtomic,
  parseStellarUint64,
  stellarDecimalToAtomic
} from './amount'
import {
  assertTrustedStellarAsset,
  buildStellarFeeBump,
  buildStellarTransaction,
  createStellarChangeTrustOperation,
  createStellarMemo,
  createStellarPaymentOperation,
  decodeStellarAddress,
  encodeStellarMuxedAddress,
  encodeStellarPublicKey,
  parseStellarAssetId,
  stellarAssetIdFromHorizon,
  verifyStellarSignedEnvelope,
  type ParsedStellarAsset
} from './codec'
import { STELLAR_DESCRIPTOR } from './descriptor'
import {
  StellarHorizonClient,
  type HorizonAccountRecord,
  type HorizonAssetRecord,
  type HorizonBalanceRecord,
  type HorizonFeeStats,
  type HorizonLedgerRecord,
  type HorizonPaymentRecord
} from './horizon'
import {
  STELLAR_CHAIN_ID,
  STELLAR_COIN_TYPE,
  STELLAR_DECIMALS,
  STELLAR_NATIVE_ASSET_ID,
  getStellarNetwork,
  stellarDerivationPath,
  type StellarNetworkConfig
} from './network'
import { calculateStellarReserve, type StellarReserveSummary } from './reserve'
import type {
  StellarAdapterTypeMap,
  StellarFeeBumpRequest,
  StellarMemoInput,
  StellarMemoType,
  StellarPreparedData,
  StellarPublicAccount,
  StellarSendOptions,
  StellarTrustlineRequest
} from './types'

const MAX_HISTORY_LIMIT = 200
const DEFAULT_HISTORY_LIMIT = 50
const MAX_LEDGER_AGE_MS = 120_000
const DEFAULT_TIME_BOUND_SECONDS = 180n
const PREVIEW_TTL_MS = 120_000
const MAX_TRUSTLINE_LIMIT = STELLAR_INT64_MAX.toString()

export { STELLAR_DESCRIPTOR } from './descriptor'

export interface StellarAdapter extends ChainAdapter<StellarAdapterTypeMap> {
  previewTrustline(
    request: StellarTrustlineRequest
  ): Promise<PreparedTransaction<StellarPreparedData>>
  previewFeeBump(
    request: StellarFeeBumpRequest
  ): Promise<PreparedTransaction<StellarPreparedData>>
}

interface TimeBounds {
  readonly minTime: string
  readonly maxTime: string
  readonly expiresAtMs: number
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ChainAdapterError(
      'verification_failed',
      `Horizon returned an invalid ${label}`
    )
  }
  return value
}

function horizonInteger(value: unknown, label: string): bigint {
  const text =
    typeof value === 'number' && Number.isSafeInteger(value)
      ? value.toString()
      : typeof value === 'string'
        ? value
        : ''
  if (!/^(0|[1-9][0-9]*)$/u.test(text)) {
    throw new ChainAdapterError(
      'verification_failed',
      `Horizon returned an invalid ${label}`
    )
  }
  return BigInt(text)
}

function validateHorizonAccount(
  account: HorizonAccountRecord,
  expectedAddress: string
): void {
  const nativeBalances = Array.isArray(account.balances)
    ? account.balances.filter((balance) => balance?.asset_type === 'native')
    : []
  if (
    account.id !== expectedAddress ||
    account.account_id !== expectedAddress ||
    typeof account.sequence !== 'string' ||
    !/^(0|[1-9][0-9]*)$/u.test(account.sequence) ||
    BigInt(account.sequence) > STELLAR_INT64_MAX ||
    !Array.isArray(account.balances) ||
    nativeBalances.length !== 1
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon account response does not match the requested account'
    )
  }
  try {
    if (typeof nativeBalances[0].balance !== 'string') {
      throw new TypeError('Native balance is not a string')
    }
    stellarDecimalToAtomic(nativeBalances[0].balance, 'XLM balance')
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon account response contains an invalid native balance',
      { cause: error }
    )
  }
}

function ledgerClosedAtMs(ledger: HorizonLedgerRecord): number {
  const value = Date.parse(requiredString(ledger.closed_at, 'ledger close time'))
  if (!Number.isFinite(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon ledger close time is malformed'
    )
  }
  return value
}

function assertFreshLedger(ledger: HorizonLedgerRecord, nowMs: number): void {
  if (!Number.isSafeInteger(ledger.sequence) || ledger.sequence < 1) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon latest ledger sequence is invalid'
    )
  }
  const age = nowMs - ledgerClosedAtMs(ledger)
  if (age > MAX_LEDGER_AGE_MS || age < -MAX_LEDGER_AGE_MS) {
    throw new ChainAdapterError(
      'stale_state',
      'Horizon latest ledger is stale or local time is out of sync'
    )
  }
}

function requestedMemo(
  memoValue: string | undefined,
  options: StellarSendOptions | undefined
): StellarMemoInput {
  const type =
    options?.memoType ??
    (memoValue === undefined || memoValue === '' ? 'none' : 'text')
  const input = { type, value: memoValue }
  createStellarMemo(input)
  return input
}

function memoRequired(account: HorizonAccountRecord | null): boolean {
  const encoded = account?.data?.['config.memo_required']
  if (typeof encoded !== 'string') return false
  try {
    return Buffer.from(encoded, 'base64').toString('utf8') === '1'
  } catch {
    return false
  }
}

function baseAddressOrOriginal(address: string | undefined): string | undefined {
  if (!address) return undefined
  try {
    return decodeStellarAddress(address).baseAddress
  } catch {
    return address
  }
}

function historyAssetId(
  record: HorizonPaymentRecord,
  useSourceAsset = false
): string {
  const assetType = useSourceAsset
    ? record.source_asset_type
    : record.asset_type
  const assetCode = useSourceAsset
    ? record.source_asset_code
    : record.asset_code
  const assetIssuer = useSourceAsset
    ? record.source_asset_issuer
    : record.asset_issuer
  if (!assetType || assetType === 'native') {
    return STELLAR_NATIVE_ASSET_ID
  }
  return stellarAssetIdFromHorizon({
    asset_type: assetType,
    asset_code: assetCode,
    asset_issuer: assetIssuer
  })
}

function mapHistoryRecord(
  record: HorizonPaymentRecord,
  accountAddress: string
): ChainHistoryItem | undefined {
  const isPathPayment =
    record.type === 'path_payment_strict_send' ||
    record.type === 'path_payment_strict_receive'
  if (
    record.type !== 'payment' &&
    record.type !== 'create_account' &&
    record.type !== 'account_merge' &&
    !isPathPayment
  ) {
    return undefined
  }
  const source =
    record.type === 'create_account'
      ? record.funder_muxed ?? record.funder
      : record.type === 'account_merge'
        ? record.account_muxed ?? record.account
        : record.from_muxed ?? record.from
  const destination =
    record.type === 'create_account'
      ? record.account_muxed ?? record.account
      : record.type === 'account_merge'
        ? record.into_muxed ?? record.into
        : record.to_muxed ?? record.to
  const sourceBase = baseAddressOrOriginal(source)
  const destinationBase = baseAddressOrOriginal(destination)
  if (sourceBase !== accountAddress && destinationBase !== accountAddress) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon returned history for an unrelated account'
    )
  }
  const direction =
    sourceBase === accountAddress && destinationBase === accountAddress
      ? 'self'
      : destinationBase === accountAddress
        ? 'received'
        : 'sent'
  const useSourceAsset =
    isPathPayment &&
    direction === 'sent' &&
    record.source_amount !== undefined
  const rawAmount =
    record.type === 'account_merge'
      ? record.amount ?? '0'
      : useSourceAsset
        ? record.source_amount
        : record.amount ?? record.starting_balance
  if (rawAmount === undefined) return undefined
  const amountAtomic = stellarDecimalToAtomic(
    rawAmount,
    'History amount'
  ).toString()
  const counterparty = direction === 'received' ? source : destination
  const transactionId = requiredString(
    record.transaction_hash,
    'transaction hash'
  )
  if (!/^[0-9a-f]{64}$/iu.test(transactionId)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon returned a malformed transaction hash'
    )
  }
  return {
    id: requiredString(record.id, 'history ID'),
    transactionId,
    status: record.transaction_successful === false ? 'failed' : 'confirmed',
    direction,
    assetId:
      record.type === 'account_merge'
        ? STELLAR_NATIVE_ASSET_ID
        : historyAssetId(record, useSourceAsset),
    amountAtomic,
    counterparty,
    timestamp: record.created_at,
    metadata: {
      operationType: record.type,
      pagingToken: record.paging_token,
      ...(record.memo_type ? { memoType: record.memo_type } : {}),
      ...(record.memo ? { memo: record.memo } : {})
    }
  }
}

function findBalance(
  account: HorizonAccountRecord,
  asset: ParsedStellarAsset
): HorizonBalanceRecord | undefined {
  return account.balances.find((balance) =>
    asset.native
      ? balance.asset_type === 'native'
      : balance.asset_code === asset.code && balance.asset_issuer === asset.issuer
  )
}

function trustlineSpendable(balance: HorizonBalanceRecord): bigint {
  const amount = stellarDecimalToAtomic(balance.balance, 'Issued-asset balance')
  const selling = stellarDecimalToAtomic(
    balance.selling_liabilities ?? '0',
    'Issued-asset selling liabilities'
  )
  return amount > selling ? amount - selling : 0n
}

function validateUsdcMetadata(
  asset: ParsedStellarAsset,
  metadata: HorizonAssetRecord | undefined
): void {
  if (asset.native || asset.code !== 'USDC') return
  const tomlHref = metadata?._links?.toml?.href
  let tomlUrl: URL | undefined
  try {
    tomlUrl = tomlHref ? new URL(tomlHref) : undefined
  } catch {
    tomlUrl = undefined
  }
  if (
    !metadata ||
    metadata.asset_code !== asset.code ||
    metadata.asset_issuer !== asset.issuer ||
    !tomlUrl ||
    tomlUrl.protocol !== 'https:' ||
    Boolean(tomlUrl.username || tomlUrl.password) ||
    tomlUrl.pathname !== '/.well-known/stellar.toml'
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon USDC metadata does not match the pinned issuer'
    )
  }
}

function baseFeeFromStats(
  stats: HorizonFeeStats,
  ledgerMinimum: bigint,
  requested?: string
): bigint {
  const candidates = [ledgerMinimum]
  for (const value of [
    stats.last_ledger_base_fee,
    stats.fee_charged?.p90
  ]) {
    if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value)) {
      candidates.push(BigInt(value))
    }
  }
  const suggested = candidates.reduce(
    (maximum, value) => (value > maximum ? value : maximum),
    0n
  )
  if (requested === undefined) return suggested
  const override = parseStellarAtomic(requested, 'Base fee', {
    positive: true,
    maximum: STELLAR_INT64_MAX
  })
  if (override < ledgerMinimum) {
    throw new ChainAdapterError(
      'fee_unavailable',
      'Requested Stellar base fee is below the latest ledger minimum'
    )
  }
  return override
}

function timeBounds(
  ledger: HorizonLedgerRecord,
  nowMs: number,
  options: StellarSendOptions | undefined
): TimeBounds {
  const nowSeconds = BigInt(Math.floor(nowMs / 1_000))
  const ledgerSeconds = BigInt(Math.floor(ledgerClosedAtMs(ledger) / 1_000))
  const minTime = options?.minTime ?? '0'
  const maxTime =
    options?.maxTime ??
    ((nowSeconds > ledgerSeconds ? nowSeconds : ledgerSeconds) +
      DEFAULT_TIME_BOUND_SECONDS).toString()
  const min = parseStellarUint64(minTime, 'Minimum time bound')
  const max = parseStellarUint64(maxTime.toString(), 'Maximum time bound')
  if (max === 0n || max <= min || max <= nowSeconds) {
    throw new ChainAdapterError(
      'preview_expired',
      'Stellar time bounds are already expired or not increasing'
    )
  }
  const maxTimeMs = Number(max) * 1_000
  if (!Number.isSafeInteger(maxTimeMs)) {
    throw new ChainAdapterError('invalid_request', 'Maximum time bound is too large')
  }
  return {
    minTime: min.toString(),
    maxTime: max.toString(),
    expiresAtMs: Math.min(nowMs + PREVIEW_TTL_MS, maxTimeMs)
  }
}

function balanceMetadata(
  network: StellarNetworkConfig,
  balance: HorizonBalanceRecord,
  asset: ParsedStellarAsset
): JsonObject {
  const trusted =
    asset.native ||
    (asset.code === 'USDC' &&
      asset.issuer === network.trustedUsdcIssuer)
  return {
    assetType: balance.asset_type,
    ...(asset.issuer ? { issuer: asset.issuer } : {}),
    ...(balance.limit ? { limitAtomic: stellarDecimalToAtomic(balance.limit).toString() } : {}),
    buyingLiabilitiesAtomic: stellarDecimalToAtomic(
      balance.buying_liabilities ?? '0'
    ).toString(),
    sellingLiabilitiesAtomic: stellarDecimalToAtomic(
      balance.selling_liabilities ?? '0'
    ).toString(),
    ...(balance.is_authorized !== undefined
      ? { authorized: balance.is_authorized }
      : {}),
    trustedIssuer: trusted
  }
}

function nextStellarSequence(
  currentSequence: string,
  expectedSequence?: string
): string {
  const current = parseStellarAtomic(currentSequence, 'Account sequence', {
    maximum: STELLAR_INT64_MAX
  })
  if (current >= STELLAR_INT64_MAX) {
    throw new ChainAdapterError(
      'stale_state',
      'Stellar account sequence is exhausted'
    )
  }
  const next = (current + 1n).toString()
  if (expectedSequence !== undefined && expectedSequence !== next) {
    throw new ChainAdapterError(
      'stale_state',
      'Expected Stellar sequence does not match Horizon state'
    )
  }
  return next
}

class BoundStellarAdapter implements StellarAdapter {
  readonly descriptor = STELLAR_DESCRIPTOR
  readonly #context: ChainAdapterContext
  readonly #clients = new Map<string, StellarHorizonClient>()

  constructor(context: ChainAdapterContext) {
    assertChainTransport(context.transport)
    assertChainAccountDeriver(context.deriver)
    this.#context = context
  }

  async derivePublicAccount(
    request: StellarAdapterTypeMap['deriveRequest']
  ): Promise<StellarPublicAccount> {
    getStellarNetwork(request.networkId)
    if (request.addressIndex !== undefined && request.addressIndex !== 0) {
      throw new ChainAdapterError(
        'invalid_request',
        'SEP-0005 does not define a separate Stellar address-index branch',
        {
          chainId: STELLAR_CHAIN_ID,
          networkId: request.networkId,
          operation: 'derivePublicAccount'
        }
      )
    }
    const derivationPath = stellarDerivationPath(request.accountIndex)
    const result = await this.#context.deriver.derivePublicAccount({
      chainId: STELLAR_CHAIN_ID,
      networkId: request.networkId,
      engine: 'wallet-core',
      key: request.key,
      derivationPath,
      coinType: STELLAR_COIN_TYPE,
      options: {
        curve: 'ed25519-slip10',
        standard: 'SEP-0005'
      }
    })
    const decoded = decodeStellarAddress(result.address)
    if (decoded.kind !== 'account') {
      throw new ChainAdapterError(
        'verification_failed',
        'Stellar account derivation must return a G-account'
      )
    }
    if (!result.publicKey || result.publicKey.byteLength !== 32) {
      throw new ChainAdapterError(
        'verification_failed',
        'Stellar account derivation must return a 32-byte Ed25519 public key'
      )
    }
    if (encodeStellarPublicKey(result.publicKey) !== result.address) {
      throw new ChainAdapterError(
        'verification_failed',
        'Derived Stellar public key does not match its StrKey address'
      )
    }
    return {
      chainId: STELLAR_CHAIN_ID,
      networkId: request.networkId,
      accountId: `${STELLAR_CHAIN_ID}:${request.networkId}:${result.address}`,
      address: result.address,
      derivationPath,
      publicKey: Buffer.from(result.publicKey).toString('hex'),
      signingKey: { ...request.key },
      metadata: {
        standard: 'SEP-0005',
        curve: 'ed25519-slip10',
        coinType: STELLAR_COIN_TYPE,
        accountIndex: request.accountIndex
      }
    }
  }

  async validateAddress(
    request: StellarAdapterTypeMap['addressRequest']
  ): Promise<AddressValidation> {
    getStellarNetwork(request.networkId)
    try {
      const decoded = decodeStellarAddress(request.address)
      if (decoded.kind === 'muxed' && request.allowMuxed === false) {
        return {
          valid: false,
          networkId: request.networkId,
          reason: 'Muxed accounts are not accepted for this operation'
        }
      }
      return {
        valid: true,
        normalizedAddress: decoded.address,
        networkId: request.networkId,
        metadata: {
          kind: decoded.kind,
          baseAddress: decoded.baseAddress,
          ...(decoded.muxedId ? { muxedId: decoded.muxedId } : {}),
          networkIndependentEncoding: true
        }
      }
    } catch (error) {
      if (!(error instanceof ChainAdapterError)) throw error
      return {
        valid: false,
        networkId: request.networkId,
        reason: error.message
      }
    }
  }

  async refreshBalances(
    request: StellarAdapterTypeMap['balanceRequest']
  ): Promise<BalanceSnapshot> {
    const network = this.#assertAccount(request.networkId, request.account)
    const decoded = decodeStellarAddress(request.account.address)
    const account = await this.#client(network).loadAccount(decoded.baseAddress)
    const requestedAssets = request.assets?.map(parseStellarAssetId)
    if (!account) {
      const assets = requestedAssets ?? [parseStellarAssetId(STELLAR_NATIVE_ASSET_ID)]
      return {
        chainId: STELLAR_CHAIN_ID,
        networkId: network.id,
        accountId: request.account.accountId,
        observedAt: new Date(this.#context.now()).toISOString(),
        balances: assets.map((asset) => ({
          assetId: asset.id,
          symbol: asset.code,
          decimals: STELLAR_DECIMALS,
          amountAtomic: '0',
          metadata: {
            activated: false,
            trustedIssuer:
              asset.native ||
              (asset.code === 'USDC' &&
                asset.issuer === network.trustedUsdcIssuer)
          }
        }))
      }
    }
    validateHorizonAccount(account, decoded.baseAddress)
    const filters = requestedAssets
      ? new Set(requestedAssets.map((asset) => asset.id))
      : undefined
    const balances: ChainBalance[] = []
    for (const item of account.balances) {
      if (
        item.asset_type !== 'native' &&
        item.asset_type !== 'credit_alphanum4' &&
        item.asset_type !== 'credit_alphanum12'
      ) {
        // Non-native, non-credit entries (e.g. AMM liquidity_pool_shares) are
        // not wallet asset balances and must not fail balance refreshes.
        continue
      }
      const asset = parseStellarAssetId(stellarAssetIdFromHorizon(item))
      if (filters && !filters.has(asset.id)) continue
      balances.push({
        assetId: asset.id,
        symbol: asset.code,
        decimals: STELLAR_DECIMALS,
        amountAtomic: stellarDecimalToAtomic(item.balance).toString(),
        metadata: balanceMetadata(network, item, asset)
      })
    }
    if (requestedAssets) {
      for (const asset of requestedAssets) {
        if (balances.some((balance) => balance.assetId === asset.id)) continue
        balances.push({
          assetId: asset.id,
          symbol: asset.code,
          decimals: STELLAR_DECIMALS,
          amountAtomic: '0',
          metadata: {
            activated: true,
            trustlinePresent: asset.native,
            trustedIssuer:
              asset.native ||
              (asset.code === 'USDC' &&
                asset.issuer === network.trustedUsdcIssuer)
          }
        })
      }
    }
    return {
      chainId: STELLAR_CHAIN_ID,
      networkId: network.id,
      accountId: request.account.accountId,
      observedAt: new Date(this.#context.now()).toISOString(),
      blockReference: account.last_modified_ledger?.toString(),
      balances
    }
  }

  async refreshHistory(
    request: StellarAdapterTypeMap['historyRequest']
  ): Promise<HistorySnapshot> {
    const network = this.#assertAccount(request.networkId, request.account)
    const accountAddress = decodeStellarAddress(request.account.address).baseAddress
    const limit = request.limit ?? DEFAULT_HISTORY_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
      throw new ChainAdapterError('invalid_request', 'Stellar history limit is invalid')
    }
    const exists = await this.#client(network).loadAccount(accountAddress)
    if (!exists) {
      return {
        chainId: STELLAR_CHAIN_ID,
        networkId: network.id,
        accountId: request.account.accountId,
        observedAt: new Date(this.#context.now()).toISOString(),
        items: [],
        complete: true
      }
    }
    validateHorizonAccount(exists, accountAddress)
    const records = await this.#client(network).loadPayments({
      address: accountAddress,
      cursor: request.cursor,
      limit
    })
    const assetFilter = request.assets ? new Set(request.assets) : undefined
    const items = records
      .map((record) => mapHistoryRecord(record, accountAddress))
      .filter((item): item is ChainHistoryItem => Boolean(item))
      .filter((item) => !assetFilter || assetFilter.has(item.assetId))
    return {
      chainId: STELLAR_CHAIN_ID,
      networkId: network.id,
      accountId: request.account.accountId,
      observedAt: new Date(this.#context.now()).toISOString(),
      items,
      nextCursor: records.at(-1)?.paging_token,
      complete: records.length < limit
    }
  }

  async getReceiveAddress(
    request: StellarAdapterTypeMap['receiveRequest']
  ): Promise<ReceiveAddress> {
    this.#assertAccount(request.networkId, request.account)
    if (request.addressIndex !== undefined && request.addressIndex !== 0) {
      throw new ChainAdapterError(
        'invalid_request',
        'Stellar receive accounts do not use an address index'
      )
    }
    const decoded = decodeStellarAddress(request.account.address)
    const muxedId = request.options?.muxedId
    const address = muxedId !== undefined
      ? encodeStellarMuxedAddress(decoded.baseAddress, muxedId)
      : decoded.address
    const memoType = request.options?.memoType ?? 'none'
    const memoValue = request.options?.memoValue
    createStellarMemo({ type: memoType, value: memoValue })
    return {
      chainId: STELLAR_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      address,
      derivationPath: request.account.derivationPath,
      memo: memoType === 'none' ? undefined : memoValue,
      metadata: {
        kind: decodeStellarAddress(address).kind,
        baseAddress: decoded.baseAddress,
        memoType,
        ...(muxedId !== undefined ? { muxedId } : {})
      }
    }
  }

  async previewSend(
    request: StellarAdapterTypeMap['sendRequest']
  ): Promise<PreparedTransaction<StellarPreparedData>> {
    return await this.#previewPayment({
      networkId: request.networkId,
      source: request.account,
      destination: request.to,
      assetId: request.assetId,
      amountAtomic: request.amountAtomic,
      memo: requestedMemo(request.memo, request.options),
      options: request.options,
      operation: 'send'
    })
  }

  async previewSweep(
    request: StellarAdapterTypeMap['sweepRequest']
  ): Promise<PreparedTransaction<StellarPreparedData>> {
    this.#assertAccount(request.networkId, request.destinationAccount)
    const accountIndex = request.options?.accountIndex ?? 0
    if (!Number.isSafeInteger(accountIndex)) {
      throw new ChainAdapterError('invalid_request', 'Sweep account index is invalid')
    }
    const source = await this.derivePublicAccount({
      networkId: request.networkId,
      key: request.sourceKey,
      accountIndex,
      addressIndex: 0
    })
    return await this.#previewPayment({
      networkId: request.networkId,
      source,
      destination: request.destinationAccount.address,
      assetId: request.assetId,
      memo: requestedMemo(request.memo, request.options),
      options: request.options,
      operation: 'sweep'
    })
  }

  async previewTrustline(
    request: StellarTrustlineRequest
  ): Promise<PreparedTransaction<StellarPreparedData>> {
    const network = this.#assertAccount(request.networkId, request.account)
    const asset = parseStellarAssetId(request.assetId)
    assertTrustedStellarAsset(network, asset)
    if (asset.native) {
      throw new ChainAdapterError('invalid_request', 'Native XLM has no trustline')
    }
    const sourceAddress = decodeStellarAddress(request.account.address)
    if (sourceAddress.baseAddress === asset.issuer) {
      throw new ChainAdapterError(
        'invalid_request',
        'A Stellar asset issuer cannot create a trustline to itself'
      )
    }
    const [source, feeStats, ledger, usdcMetadata] = await Promise.all([
      this.#client(network).loadAccount(sourceAddress.baseAddress),
      this.#client(network).loadFeeStats(),
      this.#client(network).loadLatestLedger(),
      asset.code === 'USDC'
        ? this.#client(network).loadAsset(asset.code, asset.issuer!)
        : Promise.resolve(null)
    ])
    if (!source) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Stellar source account is not activated'
      )
    }
    validateHorizonAccount(source, sourceAddress.baseAddress)
    assertFreshLedger(ledger, this.#context.now())
    validateUsdcMetadata(asset, usdcMetadata ?? undefined)
    const baseReserveAtomic = horizonInteger(
      ledger.base_reserve_in_stroops,
      'base reserve'
    )
    const ledgerFee = horizonInteger(ledger.base_fee_in_stroops, 'base fee')
    const reserve = calculateStellarReserve(source, baseReserveAtomic)
    const baseFee = baseFeeFromStats(feeStats, ledgerFee, request.options?.baseFeeAtomic)
    const nextSequence = nextStellarSequence(
      source.sequence,
      request.options?.expectedSequence
    )
    const limitAtomic = request.limitAtomic ?? MAX_TRUSTLINE_LIMIT
    const limit = parseStellarAtomic(limitAtomic, 'Trustline limit', {
      maximum: STELLAR_INT64_MAX
    })
    const existing = findBalance(source, asset)
    if (!existing && limit === 0n) {
      throw new ChainAdapterError('invalid_request', 'Trustline does not exist')
    }
    if (existing) {
      const balance = stellarDecimalToAtomic(existing.balance)
      const buying = stellarDecimalToAtomic(existing.buying_liabilities ?? '0')
      const selling = stellarDecimalToAtomic(existing.selling_liabilities ?? '0')
      const minimumLimit = balance + buying
      if (minimumLimit > STELLAR_INT64_MAX) {
        throw new ChainAdapterError(
          'verification_failed',
          'Horizon returned impossible trustline liabilities'
        )
      }
      if (limit < minimumLimit) {
        throw new ChainAdapterError(
          'invalid_amount',
          'Trustline limit cannot be below its balance plus buying liabilities'
        )
      }
      if (limit === 0n && selling !== 0n) {
        throw new ChainAdapterError(
          'invalid_request',
          'Trustline cannot be removed while balance or liabilities remain'
        )
      }
    }
    const requiredReserve = existing || limit === 0n ? 0n : baseReserveAtomic
    const requiredXlm = addStellarAmounts(baseFee, requiredReserve)
    if (reserve.spendableNativeAtomic < requiredXlm) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Insufficient spendable XLM for the trustline fee and reserve'
      )
    }
    const bounds = timeBounds(ledger, this.#context.now(), request.options)
    const built = buildStellarTransaction({
      network,
      sourceAddress: request.account.address,
      currentSequence: source.sequence,
      baseFeeAtomic: baseFee.toString(),
      minTime: bounds.minTime,
      maxTime: bounds.maxTime,
      operations: [
        createStellarChangeTrustOperation({
          asset,
          limitAtomic: limit.toString()
        })
      ]
    })
    return this.#prepared({
      network,
      sourceAccount: request.account,
      operation: 'send',
      intent: {
        from: request.account.address,
        to: asset.issuer!,
        assetId: asset.id,
        amountAtomic: '0',
        fee: {
          assetId: STELLAR_NATIVE_ASSET_ID,
          amountAtomic: built.totalFeeAtomic,
          maximum: true
        },
        warnings: existing
          ? []
          : [
              `Creating this trustline reserves ${baseReserveAtomic.toString()} stroops until it is removed.`
            ]
      },
      built,
      expiresAtMs: bounds.expiresAtMs,
      chainData: {
        kind: 'change-trust',
        unsignedEnvelopeXdr: built.unsignedEnvelopeXdr,
        transactionHash: built.transactionHash,
        sourceAddress: request.account.address,
        sourceBaseAddress: sourceAddress.baseAddress,
        ...(asset.issuer
          ? {
              destinationAddress: asset.issuer,
              destinationBaseAddress: asset.issuer
            }
          : {}),
        sequence: nextSequence,
        baseFeeAtomic: baseFee.toString(),
        totalFeeAtomic: built.totalFeeAtomic,
        operationCount: built.operationCount,
        ledgerSequence: ledger.sequence.toString(),
        ledgerCloseTime: ledger.closed_at,
        minTime: bounds.minTime,
        maxTime: bounds.maxTime,
        minimumBalanceAtomic: reserve.minimumBalanceAtomic.toString(),
        reserveUnits: reserve.reserveUnits.toString(),
        assetCode: asset.code,
        ...(asset.issuer ? { assetIssuer: asset.issuer } : {}),
        memoType: 'none',
        limitAtomic: limit.toString()
      }
    })
  }

  async previewFeeBump(
    request: StellarFeeBumpRequest
  ): Promise<PreparedTransaction<StellarPreparedData>> {
    const network = this.#assertAccount(request.networkId, request.feeSource)
    const feeSource = decodeStellarAddress(request.feeSource.address)
    const [source, ledger] = await Promise.all([
      this.#client(network).loadAccount(feeSource.baseAddress),
      this.#client(network).loadLatestLedger()
    ])
    if (!source) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Fee source account is not activated'
      )
    }
    validateHorizonAccount(source, feeSource.baseAddress)
    assertFreshLedger(ledger, this.#context.now())
    const baseReserve = horizonInteger(
      ledger.base_reserve_in_stroops,
      'base reserve'
    )
    const ledgerFee = horizonInteger(ledger.base_fee_in_stroops, 'base fee')
    const requestedBaseFee = parseStellarAtomic(
      request.baseFeeAtomic,
      'Fee-bump base fee',
      { positive: true, maximum: STELLAR_INT64_MAX }
    )
    if (requestedBaseFee < ledgerFee) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'Fee-bump bid is below the latest ledger minimum'
      )
    }
    const reserve = calculateStellarReserve(source, baseReserve)
    const built = buildStellarFeeBump({
      network,
      feeSource: request.feeSource.address,
      innerEnvelopeXdr: request.innerEnvelopeXdr,
      baseFeeAtomic: request.baseFeeAtomic,
      replacement: request.replacement ?? false
    })
    if (reserve.spendableNativeAtomic < BigInt(built.totalFeeAtomic)) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Fee source lacks spendable XLM for the fee bump'
      )
    }
    const nowMs = this.#context.now()
    let expiresAtMs = nowMs + PREVIEW_TTL_MS
    if ('innerTransaction' in built.transaction) {
      const innerMaxTime = built.transaction.innerTransaction.timeBounds?.maxTime
      if (innerMaxTime && innerMaxTime !== '0') {
        const innerMaxTimeMs = Number(BigInt(innerMaxTime)) * 1_000
        if (!Number.isSafeInteger(innerMaxTimeMs) || innerMaxTimeMs <= nowMs) {
          throw new ChainAdapterError(
            'preview_expired',
            'Inner Stellar transaction time bounds have expired'
          )
        }
        expiresAtMs = Math.min(expiresAtMs, innerMaxTimeMs)
      }
    }
    return this.#prepared({
      network,
      sourceAccount: request.feeSource,
      operation: 'send',
      intent: {
        from: request.feeSource.address,
        to: request.feeSource.address,
        assetId: STELLAR_NATIVE_ASSET_ID,
        amountAtomic: '0',
        fee: {
          assetId: STELLAR_NATIVE_ASSET_ID,
          amountAtomic: built.totalFeeAtomic,
          maximum: true
        },
        warnings: request.replacement
          ? ['This fee bump replaces a transaction sharing the inner sequence.']
          : []
      },
      built,
      expiresAtMs,
      chainData: {
        kind: 'fee-bump',
        unsignedEnvelopeXdr: built.unsignedEnvelopeXdr,
        transactionHash: built.transactionHash,
        sourceAddress: request.feeSource.address,
        sourceBaseAddress: feeSource.baseAddress,
        baseFeeAtomic: request.baseFeeAtomic,
        totalFeeAtomic: built.totalFeeAtomic,
        operationCount: built.operationCount,
        ledgerSequence: ledger.sequence.toString(),
        ledgerCloseTime: ledger.closed_at,
        minimumBalanceAtomic: reserve.minimumBalanceAtomic.toString(),
        reserveUnits: reserve.reserveUnits.toString(),
        memoType: 'none'
      }
    })
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<StellarPreparedData>
  ): Promise<BroadcastResult> {
    const network = getStellarNetwork(transaction.prepared.networkId)
    if (transaction.prepared.chainId !== STELLAR_CHAIN_ID) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'Prepared transaction is not a Stellar transaction'
      )
    }
    const envelope = verifyStellarSignedEnvelope({
      network,
      encodedEnvelope: transaction.signed.encoded,
      expectedSignatureBase: transaction.prepared.signing.payload,
      expectedHash: transaction.prepared.chainData.transactionHash,
      expectedSigner: transaction.prepared.chainData.sourceAddress,
      expectedFeeBump: transaction.prepared.chainData.kind === 'fee-bump'
    })
    if (
      transaction.signed.transactionId !== undefined &&
      transaction.signed.transactionId !== envelope.transactionHash
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signer-reported Stellar transaction ID is incorrect'
      )
    }
    const result = await this.#client(network).submitTransaction(envelope.envelopeXdr)
    if (
      typeof result.hash !== 'string' ||
      result.hash.toLowerCase() !== envelope.transactionHash ||
      result.successful === false
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Horizon did not confirm the locally derived transaction hash'
      )
    }
    return {
      transactionId: envelope.transactionHash,
      acceptedAt: new Date(this.#context.now()).toISOString(),
      endpointClass: 'broadcast',
      metadata: {
        ...(result.ledger !== undefined ? { ledger: result.ledger } : {}),
        feeBump: envelope.feeBump
      }
    }
  }

  dispose(): void {
    this.#clients.clear()
  }

  async #previewPayment(input: {
    networkId: string
    source: StellarPublicAccount
    destination: string
    assetId: string
    amountAtomic?: string
    memo: StellarMemoInput
    options?: StellarSendOptions
    operation: 'send' | 'sweep'
  }): Promise<PreparedTransaction<StellarPreparedData>> {
    const network = this.#assertAccount(input.networkId, input.source)
    const sourceAddress = decodeStellarAddress(input.source.address)
    const destinationAddress = decodeStellarAddress(input.destination)
    const asset = parseStellarAssetId(input.assetId)
    assertTrustedStellarAsset(network, asset)
    const client = this.#client(network)
    const sameAccount =
      destinationAddress.baseAddress === sourceAddress.baseAddress
    const [source, remoteDestination, feeStats, ledger, usdcMetadata] =
      await Promise.all([
        client.loadAccount(sourceAddress.baseAddress),
        sameAccount
          ? Promise.resolve(undefined)
          : client.loadAccount(destinationAddress.baseAddress),
        client.loadFeeStats(),
        client.loadLatestLedger(),
        asset.code === 'USDC'
          ? client.loadAsset(asset.code, asset.issuer!)
          : Promise.resolve(null)
      ])
    if (!source) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Stellar source account is not activated'
      )
    }
    validateHorizonAccount(source, sourceAddress.baseAddress)
    const destination =
      sameAccount ? source : (remoteDestination ?? null)
    if (destination) {
      validateHorizonAccount(destination, destinationAddress.baseAddress)
    }
    assertFreshLedger(ledger, this.#context.now())
    validateUsdcMetadata(asset, usdcMetadata ?? undefined)
    const baseReserveAtomic = horizonInteger(
      ledger.base_reserve_in_stroops,
      'base reserve'
    )
    const ledgerBaseFeeAtomic = horizonInteger(
      ledger.base_fee_in_stroops,
      'base fee'
    )
    const reserve = calculateStellarReserve(source, baseReserveAtomic)
    const baseFee = baseFeeFromStats(
      feeStats,
      ledgerBaseFeeAtomic,
      input.options?.baseFeeAtomic
    )
    const nextSequence = nextStellarSequence(
      source.sequence,
      input.options?.expectedSequence
    )
    const feeAtomic = baseFee
    let amount: bigint
    if (input.operation === 'sweep') {
      if (asset.native) {
        amount =
          reserve.spendableNativeAtomic > feeAtomic
            ? reserve.spendableNativeAtomic - feeAtomic
            : 0n
      } else {
        const sourceTrustline = findBalance(source, asset)
        amount = sourceTrustline ? trustlineSpendable(sourceTrustline) : 0n
      }
      if (amount <= 0n) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'No Stellar balance remains after fees, reserves, and liabilities'
        )
      }
    } else {
      amount = parseStellarAtomic(input.amountAtomic ?? '', 'Payment amount', {
        positive: true,
        maximum: STELLAR_INT64_MAX
      })
    }

    const createAccount = destination === null
    if (createAccount) {
      if (!asset.native || destinationAddress.kind !== 'account') {
        throw new ChainAdapterError(
          'invalid_address',
          'Unfunded destinations require a native XLM CreateAccount operation'
        )
      }
      const destinationMinimum = baseReserveAtomic * 2n
      if (amount < destinationMinimum) {
        throw new ChainAdapterError(
          'invalid_amount',
          `New Stellar accounts require at least ${destinationMinimum.toString()} stroops`
        )
      }
    }
    if (asset.native) {
      if (addStellarAmounts(amount, feeAtomic) > reserve.spendableNativeAtomic) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'Payment would violate the Stellar minimum balance or fee reserve'
        )
      }
    } else {
      const sourceTrustline = findBalance(source, asset)
      if (!sourceTrustline || sourceAddress.baseAddress === asset.issuer) {
        if (sourceAddress.baseAddress !== asset.issuer) {
          throw new ChainAdapterError(
            'insufficient_balance',
            'Source account has no trustline for this issued asset'
          )
        }
      } else if (
        sourceTrustline.is_authorized !== true ||
        trustlineSpendable(sourceTrustline) < amount
      ) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'Issued-asset balance is unavailable or not authorized'
        )
      }
      if (reserve.spendableNativeAtomic < feeAtomic) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'Insufficient spendable XLM for the issued-asset transaction fee'
        )
      }
      if (destinationAddress.baseAddress !== asset.issuer) {
        const destinationTrustline = destination
          ? findBalance(destination, asset)
          : undefined
        if (!destinationTrustline || destinationTrustline.is_authorized !== true) {
          throw new ChainAdapterError(
            'invalid_address',
            'Destination lacks an authorized trustline for this issued asset'
          )
        }
        const limit = stellarDecimalToAtomic(
          destinationTrustline.limit ?? '0',
          'Destination trustline limit'
        )
        const held = stellarDecimalToAtomic(destinationTrustline.balance)
        const buying = stellarDecimalToAtomic(
          destinationTrustline.buying_liabilities ?? '0'
        )
        if (limit < held + buying || limit - held - buying < amount) {
          throw new ChainAdapterError(
            'insufficient_balance',
            'Destination trustline does not have enough capacity'
          )
        }
      }
    }

    const warnings: string[] = []
    if (
      destinationAddress.kind === 'account' &&
      (input.memo.type === 'none' || input.memo.value === '') &&
      memoRequired(destination)
    ) {
      warnings.push(
        'Destination declares a required memo under SEP-0029; verify routing before sending.'
      )
    }
    if (
      destinationAddress.kind === 'muxed' &&
      input.memo.type !== 'none' &&
      input.memo.value !== ''
    ) {
      warnings.push(
        'Destination already contains a muxed-account ID; confirm that an additional memo is expected.'
      )
    }
    if (!asset.native && asset.code !== 'USDC') {
      warnings.push('Issued-asset identity includes both its code and issuer account.')
    }

    const bounds = timeBounds(ledger, this.#context.now(), input.options)
    const built = buildStellarTransaction({
      network,
      sourceAddress: input.source.address,
      currentSequence: source.sequence,
      baseFeeAtomic: baseFee.toString(),
      minTime: bounds.minTime,
      maxTime: bounds.maxTime,
      memo: input.memo,
      operations: [
        createStellarPaymentOperation({
          destination: destinationAddress.address,
          asset,
          amountAtomic: amount.toString(),
          createAccount
        })
      ]
    })
    return this.#prepared({
      network,
      sourceAccount: input.source,
      operation: input.operation,
      intent: {
        from: input.source.address,
        to: destinationAddress.address,
        assetId: asset.id,
        amountAtomic: amount.toString(),
        ...(input.memo.type !== 'none' ? { memo: input.memo.value } : {}),
        fee: {
          assetId: STELLAR_NATIVE_ASSET_ID,
          amountAtomic: built.totalFeeAtomic,
          maximum: true
        },
        warnings
      },
      built,
      expiresAtMs: bounds.expiresAtMs,
      chainData: {
        kind: createAccount ? 'create-account' : 'payment',
        unsignedEnvelopeXdr: built.unsignedEnvelopeXdr,
        transactionHash: built.transactionHash,
        sourceAddress: input.source.address,
        sourceBaseAddress: sourceAddress.baseAddress,
        destinationAddress: destinationAddress.address,
        destinationBaseAddress: destinationAddress.baseAddress,
        sequence: nextSequence,
        baseFeeAtomic: baseFee.toString(),
        totalFeeAtomic: built.totalFeeAtomic,
        operationCount: built.operationCount,
        ledgerSequence: ledger.sequence.toString(),
        ledgerCloseTime: ledger.closed_at,
        minTime: bounds.minTime,
        maxTime: bounds.maxTime,
        minimumBalanceAtomic: reserve.minimumBalanceAtomic.toString(),
        reserveUnits: reserve.reserveUnits.toString(),
        assetCode: asset.code,
        ...(asset.issuer ? { assetIssuer: asset.issuer } : {}),
        memoType: input.memo.type,
        ...(input.memo.value !== undefined
          ? { memoValue: input.memo.value }
          : {})
      }
    })
  }

  #prepared(input: {
    network: StellarNetworkConfig
    sourceAccount: StellarPublicAccount
    operation: 'send' | 'sweep'
    intent: Parameters<typeof createPreparedTransaction<StellarPreparedData>>[0]['intent']
    built: ReturnType<typeof buildStellarTransaction>
    expiresAtMs: number
    chainData: StellarPreparedData
  }): PreparedTransaction<StellarPreparedData> {
    const createdAtMs = this.#context.now()
    return createPreparedTransaction({
      chainId: STELLAR_CHAIN_ID,
      networkId: input.network.id,
      operation: input.operation,
      createdAtMs,
      expiresAtMs: input.expiresAtMs,
      intent: input.intent,
      signing: {
        engine: 'chain-native',
        format: 'stellar-transaction-signature-base/v1',
        signedFormat: 'stellar-transaction-envelope-xdr/v1',
        key: { ...input.sourceAccount.signingKey },
        payload: input.built.signatureBase
      },
      chainData: input.chainData
    })
  }

  #assertAccount(
    networkId: string,
    account: StellarPublicAccount
  ): StellarNetworkConfig {
    const network = getStellarNetwork(networkId)
    if (
      account.chainId !== STELLAR_CHAIN_ID ||
      account.networkId !== networkId ||
      !account.accountId ||
      !account.signingKey?.id
    ) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'Stellar public account does not belong to the requested network'
      )
    }
    decodeStellarAddress(account.address)
    return network
  }

  #client(network: StellarNetworkConfig): StellarHorizonClient {
    let client = this.#clients.get(network.id)
    if (!client) {
      client = new StellarHorizonClient(this.#context.transport, network)
      this.#clients.set(network.id, client)
    }
    return client
  }
}

Object.freeze(BoundStellarAdapter.prototype)

export function createStellarAdapter(context: ChainAdapterContext): StellarAdapter {
  return new BoundStellarAdapter(context)
}
