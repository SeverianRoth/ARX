import { deriveAddress } from 'ripple-keypairs'

import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainBalance,
  ChainHistoryItem,
  HistorySnapshot,
  JsonObject,
  JsonValue,
  ReceiveAddress,
  SigningKeyReference
} from '../foundation/adapter'
import type { ChainAdapterContext } from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import { createPreparedTransaction } from '../foundation/preparedTransaction'
import type {
  PreparedTransaction,
  VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import {
  canonicalizeIssuedAtomic,
  createIssuedAsset,
  issuedAssetId,
  issuedAtomicToDecimal,
  issuedDecimalToAtomic,
  normalizeIssuedCurrency,
  parseAssetId,
  parseUnsignedAtomic
} from './amounts'
import {
  decodeXrpAddress,
  encodeXrpXAddress,
  parseDestinationTag,
  resolvePaymentDestination
} from './address'
import {
  decodeXrpTransaction,
  encodeXrpSigningPayload,
  encodeXrpTransaction,
  verifyXrpSignedBlob,
  xrpTransactionId
} from './codec'
import { isXrpRpcError, XrpJsonRpcClient } from './rpc'
import {
  XRP_CHAIN_ID,
  XRP_COIN_TYPE,
  XRP_DROPS_DECIMALS,
  XRP_ISSUED_ATOMIC_DECIMALS,
  XRP_NATIVE_ASSET_ID,
  xrpDerivationPath,
  type XrpAddressRequest,
  type XrpBalanceRequest,
  type XrpChainAdapter,
  type XrpDeriveRequest,
  type XrpHistoryRequest,
  type XrpIssuedAsset,
  type XrpNetworkConfig,
  type XrpNetworkId,
  type XrpPreparedData,
  type XrpPublicAccount,
  type XrpReceiveRequest,
  type XrpSendRequest,
  type XrpSweepRequest,
  type XrpTransactionConfirmation,
  type XrpTrustSetRequest
} from './types'
import { XRP_NETWORKS } from './types'

const UINT32_MAX = 0xffff_ffff
const TF_FULLY_CANONICAL_SIG = 0x8000_0000
const TF_SET_NO_RIPPLE = 0x0002_0000
const TF_CLEAR_NO_RIPPLE = 0x0004_0000
const TF_PARTIAL_PAYMENT = 0x0002_0000
const LSF_REQUIRE_DEST_TAG = 0x0002_0000
const LSF_REQUIRE_AUTH = 0x0004_0000
const LSF_GLOBAL_FREEZE = 0x0040_0000
const LSF_DEFAULT_RIPPLE = 0x0080_0000
const TRANSFER_RATE_BASE = 1_000_000_000n
const TRANSFER_RATE_MAX = 2_000_000_000n
const PREVIEW_TTL_MS = 60_000
const MAX_HISTORY_LIMIT = 200
const MAX_TRUST_LINE_PAGES = 25
const MAX_QUEUE_TRANSACTIONS = 10

function transactionMemos(memo: string | undefined): JsonValue | undefined {
  return memo === undefined
    ? undefined
    : [
        {
          Memo: {
            MemoData: Buffer.from(memo, 'utf8').toString('hex').toUpperCase()
          }
        }
      ]
}

type MutableObject = Record<string, JsonValue | undefined>

interface AccountState {
  funded: boolean
  address: string
  balanceDrops: bigint
  ownerCount: number
  sequence: number
  flags: number
  requireDestinationTag: boolean
  requireAuthorization: boolean
  globalFreeze: boolean
  defaultRipple: boolean
  transferRate: bigint
  ledgerIndex: number
}

interface QueueTransaction {
  sequence: number
  authChange: boolean
  feeDrops?: bigint
  feeLevel?: bigint
  maxSpendDrops?: bigint
  lastLedgerSequence?: number
}

interface QueueState {
  accountSequence: number
  currentBalanceDrops: bigint
  currentOwnerCount: number
  transactionCount: number
  highestSequence?: number
  maxSpendDropsTotal: bigint
  authChangeQueued: boolean
  transactions: readonly QueueTransaction[]
}

interface LedgerState {
  sequence: number
  hash: string
  reserveBaseDrops: bigint
  reserveIncrementDrops: bigint
  completeLedgers: string
}

interface FeeState {
  baseFeeDrops: bigint
  minimumFeeDrops: bigint
  openLedgerFeeDrops: bigint
  currentLedgerIndex: number
  minimumLevel: bigint
  openLedgerLevel: bigint
  referenceLevel: bigint
}

interface TrustLine {
  issuer: string
  currency: string
  balanceAtomic: bigint
  limitAtomic: bigint
  peerAuthorized: boolean
  frozen: boolean
  frozenByPeer: boolean
  noRipple: boolean
  qualityIn: number
  qualityOut: number
}

interface PlanningState {
  account: AccountState
  queue: QueueState
  ledger: LedgerState
  fee: FeeState
  selectedFeeDrops: bigint
  sequence: number
  firstLedgerSequence: number
  lastLedgerSequence: number
  reserveRequirementDrops: bigint
  spendableDrops: bigint
}

interface IssuedPaymentPlan {
  amountAtomic: bigint
  sendMaxAtomic?: bigint
  warnings: readonly string[]
}

function objectValue(value: JsonValue | undefined, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ChainAdapterError('verification_failed', `${label} is malformed`)
  }
  return value as JsonObject
}

function arrayValue(value: JsonValue | undefined, label: string): readonly JsonValue[] {
  if (!Array.isArray(value)) {
    throw new ChainAdapterError('verification_failed', `${label} is malformed`)
  }
  return value
}

function stringValue(value: JsonValue | undefined, label: string): string {
  if (typeof value !== 'string') {
    throw new ChainAdapterError('verification_failed', `${label} is malformed`)
  }
  return value
}

function optionalString(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function optionalBoolean(value: JsonValue | undefined): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function uint32Value(value: JsonValue | undefined, label: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value)
        ? Number(value)
        : Number.NaN
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > UINT32_MAX) {
    throw new ChainAdapterError('verification_failed', `${label} is not a UInt32`)
  }
  return parsed
}

function optionalUint32(value: JsonValue | undefined): number | undefined {
  if (value === undefined) return undefined
  return uint32Value(value, 'Optional UInt32')
}

function integerString(value: JsonValue | undefined, label: string): bigint {
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    !/^(0|[1-9][0-9]*)$/u.test(String(value))
  ) {
    throw new ChainAdapterError('verification_failed', `${label} is not an integer`)
  }
  return BigInt(String(value))
}

function optionalAtomicOption(
  options: JsonObject | undefined,
  key: string,
  label: string
): bigint | undefined {
  const value = options?.[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ChainAdapterError(
      'invalid_request',
      `${label} must be a base-unit integer string`
    )
  }
  return parseUnsignedAtomic(value, label)
}

function isoTime(now: number): string {
  return new Date(now).toISOString()
}

function maxBigInt(...values: readonly bigint[]): bigint {
  return values.reduce((largest, value) => (value > largest ? value : largest))
}

function ceilDivide(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new ChainAdapterError('verification_failed', 'The fee reference level is invalid')
  }
  return (numerator + denominator - 1n) / denominator
}

function assertAccountNetwork(
  account: XrpPublicAccount,
  networkId: XrpNetworkId
): void {
  if (account.chainId !== XRP_CHAIN_ID || account.networkId !== networkId) {
    throw new ChainAdapterError(
      'chain_mismatch',
      'The XRP account belongs to a different chain or network',
      { chainId: XRP_CHAIN_ID, networkId }
    )
  }
  const decoded = decodeXrpAddress(account.address, XRP_NETWORKS[networkId])
  if (decoded.format !== 'classic') {
    throw new ChainAdapterError(
      'invalid_address',
      'XRP signing accounts must use a classic address'
    )
  }
}

function networkFor(
  networkId: string,
  networks: Readonly<Record<XrpNetworkId, XrpNetworkConfig>>
): XrpNetworkConfig {
  if (!(networkId in networks)) {
    throw new ChainAdapterError('unsupported', `Unsupported XRP network ${networkId}`, {
      chainId: XRP_CHAIN_ID,
      networkId
    })
  }
  return networks[networkId as XrpNetworkId]
}

function derivationIndex(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 0x8000_0000) {
    throw new ChainAdapterError(
      'invalid_request',
      `${label} must be an unhardened BIP-32 index`
    )
  }
  return value
}

function publicKeyHex(bytes: Uint8Array | undefined): string {
  if (!bytes || bytes.byteLength !== 33) {
    throw new ChainAdapterError(
      'verification_failed',
      'XRP derivation requires a compressed secp256k1 public key'
    )
  }
  const hex = Buffer.from(bytes).toString('hex').toUpperCase()
  if (!/^(?:02|03)[A-F0-9]{64}$/u.test(hex)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The XRP deriver returned an invalid secp256k1 public key'
    )
  }
  return hex
}

function markerCursor(marker: JsonValue | undefined): string | undefined {
  if (marker === undefined) return undefined
  return Buffer.from(JSON.stringify(marker), 'utf8').toString('base64url')
}

function parseCursor(cursor: string | undefined): JsonValue | undefined {
  if (cursor === undefined) return undefined
  if (cursor.length === 0 || cursor.length > 8_192 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) {
    throw new ChainAdapterError('invalid_request', 'The XRP history cursor is invalid')
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as JsonValue
    if (typeof parsed !== 'object' || parsed === null) throw new Error('marker')
    return parsed
  } catch (error) {
    throw new ChainAdapterError('invalid_request', 'The XRP history cursor is invalid', {
      cause: error
    })
  }
}

function cleanTransactionJson(transaction: JsonObject): JsonObject {
  const clean: MutableObject = { ...transaction }
  for (const key of ['hash', 'ledger_index', 'date', 'ctid', 'inLedger']) {
    delete clean[key]
  }
  if (clean.DeliverMax !== undefined) {
    if (clean.Amount !== undefined) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP Payment contains both Amount and DeliverMax'
      )
    }
    clean.Amount = clean.DeliverMax
    delete clean.DeliverMax
  }
  return clean as JsonObject
}

function transactionResult(meta: JsonObject): string {
  const result = meta.TransactionResult
  if (typeof result !== 'string' || !/^[a-z]{3}[A-Z0-9_]+$/u.test(result)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Validated XRP transaction metadata lacks a result code'
    )
  }
  return result
}

function completeLedgersCover(expression: string, first: number, last: number): boolean {
  if (first > last) return false
  const ranges = expression.split(',').flatMap((part) => {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(part.trim())
    if (!match) return []
    const start = Number(match[1])
    const end = Number(match[2] ?? match[1])
    return Number.isSafeInteger(start) && Number.isSafeInteger(end)
      ? [{ start, end }]
      : []
  })
  let cursor = first
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (range.end < cursor) continue
    if (range.start > cursor) return false
    cursor = range.end + 1
    if (cursor > last) return true
  }
  return false
}

function reserveRequirement(account: AccountState, ledger: LedgerState): bigint {
  return reserveForOwnerCount(account.ownerCount, ledger)
}

function reserveForOwnerCount(ownerCount: number, ledger: LedgerState): bigint {
  return ledger.reserveBaseDrops +
    BigInt(ownerCount) * ledger.reserveIncrementDrops
}

function trustLineConsumesReserve(
  line: TrustLine,
  account: AccountState
): boolean {
  const defaultNoRipple = !account.defaultRipple
  return (
    line.balanceAtomic > 0n ||
    line.limitAtomic > 0n ||
    line.frozen ||
    line.noRipple !== defaultNoRipple ||
    (line.qualityIn !== 0 && line.qualityIn !== 1_000_000_000) ||
    (line.qualityOut !== 0 && line.qualityOut !== 1_000_000_000)
  )
}

function jsonTransaction(value: MutableObject): JsonObject {
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, JsonValue] => entry[1] !== undefined)
  )
}

export class XrpAdapter implements XrpChainAdapter {
  readonly descriptor
  readonly #context: ChainAdapterContext
  readonly #networks: Readonly<Record<XrpNetworkId, XrpNetworkConfig>>
  readonly #keys = new Map<string, SigningKeyReference>()

  constructor(options: {
    context: ChainAdapterContext
    descriptor: XrpChainAdapter['descriptor']
    networks?: Readonly<Record<XrpNetworkId, XrpNetworkConfig>>
  }) {
    this.#context = options.context
    this.descriptor = options.descriptor
    this.#networks = options.networks ?? XRP_NETWORKS
  }

  async derivePublicAccount(request: XrpDeriveRequest): Promise<XrpPublicAccount> {
    const network = networkFor(request.networkId, this.#networks)
    const accountIndex = derivationIndex(request.accountIndex, 'Account index')
    const addressIndex = derivationIndex(request.addressIndex ?? 0, 'Address index')
    const derivationPath = xrpDerivationPath(
      network.id,
      accountIndex,
      addressIndex
    )
    const derived = await this.#context.deriver.derivePublicAccount({
      chainId: XRP_CHAIN_ID,
      networkId: network.id,
      engine: 'wallet-core',
      key: request.key,
      derivationPath,
      coinType: XRP_COIN_TYPE,
      options: request.options
    })
    const decoded = decodeXrpAddress(derived.address, network)
    if (decoded.format !== 'classic') {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP account deriver returned an X-address instead of a classic address'
      )
    }
    const publicKey = publicKeyHex(derived.publicKey)
    if (deriveAddress(publicKey) !== decoded.classicAddress) {
      throw new ChainAdapterError(
        'verification_failed',
        'The derived XRP address does not match its public key'
      )
    }
    const accountId = `${XRP_CHAIN_ID}:${network.id}:${decoded.classicAddress}`
    this.#keys.set(accountId, { ...request.key })
    return {
      chainId: XRP_CHAIN_ID,
      networkId: network.id,
      accountId,
      address: decoded.classicAddress,
      derivationPath,
      publicKey,
      metadata: {
        accountIndex,
        addressIndex,
        coinType: XRP_COIN_TYPE
      }
    }
  }

  async validateAddress(request: XrpAddressRequest): Promise<AddressValidation> {
    const network = networkFor(request.networkId, this.#networks)
    try {
      const decoded = decodeXrpAddress(request.address, network)
      return {
        valid: true,
        normalizedAddress: decoded.input,
        networkId: network.id,
        metadata: {
          format: decoded.format,
          classicAddress: decoded.classicAddress,
          destinationTag: decoded.tag ?? null,
          tagPresent: decoded.tag !== undefined,
          test: decoded.test ?? network.test
        }
      }
    } catch (error) {
      const reason =
        error instanceof ChainAdapterError ? error.message : 'The XRP address is invalid'
      return { valid: false, networkId: network.id, reason }
    }
  }

  async refreshBalances(request: XrpBalanceRequest): Promise<BalanceSnapshot> {
    const network = networkFor(request.networkId, this.#networks)
    assertAccountNetwork(request.account, network.id)
    const client = new XrpJsonRpcClient(this.#context.transport, network)
    const ledger = await this.#loadLedger(client)
    const account = await this.#loadAccount(
      client,
      request.account.address,
      true,
      ledger
    )
    const balances: ChainBalance[] = []
    const requested = request.assets ? new Set(request.assets) : undefined
    if (!requested || requested.has(XRP_NATIVE_ASSET_ID)) {
      const required = account.funded ? reserveRequirement(account, ledger) : 0n
      balances.push({
        assetId: XRP_NATIVE_ASSET_ID,
        symbol: 'XRP',
        decimals: XRP_DROPS_DECIMALS,
        amountAtomic: account.balanceDrops.toString(),
        metadata: {
          funded: account.funded,
          reserveBaseDrops: ledger.reserveBaseDrops.toString(),
          reserveIncrementDrops: ledger.reserveIncrementDrops.toString(),
          ownerCount: account.ownerCount,
          reserveRequirementDrops: required.toString(),
          spendableBeforeFeeDrops:
            account.balanceDrops > required
              ? (account.balanceDrops - required).toString()
              : '0'
        }
      })
    }
    if (account.funded) {
      for (const line of await this.#loadTrustLines(client, account.address, ledger)) {
        const asset = createIssuedAsset({
          currency: line.currency,
          issuer: line.issuer,
          network,
          allowUnverifiedRlusd: true
        })
        if (requested && !requested.has(asset.assetId) && !(
          asset.verifiedRlusd && requested.has('xrp:rlusd')
        )) {
          continue
        }
        balances.push({
          assetId: asset.assetId,
          symbol: asset.symbol,
          decimals: XRP_ISSUED_ATOMIC_DECIMALS,
          amountAtomic: line.balanceAtomic.toString(),
          metadata: {
            currency: asset.currency,
            issuer: asset.issuer,
            verifiedRlusd: asset.verifiedRlusd,
            limitAtomic: line.limitAtomic.toString(),
            peerAuthorized: line.peerAuthorized,
            frozen: line.frozen,
            frozenByPeer: line.frozenByPeer,
            noRipple: line.noRipple,
            qualityIn: line.qualityIn,
            qualityOut: line.qualityOut
          }
        })
      }
    }
    return {
      chainId: XRP_CHAIN_ID,
      networkId: network.id,
      accountId: request.account.accountId,
      observedAt: isoTime(this.#context.now()),
      blockReference: ledger.hash,
      balances
    }
  }

  async refreshHistory(request: XrpHistoryRequest): Promise<HistorySnapshot> {
    const network = networkFor(request.networkId, this.#networks)
    assertAccountNetwork(request.account, network.id)
    const client = new XrpJsonRpcClient(this.#context.transport, network)
    const limit = request.limit ?? 50
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
      throw new ChainAdapterError(
        'invalid_request',
        `XRP history limit must be between 1 and ${MAX_HISTORY_LIMIT}`
      )
    }
    const marker = parseCursor(request.cursor)
    const params: MutableObject = {
      account: request.account.address,
      ledger_index_min: -1,
      ledger_index_max: -1,
      binary: false,
      forward: false,
      limit,
      api_version: 2,
      marker
    }
    let result: JsonObject
    try {
      result = await client.call('account_tx', jsonTransaction(params))
    } catch (error) {
      if (isXrpRpcError(error, 'actNotFound')) {
        return {
          chainId: XRP_CHAIN_ID,
          networkId: network.id,
          accountId: request.account.accountId,
          observedAt: isoTime(this.#context.now()),
          items: [],
          complete: true
        }
      }
      throw error
    }
    if (result.validated !== true) {
      throw new ChainAdapterError(
        'stale_state',
        'XRP history was not sourced from validated ledgers'
      )
    }
    if (optionalString(result.account) !== request.account.address) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP history response belongs to a different account'
      )
    }
    const items = arrayValue(result.transactions, 'XRP transaction history').map(
      (entry, index) => this.#historyItem(entry, request.account.address, network, index)
    )
    return {
      chainId: XRP_CHAIN_ID,
      networkId: network.id,
      accountId: request.account.accountId,
      observedAt: isoTime(this.#context.now()),
      items,
      nextCursor: markerCursor(result.marker),
      complete: result.marker === undefined
    }
  }

  async getReceiveAddress(request: XrpReceiveRequest): Promise<ReceiveAddress> {
    const network = networkFor(request.networkId, this.#networks)
    assertAccountNetwork(request.account, network.id)
    const tag = parseDestinationTag(request.options?.destinationTag)
    const format = request.options?.format
    if (format !== undefined && format !== 'classic' && format !== 'x-address') {
      throw new ChainAdapterError(
        'invalid_request',
        'XRP receive format must be classic or x-address'
      )
    }
    const useXAddress =
      format === 'x-address' || (format === undefined && tag !== undefined)
    const address = useXAddress
      ? encodeXrpXAddress(request.account.address, tag, network)
      : request.account.address
    return {
      chainId: XRP_CHAIN_ID,
      networkId: network.id,
      accountId: request.account.accountId,
      address,
      derivationPath: request.account.derivationPath,
      memo: tag?.toString(),
      metadata: {
        format: useXAddress ? 'x-address' : 'classic',
        classicAddress: request.account.address,
        destinationTag: tag ?? null,
        test: network.test
      }
    }
  }

  async previewSend(request: XrpSendRequest): Promise<PreparedTransaction<XrpPreparedData>> {
    const network = networkFor(request.networkId, this.#networks)
    assertAccountNetwork(request.account, network.id)
    const destination = resolvePaymentDestination({
      address: request.to,
      memo: request.memo,
      requestOptions: request.options,
      network
    })
    if (destination.classicAddress === request.account.address) {
      throw new ChainAdapterError('invalid_request', 'ARX does not create XRP self-payments')
    }
    const client = new XrpJsonRpcClient(this.#context.transport, network)
    const planning = await this.#loadPlanningState(client, request.account, network, request.options)
    const destinationAccount = await this.#loadAccount(
      client,
      destination.classicAddress,
      true,
      planning.ledger
    )
    this.#assertDestinationTag(destinationAccount, destination.destinationTag)
    const asset = parseAssetId(request.assetId, network)
    const amount = parseUnsignedAtomic(request.amountAtomic)
    if (amount <= 0n) {
      throw new ChainAdapterError('invalid_amount', 'The XRP payment amount must be positive')
    }
    let amountField: JsonValue
    let sendMaxField: JsonValue | undefined
    const warnings: string[] = []
    if (planning.queue.transactionCount > 0) {
      warnings.push(
        `Sequence follows ${planning.queue.transactionCount} queued transaction(s)`
      )
    }
    if (destination.destinationTag !== undefined) {
      warnings.push(`Destination tag ${destination.destinationTag} is committed`)
    }
    if (asset.kind === 'native') {
      if (request.options?.sendMaxAtomic !== undefined) {
        throw new ChainAdapterError(
          'invalid_request',
          'SendMax is not valid for direct XRP-to-XRP payments'
        )
      }
      if (amount > planning.spendableDrops) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'The XRP amount would spend the account reserve, queued spend, or fee'
        )
      }
      if (!destinationAccount.funded && amount < planning.ledger.reserveBaseDrops) {
        throw new ChainAdapterError(
          'invalid_amount',
          'Funding a new XRP account requires at least the current base reserve'
        )
      }
      amountField = amount.toString()
    } else {
      if (!destinationAccount.funded) {
        throw new ChainAdapterError(
          'invalid_address',
          'Issued assets cannot be sent to an unfunded XRP address'
        )
      }
      const issuedPlan = await this.#planIssuedPayment({
        client,
        source: request.account.address,
        destination: destination.classicAddress,
        sourceAccount: planning.account,
        destinationAccount,
        asset,
        requestedAmount: amount,
        requestedSendMax: optionalAtomicOption(
          request.options,
          'sendMaxAtomic',
          'Issued-payment SendMax'
        ),
        ledger: planning.ledger,
        sweep: false
      })
      amountField = {
        currency: asset.currency,
        issuer: asset.issuer,
        value: issuedAtomicToDecimal(issuedPlan.amountAtomic)
      }
      sendMaxField = issuedPlan.sendMaxAtomic === undefined
        ? undefined
        : {
            currency: asset.currency,
            issuer: asset.issuer,
            value: issuedAtomicToDecimal(issuedPlan.sendMaxAtomic)
          }
      warnings.push(...issuedPlan.warnings)
    }
    const transaction = jsonTransaction({
      TransactionType: 'Payment',
      Account: request.account.address,
      Destination: destination.classicAddress,
      DestinationTag: destination.destinationTag,
      Memos: transactionMemos(destination.transactionMemo),
      Amount: amountField,
      SendMax: sendMaxField,
      Fee: planning.selectedFeeDrops.toString(),
      Sequence: planning.sequence,
      LastLedgerSequence: planning.lastLedgerSequence,
      Flags: TF_FULLY_CANONICAL_SIG,
      SigningPubKey: request.account.publicKey
    })
    return this.#prepare({
      network,
      operation: 'send',
      from: request.account.address,
      to: destination.classicAddress,
      assetId: request.assetId,
      amountAtomic: amount.toString(),
      memo:
        destination.transactionMemo ?? destination.destinationTag?.toString(),
      warnings,
      transaction,
      transactionType: 'Payment',
      account: request.account,
      key: this.#keyFor(request.account),
      planning
    })
  }

  async previewSweep(request: XrpSweepRequest): Promise<PreparedTransaction<XrpPreparedData>> {
    const network = networkFor(request.networkId, this.#networks)
    assertAccountNetwork(request.sourceAccount, network.id)
    assertAccountNetwork(request.destinationAccount, network.id)
    if (request.sourceAccount.address === request.destinationAccount.address) {
      throw new ChainAdapterError('invalid_request', 'XRP sweep accounts must differ')
    }
    const destination = resolvePaymentDestination({
      address: request.destinationAccount.address,
      memo: request.memo,
      requestOptions: request.options,
      network
    })
    const client = new XrpJsonRpcClient(this.#context.transport, network)
    const planning = await this.#loadPlanningState(
      client,
      request.sourceAccount,
      network,
      request.options
    )
    const destinationAccount = await this.#loadAccount(
      client,
      destination.classicAddress,
      true,
      planning.ledger
    )
    this.#assertDestinationTag(destinationAccount, destination.destinationTag)
    const asset = parseAssetId(request.assetId, network)
    let amount: bigint
    let amountField: JsonValue
    let sendMaxField: JsonValue | undefined
    const issuedWarnings: string[] = []
    if (asset.kind === 'native') {
      if (request.options?.sendMaxAtomic !== undefined) {
        throw new ChainAdapterError(
          'invalid_request',
          'SendMax is not valid for an XRP sweep'
        )
      }
      amount = planning.spendableDrops
      if (amount <= 0n) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'No XRP remains after the reserve, queued spend, and fee'
        )
      }
      if (!destinationAccount.funded && amount < planning.ledger.reserveBaseDrops) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'The sweep cannot fund a new account at the current base reserve'
        )
      }
      amountField = amount.toString()
    } else {
      if (!destinationAccount.funded) {
        throw new ChainAdapterError(
          'invalid_address',
          'Issued assets cannot be swept to an unfunded XRP address'
        )
      }
      const lines = await this.#loadTrustLines(
        client,
        request.sourceAccount.address,
        planning.ledger
      )
      const sourceLine = this.#findTrustLine(lines, asset)
      if (!sourceLine || sourceLine.balanceAtomic <= 0n) {
        throw new ChainAdapterError('insufficient_balance', 'No issued balance is available')
      }
      if (request.options?.sendMaxAtomic !== undefined) {
        throw new ChainAdapterError(
          'invalid_request',
          'Issued-asset sweeps determine SendMax from the full live balance'
        )
      }
      const issuedPlan = await this.#planIssuedPayment({
        client,
        source: request.sourceAccount.address,
        destination: destination.classicAddress,
        sourceAccount: planning.account,
        destinationAccount,
        asset,
        requestedAmount: sourceLine.balanceAtomic,
        ledger: planning.ledger,
        sourceLines: lines,
        sweep: true
      })
      amount = issuedPlan.amountAtomic
      amountField = {
        currency: asset.currency,
        issuer: asset.issuer,
        value: issuedAtomicToDecimal(amount)
      }
      sendMaxField = issuedPlan.sendMaxAtomic === undefined
        ? undefined
        : {
            currency: asset.currency,
            issuer: asset.issuer,
            value: issuedAtomicToDecimal(issuedPlan.sendMaxAtomic)
          }
      issuedWarnings.push(...issuedPlan.warnings)
    }
    const transaction = jsonTransaction({
      TransactionType: 'Payment',
      Account: request.sourceAccount.address,
      Destination: destination.classicAddress,
      DestinationTag: destination.destinationTag,
      Memos: transactionMemos(destination.transactionMemo),
      Amount: amountField,
      SendMax: sendMaxField,
      Fee: planning.selectedFeeDrops.toString(),
      Sequence: planning.sequence,
      LastLedgerSequence: planning.lastLedgerSequence,
      Flags: TF_FULLY_CANONICAL_SIG,
      SigningPubKey: request.sourceAccount.publicKey
    })
    return this.#prepare({
      network,
      operation: 'sweep',
      from: request.sourceAccount.address,
      to: destination.classicAddress,
      assetId: request.assetId,
      amountAtomic: amount.toString(),
      memo:
        destination.transactionMemo ?? destination.destinationTag?.toString(),
      warnings: [
        'Sweep preserves the live XRP reserve and selected transaction fee',
        ...(planning.queue.transactionCount > 0
          ? [`Sequence follows ${planning.queue.transactionCount} queued transaction(s)`]
          : []),
        ...issuedWarnings
      ],
      transaction,
      transactionType: 'Payment',
      account: request.sourceAccount,
      key: request.sourceKey,
      planning
    })
  }

  async previewTrustSet(
    request: XrpTrustSetRequest
  ): Promise<PreparedTransaction<XrpPreparedData>> {
    const network = networkFor(request.networkId, this.#networks)
    assertAccountNetwork(request.account, network.id)
    const asset = createIssuedAsset({
      currency: request.asset.currency,
      issuer: request.asset.issuer,
      symbol: request.asset.symbol,
      name: request.asset.name,
      network
    })
    if (asset.assetId !== request.asset.assetId) {
      throw new ChainAdapterError(
        'verification_failed',
        'The trust-line asset identifier does not match its currency and issuer'
      )
    }
    const limit = parseUnsignedAtomic(request.limitAtomic, 'Trust-line limit')
    const client = new XrpJsonRpcClient(this.#context.transport, network)
    const planning = await this.#loadPlanningState(client, request.account, network)
    const lines = await this.#loadTrustLines(
      client,
      request.account.address,
      planning.ledger
    )
    const existing = this.#findTrustLine(lines, asset)
    if (limit === 0n && !existing) {
      throw new ChainAdapterError(
        'invalid_request',
        'A zero trust-line limit requires an existing trust line'
      )
    }
    if (limit === 0n && existing?.balanceAtomic !== 0n) {
      throw new ChainAdapterError(
        'invalid_amount',
        'A trust line with a non-zero balance cannot be removed'
      )
    }
    const existingConsumesReserve =
      existing !== undefined &&
      trustLineConsumesReserve(existing, planning.account)
    const extraReserve =
      limit === 0n || existingConsumesReserve || planning.account.ownerCount < 2
        ? 0n
        : planning.ledger.reserveIncrementDrops
    if (planning.spendableDrops < extraReserve) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The account cannot cover the owner reserve for this trust line'
      )
    }
    const noRippleFlag =
      request.noRipple === true
        ? TF_SET_NO_RIPPLE
        : request.noRipple === false
          ? TF_CLEAR_NO_RIPPLE
          : limit === 0n
            ? planning.account.defaultRipple
              ? TF_CLEAR_NO_RIPPLE
              : TF_SET_NO_RIPPLE
            : existing
              ? 0
              : TF_SET_NO_RIPPLE
    const transaction = jsonTransaction({
      TransactionType: 'TrustSet',
      Account: request.account.address,
      LimitAmount: {
        currency: asset.currency,
        issuer: asset.issuer,
        value: issuedAtomicToDecimal(limit)
      },
      Fee: planning.selectedFeeDrops.toString(),
      Sequence: planning.sequence,
      LastLedgerSequence: planning.lastLedgerSequence,
      Flags:
        (TF_FULLY_CANONICAL_SIG | noRippleFlag) >>> 0,
      SigningPubKey: request.account.publicKey
    })
    return this.#prepare({
      network,
      operation: 'send',
      from: request.account.address,
      to: asset.issuer,
      assetId: asset.assetId,
      amountAtomic: limit.toString(),
      warnings: [
        limit === 0n
          ? 'This returns the trust line to the account default state when the peer side permits removal'
          : existing
          ? 'This changes an existing trust-line limit'
          : 'This creates a trust line and may increase the XRP owner reserve',
        ...(asset.verifiedRlusd ? ['RLUSD issuer and currency metadata verified'] : [])
      ],
      transaction,
      transactionType: 'TrustSet',
      account: request.account,
      key: this.#keyFor(request.account),
      planning
    })
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<XrpPreparedData>
  ): Promise<BroadcastResult> {
    const network = networkFor(transaction.prepared.networkId, this.#networks)
    if (transaction.prepared.chainId !== XRP_CHAIN_ID) {
      throw new ChainAdapterError('chain_mismatch', 'The transaction is not an XRP transaction')
    }
    if (!network.allowBroadcast) {
      throw new ChainAdapterError(
        'network_policy_violation',
        'XRP mainnet broadcasting remains disabled until integration verification',
        { chainId: XRP_CHAIN_ID, networkId: network.id }
      )
    }
    const verified = verifyXrpSignedBlob(transaction.prepared, transaction.signed)
    return await this.#submitSignedTransaction({
      network,
      signedTransaction: transaction.signed.encoded,
      transactionId: verified.transactionId,
      firstLedgerSequence: transaction.prepared.chainData.firstLedgerSequence,
      lastLedgerSequence: transaction.prepared.chainData.lastLedgerSequence
    })
  }

  async rebroadcastSignedTransaction(request: {
    networkId: XrpNetworkId
    transactionId: string
    signedTransaction: Uint8Array
    firstLedgerSequence: number
    lastLedgerSequence: number
  }): Promise<BroadcastResult> {
    const network = networkFor(request.networkId, this.#networks)
    if (!network.allowBroadcast) {
      throw new ChainAdapterError(
        'network_policy_violation',
        'XRP mainnet broadcasting remains disabled until integration verification',
        { chainId: XRP_CHAIN_ID, networkId: network.id }
      )
    }
    const transactionId = request.transactionId.toUpperCase()
    if (!/^[A-F0-9]{64}$/u.test(transactionId)) {
      throw new ChainAdapterError('invalid_request', 'The XRP transaction hash is invalid')
    }
    const firstLedgerSequence = uint32Value(
      request.firstLedgerSequence,
      'First ledger sequence'
    )
    const lastLedgerSequence = uint32Value(
      request.lastLedgerSequence,
      'LastLedgerSequence'
    )
    if (firstLedgerSequence > lastLedgerSequence) {
      throw new ChainAdapterError(
        'invalid_request',
        'The first ledger sequence must not exceed LastLedgerSequence'
      )
    }
    const signedTransaction = Uint8Array.from(request.signedTransaction)
    try {
      if (
        signedTransaction.byteLength === 0 ||
        xrpTransactionId(signedTransaction) !== transactionId
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The stored XRP transaction hash does not match its signed bytes'
        )
      }
      const decoded = decodeXrpTransaction(signedTransaction)
      if (
        uint32Value(decoded.LastLedgerSequence, 'LastLedgerSequence') !==
        lastLedgerSequence
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The stored XRP ledger expiry does not match its signed bytes'
        )
      }
      stringValue(decoded.SigningPubKey, 'XRP signing public key')
      stringValue(decoded.TxnSignature, 'XRP transaction signature')
      return await this.#submitSignedTransaction({
        network,
        signedTransaction,
        transactionId,
        firstLedgerSequence,
        lastLedgerSequence
      })
    } finally {
      signedTransaction.fill(0)
    }
  }

  async #submitSignedTransaction(request: {
    network: XrpNetworkConfig
    signedTransaction: Uint8Array
    transactionId: string
    firstLedgerSequence: number
    lastLedgerSequence: number
  }): Promise<BroadcastResult> {
    const txBlob = Buffer.from(request.signedTransaction).toString('hex').toUpperCase()
    const client = new XrpJsonRpcClient(this.#context.transport, request.network)
    const result = await client.call(
      'submit',
      {
        tx_blob: txBlob,
        fail_hard: true,
        api_version: 2
      },
      'broadcast'
    )
    if (
      typeof result.tx_blob === 'string' &&
      result.tx_blob.toUpperCase() !== txBlob
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP node echoed different signed transaction bytes'
      )
    }
    const nodeTransaction =
      typeof result.tx_json === 'object' && result.tx_json !== null && !Array.isArray(result.tx_json)
        ? (result.tx_json as JsonObject)
        : undefined
    const nodeHash = nodeTransaction ? optionalString(nodeTransaction.hash) : undefined
    if (nodeHash && nodeHash.toUpperCase() !== request.transactionId) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP node returned a different transaction hash'
      )
    }
    const engineResult = optionalString(result.engine_result) ?? 'unknown'
    if (!/^(?:tesSUCCESS|terQUEUED|tec[A-Z0-9_]+)$/u.test(engineResult)) {
      if (engineResult === 'tefMAX_LEDGER') {
        throw new ChainAdapterError(
          'preview_expired',
          'The XRP transaction expired while it was being reviewed. Review it again.',
          { diagnostic: engineResult }
        )
      }
      if (
        engineResult === 'tefPAST_SEQ' ||
        engineResult === 'terPRE_SEQ'
      ) {
        throw new ChainAdapterError(
          'stale_state',
          'The XRP account sequence changed. Review the transaction again.',
          { diagnostic: engineResult }
        )
      }
      throw new ChainAdapterError(
        'broadcast_rejected',
        `The XRP node rejected the transaction (${engineResult})`,
        { diagnostic: engineResult }
      )
    }
    const accepted =
      result.accepted === true ||
      result.queued === true ||
      result.kept === true ||
      result.broadcast === true
    if (!accepted) {
      throw new ChainAdapterError(
        'broadcast_rejected',
        'The XRP node rejected the signed transaction',
        { diagnostic: engineResult }
      )
    }
    return {
      transactionId: request.transactionId,
      acceptedAt: isoTime(this.#context.now()),
      endpointClass: 'broadcast',
      metadata: {
        provisional: true,
        engineResult,
        queued: result.queued === true,
        accepted: result.accepted === true,
        firstLedgerSequence: request.firstLedgerSequence,
        lastLedgerSequence: request.lastLedgerSequence
      }
    }
  }

  async getTransactionConfirmation(request: {
    networkId: XrpNetworkId
    transactionId: string
    lastLedgerSequence: number
    firstLedgerSequence?: number
  }): Promise<XrpTransactionConfirmation> {
    const network = networkFor(request.networkId, this.#networks)
    const transactionId = request.transactionId.toUpperCase()
    if (!/^[A-F0-9]{64}$/u.test(transactionId)) {
      throw new ChainAdapterError('invalid_request', 'The XRP transaction hash is invalid')
    }
    const last = uint32Value(request.lastLedgerSequence, 'LastLedgerSequence')
    const first =
      request.firstLedgerSequence === undefined
        ? undefined
        : uint32Value(request.firstLedgerSequence, 'First ledger sequence')
    if (first !== undefined && first > last) {
      throw new ChainAdapterError(
        'invalid_request',
        'The first ledger sequence must not exceed LastLedgerSequence'
      )
    }
    const client = new XrpJsonRpcClient(this.#context.transport, network)
    try {
      const result = await client.call('tx', {
        transaction: transactionId,
        binary: false,
        api_version: 2
      })
      if (result.validated !== true) {
        return {
          transactionId,
          state: 'pending',
          validated: false,
          feeClaimed: false
        }
      }
      if (optionalString(result.hash)?.toUpperCase() !== transactionId) {
        throw new ChainAdapterError(
          'verification_failed',
          'The XRP node returned a mismatched transaction hash'
        )
      }
      const transactionJson = cleanTransactionJson(
        objectValue(result.tx_json, 'Validated XRP transaction')
      )
      const encoded = encodeXrpTransaction(transactionJson)
      if (xrpTransactionId(encoded) !== transactionId) {
        throw new ChainAdapterError(
          'verification_failed',
          'The validated XRP transaction does not match its hash'
        )
      }
      const meta = objectValue(result.meta, 'Validated XRP transaction metadata')
      const resultCode = transactionResult(meta)
      if (
        resultCode !== 'tesSUCCESS' &&
        !/^tec[A-Z0-9_]+$/u.test(resultCode)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'A validated user transaction has an unexpected result class'
        )
      }
      const ledgerIndex = uint32Value(result.ledger_index, 'Validated ledger index')
      return {
        transactionId,
        state: resultCode === 'tesSUCCESS' ? 'confirmed' : 'failed',
        validated: true,
        ledgerIndex,
        resultCode,
        feeClaimed: resultCode.startsWith('tec')
      }
    } catch (error) {
      if (!isXrpRpcError(error, 'txnNotFound')) throw error
      const ledger = await this.#loadLedger(client)
      if (ledger.sequence <= last) {
        return {
          transactionId,
          state: 'pending',
          validated: false,
          feeClaimed: false
        }
      }
      if (first === undefined) {
        return {
          transactionId,
          state: 'unknown',
          validated: false,
          feeClaimed: false
        }
      }
      return {
        transactionId,
        state: completeLedgersCover(ledger.completeLedgers, first, last)
          ? 'expired'
          : 'unknown',
        validated: false,
        feeClaimed: false
      }
    }
  }

  dispose(): void {
    this.#keys.clear()
  }

  #keyFor(account: XrpPublicAccount): SigningKeyReference {
    const key = this.#keys.get(account.accountId)
    if (!key) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The XRP account must be re-derived in this unlocked session before signing'
      )
    }
    return { ...key }
  }

  async #loadAccount(
    client: XrpJsonRpcClient,
    address: string,
    allowMissing: boolean,
    ledger?: LedgerState
  ): Promise<AccountState> {
    try {
      const result = await client.call('account_info', {
        account: address,
        ...(ledger
          ? { ledger_hash: ledger.hash }
          : { ledger_index: 'validated' }),
        api_version: 2
      })
      if (result.validated !== true) {
        throw new ChainAdapterError(
          'stale_state',
          'The XRP account state is not from a validated ledger'
        )
      }
      const data = objectValue(result.account_data, 'XRP account data')
      if (stringValue(data.Account, 'XRP account address') !== address) {
        throw new ChainAdapterError(
          'verification_failed',
          'The XRP account response belongs to a different address'
        )
      }
      const flags = uint32Value(data.Flags, 'XRP account flags')
      const accountFlags =
        typeof result.account_flags === 'object' &&
        result.account_flags !== null &&
        !Array.isArray(result.account_flags)
          ? (result.account_flags as JsonObject)
          : undefined
      const ledgerIndex = uint32Value(result.ledger_index, 'XRP account ledger index')
      if (ledger && ledgerIndex !== ledger.sequence) {
        throw new ChainAdapterError(
          'stale_state',
          'The XRP account response does not match the pinned validated ledger'
        )
      }
      const rawTransferRate =
        data.TransferRate === undefined
          ? TRANSFER_RATE_BASE
          : integerString(data.TransferRate, 'XRP issuer transfer rate')
      const transferRate =
        rawTransferRate === 0n ? TRANSFER_RATE_BASE : rawTransferRate
      if (transferRate < TRANSFER_RATE_BASE || transferRate > TRANSFER_RATE_MAX) {
        throw new ChainAdapterError(
          'verification_failed',
          'The XRP issuer transfer rate is outside the protocol range'
        )
      }
      return {
        funded: true,
        address,
        balanceDrops: integerString(data.Balance, 'XRP balance'),
        ownerCount: uint32Value(data.OwnerCount, 'XRP owner count'),
        sequence: uint32Value(data.Sequence, 'XRP account sequence'),
        flags,
        requireDestinationTag:
          optionalBoolean(accountFlags?.requireDestinationTag) ??
          (flags & LSF_REQUIRE_DEST_TAG) !== 0,
        requireAuthorization:
          optionalBoolean(accountFlags?.requireAuthorization) ??
          (flags & LSF_REQUIRE_AUTH) !== 0,
        globalFreeze:
          optionalBoolean(accountFlags?.globalFreeze) ??
          (flags & LSF_GLOBAL_FREEZE) !== 0,
        defaultRipple:
          optionalBoolean(accountFlags?.defaultRipple) ??
          (flags & LSF_DEFAULT_RIPPLE) !== 0,
        transferRate,
        ledgerIndex
      }
    } catch (error) {
      if (allowMissing && isXrpRpcError(error, 'actNotFound')) {
        return {
          funded: false,
          address,
          balanceDrops: 0n,
          ownerCount: 0,
          sequence: 0,
          flags: 0,
          requireDestinationTag: false,
          requireAuthorization: false,
          globalFreeze: false,
          defaultRipple: false,
          transferRate: TRANSFER_RATE_BASE,
          ledgerIndex: 0
        }
      }
      throw error
    }
  }

  async #loadQueue(client: XrpJsonRpcClient, address: string): Promise<QueueState> {
    const result = await client.call('account_info', {
      account: address,
      ledger_index: 'current',
      queue: true,
      api_version: 2
    })
    const data = objectValue(result.account_data, 'Current XRP account data')
    if (stringValue(data.Account, 'Current XRP account address') !== address) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP queue response belongs to a different address'
      )
    }
    const queue =
      result.queue_data === undefined
        ? ({} as JsonObject)
        : objectValue(result.queue_data, 'XRP transaction queue')
    const transactionValues =
      queue.transactions === undefined
        ? []
        : arrayValue(queue.transactions, 'XRP queued transactions')
    const transactions = transactionValues.map((value) => {
      const item = objectValue(value, 'XRP queued transaction')
      return {
        sequence: uint32Value(item.seq, 'Queued XRP sequence'),
        authChange: item.auth_change === true,
        feeDrops: item.fee === undefined ? undefined : integerString(item.fee, 'Queued fee'),
        feeLevel:
          item.fee_level === undefined
            ? undefined
            : integerString(item.fee_level, 'Queued fee level'),
        maxSpendDrops:
          item.max_spend_drops === undefined
            ? undefined
            : integerString(item.max_spend_drops, 'Queued maximum spend'),
        lastLedgerSequence: optionalUint32(item.LastLedgerSequence)
      }
    })
    const transactionCount =
      queue.txn_count === undefined
        ? transactions.length
        : uint32Value(queue.txn_count, 'Queued transaction count')
    if (transactionCount !== transactions.length && queue.transactions !== undefined) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP queue count does not match its transaction list'
      )
    }
    const explicitHighest = optionalUint32(queue.highest_sequence)
    const highestSequence =
      explicitHighest ??
      (transactions.length > 0
        ? Math.max(...transactions.map((transaction) => transaction.sequence))
        : undefined)
    if (transactionCount > 0 && highestSequence === undefined) {
      throw new ChainAdapterError(
        'stale_state',
        'The XRP node omitted the highest queued sequence'
      )
    }
    let maxSpendDropsTotal: bigint
    if (queue.max_spend_drops_total !== undefined) {
      maxSpendDropsTotal = integerString(
        queue.max_spend_drops_total,
        'Queued maximum spend total'
      )
    } else {
      if (
        transactionCount > 0 &&
        (transactions.length !== transactionCount ||
          transactions.some((transaction) => transaction.maxSpendDrops === undefined))
      ) {
        throw new ChainAdapterError(
          'stale_state',
          'The XRP node omitted queued maximum-spend data'
        )
      }
      maxSpendDropsTotal = transactions.reduce(
        (sum, item) => sum + (item.maxSpendDrops ?? 0n),
        0n
      )
    }
    return {
      accountSequence: uint32Value(data.Sequence, 'Current XRP account sequence'),
      currentBalanceDrops: integerString(data.Balance, 'Current XRP balance'),
      currentOwnerCount: uint32Value(data.OwnerCount, 'Current XRP owner count'),
      transactionCount,
      highestSequence,
      maxSpendDropsTotal,
      authChangeQueued:
        queue.auth_change_queued === true ||
        transactions.some((transaction) => transaction.authChange),
      transactions
    }
  }

  async #loadLedger(client: XrpJsonRpcClient): Promise<LedgerState> {
    const result = await client.call('server_state', { ledger_index: 'current' })
    const state = objectValue(result.state, 'XRP server state')
    const ledger = objectValue(state.validated_ledger, 'Validated XRP ledger')
    const hash = stringValue(ledger.hash, 'Validated XRP ledger hash').toUpperCase()
    if (!/^[A-F0-9]{64}$/u.test(hash)) {
      throw new ChainAdapterError('verification_failed', 'The XRP ledger hash is malformed')
    }
    return {
      sequence: uint32Value(ledger.seq, 'Validated XRP ledger sequence'),
      hash,
      reserveBaseDrops: integerString(ledger.reserve_base, 'XRP base reserve'),
      reserveIncrementDrops: integerString(
        ledger.reserve_inc,
        'XRP owner reserve increment'
      ),
      completeLedgers: stringValue(state.complete_ledgers, 'Complete XRP ledger range')
    }
  }

  async #loadFee(client: XrpJsonRpcClient): Promise<FeeState> {
    const result = await client.call('fee')
    const drops = objectValue(result.drops, 'XRP fee drops')
    const levels = objectValue(result.levels, 'XRP fee levels')
    const fee = {
      baseFeeDrops: integerString(drops.base_fee, 'XRP base fee'),
      minimumFeeDrops: integerString(drops.minimum_fee, 'XRP minimum fee'),
      openLedgerFeeDrops: integerString(drops.open_ledger_fee, 'XRP open-ledger fee'),
      currentLedgerIndex: uint32Value(
        result.ledger_current_index,
        'Current XRP ledger index'
      ),
      minimumLevel: integerString(levels.minimum_level, 'XRP minimum fee level'),
      openLedgerLevel: integerString(levels.open_ledger_level, 'XRP open fee level'),
      referenceLevel: integerString(levels.reference_level, 'XRP reference fee level')
    }
    if (
      fee.baseFeeDrops <= 0n ||
      fee.minimumFeeDrops <= 0n ||
      fee.openLedgerFeeDrops <= 0n ||
      fee.minimumLevel <= 0n ||
      fee.openLedgerLevel <= 0n ||
      fee.referenceLevel <= 0n
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The XRP node returned non-positive fee data'
      )
    }
    return fee
  }

  async #loadPlanningState(
    client: XrpJsonRpcClient,
    account: XrpPublicAccount,
    network: XrpNetworkConfig,
    options?: JsonObject
  ): Promise<PlanningState> {
    const ledger = await this.#loadLedger(client)
    const validated = await this.#loadAccount(
      client,
      account.address,
      false,
      ledger
    )
    const queue = await this.#loadQueue(client, account.address)
    const fee = await this.#loadFee(client)
    if (validated.ledgerIndex !== ledger.sequence) {
      throw new ChainAdapterError(
        'stale_state',
        'The XRP account and reserve data came from different validated ledgers'
      )
    }
    const queuedSequences = new Set<number>()
    for (const transaction of queue.transactions) {
      if (queuedSequences.has(transaction.sequence)) {
        throw new ChainAdapterError(
          'verification_failed',
          'The XRP queue contains a duplicate sequence'
        )
      }
      queuedSequences.add(transaction.sequence)
      if (
        transaction.feeDrops !== undefined &&
        transaction.maxSpendDrops !== undefined &&
        transaction.maxSpendDrops < transaction.feeDrops
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'A queued XRP maximum spend is smaller than its fee'
        )
      }
      if (
        transaction.lastLedgerSequence !== undefined &&
        transaction.lastLedgerSequence <= ledger.sequence
      ) {
        throw new ChainAdapterError(
          'stale_state',
          'The XRP node still reports an expired queued transaction'
        )
      }
    }
    if (queue.authChangeQueued) {
      throw new ChainAdapterError(
        'stale_state',
        'An authorization-changing XRP transaction is already queued'
      )
    }
    if (queue.transactionCount >= MAX_QUEUE_TRANSACTIONS) {
      throw new ChainAdapterError('stale_state', 'The XRP transaction queue is full')
    }
    const highestSequence = queue.highestSequence ?? -1
    const sequence = Math.max(queue.accountSequence, highestSequence + 1)
    if (!Number.isSafeInteger(sequence) || sequence < validated.sequence || sequence > UINT32_MAX) {
      throw new ChainAdapterError('stale_state', 'The next XRP sequence is invalid')
    }
    let selectedFee = maxBigInt(
      fee.baseFeeDrops,
      fee.minimumFeeDrops,
      fee.openLedgerFeeDrops
    )
    if (queue.transactionCount > 0) {
      const existingLevels = queue.transactions.reduce(
        (sum, transaction) => sum + (transaction.feeLevel ?? 0n),
        0n
      )
      const requiredTotalLevel =
        fee.openLedgerLevel * BigInt(queue.transactionCount + 1)
      const newLevel = maxBigInt(
        fee.minimumLevel,
        requiredTotalLevel > existingLevels
          ? requiredTotalLevel - existingLevels
          : fee.minimumLevel
      )
      selectedFee = maxBigInt(
        selectedFee,
        ceilDivide(fee.baseFeeDrops * newLevel, fee.referenceLevel)
      )
    }
    const configuredCap = parseUnsignedAtomic(network.maxFeeDrops, 'Configured fee cap')
    const requestedCap =
      options?.maxFeeDrops === undefined
        ? configuredCap
        : parseUnsignedAtomic(stringValue(options.maxFeeDrops, 'Requested fee cap'))
    const cap = requestedCap < configuredCap ? requestedCap : configuredCap
    if (selectedFee > cap) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The current XRP fee exceeds the configured safety cap'
      )
    }
    const lastLedgerSequence = Math.max(
      ledger.sequence + network.lastLedgerOffset,
      fee.currentLedgerIndex + 2
    )
    const firstLedgerSequence = ledger.sequence + 1
    if (
      firstLedgerSequence > UINT32_MAX ||
      lastLedgerSequence > UINT32_MAX
    ) {
      throw new ChainAdapterError('stale_state', 'LastLedgerSequence exceeds UInt32')
    }
    const effectiveBalance =
      validated.balanceDrops < queue.currentBalanceDrops
        ? validated.balanceDrops
        : queue.currentBalanceDrops
    if (effectiveBalance < queue.maxSpendDropsTotal + selectedFee) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The XRP balance cannot cover queued debits and the transaction fee'
      )
    }
    const reserve = maxBigInt(
      reserveRequirement(validated, ledger),
      reserveForOwnerCount(queue.currentOwnerCount, ledger)
    )
    const committed = reserve + queue.maxSpendDropsTotal + selectedFee
    const spendable = effectiveBalance > committed
      ? effectiveBalance - committed
      : 0n
    return {
      account: validated,
      queue,
      ledger,
      fee,
      selectedFeeDrops: selectedFee,
      sequence,
      firstLedgerSequence,
      lastLedgerSequence,
      reserveRequirementDrops: reserve,
      spendableDrops: spendable
    }
  }

  async #loadTrustLines(
    client: XrpJsonRpcClient,
    address: string,
    ledger: LedgerState
  ): Promise<readonly TrustLine[]> {
    const output: TrustLine[] = []
    let marker: JsonValue | undefined
    for (let page = 0; page < MAX_TRUST_LINE_PAGES; page += 1) {
      const result = await client.call(
        'account_lines',
        jsonTransaction({
          account: address,
          ledger_hash: ledger.hash,
          limit: 400,
          marker,
          api_version: 2
        })
      )
      if (result.validated !== true) {
        throw new ChainAdapterError(
          'stale_state',
          'XRP trust lines were not sourced from a validated ledger'
        )
      }
      if (optionalString(result.account) !== address) {
        throw new ChainAdapterError(
          'verification_failed',
          'The XRP trust-line response belongs to a different address'
        )
      }
      if (uint32Value(result.ledger_index, 'Trust-line ledger index') !== ledger.sequence) {
        throw new ChainAdapterError(
          'stale_state',
          'The XRP trust lines do not match the pinned validated ledger'
        )
      }
      const responseHash = optionalString(result.ledger_hash)?.toUpperCase()
      if (responseHash !== undefined && responseHash !== ledger.hash) {
        throw new ChainAdapterError(
          'verification_failed',
          'The XRP trust-line ledger hash does not match the pinned ledger'
        )
      }
      for (const value of arrayValue(result.lines, 'XRP trust lines')) {
        const line = objectValue(value, 'XRP trust line')
        const issuer = stringValue(line.account, 'Trust-line issuer')
        const currency = normalizeIssuedCurrency(
          stringValue(line.currency, 'Trust-line currency')
        )
        output.push({
          issuer,
          currency,
          balanceAtomic: issuedDecimalToAtomic(
            stringValue(line.balance, 'Trust-line balance')
          ),
          limitAtomic: issuedDecimalToAtomic(stringValue(line.limit, 'Trust-line limit')),
          peerAuthorized: line.peer_authorized === true,
          frozen: line.freeze === true,
          frozenByPeer: line.freeze_peer === true,
          noRipple: line.no_ripple === true,
          qualityIn: optionalUint32(line.quality_in) ?? 0,
          qualityOut: optionalUint32(line.quality_out) ?? 0
        })
      }
      marker = result.marker
      if (marker === undefined) return output
    }
    throw new ChainAdapterError(
      'verification_failed',
      'The XRP trust-line response exceeded the pagination safety limit'
    )
  }

  #findTrustLine(
    lines: readonly TrustLine[],
    asset: XrpIssuedAsset
  ): TrustLine | undefined {
    return lines.find(
      (line) => line.currency === asset.currency && line.issuer === asset.issuer
    )
  }

  async #planIssuedPayment(options: {
    client: XrpJsonRpcClient
    source: string
    destination: string
    sourceAccount: AccountState
    destinationAccount: AccountState
    asset: XrpIssuedAsset
    requestedAmount: bigint
    requestedSendMax?: bigint
    ledger: LedgerState
    sourceLines?: readonly TrustLine[]
    sweep: boolean
  }): Promise<IssuedPaymentPlan> {
    const sourceIsIssuer = options.source === options.asset.issuer
    const destinationIsIssuer = options.destination === options.asset.issuer
    if (options.sweep && sourceIsIssuer) {
      throw new ChainAdapterError(
        'unsupported',
        'An issuer has no finite balance of its own issued asset to sweep'
      )
    }
    const issuer = sourceIsIssuer
      ? options.sourceAccount
      : destinationIsIssuer
        ? options.destinationAccount
        : await this.#loadAccount(
            options.client,
            options.asset.issuer,
            false,
            options.ledger
          )
    const sourceLine = sourceIsIssuer
      ? undefined
      : this.#findTrustLine(
          options.sourceLines ??
            (await this.#loadTrustLines(
              options.client,
              options.source,
              options.ledger
            )),
          options.asset
        )
    if (!sourceIsIssuer && (!sourceLine || sourceLine.balanceAtomic <= 0n)) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `The account does not hold ${options.asset.symbol}`
      )
    }
    if (
      !sourceIsIssuer &&
      !destinationIsIssuer &&
      sourceLine?.frozenByPeer
    ) {
      throw new ChainAdapterError(
        'broadcast_rejected',
        `The ${options.asset.symbol} issuer froze the source trust line`
      )
    }
    if (
      issuer.requireAuthorization &&
      !sourceIsIssuer &&
      sourceLine?.peerAuthorized !== true
    ) {
      throw new ChainAdapterError(
        'broadcast_rejected',
        `The ${options.asset.symbol} issuer has not authorized the source trust line`
      )
    }
    if (issuer.globalFreeze && !sourceIsIssuer && !destinationIsIssuer) {
      throw new ChainAdapterError(
        'broadcast_rejected',
        `The ${options.asset.symbol} issuer has enabled Global Freeze`
      )
    }

    let amount = options.requestedAmount
    let sendMax: bigint | undefined
    const warnings: string[] = []
    const transferRate =
      sourceIsIssuer || destinationIsIssuer
        ? TRANSFER_RATE_BASE
        : issuer.transferRate
    if (options.sweep) {
      const balance = sourceLine?.balanceAtomic ?? 0n
      if (transferRate > TRANSFER_RATE_BASE) {
        amount = canonicalizeIssuedAtomic(
          (balance * TRANSFER_RATE_BASE) / transferRate,
          'down'
        )
        if (amount <= 0n) {
          throw new ChainAdapterError(
            'insufficient_balance',
            `The ${options.asset.symbol} balance is too small after the issuer transfer fee`
          )
        }
        sendMax = balance
        warnings.push(
          `Sweep SendMax commits the full balance at issuer transfer rate ${transferRate}/1000000000`
        )
      } else {
        amount = balance
      }
    } else if (sourceIsIssuer) {
      if (options.requestedSendMax !== undefined) {
        throw new ChainAdapterError(
          'invalid_request',
          'Token issuers must omit SendMax when issuing directly'
        )
      }
    } else if (transferRate > TRANSFER_RATE_BASE) {
      const minimumSendMax = canonicalizeIssuedAtomic(
        ceilDivide(amount * transferRate, TRANSFER_RATE_BASE),
        'up'
      )
      sendMax = options.requestedSendMax ?? minimumSendMax
      issuedAtomicToDecimal(sendMax)
      if (sendMax < minimumSendMax) {
        throw new ChainAdapterError(
          'invalid_amount',
          `SendMax does not cover the ${options.asset.symbol} issuer transfer fee`
        )
      }
      warnings.push(
        `SendMax includes issuer transfer rate ${transferRate}/1000000000`
      )
    } else if (options.requestedSendMax !== undefined) {
      throw new ChainAdapterError(
        'invalid_request',
        'SendMax must be omitted when this direct token payment has no transfer fee'
      )
    }
    issuedAtomicToDecimal(amount)
    if (!sourceIsIssuer) {
      const debitBound = sendMax ?? amount
      if (!sourceLine || sourceLine.balanceAtomic < debitBound) {
        throw new ChainAdapterError(
          'insufficient_balance',
          `The account does not hold enough ${options.asset.symbol} for the payment and transfer fee`
        )
      }
    }

    if (!destinationIsIssuer) {
      const destinationLines = await this.#loadTrustLines(
        options.client,
        options.destination,
        options.ledger
      )
      const destinationLine = this.#findTrustLine(
        destinationLines,
        options.asset
      )
      if (!destinationLine) {
        throw new ChainAdapterError(
          'invalid_address',
          `The destination has no ${options.asset.symbol} trust line`
        )
      }
      if (!sourceIsIssuer && destinationLine.frozen) {
        throw new ChainAdapterError(
          'broadcast_rejected',
          `The destination froze its ${options.asset.symbol} trust line`
        )
      }
      if (
        issuer.requireAuthorization &&
        !destinationLine.peerAuthorized
      ) {
        throw new ChainAdapterError(
          'broadcast_rejected',
          `The ${options.asset.symbol} issuer has not authorized the destination trust line`
        )
      }
      if (destinationLine.balanceAtomic + amount > destinationLine.limitAtomic) {
        throw new ChainAdapterError(
          'invalid_amount',
          `The payment would exceed the destination ${options.asset.symbol} trust limit`
        )
      }
    }
    return { amountAtomic: amount, sendMaxAtomic: sendMax, warnings }
  }

  #assertDestinationTag(
    destination: AccountState,
    destinationTag: number | undefined
  ): void {
    if (destination.requireDestinationTag && destinationTag === undefined) {
      throw new ChainAdapterError(
        'invalid_request',
        'The destination account requires a destination tag'
      )
    }
  }

  #prepare(options: {
    network: XrpNetworkConfig
    operation: 'send' | 'sweep'
    from: string
    to: string
    assetId: string
    amountAtomic: string
    memo?: string
    warnings: readonly string[]
    transaction: JsonObject
    transactionType: 'Payment' | 'TrustSet'
    account: XrpPublicAccount
    key: SigningKeyReference
    planning: PlanningState
  }): PreparedTransaction<XrpPreparedData> {
    const payload = encodeXrpSigningPayload(options.transaction)
    const now = this.#context.now()
    return createPreparedTransaction<XrpPreparedData>({
      chainId: XRP_CHAIN_ID,
      networkId: options.network.id,
      operation: options.operation,
      createdAtMs: now,
      expiresAtMs: now + PREVIEW_TTL_MS,
      intent: {
        from: options.from,
        to: options.to,
        assetId: options.assetId,
        amountAtomic: options.amountAtomic,
        memo: options.memo,
        fee: {
          assetId: XRP_NATIVE_ASSET_ID,
          amountAtomic: options.planning.selectedFeeDrops.toString(),
          maximum: true
        },
        warnings: options.warnings
      },
      signing: {
        engine: 'chain-native',
        format: 'xrpl-signing-preimage-v1',
        signedFormat: 'xrpl-binary-transaction-v1',
        key: options.key,
        payload
      },
      chainData: {
        transaction: options.transaction,
        transactionType: options.transactionType,
        sequence: options.planning.sequence,
        firstLedgerSequence: options.planning.firstLedgerSequence,
        lastLedgerSequence: options.planning.lastLedgerSequence,
        feeDrops: options.planning.selectedFeeDrops.toString(),
        expectedPublicKey: options.account.publicKey
      }
    })
  }

  #historyItem(
    value: JsonValue,
    account: string,
    network: XrpNetworkConfig,
    index: number
  ): ChainHistoryItem {
    const entry = objectValue(value, 'XRP history entry')
    if (entry.validated !== true) {
      throw new ChainAdapterError(
        'stale_state',
        'XRP history included an unvalidated transaction'
      )
    }
    const transaction = objectValue(
      entry.tx_json ?? entry.tx,
      'XRP history transaction'
    )
    const meta = objectValue(entry.meta, 'XRP history metadata')
    const hash = stringValue(entry.hash ?? transaction.hash, 'XRP transaction hash').toUpperCase()
    if (!/^[A-F0-9]{64}$/u.test(hash)) {
      throw new ChainAdapterError('verification_failed', 'XRP history hash is malformed')
    }
    const resultCode = transactionResult(meta)
    const success = resultCode === 'tesSUCCESS'
    const transactionType = stringValue(
      transaction.TransactionType,
      'XRP transaction type'
    )
    const source = optionalString(transaction.Account)
    const destination = optionalString(transaction.Destination)
    const direction =
      source === account && destination === account
        ? 'self'
        : source === account
          ? 'sent'
          : destination === account
            ? 'received'
            : 'self'
    let assetId = XRP_NATIVE_ASSET_ID
    let amountAtomic = '0'
    let counterparty = source === account ? destination : source
    let issuedMetadata: JsonObject = {}
    let partialPayment = false
    let deliveredAmountUnavailable = false
    if (transactionType === 'Payment') {
      const delivered = meta.delivered_amount
      const requested = transaction.DeliverMax ?? transaction.Amount
      const flags =
        transaction.Flags === undefined
          ? 0
          : uint32Value(transaction.Flags, 'XRP Payment flags')
      partialPayment = (flags & TF_PARTIAL_PAYMENT) !== 0
      deliveredAmountUnavailable = delivered === 'unavailable'
      const amount =
        delivered !== undefined && delivered !== 'unavailable'
          ? delivered
          : partialPayment
            ? undefined
            : requested
      if (success && typeof amount === 'string') {
        amountAtomic = integerString(amount, 'Delivered XRP amount').toString()
      } else if (success && typeof amount === 'object' && amount !== null && !Array.isArray(amount)) {
        const issuedAmount = amount as JsonObject
        const currency = normalizeIssuedCurrency(
          stringValue(issuedAmount.currency, 'Delivered currency')
        )
        const issuer = stringValue(issuedAmount.issuer, 'Delivered issuer')
        const asset = createIssuedAsset({
          currency,
          issuer,
          network,
          allowUnverifiedRlusd: true
        })
        assetId = asset.assetId
        amountAtomic = issuedDecimalToAtomic(
          stringValue(issuedAmount.value, 'Delivered issued amount')
        ).toString()
        issuedMetadata = {
          currency,
          issuer,
          verifiedRlusd: asset.verifiedRlusd
        }
      }
    } else if (transactionType === 'TrustSet') {
      const limit = objectValue(transaction.LimitAmount, 'TrustSet limit')
      const currency = normalizeIssuedCurrency(
        stringValue(limit.currency, 'TrustSet currency')
      )
      const issuer = stringValue(limit.issuer, 'TrustSet issuer')
      assetId = issuedAssetId(currency, issuer)
      counterparty = issuer
      issuedMetadata = {
        currency,
        issuer,
        limitAtomic: issuedDecimalToAtomic(
          stringValue(limit.value, 'TrustSet limit value')
        ).toString()
      }
    }
    const ledgerIndex = uint32Value(entry.ledger_index, 'XRP history ledger index')
    const timestamp = optionalString(entry.close_time_iso)
    return {
      id: `${hash}:${index}`,
      transactionId: hash,
      status: success ? 'confirmed' : 'failed',
      direction,
      assetId,
      amountAtomic,
      counterparty,
      blockReference: optionalString(entry.ledger_hash) ?? ledgerIndex.toString(),
      timestamp,
      metadata: {
        transactionType,
        resultCode,
        feeClaimed: resultCode.startsWith('tec'),
        partialPayment,
        deliveredAmountUnavailable,
        ledgerIndex,
        destinationTag:
          typeof transaction.DestinationTag === 'number'
            ? transaction.DestinationTag
            : null,
        requestedAmount:
          typeof transaction.Amount === 'string' ? transaction.Amount : null,
        ...issuedMetadata
      }
    }
  }
}
