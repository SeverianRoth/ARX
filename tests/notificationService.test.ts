import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  NotificationService,
  type ARXNativeNotificationPresenter,
  type NotificationProfileContext
} from '../src/main/notifications/notificationService'
import {
  defaultARXNotificationPreferences,
  type ARXNotificationItem
} from '../src/shared/notifications'
import type {
  AnonymousFundingOperation,
  AnonymousFundingStage,
  AnonymousPrivateOperation,
  AnonymousPrivateOperationStage
} from '../src/shared/privacy'
import type {
  SwapHistoryItem,
  WalletActivityItem,
  WalletPortfolioSnapshot
} from '../src/shared/wallet'

const directories: string[] = []
const PROFILE: NotificationProfileContext = {
  kind: 'main',
  id: 'notification-main-profile'
}
const SOURCE_HASH = `0x${'11'.repeat(32)}`
const DESTINATION_HASH = `0x${'22'.repeat(32)}`
const THIRD_HASH = `0x${'33'.repeat(32)}`
const FOURTH_HASH = `0x${'44'.repeat(32)}`

class FakePresenter implements ARXNativeNotificationPresenter {
  readonly items: ARXNotificationItem[] = []

  isSupported(): boolean {
    return true
  }

  show(item: ARXNotificationItem): void {
    this.items.push(item)
  }
}

function portfolio(activity: readonly WalletActivityItem[]): WalletPortfolioSnapshot {
  return {
    updatedAt: '2026-08-12T12:00:00.000Z',
    networks: [
      {
        assetId: 'eth',
        networkId: 'ethereum',
        balance: '1',
        activity: [...activity],
        activityComplete: true,
        updatedAt: '2026-08-12T12:00:00.000Z'
      }
    ],
    market: []
  }
}

function activity(
  txid: string,
  direction: WalletActivityItem['direction'],
  status: WalletActivityItem['status'],
  amount = '0.25',
  timestamp: string | null = '2026-08-12T12:01:00.000Z'
): WalletActivityItem {
  return {
    id: `${txid}:${direction}`,
    txid,
    direction,
    amount,
    counterparty: `0x${'ab'.repeat(20)}`,
    ...(timestamp ? { timestamp } : {}),
    status
  }
}

function swap(
  id: string,
  status: SwapHistoryItem['status'],
  options: {
    txHash?: string
    destinationTxHash?: string
    statusMessage?: string
  } = {}
): SwapHistoryItem {
  return {
    id,
    providerId: 'thorchain',
    networkId: 'ethereum',
    destinationNetworkId: 'bitcoin-mainnet',
    fromAssetOptionId: 'eth-ethereum',
    toAssetOptionId: 'btc-bitcoin',
    amountIn: '0.1',
    amountOut: '0.004',
    txHash: options.txHash ?? SOURCE_HASH,
    status,
    timestamp: '2026-08-12T12:00:00.000Z',
    explorerUrl: `https://etherscan.io/tx/${options.txHash ?? SOURCE_HASH}`,
    ...(options.destinationTxHash
      ? { destinationTxHash: options.destinationTxHash }
      : {}),
    ...(options.statusMessage ? { statusMessage: options.statusMessage } : {})
  }
}

function funding(stage: AnonymousFundingStage): AnonymousFundingOperation {
  return {
    version: 1,
    id: 'funding-notification-operation',
    authorizationScope: 'user',
    sourceProfile: 'main',
    destinationProfile: 'anonymous',
    sourceAsset: 'usdt',
    sourceAmount: '10',
    principalAtomic: '10000000',
    principalUsdtAtomic: '10000000',
    terminalAsset: '0zk-usdt',
    automaticUnshield: false,
    stage,
    createdAt: '2026-08-12T10:00:00.000Z',
    updatedAt: '2026-08-12T12:00:00.000Z',
    decodedActions: []
  }
}

function privateOperation(
  stage: AnonymousPrivateOperationStage
): AnonymousPrivateOperation {
  return {
    version: 1,
    id: 'private-notification-operation',
    kind: 'private-usdt-transfer',
    stage,
    preview: {
      version: 1,
      id: 'private-notification-operation',
      kind: 'private-usdt-transfer',
      inputAsset: '0zk-usdt',
      outputAsset: '0zk-usdt',
      inputAmountAtomic: '1000000',
      outputAmountAtomic: '1000000',
      minimumOutputAtomic: '1000000',
      protocolFeeAtomic: '0',
      protocolFees: [],
      broadcasterFeeUsdtAtomic: '10000',
      gasEstimate: '600000',
      gasPrice: '1000000000',
      privateRecipientAddress: `0zk${'q'.repeat(100)}`,
      walletContextProfile: 'main',
      routeLabel: 'RAILGUN private 0zk USDT transfer',
      routeHops: ['0zk USDT → 0zk USDT'],
      expiresAt: '2026-08-12T12:05:00.000Z',
      userAuthorizationRequired: true,
      automaticFundingStage: false
    },
    createdAt: '2026-08-12T11:59:00.000Z',
    updatedAt: '2026-08-12T12:00:00.000Z'
  }
}

async function createService(
  statePath?: string,
  now = '2026-08-12T12:00:00.000Z'
): Promise<{
  service: NotificationService
  presenter: FakePresenter
  statePath: string
}> {
  let resolvedPath = statePath
  if (!resolvedPath) {
    const directory = await mkdtemp(join(tmpdir(), 'arx-notifications-'))
    directories.push(directory)
    resolvedPath = join(directory, 'notifications-v1.json')
  }
  const presenter = new FakePresenter()
  const service = new NotificationService({
    statePath: resolvedPath,
    presenter,
    clock: () => new Date(now)
  })
  await service.initialize()
  return { service, presenter, statePath: resolvedPath }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('ARX notification service', () => {
  it('silently baselines existing transfers and alerts only transactions first seen afterward', async () => {
    const { service, presenter } = await createService()
    const oldIncoming = activity(
      SOURCE_HASH,
      'received',
      'pending',
      '0.25',
      '2026-08-12T10:00:00.000Z'
    )

    await service.observeWalletSnapshot(PROFILE, portfolio([oldIncoming]), {
      historyRequested: true
    })
    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([{ ...oldIncoming, status: 'confirmed' }]),
      { historyRequested: true }
    )
    expect((await service.getState()).items).toHaveLength(0)

    const newIncoming = activity(DESTINATION_HASH, 'received', 'pending')
    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([
        { ...oldIncoming, status: 'confirmed' },
        newIncoming
      ]),
      { historyRequested: true }
    )
    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([
        { ...oldIncoming, status: 'confirmed' },
        { ...newIncoming, status: 'confirmed' }
      ]),
      { historyRequested: true }
    )
    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([{ ...newIncoming, status: 'confirmed' }]),
      { historyRequested: true }
    )

    expect((await service.getState()).items).toMatchObject([
      { kind: 'incoming-transfer', title: 'Coins received', read: false }
    ])
    expect(presenter.items).toHaveLength(1)

    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([
        { ...newIncoming, status: 'confirmed' },
        activity(THIRD_HASH, 'sent', 'failed')
      ]),
      { historyRequested: true }
    )
    expect((await service.getState()).items[0].kind).toBe(
      'outgoing-transfer-failed'
    )
  })

  it('never replays delayed old or timestamp-less history after an empty baseline', async () => {
    const { service, presenter } = await createService()
    await service.observeWalletSnapshot(PROFILE, portfolio([]), {
      historyRequested: true
    })

    const delayedOld = activity(
      SOURCE_HASH,
      'received',
      'pending',
      '4.5',
      '2026-08-11T08:00:00.000Z'
    )
    const unknownTime = activity(
      DESTINATION_HASH,
      'received',
      'confirmed',
      '1.25',
      null
    )
    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([delayedOld, unknownTime]),
      { historyRequested: true }
    )
    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([{ ...delayedOld, status: 'confirmed' }, unknownTime]),
      { historyRequested: true }
    )

    expect((await service.getState()).items).toHaveLength(0)
    expect(presenter.items).toHaveLength(0)
  })

  it('starts a fresh silent baseline after every application restart', async () => {
    const first = await createService()
    await first.service.observeWalletSnapshot(PROFILE, portfolio([]), {
      historyRequested: true
    })

    const second = await createService(
      first.statePath,
      '2026-08-12T14:00:00.000Z'
    )
    await second.service.observeWalletSnapshot(PROFILE, portfolio([]), {
      historyRequested: true
    })
    await second.service.observeWalletSnapshot(
      PROFILE,
      portfolio([
        activity(
          SOURCE_HASH,
          'received',
          'confirmed',
          '2',
          '2026-08-12T13:00:00.000Z'
        )
      ]),
      { historyRequested: true }
    )

    expect((await second.service.getState()).items).toHaveLength(0)
    expect(second.presenter.items).toHaveLength(0)
  })

  it('uses swap journal terminals and suppresses duplicate regular-transfer alerts', async () => {
    const { service } = await createService()
    const pending = swap('swap-one', 'pending', {
      destinationTxHash: DESTINATION_HASH
    })
    await service.observeSwapHistory(PROFILE, [pending])
    await service.observeWalletSnapshot(PROFILE, portfolio([]), {
      historyRequested: true
    })

    await service.observeSwapHistory(PROFILE, [
      { ...pending, status: 'confirmed' }
    ])
    await service.observeWalletSnapshot(
      PROFILE,
      portfolio([
        activity(SOURCE_HASH, 'sent', 'confirmed'),
        activity(DESTINATION_HASH, 'received', 'confirmed')
      ]),
      { historyRequested: true }
    )

    expect((await service.getState()).items.map((item) => item.kind)).toEqual([
      'swap-confirmed'
    ])
  })

  it('distinguishes reverted failures and confirmed refunds', async () => {
    const { service } = await createService()
    const failed = swap('swap-failed', 'pending', { txHash: SOURCE_HASH })
    const refunded = swap('swap-refunded', 'pending', {
      txHash: DESTINATION_HASH
    })
    await service.observeSwapHistory(PROFILE, [failed, refunded])

    await service.observeSwapHistory(PROFILE, [
      { ...failed, status: 'failed', statusMessage: 'Execution reverted' },
      { ...refunded, status: 'refunded' }
    ])

    const state = await service.getState()
    expect(state.items.map((item) => item.kind).sort()).toEqual([
      'swap-failed',
      'swap-refunded'
    ])
    expect(state.items.find((item) => item.kind === 'swap-failed')?.title).toBe(
      'Swap reverted'
    )
  })

  it('notifies a Maya ZEC-to-BTC completion once across restart and stays silent while Bitcoin is pending', async () => {
    const first = await createService()
    const pending: SwapHistoryItem = {
      ...swap('maya-zec-to-btc', 'pending'),
      providerId: 'mayachain',
      networkId: 'zcash-mainnet',
      destinationNetworkId: 'bitcoin-taproot',
      fromAssetOptionId: 'zec-zcash',
      txHash: 'ab'.repeat(32),
      destinationTxHash: 'cd'.repeat(32),
      statusMessage: 'MayaChain broadcast the Bitcoin payout; waiting for confirmation'
    }
    await first.service.observeSwapHistory(PROFILE, [])
    await first.service.observeSwapHistory(PROFILE, [pending])
    await first.service.observeSwapHistory(PROFILE, [pending])
    expect((await first.service.getState()).items).toHaveLength(0)
    expect(first.presenter.items).toHaveLength(0)

    const restarted = await createService(first.statePath)
    await restarted.service.observeSwapHistory(PROFILE, [pending])
    const completed = { ...pending, status: 'confirmed' as const }
    await restarted.service.observeSwapHistory(PROFILE, [completed])
    await restarted.service.observeSwapHistory(PROFILE, [completed])
    expect((await restarted.service.getState()).items).toMatchObject([
      { kind: 'swap-confirmed', title: 'Swap confirmed' }
    ])
    expect(restarted.presenter.items).toHaveLength(1)

    const again = await createService(first.statePath)
    await again.service.observeSwapHistory(PROFILE, [completed])
    expect((await again.service.getState()).items).toHaveLength(1)
    expect(again.presenter.items).toHaveLength(0)
  })

  it('persists preferences, inbox state, and dedup checkpoints across restarts', async () => {
    const first = await createService()
    await first.service.observeWalletSnapshot(PROFILE, portfolio([]), {
      historyRequested: true
    })
    await first.service.setPreference('incoming-transfer', false)
    await first.service.observeWalletSnapshot(
      PROFILE,
      portfolio([activity(SOURCE_HASH, 'received', 'confirmed')]),
      { historyRequested: true }
    )
    expect((await first.service.getState()).items).toHaveLength(0)

    const second = await createService(
      first.statePath,
      '2026-08-12T13:00:00.000Z'
    )
    expect(
      (await second.service.getState()).preferences.enabled['incoming-transfer']
    ).toBe(false)
    await second.service.setPreference('incoming-transfer', true)
    await second.service.observeWalletSnapshot(
      PROFILE,
      portfolio([
        activity(
          SOURCE_HASH,
          'received',
          'confirmed',
          '0.25',
          '2026-08-12T12:01:00.000Z'
        )
      ]),
      { historyRequested: true }
    )
    expect((await second.service.getState()).items).toHaveLength(0)

    await second.service.observeWalletSnapshot(
      PROFILE,
      portfolio([
        activity(
          SOURCE_HASH,
          'received',
          'confirmed',
          '0.25',
          '2026-08-12T12:01:00.000Z'
        ),
        activity(
          FOURTH_HASH,
          'received',
          'confirmed',
          '0.5',
          '2026-08-12T13:01:00.000Z'
        )
      ]),
      { historyRequested: true }
    )
    const unread = await second.service.getState()
    expect(unread.unreadCount).toBe(1)
    await second.service.markRead(unread.items[0].id)

    const third = await createService(first.statePath)
    expect((await third.service.getState()).unreadCount).toBe(0)
    expect(third.presenter.items).toHaveLength(0)
  })

  it('migrates v1 state by removing contaminated public-transfer inbox items', async () => {
    const seed = await createService()
    const legacyItems: ARXNotificationItem[] = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        kind: 'incoming-transfer',
        title: 'Coins received',
        body: 'Old replayed transfer',
        createdAt: '2026-08-12T11:00:00.000Z',
        read: false
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        kind: 'swap-confirmed',
        title: 'Swap confirmed',
        body: 'Legitimate swap terminal',
        createdAt: '2026-08-12T11:30:00.000Z',
        read: false
      }
    ]
    await writeFile(
      seed.statePath,
      `${JSON.stringify({
        version: 1,
        preferences: defaultARXNotificationPreferences(),
        items: legacyItems,
        eventKeys: [],
        walletBaselines: [],
        walletStates: {},
        swapBaselines: [],
        swapStates: {},
        swapTransactionIds: []
      })}\n`,
      'utf8'
    )

    const migrated = await createService(seed.statePath)
    expect((await migrated.service.getState()).items).toMatchObject([
      { kind: 'swap-confirmed', title: 'Swap confirmed' }
    ])
    expect(
      JSON.parse(await readFile(seed.statePath, 'utf8')) as { version: number }
    ).toMatchObject({ version: 2 })
    expect(migrated.presenter.items).toHaveLength(0)
  })

  it('covers POI availability, private terminals, and prepared updates', async () => {
    const { service, presenter } = await createService()

    await service.observeFundingOperation(funding('spendable'))
    await service.observePrivateOperation(privateOperation('confirmed'))
    await service.observePrivateOperation({
      ...privateOperation('failed'),
      id: 'private-notification-operation-failed',
      preview: {
        ...privateOperation('failed').preview,
        id: 'private-notification-operation-failed'
      }
    })
    await service.observeUpdateState({
      phase: 'ready',
      currentVersion: '0.1.7',
      availableVersion: '0.1.8',
      downloadPercent: 100
    })
    await service.observeUpdateState({
      phase: 'ready',
      currentVersion: '0.1.7',
      availableVersion: '0.1.8',
      downloadPercent: 100
    })

    expect((await service.getState()).items.map((item) => item.kind).sort()).toEqual([
      'private-funds-available',
      'private-operation-confirmed',
      'private-operation-failed',
      'update-ready'
    ])
    expect(presenter.items).toHaveLength(4)
  })
})
