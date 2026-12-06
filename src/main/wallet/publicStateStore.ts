import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

const MAX_PUBLIC_STATE_BYTES = 64 * 1024 * 1024

import type { WalletAssetCatalog } from '../../shared/assets'
import {
  CUSTOM_ASSET_BUILTIN_NETWORK_IDS,
  CUSTOM_ASSET_PROTOCOLS
} from '../../shared/assets'
import type {
  ARXPublicState,
  CrossChainSwapOperation,
  EvmOutgoingTransaction,
  TronOutgoingTransaction,
  XrpOutgoingTransaction,
  SwapExecutionCheckpoint,
  SwapExecutionTransactionCheckpoint,
  SwapExecutionTransactionKind,
  SwapHistoryItem,
  SwapLocalSettings,
  SwapAssetOptionId,
  WalletPublicProfile
} from '../../shared/wallet'
import {
  BTC_ADDRESS_TYPES,
  DEFAULT_ENABLED_SWAP_PROVIDER_IDS,
  EVM_WALLET_NETWORK_IDS,
  isSwapAssetOptionId,
  PERSISTED_CROSS_CHAIN_SWAP_PROTOCOL_IDS,
  PERSISTED_CROSS_CHAIN_SWAP_PROVIDER_IDS,
  PERSISTED_SWAP_PROVIDER_IDS,
  SWAP_PROVIDER_IDS,
  WALLET_ASSET_IDS,
  WALLET_NETWORK_IDS
} from '../../shared/wallet'

const btcAddressTypeSchema = z.enum(BTC_ADDRESS_TYPES)
const swapAssetOptionIdSchema = z.custom<SwapAssetOptionId>(
  isSwapAssetOptionId,
  'Invalid swap asset option identifier'
)

const btcPublicAccountSchema = z
  .object({
    addressType: btcAddressTypeSchema,
    accountPath: z.string().min(1),
    xpub: z.string().min(1),
    receiveIndex: z.number().int().min(0).max(999)
  })
  .strict()

export const walletPublicProfileSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^[a-f0-9]{24}$/u),
    accountIndex: z.number().int().min(0).max(0x7fff_ffff),
    createdAt: z.string().datetime(),
    moneroBirthday: z.string().datetime().optional(),
    evmAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
    solanaAddress: z.string().min(32).max(44),
    bitcoin: z
      .object({
        taproot: btcPublicAccountSchema,
        nativeSegwit: btcPublicAccountSchema,
        nestedSegwit: btcPublicAccountSchema,
        legacy: btcPublicAccountSchema
      })
      .strict()
  })
  .strict()

const evmOutgoingTransactionSchema: z.ZodType<EvmOutgoingTransaction> = z
  .object({
    version: z.literal(1),
    profileId: z.string().regex(/^[a-f0-9]{24}$/u),
    networkId: z.union([
      z.enum(EVM_WALLET_NETWORK_IDS),
      z.string().regex(/^custom-evm-[a-f0-9]{24}$/u)
    ]),
    txHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
    rawTransaction: z
      .string()
      .regex(/^0x(?:[a-fA-F0-9]{2})+$/u)
      .max(262_144),
    operation: z.enum(['send', 'sweep', 'speed-up', 'cancel']),
    assetId: z.union([
      z.enum(WALLET_ASSET_IDS),
      z.string().regex(/^custom-[a-f0-9]{24}$/u)
    ]),
    from: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
    to: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
    amountAtomic: z.string().regex(/^\d+$/u).max(120),
    feeAmountAtomic: z.string().regex(/^\d+$/u).max(120),
    nonce: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    status: z.enum([
      'signed',
      'submitted',
      'confirmed',
      'failed',
      'reorged',
      'replaced'
    ]),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    acceptedAt: z.string().datetime().optional(),
    blockNumber: z.number().int().nonnegative().optional(),
    blockHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u).optional(),
    reorgedFrom: z.enum(['confirmed', 'failed']).optional(),
    replacesTxHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u).optional(),
    replacedByTxHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u).optional(),
    customNetwork: z
      .object({
        networkId: z.string().regex(/^custom-evm-[a-f0-9]{24}$/u),
        name: z.string().trim().min(1).max(80),
        chainId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        rpcUrl: z.string().url(),
        nativeSymbol: z.string().trim().regex(/^[A-Za-z0-9]{1,12}$/u)
      })
      .strict()
      .optional(),
    customToken: z
      .object({
        address: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
        symbol: z.string().trim().min(1).max(24),
        decimals: z.number().int().min(0).max(30)
      })
      .strict()
      .optional()
  })
  .strict()
  .superRefine((transaction, context) => {
    const customNetwork = transaction.networkId.startsWith('custom-evm-')
    const customAsset = transaction.assetId.startsWith('custom-')
    if (
      customNetwork !== Boolean(transaction.customNetwork) ||
      (transaction.customNetwork &&
        transaction.customNetwork.networkId !== transaction.networkId)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Custom EVM journal network identity is inconsistent'
      })
    }
    if (
      (Boolean(transaction.customToken) && !customAsset) ||
      (customAsset && !transaction.customToken && !customNetwork) ||
      (customNetwork && !customAsset)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Custom EVM journal asset identity is inconsistent'
      })
    }
    if (transaction.customNetwork) {
      const url = new URL(transaction.customNetwork.rpcUrl)
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== '' && url.pathname !== '/')
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Custom EVM journal RPC must be a credential-free HTTPS origin'
        })
      }
    }
  }) as unknown as z.ZodType<EvmOutgoingTransaction>

const tronOutgoingTransactionSchema = z
  .object({
    version: z.literal(1),
    profileId: z.string().regex(/^[a-f0-9]{24}$/u),
    networkId: z.literal('tron-mainnet'),
    txid: z.string().regex(/^[a-f0-9]{64}$/u),
    signedTransaction: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u)
      .max(3_000_000),
    operation: z.enum(['send', 'sweep']),
    assetId: z.enum(['trx', 'usdt']),
    from: z.string().min(34).max(34),
    to: z.string().min(34).max(34),
    amountAtomic: z.string().regex(/^\d+$/u).max(120),
    feeAmountAtomic: z.string().regex(/^\d+$/u).max(120),
    status: z.enum(['signed', 'submitted', 'confirmed', 'failed']),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    acceptedAt: z.string().datetime().optional(),
    blockNumber: z.number().int().nonnegative().optional(),
    blockTimestamp: z.string().datetime().optional()
  })
  .strict()

const xrpOutgoingTransactionSchema = z
  .object({
    version: z.literal(1),
    profileId: z.string().regex(/^[a-f0-9]{24}$/u),
    networkId: z.literal('xrp-mainnet'),
    txid: z.string().regex(/^[A-F0-9]{64}$/u),
    signedTransaction: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u)
      .max(262_144),
    operation: z.enum(['send', 'sweep']),
    assetId: z.literal('xrp'),
    from: z.string().min(25).max(35),
    to: z.string().min(25).max(35),
    amountAtomic: z.string().regex(/^\d+$/u).max(120),
    feeAmountAtomic: z.string().regex(/^\d+$/u).max(120),
    status: z.enum(['signed', 'submitted', 'confirmed', 'failed']),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    firstLedgerSequence: z.number().int().nonnegative().max(0xffff_ffff),
    lastLedgerSequence: z.number().int().nonnegative().max(0xffff_ffff),
    acceptedAt: z.string().datetime().optional(),
    ledgerIndex: z.number().int().nonnegative().max(0xffff_ffff).optional(),
    resultCode: z.string().regex(/^(?:tesSUCCESS|tec[A-Z0-9_]+)$/u).optional()
  })
  .strict()

function isRecoverableEvmTransaction(
  transaction: EvmOutgoingTransaction
): boolean {
  return (
    transaction.status === 'signed' ||
    transaction.status === 'submitted' ||
    transaction.status === 'reorged'
  )
}

function isRecoverableTronTransaction(
  transaction: TronOutgoingTransaction
): boolean {
  return transaction.status === 'signed' || transaction.status === 'submitted'
}

function isRecoverableXrpTransaction(
  transaction: XrpOutgoingTransaction
): boolean {
  return transaction.status === 'signed' || transaction.status === 'submitted'
}

const swapLocalSettingsV1Schema = z
  .object({
    version: z.literal(1),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    selectedProviderId: z.enum(PERSISTED_SWAP_PROVIDER_IDS),
    enabledProviderIds: z
      .array(z.enum(PERSISTED_SWAP_PROVIDER_IDS))
      .min(1)
      .max(100)
      .refine((values) => new Set(values).size === values.length, {
        message: 'Provider identifiers must be unique'
      }),
    providerSort: z.enum(['recommended', 'gas', 'duration', 'received']),
    approvalMode: z.enum(['exact', 'unlimited']),
    slippage: z
      .object({
        mode: z.enum(['auto', 'custom']),
        basisPoints: z.number().int().min(1).max(5_000)
      })
      .strict(),
    providersExpanded: z.boolean(),
    quoteDetailsExpanded: z.boolean()
  })
  .strict()

const swapLocalSettingsV2Schema = z
  .object({
    version: z.literal(2),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    selectedProviderId: z.enum(PERSISTED_SWAP_PROVIDER_IDS),
    enabledProviderIds: z
      .array(z.enum(PERSISTED_SWAP_PROVIDER_IDS))
      .min(1)
      .max(100)
      .refine((values) => new Set(values).size === values.length, {
        message: 'Provider identifiers must be unique'
      }),
    providerSort: z.enum(['recommended', 'gas', 'duration', 'received']),
    approvalMode: z.enum(['exact', 'unlimited']),
    slippage: z
      .object({
        mode: z.enum(['auto', 'custom']),
        basisPoints: z.number().int().min(1).max(5_000)
      })
      .strict(),
    providersExpanded: z.boolean(),
    quoteDetailsExpanded: z.boolean()
  })
  .strict()

const swapLocalSettingsV3Schema = z
  .object({
    version: z.literal(3),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    selectedProviderId: z.enum(PERSISTED_SWAP_PROVIDER_IDS),
    enabledProviderIds: z
      .array(z.enum(PERSISTED_SWAP_PROVIDER_IDS))
      .min(1)
      .max(100)
      .refine((values) => new Set(values).size === values.length, {
        message: 'Provider identifiers must be unique'
      }),
    providerSort: z.enum(['recommended', 'gas', 'duration', 'received']),
    slippage: z
      .object({
        mode: z.enum(['auto', 'custom']),
        basisPoints: z.number().int().min(1).max(5_000)
      })
      .strict(),
    providersExpanded: z.boolean(),
    quoteDetailsExpanded: z.boolean()
  })
  .strict()

const swapLocalSettingsV4Schema = z
  .object({
    version: z.literal(4),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    selectedProviderId: z.enum(PERSISTED_SWAP_PROVIDER_IDS),
    enabledProviderIds: z
      .array(z.enum(PERSISTED_SWAP_PROVIDER_IDS))
      .min(1)
      .max(100)
      .refine((values) => new Set(values).size === values.length, {
        message: 'Provider identifiers must be unique'
      }),
    providerSort: z.enum(['recommended', 'gas', 'duration', 'received']),
    slippage: z
      .object({
        mode: z.enum(['auto', 'custom']),
        basisPoints: z.number().int().min(1).max(5_000)
      })
      .strict(),
    providersExpanded: z.boolean(),
    quoteDetailsExpanded: z.boolean()
  })
  .strict()

const swapLocalSettingsV5Schema = swapLocalSettingsV4Schema
  .omit({ version: true })
  .extend({ version: z.literal(5) })
  .strict()

const swapLocalSettingsV6Schema = swapLocalSettingsV5Schema
  .omit({ version: true })
  .extend({ version: z.literal(6) })
  .strict()

const swapLocalSettingsV7Schema = swapLocalSettingsV6Schema
  .omit({ version: true })
  .extend({ version: z.literal(7) })
  .strict()

const swapLocalSettingsV8Schema = swapLocalSettingsV7Schema
  .omit({ version: true })
  .extend({ version: z.literal(8) })
  .strict()

const swapLocalSettingsV9Schema = swapLocalSettingsV8Schema
  .omit({ version: true, selectedProviderId: true, enabledProviderIds: true })
  .extend({
    version: z.literal(9),
    selectedProviderId: z.enum(SWAP_PROVIDER_IDS),
    enabledProviderIds: z
      .array(z.enum(SWAP_PROVIDER_IDS))
      .min(1)
      .max(100)
      .refine((values) => new Set(values).size === values.length, {
        message: 'Provider identifiers must be unique'
      })
  })
  .strict()

const RETIRED_SWAP_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'mayan-wormhole',
  'circle-cctp',
  'wormhole-eth-bridge',
  'wormhole-usdt-bridge',
  'chainlink-ccip',
  'wormhole',
  'curve',
  'aerodrome',
  'chainflip'
])

const swapLocalSettingsSchema = z.preprocess((value) => {
  const legacyV1 = swapLocalSettingsV1Schema.safeParse(value)
  if (legacyV1.success) {
    const { approvalMode, ...legacySettings } = legacyV1.data
    void approvalMode
    return {
      ...legacySettings,
      version: 9,
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      selectedProviderId: 'uniswap',
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS],
      providersExpanded: false,
      quoteDetailsExpanded: false
    }
  }

  const legacyV2 = swapLocalSettingsV2Schema.safeParse(value)
  if (legacyV2.success) {
    const { approvalMode, ...legacySettings } = legacyV2.data
    void approvalMode
    return {
      ...legacySettings,
      version: 9,
      selectedProviderId: RETIRED_SWAP_PROVIDER_IDS.has(
        legacySettings.selectedProviderId
      )
        ? 'uniswap'
        : legacySettings.selectedProviderId,
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    }
  }

  const legacyV3 = swapLocalSettingsV3Schema.safeParse(value)
  if (legacyV3.success) {
    return {
      ...legacyV3.data,
      version: 9,
      selectedProviderId: RETIRED_SWAP_PROVIDER_IDS.has(
        legacyV3.data.selectedProviderId
      )
        ? 'uniswap'
        : legacyV3.data.selectedProviderId,
      // Version 3 predates the completed provider matrix and cannot
      // distinguish an intentionally disabled provider from one that did not
      // exist yet. Repair every legacy profile once; version 8 preserves all
      // subsequent user choices after the current migration.
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    }
  }

  const legacyV4 = swapLocalSettingsV4Schema.safeParse(value)
  if (legacyV4.success) {
    return {
      ...legacyV4.data,
      version: 9,
      selectedProviderId: RETIRED_SWAP_PROVIDER_IDS.has(
        legacyV4.data.selectedProviderId
      )
        ? 'uniswap'
        : legacyV4.data.selectedProviderId,
      // Version 4 shipped before the current provider capability matrix and
      // left newly connected providers disabled in existing profiles.
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    }
  }

  const legacyV5 = swapLocalSettingsV5Schema.safeParse(value)
  if (legacyV5.success) {
    return {
      ...legacyV5.data,
      version: 9,
      selectedProviderId: RETIRED_SWAP_PROVIDER_IDS.has(
        legacyV5.data.selectedProviderId
      )
        ? 'uniswap'
        : legacyV5.data.selectedProviderId,
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    }
  }

  const legacyV6 = swapLocalSettingsV6Schema.safeParse(value)
  if (legacyV6.success) {
    return {
      ...legacyV6.data,
      version: 9,
      selectedProviderId: RETIRED_SWAP_PROVIDER_IDS.has(
        legacyV6.data.selectedProviderId
      )
        ? 'uniswap'
        : legacyV6.data.selectedProviderId,
      // Version 6 shipped while several active providers could remain off in
      // an upgraded profile. Enable the complete current set exactly once;
      // version 8 then preserves every deliberate user opt-out.
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    }
  }

  const current = swapLocalSettingsV7Schema.safeParse(value)
  if (current.success) {
    const enabledProviderIds = current.data.enabledProviderIds.filter(
      (providerId) => !RETIRED_SWAP_PROVIDER_IDS.has(providerId)
    )
    return {
      ...current.data,
      version: 9,
      selectedProviderId: RETIRED_SWAP_PROVIDER_IDS.has(
        current.data.selectedProviderId
      )
        ? 'uniswap'
        : current.data.selectedProviderId,
      enabledProviderIds: [
        ...new Set([
          ...(enabledProviderIds.length > 0
            ? enabledProviderIds
            : [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]),
          'mayachain' as const
        ])
      ]
    }
  }

  const currentV8 = swapLocalSettingsV8Schema.safeParse(value)
  if (currentV8.success) {
    const enabledProviderIds = currentV8.data.enabledProviderIds.filter(
      (providerId) => !RETIRED_SWAP_PROVIDER_IDS.has(providerId)
    )
    return {
      ...currentV8.data,
      version: 9,
      selectedProviderId: RETIRED_SWAP_PROVIDER_IDS.has(
        currentV8.data.selectedProviderId
      )
        ? 'uniswap'
        : currentV8.data.selectedProviderId,
      enabledProviderIds:
        enabledProviderIds.length > 0
          ? enabledProviderIds
          : [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    }
  }

  const currentV9 = swapLocalSettingsV9Schema.safeParse(value)
  if (currentV9.success) return currentV9.data

  return value
}, swapLocalSettingsV9Schema)

const swapTransactionIdSchema = z
  .string()
  .regex(
    /^(?:0x[a-fA-F0-9]{64}|[a-fA-F0-9]{64}|[1-9A-HJ-NP-Za-km-z]{32,100})$/u
  )

const swapHistoryItemSchema = z
  .object({
    id: z.string().uuid(),
    providerId: z.enum(PERSISTED_SWAP_PROVIDER_IDS),
    networkId: z.enum(WALLET_NETWORK_IDS),
    destinationNetworkId: z.enum(WALLET_NETWORK_IDS).optional(),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    amountIn: z.string().min(1).max(120),
    amountOut: z.string().min(1).max(120).optional(),
    txHash: swapTransactionIdSchema,
    status: z.enum(['pending', 'confirmed', 'refunded', 'failed']),
    timestamp: z.string().datetime(),
    explorerUrl: z.string().url(),
    destinationTxHash: swapTransactionIdSchema.optional(),
    destinationExplorerUrl: z.string().url().optional(),
    statusMessage: z.string().max(240).optional()
  })
  .strict()

const legacyMayanSwiftCrossChainOperationSchema = z
  .object({
    version: z.literal(1),
    id: z.string().uuid(),
    profileId: z.string().regex(/^[a-f0-9]{24}$/u),
    providerId: z.literal('wormhole'),
    protocol: z.literal('mayan-swift-v2'),
    status: z.enum([
      'source-signed',
      'source-submitted',
      'source-confirmed',
      'settling',
      'completed',
      'refund-pending',
      'refunded',
      'failed'
    ]),
    sourceNetworkId: z.literal('solana'),
    destinationNetworkId: z.literal('bsc'),
    sourceAddress: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u),
    destinationAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
    fromAssetOptionId: z.literal('usdt-solana'),
    toAssetOptionId: z.literal('usdt-bsc'),
    amountIn: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120),
    amountInAtomic: z.string().regex(/^\d+$/u).max(120),
    amountOutQuoted: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120),
    amountOutMinimum: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120),
    amountOutMinimumAtomic: z.string().regex(/^\d+$/u).max(120),
    refundMinimumAtomic: z.string().regex(/^\d+$/u).max(120),
    amountOutActual: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120).optional(),
    quoteId: z.string().regex(/^0x[a-fA-F0-9]{32}$/u),
    orderHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
    quoteDeadline: z.string().datetime(),
    preparedCommitment: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
    sourceBlockhash: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,60}$/u),
    sourceLastValidBlockHeight: z.number().int().nonnegative(),
    sourceTxHash: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,100}$/u),
    sourceRawTransaction: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u)
      .max(262_144),
    sourceSlot: z.number().int().nonnegative().optional(),
    destinationTxHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u).optional(),
    destinationExplorerUrl: z.string().url().optional(),
    statusMessage: z.string().max(240).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    completedAt: z.string().datetime().optional()
  })
  .strict()

const unifiedCrossChainOperationSchema = z
  .object({
    version: z.literal(2),
    id: z.string().uuid(),
    profileId: z.string().regex(/^[a-f0-9]{24}$/u),
    providerId: z.enum(PERSISTED_CROSS_CHAIN_SWAP_PROVIDER_IDS),
    protocol: z.enum(PERSISTED_CROSS_CHAIN_SWAP_PROTOCOL_IDS),
    status: z.enum([
      'source-signed',
      'source-submitted',
      'source-confirmed',
      'settling',
      'completed',
      'refund-pending',
      'refunded',
      'failed'
    ]),
    sourceNetworkId: z.enum(WALLET_NETWORK_IDS),
    destinationNetworkId: z.enum(WALLET_NETWORK_IDS),
    sourceAddress: z.string().trim().min(1).max(256),
    destinationAddress: z.string().trim().min(1).max(256),
    refundAddress: z.string().trim().min(1).max(256),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    amountIn: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120),
    amountInAtomic: z.string().regex(/^\d+$/u).max(120),
    amountOutQuoted: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120),
    amountOutMinimum: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120),
    amountOutMinimumAtomic: z.string().regex(/^\d+$/u).max(120),
    protocolAmountOutMinimumAtomic: z
      .string()
      .regex(/^\d+$/u)
      .max(120)
      .optional(),
    sourceAmountOutMinimumAtomic: z
      .string()
      .regex(/^\d+$/u)
      .max(120)
      .optional(),
    amountOutActual: z.string().regex(/^\d+(?:\.\d+)?$/u).max(120).optional(),
    providerQuoteId: z.string().trim().min(1).max(256),
    quoteDeadline: z.string().datetime(),
    preparedCommitment: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
    authorizationTransactions: z
      .array(
        z
          .object({
            kind: z.enum(['reset', 'approval']),
            tokenAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
            spender: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
            amountAtomic: z.string().regex(/^\d+$/u).max(120),
            txHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
            rawTransaction: z
              .string()
              .regex(/^0x(?:[a-fA-F0-9]{2})+$/u)
              .max(262_144),
            nonce: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            status: z.enum(['signed', 'submitted', 'confirmed', 'failed']),
            blockNumber: z.number().int().nonnegative().optional()
          })
          .strict()
      )
      .max(2),
    approvalCleanupTransactions: z
      .array(
        z
          .object({
            kind: z.enum(['nonce-cancel', 'approval-revoke']),
            tokenAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/u).optional(),
            spender: z.string().regex(/^0x[a-fA-F0-9]{40}$/u).optional(),
            txHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
            rawTransaction: z
              .string()
              .regex(/^0x(?:[a-fA-F0-9]{2})+$/u)
              .max(262_144),
            nonce: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            status: z.enum(['signed', 'submitted', 'confirmed', 'failed']),
            blockNumber: z.number().int().nonnegative().optional()
          })
          .strict()
      )
      .max(2)
      .optional(),
    sourceTransaction: z
      .object({
        format: z.enum([
          'evm-raw-hex',
          'solana-base64',
          'utxo-hex',
          'cosmos-base64',
          'chain-native-reference'
        ]),
        txHash: z.string().trim().min(32).max(160),
        rawTransaction: z.string().trim().min(2).max(3_000_000),
        nonce: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
        blockhash: z.string().trim().min(16).max(128).optional(),
        lastValidBlockHeight: z.number().int().nonnegative().optional(),
        expiresAt: z.string().datetime().optional()
      })
      .strict()
      .superRefine((transaction, context) => {
        const hexFormat =
          transaction.format === 'evm-raw-hex' ||
          transaction.format === 'utxo-hex'
        const validRaw = hexFormat
          ? /^(?:0x)?(?:[a-fA-F0-9]{2})+$/u.test(transaction.rawTransaction)
          : /^[A-Za-z0-9+/]+={0,2}$/u.test(transaction.rawTransaction)
        if (!validRaw) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['rawTransaction'],
            message: 'Signed cross-chain transaction encoding is invalid'
          })
        }
        if (
          transaction.format === 'evm-raw-hex' &&
          transaction.nonce === undefined
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['nonce'],
            message: 'Signed EVM cross-chain transactions require a nonce'
          })
        }
        if (
          transaction.format === 'solana-base64' &&
          (!transaction.blockhash ||
            transaction.lastValidBlockHeight === undefined)
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['blockhash'],
            message: 'Signed Solana cross-chain transactions require blockhash validity'
          })
        }
      }),
    recovery: z
      .object({
        kind: z.enum([
          'mayan-explorer',
          'wormhole-executor',
          'wormhole-vaa',
          'circle-attestation',
          'stargate-message',
          'axelar-message',
          'ccip-message',
          'thorchain-inbound',
          'mayachain-inbound',
          'chainflip-deposit'
        ]),
        primaryId: z.string().trim().min(1).max(256),
        secondaryId: z.string().trim().min(1).max(256).optional()
      })
      .strict(),
    // Preserve opaque pre-removal payloads without retaining executable
    // Chainflip validation or recovery logic.
    chainflipEvmFallback: z.unknown().optional(),
    zcashDestinationShielding: z
      .object({
        kind: z.literal('zcash-ironwood-shield'),
        transparentAddress: z
          .string()
          .regex(/^t1[123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]{33}$/u),
        status: z.enum(['waiting', 'signed', 'submitted', 'confirmed']),
        transactionId: z.string().regex(/^[a-fA-F0-9]{64}$/u).optional(),
        amountAtomic: z.string().regex(/^\d+$/u).max(20).optional(),
        feeAtomic: z.string().regex(/^\d+$/u).max(20).optional(),
        updatedAt: z.string().datetime()
      })
      .strict()
      .optional(),
    sourceBlockNumber: z.number().int().nonnegative().optional(),
    destinationTxHash: z.string().trim().min(32).max(160).optional(),
    destinationExplorerUrl: z.string().url().optional(),
    refundTxHash: z.string().trim().min(32).max(160).optional(),
    statusMessage: z.string().max(240).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    completedAt: z.string().datetime().optional()
  })
  .strict()
  .superRefine((operation, context) => {
    const zcashShielding = operation.zcashDestinationShielding
    if (
      zcashShielding &&
      (operation.providerId !== 'mayachain' ||
        operation.protocol !== 'mayachain-swap' ||
        !['bitcoin-taproot', 'ethereum', 'arbitrum'].includes(
          operation.sourceNetworkId
        ) ||
        operation.destinationNetworkId !== 'zcash-mainnet' ||
        operation.destinationAddress !== zcashShielding.transparentAddress ||
        (zcashShielding.status === 'waiting'
          ? zcashShielding.transactionId !== undefined ||
            zcashShielding.amountAtomic !== undefined ||
            zcashShielding.feeAtomic !== undefined
          : zcashShielding.transactionId === undefined ||
            zcashShielding.amountAtomic === undefined ||
            zcashShielding.feeAtomic === undefined))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['zcashDestinationShielding'],
        message: 'Zcash destination shielding must match its MayaChain route'
      })
    }
    const authorizations = operation.authorizationTransactions
    const cleanup = operation.approvalCleanupTransactions ?? []
    if (
      authorizations.length > 0 &&
      operation.sourceTransaction.format !== 'evm-raw-hex'
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorizationTransactions'],
        message: 'Only EVM cross-chain sources can carry ERC-20 authorizations'
      })
      return
    }
    if (authorizations.length === 0) {
      if (cleanup.length > 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['approvalCleanupTransactions'],
          message: 'Approval cleanup requires an exact authorization batch'
        })
      }
      return
    }
    const sourceNonce = operation.sourceTransaction.nonce
    if (sourceNonce === undefined) return
    for (const [index, authorization] of authorizations.entries()) {
      if (authorization.nonce !== sourceNonce - authorizations.length + index) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['authorizationTransactions', index, 'nonce'],
          message: 'Authorization and source nonces must be one consecutive batch'
        })
      }
    }
    if (
      authorizations.length === 2 &&
      (authorizations[0].kind !== 'reset' ||
        authorizations[0].amountAtomic !== '0' ||
        authorizations[1].kind !== 'approval' ||
        authorizations[1].amountAtomic === '0')
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorizationTransactions'],
        message: 'A two-step authorization batch must be reset then exact approval'
      })
    }
    if (
      authorizations.length === 1 &&
      (authorizations[0].kind !== 'approval' ||
        authorizations[0].amountAtomic === '0')
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorizationTransactions'],
        message: 'A one-step authorization batch must be an exact approval'
      })
    }
    if (
      authorizations.some(
        (authorization) =>
          authorization.tokenAddress.toLowerCase() !==
            authorizations[0].tokenAddress.toLowerCase() ||
          authorization.spender.toLowerCase() !==
            authorizations[0].spender.toLowerCase()
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorizationTransactions'],
        message: 'One authorization batch must target one token and spender'
      })
    }
    if (cleanup.length > 0) {
      if (
        operation.sourceTransaction.format !== 'evm-raw-hex' ||
        sourceNonce === undefined ||
        cleanup.length !== 2 ||
        cleanup[0].kind !== 'nonce-cancel' ||
        cleanup[0].nonce !== sourceNonce ||
        cleanup[0].tokenAddress !== undefined ||
        cleanup[0].spender !== undefined ||
        cleanup[1].kind !== 'approval-revoke' ||
        cleanup[1].nonce !== sourceNonce + 1 ||
        cleanup[1].tokenAddress?.toLowerCase() !==
          authorizations[0].tokenAddress.toLowerCase() ||
        cleanup[1].spender?.toLowerCase() !==
          authorizations[0].spender.toLowerCase()
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['approvalCleanupTransactions'],
          message: 'Approval cleanup must cancel the source nonce then revoke the exact spender'
        })
      }
    }
  })

const crossChainSwapOperationSchema = z.union([
  legacyMayanSwiftCrossChainOperationSchema,
  unifiedCrossChainOperationSchema
]) as unknown as z.ZodType<CrossChainSwapOperation>

const swapExecutionTransactionSchema = z
  .object({
    txHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
    rawTransaction: z
      .string()
      .regex(/^0x(?:[a-fA-F0-9]{2})+$/u)
      .max(262_144),
    status: z.enum(['signed', 'confirmed', 'failed']),
    blockNumber: z.number().int().nonnegative().optional()
  })
  .strict()

const ethereumSwapExecutionCheckpointSchema = z
  .object({
    version: z.literal(2),
    id: z.string().uuid(),
    providerId: z.enum(['uniswap', 'curve', 'pancakeswap', 'aerodrome']),
    networkId: z.enum(EVM_WALLET_NETWORK_IDS),
    owner: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    amountIn: z.string().min(1).max(120),
    amountOutQuoted: z.string().min(1).max(120),
    amountOutMinimum: z.string().min(1).max(120),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    prepared: z
      .object({
        commitment: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
        deploymentId: z.string().min(1).max(120),
        inputToken: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
        outputToken: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
        approvalSpender: z
          .string()
          .regex(/^0x[a-fA-F0-9]{40}$/u)
          .optional(),
        transactionTo: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
        transactionData: z
          .string()
          .regex(/^0x(?:[a-fA-F0-9]{2})*$/u)
          .max(262_144),
        transactionValue: z.string().regex(/^\d+$/u).max(120),
        quoteBlock: z.number().int().nonnegative(),
        codeAttestation: z
          .object({
            blockNumber: z.number().int().nonnegative(),
            commitment: z.string().regex(/^0x[a-fA-F0-9]{64}$/u)
          })
          .strict()
          .optional(),
        deadline: z.number().int().positive(),
        expiresAt: z.string().datetime(),
        mevEndpointMode: z.enum(['fullprivacy', 'public-mempool'])
      })
      .strict(),
    transactions: z
      .object({
        reset: swapExecutionTransactionSchema.optional(),
        approval: swapExecutionTransactionSchema.optional(),
        swap: swapExecutionTransactionSchema.optional(),
        cancel: swapExecutionTransactionSchema.optional(),
        revoke: swapExecutionTransactionSchema.optional()
      })
      .strict()
  })
  .strict()

const solanaSwapExecutionTransactionSchema = z
  .object({
    txHash: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,100}$/u),
    rawTransaction: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u)
      .max(262_144),
    status: z.enum(['signed', 'confirmed', 'failed']),
    blockNumber: z.number().int().nonnegative().optional()
  })
  .strict()

const solanaSwapExecutionCheckpointSchema = z
  .object({
    version: z.literal(3),
    id: z.string().uuid(),
    providerId: z.enum(['raydium', 'orca']),
    networkId: z.literal('solana'),
    owner: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u),
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    amountIn: z.string().min(1).max(120),
    amountOutQuoted: z.string().min(1).max(120),
    amountOutMinimum: z.string().min(1).max(120),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    prepared: z
      .object({
        commitment: z.string().regex(/^0x[a-fA-F0-9]{64}$/u),
        deploymentId: z.string().min(1).max(160),
        inputMint: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u),
        outputMint: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u),
        poolAddresses: z
          .array(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u))
          .min(1)
          .max(4),
        programIds: z
          .array(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u))
          .min(1)
          .max(16),
        aToB: z.boolean().optional(),
        aToBByHop: z.array(z.boolean()).length(2).optional(),
        intermediateMint: z
          .string()
          .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u)
          .optional(),
        tickArrayAddressesByHop: z
          .array(
            z
              .array(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u))
              .min(3)
              .max(6)
          )
          .length(2)
          .optional(),
        oracleAddresses: z
          .array(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u))
          .length(2)
          .optional(),
        poolVaultAddresses: z
          .array(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u))
          .length(4)
          .optional(),
        sqrtPriceLimits: z
          .array(z.string().regex(/^\d+$/u))
          .length(2)
          .optional(),
        associatedTokenAccountMints: z
          .array(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u))
          .max(2),
        swapAmountIn: z.string().regex(/^\d+$/u).optional(),
        arxFeeAmount: z.string().regex(/^\d+$/u).optional(),
        arxFeeBasisPoints: z.number().int().nonnegative().max(10_000).optional(),
        arxFeeTreasuryAddress: z
          .string()
          .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u)
          .optional(),
        arxFeeTreasuryRentTopUpLamports: z
          .string()
          .regex(/^\d+$/u)
          .optional(),
        arxFeeTreasuryTokenAccount: z
          .string()
          .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u)
          .optional(),
        arxFeeCreatesTreasuryTokenAccount: z.boolean().optional(),
        temporaryWrappedSol: z.boolean(),
        quoteSlot: z.number().int().nonnegative(),
        computeUnitEstimate: z.number().int().positive().max(1_400_000),
        blockhash: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,60}$/u),
        lastValidBlockHeight: z.number().int().nonnegative(),
        expiresAt: z.string().datetime()
      })
      .strict(),
    transactions: z
      .object({
        swap: solanaSwapExecutionTransactionSchema.optional()
      })
      .strict()
  })
  .strict()

const swapExecutionCheckpointSchema = z.discriminatedUnion('version', [
  ethereumSwapExecutionCheckpointSchema,
  solanaSwapExecutionCheckpointSchema
])

const customAssetIdSchema = z
  .string()
  .regex(/^custom-[a-f0-9]{24}$/u)
const customEvmNetworkIdSchema = z
  .string()
  .regex(/^custom-evm-[a-f0-9]{24}$/u)
const walletAssetKeySchema = z.union([
  z.enum(WALLET_ASSET_IDS),
  customAssetIdSchema
])
const walletNetworkKeySchema = z.union([
  z.enum(CUSTOM_ASSET_BUILTIN_NETWORK_IDS),
  customEvmNetworkIdSchema
])
const publicHttpsUrlSchema = z.string().url().superRefine((value, context) => {
  const parsed = new URL(value)
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Custom network URLs must be credential-free HTTPS origins'
    })
  }
})
const customEvmNetworkSchema = z
  .object({
    id: customEvmNetworkIdSchema,
    name: z.string().trim().min(1).max(80),
    rpcUrl: publicHttpsUrlSchema,
    chainId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    nativeSymbol: z.string().trim().regex(/^[A-Za-z0-9]{1,12}$/u),
    explorerUrl: publicHttpsUrlSchema,
    supportsEip1559: z.boolean(),
    createdAt: z.string().datetime()
  })
  .strict()
const customAssetDefinitionSchema = z
  .object({
    id: customAssetIdSchema,
    protocol: z.enum(CUSTOM_ASSET_PROTOCOLS),
    networkId: walletNetworkKeySchema,
    networkName: z.string().trim().min(1).max(80),
    environment: z.enum(['mainnet', 'custom']),
    adapterAssetId: z.string().trim().min(1).max(512),
    name: z.string().trim().min(1).max(120),
    symbol: z.string().trim().min(1).max(24),
    decimals: z.number().int().min(0).max(255),
    accent: z.string().regex(/^#[a-fA-F0-9]{6}$/u),
    logoDataUrl: z
      .string()
      .max(350_000)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u)
      .optional(),
    createdAt: z.string().datetime(),
    metadata: z.record(z.string(), z.string().max(1_024)).refine(
      (metadata) => Object.keys(metadata).length <= 24,
      'Custom asset metadata has too many fields'
    )
  })
  .strict()
  .superRefine((asset, context) => {
    if (asset.protocol === 'evm-erc20' && asset.decimals > 30) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['decimals'],
        message: 'ARX supports custom EVM tokens with 0 to 30 decimals'
      })
    }
    if (asset.protocol === 'evm-native') {
      const chainId = asset.metadata.chainId
      if (
        !asset.networkId.startsWith('custom-evm-') ||
        asset.environment !== 'custom' ||
        asset.decimals !== 18 ||
        !chainId ||
        !/^\d+$/u.test(chainId) ||
        asset.adapterAssetId !== `evm:native:${chainId}`
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Custom EVM native asset identity is inconsistent'
        })
      }
    }
  })

const walletAssetCatalogSchema: z.ZodType<WalletAssetCatalog> = z
  .object({
    version: z.literal(1),
    profileId: z.string().regex(/^[a-f0-9]{24}$/u).optional(),
    hiddenAssetIds: z.array(walletAssetKeySchema).max(256).default([]),
    customAssets: z.array(customAssetDefinitionSchema).max(128).default([]),
    customEvmNetworks: z.array(customEvmNetworkSchema).max(32).default([])
  })
  .strict() as unknown as z.ZodType<WalletAssetCatalog>

const REMOVED_TEST_NETWORK_IDS = new Set([
  'sepolia',
  'bitcoin-signet-taproot',
  'bitcoin-signet-native-segwit',
  'bitcoin-signet-nested-segwit',
  'bitcoin-signet-legacy',
  'solana-devnet',
  'tron-nile',
  'ton-testnet',
  'xrp-testnet',
  'sui-testnet',
  'sui-devnet',
  'sui-localnet',
  'stellar-testnet',
  'aptos-testnet',
  'dogecoin-testnet',
  'litecoin-testnet',
  'bitcoin-cash-testnet',
  'monero-stagenet',
  'zcash-testnet'
])

const REMOVED_TEST_SWAP_ASSET_OPTION_IDS = new Set([
  'eth-sepolia',
  'usdt-sepolia',
  'usdc-sepolia'
])

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function referencesRemovedTestNetwork(value: unknown): boolean {
  const item = record(value)
  if (!item) return false
  return [
    item.networkId,
    item.sourceNetworkId,
    item.destinationNetworkId
  ].some((networkId) =>
    typeof networkId === 'string' && REMOVED_TEST_NETWORK_IDS.has(networkId)
  ) || [item.fromAssetOptionId, item.toAssetOptionId].some((assetOptionId) =>
    typeof assetOptionId === 'string' &&
    REMOVED_TEST_SWAP_ASSET_OPTION_IDS.has(assetOptionId)
  )
}

/**
 * One-way public-state migration for the removal of shipped test networks.
 * Wallet identity/vault data and all mainnet records are copied unchanged;
 * only rows that explicitly reference a removed test network are discarded.
 */
function migrateRemovedTestNetworks(value: unknown): unknown {
  const state = record(value)
  if (!state) return value
  const migrated: Record<string, unknown> = { ...state }

  const catalog = record(state.assetCatalog)
  if (catalog) {
    migrated.assetCatalog = {
      ...catalog,
      customAssets: Array.isArray(catalog.customAssets)
        ? catalog.customAssets.filter((candidate) => {
            const asset = record(candidate)
            return Boolean(
              asset &&
              asset.environment !== 'testnet' &&
              !(typeof asset.networkId === 'string' &&
                REMOVED_TEST_NETWORK_IDS.has(asset.networkId))
            )
          })
        : catalog.customAssets
    }
  }

  for (const key of [
    'evmTransactions',
    'tronTransactions',
    'xrpTransactions',
    'swapHistory',
    'swapExecutions',
    'crossChainOperations'
  ]) {
    const rows = state[key]
    if (Array.isArray(rows)) {
      migrated[key] = rows.filter((row) => !referencesRemovedTestNetwork(row))
    }
  }

  const settings = record(state.swapSettings)
  if (
    settings &&
    (referencesRemovedTestNetwork(settings) ||
      settings.selectedProviderId === 'uniswap-v3' ||
      (Array.isArray(settings.enabledProviderIds) &&
        settings.enabledProviderIds.includes('uniswap-v3')))
  ) {
    migrated.swapSettings = {
      version: 9,
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      selectedProviderId: 'uniswap',
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS],
      providerSort:
        settings.providerSort === 'gas' ||
        settings.providerSort === 'duration' ||
        settings.providerSort === 'received'
          ? settings.providerSort
          : 'recommended',
      slippage: settings.slippage,
      providersExpanded: Boolean(settings.providersExpanded),
      quoteDetailsExpanded: Boolean(settings.quoteDetailsExpanded)
    }
  }

  return migrated
}

const publicStateSchema = z.preprocess(
  migrateRemovedTestNetworks,
  z.object({
    version: z.literal(1),
    walletProfile: walletPublicProfileSchema.optional(),
    assetCatalog: walletAssetCatalogSchema.default({
      version: 1,
      hiddenAssetIds: [],
      customAssets: [],
      customEvmNetworks: []
    }),
    evmTransactions: z.array(evmOutgoingTransactionSchema).max(250).default([]),
    tronTransactions: z
      .array(tronOutgoingTransactionSchema)
      .max(250)
      .default([]),
    xrpTransactions: z
      .array(xrpOutgoingTransactionSchema)
      .max(250)
      .default([]),
    swapSettings: swapLocalSettingsSchema,
    swapHistory: z.array(swapHistoryItemSchema).max(50).default([]),
    swapExecutions: z
      .array(swapExecutionCheckpointSchema)
      .max(10)
      .default([]),
    crossChainOperations: z
      .array(crossChainSwapOperationSchema)
      .max(25)
      .default([])
  }).strict()
)

const DEFAULT_SWAP_SETTINGS: SwapLocalSettings = {
  version: 9,
  fromAssetOptionId: 'usdt-ethereum',
  toAssetOptionId: 'usdc-ethereum',
  selectedProviderId: 'uniswap',
  enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS],
  providerSort: 'recommended',
  slippage: {
    mode: 'auto',
    basisPoints: 50
  },
  providersExpanded: false,
  quoteDetailsExpanded: false
}

function createDefaultState(): ARXPublicState {
  return {
    version: 1,
    assetCatalog: createEmptyAssetCatalog(),
    evmTransactions: [],
    tronTransactions: [],
    xrpTransactions: [],
    swapSettings: structuredClone(DEFAULT_SWAP_SETTINGS),
    swapHistory: [],
    swapExecutions: [],
    crossChainOperations: []
  }
}

export function createEmptyAssetCatalog(
  profileId?: string
): WalletAssetCatalog {
  return {
    version: 1,
    ...(profileId ? { profileId } : {}),
    hiddenAssetIds: [],
    customAssets: [],
    customEvmNetworks: []
  }
}

function cloneState(state: ARXPublicState): ARXPublicState {
  return structuredClone(state)
}

/**
 * A confirmed Maya ZEC payout is protocol settlement. The wallet's later
 * transparent-to-Ironwood shield must not leave the separately persisted swap
 * history row looking pending on a cold start.
 */
export function mergeKnownMayachainZcashHistory(
  history: readonly SwapHistoryItem[],
  operations: readonly CrossChainSwapOperation[]
): SwapHistoryItem[] {
  const settled = new Map(
    operations.flatMap((operation) =>
      operation.version === 2 &&
      operation.providerId === 'mayachain' &&
      operation.destinationNetworkId === 'zcash-mainnet' &&
      operation.destinationTxHash &&
      operation.amountOutActual &&
      operation.status !== 'failed' &&
      operation.status !== 'refunded'
        ? [[operation.id, operation] as const]
        : []
    )
  )
  if (settled.size === 0) return [...history]
  return history.map((item) => {
    const operation = settled.get(item.id)
    if (!operation) return item
    const shielded = operation.zcashDestinationShielding?.status === 'confirmed'
    return {
      ...item,
      status: 'confirmed',
      amountOut: operation.amountOutActual!,
      destinationTxHash: operation.destinationTxHash!,
      ...(operation.destinationExplorerUrl
        ? { destinationExplorerUrl: operation.destinationExplorerUrl }
        : {}),
      statusMessage: shielded
        ? 'MayaChain swap completed and the ZEC payout is shielded in Ironwood'
        : 'MayaChain swap completed; automatic Ironwood shielding is continuing in the background'
    }
  })
}

export class PublicStateStore {
  readonly #filePath: string
  #state: ARXPublicState | null = null
  #loadPromise: Promise<ARXPublicState> | null = null
  #writeQueue: Promise<void> = Promise.resolve()
  #mutationQueue: Promise<void> = Promise.resolve()

  constructor(filePath: string) {
    this.#filePath = filePath
  }

  async #ensureLoaded(): Promise<ARXPublicState> {
    if (this.#state) return this.#state
    if (!this.#loadPromise) {
      this.#loadPromise = (async () => {
        try {
          const info = await stat(this.#filePath)
          if (!info.isFile() || info.size > MAX_PUBLIC_STATE_BYTES) {
            throw new Error(
              'ARX public state exceeds the safe file-size limit'
            )
          }
          const serialized = await readFile(this.#filePath, 'utf8')
          const stored = JSON.parse(serialized) as unknown
          const parsed = publicStateSchema.parse(stored)
          this.#state = parsed
          if (JSON.stringify(stored) !== JSON.stringify(parsed)) {
            await this.#write(parsed)
          }
          return parsed
        } catch (error) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 'ENOENT'
          ) {
            const fresh = createDefaultState()
            this.#state = fresh
            await this.#write(fresh)
            return fresh
          }
          this.#loadPromise = null
          throw new Error('ARX public state is invalid or unreadable', {
            cause: error
          })
        }
      })()
    }
    return this.#loadPromise
  }

  async load(): Promise<ARXPublicState> {
    const state = await this.#ensureLoaded()
    return cloneState(state)
  }

  async getState(): Promise<ARXPublicState> {
    return this.load()
  }

  async setWalletProfile(profile: WalletPublicProfile): Promise<ARXPublicState> {
    return this.#mutate((state) => {
      const assetCatalog =
        state.assetCatalog.profileId === profile.id
          ? state.assetCatalog
          : createEmptyAssetCatalog(profile.id)
      const next = publicStateSchema.parse({
        ...state,
        walletProfile: profile,
        assetCatalog
      })
      return {
        state: next,
        result: cloneState(next)
      }
    })
  }

  async replaceWalletProfile(
    profile: WalletPublicProfile
  ): Promise<ARXPublicState> {
    return this.#mutate((state) => {
      const next = publicStateSchema.parse({
        ...state,
        walletProfile: profile,
        assetCatalog: createEmptyAssetCatalog(profile.id),
        evmTransactions: [],
        tronTransactions: [],
        xrpTransactions: [],
        swapHistory: [],
        swapExecutions: [],
        crossChainOperations: []
      })
      return {
        state: next,
        result: cloneState(next)
      }
    })
  }

  async getAssetCatalog(profileId?: string): Promise<WalletAssetCatalog> {
    const state = await this.getState()
    if (
      profileId &&
      state.assetCatalog.profileId &&
      state.assetCatalog.profileId !== profileId
    ) {
      return createEmptyAssetCatalog(profileId)
    }
    return structuredClone(
      profileId && !state.assetCatalog.profileId
        ? { ...state.assetCatalog, profileId }
        : state.assetCatalog
    )
  }

  async mutateAssetCatalog(
    profileId: string,
    mutation: (catalog: WalletAssetCatalog) => WalletAssetCatalog
  ): Promise<WalletAssetCatalog> {
    return this.#mutate((state) => {
      const current =
        state.assetCatalog.profileId === profileId
          ? state.assetCatalog
          : createEmptyAssetCatalog(profileId)
      const assetCatalog = walletAssetCatalogSchema.parse(
        mutation(structuredClone(current))
      )
      if (assetCatalog.profileId !== profileId) {
        throw new Error('Asset catalog profile identity changed during mutation')
      }
      const next = publicStateSchema.parse({ ...state, assetCatalog })
      return {
        state: next,
        result: structuredClone(assetCatalog)
      }
    })
  }

  async updateSwapSettings(
    patch: Partial<SwapLocalSettings>
  ): Promise<SwapLocalSettings> {
    return this.#mutate((state) => {
      const swapSettings = swapLocalSettingsSchema.parse({
        ...state.swapSettings,
        ...patch,
        version: 9
      })
      const next = publicStateSchema.parse({
        ...state,
        swapSettings
      })
      return {
        state: next,
        result: structuredClone(swapSettings)
      }
    })
  }

  async upsertEvmTransaction(
    transaction: EvmOutgoingTransaction
  ): Promise<EvmOutgoingTransaction> {
    return this.#mutate((state) => {
      const validated = evmOutgoingTransactionSchema.parse(transaction)
      if (state.walletProfile?.id !== validated.profileId) {
        throw new Error('EVM transaction journal does not match the active wallet')
      }
      const candidates = [
        validated,
        ...state.evmTransactions.filter(
          (entry) => entry.txHash.toLowerCase() !== validated.txHash.toLowerCase()
        )
      ]
      if (candidates.slice(250).some(isRecoverableEvmTransaction)) {
        throw new Error(
          'EVM transaction journal is full of unresolved transactions'
        )
      }
      const evmTransactions = candidates.slice(0, 250)
      const next = publicStateSchema.parse({
        ...state,
        evmTransactions
      })
      return {
        state: next,
        result: structuredClone(validated)
      }
    })
  }

  async markEvmTransactionSubmitted(
    profileId: string,
    txHash: string,
    acceptedAt: string
  ): Promise<EvmOutgoingTransaction> {
    return this.#mutate((state) => {
      const index = state.evmTransactions.findIndex(
        (entry) =>
          entry.profileId === profileId &&
          entry.txHash.toLowerCase() === txHash.toLowerCase()
      )
      if (index < 0) throw new Error('EVM transaction checkpoint is missing')
      const current = state.evmTransactions[index]
      const submitted = evmOutgoingTransactionSchema.parse({
        ...current,
        status: 'submitted',
        acceptedAt,
        updatedAt: acceptedAt,
        blockNumber: undefined,
        blockHash: undefined,
        reorgedFrom: undefined
      })
      const evmTransactions = state.evmTransactions.map((entry, entryIndex) => {
        if (entryIndex === index) return submitted
        if (
          submitted.replacesTxHash &&
          entry.profileId === profileId &&
          entry.txHash.toLowerCase() === submitted.replacesTxHash.toLowerCase()
        ) {
          return evmOutgoingTransactionSchema.parse({
            ...entry,
            status: 'replaced',
            replacedByTxHash: submitted.txHash,
            updatedAt: acceptedAt
          })
        }
        return entry
      })
      const next = publicStateSchema.parse({ ...state, evmTransactions })
      return {
        state: next,
        result: structuredClone(submitted)
      }
    })
  }

  async getEvmTransactions(
    profileId?: string
  ): Promise<EvmOutgoingTransaction[]> {
    const state = await this.#ensureLoaded()
    return structuredClone(
      profileId
        ? state.evmTransactions.filter((entry) => entry.profileId === profileId)
        : state.evmTransactions
    )
  }

  async upsertTronTransaction(
    transaction: TronOutgoingTransaction
  ): Promise<TronOutgoingTransaction> {
    return this.#mutate((state) => {
      const validated = tronOutgoingTransactionSchema.parse(transaction)
      if (state.walletProfile?.id !== validated.profileId) {
        throw new Error('TRON transaction journal does not match the active wallet')
      }
      const candidates = [
        validated,
        ...state.tronTransactions.filter(
          (entry) => entry.txid !== validated.txid
        )
      ]
      if (candidates.slice(250).some(isRecoverableTronTransaction)) {
        throw new Error(
          'TRON transaction journal is full of unresolved transactions'
        )
      }
      const tronTransactions = candidates.slice(0, 250)
      const next = publicStateSchema.parse({
        ...state,
        tronTransactions
      })
      return {
        state: next,
        result: structuredClone(validated)
      }
    })
  }

  async getTronTransactions(
    profileId?: string
  ): Promise<TronOutgoingTransaction[]> {
    const state = await this.#ensureLoaded()
    return structuredClone(
      profileId
        ? state.tronTransactions.filter((entry) => entry.profileId === profileId)
        : state.tronTransactions
    )
  }

  async upsertXrpTransaction(
    transaction: XrpOutgoingTransaction
  ): Promise<XrpOutgoingTransaction> {
    return this.#mutate((state) => {
      const validated = xrpOutgoingTransactionSchema.parse(transaction)
      if (state.walletProfile?.id !== validated.profileId) {
        throw new Error('XRP transaction journal does not match the active wallet')
      }
      const candidates = [
        validated,
        ...state.xrpTransactions.filter((entry) => entry.txid !== validated.txid)
      ]
      if (candidates.slice(250).some(isRecoverableXrpTransaction)) {
        throw new Error('XRP transaction journal is full of unresolved transactions')
      }
      const xrpTransactions = candidates.slice(0, 250)
      const next = publicStateSchema.parse({
        ...state,
        xrpTransactions
      })
      return {
        state: next,
        result: structuredClone(validated)
      }
    })
  }

  async getXrpTransactions(
    profileId?: string
  ): Promise<XrpOutgoingTransaction[]> {
    const state = await this.#ensureLoaded()
    return structuredClone(
      profileId
        ? state.xrpTransactions.filter((entry) => entry.profileId === profileId)
        : state.xrpTransactions
    )
  }

  async appendSwapHistory(item: SwapHistoryItem): Promise<SwapHistoryItem[]> {
    return this.#mutate((state) => {
      const swapHistory = [
        swapHistoryItemSchema.parse(item),
        ...state.swapHistory.filter((entry) => entry.id !== item.id)
      ].slice(0, 50)
      const next = publicStateSchema.parse({
        ...state,
        swapHistory
      })
      return {
        state: next,
        result: structuredClone(swapHistory)
      }
    })
  }

  async upsertSwapExecution(
    checkpoint: SwapExecutionCheckpoint
  ): Promise<SwapExecutionCheckpoint> {
    return this.#mutate((state) => {
      const validated = swapExecutionCheckpointSchema.parse(checkpoint)
      const swapExecutions = [
        validated,
        ...state.swapExecutions.filter((entry) => entry.id !== validated.id)
      ].slice(0, 10)
      const next = publicStateSchema.parse({
        ...state,
        swapExecutions
      })
      return {
        state: next,
        result: structuredClone(validated)
      }
    })
  }

  async updateSwapExecutionTransaction(
    id: string,
    kind: SwapExecutionTransactionKind,
    transaction: SwapExecutionTransactionCheckpoint
  ): Promise<SwapExecutionCheckpoint> {
    return this.#mutate((state) => {
      const current = state.swapExecutions.find((entry) => entry.id === id)
      if (!current) throw new Error('Swap execution checkpoint is missing')
      const updated = swapExecutionCheckpointSchema.parse({
        ...current,
        updatedAt: new Date().toISOString(),
        transactions: {
          ...current.transactions,
          [kind]: current.version === 3
            ? solanaSwapExecutionTransactionSchema.parse(transaction)
            : swapExecutionTransactionSchema.parse(transaction)
        }
      })
      const next = publicStateSchema.parse({
        ...state,
        swapExecutions: state.swapExecutions.map((entry) =>
          entry.id === id ? updated : entry
        )
      })
      return {
        state: next,
        result: structuredClone(updated)
      }
    })
  }

  async removeSwapExecution(id: string): Promise<void> {
    return this.#mutate((state) => {
      const next = publicStateSchema.parse({
        ...state,
        swapExecutions: state.swapExecutions.filter((entry) => entry.id !== id)
      })
      return { state: next, result: undefined }
    })
  }

  async completeSwapExecution(
    id: string,
    item: SwapHistoryItem
  ): Promise<SwapHistoryItem[]> {
    return this.#mutate((state) => {
      const historyItem = swapHistoryItemSchema.parse(item)
      const checkpoint = state.swapExecutions.find((entry) => entry.id === id)
      if (!checkpoint) throw new Error('Swap execution checkpoint is missing')
      const swap = checkpoint.transactions.swap
      const expectedTransactionStatus =
        historyItem.status === 'confirmed'
          ? 'confirmed'
          : historyItem.status === 'failed'
            ? 'failed'
            : undefined
      if (
        !swap ||
        !expectedTransactionStatus ||
        swap.status !== expectedTransactionStatus ||
        swap.txHash.toLowerCase() !== historyItem.txHash.toLowerCase() ||
        checkpoint.providerId !== historyItem.providerId ||
        checkpoint.networkId !== historyItem.networkId ||
        checkpoint.fromAssetOptionId !== historyItem.fromAssetOptionId ||
        checkpoint.toAssetOptionId !== historyItem.toAssetOptionId ||
        checkpoint.amountIn !== historyItem.amountIn
      ) {
        throw new Error('Confirmed swap history does not match its checkpoint')
      }
      const swapHistory = [
        historyItem,
        ...state.swapHistory.filter(
          (entry) => entry.id !== historyItem.id && entry.txHash !== historyItem.txHash
        )
      ].slice(0, 50)
      const next = publicStateSchema.parse({
        ...state,
        swapHistory,
        swapExecutions: state.swapExecutions.filter((entry) => entry.id !== id)
      })
      return {
        state: next,
        result: structuredClone(swapHistory)
      }
    })
  }

  async getSwapHistory(): Promise<SwapHistoryItem[]> {
    const state = await this.#ensureLoaded()
    return structuredClone(
      mergeKnownMayachainZcashHistory(
        state.swapHistory,
        state.crossChainOperations
      )
    )
  }

  async getSwapExecutions(): Promise<SwapExecutionCheckpoint[]> {
    const state = await this.#ensureLoaded()
    return structuredClone(state.swapExecutions)
  }

  async upsertCrossChainOperation(
    operation: CrossChainSwapOperation
  ): Promise<CrossChainSwapOperation> {
    return this.#mutate((state) => {
      const validated = crossChainSwapOperationSchema.parse(operation)
      if (state.walletProfile?.id !== validated.profileId) {
        throw new Error(
          'Cross-chain operation does not match the active wallet'
        )
      }
      const crossChainOperations = [
        validated,
        ...state.crossChainOperations.filter(
          (entry) => entry.id !== validated.id
        )
      ].slice(0, 25)
      const next = publicStateSchema.parse({
        ...state,
        crossChainOperations
      })
      return {
        state: next,
        result: structuredClone(validated)
      }
    })
  }

  async getCrossChainOperations(
    profileId?: string
  ): Promise<CrossChainSwapOperation[]> {
    const state = await this.#ensureLoaded()
    return structuredClone(
      profileId
        ? state.crossChainOperations.filter(
            (entry) => entry.profileId === profileId
          )
        : state.crossChainOperations
    )
  }

  async #mutate<T>(
    mutation: (state: ARXPublicState) => {
      state: ARXPublicState
      result: T
    }
  ): Promise<T> {
    const operation = this.#mutationQueue.then(async () => {
      const current = cloneState(await this.#ensureLoaded())
      const { state, result } = mutation(current)
      await this.#write(state)
      this.#state = state
      return result
    })
    this.#mutationQueue = operation.then(
      () => undefined,
      () => undefined
    )
    return operation
  }

  async #write(state: ARXPublicState): Promise<void> {
    const serialized = `${JSON.stringify(state, null, 2)}\n`
    const operation = this.#writeQueue.then(async () => {
      await mkdir(dirname(this.#filePath), {
        recursive: true,
        mode: 0o700
      })
      await writeFileAtomic(this.#filePath, serialized, {
        encoding: 'utf8',
        mode: 0o600
      })
    })
    this.#writeQueue = operation.then(
      () => undefined,
      () => undefined
    )
    await operation
  }
}

export function getDefaultSwapSettings(): SwapLocalSettings {
  return structuredClone(DEFAULT_SWAP_SETTINGS)
}
