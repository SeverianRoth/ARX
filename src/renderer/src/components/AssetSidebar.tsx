import { styled } from '@linaria/react'
import {
  Check,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAppDispatch, useAppSelector } from '../hooks'
import { stripIpcErrorPrefix } from '../features/ipcError'
import { AssetIcon } from './AssetIcon'
import { AddCoinModal } from './AddCoinModal'
import { formatCurrency, formatTokenAmount } from '../features/wallet/format'
import {
  selectCustomEvmNetworks,
  selectHiddenAssetIds,
  selectOnlyWithBalance,
  selectRuntimeStatus,
  selectSelectedAssetId,
  selectUsdtPrice,
  selectWalletAssets,
  selectWalletSearch,
  selectWalletSort
} from '../features/wallet/selectors'
import type { AssetId, AssetSort } from '../features/wallet/types'
import {
  getAggregateBalance,
  getAssetFiatBalance
} from '../features/wallet/walletMath'
import {
  selectAsset,
  applyAssetCatalog,
  setOnlyWithBalance,
  setSearch,
  setSort
} from '../features/wallet/walletSlice'
import type {
  AnonymousPrivateAsset,
  AnonymousRailgunStatus
} from '../../../shared/privacy'
import type { OperationalWalletProfileKind } from '../../../shared/wallet'
import {
  formatAtomicAmount,
  privateUsdtBucketTotals
} from '../features/privacy/privateTransferPresentation'

const PRIVATE_ASSET_VISIBILITY_KEY = 'arx:anonymous:0zk-usdt:visible'
const PRIVATE_WETH_VISIBILITY_KEY = 'arx:anonymous:0zk-weth:visible'

function visibilityStorageKey(baseKey: string, profileScope: string): string {
  return `${baseKey}:${profileScope}`
}

function readPrivateVisibility(baseKey: string, profileScope: string): boolean {
  try {
    const scoped = window.localStorage.getItem(
      visibilityStorageKey(baseKey, profileScope)
    )
    if (scoped !== null) return scoped !== 'false'
    return window.localStorage.getItem(baseKey) !== 'false'
  } catch {
    return true
  }
}

function writePrivateVisibility(
  baseKey: string,
  profileScope: string,
  visible: boolean
): void {
  try {
    window.localStorage.setItem(
      visibilityStorageKey(baseKey, profileScope),
      String(visible)
    )
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

const Sidebar = styled.aside`
  position: relative;
  width: 360px;
  flex: 0 0 360px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid #191919;
  background: #000;
`

const SearchRow = styled.div`
  position: relative;
  z-index: 20;
  height: 72px;
  flex: 0 0 72px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid #191919;
  background: #000;
`

const SearchBox = styled.label`
  min-width: 0;
  flex: 1;
  height: 44px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 13px;
  border: 1px solid #191919;
  border-radius: 11px;
  color: var(--text-secondary);
  background: #000;
  transition:
    border-color 150ms ease,
    background-color 150ms ease;

  &:focus-within {
    color: #a1a1a1;
    border-color: #414141;
    background: #000;
  }
`

const SearchInput = styled.input`
  width: 100%;
  min-width: 0;
  border: 0;
  outline: 0;
  color: #ededed;
  background: transparent;
  font-size: 14px;

  &::placeholder {
    color: var(--text-secondary);
  }

  &::-webkit-search-cancel-button {
    filter: invert(0.55);
  }
`

const FilterButton = styled.button`
  position: relative;
  width: 44px;
  height: 44px;
  flex: 0 0 44px;
  display: grid;
  place-items: center;
  border: 1px solid #191919;
  border-radius: 11px;
  color: #a1a1a1;
  background: #000;
  transition:
    color 140ms ease,
    border-color 140ms ease,
    background-color 140ms ease;

  &:hover,
  &[aria-expanded='true'] {
    color: #ededed;
    border-color: #414141;
    background: #000;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const FilterMenu = styled.div`
  position: absolute;
  top: 61px;
  right: 14px;
  width: 268px;
  padding: 8px;
  border: 1px solid #191919;
  border-radius: 14px;
  color: #ededed;
  background: #000;
  box-shadow: 0 22px 60px rgb(0 0 0 / 55%);
  transform-origin: top right;
  animation: menu-in 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const MenuLabel = styled.div`
  padding: 9px 10px 6px;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 580;
  letter-spacing: 0.08em;
  text-transform: uppercase;
`

const MenuOption = styled.button`
  width: 100%;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px;
  border: 0;
  border-radius: 9px;
  color: #a1a1a1;
  background: transparent;
  font-size: 13px;
  text-align: left;

  &:hover {
    color: #ededed;
    background: rgb(255 255 255 / 4%);
  }

  &[data-selected='true'] {
    color: #ededed;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: -2px;
  }
`

const MenuDivider = styled.div`
  height: 1px;
  margin: 7px 6px;
  background: #191919;
`

const Checkbox = styled.span`
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border: 1px solid #414141;
  border-radius: 5px;
  color: white;
  background: transparent;
  transition:
    border-color 130ms ease,
    background-color 130ms ease;

  &[data-checked='true'] {
    border-color: #006efe;
    background: #006efe;
  }
`

const AssetList = styled.div`
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px;
`

const AssetRow = styled.div`
  position: relative;
  width: 100%;
  min-height: 76px;
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 0;
  border-radius: 12px;
  color: #a1a1a1;
  background: transparent;
  text-align: left;
  transition:
    color 140ms ease,
    background-color 140ms ease,
    transform 140ms ease;

  &:hover {
    color: #ededed;
    background: rgb(255 255 255 / 3%);
  }

  &:active {
    transform: scale(0.992);
  }

  &[data-selected='true'] {
    color: #ededed;
    background: #181818;
  }

  &[data-selected='true']::before {
    content: '';
    position: absolute;
    top: 18px;
    bottom: 18px;
    left: 0;
    width: 2px;
    border-radius: 0 3px 3px 0;
    background: #006efe;
    box-shadow: 0 0 12px rgb(0 110 254 / 55%);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: -2px;
  }

  &[data-managing='true'] {
    grid-template-columns: 44px minmax(0, 1fr) 68px auto;
  }
`

const AssetIdentity = styled.span`
  min-width: 0;
  display: grid;
  gap: 5px;
`

const AssetName = styled.span`
  overflow: hidden;
  color: inherit;
  font-size: 14px;
  font-weight: 560;
  letter-spacing: -0.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const AssetTokenBalance = styled.span`
  overflow: hidden;
  color: #ededed;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const AssetFiatBalance = styled.span`
  align-self: center;
  color: #ededed;
  font-size: 12px;
  font-variant-numeric: tabular-nums;

`

const PrivateAssetIcon = styled.span`
  width: 42px;
  height: 42px;
  display: grid;
  place-items: center;
  border: 1px solid rgb(167 139 250 / 36%);
  border-radius: 50%;
  color: #ddd6fe;
  background:
    radial-gradient(circle at 34% 28%, rgb(167 139 250 / 28%), transparent 48%),
    #101015;
  box-shadow: 0 8px 24px rgb(0 0 0 / 34%);
`

const VisibilityControl = styled.span`
  display: grid;
  justify-items: center;
  gap: 5px;
  color: #a1a1a1;
  font-size: 10px;
  font-weight: 560;
`

const VisibilityCheckbox = styled.button`
  width: 19px;
  height: 19px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid #414141;
  border-radius: 5px;
  color: #fff;
  background: #000;
  transition:
    border-color 130ms ease,
    background-color 130ms ease,
    transform 130ms ease;

  &[data-checked='true'] {
    border-color: #006efe;
    background: #006efe;
  }

  &:hover {
    border-color: #ededed;
  }

  &:active {
    transform: scale(0.94);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const AddCoinButton = styled.button`
  width: 100%;
  min-height: 58px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  margin-top: 4px;
  border: 1px solid #303030;
  border-radius: 12px;
  color: #a1a1a1;
  background: #000;
  font-size: 13px;
  font-weight: 570;
  transition:
    color 140ms ease,
    border-color 140ms ease;

  &:hover {
    color: #ededed;
    border-color: #414141;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: -2px;
  }
`

const CatalogError = styled.div`
  margin: 7px 8px;
  padding: 9px 10px;
  border: 1px solid rgb(241 51 66 / 36%);
  border-radius: 9px;
  color: #f16772;
  font-size: 11px;
  line-height: 1.4;
`

const EmptyState = styled.div`
  display: grid;
  place-items: center;
  min-height: 180px;
  padding: 24px;
  color: var(--text-secondary);
  font-size: 13px;
  text-align: center;
`

interface AssetSidebarProps {
  activeProfile: OperationalWalletProfileKind
  anonymousBalanceChecksEnabled: boolean
  selectedPrivateAsset: AnonymousPrivateAsset | null
  onSelectPrivateAsset: (asset: AnonymousPrivateAsset | null) => void
}

export function AssetSidebar({
  activeProfile,
  anonymousBalanceChecksEnabled,
  selectedPrivateAsset,
  onSelectPrivateAsset
}: AssetSidebarProps): React.JSX.Element {
  const dispatch = useAppDispatch()
  const assets = useAppSelector(selectWalletAssets)
  const selectedAssetId = useAppSelector(selectSelectedAssetId)
  const search = useAppSelector(selectWalletSearch)
  const sort = useAppSelector(selectWalletSort)
  const onlyWithBalance = useAppSelector(selectOnlyWithBalance)
  const hiddenAssetIds = useAppSelector(selectHiddenAssetIds)
  const customEvmNetworks = useAppSelector(selectCustomEvmNetworks)
  const runtimeStatus = useAppSelector(selectRuntimeStatus)
  const usdtPrice = useAppSelector(selectUsdtPrice)
  const profileScope = runtimeStatus?.profile?.id ?? activeProfile
  const [menuOpen, setMenuOpen] = useState(false)
  const [managingAssets, setManagingAssets] = useState(false)
  const [addCoinOpen, setAddCoinOpen] = useState(false)
  const [visibilityBusy, setVisibilityBusy] = useState<AssetId | null>(null)
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [privateStatus, setPrivateStatus] =
    useState<AnonymousRailgunStatus | undefined>(undefined)
  const [privateStatusLoading, setPrivateStatusLoading] = useState(true)
  const [privateStatusError, setPrivateStatusError] = useState<string | null>(null)
  const [privateAssetVisible, setPrivateAssetVisible] = useState(() =>
    readPrivateVisibility(PRIVATE_ASSET_VISIBILITY_KEY, profileScope)
  )
  const [privateWethVisible, setPrivateWethVisible] = useState(() =>
    readPrivateVisibility(PRIVATE_WETH_VISIBILITY_KEY, profileScope)
  )
  const menuRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const mountedRef = useRef(true)
  const profileScopeRef = useRef(profileScope)
  const activeProfileIdRef = useRef<string | null>(
    runtimeStatus?.profile?.id ?? null
  )
  profileScopeRef.current = profileScope
  activeProfileIdRef.current = runtimeStatus?.profile?.id ?? null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setPrivateAssetVisible(
      readPrivateVisibility(PRIVATE_ASSET_VISIBILITY_KEY, profileScope)
    )
    setPrivateWethVisible(
      readPrivateVisibility(PRIVATE_WETH_VISIBILITY_KEY, profileScope)
    )
  }, [profileScope])

  useEffect(() => {
    if (!anonymousBalanceChecksEnabled) {
      setPrivateStatus(undefined)
      setPrivateStatusLoading(false)
      setPrivateStatusError(null)
      return
    }
    let mounted = true
    let statusReadInFlight = false
    const readPrivateStatus = async (): Promise<void> => {
      if (statusReadInFlight) return
      statusReadInFlight = true
      try {
        const next = await window.arxAnonymous.getStatus()
        if (!mounted) return
        if (next.phase === 'error' || next.error) {
          setPrivateStatusError(next.error ?? 'Private balance runtime unavailable')
          setPrivateStatus(next)
        } else {
          setPrivateStatus(next)
          setPrivateStatusError(null)
        }
      } catch (error) {
        if (mounted) {
          setPrivateStatusError(
            stripIpcErrorPrefix(error, 'Private balance unavailable')
          )
        }
      } finally {
        statusReadInFlight = false
        if (mounted) setPrivateStatusLoading(false)
      }
    }
    setPrivateStatusLoading(true)
    setPrivateStatusError(null)
    void readPrivateStatus()
    const poll = (): void => {
      if (!document.hidden) void readPrivateStatus()
    }
    const timer = window.setInterval(poll, 15_000)
    const onVisibilityChange = (): void => poll()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      mounted = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [activeProfile, anonymousBalanceChecksEnabled])

  useEffect(() => {
    if (!menuOpen) return

    const closeOnOutsidePointer = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }

    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }

    window.addEventListener('pointerdown', closeOnOutsidePointer)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePointer)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [menuOpen])

  useEffect(() => {
    if (!managingAssets) return
    const closeManageMode = (event: PointerEvent): void => {
      if (
        !addCoinOpen &&
        !sidebarRef.current?.contains(event.target as Node)
      ) {
        setManagingAssets(false)
      }
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !addCoinOpen) setManagingAssets(false)
    }
    window.addEventListener('pointerdown', closeManageMode)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeManageMode)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [addCoinOpen, managingAssets])

  const visibleAssets = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase()
    const filtered = assets.filter((asset) => {
      const matchesSearch =
        normalizedSearch.length === 0 ||
        asset.name.toLowerCase().includes(normalizedSearch) ||
        asset.symbol.toLowerCase().includes(normalizedSearch)

      const visible = !hiddenAssetIds.includes(asset.id)
      return (
        matchesSearch &&
        (managingAssets || visible) &&
        (managingAssets || !onlyWithBalance || getAggregateBalance(asset) > 0)
      )
    })

    if (sort === 'balance') {
      return [...filtered].sort(
        (first, second) => getAssetFiatBalance(second) - getAssetFiatBalance(first)
      )
    }

    return filtered
  }, [assets, hiddenAssetIds, managingAssets, onlyWithBalance, search, sort])

  const chooseSort = (nextSort: AssetSort): void => {
    dispatch(setSort(nextSort))
  }

  const privateBuckets = privateStatus
    ? privateUsdtBucketTotals(privateStatus.balances)
    : null
  const privateTotalAtomic = privateBuckets?.totalAtomic ?? '0'
  const privateHasBalance = BigInt(privateTotalAtomic) > 0n
  const privateWethBuckets = privateStatus?.wethBalances
    ? privateUsdtBucketTotals(privateStatus.wethBalances)
    : null
  const privateWethTotalAtomic = privateWethBuckets?.totalAtomic ?? '0'
  const privateWethHasBalance = BigInt(privateWethTotalAtomic) > 0n
  const privateBalanceUnavailable = Boolean(
    privateStatusError || privateStatus?.phase === 'error' || privateStatus?.error
  )
  const privateBalanceResolved = Boolean(
    privateStatus?.initialized &&
    privateStatus.networkReady &&
    privateStatus.balancesLoaded
  )
  const privateBalancePending = Boolean(
    !privateBalanceUnavailable &&
    (privateStatusLoading || !privateBalanceResolved)
  )
  const privateBalanceLabel = privateBalanceUnavailable
    ? 'Private balance unavailable'
    : privateBalancePending
      ? 'Scanning private balance…'
      : `${formatAtomicAmount(privateTotalAtomic, 6)} 0zk USDT`
  const privateWethBalanceLabel = privateBalanceUnavailable
    ? 'Private balance unavailable'
    : privateBalancePending
      ? 'Scanning private balance…'
      : `${formatAtomicAmount(privateWethTotalAtomic, 18, 8)} 0zk ETH`
  const normalizedSearch = search.trim().toLowerCase()
  const privateMatchesSearch =
    normalizedSearch.length === 0 ||
    ['0zk usdt', 'private usdt', 'anonymous', 'railgun'].some((term) =>
      term.includes(normalizedSearch)
    )
  const showPrivateAsset =
    anonymousBalanceChecksEnabled &&
    privateMatchesSearch &&
    (managingAssets || privateAssetVisible) &&
    (managingAssets || !onlyWithBalance || privateHasBalance || privateBalancePending || privateBalanceUnavailable)
  const privateWethMatchesSearch =
    normalizedSearch.length === 0 ||
    ['0zk eth', '0zk weth', 'private eth', 'anonymous', 'railgun'].some((term) =>
      term.includes(normalizedSearch)
    )
  const showPrivateWeth =
    anonymousBalanceChecksEnabled &&
    privateWethMatchesSearch &&
    (managingAssets || privateWethVisible) &&
    (managingAssets || !onlyWithBalance || privateWethHasBalance || privateBalancePending || privateBalanceUnavailable)

  const changeVisibility = async (
    assetId: AssetId,
    visible: boolean
  ): Promise<void> => {
    if (visibilityBusy) return
    const expectedProfileScope = profileScopeRef.current
    const expectedProfileId = activeProfileIdRef.current
    setVisibilityBusy(assetId)
    setCatalogError(null)
    try {
      const catalog = await window.arxWallet.setAssetVisibility({
        assetId,
        visible
      })
      if (
        !mountedRef.current ||
        profileScopeRef.current !== expectedProfileScope ||
        activeProfileIdRef.current !== expectedProfileId ||
        (catalog.profileId &&
          expectedProfileId &&
          catalog.profileId !== expectedProfileId)
      ) {
        return
      }
      dispatch(applyAssetCatalog(catalog))
    } catch (error) {
      if (mountedRef.current && profileScopeRef.current === expectedProfileScope) {
        setCatalogError(
          stripIpcErrorPrefix(error, 'Unable to change asset visibility')
        )
      }
    } finally {
      if (mountedRef.current) setVisibilityBusy(null)
    }
  }

  return (
    <Sidebar aria-label="Assets" ref={sidebarRef}>
      <SearchRow ref={menuRef}>
        <SearchBox>
          <Search size={17} strokeWidth={1.7} aria-hidden="true" />
          <SearchInput
            type="search"
            value={search}
            placeholder="Search assets"
            aria-label="Search assets"
            onFocus={() => setManagingAssets(true)}
            onChange={(event) => dispatch(setSearch(event.target.value))}
          />
        </SearchBox>
        <FilterButton
          type="button"
          aria-label="Asset display options"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <SlidersHorizontal size={18} strokeWidth={1.7} />
        </FilterButton>

        {menuOpen && (
          <FilterMenu role="dialog" aria-label="Asset display options">
            <MenuLabel>Show assets by</MenuLabel>
            <MenuOption
              type="button"
              role="radio"
              aria-checked={sort === 'default'}
              data-selected={sort === 'default'}
              onClick={() => chooseSort('default')}
            >
              Default
              {sort === 'default' && <Check size={15} strokeWidth={2} />}
            </MenuOption>
            <MenuOption
              type="button"
              role="radio"
              aria-checked={sort === 'balance'}
              data-selected={sort === 'balance'}
              onClick={() => chooseSort('balance')}
            >
              Balance
              {sort === 'balance' && <Check size={15} strokeWidth={2} />}
            </MenuOption>
            <MenuDivider />
            <MenuOption
              type="button"
              role="checkbox"
              aria-checked={onlyWithBalance}
              onClick={() => dispatch(setOnlyWithBalance(!onlyWithBalance))}
            >
              Show only assets with balance
              <Checkbox data-checked={onlyWithBalance}>
                {onlyWithBalance && <Check size={12} strokeWidth={2.2} />}
              </Checkbox>
            </MenuOption>
          </FilterMenu>
        )}
      </SearchRow>

      <AssetList>
        {showPrivateAsset && (
          <AssetRow
            role="button"
            tabIndex={0}
            data-wallet-asset-id="0zk-usdt"
            data-selected={selectedPrivateAsset === '0zk-usdt'}
            data-managing={managingAssets}
            aria-label="Open private 0zk USDT balance"
            onClick={() => onSelectPrivateAsset('0zk-usdt')}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onSelectPrivateAsset('0zk-usdt')
              }
            }}
            title={privateBalanceUnavailable
              ? 'Open 0zk USDT to inspect the private runtime error'
              : privateBalancePending
                ? 'RAILGUN is restoring the private USDT balance'
                : `${formatAtomicAmount(privateTotalAtomic, 6)} private USDT on Ethereum / RAILGUN`}
          >
            <PrivateAssetIcon aria-hidden="true">
              <ShieldCheck size={19} strokeWidth={1.8} />
            </PrivateAssetIcon>
            <AssetIdentity>
              <AssetName>0zk USDT</AssetName>
              <AssetTokenBalance>{privateBalanceLabel}</AssetTokenBalance>
            </AssetIdentity>
            {managingAssets && (
              <VisibilityControl>
                <span>Show</span>
                <VisibilityCheckbox
                  type="button"
                  aria-label={`${privateAssetVisible ? 'Hide' : 'Show'} 0zk USDT`}
                  aria-pressed={privateAssetVisible}
                  data-checked={privateAssetVisible}
                  onClick={(event) => {
                    event.stopPropagation()
                    const next = !privateAssetVisible
                    setPrivateAssetVisible(next)
                    writePrivateVisibility(
                      PRIVATE_ASSET_VISIBILITY_KEY,
                      profileScope,
                      next
                    )
                    if (!next) {
                      if (selectedPrivateAsset === '0zk-usdt') {
                        onSelectPrivateAsset(null)
                      }
                    }
                  }}
                >
                  {privateAssetVisible && <Check size={12} strokeWidth={2.2} />}
                </VisibilityCheckbox>
              </VisibilityControl>
            )}
            <AssetFiatBalance>
              {privateBalanceUnavailable
                ? 'Unavailable'
                : privateBalancePending
                  ? 'Scanning'
                  : formatCurrency(
                      (Number(privateTotalAtomic) / 1_000_000) * usdtPrice,
                      0
                    )}
            </AssetFiatBalance>
          </AssetRow>
        )}

        {showPrivateWeth && (
          <AssetRow
            role="button"
            tabIndex={0}
            data-wallet-asset-id="0zk-weth"
            data-selected={selectedPrivateAsset === '0zk-weth'}
            data-managing={managingAssets}
            aria-label="Open private 0zk ETH balance"
            onClick={() => onSelectPrivateAsset('0zk-weth')}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onSelectPrivateAsset('0zk-weth')
              }
            }}
            title={privateBalanceUnavailable
              ? 'Open 0zk ETH to inspect the private runtime error'
              : privateBalancePending
                ? 'RAILGUN is restoring the private WETH balance'
                : `${formatAtomicAmount(privateWethTotalAtomic, 18, 8)} private WETH on Ethereum / RAILGUN`}
          >
            <PrivateAssetIcon aria-hidden="true">
              <ShieldCheck size={19} strokeWidth={1.8} />
            </PrivateAssetIcon>
            <AssetIdentity>
              <AssetName>0zk ETH</AssetName>
              <AssetTokenBalance>{privateWethBalanceLabel}</AssetTokenBalance>
            </AssetIdentity>
            {managingAssets && (
              <VisibilityControl>
                <span>Show</span>
                <VisibilityCheckbox
                  type="button"
                  aria-label={`${privateWethVisible ? 'Hide' : 'Show'} 0zk ETH`}
                  aria-pressed={privateWethVisible}
                  data-checked={privateWethVisible}
                  onClick={(event) => {
                    event.stopPropagation()
                    const next = !privateWethVisible
                    setPrivateWethVisible(next)
                    writePrivateVisibility(
                      PRIVATE_WETH_VISIBILITY_KEY,
                      profileScope,
                      next
                    )
                    if (!next) {
                      if (selectedPrivateAsset === '0zk-weth') {
                        onSelectPrivateAsset(null)
                      }
                    }
                  }}
                >
                  {privateWethVisible && <Check size={12} strokeWidth={2.2} />}
                </VisibilityCheckbox>
              </VisibilityControl>
            )}
            <AssetFiatBalance>
              {privateBalanceUnavailable
                ? 'Unavailable'
                : privateBalancePending
                  ? 'Scanning'
                  : 'Shared 0zk'}
            </AssetFiatBalance>
          </AssetRow>
        )}

        {visibleAssets.map((asset) => {
          const aggregateBalance = getAggregateBalance(asset)
          const fiatBalance = getAssetFiatBalance(asset)
          const selected = selectedAssetId === asset.id

          return (
            <AssetRow
              key={asset.id}
              role="button"
              tabIndex={0}
              data-wallet-asset-id={asset.id}
              data-selected={selectedPrivateAsset === null && selected}
              data-managing={managingAssets}
              aria-pressed={selectedPrivateAsset === null && selected}
              onClick={() => {
                onSelectPrivateAsset(null)
                dispatch(selectAsset(asset.id as AssetId))
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onSelectPrivateAsset(null)
                  dispatch(selectAsset(asset.id as AssetId))
                }
              }}
              title={`${formatTokenAmount(aggregateBalance, asset.symbol)} ${asset.symbol} across ${asset.networks.length} ${asset.networks.length === 1 ? 'network' : 'networks'}`}
            >
              <AssetIcon
                assetId={asset.id}
                size={42}
                symbol={asset.symbol}
                accent={asset.accent}
                logoDataUrl={asset.custom?.logoDataUrl}
                brandIcon={
                  asset.custom?.metadata.displayBrand === 'gram'
                    ? 'gram'
                    : undefined
                }
              />
              <AssetIdentity>
                <AssetName>{asset.name}</AssetName>
                <AssetTokenBalance>
                  {formatTokenAmount(aggregateBalance, asset.symbol)} {asset.symbol}
                </AssetTokenBalance>
              </AssetIdentity>
              {managingAssets && (
                <VisibilityControl>
                  <span>Show</span>
                  <VisibilityCheckbox
                    type="button"
                    aria-label={`${hiddenAssetIds.includes(asset.id) ? 'Show' : 'Hide'} ${asset.name}`}
                    aria-pressed={!hiddenAssetIds.includes(asset.id)}
                    data-checked={!hiddenAssetIds.includes(asset.id)}
                    disabled={visibilityBusy !== null}
                    onClick={(event) => {
                      event.stopPropagation()
                      void changeVisibility(
                        asset.id,
                        hiddenAssetIds.includes(asset.id)
                      )
                    }}
                  >
                    {!hiddenAssetIds.includes(asset.id) && (
                      <Check size={12} strokeWidth={2.2} />
                    )}
                  </VisibilityCheckbox>
                </VisibilityControl>
              )}
              <AssetFiatBalance>
                {formatCurrency(fiatBalance, 0)}
              </AssetFiatBalance>
            </AssetRow>
          )
        })}

        {visibleAssets.length === 0 && !showPrivateAsset && !showPrivateWeth && (
          <EmptyState>No assets match this search.</EmptyState>
        )}
        {catalogError && <CatalogError role="alert">{catalogError}</CatalogError>}
        {managingAssets && (
          <AddCoinButton
            type="button"
            data-add-coin="true"
            onClick={() => {
              setCatalogError(null)
              setAddCoinOpen(true)
            }}
          >
            <Plus size={16} strokeWidth={1.8} />
            Add Coin
          </AddCoinButton>
        )}
      </AssetList>
      {addCoinOpen && (
        <AddCoinModal
          assets={assets}
          customEvmNetworks={customEvmNetworks}
          onClose={() => setAddCoinOpen(false)}
          onCatalog={(catalog) => {
            if (
              !mountedRef.current ||
              (catalog.profileId &&
                activeProfileIdRef.current &&
                catalog.profileId !== activeProfileIdRef.current)
            ) {
              return
            }
            dispatch(applyAssetCatalog(catalog))
          }}
        />
      )}
    </Sidebar>
  )
}
