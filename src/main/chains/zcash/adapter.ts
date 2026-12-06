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
    const poolList = (
      item: (typeof result.items)[number],
      key: 'poolsSentFrom' | 'poolsReceived'
    ): string[] => {
      const value = item.metadata?.[key]
      return Array.isArray(value)
        ? value.filter((pool): pool is string => typeof pool === 'string')
        : []
    }
    const toDomains = (
      values: readonly string[]
    ): Set<'shielded' | 'transparent'> =>
      new Set(
        values.map((pool) =>
          pool.toLowerCase() === 'transparent'
            ? ('transparent' as const)
            : ('shielded' as const)
        )
      )

    const grouped = new Map<string, (typeof result.items)[number][]>()
    for (const item of result.items) {
      const key = item.transactionId.toLowerCase()
      const bucket = grouped.get(key)
      if (bucket) bucket.push(item)
      else grouped.set(key, [item])
    }

    const items: ChainHistoryItem[] = []
    for (const entries of grouped.values()) {
      const primary = entries[0]
      const mergedSentPools: string[] = []
      const mergedReceivedPools: string[] = []
      const seenSentPools = new Set<string>()
      const seenReceivedPools = new Set<string>()
      const domainAmounts = new Map<'shielded' | 'transparent', string>()
      const directions = new Set<string>()

      for (const entry of entries) {
        directions.add(entry.direction)
        const entrySentPools = poolList(entry, 'poolsSentFrom')
        const entryReceivedPools = poolList(entry, 'poolsReceived')
        for (const pool of entrySentPools) {
          if (!seenSentPools.has(pool)) {
            seenSentPools.add(pool)
            mergedSentPools.push(pool)
          }
        }
        for (const pool of entryReceivedPools) {
          if (!seenReceivedPools.has(pool)) {
            seenReceivedPools.add(pool)
            mergedReceivedPools.push(pool)
          }
        }
        const entrySentDomains = toDomains(entrySentPools)
        const entryReceivedDomains = toDomains(entryReceivedPools)
        const entryDomains = new Set([
          ...entrySentDomains,
          ...entryReceivedDomains
        ])
        if (entryDomains.size === 1) {
          const [onlyDomain] = entryDomains
          if (!domainAmounts.has(onlyDomain)) {
            domainAmounts.set(onlyDomain, entry.amountAtomic)
          }
        }
      }

      const sentDomains = toDomains(mergedSentPools)
      const receivedDomains = toDomains(mergedReceivedPools)
      const itemDomains = new Set([...sentDomains, ...receivedDomains])
      if (itemDomains.size === 0) itemDomains.add('shielded')
      const crossesPoolBoundary = itemDomains.size > 1
      const fallbackDirection =
        directions.has('sent') && directions.has('received')
          ? 'self'
          : primary.direction
      const mergedMetadata = primary.metadata
        ? {
            ...primary.metadata,
            ...(mergedSentPools.length > 0
              ? { poolsSentFrom: mergedSentPools }
              : {}),
            ...(mergedReceivedPools.length > 0
              ? { poolsReceived: mergedReceivedPools }
              : {})
          }
        : undefined
      const status = entries.some((entry) => entry.status === 'confirmed')
        ? 'confirmed'
        : primary.status
      const blockReference =
        entries.find((entry) => entry.blockReference)?.blockReference ??
        primary.blockReference
      const timestamp =
        entries.find((entry) => entry.timestamp)?.timestamp ?? primary.timestamp
      const counterparty =
        entries.find((entry) => entry.counterparty)?.counterparty ??
        primary.counterparty

      for (const domain of itemDomains) {
        const sent = sentDomains.has(domain)
        const received = receivedDomains.has(domain)
        const direction =
          sent && !received
            ? 'sent'
            : received && !sent
              ? 'received'
              : fallbackDirection
        const assetId =
          domain === 'transparent'
            ? ZCASH_TRANSPARENT_ASSET_ID
            : ZCASH_ASSET_ID
        items.push({
          id: `${primary.transactionId}:${domain}`,
          transactionId: primary.transactionId,
          status,
          direction,
          assetId,
          amountAtomic: domainAmounts.get(domain) ?? primary.amountAtomic,
          ...(crossesPoolBoundary
            ? {
                counterparty:
                  domain === 'transparent'
                    ? 'Zcash Shielded'
                    : 'Zcash Unshielded'
              }
            : counterparty
              ? { counterparty }
              : {}),
          ...(blockReference ? { blockReference } : {}),
          ...(timestamp ? { timestamp } : {}),
          ...(mergedMetadata
            ? { metadata: { ...mergedMetadata, balanceDomain: domain } }
            : {})
        })
      }
    }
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
