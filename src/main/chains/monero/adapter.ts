import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainDescriptor,
  ChainHistoryItem,
  HistorySnapshot,
  ReceiveAddress
} from '../foundation/adapter'
import { defineChainCapabilities } from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import {
  assertPrivacyPreparedResult,
  assertPrivacyWalletAdapterBridge
} from '../foundation/privacyWallet'
import { getMoneroNetwork } from './network'
import type {
  MoneroAdapterTypeMap,
  MoneroBalanceRequest,
  MoneroDeriveRequest,
  MoneroHistoryRequest,
  MoneroPreparedData,
  MoneroPublicAccount,
  MoneroReceiveRequest,
  MoneroSendRequest,
  MoneroSweepRequest
} from './types'
import {
  MONERO_ASSET_ID,
  MONERO_CHAIN_ID,
  MONERO_DECIMALS,
  MONERO_NETWORK_IDS
} from './types'

const CAPABILITIES = defineChainCapabilities([
  'derivePublicAccount',
  'validateAddress',
  'refreshBalances',
  'refreshHistory',
  'getReceiveAddress',
  'previewSend',
  'broadcastPrepared'
])

export const MONERO_DESCRIPTOR: ChainDescriptor = {
  chainId: MONERO_CHAIN_ID,
  displayName: 'Monero',
  networkIds: [...MONERO_NETWORK_IDS],
  capabilities: CAPABILITIES
}

function derivationPath(accountIndex: number): string {
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > 0x7fff_ffff
  ) {
    throw new ChainAdapterError('invalid_request', 'Monero account index is invalid')
  }
  return `m/44'/128'/${accountIndex}'/0/0`
}

function assertAccount(
  account: MoneroPublicAccount,
  networkId: string
): void {
  if (
    account.chainId !== MONERO_CHAIN_ID ||
    account.networkId !== networkId ||
    !account.signingKey ||
    account.signingKey.kind !== 'vault-profile' ||
    account.accountId !== account.signingKey.id ||
    account.derivationPath !== derivationPath(account.accountIndex)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Monero account does not match its opaque native-wallet lease'
    )
  }
}
export class MoneroAdapter implements ChainAdapter<MoneroAdapterTypeMap> {
  readonly descriptor = MONERO_DESCRIPTOR
  readonly #context: ChainAdapterContext

  constructor(context: ChainAdapterContext) {
    assertPrivacyWalletAdapterBridge(context.privacyWallet)
    this.#context = context
  }

  async derivePublicAccount(
    request: MoneroDeriveRequest
  ): Promise<MoneroPublicAccount> {
    getMoneroNetwork(request.networkId)
    if ((request.addressIndex ?? 0) !== 0) {
      throw new ChainAdapterError(
        'unsupported',
        'Monero account derivation exposes the primary address only'
      )
    }
    const path = derivationPath(request.accountIndex)
    const derived = await this.#context.deriver.derivePublicAccount({
      chainId: MONERO_CHAIN_ID,
      networkId: request.networkId,
      engine: 'chain-native',
      key: request.key,
      derivationPath: path,
      coinType: 128,
      options: { recoveryScheme: 'cake-bip39-monero-v1' }
    })
    return {
      chainId: MONERO_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.key.id,
      address: derived.address,
      derivationPath: path,
      signingKey: { ...request.key },
      accountIndex: request.accountIndex,
      metadata: {
        recoveryScheme: 'cake-bip39-monero-v1',
        receiveAddressMode: 'subaddress'
      }
    }
  }

  async validateAddress(request: {
    networkId: string
    address: string
  }): Promise<AddressValidation> {
    getMoneroNetwork(request.networkId)
    const result = await this.#context.privacyWallet!.validateAddress(
      MONERO_CHAIN_ID,
      request.networkId,
      request.address
    )
    return {
      valid: result.valid,
      ...(result.normalizedAddress
        ? { normalizedAddress: result.normalizedAddress }
        : {}),
      ...(result.valid ? { networkId: request.networkId } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.metadata ? { metadata: result.metadata } : {})
    }
  }

  async refreshBalances(request: MoneroBalanceRequest): Promise<BalanceSnapshot> {
    assertAccount(request.account, request.networkId)
    const result = await this.#context.privacyWallet!.refreshBalance(
      request.account.signingKey.id
    )
    return {
      chainId: MONERO_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: result.observedAt,
      ...(result.blockReference
        ? { blockReference: result.blockReference }
        : {}),
      balances: [
        {
          assetId: MONERO_ASSET_ID,
          symbol: 'XMR',
          decimals: MONERO_DECIMALS,
          amountAtomic: result.amountAtomic,
          metadata: {
            unlockedAtomic: result.unlockedAtomic,
            ...(result.metadata ?? {})
          }
        }
      ]
    }
  }

  async refreshHistory(request: MoneroHistoryRequest): Promise<HistorySnapshot> {
    assertAccount(request.account, request.networkId)
    const result = await this.#context.privacyWallet!.refreshHistory(
      request.account.signingKey.id,
      { cursor: request.cursor, limit: request.limit }
    )
    const items: ChainHistoryItem[] = result.items.map((item) => ({
      id: item.transactionId,
      transactionId: item.transactionId,
      status: item.status,
      direction: item.direction,
      assetId: MONERO_ASSET_ID,
      amountAtomic: item.amountAtomic,
      ...(item.counterparty ? { counterparty: item.counterparty } : {}),
      ...(item.blockReference
        ? { blockReference: item.blockReference }
        : {}),
      ...(item.timestamp ? { timestamp: item.timestamp } : {}),
      ...(item.metadata ? { metadata: item.metadata } : {})
    }))
    return {
      chainId: MONERO_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: result.observedAt,
      items,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      complete: result.complete
    }
  }

  async getReceiveAddress(request: MoneroReceiveRequest): Promise<ReceiveAddress> {
    assertAccount(request.account, request.networkId)
    const result = await this.#context.privacyWallet!.getReceiveAddress(
      request.account.signingKey.id,
      request.addressIndex
    )
    return {
      chainId: MONERO_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      address: result.address,
      ...(result.metadata ? { metadata: result.metadata } : {})
    }
  }

  async previewSend(
    request: MoneroSendRequest
  ): Promise<PreparedTransaction<MoneroPreparedData>> {
    assertAccount(request.account, request.networkId)
    if (request.assetId !== MONERO_ASSET_ID) {
      throw new ChainAdapterError('unsupported', 'Monero supports the XMR asset only')
    }
    const prepared = await this.#context.privacyWallet!.prepareSend(
      request.account.signingKey.id,
      {
        to: request.to,
        amountAtomic: request.amountAtomic,
        ...(request.memo ? { memo: request.memo } : {})
      }
    )
    assertPrivacyPreparedResult(prepared)
    if (prepared.amountAtomic !== request.amountAtomic) {
      prepared.payload.fill(0)
      throw new ChainAdapterError(
        'verification_failed',
        'Monero native host prepared a different amount'
      )
    }
    return createPreparedTransaction({
      chainId: MONERO_CHAIN_ID,
      networkId: request.networkId,
      operation: 'send',
      createdAtMs: this.#context.now(),
      expiresAtMs: prepared.expiresAtMs,
      intent: {
        from: request.account.address,
        to: request.to,
        assetId: MONERO_ASSET_ID,
        amountAtomic: request.amountAtomic,
        fee: {
          assetId: MONERO_ASSET_ID,
          amountAtomic: prepared.feeAtomic,
          maximum: true
        },
        warnings: [...prepared.warnings]
      },
      signing: {
        engine: 'external',
        format: prepared.payloadFormat,
        signedFormat: prepared.signedFormat,
        key: { ...request.account.signingKey },
        payload: prepared.payload
      },
      chainData: {
        transactionId: prepared.transactionId,
        payloadFormat: prepared.payloadFormat,
        presentation: {
          assetDecimals: MONERO_DECIMALS,
          feeDecimals: MONERO_DECIMALS,
          feeSymbol: 'XMR'
        }
      }
    })
  }

  async previewSweep(
    _request: MoneroSweepRequest
  ): Promise<PreparedTransaction<MoneroPreparedData>> {
    throw new ChainAdapterError(
      'unsupported',
      'Imported Monero wallet sweeping is not connected to the native signer boundary'
    )
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<MoneroPreparedData>
  ): Promise<BroadcastResult> {
    if (
      transaction.prepared.chainId !== MONERO_CHAIN_ID ||
      transaction.signed.format !== 'monero-pending-tx-metadata-v1' ||
      transaction.prepared.chainData.transactionId !==
        transaction.signed.transactionId
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Monero signed transaction does not match its preview'
      )
    }
    const result = await this.#context.privacyWallet!.broadcast(
      transaction.prepared.signing.key.id,
      {
        encoded: transaction.signed.encoded,
        format: transaction.signed.format,
        expectedTransactionId: transaction.prepared.chainData.transactionId
      }
    )
    return {
      transactionId: result.transactionId,
      acceptedAt: result.acceptedAt,
      endpointClass: 'broadcast',
      ...(result.metadata ? { metadata: result.metadata } : {})
    }
  }
}
