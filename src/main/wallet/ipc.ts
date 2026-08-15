import { writeFile } from 'node:fs/promises'

import {
  BrowserWindow,
  dialog,
  ipcMain,
  shell
} from 'electron'
import { z } from 'zod'

import { ARX_IPC } from '../../shared/ipc'
import type {
  AddCustomAssetRequest,
  RemoveCustomAssetRequest,
  SetAssetVisibilityRequest,
  WalletAssetKey,
  WalletNetworkKey
} from '../../shared/assets'
import type {
  CustomAssetRefreshRequest,
  CustomAssetSendDraft,
  LinkedWalletProfileKind,
  WalletExperienceMode
} from '../../shared/wallet'
import { assertMainFrameIpcSender } from '../ipcSecurity'
import { requireNativeApproval } from '../nativeApproval'
import {
  BTC_ADDRESS_TYPES,
  EVM_WALLET_NETWORK_IDS,
  isSwapAssetOptionId,
  SWAP_PROVIDER_IDS,
  WALLET_ASSET_IDS,
  WALLET_EXPERIENCE_MODES,
  WALLET_NETWORK_IDS,
  WALLET_PASSWORD_MAXIMUM_CHARACTERS,
  WALLET_PASSWORD_MINIMUM_CHARACTERS,
  type BtcAddressType,
  type OperationalWalletProfileKind,
  type SwapAssetOptionId,
  type SwapLocalSettings,
  type WalletAssetId,
  type WalletNetworkId,
  type WalletRecipientValidationRequest
} from '../../shared/wallet'
import { WalletEngine } from './engine'
import { getTransactionExplorerUrl } from './explorers'
import { WalletProfileManager } from './profileManager'
import type {
  NotificationProfileContext,
  NotificationService
} from '../notifications/notificationService'

const assetIdSchema = z.enum(WALLET_ASSET_IDS)
const walletExperienceModeSchema = z.enum(WALLET_EXPERIENCE_MODES)
const networkIdSchema = z.enum(WALLET_NETWORK_IDS)
const swapAssetOptionIdSchema = z.custom<SwapAssetOptionId>(
  isSwapAssetOptionId,
  'Invalid swap asset option identifier'
)
const mnemonicSchema = z.string().trim().min(1).max(2_000)
const currentPasswordSchema = z
  .string()
  .min(1)
  .max(WALLET_PASSWORD_MAXIMUM_CHARACTERS)
const newPasswordSchema = z
  .string()
  .min(WALLET_PASSWORD_MINIMUM_CHARACTERS)
  .max(WALLET_PASSWORD_MAXIMUM_CHARACTERS)
const walletUnlockRequestSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('device') }).strict(),
  z
    .object({
      method: z.literal('password'),
      password: currentPasswordSchema
    })
    .strict(),
  z
    .object({
      method: z.literal('recovery'),
      recoveryPhrase: mnemonicSchema
    })
    .strict()
])
const passwordAuthorizationSchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('password'),
      password: currentPasswordSchema
    })
    .strict(),
  z
    .object({
      method: z.literal('recovery'),
      recoveryPhrase: mnemonicSchema
    })
    .strict()
])
const changePasswordRequestSchema = z
  .object({
    authorization: passwordAuthorizationSchema,
    newPassword: newPasswordSchema
  })
  .strict()
const disablePasswordRequestSchema = z
  .object({
    authorization: passwordAuthorizationSchema
  })
  .strict()
const assetNetworkRequestSchema = z
  .object({
    assetId: assetIdSchema,
    networkId: networkIdSchema
  })
  .strict()
const swapSlippageSettingSchema = z
  .object({
    mode: z.enum(['auto', 'custom']),
    basisPoints: z.number().int().min(1).max(5_000)
  })
  .strict()
const swapSettingsPatchSchema = z
  .object({
    version: z.literal(3).optional(),
    fromAssetOptionId: swapAssetOptionIdSchema.optional(),
    toAssetOptionId: swapAssetOptionIdSchema.optional(),
    selectedProviderId: z.enum(SWAP_PROVIDER_IDS).optional(),
    enabledProviderIds: z
      .array(z.enum(SWAP_PROVIDER_IDS))
      .min(1)
      .max(100)
      .optional(),
    providerSort: z
      .enum(['recommended', 'gas', 'duration', 'received'])
      .optional(),
    slippage: swapSlippageSettingSchema.optional(),
    providersExpanded: z.boolean().optional(),
    quoteDetailsExpanded: z.boolean().optional()
  })
  .strict()
const walletRefreshRequestSchema = z
  .object({
    assetIds: z.array(assetIdSchema).min(1).max(WALLET_ASSET_IDS.length).optional(),
    networkIds: z
      .array(networkIdSchema)
      .min(1)
      .max(WALLET_NETWORK_IDS.length)
      .optional(),
    includeMarket: z.boolean().optional(),
    marketAssetIds: z
      .array(assetIdSchema)
      .min(1)
      .max(WALLET_ASSET_IDS.length)
      .optional(),
    includeHistory: z.boolean().optional()
  })
  .strict()
const walletSendDraftSchema = assetNetworkRequestSchema
  .extend({
    to: z.string().trim().min(1).max(256),
    amount: z.string().trim().min(1).max(120),
    sendMax: z.boolean().optional()
  })
  .strict()
const zcashPoolTransferRequestSchema = z
  .object({ direction: z.enum(['shield', 'unshield']) })
  .strict()
const walletSweepDraftSchema = assetNetworkRequestSchema
  .extend({
    sourceSecret: z.string().trim().min(1).max(2_000)
  })
  .strict()
const previewIdSchema = z.string().uuid()
const transactionExplorerRequestSchema = z
  .object({
    networkId: networkIdSchema,
    txid: z.string().trim().min(1).max(160)
  })
  .strict()
const evmPendingTransactionActionSchema = z
  .object({
    networkId: z.enum(EVM_WALLET_NETWORK_IDS),
    txid: z.string().trim().regex(/^0x[a-fA-F0-9]{64}$/u),
    action: z.enum(['speed-up', 'cancel'])
  })
  .strict()
const swapQuoteRequestSchema = z
  .object({
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    amount: z.string().trim().min(1).max(120),
    slippage: swapSlippageSettingSchema,
    providerId: z.enum(SWAP_PROVIDER_IDS).optional()
  })
  .strict()
const transactionExportSchema = z
  .object({
    suggestedName: z.string().regex(/^[a-zA-Z0-9._-]{1,120}$/u),
    csv: z.string().max(5 * 1024 * 1024)
  })
  .strict()
const customAssetIdSchema = z.string().regex(/^custom-[a-f0-9]{24}$/u)
const customEvmNetworkIdSchema = z
  .string()
  .regex(/^custom-evm-[a-f0-9]{24}$/u)
const customAssetRefreshRequestSchema = z
  .object({ assetId: customAssetIdSchema })
  .strict()
const customAssetSendDraftSchema = customAssetRefreshRequestSchema
  .extend({
    to: z.string().trim().min(1).max(512),
    amount: z.string().trim().min(1).max(120),
    sendMax: z.boolean().optional()
  })
  .strict()
const walletAssetKeySchema = z.union([assetIdSchema, customAssetIdSchema])
const walletNetworkKeySchema = z.union([
  networkIdSchema,
  customEvmNetworkIdSchema
])
const walletRecipientValidationRequestSchema = z
  .object({
    assetId: walletAssetKeySchema,
    networkId: walletNetworkKeySchema,
    address: z.string().trim().min(1).max(512)
  })
  .strict()
const displayNameSchema = z.string().trim().min(1).max(120)
const displaySymbolSchema = z.string().trim().min(1).max(24)
const chainIdentifierSchema = z.string().trim().min(1).max(512)
const customEvmNetworkInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    rpcUrl: z.string().trim().url().max(2_048),
    chainId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    nativeSymbol: z.string().trim().regex(/^[A-Za-z0-9]{1,12}$/u),
    explorerUrl: z.string().trim().url().max(2_048)
  })
  .strict()
const addCustomAssetRequestSchema = z.discriminatedUnion('protocol', [
  z
    .object({
      protocol: z.literal('evm-erc20'),
      network: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('builtin'),
            networkId: z.enum(EVM_WALLET_NETWORK_IDS)
          })
          .strict(),
        z
          .object({
            kind: z.literal('custom'),
            definition: customEvmNetworkInputSchema
          })
          .strict()
      ]),
      contractAddress: chainIdentifierSchema
    })
    .strict(),
  z
    .object({
      protocol: z.literal('solana-spl'),
      networkId: z.literal('solana'),
      mintAddress: chainIdentifierSchema,
      name: displayNameSchema,
      symbol: displaySymbolSchema
    })
    .strict(),
  z
    .object({
      protocol: z.literal('tron-trc20'),
      networkId: z.literal('tron-mainnet'),
      contractAddress: chainIdentifierSchema
    })
    .strict(),
  z
    .object({
      protocol: z.literal('ton-jetton'),
      networkId: z.literal('ton-mainnet'),
      masterAddress: chainIdentifierSchema,
      name: displayNameSchema,
      symbol: displaySymbolSchema,
      decimals: z.number().int().min(0).max(255)
    })
    .strict(),
  z
    .object({
      protocol: z.literal('sui-coin'),
      networkId: z.literal('sui-mainnet'),
      coinType: chainIdentifierSchema
    })
    .strict(),
  z
    .object({
      protocol: z.literal('aptos-coin'),
      networkId: z.literal('aptos-mainnet'),
      coinType: chainIdentifierSchema
    })
    .strict(),
  z
    .object({
      protocol: z.literal('aptos-fa'),
      networkId: z.literal('aptos-mainnet'),
      metadataAddress: chainIdentifierSchema
    })
    .strict(),
  z
    .object({
      protocol: z.literal('stellar-issued'),
      networkId: z.literal('stellar-mainnet'),
      assetCode: z.string().trim().min(1).max(12),
      issuer: chainIdentifierSchema
    })
    .strict(),
  z
    .object({
      protocol: z.literal('xrp-issued'),
      networkId: z.literal('xrp-mainnet'),
      currencyCode: z.string().trim().min(3).max(40),
      issuer: chainIdentifierSchema
    })
    .strict()
])
const removeCustomAssetRequestSchema = z
  .object({ assetId: customAssetIdSchema })
  .strict()
const setAssetVisibilityRequestSchema = z
  .object({
    assetId: walletAssetKeySchema,
    visible: z.boolean()
  })
  .strict()
const operationalProfileSchema = z.enum(['main', 'agent', 'anonymous'])
const secondaryProfileSchema = z.enum(['agent', 'anonymous'])
const profileVisibilitySchema = z
  .object({
    profile: secondaryProfileSchema,
    visible: z.boolean()
  })
  .strict()
const anonymousSeedKindSchema = z.enum(['public', '0zk'])
const linkedWalletProfileSchema = z.enum(['main', 'agent'])
const linkedProfileReceiveAddressSchema = z
  .object({
    profile: linkedWalletProfileSchema,
    assetId: walletAssetKeySchema,
    networkId: walletNetworkKeySchema
  })
  .strict()

export function registerWalletIpc(
  target: WalletProfileManager | WalletEngine,
  notifications?: NotificationService
): void {
  const profiles =
    typeof (target as WalletProfileManager).getActiveEngine === 'function'
      ? (target as WalletProfileManager)
      : null
  const engine = new Proxy({} as WalletEngine, {
    get(_target, property) {
      const active = profiles ? profiles.getActiveEngine() : (target as WalletEngine)
      const value = Reflect.get(active, property)
      return typeof value === 'function' ? value.bind(active) : value
    }
  })
  const activeEngine = (): WalletEngine =>
    profiles ? profiles.getActiveEngine() : (target as WalletEngine)
  const notificationContext = async (
    currentEngine: WalletEngine
  ): Promise<NotificationProfileContext | undefined> => {
    if (!notifications) return undefined
    try {
      const status = await currentEngine.getStatus()
      if (!status.profile) return undefined
      return {
        kind: profiles?.getActiveProfileKind() ?? 'main',
        id: status.profile.id
      }
    } catch (error: unknown) {
      console.error('[notifications] Unable to resolve wallet context', error)
      return undefined
    }
  }
  const observeSwapHistory = async (
    currentEngine: WalletEngine,
    context: NotificationProfileContext
  ): Promise<void> => {
    if (!notifications) return
    try {
      await notifications.observeSwapHistory(
        context,
        await currentEngine.getSwapHistory()
      )
    } catch (error: unknown) {
      console.error('[notifications] Unable to observe swap history', error)
    }
  }
  type IpcHandler = Parameters<typeof ipcMain.handle>[1]
  const handle = (channel: string, listener: IpcHandler): void => {
    ipcMain.handle(channel, (event, ...args) => {
      assertMainFrameIpcSender(event)
      return listener(event, ...args)
    })
  }

  if (profiles) {
    handle(ARX_IPC.walletProfileState, () => profiles.getProfileState())
    handle(ARX_IPC.walletConfigureExperience, (_event, mode: unknown) =>
      profiles.configureExperience(
        walletExperienceModeSchema.parse(mode) as WalletExperienceMode
      )
    )
    handle(ARX_IPC.walletSwitchProfile, (_event, profile: unknown) =>
      profiles.switchProfile(operationalProfileSchema.parse(profile))
    )
    handle(ARX_IPC.walletCreateAgent, () => profiles.createAgentWallet())
    handle(ARX_IPC.walletCreateAnonymous, () =>
      profiles.createAnonymousWallet()
    )
    handle(ARX_IPC.walletCompletePrivacyUpgrade, () =>
      profiles.completePrivacyUpgrade()
    )
    handle(
      ARX_IPC.walletSetProfileVisibility,
      (_event, request: unknown) => {
        const parsed = profileVisibilitySchema.parse(request)
        return profiles.setProfileVisibility(parsed.profile, parsed.visible)
      }
    )
    handle(
      ARX_IPC.walletLinkedProfileReceiveAddress,
      (_event, request: unknown) =>
        profiles.getLinkedProfileReceiveAddress(
          linkedProfileReceiveAddressSchema.parse(request) as {
            profile: LinkedWalletProfileKind
            assetId: WalletAssetKey
            networkId: WalletNetworkKey
          }
      )
    )
    handle(
      ARX_IPC.walletBackupAnonymousSeed,
      async (event, kind: unknown, password: unknown) => {
        const parsedKind = anonymousSeedKindSchema.parse(kind)
        const parsedPassword =
          password === undefined || password === ''
            ? undefined
            : currentPasswordSchema.parse(password)
        await requireNativeApproval(event, {
          title: 'Reveal recovery phrase',
          message: `Allow ARX to reveal the Anonymous ${parsedKind === '0zk' ? '0zk' : 'public'} recovery phrase?`,
          detail:
            'Anyone with this phrase can control the corresponding wallet. Verify this native prompt before the phrase is released to the renderer.',
          confirmLabel: 'Reveal phrase'
        })
        return profiles.backupAnonymousSeed(
          parsedKind,
          parsedPassword
        )
      }
    )
    handle(
      ARX_IPC.walletCreateNewAnonymousPublicWallet,
      async (event, password: unknown) => {
        const parsedPassword =
          password === undefined || password === ''
            ? undefined
            : currentPasswordSchema.parse(password)
        await requireNativeApproval(event, {
          title: 'Replace Anonymous public wallet',
          message: 'Create a new Anonymous public wallet identity?',
          detail:
            'This changes every public-chain address for the Anonymous profile. Existing public funds are not moved automatically.',
          confirmLabel: 'Replace public wallet'
        })
        return profiles.createNewAnonymousPublicWallet(parsedPassword)
      }
    )
  }
  handle(ARX_IPC.walletStatus, () => engine.getStatus())
  handle(ARX_IPC.walletCreate, () => engine.createWallet())
  handle(ARX_IPC.walletRestore, (_event, mnemonic: unknown) =>
    engine.restoreWallet(mnemonicSchema.parse(mnemonic))
  )
  handle(ARX_IPC.walletReplace, async (event, mnemonic: unknown) => {
    const parsedMnemonic = mnemonicSchema.parse(mnemonic)
    await requireNativeApproval(event, {
      title: 'Replace wallet',
      message: 'Replace the active wallet with this recovery phrase?',
      detail:
        'The active public wallet identity will be replaced. Funds are not transferred from the previous addresses.',
      confirmLabel: 'Replace wallet'
    })
    return engine.replaceWallet(parsedMnemonic)
  })
  handle(ARX_IPC.walletUnlock, (_event, request: unknown) =>
    engine.unlockWallet(walletUnlockRequestSchema.parse(request))
  )
  handle(ARX_IPC.walletLock, () => engine.lockWallet())
  handle(ARX_IPC.walletBackupSeed, async (event, password: unknown) => {
    const parsedPassword =
      password === undefined || password === ''
        ? undefined
        : currentPasswordSchema.parse(password)
    await requireNativeApproval(event, {
      title: 'Reveal recovery phrase',
      message: 'Allow ARX to reveal the active wallet recovery phrase?',
      detail:
        'Anyone with this phrase can control the wallet. Verify this native prompt before the phrase is released to the renderer.',
      confirmLabel: 'Reveal phrase'
    })
    return engine.backupSeed(parsedPassword)
  })
  handle(ARX_IPC.walletSetUpPassword, (_event, password: unknown) =>
    engine.setUpPassword(newPasswordSchema.parse(password))
  )
  handle(ARX_IPC.walletChangePassword, (_event, request: unknown) =>
    engine.changePassword(changePasswordRequestSchema.parse(request))
  )
  handle(ARX_IPC.walletDisablePassword, (_event, request: unknown) =>
    engine.disablePassword(disablePasswordRequestSchema.parse(request))
  )
  handle(ARX_IPC.walletReceiveAddress, (_event, request: unknown) => {
    const parsed = assetNetworkRequestSchema.parse(request)
    return engine.getReceiveAddress({
      assetId: parsed.assetId as WalletAssetId,
      networkId: parsed.networkId as WalletNetworkId
    })
  })
  handle(
    ARX_IPC.walletRefreshPortfolio,
    async (_event, request: unknown = {}) => {
      const parsed = walletRefreshRequestSchema.parse(request)
      if (process.env.ARX_CAPTURE_PATH) {
        console.log(`[capture] wallet refresh ${JSON.stringify(parsed)}`)
      }
      const currentEngine = activeEngine()
      const snapshot = await currentEngine.refreshPortfolio(parsed)
      const context = await notificationContext(currentEngine)
      if (notifications && context) {
        await observeSwapHistory(currentEngine, context)
        await notifications
          .observeWalletSnapshot(context, snapshot, {
            historyRequested: parsed.includeHistory !== false
          })
          .catch((error: unknown) => {
            console.error(
              '[notifications] Unable to observe wallet history',
              error
            )
          })
      }
      return snapshot
    }
  )
  handle(ARX_IPC.walletGetCachedPortfolio, () =>
    engine.getCachedPortfolio()
  )
  handle(
    ARX_IPC.walletRefreshCustomAsset,
    async (_event, request: unknown) => {
      const currentEngine = activeEngine()
      const snapshot = await currentEngine.refreshCustomAsset(
        customAssetRefreshRequestSchema.parse(
          request
        ) as CustomAssetRefreshRequest
      )
      const context = await notificationContext(currentEngine)
      if (notifications && context) {
        await observeSwapHistory(currentEngine, context)
        await notifications
          .observeWalletSnapshot(
            context,
            {
              updatedAt: snapshot.updatedAt,
              networks: [snapshot],
              market: []
            },
            { historyRequested: true }
          )
          .catch((error: unknown) => {
            console.error(
              '[notifications] Unable to observe custom-asset history',
              error
            )
          })
      }
      return snapshot
    }
  )
  handle(ARX_IPC.walletValidateRecipient, (_event, request: unknown) =>
    engine.validateRecipient(
      walletRecipientValidationRequestSchema.parse(
        request
      ) as WalletRecipientValidationRequest
    )
  )
  handle(ARX_IPC.walletPreviewSend, (_event, draft: unknown) =>
    engine.previewSend(walletSendDraftSchema.parse(draft))
  )
  handle(
    ARX_IPC.walletPreviewZcashPoolTransfer,
    (_event, request: unknown) =>
      engine.previewZcashPoolTransfer(
        zcashPoolTransferRequestSchema.parse(request).direction
      )
  )
  handle(ARX_IPC.walletPreviewCustomAssetSend, (_event, draft: unknown) =>
    engine.previewCustomAssetSend(
      customAssetSendDraftSchema.parse(draft) as CustomAssetSendDraft
    )
  )
  handle(ARX_IPC.walletPreviewSweep, (_event, draft: unknown) =>
    engine.previewSweep(walletSweepDraftSchema.parse(draft))
  )
  handle(
    ARX_IPC.walletConfirmTransaction,
    async (_event, previewId: unknown) => {
      const parsedPreviewId = previewIdSchema.parse(previewId)
      // The ARX review sheet is the single transaction confirmation surface.
      // Re-read the immutable main-process authorization immediately before
      // signing so a stale, expired, or renderer-invented ID still fails.
      engine.getTransactionAuthorization(parsedPreviewId)
      return engine.confirmTransaction(parsedPreviewId)
    }
  )
  handle(
    ARX_IPC.walletCancelTransaction,
    (_event, previewId: unknown) => {
      engine.cancelTransaction(previewIdSchema.parse(previewId))
    }
  )
  handle(
    ARX_IPC.walletPreviewEvmPendingAction,
    (_event, request: unknown) =>
      engine.previewEvmPendingTransactionAction(
        evmPendingTransactionActionSchema.parse(request)
      )
  )
  handle(
    ARX_IPC.walletOpenTransactionExplorer,
    async (_event, request: unknown) => {
      const parsed = transactionExplorerRequestSchema.parse(request)
      await shell.openExternal(
        getTransactionExplorerUrl(
          parsed.networkId as WalletNetworkId,
          parsed.txid
        )
      )
    }
  )
  handle(ARX_IPC.walletExportPrivateKey, async (event, request: unknown) => {
    const parsed = assetNetworkRequestSchema.parse(request)
    await requireNativeApproval(event, {
      title: 'Reveal private key',
      message: `Allow ARX to reveal the ${parsed.networkId} private key?`,
      detail:
        'Anyone with this private key can spend the funds controlled by that account. Only continue if you deliberately requested this export.',
      confirmLabel: 'Reveal key'
    })
    return engine.exportPrivateKey({
      assetId: parsed.assetId as WalletAssetId,
      networkId: parsed.networkId as WalletNetworkId
    })
  })
  handle(
    ARX_IPC.walletExportBitcoinXpub,
    async (event, addressType: unknown) => {
      const parsedAddressType = z.enum(BTC_ADDRESS_TYPES).parse(
        addressType
      ) as BtcAddressType
      await requireNativeApproval(event, {
        title: 'Reveal Bitcoin extended public key',
        message: `Allow ARX to reveal the ${parsedAddressType} xPub?`,
        detail:
          'An extended public key exposes the complete address and balance history for this Bitcoin account.',
        confirmLabel: 'Reveal xPub'
      })
      return engine.exportBitcoinXpub(parsedAddressType)
    }
  )
  handle(
    ARX_IPC.walletSaveTransactionExport,
    async (event, request: unknown) => {
      const parsed = transactionExportSchema.parse(request)
      const parent = BrowserWindow.fromWebContents(event.sender)
      const options = {
        title: 'Export transactions',
        defaultPath: parsed.suggestedName,
        filters: [{ name: 'CSV', extensions: ['csv'] }]
      }
      if (!parent) throw new Error('Transaction export requires the ARX window')
      const result = await dialog.showSaveDialog(parent, options)
      if (result.canceled || !result.filePath) return false
      await writeFile(result.filePath, parsed.csv, {
        encoding: 'utf8',
        mode: 0o600
      })
      return true
    }
  )
  handle(ARX_IPC.walletGetAssetCatalog, () => engine.getAssetCatalog())
  handle(ARX_IPC.walletAddCustomAsset, (_event, request: unknown) =>
    engine.addCustomAsset(
      addCustomAssetRequestSchema.parse(request) as AddCustomAssetRequest
    )
  )
  handle(ARX_IPC.walletRemoveCustomAsset, (_event, request: unknown) =>
    engine.removeCustomAsset(
      removeCustomAssetRequestSchema.parse(request) as RemoveCustomAssetRequest
    )
  )
  handle(ARX_IPC.walletSetAssetVisibility, (_event, request: unknown) =>
    engine.setAssetVisibility(
      setAssetVisibilityRequestSchema.parse(request) as SetAssetVisibilityRequest
    )
  )
  handle(ARX_IPC.swapGetSettings, () => engine.getSwapSettings())
  handle(ARX_IPC.swapUpdateSettings, (_event, patch: unknown) =>
    engine.updateSwapSettings(
      swapSettingsPatchSchema.parse(patch) as Partial<SwapLocalSettings>
    )
  )
  handle(ARX_IPC.swapGetCapabilities, () => engine.getSwapCapabilities())
  handle(ARX_IPC.swapGetQuote, (_event, request: unknown) =>
    engine.getSwapQuote(swapQuoteRequestSchema.parse(request))
  )
  handle(ARX_IPC.swapExecute, async (_event, quoteId: unknown) => {
    const parsedQuoteId = previewIdSchema.parse(quoteId)
    const currentEngine = activeEngine()
    const context = await notificationContext(currentEngine)
    if (context) await observeSwapHistory(currentEngine, context)
    try {
      const result = await currentEngine.executeSwap(parsedQuoteId)
      if (context) await observeSwapHistory(currentEngine, context)
      return result
    } catch (error: unknown) {
      if (context) await observeSwapHistory(currentEngine, context)
      throw error
    }
  })
  handle(ARX_IPC.swapGetHistory, async () => {
    const currentEngine = activeEngine()
    const history = await currentEngine.getSwapHistory()
    const context = await notificationContext(currentEngine)
    if (notifications && context) {
      await notifications.observeSwapHistory(context, history).catch(
        (error: unknown) => {
          console.error('[notifications] Unable to observe swap history', error)
        }
      )
    }
    return history
  })
}
