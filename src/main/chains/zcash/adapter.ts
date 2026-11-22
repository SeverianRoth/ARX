import type {
  AddressValidation,
  AddressValidationRequest,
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
import { getZcashNetwork, ZCASH_NETWORK_IDS } from './network'
import type {
  ZcashAdapterTypeMap,
  ZcashBalanceRequest,
  ZcashDeriveRequest,
  ZcashHistoryRequest,
  ZcashPreparedData,
  ZcashPublicAccount,
  ZcashReceiveRequest,
  ZcashSendRequest,
  ZcashSweepRequest
} from './types'
import {
  ZCASH_ASSET_ID,
  ZCASH_CHAIN_ID,
  ZCASH_DECIMALS,
  ZCASH_TRANSPARENT_ASSET_ID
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

export const ZCASH_DESCRIPTOR: ChainDescriptor = {
  chainId: ZCASH_CHAIN_ID,
  displayName: 'Zcash',
  networkIds: [...ZCASH_NETWORK_IDS],
  capabilities: CAPABILITIES
}

function derivationPath(accountIndex: number): string {
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > 0x7fff_ffff
  ) {
    throw new ChainAdapterError('invalid_request', 'Zcash account index is invalid')
  }
  return `m/32'/133'/${accountIndex}'`
}

function assertAccount(account: ZcashPublicAccount, networkId: string): void {
  if (
    account.chainId !== ZCASH_CHAIN_ID ||
    account.networkId !== networkId ||
    !account.signingKey ||
    account.signingKey.kind !== 'vault-profile' ||
    account.accountId !== account.signingKey.id ||
    account.derivationPath !== derivationPath(account.accountIndex)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Zcash account does not match its opaque native-wallet lease'
    )
  }
}

export class ZcashAdapter implements ChainAdapter<ZcashAdapterTypeMap> {
  readonly descriptor = ZCASH_DESCRIPTOR
  readonly #context: ChainAdapterContext

  constructor(context: ChainAdapterContext) {
    assertPrivacyWalletAdapterBridge(context.privacyWallet)
    this.#context = context
  }

  async derivePublicAccount(
    request: ZcashDeriveRequest
  ): Promise<ZcashPublicAccount> {
    getZcashNetwork(request.networkId)
    if ((request.addressIndex ?? 0) !== 0) {
      throw new ChainAdapterError(
        'unsupported',
        'Zcash account derivation exposes the primary Unified Address only'
      )
    }
    const path = derivationPath(request.accountIndex)
    const derived = await this.#context.deriver.derivePublicAccount({
      chainId: ZCASH_CHAIN_ID,
      networkId: request.networkId,
      engine: 'chain-native',
      key: request.key,
      derivationPath: path,
      coinType: 133,
      options: { recoveryScheme: 'bip39-seed-zip32-unified-v1' }
    })
    return {
      chainId: ZCASH_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.key.id,
      address: derived.address,
      derivationPath: path,
      signingKey: { ...request.key },
      accountIndex: request.accountIndex,
      metadata: {
        recoveryScheme: 'bip39-seed-zip32-unified-v1',
        receiveAddressMode: 'ironwood-unified-address'
      }
    }
  }

  async validateAddress(
    request: AddressValidationRequest
  ): Promise<AddressValidation> {
    getZcashNetwork(request.networkId)
    const receiverPolicy =
      request.options?.receiverPolicy === 'transparent'
        ? 'transparent'
        : 'shielded'
    const result = await this.#context.privacyWallet!.validateAddress(
      ZCASH_CHAIN_ID,
      request.networkId,
      request.address,
      receiverPolicy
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

  async refreshBalances(request: ZcashBalanceRequest): Promise<BalanceSnapshot> {
    assertAccount(request.account, request.networkId)
    const result = await this.#context.privacyWallet!.refreshBalance(
      request.account.signingKey.id
    )
    if (
      result.shieldedAtomic === undefined ||
      result.shieldedUnlockedAtomic === undefined ||
      result.transparentAtomic === undefined ||
      result.transparentUnlockedAtomic === undefined
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Zcash native host omitted the shielded/transparent balance split'
      )
    }
    return {
      chainId: ZCASH_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: result.observedAt,
      ...(result.blockReference
        ? { blockReference: result.blockReference }
        : {}),
      balances: [
        {
          assetId: ZCASH_ASSET_ID,
          symbol: 'ZEC',
          decimals: ZCASH_DECIMALS,
          amountAtomic: result.shieldedAtomic,
          metadata: {
            confirmedAtomic: result.shieldedUnlockedAtomic,
            balanceDomain: 'shielded',
            ...(result.metadata ?? {})
          }
        },
        {
          assetId: ZCASH_TRANSPARENT_ASSET_ID,
          symbol: 'ZEC',
          decimals: ZCASH_DECIMALS,
          amountAtomic: result.transparentAtomic,
          metadata: {
            confirmedAtomic: result.transparentUnlockedAtomic,
            balanceDomain: 'transparent',
            ...(result.metadata ?? {})
          }
        }
      ]
    }
  }

  async refreshHistory(request: ZcashHistoryRequest): Promise<HistorySnapshot> {
    assertAccount(request.account, request.networkId)
    const result = await this.#context.privacyWallet!.refreshHistory(
      request.account.signingKey.id,
      { cursor: request.cursor, limit: request.limit }
    )
    const items: ChainHistoryItem[] = result.items.flatMap((item) => {
      const pools = (key: 'poolsSentFrom' | 'poolsReceived'): string[] => {
        const value = item.metadata?.[key]
        return Array.isArray(value)
          ? value.filter((pool): pool is string => typeof pool === 'string')
          : []
      }
      const domains = (values: readonly string[]): Set<'shielded' | 'transparent'> =>
        new Set(
          values.map((pool) =>
            pool.toLowerCase() === 'transparent'
              ? ('transparent' as const)
              : ('shielded' as const)
          )
        )
      const sentDomains = domains(pools('poolsSentFrom'))
      const receivedDomains = domains(pools('poolsReceived'))
      const itemDomains = new Set([...sentDomains, ...receivedDomains])
      if (itemDomains.size === 0) itemDomains.add('shielded')
      const crossesPoolBoundary = itemDomains.size > 1
      return [...itemDomains].map((domain): ChainHistoryItem => {
        const sent = sentDomains.has(domain)
        const received = receivedDomains.has(domain)
        const direction =
          sent && !received
            ? 'sent'
            : received && !sent
              ? 'received'
              : item.direction
        const assetId =
          domain === 'transparent'
            ? ZCASH_TRANSPARENT_ASSET_ID
            : ZCASH_ASSET_ID
        return {
          id: `${item.transactionId}:${domain}`,
          transactionId: item.transactionId,
          status: item.status,
          direction,
          assetId,
          amountAtomic: item.amountAtomic,
          ...(crossesPoolBoundary
            ? {
                counterparty:
                  domain === 'transparent'
                    ? 'Zcash Shielded'
                    : 'Zcash Unshielded'
              }
            : item.counterparty
              ? { counterparty: item.counterparty }
              : {}),
          ...(item.blockReference
            ? { blockReference: item.blockReference }
            : {}),
          ...(item.timestamp ? { timestamp: item.timestamp } : {}),
          ...(item.metadata
            ? { metadata: { ...item.metadata, balanceDomain: domain } }
            : {})
        }
      })
    })
    return {
      chainId: ZCASH_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: result.observedAt,
      items,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      complete: result.complete
    }
  }

  async getReceiveAddress(request: ZcashReceiveRequest): Promise<ReceiveAddress> {
    assertAccount(request.account, request.networkId)
    const result = await this.#context.privacyWallet!.getReceiveAddress(
      request.account.signingKey.id,
      request.addressIndex ?? 0,
      request.options?.receiverPolicy === 'transparent'
        ? 'transparent'
        : 'shielded'
    )
    return {
      chainId: ZCASH_CHAIN_ID,
      networkId: request.networkId,
      accountId: request.account.accountId,
      address: result.address,
      ...(result.metadata ? { metadata: result.metadata } : {})
    }
  }

  async previewSend(
    request: ZcashSendRequest
  ): Promise<PreparedTransaction<ZcashPreparedData>> {
    assertAccount(request.account, request.networkId)
    if (
      request.assetId !== ZCASH_ASSET_ID &&
      request.assetId !== ZCASH_TRANSPARENT_ASSET_ID
    ) {
      throw new ChainAdapterError('unsupported', 'Zcash supports ZEC assets only')
    }
    const transparentSource = request.assetId === ZCASH_TRANSPARENT_ASSET_ID
    const prepared = transparentSource
      ? await this.#context.privacyWallet!.prepareTransparentSend(
          request.account.signingKey.id,
          {
            to: request.to,
            amountAtomic: request.amountAtomic,
            ...(request.memo !== undefined ? { memo: request.memo } : {})
          }
        )
      : await this.#context.privacyWallet!.prepareSend(
          request.account.signingKey.id,
          {
            to: request.to,
            amountAtomic: request.amountAtomic,
            ...(request.memo !== undefined ? { memo: request.memo } : {}),
            ...(typeof request.options?.memoRecipient === 'string'
              ? { memoRecipient: request.options.memoRecipient }
              : {})
          }
        )
    assertPrivacyPreparedResult(prepared)
    if (prepared.amountAtomic !== request.amountAtomic) {
      prepared.payload.fill(0)
      throw new ChainAdapterError(
        'verification_failed',
        'Zcash native host prepared a different amount'
      )
    }
    return createPreparedTransaction({
      chainId: ZCASH_CHAIN_ID,
      networkId: request.networkId,
      operation: 'send',
      createdAtMs: this.#context.now(),
      expiresAtMs: prepared.expiresAtMs,
      intent: {
        from:
          typeof prepared.metadata?.sourceAddress === 'string'
            ? prepared.metadata.sourceAddress
            : request.account.address,
        to: request.to,
        assetId: request.assetId,
        amountAtomic: request.amountAtomic,
        fee: {
          assetId: request.assetId,
          amountAtomic: prepared.feeAtomic,
          maximum: true
        },
        warnings: [...prepared.warnings],
        ...(request.memo !== undefined ? { memo: request.memo } : {})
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
        ...(typeof request.options?.memoRecipient === 'string'
          ? { memoRecipient: request.options.memoRecipient }
          : {}),
        presentation: {
          assetDecimals: ZCASH_DECIMALS,
          feeDecimals: ZCASH_DECIMALS,
          feeSymbol: 'ZEC'
        }
      }
    })
  }

  async previewSweep(
    _request: ZcashSweepRequest
  ): Promise<PreparedTransaction<ZcashPreparedData>> {
    throw new ChainAdapterError(
      'unsupported',
      'Imported Zcash wallet sweeping is not connected to the native signer boundary'
    )
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<ZcashPreparedData>
  ): Promise<BroadcastResult> {
    if (
      transaction.prepared.chainId !== ZCASH_CHAIN_ID ||
      transaction.signed.format !== 'zcash-sidecar-finalized-token-v1' ||
      transaction.prepared.chainData.transactionId !==
        transaction.signed.transactionId
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Zcash finalized transaction does not match its preview'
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
