import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainPublicAccount,
  ChainDescriptor,
  HistorySnapshot,
  ReceiveAddress
} from '../foundation/adapter'
import {
  assertChainAccountDeriver,
  defineChainCapabilities
} from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import type {
  PreparedTransaction,
  VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import { createPreparedTransaction } from '../foundation/preparedTransaction'
import { assertChainTransport } from '../foundation/transport'
import {
  normalizeThorMayaAddress,
  thorMayaAddressFromPublicKey
} from './address'
import {
  THORCHAIN_COIN_TYPE,
  thorMayaDerivationPath,
  type ThorMayaNativeNetworkConfig
} from './config'
import type {
  ThorMayaAdapterTypeMap,
  ThorMayaPreparedData,
  ThorMayaPublicAccount
} from './types'
import {
  encodeThorMayaSigningInput,
  THOR_MAYA_PREPARED_FORMAT,
  THOR_MAYA_SIGNED_FORMAT,
  verifySignedThorMayaTransaction
} from './walletCoreCodec'

const MAX_RESPONSE_BYTES = 128 * 1024

interface NativePlanningState {
  readonly source: string
  readonly accountNumber: bigint
  readonly sequence: bigint
  readonly nativeFeeAtomic: bigint
  readonly protocolChainId: string
}

function endpoint(base: string, path: string): URL {
  const url = new URL(base)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ChainAdapterError(
      'network_policy_violation',
      'THORChain/MAYAChain endpoints must be credential-free HTTPS'
    )
  }
  url.pathname = `${url.pathname.replace(/\/$/u, '')}/${path.replace(/^\//u, '')}`
  return url
}

function exactUnsigned(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/u.test(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `The native Cosmos endpoint returned an invalid ${label}`
    )
  }
  return BigInt(value)
}

function parseNativeBalance(
  value: unknown,
  config: ThorMayaNativeNetworkConfig
): bigint {
  if (typeof value !== 'object' || value === null || !('balances' in value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} returned a malformed balance response`
    )
  }
  const balances = (value as { balances?: unknown }).balances
  if (!Array.isArray(balances) || balances.length > 128) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} returned a malformed balance list`
    )
  }
  const matches = balances.filter(
    (balance) =>
      typeof balance === 'object' &&
      balance !== null &&
      (balance as { denom?: unknown }).denom === config.denom
  )
  if (matches.length > 1) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} returned duplicate native balances`
    )
  }
  if (matches.length === 0) return 0n
  return exactUnsigned(
    (matches[0] as { amount?: unknown }).amount,
    `${config.symbol} balance`
  )
}

async function parseJsonResponse(
  response: Response,
  config: ThorMayaNativeNetworkConfig
): Promise<unknown> {
  if (!response.ok) {
    throw new ChainAdapterError(
      'network_unavailable',
      `${config.displayName} balance endpoint returned HTTP ${response.status}`
    )
  }
  const contentLength = response.headers.get('content-length')
  if (
    contentLength !== null &&
    /^\d+$/u.test(contentLength) &&
    Number(contentLength) > MAX_RESPONSE_BYTES
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} balance response exceeds the safety limit`
    )
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} balance response exceeds the safety limit`
    )
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} returned malformed JSON`,
      { cause: error }
    )
  }
}

async function boundedJson(
  response: Response,
  config: ThorMayaNativeNetworkConfig,
  label: string
): Promise<unknown> {
  const contentLength = response.headers.get('content-length')
  if (
    contentLength !== null &&
    /^\d+$/u.test(contentLength) &&
    Number(contentLength) > MAX_RESPONSE_BYTES
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} ${label} exceeds the safety limit`
    )
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} ${label} exceeds the safety limit`
    )
  }
  try {
    return JSON.parse(text) as unknown
  } catch (cause) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} returned malformed ${label}`,
      { cause }
    )
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `The native Cosmos endpoint returned malformed ${label}`
    )
  }
  return value as Record<string, unknown>
}

function exactUnsignedValue(value: unknown, label: string): bigint {
  const text =
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value.toString()
      : value
  return exactUnsigned(text, label)
}

function parseProtocolChainId(value: unknown): string {
  const root = object(value, 'node info')
  const node = object(root.default_node_info, 'default node info')
  if (typeof node.network !== 'string' || !node.network.trim()) {
    throw new ChainAdapterError(
      'verification_failed',
      'The native Cosmos endpoint omitted its chain id'
    )
  }
  return node.network
}

function parseAccountState(
  value: unknown,
  expectedAddress: string
): { readonly accountNumber: bigint; readonly sequence: bigint } {
  const root = object(value, 'account response')
  const wrapper = object(root.account, 'account')
  const account =
    typeof wrapper.base_account === 'object' && wrapper.base_account !== null
      ? object(wrapper.base_account, 'base account')
      : wrapper
  if (account.address !== expectedAddress) {
    throw new ChainAdapterError(
      'verification_failed',
      'The native Cosmos endpoint returned another account'
    )
  }
  return {
    accountNumber: exactUnsignedValue(account.account_number, 'account number'),
    sequence: exactUnsignedValue(account.sequence, 'account sequence')
  }
}

function parseNativeFee(
  value: unknown,
  config: ThorMayaNativeNetworkConfig
): bigint {
  const root = object(value, 'native fee response')
  const fee = exactUnsignedValue(
    root[config.nativeFeeField],
    `${config.symbol} native transaction fee`
  )
  const reference = BigInt(config.defaultNativeFeeAtomic)
  if (fee <= 0n || fee > reference * 100n) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} returned an implausible native fee`
    )
  }
  return fee
}

function assertAccount(
  account: ChainPublicAccount,
  config: ThorMayaNativeNetworkConfig
): ThorMayaPublicAccount {
  const candidate = account as Partial<ThorMayaPublicAccount>
  const accountIndex = candidate.metadata?.accountIndex
  const addressIndex = candidate.metadata?.addressIndex
  let normalizedAddress: string
  try {
    normalizedAddress = normalizeThorMayaAddress(
      candidate.address ?? '',
      config.addressPrefix
    )
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} public account has an invalid address`,
      { cause: error }
    )
  }
  if (
    candidate.chainId !== config.chainId ||
    candidate.networkId !== config.networkId ||
    candidate.address !== normalizedAddress ||
    !candidate.signingKey ||
    !Number.isSafeInteger(accountIndex) ||
    accountIndex! < 0 ||
    addressIndex !== 0 ||
    candidate.derivationPath !== thorMayaDerivationPath(accountIndex!) ||
    typeof candidate.publicKey !== 'string' ||
    !/^(?:02|03)[0-9a-f]{64}$/u.test(candidate.publicKey)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `${config.displayName} public account does not match its opaque key lease`
    )
  }
  return candidate as ThorMayaPublicAccount
}

export class ThorMayaNativeAdapter
  implements ChainAdapter<ThorMayaAdapterTypeMap>
{
  readonly descriptor: ChainDescriptor
  readonly #context: ChainAdapterContext
  readonly #config: ThorMayaNativeNetworkConfig

  constructor(
    context: ChainAdapterContext,
    config: ThorMayaNativeNetworkConfig
  ) {
    assertChainTransport(context.transport)
    assertChainAccountDeriver(context.deriver)
    this.#context = context
    this.#config = config
    this.descriptor = Object.freeze({
      chainId: config.chainId,
      displayName: config.displayName,
      networkIds: Object.freeze([config.networkId]),
      capabilities: defineChainCapabilities([
        'derivePublicAccount',
        'validateAddress',
        'refreshBalances',
        'refreshHistory',
        'getReceiveAddress',
        'previewSend',
        'broadcastPrepared'
      ])
    })
  }

  async derivePublicAccount(
    request: ThorMayaAdapterTypeMap['deriveRequest']
  ): Promise<ThorMayaPublicAccount> {
    if (request.networkId !== this.#config.networkId) {
      throw new ChainAdapterError(
        'chain_mismatch',
        `Unsupported ${this.#config.displayName} network`
      )
    }
    if ((request.addressIndex ?? 0) !== 0) {
      throw new ChainAdapterError(
        'unsupported',
        `${this.#config.displayName} currently exposes its primary BIP44 address only`
      )
    }
    const derivationPath = thorMayaDerivationPath(request.accountIndex)
    const derived = await this.#context.deriver.derivePublicAccount({
      chainId: this.#config.chainId,
      networkId: this.#config.networkId,
      engine: 'wallet-core',
      key: request.key,
      derivationPath,
      coinType: THORCHAIN_COIN_TYPE,
      options: {
        curve: 'secp256k1',
        addressEncoding: 'cosmos-bech32'
      }
    })
    if (!derived.publicKey) {
      throw new ChainAdapterError(
        'verification_failed',
        `${this.#config.displayName} derivation omitted its public key`
      )
    }
    const walletCoreThorAddress = thorMayaAddressFromPublicKey(
      derived.publicKey,
      'thor'
    )
    if (derived.address !== walletCoreThorAddress) {
      throw new ChainAdapterError(
        'verification_failed',
        'Wallet Core returned a mismatched THORChain address and public key'
      )
    }
    const address = thorMayaAddressFromPublicKey(
      derived.publicKey,
      this.#config.addressPrefix
    )
    return {
      chainId: this.#config.chainId,
      networkId: this.#config.networkId,
      accountId: `${this.#config.networkId}:${address}`,
      address,
      derivationPath,
      publicKey: Buffer.from(derived.publicKey).toString('hex'),
      signingKey: { ...request.key },
      metadata: {
        accountIndex: request.accountIndex,
        addressIndex: 0,
        addressPrefix: this.#config.addressPrefix
      }
    }
  }

  async validateAddress(
    request: ThorMayaAdapterTypeMap['addressRequest']
  ): Promise<AddressValidation> {
    if (request.networkId !== this.#config.networkId) {
      return { valid: false, reason: 'wrong network' }
    }
    try {
      return {
        valid: true,
        normalizedAddress: normalizeThorMayaAddress(
          request.address,
          this.#config.addressPrefix
        ),
        networkId: this.#config.networkId,
        metadata: { standard: 'Cosmos Bech32' }
      }
    } catch (error) {
      return {
        valid: false,
        networkId: this.#config.networkId,
        reason: error instanceof Error ? error.message : 'invalid address'
      }
    }
  }

  async refreshBalances(
    request: ThorMayaAdapterTypeMap['balanceRequest']
  ): Promise<BalanceSnapshot> {
    const account = assertAccount(request.account, this.#config)
    if (
      request.networkId !== this.#config.networkId ||
      (request.assets?.some(
        (assetId) => assetId !== this.#config.nativeAssetId
      ) ?? false)
    ) {
      throw new ChainAdapterError(
        'unsupported',
        `${this.#config.displayName} wallet balance supports ${this.#config.symbol} only`
      )
    }
    const responses = await Promise.allSettled(
      this.#config.balanceEndpoints.map(async (base) => {
        const url = endpoint(
          base,
          `/cosmos/bank/v1beta1/balances/${encodeURIComponent(account.address)}`
        )
        const response = await this.#context.transport.fetch('node', url, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'error',
          credentials: 'omit',
          signal: AbortSignal.timeout(15_000)
        })
        return {
          source: url.host,
          amount: parseNativeBalance(
            await parseJsonResponse(response, this.#config),
            this.#config
          )
        }
      })
    )
    const available = responses.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : []
    )
    if (available.length === 0) {
      const firstFailure = responses.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      )
      throw new ChainAdapterError(
        'network_unavailable',
        `${this.#config.displayName} balance is unavailable through the configured proxy`,
        { cause: firstFailure?.reason }
      )
    }
    const amount = available.reduce(
      (lowest, candidate) =>
        candidate.amount < lowest ? candidate.amount : lowest,
      available[0].amount
    )
    const agreement = available.every((candidate) => candidate.amount === amount)
    return {
      chainId: this.#config.chainId,
      networkId: this.#config.networkId,
      accountId: account.accountId,
      observedAt: new Date(this.#context.now()).toISOString(),
      balances: [
        {
          assetId: this.#config.nativeAssetId,
          symbol: this.#config.symbol,
          decimals: this.#config.decimals,
          amountAtomic: amount.toString(),
          metadata: {
            sources: available.map((candidate) => candidate.source),
            sourceAgreement: agreement,
            selection: agreement ? 'agreed' : 'conservative-minimum'
          }
        }
      ]
    }
  }

  async refreshHistory(
    request: ThorMayaAdapterTypeMap['historyRequest']
  ): Promise<HistorySnapshot> {
    if (request.networkId !== this.#config.networkId) {
      throw new ChainAdapterError(
        'chain_mismatch',
        `Unsupported ${this.#config.displayName} network`
      )
    }
    const account = assertAccount(request.account, this.#config)
    return {
      chainId: this.#config.chainId,
      networkId: this.#config.networkId,
      accountId: account.accountId,
      observedAt: new Date(this.#context.now()).toISOString(),
      items: [],
      complete: false
    }
  }

  async getReceiveAddress(
    request: ThorMayaAdapterTypeMap['receiveRequest']
  ): Promise<ReceiveAddress> {
    if (request.networkId !== this.#config.networkId) {
      throw new ChainAdapterError(
        'chain_mismatch',
        `Unsupported ${this.#config.displayName} network`
      )
    }
    const account = assertAccount(request.account, this.#config)
    if ((request.addressIndex ?? 0) !== 0) {
      throw new ChainAdapterError(
        'unsupported',
        `${this.#config.displayName} currently exposes its primary receive address only`
      )
    }
    return {
      chainId: this.#config.chainId,
      networkId: this.#config.networkId,
      accountId: account.accountId,
      address: account.address,
      derivationPath: account.derivationPath
    }
  }

  async previewSend(
    request: ThorMayaAdapterTypeMap['sendRequest']
  ): Promise<PreparedTransaction<ThorMayaPreparedData>> {
    if (
      request.networkId !== this.#config.networkId ||
      request.assetId !== this.#config.nativeAssetId
    ) {
      throw new ChainAdapterError(
        'chain_mismatch',
        `Only native ${this.#config.symbol} is configured on ${this.#config.displayName}`
      )
    }
    const source = assertAccount(request.account, this.#config)
    const amount = exactUnsigned(request.amountAtomic, 'send amount')
    if (amount <= 0n) {
      throw new ChainAdapterError(
        'invalid_amount',
        `${this.#config.symbol} amount must be positive`
      )
    }
    const transactionKind =
      request.options?.protocolDeposit === true ? 'deposit' : 'send'
    const memo = request.memo ?? ''
    if (
      Buffer.byteLength(memo, 'utf8') > 512 ||
      (transactionKind === 'deposit' && memo.length === 0)
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        transactionKind === 'deposit'
          ? `${this.#config.displayName} deposits require a bounded protocol memo`
          : `${this.#config.displayName} memo exceeds 512 UTF-8 bytes`
      )
    }
    let logicalRecipient: string
    if (transactionKind === 'send') {
      logicalRecipient = normalizeThorMayaAddress(
        request.to,
        this.#config.addressPrefix
      )
      if (logicalRecipient === source.address) {
        throw new ChainAdapterError(
          'invalid_address',
          `${this.#config.displayName} recipient must differ from the sender`
        )
      }
    } else {
      logicalRecipient = request.to.trim()
      if (!logicalRecipient || logicalRecipient.length > 512) {
        throw new ChainAdapterError(
          'invalid_address',
          `${this.#config.displayName} swap destination is invalid`
        )
      }
    }
    const [state, balanceSnapshot] = await Promise.all([
      this.#planningState(source.address),
      this.refreshBalances({
        networkId: this.#config.networkId,
        account: source,
        assets: [this.#config.nativeAssetId]
      })
    ])
    const nativeBalance = BigInt(
      balanceSnapshot.balances.find(
        (entry) => entry.assetId === this.#config.nativeAssetId
      )?.amountAtomic ?? '0'
    )
    if (nativeBalance < amount + state.nativeFeeAtomic) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `Insufficient ${this.#config.symbol} balance to cover the amount and network fee`
      )
    }
    const gasLimit = BigInt(
      transactionKind === 'deposit'
        ? this.#config.depositGasLimit
        : this.#config.sendGasLimit
    )
    const publicKey = Buffer.from(source.publicKey, 'hex')
    let payload: Uint8Array
    try {
      payload = encodeThorMayaSigningInput({
        config: this.#config,
        transactionKind,
        accountNumber: state.accountNumber,
        sequence: state.sequence,
        gasLimit,
        publicKey,
        signerAddress: source.address,
        ...(transactionKind === 'send'
          ? { recipientAddress: logicalRecipient }
          : {}),
        amountAtomic: amount,
        memo
      })
    } finally {
      publicKey.fill(0)
    }
    const now = this.#context.now()
    return createPreparedTransaction({
      chainId: this.#config.chainId,
      networkId: this.#config.networkId,
      operation: 'send',
      createdAtMs: now,
      expiresAtMs: now + 5 * 60_000,
      intent: {
        from: source.address,
        to: logicalRecipient,
        assetId: this.#config.nativeAssetId,
        amountAtomic: amount.toString(),
        ...(memo ? { memo } : {}),
        fee: {
          assetId: this.#config.nativeAssetId,
          amountAtomic: state.nativeFeeAtomic.toString(),
          maximum: true
        },
        warnings:
          transactionKind === 'deposit'
            ? [
                `${this.#config.displayName} executes this swap as an on-chain MsgDeposit; the native network fee is deducted automatically.`
              ]
            : []
      },
      signing: {
        engine: 'wallet-core',
        format: THOR_MAYA_PREPARED_FORMAT,
        signedFormat: THOR_MAYA_SIGNED_FORMAT,
        key: source.signingKey,
        payload
      },
      chainData: {
        transactionKind,
        protocolChainId: state.protocolChainId,
        accountNumber: state.accountNumber.toString(),
        sequence: state.sequence.toString(),
        gasLimit: gasLimit.toString(),
        nativeFeeAtomic: state.nativeFeeAtomic.toString(),
        publicKeyHex: source.publicKey,
        signerAddress: source.address,
        logicalRecipient
      }
    })
  }

  async previewSweep(): Promise<PreparedTransaction<ThorMayaPreparedData>> {
    throw new ChainAdapterError(
      'unsupported',
      `${this.#config.displayName} native sweeping is not enabled`
    )
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<ThorMayaPreparedData>
  ): Promise<BroadcastResult> {
    const prepared = transaction.prepared
    if (
      prepared.chainId !== this.#config.chainId ||
      prepared.networkId !== this.#config.networkId ||
      transaction.signed.transactionId === undefined
    ) {
      throw new ChainAdapterError(
        'chain_mismatch',
        `The signed transaction is not for ${this.#config.displayName}`
      )
    }
    const verified = verifySignedThorMayaTransaction({
      transaction: prepared,
      config: this.#config,
      encoded: transaction.signed.encoded
    })
    if (
      verified.transactionId !== transaction.signed.transactionId.toUpperCase()
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The native Cosmos transaction hash changed before broadcast'
      )
    }
    let lastNetworkError: unknown = new ChainAdapterError(
      'network_unavailable',
      `${this.#config.displayName} broadcast endpoint is unavailable`
    )
    for (const base of this.#config.balanceEndpoints) {
      const url = endpoint(base, '/cosmos/tx/v1beta1/txs')
      let response: Response
      try {
        response = await this.#context.transport.fetch('broadcast', url, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            tx_bytes: Buffer.from(transaction.signed.encoded).toString('base64'),
            mode: 'BROADCAST_MODE_SYNC'
          }),
          redirect: 'error',
          credentials: 'omit',
          signal: AbortSignal.timeout(20_000)
        })
      } catch (error) {
        lastNetworkError = error
        continue
      }
      if (response.status >= 500 || response.status === 429) {
        lastNetworkError = new ChainAdapterError(
          'network_unavailable',
          `${this.#config.displayName} broadcast node returned HTTP ${response.status}`
        )
        continue
      }
      const body = await boundedJson(
        response,
        this.#config,
        'broadcast response'
      )
      if (!response.ok) {
        throw new ChainAdapterError(
          'broadcast_rejected',
          `${this.#config.displayName} node rejected the signed transaction`,
          { diagnostic: `HTTP ${response.status}` }
        )
      }
      const root = object(body, 'broadcast response')
      const txResponse = object(root.tx_response, 'transaction response')
      const code = exactUnsignedValue(txResponse.code ?? 0, 'broadcast code')
      const returnedHash = txResponse.txhash
      if (
        code !== 0n ||
        typeof returnedHash !== 'string' ||
        returnedHash.toUpperCase() !== verified.transactionId
      ) {
        const rawLog =
          typeof txResponse.raw_log === 'string'
            ? txResponse.raw_log.replaceAll(/\s+/gu, ' ').slice(0, 300)
            : ''
        throw new ChainAdapterError(
          code === 0n ? 'verification_failed' : 'broadcast_rejected',
          code === 0n
            ? `${this.#config.displayName} returned another transaction hash`
            : `${this.#config.displayName} rejected the signed transaction`,
          { diagnostic: rawLog || `Cosmos code ${code}` }
        )
      }
      return {
        transactionId: verified.transactionId,
        acceptedAt: new Date(this.#context.now()).toISOString(),
        endpointClass: 'broadcast',
        metadata: { mode: 'BROADCAST_MODE_SYNC', endpoint: url.host }
      }
    }
    throw lastNetworkError instanceof ChainAdapterError
      ? lastNetworkError
      : new ChainAdapterError(
          'network_unavailable',
          `${this.#config.displayName} broadcast endpoints are unavailable`,
          { cause: lastNetworkError }
        )
  }

  async #planningState(address: string): Promise<NativePlanningState> {
    const responses = await Promise.allSettled(
      this.#config.balanceEndpoints.map(async (base) => {
        const nodeUrl = endpoint(
          base,
          '/cosmos/base/tendermint/v1beta1/node_info'
        )
        const accountUrl = endpoint(
          base,
          `/cosmos/auth/v1beta1/accounts/${encodeURIComponent(address)}`
        )
        const feeUrl = endpoint(base, this.#config.nativeFeePath)
        const [nodeResponse, accountResponse, feeResponse] = await Promise.all([
          this.#context.transport.fetch('node', nodeUrl, {
            method: 'GET',
            headers: { accept: 'application/json' },
            redirect: 'error',
            credentials: 'omit',
            signal: AbortSignal.timeout(15_000)
          }),
          this.#context.transport.fetch('node', accountUrl, {
            method: 'GET',
            headers: { accept: 'application/json' },
            redirect: 'error',
            credentials: 'omit',
            signal: AbortSignal.timeout(15_000)
          }),
          this.#context.transport.fetch('node', feeUrl, {
            method: 'GET',
            headers: { accept: 'application/json' },
            redirect: 'error',
            credentials: 'omit',
            signal: AbortSignal.timeout(15_000)
          })
        ])
        if (!nodeResponse.ok || !feeResponse.ok) {
          throw new ChainAdapterError(
            'network_unavailable',
            `${this.#config.displayName} planning state is unavailable`
          )
        }
        const accountState =
          accountResponse.status === 404
            ? { accountNumber: 0n, sequence: 0n }
            : accountResponse.ok
              ? parseAccountState(
                  await boundedJson(
                    accountResponse,
                    this.#config,
                    'account response'
                  ),
                  address
                )
              : (() => {
                  throw new ChainAdapterError(
                    'network_unavailable',
                    `${this.#config.displayName} account state is unavailable`
                  )
                })()
        return {
          source: nodeUrl.host,
          ...accountState,
          protocolChainId: parseProtocolChainId(
            await boundedJson(nodeResponse, this.#config, 'node info')
          ),
          nativeFeeAtomic: parseNativeFee(
            await boundedJson(feeResponse, this.#config, 'native fee response'),
            this.#config
          )
        }
      })
    )
    const available = responses.flatMap((response) =>
      response.status === 'fulfilled' ? [response.value] : []
    )
    if (available.length === 0) {
      const failure = responses.find(
        (response): response is PromiseRejectedResult =>
          response.status === 'rejected'
      )
      throw new ChainAdapterError(
        'network_unavailable',
        `${this.#config.displayName} account and fee state are unavailable through the configured proxy`,
        { cause: failure?.reason }
      )
    }
    if (
      available.some(
        (state) =>
          state.protocolChainId !== this.#config.protocolChainId ||
          state.accountNumber !== available[0].accountNumber
      )
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        `${this.#config.displayName} nodes disagree on chain or account identity`
      )
    }
    // Tolerate 1-block sequence/fee lag between public endpoints by taking the
    // highest observed account sequence and conservative maximum native fee.
    const latest = available.reduce((best, current) =>
      current.sequence > best.sequence ? current : best
    )
    const conservativeNativeFeeAtomic = available.reduce(
      (maxFee, current) =>
        current.nativeFeeAtomic > maxFee ? current.nativeFeeAtomic : maxFee,
      latest.nativeFeeAtomic
    )
    return {
      ...latest,
      nativeFeeAtomic: conservativeNativeFeeAtomic
    }
  }
}
