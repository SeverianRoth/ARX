import { styled } from '@linaria/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AssetSidebar } from './components/AssetSidebar'
import { ProxySetup } from './components/ProxySetup'
import { WalletExperienceSetup } from './components/WalletExperienceSetup'
import { PrivateAssetView } from './components/PrivateTransferPage'
import { SwapPage } from './components/SwapPage'
import {
  TopNavigation,
  type HeaderSecurityAction,
  type PrimaryTab
} from './components/TopNavigation'
import { WalletDetail } from './components/WalletDetail'
import { WalletSecurity } from './components/WalletSecurity'
import { WalletConnectSettings } from './components/WalletConnectSettings'
import { WalletUnlock } from './components/WalletUnlock'
import { WindowControls } from './components/WindowControls'
import { useAppDispatch, useAppSelector } from './hooks'
import {
  selectAssetCatalogLoaded,
  selectAssetCatalogProfileId,
  selectAssetVisibilityKeys,
  selectRuntimeLoading,
  selectRuntimeStatus,
  selectWalletAssets
} from './features/wallet/selectors'
import {
  applyPortfolioSnapshot,
  applyAssetCatalog,
  prepareProfileSwitch,
  resetWalletPortfolio,
  setPortfolioRefreshing,
  setRuntimeError,
  setRuntimeStatus
} from './features/wallet/walletSlice'
import {
  BTC_ADDRESS_TYPE_NETWORK_IDS,
  UTXO_PRODUCT_NETWORK_TARGETS,
  WALLET_ASSET_IDS,
  WALLET_NETWORK_IDS,
  type WalletAssetId,
  type WalletExperienceMode,
  type WalletNetworkId,
  type WalletPortfolioSnapshot,
  type OperationalWalletProfileKind,
  type SecondaryWalletProfileKind,
  type SwapAssetOptionId,
  type WalletProfileState,
  type WalletRefreshRequest,
  type WalletRuntimeStatus
} from '../../shared/wallet'
import type { ARXProxyStatus } from '../../shared/proxy'
import type { AnonymousPrivateAsset } from '../../shared/privacy'
import type { CustomAssetId } from '../../shared/assets'
import {
  selectBackgroundHiddenAssetIds,
  selectDeferredVisibleAssetIds,
  shouldRetryMoneroSync
} from './features/wallet/portfolioRefreshPolicy'
import {
  isAgentProfileVisible,
  walletProfileBalanceChecksEnabled
} from './features/wallet/profilePresentation'
import { walletSwapAssets } from './features/swap/swapData'
import {
  findSwapHistoryTransaction,
  newlyTerminalSwapHistory,
  POST_SWAP_BALANCE_REFRESH_DELAYS_MS,
  resolveSwapBalanceTargets,
  snapshotSwapHistoryStatuses,
  SWAP_SETTLEMENT_POLL_INTERVAL_MS,
  type SwapBalanceRefreshNotice,
  type SwapBalanceTarget
} from './features/swap/swapBalanceRefresh'

const PARALLEL_PORTFOLIO_GROUPS: readonly (readonly WalletAssetId[])[] = [
  [
    'eth',
    'usdt',
    'usdc',
    'dai',
    'sol',
    'bnb',
    'pol',
    'avax',
    'hype',
    'xpl',
    'mon',
    'trx'
  ],
  ['ton'],
  ['xrp'],
  ['sui'],
  ['xlm'],
  ['apt'],
  ['rune'],
  ['cacao'],
  ['xmr'],
  ['zec']
]

const SEQUENTIAL_UTXO_ASSET_IDS = new Set<WalletAssetId>([
  'btc',
  'doge',
  'ltc',
  'bch'
])

const BITCOIN_MAINNET_REFRESH_NETWORKS = Object.values(
  BTC_ADDRESS_TYPE_NETWORK_IDS
)

// Without a remote wallet-indexing server, confirmed public transfers can only
// be discovered by reconciling chain history while ARX is running. Keep this
// deliberately slower than settlement polling so notification coverage does
// not turn into constant multi-chain balance traffic.
const NOTIFICATION_HISTORY_REFRESH_INTERVAL_MS = 5 * 60_000

function isBuiltInAssetId(assetId: string): assetId is WalletAssetId {
  return (WALLET_ASSET_IDS as readonly string[]).includes(assetId)
}

function isBuiltInNetworkId(networkId: string): networkId is WalletNetworkId {
  return (WALLET_NETWORK_IDS as readonly string[]).includes(networkId)
}

const Shell = styled.div`
  width: 100vw;
  height: 100vh;
  min-width: 1040px;
  min-height: 700px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: #ededed;
  background: #000;
`

const Workspace = styled.div`
  min-height: 0;
  flex: 1;
  display: flex;
  overflow: hidden;
  background: #000;
`

export default function App(): React.JSX.Element {
  const dispatch = useAppDispatch()
  const runtimeLoading = useAppSelector(selectRuntimeLoading)
  const runtimeStatus = useAppSelector(selectRuntimeStatus)
  const assets = useAppSelector(selectWalletAssets)
  const assetCatalogLoaded = useAppSelector(selectAssetCatalogLoaded)
  const assetCatalogProfileId = useAppSelector(selectAssetCatalogProfileId)
  const {
    visibleBuiltInAssetIdsKey,
    hiddenBuiltInAssetIdsKey,
    visibleCustomAssetIdsKey,
    hiddenCustomAssetIdsKey
  } = useAppSelector(selectAssetVisibilityKeys)
  const [windowControlsVisible, setWindowControlsVisible] = useState(false)
  const [activeTab, setActiveTab] = useState<PrimaryTab>('wallet')
  const [swapInitialFromAssetOptionId, setSwapInitialFromAssetOptionId] =
    useState<SwapAssetOptionId | null>(null)
  const [selectedPrivateAsset, setSelectedPrivateAsset] =
    useState<AnonymousPrivateAsset | null>(null)
  const [proxyStatus, setProxyStatus] = useState<ARXProxyStatus | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [profileState, setProfileState] = useState<WalletProfileState | null>(
    null
  )
  const [profileSwitching, setProfileSwitching] = useState(false)
  const [proxySettingsOpen, setProxySettingsOpen] = useState(false)
  const [walletConnectOpen, setWalletConnectOpen] = useState(false)
  const [securityAction, setSecurityAction] =
    useState<HeaderSecurityAction | null>(null)
  const [moneroSyncing, setMoneroSyncing] = useState(false)
  const [transactionFlowActive, setTransactionFlowActiveState] = useState(false)
  const [cacheHydratedProfileId, setCacheHydratedProfileId] =
    useState<string | null>(null)
  const activeProfile = profileState?.activeProfile ?? 'main'
  const activeProfileBalanceChecksEnabled =
    !profileSwitching &&
    walletProfileBalanceChecksEnabled(profileState, activeProfile)
  const anonymousBalanceChecksEnabled =
    !profileSwitching &&
    walletProfileBalanceChecksEnabled(profileState, 'anonymous')
  const transactionFlowActiveRef = useRef(false)
  const profileSwitchingRef = useRef(false)
  const portfolioGenerationRef = useRef(0)
  const activeProfileIdRef = useRef<string | null>(null)
  const appDisposedRef = useRef(false)
  const swapSettlementWatchersRef = useRef(new Set<string>())
  const swapHistoryStatusesRef = useRef<{
    profileId: string
    statuses: ReturnType<typeof snapshotSwapHistoryStatuses>
  } | null>(null)
  const postSwapRefreshTimersRef = useRef(new Set<number>())
  const retryRefreshTimersRef = useRef(new Set<number>())
  const scheduledPostSwapRefreshesRef = useRef(new Set<string>())
  const startupRefreshCompletedProfileRef = useRef<string | null>(null)
  const startupRefreshInFlightRef = useRef<{
    profileId: string
    generation: number
  } | null>(null)
  const customRefreshSignatureRef = useRef('')
  const cachedPortfolioRef = useRef<WalletPortfolioSnapshot | null>(null)
  const deferredVisibilityRef = useRef<{
    profileId: string
    visible: Set<WalletAssetId>
  } | null>(null)
  const walletAssetsRef = useRef(assets)
  const assetVisibilityKeysRef = useRef({
    visibleBuiltInAssetIdsKey,
    hiddenBuiltInAssetIdsKey,
    visibleCustomAssetIdsKey,
    hiddenCustomAssetIdsKey
  })
  const activeProfileBalanceChecksEnabledRef = useRef(false)
  walletAssetsRef.current = assets
  assetVisibilityKeysRef.current = {
    visibleBuiltInAssetIdsKey,
    hiddenBuiltInAssetIdsKey,
    visibleCustomAssetIdsKey,
    hiddenCustomAssetIdsKey
  }
  activeProfileIdRef.current = runtimeStatus?.profile?.id ?? null
  activeProfileBalanceChecksEnabledRef.current =
    activeProfileBalanceChecksEnabled

  const clearScheduledRefreshState = useCallback((): void => {
    for (const timer of postSwapRefreshTimersRef.current) {
      window.clearTimeout(timer)
    }
    postSwapRefreshTimersRef.current.clear()
    for (const timer of retryRefreshTimersRef.current) {
      window.clearTimeout(timer)
    }
    retryRefreshTimersRef.current.clear()
    swapSettlementWatchersRef.current.clear()
    swapHistoryStatusesRef.current = null
    scheduledPostSwapRefreshesRef.current.clear()
  }, [])

  const waitForTransactionFlowIdle = useCallback(async (): Promise<void> => {
    while (transactionFlowActiveRef.current && !appDisposedRef.current) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 250))
    }
  }, [])

  const setTransactionFlowActive = useCallback((active: boolean): void => {
    transactionFlowActiveRef.current = active
    setTransactionFlowActiveState(active)
  }, [])

  const acceptPortfolioSnapshot = useCallback(
    (snapshot: WalletPortfolioSnapshot): void => {
      dispatch(applyPortfolioSnapshot(snapshot))
      const moneroNetworks = snapshot.networks.filter((network) =>
        network.networkId.startsWith('monero-')
      )
      if (moneroNetworks.length > 0) {
        setMoneroSyncing(
          moneroNetworks.some(
            (network) => Boolean(network.error) || !network.activityComplete
          )
        )
      }
    },
    [dispatch]
  )

  const refreshGroup = useCallback(
    async (
      assetIds: readonly WalletAssetId[],
      options: {
        retryFailedNetworks?: boolean
        networkIds?: readonly WalletNetworkId[]
        includeMarket?: boolean
        marketAssetIds?: readonly WalletAssetId[]
        includeHistory?: boolean
      } = {}
    ): Promise<WalletPortfolioSnapshot> => {
      const generation = portfolioGenerationRef.current
      const snapshot = await window.arxWallet.refreshPortfolio({
        assetIds: [...assetIds],
        ...(options.networkIds
          ? { networkIds: [...options.networkIds] }
          : {}),
        includeMarket: options.includeMarket ?? true,
        ...(options.marketAssetIds
          ? { marketAssetIds: [...options.marketAssetIds] }
          : {}),
        includeHistory: options.includeHistory ?? true
      })
      if (
        !appDisposedRef.current &&
        generation === portfolioGenerationRef.current
      ) {
        acceptPortfolioSnapshot(snapshot)
      }

      if (
        options.retryFailedNetworks &&
        !appDisposedRef.current &&
        generation === portfolioGenerationRef.current
      ) {
        const failed = snapshot.networks.filter(
          (network) =>
            Boolean(network.error) ||
            ((options.includeHistory ?? true) && !network.activityComplete)
        )
        const failedAssetIds = [
          ...new Set(failed.map((network) => network.assetId))
        ] as WalletAssetId[]
        const failedNetworkIds = failed.map(
          (network) => network.networkId
        ) as WalletNetworkId[]
        if (failedAssetIds.length > 0) {
          const retryTimer = window.setTimeout(() => {
            retryRefreshTimersRef.current.delete(retryTimer)
            void (async () => {
              if (
                appDisposedRef.current ||
                generation !== portfolioGenerationRef.current ||
                !activeProfileBalanceChecksEnabledRef.current
              ) return
              await waitForTransactionFlowIdle()
              if (
                appDisposedRef.current ||
                generation !== portfolioGenerationRef.current ||
                !activeProfileBalanceChecksEnabledRef.current
              ) return
              const retry = await window.arxWallet.refreshPortfolio({
                assetIds: failedAssetIds,
                networkIds: failedNetworkIds,
                includeMarket: false,
                includeHistory: options.includeHistory ?? true
              })
              if (
                !appDisposedRef.current &&
                generation === portfolioGenerationRef.current
              ) {
                acceptPortfolioSnapshot(retry)
              }
            })().catch(() => undefined)
          }, 5_000)
          retryRefreshTimersRef.current.add(retryTimer)
        }
      }
      return snapshot
    },
    [acceptPortfolioSnapshot, waitForTransactionFlowIdle]
  )

  const refreshUtxoSequence = useCallback(
    async (
      assetIds: readonly WalletAssetId[],
      includeHistory: boolean,
      includeMarket: boolean
    ): Promise<void> => {
      const generation = portfolioGenerationRef.current
      const selected = new Set(assetIds)
      const marketLoaded = new Set<WalletAssetId>()
      const targets = [
        ...BITCOIN_MAINNET_REFRESH_NETWORKS.map((networkId) => ({
          assetId: 'btc' as const,
          networkId
        })),
        ...UTXO_PRODUCT_NETWORK_TARGETS
      ].filter((target) => selected.has(target.assetId))

      const stillCurrent = (): boolean =>
        !appDisposedRef.current &&
        generation === portfolioGenerationRef.current &&
        activeProfileBalanceChecksEnabledRef.current

      for (const target of targets) {
        if (!stillCurrent()) return
        await waitForTransactionFlowIdle()
        if (!stillCurrent()) return
        const fetchMarket = includeMarket && !marketLoaded.has(target.assetId)
        const run = (): Promise<WalletPortfolioSnapshot | null> =>
          refreshGroup([target.assetId], {
            networkIds: [target.networkId as WalletNetworkId],
            includeMarket: fetchMarket,
            marketAssetIds: fetchMarket ? [target.assetId] : undefined,
            includeHistory
          }).catch(() => null)
        let snapshot = await run()
        if (snapshot) marketLoaded.add(target.assetId)
        const incomplete = snapshot?.networks.some(
          (network) =>
            Boolean(network.error) ||
            (includeHistory && !network.activityComplete)
        )
        if (!snapshot || incomplete) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 5_000))
          if (!stillCurrent()) return
          await waitForTransactionFlowIdle()
          if (!stillCurrent()) return
          snapshot = await run()
          if (snapshot) marketLoaded.add(target.assetId)
        }
      }
    },
    [refreshGroup, waitForTransactionFlowIdle]
  )

  const refreshAssetPhase = useCallback(
    async (
      assetIds: readonly WalletAssetId[],
      includeHistory: boolean,
      includeMarket: boolean
    ): Promise<void> => {
      const selected = new Set(assetIds)
      const parallelGroups = PARALLEL_PORTFOLIO_GROUPS.map((group) =>
        group.filter((assetId) => selected.has(assetId))
      ).filter((group) => group.length > 0)
      const marketAssetIds = assetIds.filter(
        (assetId) => !SEQUENTIAL_UTXO_ASSET_IDS.has(assetId)
      )
      await Promise.allSettled([
        ...parallelGroups.map((group, index) =>
          refreshGroup(group, {
            retryFailedNetworks: true,
            includeMarket: includeMarket && index === 0,
            marketAssetIds:
              includeMarket && index === 0 && marketAssetIds.length > 0
                ? marketAssetIds
                : undefined,
            includeHistory
          })
        ),
        refreshUtxoSequence(assetIds, includeHistory, includeMarket)
      ])
    },
    [refreshGroup, refreshUtxoSequence]
  )

  const refreshCustomAssets = useCallback(
    async (assetIds: readonly CustomAssetId[]): Promise<void> => {
      if (!activeProfileBalanceChecksEnabledRef.current) return
      const generation = portfolioGenerationRef.current
      const results = await Promise.allSettled(
        assetIds.map((assetId) =>
          window.arxWallet.refreshCustomAsset({ assetId })
        )
      )
      if (generation !== portfolioGenerationRef.current) return
      for (const result of results) {
        if (result.status === 'fulfilled' && !result.value.error) {
          acceptPortfolioSnapshot({
            updatedAt: result.value.updatedAt,
            networks: [result.value],
            market: []
          })
        }
      }
    },
    [acceptPortfolioSnapshot]
  )

  const refreshSwapBalanceTargets = useCallback(
    async (
      profileId: string,
      targets: readonly SwapBalanceTarget[]
    ): Promise<void> => {
      if (
        appDisposedRef.current ||
        !activeProfileBalanceChecksEnabledRef.current ||
        activeProfileIdRef.current !== profileId
      ) {
        return
      }
      await waitForTransactionFlowIdle()
      if (
        appDisposedRef.current ||
        !activeProfileBalanceChecksEnabledRef.current ||
        activeProfileIdRef.current !== profileId
      ) {
        return
      }

      const builtInTargets = targets.filter(
        (target): target is {
          assetId: WalletAssetId
          networkId: WalletNetworkId
        } =>
          isBuiltInAssetId(target.assetId) &&
          isBuiltInNetworkId(target.networkId)
      )
      const customAssetIds = [
        ...new Set(
          targets
            .filter((target) => !isBuiltInAssetId(target.assetId))
            .map((target) => target.assetId as CustomAssetId)
        )
      ]

      await Promise.allSettled([
        ...builtInTargets.map((target) =>
          refreshGroup([target.assetId], {
            networkIds: [target.networkId],
            includeMarket: false,
            includeHistory: false
          })
        ),
        ...(customAssetIds.length > 0
          ? [refreshCustomAssets(customAssetIds)]
          : [])
      ])
    },
    [refreshCustomAssets, refreshGroup, waitForTransactionFlowIdle]
  )

  const schedulePostSwapBalanceRefresh = useCallback(
    (
      profileId: string,
      txHash: string,
      targets: readonly SwapBalanceTarget[]
    ): void => {
      if (targets.length === 0) return
      const key = `${profileId}:${txHash.toLowerCase()}`
      if (scheduledPostSwapRefreshesRef.current.has(key)) return
      scheduledPostSwapRefreshesRef.current.add(key)
      const generation = portfolioGenerationRef.current
      for (const delay of POST_SWAP_BALANCE_REFRESH_DELAYS_MS) {
        const timer = window.setTimeout(() => {
          postSwapRefreshTimersRef.current.delete(timer)
          if (
            delay ===
            POST_SWAP_BALANCE_REFRESH_DELAYS_MS[
              POST_SWAP_BALANCE_REFRESH_DELAYS_MS.length - 1
            ]
          ) {
            scheduledPostSwapRefreshesRef.current.delete(key)
          }
          if (
            appDisposedRef.current ||
            generation !== portfolioGenerationRef.current ||
            !activeProfileBalanceChecksEnabledRef.current ||
            activeProfileIdRef.current !== profileId
          ) {
            return
          }
          void refreshSwapBalanceTargets(profileId, targets)
        }, delay)
        postSwapRefreshTimersRef.current.add(timer)
      }
    },
    [refreshSwapBalanceTargets]
  )

  const startSwapSettlementWatch = useCallback(
    (notice: SwapBalanceRefreshNotice): void => {
      const key = `${notice.profileId}:${notice.txHash.toLowerCase()}`
      if (swapSettlementWatchersRef.current.has(key)) return
      swapSettlementWatchersRef.current.add(key)
      const generation = portfolioGenerationRef.current

      void (async () => {
        try {
          while (
            !appDisposedRef.current &&
            generation === portfolioGenerationRef.current &&
            activeProfileBalanceChecksEnabledRef.current &&
            activeProfileIdRef.current === notice.profileId
          ) {
            try {
              const history = await window.arxWallet.getSwapHistory()
              const transaction = findSwapHistoryTransaction(
                history,
                notice.txHash
              )
              if (transaction && transaction.status !== 'pending') {
                schedulePostSwapBalanceRefresh(
                  notice.profileId,
                  notice.txHash,
                  notice.targets
                )
                return
              }
            } catch {
              // Durable settlement history is retried while this profile stays
              // active; a temporary provider/RPC failure must not strand stale
              // balances in the Wallet tab.
            }
            await new Promise<void>((resolve) =>
              window.setTimeout(resolve, SWAP_SETTLEMENT_POLL_INTERVAL_MS)
            )
          }
        } finally {
          if (generation === portfolioGenerationRef.current) {
            swapSettlementWatchersRef.current.delete(key)
          }
        }
      })()
    },
    [schedulePostSwapBalanceRefresh]
  )

  const acceptSwapExecution = useCallback(
    (notice: SwapBalanceRefreshNotice): void => {
      if (activeProfileIdRef.current !== notice.profileId) return
      if (notice.status === 'confirmed') {
        schedulePostSwapBalanceRefresh(
          notice.profileId,
          notice.txHash,
          notice.targets
        )
        return
      }

      // Update the source leg as soon as its transaction is submitted, then
      // keep watching independently of the active Wallet/Swap tab. The exact
      // two legs are refreshed again after durable settlement becomes terminal.
      void refreshSwapBalanceTargets(notice.profileId, notice.targets)
      startSwapSettlementWatch(notice)
    },
    [
      refreshSwapBalanceTargets,
      schedulePostSwapBalanceRefresh,
      startSwapSettlementWatch
    ]
  )

  const refreshPortfolio = useCallback(
    async (request: WalletRefreshRequest = {}): Promise<void> => {
      if (!activeProfileBalanceChecksEnabledRef.current) return
      dispatch(setPortfolioRefreshing(true))
      try {
        await refreshGroup(request.assetIds ?? WALLET_ASSET_IDS, {
          networkIds: request.networkIds,
          includeMarket: request.includeMarket,
          marketAssetIds: request.marketAssetIds,
          includeHistory: request.includeHistory
        })
      } catch (error) {
        dispatch(
          setRuntimeError(
            error instanceof Error
              ? error.message
              : 'Unable to refresh wallet balances'
          )
        )
      } finally {
        dispatch(setPortfolioRefreshing(false))
      }
    },
    [dispatch, refreshGroup]
  )

  useEffect(() => {
    const visibleAssetIds = visibleBuiltInAssetIdsKey
      ? (visibleBuiltInAssetIdsKey.split(',') as WalletAssetId[])
      : []
    if (
      !activeProfileBalanceChecksEnabled ||
      !shouldRetryMoneroSync(visibleAssetIds, moneroSyncing) ||
      !runtimeStatus?.unlocked ||
      !proxyStatus?.ready
    ) return
    const timer = window.setTimeout(() => {
      void refreshPortfolio({ assetIds: ['xmr'] })
    }, 15_000)
    return () => window.clearTimeout(timer)
  }, [
    activeProfileBalanceChecksEnabled,
    moneroSyncing,
    proxyStatus?.ready,
    refreshPortfolio,
    runtimeStatus?.unlocked,
    visibleBuiltInAssetIdsKey
  ])

  useEffect(() => {
    if (!anonymousBalanceChecksEnabled) setSelectedPrivateAsset(null)
  }, [anonymousBalanceChecksEnabled])

  const acceptStatus = useCallback(
    (status: WalletRuntimeStatus): void => {
      dispatch(setRuntimeStatus(status))
      setProfileState((current) => {
        if (!current) return current
        const active = current.activeProfile
        return {
          ...current,
          activeStatus: status,
          profiles: {
            ...current.profiles,
            [active]: { ...current.profiles[active], status }
          }
        }
      })
    },
    [dispatch]
  )

  const executeProfileSwitch = useCallback(
    async (profile: OperationalWalletProfileKind): Promise<boolean> => {
      setSettingsOpen(false)
      setSecurityAction(null)
      portfolioGenerationRef.current += 1
      activeProfileIdRef.current = null
      clearScheduledRefreshState()
      startupRefreshCompletedProfileRef.current = null
      startupRefreshInFlightRef.current = null
      customRefreshSignatureRef.current = ''
      cachedPortfolioRef.current = null
      deferredVisibilityRef.current = null
      setCacheHydratedProfileId(null)
      dispatch(prepareProfileSwitch())
      try {
        const next = await window.arxWallet.switchProfile(profile)
        setSelectedPrivateAsset(null)
        setProfileState(next)
        dispatch(setRuntimeStatus(next.activeStatus))
        return true
      } catch (error) {
        try {
          const current = await window.arxWallet.getProfileState()
          setProfileState(current)
          dispatch(setRuntimeStatus(current.activeStatus))
        } catch {
          dispatch(
            setRuntimeError(
              error instanceof Error
                ? error.message
                : 'Unable to switch wallet profile'
            )
          )
        }
        return false
      }
    },
    [clearScheduledRefreshState, dispatch]
  )

  const switchWalletProfile = useCallback(
    async (profile: OperationalWalletProfileKind): Promise<boolean> => {
      if (
        profileSwitchingRef.current ||
        profileSwitching ||
        transactionFlowActiveRef.current ||
        profileState?.activeProfile === profile
      ) {
        return false
      }
      profileSwitchingRef.current = true
      setProfileSwitching(true)
      try {
        return await executeProfileSwitch(profile)
      } finally {
        profileSwitchingRef.current = false
        setProfileSwitching(false)
      }
    },
    [executeProfileSwitch, profileState?.activeProfile, profileSwitching]
  )

  const createAgentWallet = useCallback(async (): Promise<void> => {
    if (
      profileSwitchingRef.current ||
      profileSwitching ||
      transactionFlowActiveRef.current
    ) {
      return
    }
    profileSwitchingRef.current = true
    setProfileSwitching(true)
    setSettingsOpen(false)
    try {
      const next = await window.arxWallet.createAgentWallet()
      setProfileState(next)
    } catch (error) {
      dispatch(
        setRuntimeError(
          error instanceof Error
            ? error.message
            : 'Unable to create Agent wallet'
        )
      )
    } finally {
      profileSwitchingRef.current = false
      setProfileSwitching(false)
    }
  }, [dispatch, profileSwitching])

  const createAnonymousWallet = useCallback(async (): Promise<void> => {
    if (
      profileSwitchingRef.current ||
      profileSwitching ||
      transactionFlowActiveRef.current
    ) {
      return
    }
    profileSwitchingRef.current = true
    setProfileSwitching(true)
    setSettingsOpen(false)
    try {
      const { status: pendingConnection } =
        await window.arxProxy.requireSelection()
      setProxyStatus(pendingConnection)
      let next = await window.arxWallet.createAnonymousWallet()
      const catalog = await window.arxWallet.getAssetCatalog()
      next = await window.arxWallet.completePrivacyUpgrade()
      dispatch(applyAssetCatalog(catalog))
      setProfileState(next)
      dispatch(setRuntimeStatus(next.activeStatus))
      startupRefreshCompletedProfileRef.current = null
      startupRefreshInFlightRef.current = null
      setProxySettingsOpen(false)
    } catch (error) {
      // Keep a completed or interrupted Privacy upgrade fail-closed. If wallet
      // creation never began, restore the Simple experience's Direct route.
      try {
        const current = await window.arxWallet.getProfileState()
        setProfileState(current)
        dispatch(setRuntimeStatus(current.activeStatus))
        if (current.experienceMode === 'privacy') {
          const catalog = await window.arxWallet.getAssetCatalog()
          dispatch(applyAssetCatalog(catalog))
          setProxyStatus(await window.arxProxy.getStatus())
        } else {
          const { status: direct } =
            await window.arxProxy.useSystemNetwork('direct')
          setProxyStatus(direct)
        }
      } catch {
        // The unconfigured route remains fail-closed and startup recovery will
        // resume the pending profile transition on the next launch.
      }
      dispatch(
        setRuntimeError(
          error instanceof Error
            ? error.message
            : 'Unable to create Anonymous and 0zk wallets'
        )
      )
    } finally {
      profileSwitchingRef.current = false
      setProfileSwitching(false)
    }
  }, [dispatch, profileSwitching])

  const configureWalletExperience = useCallback(
    async (mode: WalletExperienceMode): Promise<void> => {
      if (
        profileSwitchingRef.current ||
        profileSwitching ||
        transactionFlowActiveRef.current
      ) {
        return
      }
      profileSwitchingRef.current = true
      setProfileSwitching(true)
      try {
        if (mode === 'privacy') {
          const { status: pendingConnection } =
            await window.arxProxy.requireSelection()
          setProxyStatus(pendingConnection)
        } else if (!proxyStatus?.ready) {
          const { status: direct } =
            await window.arxProxy.useSystemNetwork('direct')
          if (!direct.ready) {
            throw new Error(
              direct.error ?? 'Unable to start the ARX network route'
            )
          }
          setProxyStatus(direct)
        }
        const next = await window.arxWallet.configureExperience(mode)
        const catalog = await window.arxWallet.getAssetCatalog()
        dispatch(applyAssetCatalog(catalog))
        setProfileState(next)
        dispatch(setRuntimeStatus(next.activeStatus))
        startupRefreshCompletedProfileRef.current = null
        startupRefreshInFlightRef.current = null
      } finally {
        profileSwitchingRef.current = false
        setProfileSwitching(false)
      }
    },
    [dispatch, profileSwitching, proxyStatus?.ready]
  )

  const setSecondaryProfileVisibility = useCallback(
    async (
      profile: SecondaryWalletProfileKind,
      visible: boolean
    ): Promise<void> => {
      if (
        profileSwitchingRef.current ||
        profileSwitching ||
        transactionFlowActiveRef.current
      ) {
        return
      }
      profileSwitchingRef.current = true
      setProfileSwitching(true)
      setSettingsOpen(false)
      try {
        if (!visible && profileState?.activeProfile === profile) {
          const switched = await executeProfileSwitch('main')
          if (!switched) return
        }
        if (transactionFlowActiveRef.current) return
        const next = await window.arxWallet.setProfileVisibility(
          profile,
          visible
        )
        setProfileState(next)
        dispatch(setRuntimeStatus(next.activeStatus))
      } catch (error) {
        try {
          const current = await window.arxWallet.getProfileState()
          setProfileState(current)
          dispatch(setRuntimeStatus(current.activeStatus))
        } catch {
          dispatch(
            setRuntimeError(
              error instanceof Error
                ? error.message
                : 'Unable to change wallet visibility'
            )
          )
        }
      } finally {
        profileSwitchingRef.current = false
        setProfileSwitching(false)
      }
    },
    [
      dispatch,
      executeProfileSwitch,
      profileState?.activeProfile,
      profileSwitching
    ]
  )

  useEffect(() => {
    appDisposedRef.current = false
    return () => {
      appDisposedRef.current = true
      clearScheduledRefreshState()
    }
  }, [clearScheduledRefreshState])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        let proxy = await window.arxProxy.getStatus()
        let profiles = await window.arxWallet.getProfileState()
        if (!active) return
        if (profiles.privacyUpgradePending) {
          const result = await window.arxProxy.requireSelection()
          proxy = result.status
          profiles = await window.arxWallet.completePrivacyUpgrade()
        } else if (profiles.experienceMode === 'simple' && !proxy.ready) {
          const result = await window.arxProxy.useSystemNetwork('direct')
          proxy = result.status
        }
        if (!active) return
        setProxyStatus(proxy)
        setProfileState(profiles)
        acceptStatus(profiles.activeStatus)
      } catch (error) {
        if (!active) return
        dispatch(
          setRuntimeError(
            error instanceof Error ? error.message : 'Unable to load wallet state'
          )
        )
        setProxyStatus({
          mode: 'unconfigured',
          configured: false,
          ready: false,
          error: 'Unable to load proxy settings'
        })
      }
    })()
    return () => {
      active = false
    }
  }, [acceptStatus, dispatch])

  useEffect(() => {
    const profileId = runtimeStatus?.profile?.id
    if (
      !profileId ||
      !activeProfileBalanceChecksEnabled ||
      !runtimeStatus.unlocked ||
      !proxyStatus?.ready ||
      !assetCatalogLoaded ||
      assetCatalogProfileId !== profileId
    ) {
      return
    }
    let active = true
    void window.arxWallet
      .getSwapHistory()
      .then((history) => {
        if (!active || activeProfileIdRef.current !== profileId) return
        const previousSnapshot = swapHistoryStatusesRef.current
        const previousStatuses =
          previousSnapshot?.profileId === profileId
            ? previousSnapshot.statuses
            : null
        const options = walletSwapAssets(walletAssetsRef.current)
        for (const item of history) {
          if (item.status !== 'pending') continue
          const targets = resolveSwapBalanceTargets(
            options,
            item.fromAssetOptionId,
            item.toAssetOptionId
          )
          if (targets.length === 0) continue
          startSwapSettlementWatch({
            profileId,
            txHash: item.txHash,
            status: 'submitted',
            targets
          })
        }
        for (const item of newlyTerminalSwapHistory(
          history,
          previousStatuses
        )) {
          const targets = resolveSwapBalanceTargets(
            options,
            item.fromAssetOptionId,
            item.toAssetOptionId
          )
          schedulePostSwapBalanceRefresh(profileId, item.txHash, targets)
        }
        swapHistoryStatusesRef.current = {
          profileId,
          statuses: snapshotSwapHistoryStatuses(history)
        }
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [
    assetCatalogLoaded,
    assetCatalogProfileId,
    activeProfileBalanceChecksEnabled,
    proxyStatus?.ready,
    runtimeStatus?.profile?.id,
    runtimeStatus?.unlocked,
    schedulePostSwapBalanceRefresh,
    startSwapSettlementWatch,
    transactionFlowActive
  ])

  useEffect(() => {
    const profileId = runtimeStatus?.profile?.id
    if (!profileId) return
    let active = true
    cachedPortfolioRef.current = null
    setCacheHydratedProfileId(null)
    void window.arxWallet
      .getCachedPortfolio()
      .then((snapshot) => {
        if (!active) return
        cachedPortfolioRef.current = snapshot
        if (snapshot) acceptPortfolioSnapshot(snapshot)
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setCacheHydratedProfileId(profileId)
      })
    return () => {
      active = false
    }
  }, [acceptPortfolioSnapshot, runtimeStatus?.profile?.id])

  useEffect(() => {
    if (!runtimeStatus?.profile?.id) return
    let active = true
    void window.arxWallet
      .getAssetCatalog()
      .then((catalog) => {
        if (!active) return
        dispatch(applyAssetCatalog(catalog))
        if (cachedPortfolioRef.current) {
          acceptPortfolioSnapshot(cachedPortfolioRef.current)
        }
      })
      .catch((error: unknown) => {
        if (!active) return
        dispatch(
          setRuntimeError(
            error instanceof Error
              ? error.message
              : 'Unable to load the asset catalog'
          )
        )
      })
    return () => {
      active = false
    }
  }, [acceptPortfolioSnapshot, dispatch, runtimeStatus?.profile?.id])

  useEffect(() => {
    const profileId = runtimeStatus?.profile?.id
    if (
      !profileId ||
      !activeProfileBalanceChecksEnabled ||
      !proxyStatus?.ready ||
      !runtimeStatus.unlocked ||
      cacheHydratedProfileId !== profileId ||
      !assetCatalogLoaded ||
      assetCatalogProfileId !== profileId ||
      startupRefreshCompletedProfileRef.current === profileId
    ) {
      return
    }
    const generation = portfolioGenerationRef.current
    if (
      startupRefreshInFlightRef.current?.profileId === profileId &&
      startupRefreshInFlightRef.current.generation === generation
    ) {
      return
    }

    startupRefreshInFlightRef.current = { profileId, generation }
    const visibilityKeys = assetVisibilityKeysRef.current
    const visibleAssetIds = visibilityKeys.visibleBuiltInAssetIdsKey
      ? (visibilityKeys.visibleBuiltInAssetIdsKey.split(',') as WalletAssetId[])
      : []
    const hiddenAssetIds = visibilityKeys.hiddenBuiltInAssetIdsKey
      ? (visibilityKeys.hiddenBuiltInAssetIdsKey.split(',') as WalletAssetId[])
      : []
    const backgroundHiddenAssetIds =
      selectBackgroundHiddenAssetIds(
        hiddenAssetIds,
        profileState?.experienceMode
      )
    const visibleCustomAssetIds = visibilityKeys.visibleCustomAssetIdsKey
      ? (visibilityKeys.visibleCustomAssetIdsKey.split(',') as CustomAssetId[])
      : []
    const hiddenCustomAssetIds =
      profileState?.experienceMode !== 'simple' &&
      visibilityKeys.hiddenCustomAssetIdsKey
        ? (visibilityKeys.hiddenCustomAssetIdsKey.split(',') as CustomAssetId[])
        : []
    customRefreshSignatureRef.current = `${profileId}:${visibilityKeys.visibleCustomAssetIdsKey}`

    const isCurrent = (): boolean =>
      !appDisposedRef.current &&
      portfolioGenerationRef.current === generation &&
      activeProfileIdRef.current === profileId &&
      activeProfileBalanceChecksEnabledRef.current

    dispatch(setPortfolioRefreshing(true))
    void (async () => {
      try {
        // User-visible assets own the foreground refresh budget. Cached values
        // paint immediately, live balances replace them first, and only then
        // do explorers/history and hidden assets consume network capacity.
        await Promise.all([
          refreshAssetPhase(visibleAssetIds, false, true),
          refreshCustomAssets(visibleCustomAssetIds)
        ])
        if (!isCurrent()) return
        dispatch(setPortfolioRefreshing(false))
        await refreshAssetPhase(visibleAssetIds, true, false)
        if (!isCurrent()) return
        await Promise.all([
          refreshAssetPhase(backgroundHiddenAssetIds, false, true),
          refreshCustomAssets(hiddenCustomAssetIds)
        ])
        if (!isCurrent()) return
        await refreshAssetPhase(backgroundHiddenAssetIds, true, false)
        if (isCurrent()) {
          startupRefreshCompletedProfileRef.current = profileId
        }
      } catch (error) {
        if (!isCurrent()) return
        dispatch(
          setRuntimeError(
            error instanceof Error
              ? error.message
              : 'Unable to refresh wallet balances'
          )
        )
      } finally {
        if (
          startupRefreshInFlightRef.current?.profileId === profileId &&
          startupRefreshInFlightRef.current.generation === generation
        ) {
          startupRefreshInFlightRef.current = null
        }
        if (
          !appDisposedRef.current &&
          portfolioGenerationRef.current === generation
        ) {
          dispatch(setPortfolioRefreshing(false))
        }
      }
    })()
  }, [
    assetCatalogLoaded,
    assetCatalogProfileId,
    activeProfileBalanceChecksEnabled,
    cacheHydratedProfileId,
    dispatch,
    proxyStatus?.ready,
    profileState?.experienceMode,
    refreshAssetPhase,
    refreshCustomAssets,
    runtimeStatus?.profile?.id,
    runtimeStatus?.unlocked
  ])

  useEffect(() => {
    const profileId = runtimeStatus?.profile?.id
    if (
      !profileId ||
      !activeProfileBalanceChecksEnabled ||
      !proxyStatus?.ready ||
      !runtimeStatus.unlocked
    ) return
    const visible = new Set(
      selectDeferredVisibleAssetIds(
        visibleBuiltInAssetIdsKey
        ? (visibleBuiltInAssetIdsKey.split(',') as WalletAssetId[])
        : []
      )
    )
    const previous = deferredVisibilityRef.current
    deferredVisibilityRef.current = { profileId, visible }
    if (!previous || previous.profileId !== profileId) return

    const newlyVisible = [...visible].filter(
      (assetId) => !previous.visible.has(assetId)
    )
    if (newlyVisible.length > 0) {
      void refreshPortfolio({ assetIds: newlyVisible })
    }
  }, [
    activeProfileBalanceChecksEnabled,
    proxyStatus?.ready,
    refreshPortfolio,
    runtimeStatus?.profile?.id,
    runtimeStatus?.unlocked,
    visibleBuiltInAssetIdsKey
  ])

  useEffect(() => {
    const profileId = runtimeStatus?.profile?.id
    if (
      !profileId ||
      !activeProfileBalanceChecksEnabled ||
      !proxyStatus?.ready ||
      !runtimeStatus.unlocked ||
      !visibleCustomAssetIdsKey
    ) return
    const signature = `${profileId}:${visibleCustomAssetIdsKey}`
    if (customRefreshSignatureRef.current === signature) return
    customRefreshSignatureRef.current = signature
    void refreshCustomAssets(
      visibleCustomAssetIdsKey.split(',') as CustomAssetId[]
    )
  }, [
    activeProfileBalanceChecksEnabled,
    proxyStatus?.ready,
    refreshCustomAssets,
    runtimeStatus?.profile?.id,
    runtimeStatus?.unlocked,
    visibleCustomAssetIdsKey
  ])

  useEffect(() => {
    const profileId = runtimeStatus?.profile?.id
    if (
      !profileId ||
      !activeProfileBalanceChecksEnabled ||
      !proxyStatus?.ready ||
      !runtimeStatus.unlocked ||
      !assetCatalogLoaded ||
      assetCatalogProfileId !== profileId
    ) return

    const visibleAssetIds = visibleBuiltInAssetIdsKey
      ? (visibleBuiltInAssetIdsKey.split(',') as WalletAssetId[])
      : []
    const hiddenAssetIds = hiddenBuiltInAssetIdsKey
      ? (hiddenBuiltInAssetIdsKey.split(',') as WalletAssetId[])
      : []
    const monitoredAssetIds = [
      ...visibleAssetIds,
      ...selectBackgroundHiddenAssetIds(
        hiddenAssetIds,
        profileState?.experienceMode
      )
    ]
    const monitoredCustomAssetIds = [
      ...(visibleCustomAssetIdsKey
        ? (visibleCustomAssetIdsKey.split(',') as CustomAssetId[])
        : []),
      ...(profileState?.experienceMode !== 'simple' && hiddenCustomAssetIdsKey
        ? (hiddenCustomAssetIdsKey.split(',') as CustomAssetId[])
        : [])
    ]
    const generation = portfolioGenerationRef.current
    let polling = false

    const reconcileHistory = async (): Promise<void> => {
      if (
        polling ||
        appDisposedRef.current ||
        generation !== portfolioGenerationRef.current ||
        activeProfileIdRef.current !== profileId ||
        !activeProfileBalanceChecksEnabledRef.current
      ) return
      polling = true
      try {
        await waitForTransactionFlowIdle()
        if (
          appDisposedRef.current ||
          generation !== portfolioGenerationRef.current ||
          activeProfileIdRef.current !== profileId ||
          !activeProfileBalanceChecksEnabledRef.current
        ) return
        await Promise.allSettled([
          refreshAssetPhase(monitoredAssetIds, true, false),
          refreshCustomAssets(monitoredCustomAssetIds)
        ])
      } finally {
        polling = false
      }
    }

    // Startup already performs a complete history refresh. The interval is
    // only for new confirmations received while ARX remains open.
    const timer = window.setInterval(
      () => void reconcileHistory(),
      NOTIFICATION_HISTORY_REFRESH_INTERVAL_MS
    )
    return () => window.clearInterval(timer)
  }, [
    activeProfileBalanceChecksEnabled,
    assetCatalogLoaded,
    assetCatalogProfileId,
    hiddenBuiltInAssetIdsKey,
    hiddenCustomAssetIdsKey,
    proxyStatus?.ready,
    profileState?.experienceMode,
    refreshAssetPhase,
    refreshCustomAssets,
    runtimeStatus?.profile?.id,
    runtimeStatus?.unlocked,
    visibleBuiltInAssetIdsKey,
    visibleCustomAssetIdsKey,
    waitForTransactionFlowIdle
  ])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.ctrlKey && event.key === ',') {
        event.preventDefault()
        setSettingsOpen((open) => !open)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const acceptProxy = useCallback(
    (status: ARXProxyStatus): void => {
      if (status.ready) {
        startupRefreshCompletedProfileRef.current = null
        startupRefreshInFlightRef.current = null
      }
      setProxyStatus(status)
    },
    []
  )

  return (
    <Shell>
      <WindowControls onVisibilityChange={setWindowControlsVisible} />
      <TopNavigation
        windowControlsVisible={windowControlsVisible}
        activeTab={activeTab}
        onTabChange={(tab) => {
          setSwapInitialFromAssetOptionId(null)
          setActiveTab(tab)
        }}
        settingsOpen={settingsOpen}
        onSettingsOpenChange={setSettingsOpen}
        onOpenProxySettings={() => setProxySettingsOpen(true)}
        onOpenWalletConnect={() => setWalletConnectOpen(true)}
        onOpenSecurity={setSecurityAction}
        profileState={profileState}
        profileSwitching={profileSwitching || transactionFlowActive}
        onProfileChange={(profile) => void switchWalletProfile(profile)}
        onCreateAgentWallet={() => void createAgentWallet()}
        onCreateAnonymousWallet={() => void createAnonymousWallet()}
        onProfileVisibilityChange={(profile, visible) =>
          void setSecondaryProfileVisibility(profile, visible)
        }
      />
      <Workspace>
        {activeTab === 'wallet' ? (
          <>
            <AssetSidebar
              activeProfile={activeProfile}
              anonymousBalanceChecksEnabled={anonymousBalanceChecksEnabled}
              selectedPrivateAsset={selectedPrivateAsset}
              onSelectPrivateAsset={setSelectedPrivateAsset}
            />
            {selectedPrivateAsset && anonymousBalanceChecksEnabled ? (
              <PrivateAssetView
                key={selectedPrivateAsset}
                activeProfile={activeProfile}
                asset={selectedPrivateAsset}
                unlocked={Boolean(runtimeStatus?.unlocked)}
                onBack={() => setSelectedPrivateAsset(null)}
                onTransactionFlowChange={setTransactionFlowActive}
              />
            ) : (
              <WalletDetail
                onOpenSwap={(sourceAssetOptionId) => {
                  setSwapInitialFromAssetOptionId(sourceAssetOptionId ?? null)
                  setActiveTab('swap')
                }}
                onTransactionFlowChange={setTransactionFlowActive}
                onRuntimeStatusUpdated={acceptStatus}
                activeProfile={activeProfile}
                agentProfileVisible={isAgentProfileVisible(profileState)}
              />
            )}
          </>
        ) : activeTab === 'swap' ? (
          <SwapPage
            key={runtimeStatus?.profile?.id ?? activeProfile}
            initialFromAssetOptionId={swapInitialFromAssetOptionId ?? undefined}
            onTransactionFlowChange={setTransactionFlowActive}
            onSwapExecution={acceptSwapExecution}
            onRuntimeStatusUpdated={acceptStatus}
          />
        ) : null}
      </Workspace>
      {!runtimeLoading &&
        profileState !== null &&
        profileState.experienceMode !== null &&
        proxyStatus?.ready &&
        runtimeStatus?.hasProfile &&
        !runtimeStatus.unlocked && !securityAction && (
          <WalletUnlock status={runtimeStatus} onReady={acceptStatus}
            onRecoverPassword={() => setSecurityAction('change-password')} />
        )}
      {profileState?.experienceMode === null && (
        <WalletExperienceSetup onSelect={configureWalletExperience} />
      )}
      {profileState !== null &&
        profileState.experienceMode !== null &&
        proxyStatus &&
        ((profileState.experienceMode === 'privacy' && !proxyStatus.ready) ||
          proxySettingsOpen) && (
        <ProxySetup
          status={proxyStatus}
          required={!proxyStatus.ready}
          onComplete={acceptProxy}
          onClose={() => setProxySettingsOpen(false)}
        />
      )}
      {securityAction && runtimeStatus?.hasProfile && (
        <WalletSecurity
          key={`${profileState?.activeProfile ?? 'main'}:${securityAction}`}
          action={securityAction}
          anonymous={profileState?.activeProfile === 'anonymous'}
          status={runtimeStatus}
          onStatus={(status) => {
            const replacedWallet =
              securityAction === 'restore-wallet' ||
              securityAction === 'create-anonymous-public'
            if (replacedWallet) {
              portfolioGenerationRef.current += 1
              clearScheduledRefreshState()
              startupRefreshCompletedProfileRef.current = null
              startupRefreshInFlightRef.current = null
              customRefreshSignatureRef.current = ''
              cachedPortfolioRef.current = null
              deferredVisibilityRef.current = null
              dispatch(resetWalletPortfolio())
            }
            acceptStatus(status)
          }}
          onClose={() => setSecurityAction(null)}
        />
      )}
      {walletConnectOpen && (
        <WalletConnectSettings
          onClose={() => setWalletConnectOpen(false)}
          onTransactionFlowChange={setTransactionFlowActive}
        />
      )}
    </Shell>
  )
}
