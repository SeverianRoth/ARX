import { createSlice, type PayloadAction } from '@reduxjs/toolkit'
import type {
  WalletPortfolioSnapshot,
  WalletRuntimeStatus
} from '../../../../shared/wallet'
import type { WalletAssetCatalog } from '../../../../shared/assets'
import {
  customAssetHostId,
  customAssetNetwork,
  customAssetToWalletAsset,
  walletAssets
} from './assets'
import type {
  AssetId,
  AssetSort,
  NetworkId,
  WalletAsset,
  WalletTransaction
} from './types'
import { getNetworkFiatBalance, resolvePreferredNetwork } from './walletMath'

export interface WalletState {
  assets: WalletAsset[]
  selectedAssetId: AssetId
  selectedNetworks: Partial<Record<AssetId, NetworkId>>
  search: string
  sort: AssetSort
  onlyWithBalance: boolean
  hiddenAssetIds: AssetId[]
  assetCatalogLoaded: boolean
  assetCatalogProfileId: string | null
  customEvmNetworks: WalletAssetCatalog['customEvmNetworks']
  runtimeStatus: WalletRuntimeStatus | null
  runtimeLoading: boolean
  runtimeError: string | null
  portfolioRefreshing: boolean
}

const initialAsset = walletAssets[0]

export function normalizeTransactionId(txid: string): string {
  const trimmed = txid.trim()
  if (/^0x[0-9a-fA-F]+$/u.test(trimmed) || /^[0-9a-fA-F]{64}$/u.test(trimmed)) {
    return trimmed.toLowerCase()
  }
  return trimmed
}

function compareMergedTransactions(
  left: WalletTransaction,
  right: WalletTransaction
): number {
  const leftPending = left.status === 'pending'
  const rightPending = right.status === 'pending'
  if (leftPending !== rightPending) return leftPending ? -1 : 1
  return right.timestamp.localeCompare(left.timestamp)
}

const initialState: WalletState = {
  assets: structuredClone(walletAssets),
  selectedAssetId: initialAsset.id,
  selectedNetworks: {},
  search: '',
  sort: 'default',
  onlyWithBalance: false,
  hiddenAssetIds: [],
  assetCatalogLoaded: false,
  assetCatalogProfileId: null,
  customEvmNetworks: [],
  runtimeStatus: null,
  runtimeLoading: true,
  runtimeError: null,
  portfolioRefreshing: false
}

function findAssetNetwork(
  assets: readonly WalletAsset[],
  assetId: AssetId,
  networkId: NetworkId
): { asset: WalletAsset; network: WalletAsset['networks'][number] } | undefined {
  const direct = assets.find((candidate) => candidate.id === assetId)
  const directNetwork = direct?.networks.find(
    (candidate) => candidate.id === networkId
  )
  if (direct && directNetwork) return { asset: direct, network: directNetwork }

  for (const asset of assets) {
    const network = asset.networks.find(
      (candidate) =>
        candidate.id === networkId && candidate.customAsset?.id === assetId
    )
    if (network) return { asset, network }
  }
  return undefined
}

const walletSlice = createSlice({
  name: 'wallet',
  initialState,
  reducers: {
    selectAsset(state, action: PayloadAction<AssetId>) {
      state.selectedAssetId = action.payload
    },
    selectNetwork(
      state,
      action: PayloadAction<{ assetId: AssetId; networkId: NetworkId }>
    ) {
      state.selectedNetworks[action.payload.assetId] = action.payload.networkId
      const asset = state.assets.find(
        (candidate) => candidate.id === action.payload.assetId
      )
      if (asset) asset.lastUsedNetwork = action.payload.networkId
    },
    setSearch(state, action: PayloadAction<string>) {
      state.search = action.payload
    },
    setSort(state, action: PayloadAction<AssetSort>) {
      state.sort = action.payload
    },
    setOnlyWithBalance(state, action: PayloadAction<boolean>) {
      state.onlyWithBalance = action.payload
    },
    applyAssetCatalog(state, action: PayloadAction<WalletAssetCatalog>) {
      const previousAssets = state.assets
      const builtInAssets = structuredClone(walletAssets).map((template) => {
        const current = previousAssets.find((asset) => asset.id === template.id)
        return {
          ...template,
          price: current?.price ?? template.price,
          dayChange: current?.dayChange ?? template.dayChange,
          lastUsedNetwork: current?.lastUsedNetwork,
          networks: template.networks.map((candidate) => {
            const previous = current?.networks.find(
              (network) => network.id === candidate.id
            )
            return previous
              ? {
                  ...candidate,
                  balance: previous.balance,
                  feeBalance: previous.feeBalance,
                  transactions: previous.transactions.map((item) => ({ ...item }))
                }
              : candidate
          })
        }
      })
      const customAssets: WalletAsset[] = []
      for (const definition of action.payload.customAssets) {
        const hostId = customAssetHostId(definition)
        const previousNetwork = previousAssets
          .flatMap((asset) => asset.networks)
          .find((network) => network.customAsset?.id === definition.id)
        if (hostId) {
          const host = builtInAssets.find((asset) => asset.id === hostId)
          if (!host) continue
          const added = customAssetNetwork(definition)
          host.networks.push(
            previousNetwork
              ? {
                  ...added,
                  balance: previousNetwork.balance,
                  feeBalance: previousNetwork.feeBalance,
                  transactions: previousNetwork.transactions.map((item) => ({
                    ...item
                  }))
                }
              : added
          )
          continue
        }

        const projected = customAssetToWalletAsset(definition)
        const current = previousAssets.find((asset) => asset.id === definition.id)
        customAssets.push(
          current
            ? {
                ...projected,
                price: current.price,
                dayChange: current.dayChange,
                lastUsedNetwork: current.lastUsedNetwork,
                networks: projected.networks.map((candidate) => {
                  const previous = current.networks.find(
                    (network) => network.id === candidate.id
                  )
                  return previous
                    ? {
                        ...candidate,
                        balance: previous.balance,
                        feeBalance: previous.feeBalance,
                        transactions: previous.transactions.map((item) => ({
                          ...item
                        }))
                      }
                    : candidate
                })
              }
            : projected
        )
      }
      state.assets = [...builtInAssets, ...customAssets]
      state.hiddenAssetIds = [...action.payload.hiddenAssetIds]
      state.customEvmNetworks = action.payload.customEvmNetworks.map(
        (network) => ({ ...network })
      )
      state.assetCatalogLoaded = true
      state.assetCatalogProfileId = action.payload.profileId ?? null
      if (!state.assets.some((asset) => asset.id === state.selectedAssetId)) {
        state.selectedAssetId = state.assets[0].id
      }
      if (state.hiddenAssetIds.includes(state.selectedAssetId)) {
        const firstVisible = state.assets.find(
          (asset) => !state.hiddenAssetIds.includes(asset.id)
        )
        if (firstVisible) state.selectedAssetId = firstVisible.id
      }
    },
    setRuntimeStatus(state, action: PayloadAction<WalletRuntimeStatus>) {
      const previousProfileId = state.runtimeStatus?.profile?.id
      const nextProfileId = action.payload.profile?.id
      if (
        previousProfileId &&
        nextProfileId &&
        previousProfileId !== nextProfileId
      ) {
        state.assetCatalogLoaded = false
        state.assetCatalogProfileId = null
      }
      state.runtimeStatus = action.payload
      state.runtimeLoading = false
      state.runtimeError = null
    },
    prepareProfileSwitch(state) {
      state.assets = structuredClone(walletAssets)
      state.selectedAssetId = walletAssets[0].id
      state.selectedNetworks = {}
      state.hiddenAssetIds = []
      state.assetCatalogLoaded = false
      state.assetCatalogProfileId = null
      state.customEvmNetworks = []
      state.runtimeStatus = null
      state.runtimeLoading = true
      state.runtimeError = null
      state.portfolioRefreshing = false
    },
    setRuntimeError(state, action: PayloadAction<string>) {
      state.runtimeError = action.payload
      state.runtimeLoading = false
    },
    setPortfolioRefreshing(state, action: PayloadAction<boolean>) {
      state.portfolioRefreshing = action.payload
    },
    resetWalletPortfolio(state) {
      for (const asset of state.assets) {
        for (const network of asset.networks) {
          network.balance = 0
          network.feeBalance = undefined
          network.transactions = []
        }
      }
      state.portfolioRefreshing = false
      state.runtimeError = null
    },
    upsertLocalPendingTransaction(
      state,
      action: PayloadAction<{
        assetId: AssetId
        networkId: NetworkId
        txid: string
        amount: number
        counterparty: string
        timestamp: string
      }>
    ) {
      const resolved = findAssetNetwork(
        state.assets,
        action.payload.assetId,
        action.payload.networkId
      )
      if (!resolved) return
      const { asset, network } = resolved
      const txid = normalizeTransactionId(action.payload.txid)
      network.transactions = [
        {
          id: txid,
          txid,
          direction: 'sent',
          amount: action.payload.amount,
          fiatAmount: getNetworkFiatBalance(
            network.id,
            action.payload.amount,
            asset.price
          ),
          counterparty: action.payload.counterparty,
          timestamp: action.payload.timestamp,
          status: 'pending'
        },
        ...network.transactions.filter(
          (transaction) =>
            normalizeTransactionId(transaction.txid ?? transaction.id) !== txid
        )
      ]
    },
    applyLocalEvmBroadcastSpend(
      state,
      action: PayloadAction<{
        assetId: AssetId
        networkId: NetworkId
        amount: string
        feeAmount: string
        nativeAssetId?: AssetId
      }>
    ) {
      const amount = Number.parseFloat(action.payload.amount)
      const feeAmount = Number.parseFloat(action.payload.feeAmount)
      if (
        !Number.isFinite(amount) ||
        amount < 0 ||
        !Number.isFinite(feeAmount) ||
        feeAmount < 0
      ) {
        return
      }

      const spent = findAssetNetwork(
        state.assets,
        action.payload.assetId,
        action.payload.networkId
      )
      if (spent) {
        const spentNetwork = spent.network
        spentNetwork.balance = Math.max(0, spentNetwork.balance - amount)
        if (spentNetwork.feeBalance) {
          spentNetwork.feeBalance.balance = Math.max(
            0,
            spentNetwork.feeBalance.balance - feeAmount
          )
        }
      }

      if (action.payload.nativeAssetId) {
        const native = findAssetNetwork(
          state.assets,
          action.payload.nativeAssetId,
          action.payload.networkId
        )
        if (native) {
          native.network.balance = Math.max(
            0,
            native.network.balance - feeAmount
          )
        }
      }
    },
    applyPortfolioSnapshot(
      state,
      action: PayloadAction<WalletPortfolioSnapshot>
    ) {
      const updatedAssetIds: AssetId[] = []

      for (const market of action.payload.market) {
        const asset = state.assets.find((candidate) => candidate.id === market.assetId)
        if (!asset) continue
        asset.price = market.priceUsd
        asset.dayChange = market.dayChangePercent ?? 0
      }

      for (const snapshot of action.payload.networks) {
        const resolved = findAssetNetwork(
          state.assets,
          snapshot.assetId,
          snapshot.networkId
        )
        if (!resolved) continue
        const { asset, network } = resolved
        if (!snapshot.error) {
          if (snapshot.priceUsd !== undefined) {
            asset.price = snapshot.priceUsd
            asset.dayChange = snapshot.dayChangePercent ?? asset.dayChange
          }
          if (!updatedAssetIds.includes(asset.id)) updatedAssetIds.push(asset.id)
          network.balance = Number.parseFloat(snapshot.balance) || 0
          network.feeBalance = snapshot.feeBalance
            ? {
                symbol: snapshot.feeBalance.symbol,
                balance: Number.parseFloat(snapshot.feeBalance.balance) || 0
              }
            : undefined
        }
        const incomingTransactions = snapshot.activity.map((transaction) => {
          const amount = Number.parseFloat(transaction.amount) || 0
          return {
            id: transaction.id,
            txid: transaction.txid,
            direction: transaction.direction,
            amount,
            fiatAmount: getNetworkFiatBalance(
              network.id,
              amount,
              asset.price
            ),
            counterparty: transaction.counterparty,
            timestamp: transaction.timestamp ?? action.payload.updatedAt,
            status: transaction.status,
            replaceable: transaction.replaceable
          }
        })
        if (snapshot.activityComplete && !snapshot.error) {
          network.transactions = incomingTransactions
        } else {
          const incomingTxids = new Set(
            incomingTransactions.map((transaction) =>
              normalizeTransactionId(transaction.txid ?? transaction.id)
            )
          )
          network.transactions = [
            ...incomingTransactions,
            ...network.transactions.filter(
              (transaction) =>
                !incomingTxids.has(
                  normalizeTransactionId(transaction.txid ?? transaction.id)
                )
            )
          ].sort(compareMergedTransactions)
        }
      }

      for (const assetId of updatedAssetIds) {
        const asset = state.assets.find((candidate) => candidate.id === assetId)
        if (!asset || asset.lastUsedNetwork) continue
        state.selectedNetworks[assetId] =
          resolvePreferredNetwork(asset) as NetworkId
      }

      state.portfolioRefreshing = false
      state.runtimeError = null
    }
  }
})

export const {
  selectAsset,
  selectNetwork,
  setSearch,
  setSort,
  setOnlyWithBalance,
  applyAssetCatalog,
  prepareProfileSwitch,
  setRuntimeStatus,
  setRuntimeError,
  setPortfolioRefreshing,
  resetWalletPortfolio,
  upsertLocalPendingTransaction,
  applyLocalEvmBroadcastSpend,
  applyPortfolioSnapshot
} = walletSlice.actions

export default walletSlice.reducer
