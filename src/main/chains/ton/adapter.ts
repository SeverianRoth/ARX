import { Address, Cell } from '@ton/core'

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
  ReceiveAddress,
  SigningKeyReference
} from '../foundation/adapter'
import {
  assertChainAccountDeriver
} from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import { assertChainTransport } from '../foundation/transport'

import {
  GRAM_SYMBOL,
  TON_CHAIN_ID,
  TON_COIN_TYPE,
  TON_DECIMALS,
  TON_DEFAULT_FEE_SAFETY_BPS,
  TON_DEFAULT_JETTON_ATTACHED_AMOUNT,
  TON_DEFAULT_JETTON_FORWARD_AMOUNT,
  TON_DEFAULT_VALID_FOR_SECONDS,
  TON_MAINNET_ID,
  TON_MAX_VALID_FOR_SECONDS,
  TON_NATIVE_ASSET_ID,
  TON_NETWORK_IDS,
  TON_SEND_MODE_STANDARD,
  TON_SEND_MODE_SWEEP,
  TON_SIGNED_FORMAT,
  TON_SIGNING_FORMAT,
  TON_USDT_ASSET_ID,
  TON_USDT_MAINNET_MASTER,
  TON_WALLET_ID_V4R2,
  TON_WALLET_CORE_PUBLIC_KEY_TYPE_ED25519,
  TON_WALLET_VERSION,
  tonDerivationPath
} from './constants'
import { addressFromRaw, parseTonAddress, tonNetworkIsSupported } from './address'
import {
  buildTonWalletV4R2State,
  createJettonTransferBody,
  createTonCommentCell,
  createTonFeeEstimationBody,
  createTonInternalTransfer,
  createTonWalletV4R2UnsignedBody,
  parseJettonInternalTransferBody,
  parseJettonNotificationBody,
  parseJettonTransferBody,
  tonCellFromBase64,
  tonCellToBase64
} from './codec'
import {
  readTonHistoryPage,
  tonHistoryPosition,
  tonHistoryScope,
  type TonHistoryTransaction
} from './history'
import { parseTonAtomic, TonRpcClient } from './rpc'
import { verifyTonSignedTransaction } from './signing'
import { TON_DESCRIPTOR } from './descriptor'
import type {
  TonAccountSnapshot,
  TonAdapterConfig,
  TonAddressInfo,
  TonJettonDefinition,
  TonJettonWalletSnapshot,
  TonNetworkConfig,
  TonNetworkId,
  TonPreparedData,
  TonPublicAccount,
  TonTypeMap
} from './types'

export { TON_DESCRIPTOR } from './descriptor'

type UnknownObject = Record<string, unknown>

const UINT31_MAX = 0x7fff_ffff
const UINT64_MAX = 0xffff_ffff_ffff_ffffn
const MAX_JETTON_WALLET_ADDRESS_CACHE = 4_096

export const DEFAULT_TON_ADAPTER_CONFIG: TonAdapterConfig = Object.freeze({
  networks: Object.freeze({
    [TON_MAINNET_ID]: Object.freeze({
      id: TON_MAINNET_ID,
      endpoint: 'https://toncenter.com/api/v2/jsonRPC',
      testOnly: false,
      allowBroadcast: true
    })
  }),
  jettons: Object.freeze([
    Object.freeze({
      assetId: TON_USDT_ASSET_ID,
      networkId: TON_MAINNET_ID,
      symbol: 'USDT',
      decimals: 6,
      masterAddress: TON_USDT_MAINNET_MASTER
    })
  ]),
  feeSafetyBps: TON_DEFAULT_FEE_SAFETY_BPS,
  defaultJettonAttachedTonAtomic:
    TON_DEFAULT_JETTON_ATTACHED_AMOUNT.toString(),
  defaultJettonForwardTonAtomic:
    TON_DEFAULT_JETTON_FORWARD_AMOUNT.toString()
})

function isObject(value: unknown): value is UnknownObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function atomicInput(value: string, label: string, allowZero = false): bigint {
  if (!/^(0|[1-9][0-9]*)$/u.test(value) || value.length > 80) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} must be an exact base-unit integer`
    )
  }
  const amount = BigInt(value)
  if (!allowZero && amount === 0n) {
    throw new ChainAdapterError('invalid_amount', `${label} must be positive`)
  }
  return amount
}

function optionBoolean(
  options: JsonObject | undefined,
  key: string
): boolean | undefined {
  const value = options?.[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new ChainAdapterError('invalid_request', `TON option ${key} is invalid`)
  }
  return value
}

function optionInteger(
  options: JsonObject | undefined,
  key: string,
  fallback: number,
  maximum: number
): number {
  const value = options?.[key]
  if (value === undefined) return fallback
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > maximum
  ) {
    throw new ChainAdapterError('invalid_request', `TON option ${key} is invalid`)
  }
  return value
}

function optionAtomic(
  options: JsonObject | undefined,
  key: string,
  fallback: string,
  allowZero = false
): bigint {
  const value = options?.[key]
  if (value === undefined) return atomicInput(fallback, key, allowZero)
  if (typeof value !== 'string') {
    throw new ChainAdapterError('invalid_request', `TON option ${key} is invalid`)
  }
  return atomicInput(value, key, allowZero)
}

function feeWithSafetyMargin(total: bigint, basisPoints: number): bigint {
  return (total * BigInt(basisPoints) + 9_999n) / 10_000n
}

function isoTime(milliseconds: number): string {
  return new Date(milliseconds).toISOString()
}

function rawAddressOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  try {
    return Address.parse(value).toRawString()
  } catch {
    return undefined
  }
}

function messageBodyCell(message: UnknownObject): Cell | undefined {
  const raw =
    typeof message.body === 'string'
      ? message.body
      : isObject(message.msg_data) && typeof message.msg_data.body === 'string'
        ? message.msg_data.body
        : undefined
  if (!raw) return undefined
  try {
    return tonCellFromBase64(raw, 'history message body')
  } catch {
    return undefined
  }
}

function historyMessage(value: unknown): UnknownObject | undefined {
  return isObject(value) ? value : undefined
}

function historyMessages(value: unknown): readonly UnknownObject[] {
  return Array.isArray(value) ? value.filter(isObject) : []
}

function historyTransactionId(transaction: UnknownObject): {
  hash: string
  lt: string
} {
  return tonHistoryPosition(transaction)
}

function historyStatus(
  transaction: UnknownObject
): ChainHistoryItem['status'] {
  const description = isObject(transaction.description)
    ? transaction.description
    : undefined
  return transaction.aborted === true || description?.aborted === true
    ? 'failed'
    : 'confirmed'
}

function historyTimestamp(transaction: UnknownObject): string | undefined {
  const value = transaction.utime ?? transaction.now
  if (!Number.isSafeInteger(value) || (value as number) < 0) return undefined
  return isoTime((value as number) * 1_000)
}

function historyComment(message: UnknownObject | undefined): string | undefined {
  if (!message) return undefined
  if (typeof message.message === 'string' && message.message.length <= 4_096) {
    return message.message
  }
  const data = isObject(message.msg_data) ? message.msg_data : undefined
  return typeof data?.text === 'string' && data.text.length <= 4_096
    ? data.text
    : undefined
}

function remoteHashMatches(localId: string, remote: string): boolean {
  const local = Buffer.from(localId, 'base64url')
  try {
    if (/^(?:0x)?[0-9a-f]{64}$/iu.test(remote)) {
      return local.equals(Buffer.from(remote.replace(/^0x/iu, ''), 'hex'))
    }
    const decoded = Buffer.from(remote, remote.includes('-') || remote.includes('_')
      ? 'base64url'
      : 'base64')
    return decoded.byteLength === 32 && local.equals(decoded)
  } catch {
    return false
  }
}

interface PreparedBuildInput {
  operation: 'send' | 'sweep'
  network: TonNetworkConfig
  account: TonPublicAccount
  signingKey: SigningKeyReference
  destination: TonAddressInfo
  assetId: string
  amountAtomic: bigint
  memo?: string
  options?: JsonObject
  sweep: boolean
}

type TonHistoryStreamContext =
  | { kind: 'owner' }
  | {
      kind: 'jetton'
      assetId: string
      definition: TonJettonDefinition
      wallet: TonJettonWalletSnapshot
    }

export class TonAdapter implements ChainAdapter<TonTypeMap> {
  readonly descriptor = TON_DESCRIPTOR
  readonly #context: ChainAdapterContext
  readonly #config: TonAdapterConfig
  readonly #jettons = new Map<string, TonJettonDefinition>()
  readonly #rpcClients = new Map<TonNetworkId, TonRpcClient>()
  readonly #jettonWalletAddressCache = new Map<string, string>()
  readonly #jettonWalletAddressInFlight = new Map<string, Promise<string>>()

  constructor(
    context: ChainAdapterContext,
    config: TonAdapterConfig = DEFAULT_TON_ADAPTER_CONFIG
  ) {
    assertChainTransport(context.transport)
    assertChainAccountDeriver(context.deriver)
    if (
      !Number.isInteger(config.feeSafetyBps) ||
      config.feeSafetyBps < 10_000 ||
      config.feeSafetyBps > 100_000
    ) {
      throw new ChainAdapterError('invalid_request', 'Gram fee safety margin is invalid')
    }
    const defaultJettonAttachedTonAtomic = atomicInput(
      config.defaultJettonAttachedTonAtomic,
      'Default Jetton attached Gram amount'
    )
    const defaultJettonForwardTonAtomic = atomicInput(
      config.defaultJettonForwardTonAtomic,
      'Default Jetton forward Gram amount'
    )
    if (defaultJettonAttachedTonAtomic <= defaultJettonForwardTonAtomic) {
      throw new ChainAdapterError(
        'invalid_request',
        'Default Jetton attached Gram must exceed the forwarded amount'
      )
    }
    for (const networkId of TON_NETWORK_IDS) {
      const network = config.networks[networkId]
      if (
        !network ||
        network.id !== networkId ||
        network.testOnly ||
        typeof network.endpoint !== 'string' ||
        !network.endpoint.trim() ||
        typeof network.allowBroadcast !== 'boolean'
      ) {
        throw new ChainAdapterError(
          'invalid_request',
          `TON network configuration ${networkId} is missing`
        )
      }
      parseTonAddress(
        network.testOnly
          ? '0QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACkT'
          : 'UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ',
        network
      )
    }
    for (const jetton of config.jettons) {
      if (
        !jetton.assetId.startsWith('ton:jetton:') ||
        !jetton.symbol.trim() ||
        !Number.isInteger(jetton.decimals) ||
        jetton.decimals < 0 ||
        jetton.decimals > 255
      ) {
        throw new ChainAdapterError('invalid_request', 'TON Jetton definition is invalid')
      }
      const network = config.networks[jetton.networkId]
      const master = parseTonAddress(jetton.masterAddress, network)
      if (jetton.assetId !== `ton:jetton:${master.raw}`) {
        throw new ChainAdapterError(
          'invalid_request',
          'TON Jetton asset ID must contain its canonical raw master address'
        )
      }
      const key = this.#jettonKey(jetton.networkId, jetton.assetId)
      if (this.#jettons.has(key)) {
        throw new ChainAdapterError('invalid_request', 'TON Jetton is configured twice')
      }
      this.#jettons.set(key, Object.freeze({ ...jetton }))
    }
    this.#context = Object.freeze({ ...context })
    this.#config = config
  }

  async derivePublicAccount(
    request: TonTypeMap['deriveRequest']
  ): Promise<TonPublicAccount> {
    const network = this.#network(request.networkId)
    if (
      !Number.isInteger(request.accountIndex) ||
      request.accountIndex < 0 ||
      request.accountIndex > UINT31_MAX ||
      (request.addressIndex !== undefined && request.addressIndex !== 0)
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'TON uses a hardened account index and does not support address indices'
      )
    }
    const requestedVersion = request.options?.walletVersion
    if (
      requestedVersion !== undefined &&
      requestedVersion !== TON_WALLET_VERSION
    ) {
      throw new ChainAdapterError(
        'unsupported',
        'This TON adapter deliberately supports Wallet V4R2 only'
      )
    }
    const derivationPath = tonDerivationPath(network.id, request.accountIndex)
    const derived = await this.#context.deriver.derivePublicAccount({
      chainId: TON_CHAIN_ID,
      networkId: network.id,
      engine: 'wallet-core',
      key: request.key,
      derivationPath,
      coinType: TON_COIN_TYPE,
      options: {
        walletVersion: TON_WALLET_VERSION,
        walletId: TON_WALLET_ID_V4R2
      }
    })
    if (
      !derived.publicKey ||
      derived.publicKey.byteLength !== 32 ||
      (derived.publicKeyType !== undefined &&
        derived.publicKeyType !== TON_WALLET_CORE_PUBLIC_KEY_TYPE_ED25519)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON derivation boundary did not return an Ed25519 public key'
      )
    }
    const wallet = buildTonWalletV4R2State(derived.publicKey)
    let reportedAddress: TonAddressInfo
    try {
      // Compare Wallet Core's friendly wrapper through the canonical raw
      // address before applying ARX's mainnet presentation locally.
      reportedAddress = parseTonAddress(
        Address.parse(derived.address).toRawString(),
        network
      )
    } catch (error) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON derivation boundary returned an invalid address',
        { cause: error }
      )
    }
    if (reportedAddress.raw !== wallet.address.toRawString()) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON derivation address does not match the V4R2 state-init'
      )
    }
    const rawAddress = wallet.address.toRawString()
    return {
      chainId: TON_CHAIN_ID,
      networkId: network.id,
      accountId:
        `${TON_CHAIN_ID}:${network.id}:${request.accountIndex}:${rawAddress}`,
      address: wallet.address.toString({
        bounceable: false,
        testOnly: network.testOnly,
        urlSafe: true
      }),
      derivationPath,
      publicKey: Buffer.from(derived.publicKey).toString('hex'),
      rawAddress,
      walletVersion: TON_WALLET_VERSION,
      walletId: TON_WALLET_ID_V4R2,
      stateInitBoc: wallet.stateInitBoc,
      signingKey: { ...request.key },
      metadata: {
        bounceableAddress: wallet.address.toString({
          bounceable: true,
          testOnly: network.testOnly,
          urlSafe: true
        }),
        walletVersion: TON_WALLET_VERSION,
        walletId: TON_WALLET_ID_V4R2,
        stateInitHash: wallet.stateInitCell.hash().toString('hex')
      }
    }
  }

  async validateAddress(
    request: TonTypeMap['addressRequest']
  ): Promise<AddressValidation> {
    let network: TonNetworkConfig
    try {
      network = this.#network(request.networkId)
      const address = parseTonAddress(request.address, network)
      return {
        valid: true,
        normalizedAddress: address.friendly,
        networkId: network.id,
        metadata: {
          rawAddress: address.raw,
          bounceable: address.bounceable,
          networkTagged: address.networkTagged,
          testOnly: network.testOnly,
          bounceableAddress: address.bounceableFriendly,
          nonBounceableAddress: address.nonBounceableFriendly
        }
      }
    } catch (error) {
      if (error instanceof ChainAdapterError) {
        return {
          valid: false,
          networkId: request.networkId,
          reason: error.message
        }
      }
      throw error
    }
  }

  async refreshBalances(
    request: TonTypeMap['balanceRequest']
  ): Promise<BalanceSnapshot> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    const rpc = this.#rpc(network)
    const owner = addressFromRaw(account.rawAddress)
    const accountState = await rpc.getAccount(owner)
    const seqno =
      accountState.state === 'active' ? await rpc.getSeqno(owner) : 0
    const requestedAssets = request.assets?.length
      ? [...new Set(request.assets)]
      : [TON_NATIVE_ASSET_ID]
    const balances: ChainBalance[] = []
    for (const assetId of requestedAssets) {
      if (assetId === TON_NATIVE_ASSET_ID) {
        balances.push({
          assetId: TON_NATIVE_ASSET_ID,
          symbol: GRAM_SYMBOL,
          decimals: TON_DECIMALS,
          amountAtomic: accountState.balanceAtomic.toString(),
          metadata: {
            accountState: accountState.state,
            seqno,
            walletVersion: TON_WALLET_VERSION
          }
        })
        continue
      }
      const jetton = this.#jetton(network.id, assetId)
      const master = Address.parse(jetton.masterAddress)
      const wallet = await rpc.getJettonWallet({ master, owner })
      this.#rememberJettonWalletAddress(
        network.id,
        wallet.ownerRawAddress,
        wallet.masterRawAddress,
        wallet.walletRawAddress
      )
      balances.push({
        assetId: jetton.assetId,
        symbol: jetton.symbol,
        decimals: jetton.decimals,
        amountAtomic: wallet.balanceAtomic.toString(),
        metadata: {
          canonicalMasterRawAddress: wallet.masterRawAddress,
          jettonWalletRawAddress: wallet.walletRawAddress,
          ownerRawAddress: wallet.ownerRawAddress,
          active: wallet.active,
          canonicalMasterValidated: true
        }
      })
    }
    return {
      chainId: TON_CHAIN_ID,
      networkId: network.id,
      accountId: account.accountId,
      observedAt: isoTime(this.#context.now()),
      blockReference:
        accountState.lastTransactionLt && accountState.lastTransactionHash
          ? `${accountState.lastTransactionLt}:${accountState.lastTransactionHash}`
          : undefined,
      balances
    }
  }

  async refreshHistory(
    request: TonTypeMap['historyRequest']
  ): Promise<HistorySnapshot> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    const address = addressFromRaw(account.rawAddress)
    const limit = request.limit ?? 25
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ChainAdapterError('invalid_request', 'TON history limit is invalid')
    }
    const rpc = this.#rpc(network)
    const requestedAssets = request.assets?.length
      ? [...new Set(request.assets)]
      : [TON_NATIVE_ASSET_ID]
    const includeNative = requestedAssets.includes(TON_NATIVE_ASSET_ID)
    const streams: Array<{
      key: string
      address: Address
      context: TonHistoryStreamContext
    }> = []
    if (includeNative) {
      streams.push({
        key: 'owner',
        address,
        context: { kind: 'owner' }
      })
    }
    for (const assetId of requestedAssets) {
      if (assetId === TON_NATIVE_ASSET_ID) continue
      const jetton = this.#jetton(network.id, assetId)
      const wallet = await rpc.getJettonWallet({
        master: Address.parse(jetton.masterAddress),
        owner: address
      })
      this.#rememberJettonWalletAddress(
        network.id,
        wallet.ownerRawAddress,
        wallet.masterRawAddress,
        wallet.walletRawAddress
      )
      streams.push({
        key: `jetton:${assetId}`,
        address: addressFromRaw(wallet.walletRawAddress),
        context: {
          kind: 'jetton',
          assetId,
          definition: jetton,
          wallet
        }
      })
    }
    const page = await readTonHistoryPage({
      rpc,
      streams,
      scope: tonHistoryScope({
        networkId: network.id,
        accountId: account.accountId,
        assets: requestedAssets
      }),
      cursor: request.cursor,
      limit
    })
    const items: ChainHistoryItem[] = []
    const itemIds = new Set<string>()
    for (const record of page.records) {
      const transaction = record.transaction as UnknownObject
      const id = record.position
      const inMessage = historyMessage(transaction.in_msg)
      const outMessages = historyMessages(transaction.out_msgs)
      const parsed =
        record.stream.context.kind === 'owner'
          ? this.#nativeHistoryItems(
            transaction,
            id.hash,
            account.rawAddress,
            inMessage,
            outMessages
          )
          : await this.#jettonHistoryItems({
              rpc,
              network,
              ownerRawAddress: account.rawAddress,
              transaction,
              transactionId: id.hash,
              transactionLt: id.lt,
              inMessage,
              outMessages,
              stream: record.stream.context
            })
      for (const item of parsed) {
        if (!itemIds.has(item.id)) {
          itemIds.add(item.id)
          items.push(item)
        }
      }
    }
    return {
      chainId: TON_CHAIN_ID,
      networkId: network.id,
      accountId: account.accountId,
      observedAt: isoTime(this.#context.now()),
      items,
      nextCursor: page.nextCursor,
      complete: page.complete
    }
  }

  async getReceiveAddress(
    request: TonTypeMap['receiveRequest']
  ): Promise<ReceiveAddress> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    if (request.addressIndex !== undefined && request.addressIndex !== 0) {
      throw new ChainAdapterError(
        'unsupported',
        'TON V4R2 exposes one receive address per derived account'
      )
    }
    const address = addressFromRaw(account.rawAddress)
    return {
      chainId: TON_CHAIN_ID,
      networkId: network.id,
      accountId: account.accountId,
      address: address.toString({
        bounceable: false,
        testOnly: network.testOnly,
        urlSafe: true
      }),
      derivationPath: account.derivationPath,
      metadata: {
        rawAddress: account.rawAddress,
        bounceableAddress: address.toString({
          bounceable: true,
          testOnly: network.testOnly,
          urlSafe: true
        }),
        walletVersion: account.walletVersion,
        stateInitBoc: account.stateInitBoc
      }
    }
  }

  async previewSend(
    request: TonTypeMap['sendRequest']
  ): Promise<PreparedTransaction<TonPreparedData>> {
    const network = this.#network(request.networkId)
    const account = this.#account(request.account, network)
    const destination = parseTonAddress(request.to, network)
    return await this.#prepare({
      operation: 'send',
      network,
      account,
      signingKey: account.signingKey,
      destination,
      assetId: request.assetId,
      amountAtomic: atomicInput(request.amountAtomic, 'TON send amount'),
      memo: request.memo,
      options: request.options,
      sweep: false
    })
  }

  async previewSweep(
    request: TonTypeMap['sweepRequest']
  ): Promise<PreparedTransaction<TonPreparedData>> {
    const network = this.#network(request.networkId)
    const destinationAccount = this.#account(
      request.destinationAccount,
      network
    )
    const accountIndex = optionInteger(
      request.options,
      'accountIndex',
      0,
      UINT31_MAX
    )
    const sourceAccount = await this.derivePublicAccount({
      networkId: network.id,
      key: request.sourceKey,
      accountIndex,
      addressIndex: 0
    })
    if (sourceAccount.rawAddress === destinationAccount.rawAddress) {
      throw new ChainAdapterError(
        'invalid_request',
        'TON sweep source and destination must differ'
      )
    }
    const destination = parseTonAddress(destinationAccount.address, network)
    return await this.#prepare({
      operation: 'sweep',
      network,
      account: sourceAccount,
      signingKey: request.sourceKey,
      destination,
      assetId: request.assetId,
      amountAtomic: 0n,
      memo: request.memo,
      options: request.options,
      sweep: true
    })
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<TonPreparedData>
  ): Promise<BroadcastResult> {
    const prepared = transaction.prepared
    const network = this.#network(prepared.networkId)
    const now = this.#context.now()
    if (
      now >= prepared.expiresAtMs ||
      (prepared.chainData.seqno !== 0 &&
        Math.floor(now / 1_000) > prepared.chainData.validUntil)
    ) {
      throw new ChainAdapterError(
        'preview_expired',
        'The TON message expired before broadcast'
      )
    }
    const verified = verifyTonSignedTransaction({
      prepared,
      signed: transaction.signed
    })
    if (!network.allowBroadcast) {
      throw new ChainAdapterError(
        'network_policy_violation',
        'TON mainnet broadcasting remains disabled until integration verification',
        { chainId: TON_CHAIN_ID, networkId: network.id }
      )
    }
    const rpc = this.#rpc(network)
    const sender = addressFromRaw(prepared.chainData.senderRawAddress)
    const current = await rpc.getAccount(sender)
    const currentSeqno =
      current.state === 'active' ? await rpc.getSeqno(sender) : 0
    if (
      current.state !== prepared.chainData.accountState ||
      currentSeqno !== prepared.chainData.seqno
    ) {
      throw new ChainAdapterError(
        'stale_state',
        'The TON account state or seqno changed after preview'
      )
    }
    const requiredTonAtomic = atomicInput(
      prepared.chainData.requiredTonAtomic,
      'Prepared required Gram',
      true
    )
    if (current.balanceAtomic < requiredTonAtomic) {
      throw new ChainAdapterError(
        'stale_state',
        'The Gram balance no longer covers the prepared amount and fees'
      )
    }
    if (
      prepared.operation === 'sweep' &&
      prepared.chainData.messageKind === 'native' &&
      current.balanceAtomic.toString() !== prepared.chainData.senderBalanceAtomic
    ) {
      throw new ChainAdapterError(
        'stale_state',
        'The Gram balance changed after the sweep preview'
      )
    }
    if (
      prepared.chainData.messageKind === 'jetton' &&
      prepared.chainData.jettonMasterRawAddress &&
      prepared.chainData.jettonWalletRawAddress &&
      prepared.chainData.jettonBalanceAtomic
    ) {
      const currentJetton = await rpc.getJettonWallet({
        master: addressFromRaw(prepared.chainData.jettonMasterRawAddress),
        owner: sender
      })
      const preparedJettonAmount = atomicInput(
        prepared.intent.amountAtomic,
        'Prepared Jetton amount'
      )
      if (
        currentJetton.walletRawAddress !==
          prepared.chainData.jettonWalletRawAddress ||
        currentJetton.balanceAtomic < preparedJettonAmount ||
        (prepared.operation === 'sweep' &&
          currentJetton.balanceAtomic.toString() !==
            prepared.chainData.jettonBalanceAtomic)
      ) {
        throw new ChainAdapterError(
          'stale_state',
          'The canonical Jetton wallet or balance changed after preview'
        )
      }
    }
    if (
      prepared.chainData.messageKind === 'native' &&
      prepared.chainData.bounce
    ) {
      const currentDestination = await rpc.getAccount(
        addressFromRaw(prepared.chainData.recipientRawAddress)
      )
      if (currentDestination.state !== 'active') {
        throw new ChainAdapterError(
          'stale_state',
          'The bounceable TON recipient is no longer active'
        )
      }
    }
    const remoteHash = await rpc.sendBoc(verified.boc)
    if (!remoteHashMatches(verified.transactionId, remoteHash)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON endpoint returned a different external-message hash'
      )
    }
    return {
      transactionId: verified.transactionId,
      acceptedAt: isoTime(this.#context.now()),
      endpointClass: 'broadcast',
      metadata: {
        locallyVerified: true,
        remoteHash,
        remoteHashVerified: true
      }
    }
  }

  async #prepare(
    input: PreparedBuildInput
  ): Promise<PreparedTransaction<TonPreparedData>> {
    const rpc = this.#rpc(input.network)
    const sender = addressFromRaw(input.account.rawAddress)
    const senderState = await rpc.getAccount(sender)
    if (senderState.state === 'frozen') {
      throw new ChainAdapterError(
        'stale_state',
        'A frozen TON account cannot send transactions'
      )
    }
    const seqno =
      senderState.state === 'active' ? await rpc.getSeqno(sender) : 0
    const destinationAddress = addressFromRaw(input.destination.raw)
    const destinationState = await rpc.getAccount(destinationAddress)
    const explicitBounce = optionBoolean(input.options, 'bounce')
    const isNativeTransfer = input.assetId === TON_NATIVE_ASSET_ID
    if (!isNativeTransfer && explicitBounce !== undefined) {
      throw new ChainAdapterError(
        'invalid_request',
        'Jetton transfers always bounce to the verified Jetton wallet'
      )
    }
    if (
      explicitBounce !== undefined &&
      input.destination.bounceable !== null &&
      explicitBounce !== input.destination.bounceable
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'The TON bounce option conflicts with the user-friendly address flag'
      )
    }
    let bounce =
      explicitBounce ??
      input.destination.bounceable ??
      (destinationState.state === 'active')
    if (input.sweep) bounce = false
    const allowUninitializedBounce =
      optionBoolean(input.options, 'allowUninitializedBounce') ?? false
    if (
      isNativeTransfer &&
      bounce &&
      destinationState.state !== 'active' &&
      !allowUninitializedBounce
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'A bounceable Gram transfer to an uninitialized account is blocked'
      )
    }
    const validForSeconds = optionInteger(
      input.options,
      'validForSeconds',
      TON_DEFAULT_VALID_FOR_SECONDS,
      TON_MAX_VALID_FOR_SECONDS
    )
    if (validForSeconds < 30) {
      throw new ChainAdapterError(
        'invalid_request',
        'TON message validity must be at least 30 seconds'
      )
    }
    const createdAtMs = this.#context.now()
    const wallClockValidUntil =
      Math.floor(createdAtMs / 1_000) + validForSeconds
    const expiresAtMs = wallClockValidUntil * 1_000
    const validUntil = seqno === 0 ? 0xffff_ffff : wallClockValidUntil
    let transferAmount = input.amountAtomic
    let attachedTonAtomic = input.amountAtomic
    let internalDestination = destinationAddress
    let body = createTonCommentCell(input.memo)
    let sendMode = input.sweep
      ? TON_SEND_MODE_SWEEP
      : TON_SEND_MODE_STANDARD
    let jetton: TonJettonDefinition | undefined
    let jettonWallet: TonJettonWalletSnapshot | undefined
    let forwardTonAtomic: bigint | undefined
    let queryId: bigint | undefined

    if (!isNativeTransfer) {
      jetton = this.#jetton(input.network.id, input.assetId)
      jettonWallet = await rpc.getJettonWallet({
        master: Address.parse(jetton.masterAddress),
        owner: sender
      })
      if (!jettonWallet.active) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'The canonical Jetton wallet is not deployed'
        )
      }
      transferAmount = input.sweep
        ? jettonWallet.balanceAtomic
        : input.amountAtomic
      if (transferAmount <= 0n || jettonWallet.balanceAtomic < transferAmount) {
        throw new ChainAdapterError(
          'insufficient_balance',
          `Insufficient ${jetton.symbol} balance`
        )
      }
      attachedTonAtomic = optionAtomic(
        input.options,
        'jettonAttachedTonAtomic',
        this.#config.defaultJettonAttachedTonAtomic
      )
      forwardTonAtomic = optionAtomic(
        input.options,
        'jettonForwardTonAtomic',
        this.#config.defaultJettonForwardTonAtomic
      )
      if (attachedTonAtomic <= forwardTonAtomic) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'Jetton attached Gram must exceed the forwarded notification amount'
        )
      }
      queryId = optionAtomic(
        input.options,
        'queryId',
        (BigInt(createdAtMs) * 1_000n + BigInt(seqno)).toString(),
        true
      )
      if (queryId > UINT64_MAX) {
        throw new ChainAdapterError('invalid_request', 'Jetton query ID exceeds uint64')
      }
      internalDestination = addressFromRaw(jettonWallet.walletRawAddress)
      bounce = true
      sendMode = TON_SEND_MODE_STANDARD
      body = createJettonTransferBody({
        queryId,
        amountAtomic: transferAmount,
        destinationOwner: destinationAddress,
        responseDestination: sender,
        forwardTonAtomic,
        comment: input.memo
      })
    } else if (input.sweep) {
      attachedTonAtomic = 0n
    } else if (senderState.balanceAtomic < input.amountAtomic) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Insufficient Gram balance'
      )
    }

    const internalMessage = createTonInternalTransfer({
      destination: internalDestination,
      valueAtomic: attachedTonAtomic,
      bounce,
      body
    })
    const unsignedBody = createTonWalletV4R2UnsignedBody({
      validUntil,
      seqno,
      sendMode,
      internalMessage
    })
    const wallet = buildTonWalletV4R2State(
      Buffer.from(input.account.publicKey, 'hex'),
      input.account.walletId
    )
    const fee = await rpc.estimateFee({
      address: sender,
      bodyBoc: tonCellToBase64(createTonFeeEstimationBody(unsignedBody)),
      initCodeBoc: seqno === 0 ? wallet.codeBoc : undefined,
      initDataBoc: seqno === 0 ? wallet.dataBoc : undefined
    })
    const maximumFeeAtomic = feeWithSafetyMargin(
      fee.totalAtomic,
      this.#config.feeSafetyBps
    )
    const maximumFeeOption = input.options?.maximumFeeAtomic
    if (
      maximumFeeOption !== undefined &&
      (typeof maximumFeeOption !== 'string' ||
        maximumFeeAtomic >
          atomicInput(maximumFeeOption, 'Maximum Gram fee', true))
    ) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The buffered Gram fee exceeds the requested maximum'
      )
    }
    const requiredTon =
      input.assetId === TON_NATIVE_ASSET_ID && !input.sweep
        ? input.amountAtomic + maximumFeeAtomic
        : attachedTonAtomic + maximumFeeAtomic
    if (senderState.balanceAtomic < requiredTon) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Insufficient Gram for the transfer, storage, and forward fees'
      )
    }
    if (input.sweep && input.assetId === TON_NATIVE_ASSET_ID) {
      if (senderState.balanceAtomic <= maximumFeeAtomic) {
        throw new ChainAdapterError(
          'insufficient_balance',
          'Insufficient Gram to pay the sweep fee'
        )
      }
      transferAmount = senderState.balanceAtomic - maximumFeeAtomic
    }
    const warnings: string[] = [
      'Fee is a buffered node estimate; final Gram fees are protocol-determined.'
    ]
    if (!input.destination.networkTagged) {
      warnings.push('Raw TON addresses do not carry a mainnet/testnet safety tag.')
    }
    if (isNativeTransfer && bounce && destinationState.state !== 'active') {
      warnings.push('Recipient is uninitialized; this message may bounce.')
    }
    if (seqno === 0) {
      warnings.push(
        'Wallet V4R2 deployment uses valid_until=0xffffffff; ARX preview expiry remains enforced.'
      )
    }
    if (input.sweep) {
      warnings.push(
        input.assetId === TON_NATIVE_ASSET_ID
          ? 'Sweep uses send mode 128 and the final received amount can differ with fees.'
          : 'Jetton sweep leaves Gram needed for fees and storage in the owner wallet.'
      )
    }
    const chainData: TonPreparedData = {
      walletVersion: TON_WALLET_VERSION,
      walletId: input.account.walletId,
      publicKeyHex: input.account.publicKey,
      senderRawAddress: input.account.rawAddress,
      recipientRawAddress: input.destination.raw,
      seqno,
      accountState: senderState.state,
      validUntil,
      bounce,
      sendMode,
      messageKind: jetton ? 'jetton' : 'native',
      unsignedBodyBoc: tonCellToBase64(unsignedBody),
      stateInitBoc: seqno === 0 ? wallet.stateInitBoc : null,
      stateInitCodeBoc: seqno === 0 ? wallet.codeBoc : null,
      stateInitDataBoc: seqno === 0 ? wallet.dataBoc : null,
      senderBalanceAtomic: senderState.balanceAtomic.toString(),
      requiredTonAtomic: requiredTon.toString(),
      attachedTonAtomic: attachedTonAtomic.toString(),
      estimatedFeeAtomic: fee.totalAtomic.toString(),
      maximumFeeAtomic: maximumFeeAtomic.toString(),
      storageFeeAtomic: fee.storageAtomic.toString(),
      forwardFeeAtomic: fee.forwardAtomic.toString(),
      gasFeeAtomic: fee.gasAtomic.toString(),
      inboundForwardFeeAtomic: fee.inboundForwardAtomic.toString(),
      jettonAssetId: jetton?.assetId ?? null,
      jettonMasterRawAddress: jetton
        ? Address.parse(jetton.masterAddress).toRawString()
        : null,
      jettonWalletRawAddress: jettonWallet?.walletRawAddress ?? null,
      jettonForwardTonAtomic: forwardTonAtomic?.toString() ?? null,
      jettonBalanceAtomic: jettonWallet?.balanceAtomic.toString() ?? null,
      queryId: queryId?.toString() ?? null
    }
    return createPreparedTransaction({
      chainId: TON_CHAIN_ID,
      networkId: input.network.id,
      operation: input.operation,
      createdAtMs,
      expiresAtMs,
      intent: {
        from: input.account.address,
        to: input.destination.friendly,
        assetId: input.assetId,
        amountAtomic: transferAmount.toString(),
        memo: input.memo,
        fee: {
          assetId: TON_NATIVE_ASSET_ID,
          amountAtomic: maximumFeeAtomic.toString(),
          maximum: true
        },
        warnings
      },
      signing: {
        engine: 'chain-native',
        format: TON_SIGNING_FORMAT,
        signedFormat: TON_SIGNED_FORMAT,
        key: { ...input.signingKey },
        payload: Uint8Array.from(unsignedBody.hash())
      },
      chainData
    })
  }

  #jettonWalletAddressKey(
    networkId: TonNetworkId,
    ownerRawAddress: string,
    masterRawAddress: string
  ): string {
    return `${networkId}\0${ownerRawAddress}\0${masterRawAddress}`
  }

  #rememberJettonWalletAddress(
    networkId: TonNetworkId,
    ownerRawAddress: string,
    masterRawAddress: string,
    walletRawAddress: string
  ): void {
    const key = this.#jettonWalletAddressKey(
      networkId,
      ownerRawAddress,
      masterRawAddress
    )
    if (this.#jettonWalletAddressCache.has(key)) {
      this.#jettonWalletAddressCache.delete(key)
    } else if (
      this.#jettonWalletAddressCache.size >= MAX_JETTON_WALLET_ADDRESS_CACHE
    ) {
      const oldest = this.#jettonWalletAddressCache.keys().next().value
      if (oldest !== undefined) this.#jettonWalletAddressCache.delete(oldest)
    }
    this.#jettonWalletAddressCache.set(key, walletRawAddress)
  }

  async #cachedJettonWalletAddress(
    networkId: TonNetworkId,
    rpc: TonRpcClient,
    masterRawAddress: string,
    owner: Address
  ): Promise<string> {
    const ownerRaw = owner.toRawString()
    const key = this.#jettonWalletAddressKey(
      networkId,
      ownerRaw,
      masterRawAddress
    )
    const cached = this.#jettonWalletAddressCache.get(key)
    if (cached !== undefined) return cached
    let pending = this.#jettonWalletAddressInFlight.get(key)
    if (!pending) {
      pending = rpc
        .getJettonWalletAddress(addressFromRaw(masterRawAddress), owner)
        .then((wallet) => {
          const raw = wallet.toRawString()
          this.#rememberJettonWalletAddress(
            networkId,
            ownerRaw,
            masterRawAddress,
            raw
          )
          return raw
        })
        .finally(() => {
          if (this.#jettonWalletAddressInFlight.get(key) === pending) {
            this.#jettonWalletAddressInFlight.delete(key)
          }
        })
      this.#jettonWalletAddressInFlight.set(key, pending)
    }
    return await pending
  }

  async #jettonHistoryItems(options: {
    rpc: TonRpcClient
    network: TonNetworkConfig
    ownerRawAddress: string
    transaction: TonHistoryTransaction
    transactionId: string
    transactionLt: string
    inMessage: UnknownObject | undefined
    outMessages: readonly UnknownObject[]
    stream: Extract<TonHistoryStreamContext, { kind: 'jetton' }>
  }): Promise<ChainHistoryItem[]> {
    const inMessage = options.inMessage
    if (
      !inMessage ||
      rawAddressOrUndefined(inMessage.destination) !==
        options.stream.wallet.walletRawAddress
    ) {
      return []
    }
    const body = messageBodyCell(inMessage)
    if (!body) return []
    const sourceRawAddress = rawAddressOrUndefined(inMessage.source)
    if (!sourceRawAddress) return []
    const status = historyStatus(options.transaction as UnknownObject)
    const canonicalWalletForOwner = (owner: Address): Promise<string> =>
      this.#cachedJettonWalletAddress(
        options.network.id,
        options.rpc,
        options.stream.wallet.masterRawAddress,
        owner
      )
    if (sourceRawAddress === options.ownerRawAddress) {
      const transfer = parseJettonTransferBody(body)
      if (!transfer) return []
      if (status === 'confirmed') {
        const recipientWalletRaw = await canonicalWalletForOwner(
          transfer.destination
        )
        const emitted = options.outMessages.some((message) => {
          if (
            rawAddressOrUndefined(message.source) !==
              options.stream.wallet.walletRawAddress ||
            rawAddressOrUndefined(message.destination) !== recipientWalletRaw
          ) {
            return false
          }
          const emittedBody = messageBodyCell(message)
          const internal = emittedBody
            ? parseJettonInternalTransferBody(emittedBody)
            : null
          return (
            internal !== null &&
            internal.queryId === transfer.queryId &&
            internal.amountAtomic === transfer.amountAtomic &&
            internal.from.toRawString() === options.ownerRawAddress &&
            internal.responseAddress.equals(transfer.responseDestination) &&
            internal.forwardTonAtomic === transfer.forwardTonAtomic &&
            internal.forwardPayloadHash === transfer.forwardPayloadHash
          )
        })
        if (!emitted) return []
      }
      return [{
        id: `${options.transactionId}:${options.stream.assetId}:sent`,
        transactionId: options.transactionId,
        status,
        direction: 'sent',
        assetId: options.stream.assetId,
        amountAtomic: transfer.amountAtomic.toString(),
        counterparty: transfer.destination.toString({
          bounceable: false,
          testOnly: options.network.testOnly,
          urlSafe: true
        }),
        blockReference: options.transactionLt,
        timestamp: historyTimestamp(options.transaction as UnknownObject),
        metadata: {
          symbol: options.stream.definition.symbol,
          canonicalMasterRawAddress: options.stream.wallet.masterRawAddress,
          canonicalWalletRawAddress: options.stream.wallet.walletRawAddress,
          canonicalOwnerRawAddress: options.stream.wallet.ownerRawAddress,
          canonicalWalletValidated: true,
          queryId: transfer.queryId.toString(),
          forwardTonAtomic: transfer.forwardTonAtomic.toString(),
          comment: transfer.comment ?? null,
          sourceStream: 'jetton-wallet'
        }
      }]
    }
    const internal = parseJettonInternalTransferBody(body)
    if (!internal) return []
    const mint =
      sourceRawAddress === options.stream.wallet.masterRawAddress
    if (!mint) {
      const expectedSource = await canonicalWalletForOwner(internal.from)
      if (expectedSource !== sourceRawAddress) return []
    }
    if (status === 'confirmed' && internal.forwardTonAtomic > 0n) {
      const notified = options.outMessages.some((message) => {
        if (
          rawAddressOrUndefined(message.source) !==
            options.stream.wallet.walletRawAddress ||
          rawAddressOrUndefined(message.destination) !== options.ownerRawAddress
        ) {
          return false
        }
        const notificationBody = messageBodyCell(message)
        const notification = notificationBody
          ? parseJettonNotificationBody(notificationBody)
          : null
        return (
          notification !== null &&
          notification.queryId === internal.queryId &&
          notification.amountAtomic === internal.amountAtomic &&
          notification.sender.equals(internal.from) &&
          notification.forwardPayloadHash === internal.forwardPayloadHash
        )
      })
      if (!notified) return []
    }
    return [{
      id: `${options.transactionId}:${options.stream.assetId}:received`,
      transactionId: options.transactionId,
      status,
      direction: 'received',
      assetId: options.stream.assetId,
      amountAtomic: internal.amountAtomic.toString(),
      counterparty: internal.from.toString({
        bounceable: false,
        testOnly: options.network.testOnly,
        urlSafe: true
      }),
      blockReference: options.transactionLt,
      timestamp: historyTimestamp(options.transaction as UnknownObject),
      metadata: {
        symbol: options.stream.definition.symbol,
        canonicalMasterRawAddress: options.stream.wallet.masterRawAddress,
        canonicalWalletRawAddress: options.stream.wallet.walletRawAddress,
        canonicalOwnerRawAddress: options.stream.wallet.ownerRawAddress,
        canonicalWalletValidated: true,
        canonicalSourceWalletValidated: true,
        mint,
        queryId: internal.queryId.toString(),
        forwardTonAtomic: internal.forwardTonAtomic.toString(),
        comment: internal.comment ?? null,
        sourceStream: 'jetton-wallet'
      }
    }]
  }

  #nativeHistoryItems(
    transaction: UnknownObject,
    transactionId: string,
    accountRaw: string,
    inMessage: UnknownObject | undefined,
    outMessages: readonly UnknownObject[]
  ): ChainHistoryItem[] {
    const incomingSourceCandidate = rawAddressOrUndefined(inMessage?.source)
    const incomingValueCandidate = inMessage
      ? parseTonAtomic(inMessage.value ?? '0', 'history amount')
      : 0n
    const incoming =
      inMessage &&
      incomingSourceCandidate &&
      incomingValueCandidate > 0n &&
      rawAddressOrUndefined(inMessage.destination) === accountRaw
        ? inMessage
        : undefined
    const outgoing = outMessages.filter(
      (message) => rawAddressOrUndefined(message.source) === accountRaw
    )
    if (!incoming && outgoing.length === 0) return []
    const incomingSource = rawAddressOrUndefined(incoming?.source)
    const id = historyTransactionId(transaction)
    const feeAtomic = parseTonAtomic(transaction.fee ?? '0', 'history fee')
    const storageFeeAtomic = parseTonAtomic(
      transaction.storage_fee ?? '0',
      'history storage fee'
    )
    const otherFeeAtomic = parseTonAtomic(
      transaction.other_fee ?? '0',
      'history other fee'
    )
    const messages =
      outgoing.length > 0
        ? outgoing.map((message, index) => ({
            message,
            direction: (incoming ? 'self' : 'sent') as ChainHistoryItem['direction'],
            suffix: index === 0 ? '' : `:out-${index}`
          }))
        : [{
            message: incoming as UnknownObject,
            direction: 'received' as const,
            suffix: ''
          }]
    return messages.map(({ message, direction, suffix }) => {
      const amountAtomic = parseTonAtomic(
        message.value ?? '0',
        'history amount'
      )
      return {
        id: `${transactionId}:${TON_NATIVE_ASSET_ID}${suffix}`,
        transactionId,
        status: historyStatus(transaction),
        direction,
        assetId: TON_NATIVE_ASSET_ID,
        amountAtomic: amountAtomic.toString(),
        counterparty:
          direction === 'received'
            ? incomingSource
            : rawAddressOrUndefined(message.destination),
        blockReference: id.lt,
        timestamp: historyTimestamp(transaction),
        metadata: {
          feeAtomic: feeAtomic.toString(),
          storageFeeAtomic: storageFeeAtomic.toString(),
          otherFeeAtomic: otherFeeAtomic.toString(),
          comment: historyComment(message) ?? null
        }
      }
    })
  }

  #network(networkId: string): TonNetworkConfig {
    if (!tonNetworkIsSupported(networkId)) {
      throw new ChainAdapterError('unsupported', `TON network ${networkId} is unsupported`, {
        chainId: TON_CHAIN_ID,
        networkId
      })
    }
    return this.#config.networks[networkId]
  }

  #account(
    account: TonPublicAccount,
    network: TonNetworkConfig
  ): TonPublicAccount {
    const derivationMatch = account.derivationPath.match(
      /\/(0|[1-9][0-9]*)'$/u
    )
    const accountIndex = derivationMatch ? Number(derivationMatch[1]) : -1
    if (
      account.chainId !== TON_CHAIN_ID ||
      account.networkId !== network.id ||
      account.walletVersion !== TON_WALLET_VERSION ||
      account.walletId !== TON_WALLET_ID_V4R2 ||
      !/^[0-9a-f]{64}$/u.test(account.publicKey) ||
      !account.signingKey?.id ||
      !Number.isSafeInteger(accountIndex) ||
      accountIndex < 0 ||
      accountIndex > UINT31_MAX ||
      account.derivationPath !== tonDerivationPath(network.id, accountIndex) ||
      account.accountId !==
        `${TON_CHAIN_ID}:${network.id}:${accountIndex}:${account.rawAddress}`
    ) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'The TON account does not match this adapter and network'
      )
    }
    const wallet = buildTonWalletV4R2State(Buffer.from(account.publicKey, 'hex'))
    const address = parseTonAddress(account.address, network)
    if (
      address.raw !== account.rawAddress ||
      wallet.address.toRawString() !== account.rawAddress ||
      wallet.stateInitBoc !== account.stateInitBoc
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The TON public account does not match its V4R2 state-init'
      )
    }
    return account
  }

  #rpc(network: TonNetworkConfig): TonRpcClient {
    let client = this.#rpcClients.get(network.id)
    if (!client) {
      client = new TonRpcClient(this.#context.transport, network)
      this.#rpcClients.set(network.id, client)
    }
    return client
  }

  #jettonKey(networkId: TonNetworkId, assetId: string): string {
    return `${networkId}\u0000${assetId}`
  }

  #jetton(networkId: TonNetworkId, assetId: string): TonJettonDefinition {
    const jetton = this.#jettons.get(this.#jettonKey(networkId, assetId))
    if (!jetton) {
      throw new ChainAdapterError(
        'unsupported',
        'The Jetton is not in the trusted network allowlist'
      )
    }
    return jetton
  }
}

export function createTonAdapter(
  context: ChainAdapterContext,
  config: TonAdapterConfig = DEFAULT_TON_ADAPTER_CONFIG
): TonAdapter {
  return new TonAdapter(context, config)
}
