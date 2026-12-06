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
  defineChainCapabilities,
  type JsonObject
} from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type TransactionOperation,
  type VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import { decodeTronAddress, tronAddressFromPublicKey } from './address'
import {
  asArray,
  asObject,
  asString,
  decodeAbiUint256,
  encodeTrc20TransferData,
  parseAtomicAmount,
  parseInteger,
  signedTronTransactionBytes,
  validateUnsignedTronTransaction,
  verifySignedTronTransaction,
  type TronJsonObject,
  type ValidatedTronTransaction
} from './codec'
import { DEFAULT_TRON_NETWORKS, validateTronNetworks } from './config'
import { parseTronHistoryBlock } from './history'
import { parseTronJson } from './json'
import { TronNodeClient, TronNodeHttpError } from './nodeClient'
import {
  parseConstantResult,
  parseEnergyEstimate,
  parseTokenMetadataResult,
  parseTronAccountState,
  parseTronBlockReference,
  parseTronChainParameters,
  parseTronResourceState,
  type TronAccountState,
  type TronChainParameters,
  type TronResourceState
} from './nodeState'
import {
  TRON_PREPARED_FORMAT,
  TRON_SIGNED_FORMAT
} from './walletCoreCodec'
import {
  TRON_ASSET_TRX,
  TRON_CHAIN_ID,
  TRON_COIN_TYPE,
  type CreateTronAdapterOptions,
  type TronAccountRequest,
  type TronAdapterTypeMap,
  type TronHistoryRequest,
  type TronNetworkConfig,
  type TronPreparedData,
  type TronPublicAccount,
  type TronReceiveRequest,
  type TronSendRequest,
  type TronSweepRequest,
  type TronTokenDefinition
} from './types'

const MAX_INDEX = 0x7fff_ffff
const MAX_PREVIEW_MS = 15 * 60_000
const HISTORY_CURSOR = /^tron-history:([0-9]+):([0-9]+)$/u

export const TRON_CAPABILITIES = defineChainCapabilities([
  'derivePublicAccount',
  'validateAddress',
  'refreshBalances',
  'refreshHistory',
  'getReceiveAddress',
  'previewSend',
  'previewSweep',
  'broadcastPrepared'
])

function descriptor(networks: readonly TronNetworkConfig[]): ChainDescriptor {
  return {
    chainId: TRON_CHAIN_ID,
    displayName: 'TRON',
    networkIds: networks.map((network) => network.networkId),
    capabilities: TRON_CAPABILITIES
  }
}

function derivationPath(accountIndex: number, addressIndex: number): string {
  return `m/44'/${TRON_COIN_TYPE}'/${accountIndex}'/0/${addressIndex}`
}

function validateIndex(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_INDEX) {
    throw new ChainAdapterError(
      'invalid_request',
      `${label} must be an unhardened uint31 index`
    )
  }
  return value
}

function toIsoTime(value: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new ChainAdapterError('verification_failed', 'The TRON timestamp is invalid')
  }
  return new Date(value).toISOString()
}

function ceilDivide(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new ChainAdapterError('fee_unavailable', 'The TRON fee divisor is invalid')
  }
  return (numerator + denominator - 1n) / denominator
}

function memoHex(
  memo: string | undefined,
  options?: JsonObject
): string | undefined {
  const raw = options?.rawMemoHex
  if (raw !== undefined) {
    if (
      memo !== undefined ||
      typeof raw !== 'string' ||
      !/^(?:[a-fA-F0-9]{2}){1,250}$/u.test(raw)
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Raw TRON transaction memo must contain 1 to 250 canonical bytes'
      )
    }
    return raw.toLowerCase()
  }
  if (memo === undefined) return undefined
  const bytes = Buffer.from(memo, 'utf8')
  if (bytes.byteLength === 0 || bytes.byteLength > 250) {
    throw new ChainAdapterError(
      'invalid_request',
      'TRON transaction memos must contain 1 to 250 UTF-8 bytes'
    )
  }
  return bytes.toString('hex')
}

function nodeFailure(response: TronJsonObject, message: string): never {
  const code = typeof response.code === 'string' ? response.code : undefined
  const detail = typeof response.message === 'string' ? response.message : undefined
  throw new ChainAdapterError('broadcast_rejected', message, {
    diagnostic: [code, detail].filter(Boolean).join(': ').slice(0, 512)
  })
}

function createdTransaction(value: unknown, label: string): unknown {
  const response = asObject(value, `${label} response`)
  if (response.result !== undefined) {
    const result = asObject(response.result, `${label} result`)
    if (result.result !== true) nodeFailure(result, `${label} was rejected`)
  }
  if (response.transaction !== undefined) return response.transaction
  if (response.Error !== undefined || response.code !== undefined) {
    nodeFailure(response, `${label} was rejected`)
  }
  return response
}

interface PreviewState {
  readonly account: TronAccountState
  readonly resources: TronResourceState
  readonly parameters: TronChainParameters
}

interface HistoryCursor {
  readonly block: bigint
  readonly offset: number
}

function parseHistoryCursor(value: string | undefined, head: bigint): HistoryCursor {
  if (!value) return { block: head, offset: 0 }
  const match = HISTORY_CURSOR.exec(value)
  if (!match) {
    throw new ChainAdapterError('invalid_request', 'The TRON history cursor is invalid')
  }
  const block = BigInt(match[1])
  const offset = Number(match[2])
  if (!Number.isSafeInteger(offset) || offset < 0 || block > head) {
    throw new ChainAdapterError('stale_state', 'The TRON history cursor is stale')
  }
  return { block, offset }
}

function historyCursor(block: bigint, offset: number): string {
  return `tron-history:${block}:${offset}`
}

export class TronAdapter implements ChainAdapter<TronAdapterTypeMap> {
  readonly descriptor: ChainDescriptor
  readonly #context: ChainAdapterContext
  readonly #networks: ReadonlyMap<string, TronNetworkConfig>
  readonly #signingKeys = new Map<string, SigningKeyReference>()
  readonly #validatedTokenMetadata = new Map<
    string,
    { readonly name: string; readonly symbol: string; readonly decimals: number }
  >()

  constructor(
    context: ChainAdapterContext,
    options: CreateTronAdapterOptions = {}
  ) {
    this.#context = context
    const networks = validateTronNetworks(options.networks ?? DEFAULT_TRON_NETWORKS)
    this.#networks = new Map(networks.map((network) => [network.networkId, network]))
    this.descriptor = descriptor(networks)
  }

  async derivePublicAccount(
    request: TronAdapterTypeMap['deriveRequest']
  ): Promise<TronPublicAccount> {
    const network = this.#network(request.networkId)
    const accountIndex = validateIndex(request.accountIndex, 'TRON account index')
    const addressIndex = validateIndex(
      request.addressIndex ?? 0,
      'TRON address index'
    )
    const path = derivationPath(accountIndex, addressIndex)
    const derived = await this.#context.deriver.derivePublicAccount({
      chainId: TRON_CHAIN_ID,
      networkId: network.networkId,
      engine: 'wallet-core',
      key: request.key,
      derivationPath: path,
      coinType: TRON_COIN_TYPE,
      options: { publicKeyType: 'secp256k1Extended' }
    })
    const address = decodeTronAddress(derived.address)
    if (derived.publicKey) {
      const publicAddress = tronAddressFromPublicKey(derived.publicKey)
      if (publicAddress.hex !== address.hex) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Wallet Core TRON address does not match its public key',
          {
            chainId: TRON_CHAIN_ID,
            networkId: network.networkId,
            operation: 'derivePublicAccount'
          }
        )
      }
    }
    const accountId = `${TRON_CHAIN_ID}:${network.networkId}:${address.base58}`
    this.#signingKeys.set(accountId, Object.freeze({ ...request.key }))
    return {
      chainId: TRON_CHAIN_ID,
      networkId: network.networkId,
      accountId,
      address: address.base58,
      derivationPath: path,
      publicKey: derived.publicKey
        ? Buffer.from(derived.publicKey).toString('hex')
        : undefined,
      metadata: {
        hexAddress: address.hex,
        accountIndex,
        addressIndex
      }
    }
  }

  async validateAddress(
    request: TronAdapterTypeMap['addressRequest']
  ): Promise<AddressValidation> {
    this.#network(request.networkId)
    try {
      const address = decodeTronAddress(request.address)
      return {
        valid: true,
        normalizedAddress: address.base58,
        networkId: request.networkId,
        metadata: { hexAddress: address.hex }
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

  async refreshBalances(request: TronAccountRequest): Promise<BalanceSnapshot> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    const assets = this.#assets(network, request.assets)
    const client = new TronNodeClient(this.#context.transport, network)
    const accountState = parseTronAccountState(
      await client.solidity('getaccount', {
        address: account.metadata.hexAddress,
        visible: false
      }),
      account.address
    )
    const resources = parseTronResourceState(
      await client.full('getaccountresource', {
        address: account.metadata.hexAddress,
        visible: false
      })
    )
    const head = parseTronBlockReference(await client.solidity('getnowblock'))
    const balances: ChainBalance[] = []
    if (assets.has(TRON_ASSET_TRX)) {
      balances.push({
        assetId: TRON_ASSET_TRX,
        symbol: 'TRX',
        decimals: 6,
        amountAtomic: accountState.balance.toString(),
        metadata: {
          activated: accountState.activated,
          freeBandwidthAvailable: resources.freeBandwidthAvailable.toString(),
          stakedBandwidthAvailable:
            resources.stakedBandwidthAvailable.toString(),
          bandwidthAvailable: resources.bandwidthAvailable.toString(),
          energyAvailable: resources.energyAvailable.toString()
        }
      })
    }
    for (const token of network.tokens) {
      if (!assets.has(token.assetId)) continue
      await this.#validateTokenMetadata(client, account, token)
      const balance = await this.#tokenBalance(client, account, token)
      balances.push({
        assetId: token.assetId,
        symbol: token.symbol,
        decimals: token.decimals,
        amountAtomic: balance.toString(),
        metadata: {
          contractAddress: token.contractAddress,
          metadataValidated: true
        }
      })
    }
    return {
      chainId: TRON_CHAIN_ID,
      networkId: network.networkId,
      accountId: account.accountId,
      observedAt: toIsoTime(this.#context.now()),
      blockReference: head.id,
      balances
    }
  }

  async refreshHistory(request: TronHistoryRequest): Promise<HistorySnapshot> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    const assets = this.#assets(network, request.assets)
    const tokens = network.tokens.filter((token) => assets.has(token.assetId))
    const client = new TronNodeClient(this.#context.transport, network)
    for (const token of tokens) {
      await this.#validateTokenMetadata(client, account, token)
    }
    const head = parseTronBlockReference(await client.solidity('getnowblock'))
    const limit = request.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new ChainAdapterError(
        'invalid_request',
        'TRON history limits must be between 1 and 100'
      )
    }
    let cursor = parseHistoryCursor(request.cursor, head.number)
    let nextCursor: string | undefined
    let scanned = 0
    const items: ChainHistoryItem[] = []

    while (
      cursor.block >= 0n &&
      scanned < network.historyScanBlocks &&
      items.length < limit
    ) {
      const blockNumber = cursor.block
      const block = await client.solidity('getblockbynum', {
        num: blockNumber.toString()
      })
      const receipts =
        tokens.length > 0
          ? await client.solidity('gettransactioninfobyblocknum', {
              num: blockNumber.toString()
            })
          : { transactionInfo: [] }
      const blockItems = parseTronHistoryBlock({
        block,
        receipts,
        expectedBlockNumber: blockNumber,
        accountAddress: account.address,
        includeTrx: assets.has(TRON_ASSET_TRX),
        tokens
      })
      if (cursor.offset > blockItems.length) {
        throw new ChainAdapterError('stale_state', 'The TRON history cursor is stale')
      }
      const remaining = blockItems.slice(cursor.offset)
      const available = limit - items.length
      items.push(...remaining.slice(0, available))
      scanned += 1
      if (remaining.length > available) {
        nextCursor = historyCursor(blockNumber, cursor.offset + available)
        break
      }
      cursor = { block: blockNumber - 1n, offset: 0 }
    }
    if (!nextCursor && cursor.block >= 0n) {
      nextCursor = historyCursor(cursor.block, cursor.offset)
    }
    return {
      chainId: TRON_CHAIN_ID,
      networkId: network.networkId,
      accountId: account.accountId,
      observedAt: toIsoTime(this.#context.now()),
      items,
      nextCursor,
      complete: nextCursor === undefined
    }
  }

  async getReceiveAddress(request: TronReceiveRequest): Promise<ReceiveAddress> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    if (
      request.addressIndex !== undefined &&
      request.addressIndex !== account.metadata.addressIndex
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Derive the requested TRON address index before displaying it'
      )
    }
    return {
      chainId: TRON_CHAIN_ID,
      networkId: network.networkId,
      accountId: account.accountId,
      address: account.address,
      derivationPath: account.derivationPath,
      metadata: { hexAddress: account.metadata.hexAddress }
    }
  }

  async previewSend(
    request: TronSendRequest
  ): Promise<PreparedTransaction<TronPreparedData>> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    const key = this.#keyFor(account)
    const recipient = decodeTronAddress(request.to)
    const amount = parseAtomicAmount(request.amountAtomic)
    const encodedMemo = memoHex(request.memo, request.options)
    if (amount <= 0n) {
      throw new ChainAdapterError('invalid_amount', 'The TRON send amount must be positive')
    }
    if (request.assetId === TRON_ASSET_TRX) {
      return await this.#prepareTrx({
        network,
        source: account,
        key,
        recipient: recipient.base58,
        amount,
        memo: request.memo,
        memoHex: encodedMemo,
        operation: 'send',
        sweep: false
      })
    }
    const token = this.#token(network, request.assetId)
    return await this.#prepareToken({
      network,
      source: account,
      key,
      recipient: recipient.base58,
      amount,
      memo: request.memo,
      memoHex: encodedMemo,
      operation: 'send',
      token
    })
  }

  async previewSweep(
    request: TronSweepRequest
  ): Promise<PreparedTransaction<TronPreparedData>> {
    const network = this.#network(request.networkId)
    if (request.sourceKey.kind === 'watch-only') {
      throw new ChainAdapterError(
        'signer_unavailable',
        'A watch-only key cannot sign a TRON sweep'
      )
    }
    const destination = this.#account(request.destinationAccount, network)
    const accountIndex = this.#optionIndex(request.options, 'accountIndex')
    const addressIndex = this.#optionIndex(request.options, 'addressIndex')
    const source = await this.derivePublicAccount({
      networkId: network.networkId,
      key: request.sourceKey,
      accountIndex,
      addressIndex
    })
    if (source.address === destination.address) {
      throw new ChainAdapterError(
        'invalid_address',
        'The TRON sweep destination must differ from the source'
      )
    }
    if (request.assetId === TRON_ASSET_TRX) {
      return await this.#prepareTrx({
        network,
        source,
        key: request.sourceKey,
        recipient: destination.address,
        amount: 0n,
        memo: request.memo,
        memoHex: memoHex(request.memo),
        operation: 'sweep',
        sweep: true
      })
    }
    const token = this.#token(network, request.assetId)
    const client = new TronNodeClient(this.#context.transport, network)
    await this.#validateTokenMetadata(client, source, token)
    const amount = await this.#tokenBalance(client, source, token)
    if (amount <= 0n) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `The source account has no ${token.symbol} to sweep`
      )
    }
    return await this.#prepareToken({
      network,
      source,
      key: request.sourceKey,
      recipient: destination.address,
      amount,
      memo: request.memo,
      memoHex: memoHex(request.memo),
      operation: 'sweep',
      token,
      metadataAlreadyValidated: true,
      knownTokenBalance: amount
    })
  }

  async broadcastPrepared(
    verified: VerifiedPreparedTransaction<TronPreparedData>
  ): Promise<BroadcastResult> {
    const prepared = verified.prepared
    const network = this.#network(prepared.networkId)
    if (prepared.chainId !== TRON_CHAIN_ID) {
      throw new ChainAdapterError('chain_mismatch', 'The transaction is not for TRON')
    }
    if (network.broadcastPolicy === 'disabled') {
      throw new ChainAdapterError(
        'network_blocked',
        'TRON mainnet broadcasting is disabled until integration verification'
      )
    }
    if (BigInt(prepared.chainData.nodeExpirationMs) <= BigInt(this.#context.now())) {
      throw new ChainAdapterError(
        'stale_state',
        'The prepared TRON transaction has expired on the node'
      )
    }
    if (
      verified.signed.transactionId?.toLowerCase() !==
      prepared.chainData.transactionId.toLowerCase()
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The signer returned the wrong TRON transaction ID'
      )
    }
    const rawJson = parseTronJson(
      new TextDecoder('utf-8', { fatal: true }).decode(prepared.signing.payload)
    )
    const expected = asObject(rawJson, 'Prepared TRON signing JSON')
    const signed = verifySignedTronTransaction({
      encoded: verified.signed.encoded,
      expectedTransactionId: prepared.chainData.transactionId,
      expectedRawDataHex: prepared.chainData.rawDataHex,
      expectedRawData: expected.raw_data
    })
    const client = new TronNodeClient(this.#context.transport, network)
    const response = asObject(
      await client.broadcast(signed),
      'TRON broadcast response'
    )
    if (response.result !== true) {
      const code = typeof response.code === 'string' ? response.code : ''
      const stale = /TAPOS|EXPIRATION/iu.test(code)
      throw new ChainAdapterError(
        stale ? 'stale_state' : 'broadcast_rejected',
        stale
          ? 'The TRON node rejected stale block references or expiration'
          : 'The TRON node rejected the signed transaction',
        {
          retryable: stale,
          diagnostic: [code, response.message]
            .filter((item) => typeof item === 'string')
            .join(': ')
            .slice(0, 512)
        }
      )
    }
    const returnedId = response.txid ?? response.txID
    if (
      returnedId !== undefined &&
      asString(returnedId, 'TRON broadcast transaction ID').toLowerCase() !==
        prepared.chainData.transactionId.toLowerCase()
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TRON broadcast node returned a different transaction ID'
      )
    }
    return {
      transactionId: prepared.chainData.transactionId,
      acceptedAt: toIsoTime(this.#context.now()),
      endpointClass: 'broadcast',
      metadata: { nodeAccepted: true, confirmationRequired: true }
    }
  }

  #network(networkId: string): TronNetworkConfig {
    const network = this.#networks.get(networkId)
    if (!network) {
      throw new ChainAdapterError('unsupported', `TRON network ${networkId} is unsupported`, {
        chainId: TRON_CHAIN_ID,
        networkId
      })
    }
    return network
  }

  #account(account: TronPublicAccount, network: TronNetworkConfig): TronPublicAccount {
    if (
      account.chainId !== TRON_CHAIN_ID ||
      account.networkId !== network.networkId ||
      account.metadata === undefined
    ) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'The account does not belong to the requested TRON network'
      )
    }
    const address = decodeTronAddress(account.address)
    const metadataAddress = decodeTronAddress(account.metadata.hexAddress)
    const accountIndex = validateIndex(
      account.metadata.accountIndex,
      'TRON account index'
    )
    const addressIndex = validateIndex(
      account.metadata.addressIndex,
      'TRON address index'
    )
    if (
      address.hex !== metadataAddress.hex ||
      account.derivationPath !== derivationPath(accountIndex, addressIndex) ||
      account.accountId !==
        `${TRON_CHAIN_ID}:${network.networkId}:${address.base58}`
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TRON public account metadata is inconsistent'
      )
    }
    return { ...account, address: address.base58 }
  }

  #keyFor(account: TronPublicAccount): SigningKeyReference {
    const key = this.#signingKeys.get(account.accountId)
    if (!key || key.kind === 'watch-only') {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The TRON account must be derived in this unlocked signer session'
      )
    }
    return key
  }

  #optionIndex(options: JsonObject | undefined, key: string): number {
    const value = options?.[key]
    if (value === undefined) return 0
    if (typeof value === 'number') return validateIndex(value, `TRON ${key}`)
    if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(value)) {
      return validateIndex(Number(value), `TRON ${key}`)
    }
    throw new ChainAdapterError(
      'invalid_request',
      `TRON ${key} must be a canonical uint31 index`
    )
  }

  #assets(
    network: TronNetworkConfig,
    requested: readonly string[] | undefined
  ): ReadonlySet<string> {
    const supported = new Set([
      TRON_ASSET_TRX,
      ...network.tokens.map((token) => token.assetId)
    ])
    const assets = requested ?? [...supported]
    const selected = new Set<string>()
    for (const asset of assets) {
      if (!supported.has(asset)) {
        throw new ChainAdapterError('unsupported', `TRON asset ${asset} is unsupported`)
      }
      selected.add(asset)
    }
    return selected
  }

  #token(network: TronNetworkConfig, assetId: string): TronTokenDefinition {
    const token = network.tokens.find((candidate) => candidate.assetId === assetId)
    if (!token) {
      throw new ChainAdapterError('unsupported', `TRON asset ${assetId} is unsupported`)
    }
    return token
  }

  async #previewState(
    client: TronNodeClient,
    source: TronPublicAccount
  ): Promise<PreviewState> {
    const account = parseTronAccountState(
      await client.solidity('getaccount', {
        address: source.metadata.hexAddress,
        visible: false
      }),
      source.address
    )
    if (!account.activated) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The source TRON account is not activated'
      )
    }
    const resources = parseTronResourceState(
      await client.full('getaccountresource', {
        address: source.metadata.hexAddress,
        visible: false
      })
    )
    const parameters = parseTronChainParameters(
      await client.full('getchainparameters')
    )
    return { account, resources, parameters }
  }

  async #recipientState(
    client: TronNodeClient,
    recipient: string
  ): Promise<TronAccountState> {
    return parseTronAccountState(
      await client.solidity('getaccount', {
        address: decodeTronAddress(recipient).hex,
        visible: false
      }),
      recipient
    )
  }

  #bandwidthFee(
    bytes: bigint,
    resources: TronResourceState,
    parameters: TronChainParameters,
    recipientActivated: boolean
  ): bigint {
    if (recipientActivated) {
      return resources.bandwidthAvailable >= bytes
        ? 0n
        : bytes * parameters.transactionFee
    }
    return resources.stakedBandwidthAvailable >= bytes
      ? 0n
      : parameters.createAccountFee
  }

  async #buildTrxTransaction(options: {
    readonly client: TronNodeClient
    readonly source: TronPublicAccount
    readonly recipient: string
    readonly amount: bigint
    readonly memoHex?: string
    readonly now: number
  }): Promise<ValidatedTronTransaction> {
    const recipient = decodeTronAddress(options.recipient)
    const response = await options.client.full('createtransaction', {
      owner_address: options.source.metadata.hexAddress,
      to_address: recipient.hex,
      amount: options.amount.toString(),
      extra_data: options.memoHex,
      visible: false
    })
    return validateUnsignedTronTransaction(
      createdTransaction(response, 'TRON TRX transaction construction'),
      {
        type: 'TransferContract',
        ownerHex: options.source.metadata.hexAddress,
        toHex: recipient.hex,
        amount: options.amount,
        memoHex: options.memoHex
      },
      options.now
    )
  }

  async #prepareTrx(options: {
    readonly network: TronNetworkConfig
    readonly source: TronPublicAccount
    readonly key: SigningKeyReference
    readonly recipient: string
    readonly amount: bigint
    readonly memo?: string
    readonly memoHex?: string
    readonly operation: TransactionOperation
    readonly sweep: boolean
  }): Promise<PreparedTransaction<TronPreparedData>> {
    const now = this.#context.now()
    const client = new TronNodeClient(this.#context.transport, options.network)
    const state = await this.#previewState(client, options.source)
    const recipientState = await this.#recipientState(client, options.recipient)
    let amount = options.sweep ? state.account.balance : options.amount
    let validated: ValidatedTronTransaction | undefined
    let fee = 0n
    let bandwidthFee = 0n
    let converged = !options.sweep
    for (let attempt = 0; attempt < (options.sweep ? 8 : 1); attempt += 1) {
      if (amount <= 0n) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'The TRON balance cannot cover the transfer fee'
        )
      }
      validated = await this.#buildTrxTransaction({
        client,
        source: options.source,
        recipient: options.recipient,
        amount,
        memoHex: options.memoHex,
        now
      })
      const bytes = signedTronTransactionBytes(validated.rawDataBytes.byteLength)
      bandwidthFee = this.#bandwidthFee(
        bytes,
        state.resources,
        state.parameters,
        recipientState.activated
      )
      fee =
        bandwidthFee +
        (recipientState.activated ? 0n : state.parameters.createNewAccountFee)
      if (!options.sweep) break
      const next = state.account.balance - fee
      if (next === amount) {
        converged = true
        break
      }
      amount = next
    }
    if (!validated) {
      throw new ChainAdapterError('internal', 'The TRON transaction was not built')
    }
    if (!converged) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The TRON sweep fee did not converge to a stable send-max amount'
      )
    }
    if (amount + fee > state.account.balance) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The TRX balance cannot cover the amount and protocol fees'
      )
    }
    const bytes = signedTronTransactionBytes(validated.rawDataBytes.byteLength)
    const warnings: string[] = []
    if (!recipientState.activated) {
      warnings.push(
        'The recipient is not activated; the account-creation system-contract charge is included.'
      )
    }
    if (bandwidthFee > 0n) {
      warnings.push(
        recipientState.activated
          ? 'Available Bandwidth is insufficient; TRX may be burned for Bandwidth.'
          : 'Staked Bandwidth is insufficient for account activation; the fixed creation Bandwidth charge is included.'
      )
    }
    return this.#prepared({
      network: options.network,
      source: options.source,
      key: options.key,
      recipient: options.recipient,
      assetId: TRON_ASSET_TRX,
      amount,
      fee,
      operation: options.operation,
      warnings,
      memo: options.memo,
      validated,
      bandwidthBytes: bytes,
      recipientActivated: recipientState.activated,
      now
    })
  }

  async #constantCall(
    client: TronNodeClient,
    owner: TronPublicAccount,
    token: TronTokenDefinition,
    functionSelector: string,
    parameter?: string
  ): Promise<unknown> {
    return await client.solidity('triggerconstantcontract', {
      owner_address: owner.metadata.hexAddress,
      contract_address: decodeTronAddress(token.contractAddress).hex,
      function_selector: functionSelector,
      parameter,
      visible: false
    })
  }

  async #validateTokenMetadata(
    client: TronNodeClient,
    owner: TronPublicAccount,
    token: TronTokenDefinition
  ): Promise<void> {
    const cacheKey = `${owner.networkId}\0${decodeTronAddress(token.contractAddress).hex}`
    const cached = this.#validatedTokenMetadata.get(cacheKey)
    if (cached) {
      if (
        cached.name !== token.name ||
        cached.symbol !== token.symbol ||
        cached.decimals !== token.decimals
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          `${token.symbol} contract metadata does not match the configured asset`
        )
      }
      return
    }
    const name = await this.#constantCall(client, owner, token, 'name()')
    const symbol = await this.#constantCall(client, owner, token, 'symbol()')
    const decimals = await this.#constantCall(client, owner, token, 'decimals()')
    const actual = parseTokenMetadataResult({ name, symbol, decimals })
    if (
      actual.name !== token.name ||
      actual.symbol !== token.symbol ||
      actual.decimals !== token.decimals
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `${token.symbol} contract metadata does not match the configured asset`
      )
    }
    this.#validatedTokenMetadata.set(cacheKey, {
      name: actual.name,
      symbol: actual.symbol,
      decimals: actual.decimals
    })
  }

  async #tokenBalance(
    client: TronNodeClient,
    owner: TronPublicAccount,
    token: TronTokenDefinition
  ): Promise<bigint> {
    const parameter = owner.metadata.hexAddress.padStart(64, '0')
    const result = parseConstantResult(
      await this.#constantCall(
        client,
        owner,
        token,
        'balanceOf(address)',
        parameter
      ),
      `${token.symbol} balance`
    )
    return decodeAbiUint256(result.data, `${token.symbol} balance`)
  }

  async #estimateEnergy(options: {
    readonly client: TronNodeClient
    readonly source: TronPublicAccount
    readonly token: TronTokenDefinition
    readonly dataHex: string
  }): Promise<bigint> {
    const request = {
      owner_address: options.source.metadata.hexAddress,
      contract_address: decodeTronAddress(options.token.contractAddress).hex,
      function_selector: 'transfer(address,uint256)',
      parameter: options.dataHex.slice(8),
      visible: false
    }
    try {
      return parseEnergyEstimate(
        await options.client.full('estimateenergy', request)
      )
    } catch (error) {
      if (
        error instanceof ChainAdapterError &&
        (error.code === 'network_blocked' ||
          error.code === 'network_policy_violation')
      ) {
        throw error
      }
      if (
        !(error instanceof TronNodeHttpError) &&
        !(error instanceof ChainAdapterError)
      ) {
        throw error
      }
      return parseEnergyEstimate(
        await options.client.full('triggerconstantcontract', request)
      )
    }
  }

  async #prepareToken(options: {
    readonly network: TronNetworkConfig
    readonly source: TronPublicAccount
    readonly key: SigningKeyReference
    readonly recipient: string
    readonly amount: bigint
    readonly memo?: string
    readonly memoHex?: string
    readonly operation: TransactionOperation
    readonly token: TronTokenDefinition
    readonly metadataAlreadyValidated?: boolean
    readonly knownTokenBalance?: bigint
  }): Promise<PreparedTransaction<TronPreparedData>> {
    const now = this.#context.now()
    const client = new TronNodeClient(this.#context.transport, options.network)
    const state = await this.#previewState(client, options.source)
    const recipientState = await this.#recipientState(client, options.recipient)
    if (!options.metadataAlreadyValidated) {
      await this.#validateTokenMetadata(client, options.source, options.token)
    }
    const tokenBalance =
      options.knownTokenBalance ??
      (await this.#tokenBalance(client, options.source, options.token))
    if (tokenBalance < options.amount) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `The ${options.token.symbol} balance is insufficient`
      )
    }
    const dataHex = encodeTrc20TransferData(options.recipient, options.amount)
    const estimatedEnergy = await this.#estimateEnergy({
      client,
      source: options.source,
      token: options.token,
      dataHex
    })
    if (state.parameters.energyFee <= 0n) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The TRON Energy price is unavailable'
      )
    }
    const bufferedEnergy = ceilDivide(
      estimatedEnergy * BigInt(options.network.energySafetyMultiplierBps),
      10_000n
    )
    const feeLimit = bufferedEnergy * state.parameters.energyFee
    if (feeLimit <= 0n || feeLimit > state.parameters.maxFeeLimit) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The estimated TRON fee_limit exceeds the current chain parameter'
      )
    }
    const response = await client.full('triggersmartcontract', {
      owner_address: options.source.metadata.hexAddress,
      contract_address: decodeTronAddress(options.token.contractAddress).hex,
      function_selector: 'transfer(address,uint256)',
      parameter: dataHex.slice(8),
      fee_limit: feeLimit.toString(),
      call_value: '0',
      extra_data: options.memoHex,
      visible: false
    })
    const validated = validateUnsignedTronTransaction(
      createdTransaction(response, 'TRON TRC-20 transaction construction'),
      {
        type: 'TriggerSmartContract',
        ownerHex: options.source.metadata.hexAddress,
        contractHex: decodeTronAddress(options.token.contractAddress).hex,
        dataHex,
        feeLimit,
        memoHex: options.memoHex
      },
      now
    )
    const bandwidthBytes = signedTronTransactionBytes(
      validated.rawDataBytes.byteLength
    )
    const bandwidthFee = this.#bandwidthFee(
      bandwidthBytes,
      state.resources,
      state.parameters,
      true
    )
    if (state.account.balance < bandwidthFee) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The TRON account cannot cover the token transaction Bandwidth fee'
      )
    }
    const trxAfterBandwidth = state.account.balance - bandwidthFee
    const purchasableEnergy = trxAfterBandwidth / state.parameters.energyFee
    if (state.resources.energyAvailable + purchasableEnergy < bufferedEnergy) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The TRON account lacks Energy and TRX to execute the token transfer'
      )
    }
    const energyShortfall =
      bufferedEnergy > state.resources.energyAvailable
        ? bufferedEnergy - state.resources.energyAvailable
        : 0n
    const fee = bandwidthFee + feeLimit
    const warnings: string[] = [
      `fee_limit caps this contract call at ${feeLimit.toString()} sun; actual burn depends on Energy and execution.`
    ]
    if (!recipientState.activated) {
      warnings.push(
        'The recipient account is not activated; it may receive TRC-20 balance but needs activation and TRX to send.'
      )
    }
    if (state.resources.bandwidthAvailable < bandwidthBytes) {
      warnings.push('Available Bandwidth is insufficient; TRX may be burned for Bandwidth.')
    }
    if (energyShortfall > 0n) {
      warnings.push('Available Energy is insufficient; TRX may be burned for Energy.')
    }
    return this.#prepared({
      network: options.network,
      source: options.source,
      key: options.key,
      recipient: options.recipient,
      assetId: options.token.assetId,
      amount: options.amount,
      fee,
      operation: options.operation,
      warnings,
      memo: options.memo,
      validated,
      bandwidthBytes,
      recipientActivated: recipientState.activated,
      now
    })
  }

  #prepared(options: {
    readonly network: TronNetworkConfig
    readonly source: TronPublicAccount
    readonly key: SigningKeyReference
    readonly recipient: string
    readonly assetId: string
    readonly amount: bigint
    readonly fee: bigint
    readonly operation: TransactionOperation
    readonly warnings: readonly string[]
    readonly memo?: string
    readonly validated: ValidatedTronTransaction
    readonly bandwidthBytes: bigint
    readonly recipientActivated: boolean
    readonly now: number
  }): PreparedTransaction<TronPreparedData> {
    const expiration = Number(options.validated.expirationMs)
    if (!Number.isSafeInteger(expiration)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TRON transaction expiration is invalid'
      )
    }
    const expiresAtMs = Math.min(expiration, options.now + MAX_PREVIEW_MS)
    const payload = new TextEncoder().encode(options.validated.signingJson)
    return createPreparedTransaction({
      chainId: TRON_CHAIN_ID,
      networkId: options.network.networkId,
      operation: options.operation,
      createdAtMs: options.now,
      expiresAtMs,
      intent: {
        from: options.source.address,
        to: decodeTronAddress(options.recipient).base58,
        assetId: options.assetId,
        amountAtomic: options.amount.toString(),
        ...(options.memo ? { memo: options.memo } : {}),
        fee: {
          assetId: TRON_ASSET_TRX,
          amountAtomic: options.fee.toString(),
          maximum: true
        },
        warnings: options.warnings
      },
      signing: {
        engine: 'wallet-core',
        format: TRON_PREPARED_FORMAT,
        signedFormat: TRON_SIGNED_FORMAT,
        key: options.key,
        payload
      },
      chainData: {
        transactionId: options.validated.transactionId,
        rawDataHex: options.validated.rawDataHex,
        refBlockBytes: options.validated.refBlockBytes,
        refBlockHash: options.validated.refBlockHash,
        nodeExpirationMs: options.validated.expirationMs.toString(),
        transactionType: options.validated.transactionType,
        feeLimitAtomic: options.validated.feeLimit.toString(),
        bandwidthBytes: options.bandwidthBytes.toString(),
        recipientActivated: options.recipientActivated
      }
    })
  }
}

Object.freeze(TronAdapter.prototype)

export function createTronAdapter(
  context: ChainAdapterContext,
  options?: CreateTronAdapterOptions
): TronAdapter {
  return new TronAdapter(context, options)
}

export function createTronDescriptor(
  networks: readonly TronNetworkConfig[] = DEFAULT_TRON_NETWORKS
): ChainDescriptor {
  return descriptor(validateTronNetworks(networks))
}
