import { styled } from '@linaria/react'
import {
  ArrowDown,
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  History,
  Info,
  LockKeyhole,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  X
} from 'lucide-react'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties
} from 'react'
import {
  DEFAULT_SWAP_AMOUNT,
  filterSwapAssets,
  hydrateSwapAssetSelection,
  recentSwapAssetOptionIds,
  refreshSwapAssetSelection,
  swapProviders,
  terminalSwapPresentation,
  walletSwapAssets,
  type ProviderSort,
  type SwapAssetOption
} from '../features/swap/swapData'
import {
  getQuoteRefreshDelay,
  isExpiredQuoteError,
  quoteNeedsRefresh
} from '../features/swap/quoteLifecycle'
import {
  compareAvailableSwapRecommendations,
  compareSwapRecommendations,
  destinationAssetFormLabel,
  expectedNetFiatScore,
  expectedReceivedFiatScore,
  longSwapRouteWarningLabel,
  maximumSwapInputAmount,
  roundedSwapFractionAmount,
  routeAccountRentLabel,
  swapErrorMessage,
  swapDurationLabel,
  swapNativeFeeAsset
} from '../features/swap/swapPresentation'
import { useAppDispatch, useAppSelector } from '../hooks'
import {
  formatCurrency,
  formatDecimalCeiling,
  formatFeeCurrency,
  formatTokenAmount
} from '../features/wallet/format'
import {
  setRuntimeStatus
} from '../features/wallet/walletSlice'
import {
  resolveSwapBalanceTargets,
  type SwapBalanceRefreshNotice
} from '../features/swap/swapBalanceRefresh'
import { AssetIcon } from './AssetIcon'
import type {
  SwapCapabilities,
  SwapAssetOptionId,
  SwapHistoryItem,
  SwapLocalSettings,
  SwapProviderId,
  SwapQuote,
  SwapSlippageSetting
} from '../../../shared/wallet'
import {
  DEFAULT_ENABLED_SWAP_PROVIDER_IDS,
  isLongSwapRouteDuration
} from '../../../shared/wallet'

const Page = styled.main`
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: #000;
`

const PageInner = styled.div`
  width: min(1390px, calc(100% - 52px));
  margin: 0 auto;
  padding: 34px 0 72px;
  animation: swap-page-in 320ms cubic-bezier(0.2, 0.8, 0.2, 1);

  @media (max-height: 790px) {
    padding-top: 22px;
  }
`

const SwapColumns = styled.div`
  display: grid;
  grid-template-columns: minmax(440px, 0.82fr) minmax(0, 1.18fr);
  align-items: start;
  gap: 22px;
`

const SwapCard = styled.section`
  min-width: 0;
  padding: 20px;
  border: 1px solid #191919;
  border-radius: 20px;
  background: #000;
`

const ProviderCard = styled.aside`
  min-width: 0;
  overflow: visible;
  border: 1px solid #191919;
  border-radius: 20px;
  background: #000;
`

const SwapHeader = styled.div`
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 15px;
`

const Heading = styled.div`
  display: flex;
  align-items: center;
`

const Title = styled.h1`
  margin: 0;
  color: #ededed;
  font-size: 20px;
  font-weight: 590;
  letter-spacing: -0.035em;
`

const HeaderActions = styled.div`
  position: relative;
  display: flex;
  gap: 7px;
`

const IconButton = styled.button`
  width: 40px;
  height: 40px;
  display: grid;
  place-items: center;
  border: 1px solid #191919;
  border-radius: 11px;
  color: #a1a1a1;
  background: #000;
  transition:
    color 140ms ease,
    border-color 140ms ease,
    transform 140ms ease;

  &:hover,
  &[aria-expanded='true'] {
    color: #ededed;
    border-color: #414141;
  }

  &:active {
    transform: scale(0.96);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const HeaderPopover = styled.div`
  position: absolute;
  z-index: 30;
  top: 47px;
  right: 0;
  width: 288px;
  padding: 8px;
  border: 1px solid #191919;
  border-radius: 14px;
  background: #000;
  box-shadow: 0 24px 70px rgb(0 0 0 / 72%);
  transform-origin: top right;
  animation: menu-in 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const PopoverTitle = styled.div`
  padding: 9px 10px 7px;
  color: #ededed;
  font-size: 13px;
  font-weight: 570;
`

const SlippageOption = styled.button`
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

  &:hover,
  &[data-selected='true'] {
    color: #ededed;
    background: rgb(255 255 255 / 4%);
  }
`

const HistoryItem = styled.div`
  min-height: 58px;
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 9px;
`

const HistoryIcon = styled.span`
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: 1px solid #191919;
  border-radius: 10px;
  color: #a1a1a1;
`

const HistoryIdentity = styled.span`
  min-width: 0;
  display: grid;
  gap: 3px;
  color: #ededed;
  font-size: 12px;
`

const HistoryMeta = styled.span`
  color: #8a8a8a;
  font-size: 12px;
`

const HistoryAmount = styled.span`
  color: #a1a1a1;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
`

const Form = styled.section`
  position: relative;
  display: grid;
  gap: 12px;
`

const AssetCard = styled.div`
  position: relative;
  min-height: 146px;
  padding: 16px 18px 14px;
  border: 1px solid #191919;
  border-radius: 18px;
  background: #000;
  transition:
    border-color 160ms ease,
    transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);

  &:focus-within {
    border-color: #303030;
  }
`

const CardLabelRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  margin-bottom: 10px;
`

const CardLabel = styled.span`
  color: #a1a1a1;
  font-size: 13px;
  font-weight: 540;
`

const NetworkLabel = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: #a1a1a1;
  font-size: 12px;
`

const NetworkDot = styled.span`
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--network-color);
  box-shadow: 0 0 10px color-mix(in srgb, var(--network-color) 55%, transparent);
`

const CardMain = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 16px;
`

const AmountBlock = styled.div`
  min-width: 0;
  display: grid;
  gap: 6px;
`

const AmountInput = styled.input`
  width: 100%;
  min-width: 0;
  height: 38px;
  padding: 0;
  border: 0;
  outline: 0;
  color: #ededed;
  background: transparent;
  font-size: 30px;
  font-weight: 490;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.045em;

  &::placeholder {
    color: #414141;
  }
`

const OutputAmount = styled.div`
  height: 38px;
  display: flex;
  align-items: center;
  overflow: hidden;
  color: #ededed;
  font-size: 30px;
  font-weight: 490;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.045em;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const FiatAmount = styled.span`
  color: #a1a1a1;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
`

const TokenSelector = styled.button`
  min-width: 142px;
  height: 56px;
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) 14px;
  align-items: center;
  gap: 10px;
  padding: 0 10px;
  border: 1px solid #191919;
  border-radius: 15px;
  color: #ededed;
  background: #000;
  text-align: left;
  transition:
    border-color 140ms ease,
    transform 140ms ease;

  &:hover {
    border-color: #414141;
  }

  &:active {
    transform: scale(0.985);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const TokenIdentity = styled.span`
  min-width: 0;
  display: flex;
  align-items: center;
`

const TokenSymbol = styled.span`
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 15px;
  font-weight: 590;
`

const ChainBadge = styled.span`
  height: 17px;
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border: 1px solid #303030;
  border-radius: 5px;
  color: #a1a1a1;
  font-size: 8px;
  font-weight: 650;
  letter-spacing: 0.02em;
`

const CardFooter = styled.div`
  min-height: 28px;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  margin-top: 10px;
`

const Percentages = styled.div`
  display: flex;
  align-items: center;
  gap: 5px;
`

const PercentageButton = styled.button`
  height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 7px;
  color: #a1a1a1;
  background: transparent;
  font-size: 12px;
  transition:
    color 130ms ease,
    border-color 130ms ease;

  &:hover {
    color: #ededed;
    border-color: #191919;
  }
`

const Balance = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: #a1a1a1;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
`

const MaxButton = styled.button`
  height: 28px;
  padding: 0 7px;
  border: 0;
  border-radius: 7px;
  color: #58a2ff;
  background: transparent;
  font-size: 11px;
  font-weight: 590;

  &:hover {
    color: #8dbfff;
    background: rgb(0 110 254 / 10%);
  }
`

const ReverseButton = styled.button`
  position: absolute;
  z-index: 5;
  top: 152px;
  left: 50%;
  width: 42px;
  height: 42px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 50%;
  color: #a1a1a1;
  background: #000;
  transform: translate(-50%, -50%);
  transition:
    color 140ms ease,
    border-color 140ms ease,
    transform 200ms cubic-bezier(0.2, 0.8, 0.2, 1);

  &:hover {
    color: #ededed;
    border-color: #006efe;
    transform: translate(-50%, -50%) rotate(180deg);
  }

  &:active {
    transform: translate(-50%, -50%) rotate(180deg) scale(0.94);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const QuoteButton = styled.button`
  width: 100%;
  height: 54px;
  margin-top: 16px;
  border: 1px solid #006efe;
  border-radius: 15px;
  color: white;
  background: #006efe;
  box-shadow: 0 12px 34px rgb(0 110 254 / 18%);
  font-size: 14px;
  font-weight: 590;
  transition:
    background-color 150ms ease,
    border-color 150ms ease,
    transform 150ms ease,
    box-shadow 150ms ease;

  &:hover {
    border-color: #2584ff;
    background: #147aff;
    box-shadow: 0 14px 38px rgb(0 110 254 / 28%);
  }

  &:active {
    transform: scale(0.994);
  }

  &:disabled {
    cursor: default;
    color: #666;
    border-color: #191919;
    background: #000;
    box-shadow: none;
  }

  &[data-refreshing='true'] svg {
    animation: spin 620ms linear infinite;
  }
`

const QuoteButtonContent = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 9px;
`

const SwapStatus = styled.div`
  min-height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px 10px 0;
  color: #a1a1a1;
  font-size: 12px;
  line-height: 1.45;
  text-align: center;

  &[data-error='true'] {
    color: #ff7d7d;
  }

  &[data-success='true'] {
    color: #38d996;
  }
`

const InlineCopyButton = styled.button`
  width: 25px;
  height: 25px;
  display: inline-grid;
  place-items: center;
  margin-left: 6px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  color: #a1a1a1;
  background: transparent;

  &:hover {
    color: #ededed;
    background: rgb(255 255 255 / 5%);
  }
`

const RateSection = styled.section`
  margin-top: 14px;
  border-top: 1px solid #191919;
`

const RateTrigger = styled.button`
  width: 100%;
  min-height: 58px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 0;
  border: 0;
  color: #ededed;
  background: transparent;
  font-size: 12px;
  text-align: left;

  &:hover {
    color: #fff;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 3px;
  }
`

const RateSummary = styled.span`
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-variant-numeric: tabular-nums;
`

const RateTriggerRight = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 8px;

  > svg {
    color: #a1a1a1;
    transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  &[data-open='true'] > svg {
    transform: rotate(180deg);
  }
`

const RateProviderMark = styled.span`
  width: 26px;
  height: 26px;
  box-sizing: border-box;
  display: grid;
  place-items: center;
  padding: 3px;
  overflow: hidden;
  background: #000;
  border: 1px solid #303030;
  border-radius: 8px;
  color: var(--provider-color);
  font-size: 8px;
  font-weight: 720;
`

const DetailsAccordion = styled.div`
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 220ms cubic-bezier(0.2, 0.8, 0.2, 1),
    opacity 170ms ease;

  &[data-open='true'] {
    grid-template-rows: 1fr;
    opacity: 1;
  }
`

const DetailsClip = styled.div`
  min-height: 0;
  overflow: hidden;
`

const DetailsBody = styled.div`
  padding: 8px 0 2px;
  border-top: 1px solid #191919;
`

const DetailRow = styled.div`
  min-height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  color: #a1a1a1;
  font-size: 12px;
`

const DetailActionRow = styled.button`
  width: 100%;
  min-height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 0;
  border: 0;
  color: #a1a1a1;
  background: transparent;
  font-size: 12px;
  text-align: left;

  &:hover {
    color: #ededed;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const SlippageControl = styled.div`
  position: relative;
`

const SlippageMenu = styled.div`
  position: absolute;
  z-index: 24;
  right: 0;
  bottom: 48px;
  width: 178px;
  padding: 6px;
  border: 1px solid #191919;
  border-radius: 12px;
  background: #000;
  box-shadow: 0 20px 58px rgb(0 0 0 / 68%);
  animation: menu-in 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const DetailLabel = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 6px;
`

const DetailValue = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 7px;
  color: #ededed;
  font-weight: 540;
  font-variant-numeric: tabular-nums;
  text-align: right;
`

const RecommendedBadge = styled.span`
  height: 22px;
  display: inline-flex;
  align-items: center;
  padding: 0 8px;
  border: 1px solid rgb(56 217 150 / 32%);
  border-radius: 999px;
  color: #68dfa9;
  background: rgb(56 217 150 / 7%);
  font-size: 10px;
  font-weight: 590;
`

const ProviderRailHeader = styled.div`
  min-height: 68px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 14px 0 22px;
  border-bottom: 1px solid transparent;
  border-radius: 19px;
  background: #000;
  cursor: pointer;
  user-select: none;
  transition: border-color 180ms ease;

  &[data-open='true'] {
    border-bottom-color: #191919;
    border-radius: 19px 19px 0 0;
  }
`

const ProviderRailTitleButton = styled.button`
  height: 42px;
  display: inline-flex;
  align-items: center;
  padding: 0;
  border: 0;
  color: #ededed;
  background: transparent;
  text-align: left;

  &:hover {
    color: #fff;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 3px;
  }
`

const ProviderRailTitle = styled.span`
  font-size: 17px;
  font-weight: 590;
  letter-spacing: -0.025em;
`

const ProviderManageButton = styled.button`
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  margin-left: 1px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 9px;
  color: #a1a1a1;
  background: transparent;
  transition:
    color 140ms ease,
    border-color 140ms ease,
    background 140ms ease;

  &:hover {
    border-color: #303030;
    color: #ededed;
    background: rgb(255 255 255 / 3%);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const ProviderRailSpacer = styled.span`
  min-width: 12px;
  flex: 1;
`

const ProviderRailTrigger = styled.button`
  min-width: 0;
  height: 42px;
  display: inline-flex;
  align-items: center;
  padding: 0 8px;
  border: 0;
  border-radius: 10px;
  color: #ededed;
  background: transparent;
  transition:
    color 140ms ease,
    background 140ms ease;

  &:hover {
    color: #fff;
    background: rgb(255 255 255 / 3%);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const ProviderTriggerValue = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 9px;

  > svg {
    color: #a1a1a1;
    transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  &[data-open='true'] > svg {
    transform: rotate(180deg);
  }
`

const ProviderAccordion = styled.div`
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 240ms cubic-bezier(0.2, 0.8, 0.2, 1),
    opacity 180ms ease;

  &[data-open='true'] {
    grid-template-rows: 1fr;
    opacity: 1;
  }
`

const ProviderClip = styled.div`
  min-height: 0;
  overflow: hidden;
`

const ProviderPanel = styled.div`
  padding: 18px;
`

const ProviderPanelHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
`

const ProviderCount = styled.span`
  color: #8a8a8a;
  font-size: 12px;
`

const SortWrap = styled.div`
  position: relative;
`

const SortButton = styled.button`
  height: 38px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 0 10px;
  border: 1px solid #191919;
  border-radius: 9px;
  color: #a1a1a1;
  background: #000;
  font-size: 12px;

  &:hover,
  &[aria-expanded='true'] {
    color: #ededed;
    border-color: #414141;
  }
`

const SortMenu = styled.div`
  position: absolute;
  z-index: 20;
  top: 40px;
  left: 0;
  width: 184px;
  padding: 6px;
  border: 1px solid #191919;
  border-radius: 12px;
  background: #000;
  box-shadow: 0 20px 58px rgb(0 0 0 / 68%);
  animation: menu-in 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const SortOption = styled.button`
  width: 100%;
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 9px;
  border: 0;
  border-radius: 8px;
  color: #a1a1a1;
  background: transparent;
  font-size: 11px;
  text-align: left;

  &:hover,
  &[data-selected='true'] {
    color: #ededed;
    background: rgb(255 255 255 / 4%);
  }
`

const ProviderList = styled.div`
  display: grid;
  gap: 9px;
`

const ProviderRow = styled.button`
  width: 100%;
  min-height: 94px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 18px;
  padding: 14px;
  border: 1px solid #191919;
  border-radius: 13px;
  color: #a1a1a1;
  background: #000;
  text-align: left;
  transition:
    border-color 140ms ease,
    transform 140ms ease;

  &:hover {
    border-color: #414141;
  }

  &:active {
    transform: scale(0.995);
  }

  &[data-selected='true'] {
    border-color: #006efe;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const ProviderLeft = styled.span`
  min-width: 0;
  display: grid;
  gap: 11px;
`

const ProviderIdentity = styled.span`
  display: flex;
  align-items: center;
  gap: 10px;
`

const ProviderMark = styled.span`
  width: 34px;
  height: 34px;
  box-sizing: border-box;
  display: grid;
  place-items: center;
  padding: 4px;
  overflow: hidden;
  background: #000;
  border: 1px solid #303030;
  border-radius: 9px;
  color: var(--provider-color);
  font-size: 11px;
  font-weight: 720;
`

const ProviderArtwork = styled.img`
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: 5px;
  pointer-events: none;
  user-select: none;
`

const ProviderName = styled.span`
  color: #ededed;
  font-size: 14px;
  font-weight: 570;
`

const Tags = styled.span`
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
`

const Tag = styled.span`
  height: 21px;
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border: 1px solid #303030;
  border-radius: 6px;
  color: #a1a1a1;
  font-size: 10px;
`

const ProviderStats = styled.span`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 13px;
  color: #8f8f8f;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
`

const Stat = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 4px;
`

const ProviderOutput = styled.span`
  display: grid;
  justify-items: end;
  gap: 5px;
`

const ProviderAmount = styled.span`
  color: #ededed;
  font-size: 15px;
  font-weight: 570;
  font-variant-numeric: tabular-nums;
`

const ProviderFiat = styled.span`
  color: #8f8f8f;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
`

const ModalBackdrop = styled.div`
  position: fixed;
  z-index: 100;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 36px;
  background: rgb(0 0 0 / 72%);
  backdrop-filter: blur(4px);
  animation: backdrop-in 150ms ease;
`

const AssetModal = styled.section`
  width: min(700px, calc(100vw - 72px));
  height: min(742px, calc(100vh - 90px));
  min-height: 520px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid #303030;
  border-radius: 18px;
  background: #000;
  box-shadow: 0 28px 90px rgb(0 0 0 / 78%);
  animation: modal-in 190ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const ManageProvidersModal = styled.section`
  width: min(540px, calc(100vw - 72px));
  max-height: min(690px, calc(100vh - 90px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid #303030;
  border-radius: 18px;
  background: #000;
  box-shadow: 0 28px 90px rgb(0 0 0 / 78%);
  animation: modal-in 190ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const ModalHeader = styled.div`
  height: 72px;
  flex: 0 0 72px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 22px;
  border-bottom: 1px solid #191919;
`

const ModalTitle = styled.h2`
  margin: 0;
  color: #ededed;
  font-size: 18px;
  font-weight: 590;
  letter-spacing: -0.025em;
`

const CloseButton = styled.button`
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  border: 1px solid transparent;
  border-radius: 10px;
  color: #a1a1a1;
  background: transparent;

  &:hover {
    color: #ededed;
    border-color: #191919;
  }
`

const ManageProviderList = styled.div`
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
`

const UnlockBody = styled.form`
  display: grid;
  gap: 16px;
  padding: 22px;
`

const UnlockMessage = styled.p`
  margin: 0;
  color: #a1a1a1;
  font-size: 13px;
  line-height: 1.55;
`

const UnlockInput = styled.textarea`
  width: 100%;
  min-height: 112px;
  resize: vertical;
  padding: 14px;
  border: 1px solid #303030;
  border-radius: 12px;
  outline: 0;
  color: #ededed;
  background: #000;
  font: inherit;
  font-size: 13px;
  line-height: 1.55;

  &:focus {
    border-color: #006efe;
  }

  &::placeholder {
    color: #666;
  }
`

const UnlockButton = styled.button`
  height: 48px;
  border: 1px solid #006efe;
  border-radius: 12px;
  color: #fff;
  background: #006efe;
  font-size: 13px;
  font-weight: 590;

  &:hover {
    background: #147aff;
  }

  &:disabled {
    color: #666;
    border-color: #191919;
    background: #000;
  }
`

const LongRouteBody = styled.div`
  display: grid;
  gap: 24px;
  padding: 24px 22px 22px;
`

const LongRouteMessage = styled.p`
  margin: 0;
  color: #ededed;
  font-size: 15px;
  line-height: 1.55;
`

const LongRouteActions = styled.div`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
`

const LongRouteAction = styled.button`
  height: 46px;
  border: 1px solid #303030;
  border-radius: 12px;
  color: #ededed;
  background: #000;
  font-size: 13px;
  font-weight: 590;

  &:hover {
    border-color: #555;
    background: #080808;
  }

  &[data-confirm='true'] {
    color: #fff;
    border-color: #006efe;
    background: #006efe;
  }

  &[data-confirm='true']:hover {
    background: #147aff;
  }
`

const TransactionHashButton = styled.button`
  max-width: 112px;
  overflow: hidden;
  padding: 0;
  border: 0;
  color: #a1a1a1;
  background: transparent;
  font: inherit;
  text-overflow: ellipsis;
  white-space: nowrap;

  &:hover {
    color: #ededed;
  }
`

const ManageProviderRow = styled.div`
  min-height: 66px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 10px 12px;
  border-radius: 12px;

  &:hover {
    background: rgb(255 255 255 / 3%);
  }
`

const ManageProviderIdentity = styled.div`
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
`

const ProviderToggle = styled.button`
  position: relative;
  width: 42px;
  height: 24px;
  flex: 0 0 42px;
  padding: 0;
  border: 1px solid #414141;
  border-radius: 999px;
  background: #191919;
  transition:
    border-color 150ms ease,
    background-color 150ms ease;

  &::after {
    content: '';
    position: absolute;
    top: 3px;
    left: 3px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #a1a1a1;
    transition:
      transform 170ms cubic-bezier(0.2, 0.8, 0.2, 1),
      background-color 150ms ease;
  }

  &[aria-checked='true'] {
    border-color: #006efe;
    background: #006efe;
  }

  &[aria-checked='true']::after {
    background: white;
    transform: translateX(18px);
  }

  &:disabled {
    cursor: default;
    opacity: 0.45;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const SearchWrap = styled.label`
  height: 64px;
  flex: 0 0 64px;
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 16px 18px 8px;
  padding: 0 14px;
  border: 1px solid #191919;
  border-radius: 12px;
  color: #8a8a8a;
  background: #000;

  &:focus-within {
    color: #a1a1a1;
    border-color: #414141;
  }
`

const SearchInput = styled.input`
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  color: #ededed;
  background: transparent;
  font-size: 14px;

  &::placeholder {
    color: #8a8a8a;
  }
`

const AssetList = styled.div`
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 5px 10px 14px;
`

const AssetSectionLabel = styled.div`
  padding: 9px 12px 6px;
  color: #8a8a8a;
  font-size: 11px;
  font-weight: 570;
  letter-spacing: 0.02em;
`

const AssetSectionDivider = styled.div`
  height: 1px;
  margin: 7px 12px 3px;
  background: #191919;
`

const AssetOption = styled.button`
  width: 100%;
  min-height: 68px;
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 9px 12px;
  border: 0;
  border-radius: 12px;
  color: #a1a1a1;
  background: transparent;
  text-align: left;
  transition:
    color 130ms ease,
    background-color 130ms ease;

  &:hover {
    color: #ededed;
    background: rgb(255 255 255 / 4%);
  }

  &[data-selected='true'] {
    color: #ededed;
    background: #111;
  }
`

const AssetOptionIdentity = styled.span`
  min-width: 0;
  display: grid;
  gap: 5px;
`

const AssetOptionSymbol = styled.span`
  display: flex;
  align-items: center;
  gap: 7px;
  color: inherit;
  font-size: 14px;
  font-weight: 580;
`

const AssetOptionName = styled.span`
  overflow: hidden;
  color: #8a8a8a;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const AssetOptionBalance = styled.span`
  display: grid;
  justify-items: end;
  gap: 5px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
`

const AssetOptionFiat = styled.span`
  color: #8a8a8a;
  font-size: 11px;
`

const EmptyAssets = styled.div`
  min-height: 180px;
  display: grid;
  place-items: center;
  color: #8a8a8a;
  font-size: 13px;
`

type PickerSide = 'from' | 'to'
type HeaderPanel = 'history' | null

const sortLabels: Record<ProviderSort, string> = {
  recommended: 'Recommend',
  gas: 'Gas cost',
  duration: 'Swap Duration',
  received: 'Est. received'
}

const slippageOptions: Array<{
  label: string
  value: SwapSlippageSetting
}> = [
  { label: 'Auto', value: { mode: 'auto', basisPoints: 50 } },
  { label: '0.1%', value: { mode: 'custom', basisPoints: 10 } },
  { label: '0.5%', value: { mode: 'custom', basisPoints: 50 } },
  { label: '1.0%', value: { mode: 'custom', basisPoints: 100 } }
]

function slippageLabel(
  setting: SwapSlippageSetting,
  quote: SwapQuote | null
): string {
  if (setting.mode === 'auto') {
    if (!quote) return 'Auto'
    return `Auto (${formatBasisPoints(quote.autoSuggestedSlippageBasisPoints)})`
  }
  return `${(setting.basisPoints / 100).toFixed(
    setting.basisPoints % 100 === 0 ? 0 : 1
  )}%`
}

function formatBasisPoints(basisPoints: number): string {
  const percent = (basisPoints / 100).toFixed(4).replace(/\.?0+$/u, '')
  return `${percent}%`
}

function scaledDecimal(value: string | undefined, decimals = 18): bigint | null {
  if (!value || !Number.isInteger(decimals) || decimals < 0) return null
  const match = /^(\d+)(?:\.(\d*))?$/u.exec(value)
  if (!match) return null
  const fraction = (match[2] ?? '').slice(0, decimals).padEnd(decimals, '0')
  return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt(fraction || '0')
}

function expectedNetScore(
  quote: SwapQuote | undefined,
  outputPrice: number,
  nativePrice: number,
  outputDecimals = 18,
  nativeDecimals = 18
): bigint | null {
  return quote
    ? expectedNetFiatScore({
        amountOut: quote.amountOut,
        outputPrice,
        outputDecimals,
        networkFeeNative: quote.gas.networkFeeNative,
        nativePrice,
        nativeDecimals
      })
    : null
}

function expectedReceivedScore(
  quote: SwapQuote | undefined,
  outputPrice: number,
  outputDecimals = 18
): bigint | null {
  return quote
    ? expectedReceivedFiatScore({
        amountOut: quote.amountOut,
        outputPrice,
        outputDecimals
      })
    : null
}

function compareNullableBigInt(
  left: bigint | null,
  right: bigint | null,
  descending = false
): number {
  if (left === null && right === null) return 0
  if (left === null) return 1
  if (right === null) return -1
  if (left === right) return 0
  const comparison = left < right ? -1 : 1
  return descending ? -comparison : comparison
}

interface AssetPickerProps {
  side: PickerSide
  selected: SwapAssetOption
  assets: SwapAssetOption[]
  recentAssetIds: readonly string[]
  onChoose: (asset: SwapAssetOption) => void
  onClose: () => void
}

function AssetPicker({
  side,
  selected,
  assets,
  recentAssetIds,
  onChoose,
  onClose
}: AssetPickerProps): React.JSX.Element {
  const [search, setSearch] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const visibleAssets = useMemo(
    () => filterSwapAssets(assets, search),
    [assets, search]
  )
  const recentAssets = useMemo(() => {
    if (search.trim()) return []
    const byId = new Map(assets.map((asset) => [asset.id, asset]))
    return recentAssetIds.flatMap((assetId) => {
      const asset = byId.get(assetId as SwapAssetOption['id'])
      return asset ? [asset] : []
    })
  }, [assets, recentAssetIds, search])
  const defaultAssets = useMemo(() => {
    if (search.trim()) return visibleAssets
    const recent = new Set(recentAssets.map((asset) => asset.id))
    return visibleAssets.filter((asset) => !recent.has(asset.id))
  }, [recentAssets, search, visibleAssets])

  const renderAsset = (asset: SwapAssetOption): React.JSX.Element => (
    <AssetOption
      key={asset.id}
      type="button"
      data-selected={asset.id === selected.id}
      onClick={() => onChoose(asset)}
    >
      <AssetIcon
        assetId={asset.assetId}
        size={44}
        symbol={asset.symbol}
        accent={asset.networkColor}
        logoDataUrl={asset.logoDataUrl}
        brandIcon={asset.brandIcon}
      />
      <AssetOptionIdentity>
        <AssetOptionSymbol>
          {asset.symbol}
          <ChainBadge>{asset.networkTicker}</ChainBadge>
        </AssetOptionSymbol>
        <AssetOptionName>
          {asset.name} · {asset.networkName}
        </AssetOptionName>
      </AssetOptionIdentity>
      <AssetOptionBalance>
        <span>
          {formatTokenAmount(asset.balance, asset.symbol)} {asset.symbol}
        </span>
        <AssetOptionFiat>
          {formatCurrency(asset.balance * asset.price)}
        </AssetOptionFiat>
      </AssetOptionBalance>
    </AssetOption>
  )

  useEffect(() => {
    searchRef.current?.focus()

    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }

    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [onClose])

  return (
    <ModalBackdrop onPointerDown={onClose}>
      <AssetModal
        role="dialog"
        aria-modal="true"
        aria-labelledby={`asset-picker-title-${side}`}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <ModalHeader>
          <ModalTitle id={`asset-picker-title-${side}`}>
            Select Asset to Swap
          </ModalTitle>
          <CloseButton type="button" aria-label="Close asset picker" onClick={onClose}>
            <X size={19} strokeWidth={1.7} />
          </CloseButton>
        </ModalHeader>

        <SearchWrap>
          <Search size={18} strokeWidth={1.7} />
          <SearchInput
            ref={searchRef}
            type="search"
            value={search}
            placeholder="Search assets or networks"
            aria-label="Search assets or networks"
            onChange={(event) => setSearch(event.target.value)}
          />
        </SearchWrap>

        <AssetList>
          {recentAssets.length > 0 && (
            <>
              <AssetSectionLabel>Recent</AssetSectionLabel>
              {recentAssets.map(renderAsset)}
              <AssetSectionDivider />
              <AssetSectionLabel>All assets</AssetSectionLabel>
            </>
          )}
          {defaultAssets.map(renderAsset)}
          {visibleAssets.length === 0 && <EmptyAssets>No assets found</EmptyAssets>}
        </AssetList>
      </AssetModal>
    </ModalBackdrop>
  )
}

export function SwapPage({
  initialFromAssetOptionId,
  onTransactionFlowChange,
  onSwapExecution
}: {
  initialFromAssetOptionId?: SwapAssetOptionId
  onTransactionFlowChange: (active: boolean) => void
  onSwapExecution: (notice: SwapBalanceRefreshNotice) => void
}): React.JSX.Element {
  const dispatch = useAppDispatch()
  const { assets: walletAssets, runtimeStatus } = useAppSelector(
    (state) => state.wallet
  )
  const liveSwapAssets = useMemo(
    () => walletSwapAssets(walletAssets),
    [walletAssets]
  )
  const liveSwapAssetsRef = useRef(liveSwapAssets)
  liveSwapAssetsRef.current = liveSwapAssets
  const [fromAsset, setFromAsset] = useState(
    () =>
      liveSwapAssets.find(
        (asset) => asset.id === initialFromAssetOptionId
      ) ??
      liveSwapAssets.find((asset) => asset.id === 'usdt-ethereum') ??
      liveSwapAssets[0]
  )
  const [toAsset, setToAsset] = useState(
    () =>
      liveSwapAssets.find((asset) => asset.id === 'usdc-ethereum') ??
      liveSwapAssets[1]
  )
  const [amount, setAmount] = useState(DEFAULT_SWAP_AMOUNT)
  const [useMaximum, setUseMaximum] = useState(false)
  const [pickerSide, setPickerSide] = useState<PickerSide | null>(null)
  const [providersOpen, setProvidersOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [providerSort, setProviderSort] = useState<ProviderSort>('recommended')
  const [sortMenuOpen, setSortMenuOpen] = useState(false)
  const [selectedProviderId, setSelectedProviderId] =
    useState<SwapProviderId>('uniswap')
  const [headerPanel, setHeaderPanel] = useState<HeaderPanel>(null)
  const [manageProvidersOpen, setManageProvidersOpen] = useState(false)
  const [slippageMenuOpen, setSlippageMenuOpen] = useState(false)
  const [enabledProviderIds, setEnabledProviderIds] = useState<
    Set<SwapProviderId>
  >(
    () => new Set<SwapProviderId>(DEFAULT_ENABLED_SWAP_PROVIDER_IDS)
  )
  const [slippage, setSlippage] = useState<SwapSlippageSetting>({
    mode: 'auto',
    basisPoints: 50
  })
  const [capabilities, setCapabilities] = useState<SwapCapabilities | null>(null)
  const [settingsReady, setSettingsReady] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [quote, setQuote] = useState<SwapQuote | null>(null)
  const [providerQuotes, setProviderQuotes] = useState<
    Map<SwapProviderId, SwapQuote>
  >(() => new Map())
  const [providerQuoteErrors, setProviderQuoteErrors] = useState<
    Map<SwapProviderId, string>
  >(() => new Map())
  const [manualProviderSelection, setManualProviderSelection] = useState(false)
  const [quoteLoading, setQuoteLoading] = useState(false)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [quoteRefresh, setQuoteRefresh] = useState(0)
  const [swapHistory, setSwapHistory] = useState<SwapHistoryItem[]>([])
  const recentAssetIds = useMemo(
    () => recentSwapAssetOptionIds(swapHistory),
    [swapHistory]
  )
  const [actionBusy, setActionBusy] = useState<'unlock' | 'swap' | null>(null)
  const [actionMessage, setActionMessage] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [unlockOpen, setUnlockOpen] = useState(false)
  const [unlockPhrase, setUnlockPhrase] = useState('')
  const [longRouteConfirmation, setLongRouteConfirmation] =
    useState<SwapQuote | null>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const sortRef = useRef<HTMLDivElement>(null)
  const slippageRef = useRef<HTMLDivElement>(null)
  const quoteRequestId = useRef(0)
  const persistedFromAssetOptionId = useRef<SwapAssetOptionId | null>(null)
  const persistedToAssetOptionId = useRef<SwapAssetOptionId | null>(null)
  const pairSelectionRevision = useRef(initialFromAssetOptionId ? 1 : 0)

  useEffect(() => {
    onTransactionFlowChange(actionBusy !== null)
    return () => onTransactionFlowChange(false)
  }, [actionBusy, onTransactionFlowChange])

  const numericAmount = Number.parseFloat(amount) || 0
  const maximumInputAmount = maximumSwapInputAmount({
    balance: fromAsset.balance,
    assetDecimals: fromAsset.decimals,
    assetId: fromAsset.assetId,
    optionId: fromAsset.id,
    quote
  })
  const exceedsFundedMaximum =
    quote?.fromAssetOptionId === fromAsset.id &&
    (scaledDecimal(amount, fromAsset.decimals) ?? 0n) >
      (scaledDecimal(maximumInputAmount, fromAsset.decimals) ?? 0n)
  const amountError =
    numericAmount <= 0
      ? 'Enter an amount'
      : numericAmount > fromAsset.balance
        ? `Insufficient ${fromAsset.symbol} balance`
        : exceedsFundedMaximum
          ? 'Leave ' + quote!.gas.nativeSymbol + ' for the network fee · use Max'
          : null
  const pendingSwapIds = useMemo(
    () =>
      swapHistory
        .filter((item) => item.status === 'pending')
        .map((item) => item.id)
        .sort()
        .join('|'),
    [swapHistory]
  )
  const selectedProvider =
    swapProviders.find((provider) => provider.id === selectedProviderId) ??
    swapProviders[0]
  const availableProviders = useMemo(
    () => {
      if (!capabilities) return []
      const admitted =
        fromAsset.networkId === toAsset.networkId
          ? capabilities.supportedNetworkIds.includes(
              fromAsset.networkId as (typeof capabilities.supportedNetworkIds)[number]
            )
            ? capabilities.providersByNetwork?.[
                fromAsset.networkId as keyof NonNullable<
                  SwapCapabilities['providersByNetwork']
                >
              ] ?? []
            : []
          : [
              ...(capabilities.crossChainProvidersByPair?.[
                `${fromAsset.id}->${toAsset.id}`
              ] ?? []),
              ...(capabilities.crossChainProvidersByNetworkPair?.[
                `${fromAsset.networkId}->${toAsset.networkId}`
              ] ?? [])
            ]
      return swapProviders.filter((provider) =>
        [...new Set(admitted)].includes(provider.id)
      )
    },
    [capabilities, fromAsset.id, fromAsset.networkId, toAsset.id, toAsset.networkId]
  )
  const visibleProviders = useMemo(
    () => {
      const providers = availableProviders.filter((provider) =>
        enabledProviderIds.has(provider.id)
      )
      const nativePrice = (providerQuote: SwapQuote): number => {
        const nativeFeeAsset = swapNativeFeeAsset(
          providerQuote.gas.nativeSymbol, providerQuote.fromAssetOptionId
        )
        return (
          walletAssets.find((asset) => asset.id === nativeFeeAsset.assetId)
            ?.price ?? 0
        )
      }
      const gasCost = (providerId: SwapProviderId): bigint | null => {
        const providerQuote = providerQuotes.get(providerId)
        if (!providerQuote) return null
        const nativeFeeAsset = swapNativeFeeAsset(
          providerQuote.gas.nativeSymbol, providerQuote.fromAssetOptionId
        )
        return scaledDecimal(
          providerQuote.gas.networkFeeNative,
          nativeFeeAsset.decimals
        )
      }
      const duration = (providerId: SwapProviderId): number =>
        providerQuotes.get(providerId)?.estimatedDurationSeconds.maximum ??
        Number.POSITIVE_INFINITY
      const output = (providerId: SwapProviderId): bigint | null =>
        scaledDecimal(providerQuotes.get(providerId)?.amountOut)
      const netScore = (providerId: SwapProviderId): bigint | null => {
        const providerQuote = providerQuotes.get(providerId)
        if (!providerQuote) return null
        const nativeFeeAsset = swapNativeFeeAsset(
          providerQuote.gas.nativeSymbol, providerQuote.fromAssetOptionId
        )
        return expectedNetScore(
          providerQuote,
          toAsset.price,
          nativePrice(providerQuote),
          toAsset.decimals,
          nativeFeeAsset.decimals
        )
      }
      const receivedScore = (providerId: SwapProviderId): bigint | null =>
        expectedReceivedScore(
          providerQuotes.get(providerId),
          toAsset.price,
          toAsset.decimals
        )
      const successfulProviders = providers.filter((provider) =>
        providerQuotes.has(provider.id)
      )
      const canRecommend =
        !quoteLoading &&
        successfulProviders.length > 0 &&
        successfulProviders.every((provider) => {
          const providerQuote = providerQuotes.get(provider.id)
          return providerQuote !== undefined && !quoteNeedsRefresh(providerQuote.expiresAt)
        })
      return providers.sort((left, right) => {
        const leftQuoted = providerQuotes.has(left.id)
        const rightQuoted = providerQuotes.has(right.id)
        if (leftQuoted !== rightQuoted) return leftQuoted ? -1 : 1
        if (providerSort === 'gas') {
          return compareNullableBigInt(gasCost(left.id), gasCost(right.id))
        }
        if (providerSort === 'duration') {
          return duration(left.id) - duration(right.id)
        }
        if (providerSort === 'received') {
          return compareNullableBigInt(
            output(left.id),
            output(right.id),
            true
          )
        }
        const leftQuote = providerQuotes.get(left.id)
        const rightQuote = providerQuotes.get(right.id)
        return compareAvailableSwapRecommendations(
          leftQuote
            ? {
                estimatedDurationSeconds: leftQuote.estimatedDurationSeconds,
                netFiatScore: canRecommend ? netScore(left.id) : null,
                receivedFiatScore: receivedScore(left.id),
                receivedAtomic: output(left.id)
              }
            : null,
          rightQuote
            ? {
                estimatedDurationSeconds: rightQuote.estimatedDurationSeconds,
                netFiatScore: canRecommend ? netScore(right.id) : null,
                receivedFiatScore: receivedScore(right.id),
                receivedAtomic: output(right.id)
              }
            : null
        )
      })
    },
    [
      availableProviders,
      enabledProviderIds,
      providerQuotes,
      providerSort,
      quoteLoading,
      toAsset.decimals,
      toAsset.price,
      walletAssets
    ]
  )

  useEffect(() => {
    let active = true
    void Promise.all([
      window.arxWallet.getSwapSettings(),
      window.arxWallet.getSwapCapabilities()
    ])
      .then(([settings, nextCapabilities]) => {
        if (!active) return
        if (pairSelectionRevision.current === 0) {
          const currentAssets = liveSwapAssetsRef.current
          const nextFrom = hydrateSwapAssetSelection(
            currentAssets,
            settings.fromAssetOptionId,
            0
          )
          const nextTo = hydrateSwapAssetSelection(
            currentAssets,
            settings.toAssetOptionId,
            1
          )
          persistedFromAssetOptionId.current = nextFrom.pendingPersistedId
          persistedToAssetOptionId.current = nextTo.pendingPersistedId
          setFromAsset(nextFrom.asset)
          setToAsset(nextTo.asset)
        } else if (
          initialFromAssetOptionId &&
          pairSelectionRevision.current === 1
        ) {
          const currentAssets = liveSwapAssetsRef.current
          const nextTo = hydrateSwapAssetSelection(
            currentAssets,
            settings.toAssetOptionId,
            1
          )
          persistedFromAssetOptionId.current = null
          persistedToAssetOptionId.current = nextTo.pendingPersistedId
          setToAsset(
            nextTo.asset.id === initialFromAssetOptionId
              ? currentAssets.find(
                  (asset) => asset.id !== initialFromAssetOptionId
                ) ?? nextTo.asset
              : nextTo.asset
          )
        } else {
          // The user selected a pair while settings were loading. That newer
          // intent owns the UI and must not be overwritten by disk state.
          persistedFromAssetOptionId.current = null
          persistedToAssetOptionId.current = null
        }
        setSelectedProviderId(settings.selectedProviderId)
        setEnabledProviderIds(new Set(settings.enabledProviderIds))
        setProviderSort(settings.providerSort)
        setSlippage(settings.slippage)
        setProvidersOpen(settings.providersExpanded)
        setDetailsOpen(settings.quoteDetailsExpanded)
        setCapabilities(nextCapabilities)
        setSettingsReady(true)
      })
      .catch((error: unknown) => {
        if (!active) return
        setSettingsError(
          swapErrorMessage(error, 'Unable to load swap settings')
        )
        setSettingsReady(true)
      })
    void window.arxWallet
      .getSwapHistory()
      .then((history) => {
        if (active) setSwapHistory(history)
      })
      .catch((error: unknown) => {
        if (!active) return
        setSettingsError(
          swapErrorMessage(error, 'Unable to load swap history')
        )
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    setFromAsset(
      (current) => {
        const resolved = refreshSwapAssetSelection(
          liveSwapAssets,
          current.id,
          persistedFromAssetOptionId.current,
          0
        )
        persistedFromAssetOptionId.current = resolved.pendingPersistedId
        return resolved.asset
      }
    )
    setToAsset(
      (current) => {
        const resolved = refreshSwapAssetSelection(
          liveSwapAssets,
          current.id,
          persistedToAssetOptionId.current,
          1
        )
        persistedToAssetOptionId.current = resolved.pendingPersistedId
        return resolved.asset
      }
    )
  }, [liveSwapAssets])

  useEffect(() => {
    const requestId = ++quoteRequestId.current
    setQuote(null)
    setProviderQuotes(new Map())
    setProviderQuoteErrors(new Map())
    setQuoteError(null)

    if (
      !settingsReady ||
      !capabilities?.quoteRoutingConnected ||
      !runtimeStatus?.hasProfile
    ) {
      setQuoteLoading(false)
      return
    }
    const supportedPair = availableProviders.length > 0
    if (
      fromAsset.id === toAsset.id ||
      numericAmount <= 0 ||
      !supportedPair
    ) {
      setQuoteLoading(false)
      if (!supportedPair) {
        setQuoteError('No connected provider supports this asset pair.')
      }
      return
    }

    const quoteProviders = availableProviders.filter((provider) =>
      enabledProviderIds.has(provider.id)
    )
    if (quoteProviders.length === 0) {
      setQuoteLoading(false)
      setQuoteError('Enable at least one provider for this network.')
      return
    }

    setQuoteLoading(true)
    const timer = window.setTimeout(() => {
      const nextQuotes = new Map<SwapProviderId, SwapQuote>()
      const nextErrors = new Map<SwapProviderId, string>()
      const failures: string[] = []
      let settled = 0
      const finishOne = (): void => {
        if (quoteRequestId.current !== requestId) return
        settled += 1
        if (settled !== quoteProviders.length) return
        if (nextQuotes.size === 0) {
          setQuoteError(failures[0] ?? 'Every enabled provider rejected this pair')
        }
        setQuoteLoading(false)
      }
      quoteProviders.forEach((provider) => {
        void window.arxWallet
          .getSwapQuote({
            fromAssetOptionId: fromAsset.id,
            toAssetOptionId: toAsset.id,
            amount,
            slippage,
            providerId: provider.id
          })
          .then((providerQuote) => {
            if (quoteRequestId.current !== requestId) return
            nextQuotes.set(provider.id, providerQuote)
            setProviderQuotes(new Map(nextQuotes))
            setQuoteError(null)
          })
          .catch((error: unknown) => {
            if (quoteRequestId.current !== requestId) return
            const message = swapErrorMessage(error, 'Provider quote failed')
            failures.push(message)
            nextErrors.set(provider.id, message)
            setProviderQuoteErrors(new Map(nextErrors))
          })
          .finally(finishOne)
      })
    }, 420)

    return () => window.clearTimeout(timer)
  }, [
    amount,
    availableProviders,
    capabilities,
    enabledProviderIds,
    fromAsset.id,
    fromAsset.networkId,
    numericAmount,
    quoteRefresh,
    runtimeStatus?.hasProfile,
    settingsReady,
    slippage.basisPoints,
    slippage.mode,
    toAsset.id,
    toAsset.networkId
  ])

  useEffect(() => {
    const automaticProvider =
      providerSort === 'recommended' &&
      !manualProviderSelection &&
      !quoteLoading
        ? visibleProviders.find((provider) => providerQuotes.has(provider.id))
        : undefined
    const selectedQuote = providerQuotes.get(selectedProviderId)
    const targetProvider =
      automaticProvider ??
      (selectedQuote
        ? visibleProviders.find((provider) => provider.id === selectedProviderId)
        : undefined) ??
      visibleProviders.find((provider) => providerQuotes.has(provider.id))
    const targetQuote = targetProvider
      ? providerQuotes.get(targetProvider.id)
      : undefined
    if (!targetProvider || !targetQuote) {
      setQuote(null)
      return
    }
    setQuote(targetQuote)
    if (targetProvider.id !== selectedProviderId) {
      setSelectedProviderId(targetProvider.id)
    }
    if (settingsReady && targetProvider.id !== selectedProviderId) {
      void window.arxWallet.updateSwapSettings({
        selectedProviderId: targetProvider.id
      })
    }
  }, [
    manualProviderSelection,
    providerQuotes,
    providerSort,
    quoteLoading,
    selectedProviderId,
    settingsReady,
    visibleProviders
  ])

  useEffect(() => {
    setManualProviderSelection(false)
    setLongRouteConfirmation(null)
  }, [fromAsset.id, toAsset.id])

  useEffect(() => {
    if (useMaximum && quote && actionBusy === null && amount !== maximumInputAmount) {
      setAmount(maximumInputAmount)
    }
  }, [useMaximum, quote, actionBusy, amount, maximumInputAmount])

  useEffect(() => {
    if (!quote || actionBusy === 'swap' || longRouteConfirmation) return

    const timer = window.setTimeout(() => {
      setQuoteRefresh((value) => value + 1)
    }, getQuoteRefreshDelay(quote.expiresAt))

    return () => window.clearTimeout(timer)
  }, [actionBusy, longRouteConfirmation, quote])

  useEffect(() => {
    if (!pendingSwapIds) return
    const watchedIds = new Set(pendingSwapIds.split('|'))
    let active = true
    let polling = false
    const poll = (): void => {
      if (polling) return
      polling = true
      void window.arxWallet
        .getSwapHistory()
        .then((history) => {
          if (!active) return
          const terminal = history.filter(
            (item) => watchedIds.has(item.id) && item.status !== 'pending'
          )
          if (terminal.length === 0) {
            setSwapHistory(history)
            return
          }

          const presentation = terminalSwapPresentation(
            terminal,
            liveSwapAssets
          )
          setActionMessage(presentation.message)
          setActionError(presentation.error)
          setQuoteError(null)

          setSwapHistory(history)
          setQuoteRefresh((value) => value + 1)
        })
        .catch(() => undefined)
        .finally(() => {
          polling = false
        })
    }
    poll()
    const timer = window.setInterval(poll, 12_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [liveSwapAssets, pendingSwapIds])

  const persistSettings = (patch: Partial<SwapLocalSettings>): void => {
    if (!settingsReady) return
    void window.arxWallet.updateSwapSettings(patch).catch((error: unknown) => {
      setSettingsError(
        swapErrorMessage(error, 'Unable to save swap settings')
      )
    })
  }

  useEffect(() => {
    if (
      !headerPanel &&
      !sortMenuOpen &&
      !slippageMenuOpen
    ) {
      return
    }

    const closeOnOutsidePointer = (event: PointerEvent): void => {
      const target = event.target as Node
      if (
        headerPanel &&
        !toolbarRef.current?.contains(target)
      ) {
        setHeaderPanel(null)
      }
      if (sortMenuOpen && !sortRef.current?.contains(target)) {
        setSortMenuOpen(false)
      }
      if (slippageMenuOpen && !slippageRef.current?.contains(target)) {
        setSlippageMenuOpen(false)
      }
    }

    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setHeaderPanel(null)
      setSortMenuOpen(false)
      setSlippageMenuOpen(false)
    }

    window.addEventListener('pointerdown', closeOnOutsidePointer)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePointer)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [headerPanel, slippageMenuOpen, sortMenuOpen])

  useEffect(() => {
    if (!settingsReady) return
    if (
      availableProviders.length > 0 &&
      !availableProviders.some((provider) =>
        enabledProviderIds.has(provider.id)
      )
    ) {
      const next = new Set(enabledProviderIds)
      availableProviders.forEach((provider) => next.add(provider.id))
      const selectedProviderId = availableProviders[0].id
      setEnabledProviderIds(next)
      setSelectedProviderId(selectedProviderId)
      setManualProviderSelection(false)
      persistSettings({
        enabledProviderIds: [...next],
        selectedProviderId
      })
      return
    }
    if (enabledProviderIds.has(selectedProviderId)) return

    const fallbackProvider = availableProviders.find((provider) =>
      enabledProviderIds.has(provider.id)
    )
    if (fallbackProvider) {
      setSelectedProviderId(fallbackProvider.id)
      setManualProviderSelection(false)
      persistSettings({ selectedProviderId: fallbackProvider.id })
    }
  }, [
    availableProviders,
    enabledProviderIds,
    selectedProviderId,
    settingsReady
  ])

  useEffect(() => {
    if (!manageProvidersOpen) return

    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setManageProvidersOpen(false)
    }

    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [manageProvidersOpen])

  const setFraction = (fraction: number): void => {
    setUseMaximum(fraction === 1)
    if (fraction === 1) {
      setAmount(maximumInputAmount)
      return
    }
    setAmount(
      roundedSwapFractionAmount({
        balance: fromAsset.balance,
        fraction,
        assetDecimals: fromAsset.decimals
      })
    )
  }

  const reverseAssets = (): void => {
    setUseMaximum(false)
    pairSelectionRevision.current += 1
    persistedFromAssetOptionId.current = null
    persistedToAssetOptionId.current = null
    setFromAsset(toAsset)
    setToAsset(fromAsset)
    persistSettings({
      fromAssetOptionId: toAsset.id,
      toAssetOptionId: fromAsset.id
    })
  }

  const chooseAsset = (asset: SwapAssetOption): void => {
    setUseMaximum(false)
    pairSelectionRevision.current += 1
    if (pickerSide === 'from') {
      persistedFromAssetOptionId.current = null
      setFromAsset(asset)
      persistSettings({ fromAssetOptionId: asset.id })
    } else if (pickerSide === 'to') {
      persistedToAssetOptionId.current = null
      setToAsset(asset)
      persistSettings({ toAssetOptionId: asset.id })
    }
    setPickerSide(null)
  }

  const handleAmountChange = (value: string): void => {
    const normalized = value.replace(',', '.')
    const pattern = new RegExp(`^\\d*(?:\\.\\d{0,${fromAsset.decimals}})?$`, 'u')
    if (pattern.test(normalized)) {
      setUseMaximum(false)
      setAmount(normalized)
    }
  }

  const toggleProvider = (providerId: SwapProviderId): void => {
    setEnabledProviderIds((current) => {
      const next = new Set(current)
      if (next.has(providerId)) {
        if (next.size === 1) return current
        next.delete(providerId)
      } else {
        next.add(providerId)
      }
      persistSettings({ enabledProviderIds: [...next] })
      return next
    })
  }

  const toggleProvidersOpen = (): void => {
    const next = !providersOpen
    setProvidersOpen(next)
    setSortMenuOpen(false)
    persistSettings({ providersExpanded: next })
  }

  const toggleDetailsOpen = (): void => {
    const next = !detailsOpen
    setDetailsOpen(next)
    persistSettings({ quoteDetailsExpanded: next })
  }

  const chooseProviderSort = (sort: ProviderSort): void => {
    setProviderSort(sort)
    if (sort === 'recommended') setManualProviderSelection(false)
    setSortMenuOpen(false)
    persistSettings({ providerSort: sort })
  }

  const chooseProvider = (providerId: SwapProviderId): void => {
    setManualProviderSelection(true)
    setSelectedProviderId(providerId)
    persistSettings({ selectedProviderId: providerId })
  }

  const chooseSlippage = (next: SwapSlippageSetting): void => {
    setSlippage(next)
    setSlippageMenuOpen(false)
    persistSettings({ slippage: next })
  }

  const refreshSwapHistory = async (): Promise<void> => {
    const history = await window.arxWallet.getSwapHistory()
    setSwapHistory(history)
  }

  const requestCurrentQuote = async (): Promise<SwapQuote> => {
    const requestId = ++quoteRequestId.current
    setQuoteLoading(true)
    setQuoteError(null)
    try {
      const nextQuote = await window.arxWallet.getSwapQuote({
        fromAssetOptionId: fromAsset.id,
        toAssetOptionId: toAsset.id,
        amount,
        slippage,
        providerId: selectedProviderId
      })
      if (quoteRequestId.current === requestId) {
        setQuote(nextQuote)
        setQuoteError(null)
        setActionError((current) =>
          current && isExpiredQuoteError(new Error(current)) ? null : current
        )
      }
      return nextQuote
    } catch (error) {
      if (quoteRequestId.current === requestId) {
        setQuoteError(
          swapErrorMessage(error, 'Unable to quote this route')
        )
      }
      throw error
    } finally {
      if (quoteRequestId.current === requestId) setQuoteLoading(false)
    }
  }

  const unlockWallet = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setActionBusy('unlock')
    setActionError(null)
    try {
      const result = await window.arxWallet.unlockWallet(
        runtimeStatus?.storageMode === 'password'
          ? { method: 'password', password: unlockPhrase }
          : runtimeStatus?.storageMode === 'device'
            ? { method: 'device' }
            : { method: 'recovery', recoveryPhrase: unlockPhrase }
      )
      dispatch(setRuntimeStatus(result.status))
      setUnlockPhrase('')
      setUnlockOpen(false)
      setActionMessage('Wallet unlocked for this session.')
    } catch (error) {
      setActionError(
        swapErrorMessage(error, 'Unable to unlock this wallet')
      )
    } finally {
      setActionBusy(null)
    }
  }

  const runPrimaryAction = async (
    confirmedQuoteId?: string
  ): Promise<void> => {
    setActionError(null)
    setActionMessage(null)
    if (!runtimeStatus?.unlocked) {
      setUnlockOpen(true)
      return
    }
    const profileId = runtimeStatus.profile?.id
    if (!profileId) {
      setActionError('The active wallet profile is unavailable')
      return
    }
    if (amountError) return
    try {
      let executableQuote =
        confirmedQuoteId && longRouteConfirmation?.id === confirmedQuoteId
          ? longRouteConfirmation
          : quote
      if (
        !executableQuote ||
        quoteNeedsRefresh(executableQuote.expiresAt)
      ) {
        executableQuote = await requestCurrentQuote()
      }
      if (
        isLongSwapRouteDuration(executableQuote.estimatedDurationSeconds) &&
        executableQuote.id !== confirmedQuoteId
      ) {
        setLongRouteConfirmation(executableQuote)
        return
      }

      setLongRouteConfirmation(null)
      setActionBusy('swap')
      let result
      try {
        result = await window.arxWallet.executeSwap(executableQuote.id)
      } catch (error) {
        if (!isExpiredQuoteError(error)) throw error
        executableQuote = await requestCurrentQuote()
        if (
          isLongSwapRouteDuration(executableQuote.estimatedDurationSeconds) &&
          executableQuote.id !== confirmedQuoteId
        ) {
          setLongRouteConfirmation(executableQuote)
          return
        }
        result = await window.arxWallet.executeSwap(executableQuote.id)
      }
      setActionMessage(
        result.status === 'confirmed'
          ? `Swap confirmed: ${result.txHash.slice(0, 12)}…`
          : `Source submitted: ${result.txHash.slice(0, 12)}… Settlement will update automatically.`
      )
      onSwapExecution({
        profileId,
        txHash: result.txHash,
        status: result.status,
        targets: resolveSwapBalanceTargets(
          liveSwapAssetsRef.current,
          executableQuote.fromAssetOptionId,
          executableQuote.toAssetOptionId
        )
      })
      await refreshSwapHistory().catch(() => undefined)
      setQuoteRefresh((value) => value + 1)
    } catch (error) {
      setActionError(
        swapErrorMessage(error, 'Swap transaction failed')
      )
      setQuoteRefresh((value) => value + 1)
    } finally {
      setActionBusy(null)
    }
  }

  const copyTransactionHash = async (txHash: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(txHash)
      setActionMessage('Transaction hash copied.')
    } catch {
      setActionError('Clipboard access failed.')
    }
  }

  const nativeAssetPrice = quote
    ? (walletAssets.find(
        (asset) =>
          asset.id === swapNativeFeeAsset(quote.gas.nativeSymbol, quote.fromAssetOptionId).assetId
      )?.price ?? 0)
    : 0
  const totalNetworkFeeNative = quote?.gas.networkFeeNative
  const totalNetworkFeeFiat = totalNetworkFeeNative
    ? Number.parseFloat(totalNetworkFeeNative) * nativeAssetPrice
    : null
  const totalNetworkFeeFiatLabel =
    totalNetworkFeeFiat === null
      ? 'Gas pending'
      : formatFeeCurrency(totalNetworkFeeFiat)
  const totalNetworkFeeLabel =
    quote && totalNetworkFeeNative
      ? `${formatDecimalCeiling(totalNetworkFeeNative)} ${quote.gas.nativeSymbol} (${totalNetworkFeeFiatLabel})`
      : 'Waiting for RPC estimate'
  const parentChainFeeNative = quote?.gas.parentChainFeeNative
  const parentChainFeeFiat = parentChainFeeNative
    ? Number.parseFloat(parentChainFeeNative) * nativeAssetPrice
    : null
  const parentChainFeeLabel =
    quote && parentChainFeeNative && parentChainFeeFiat !== null
      ? `${formatDecimalCeiling(parentChainFeeNative)} ${quote.gas.nativeSymbol} (${formatFeeCurrency(parentChainFeeFiat)})`
      : 'Unavailable'
  const operatorFeeNative = quote?.gas.operatorFeeNative
  const operatorFeeFiat = operatorFeeNative
    ? Number.parseFloat(operatorFeeNative) * nativeAssetPrice
    : null
  const operatorFeeLabel =
    quote && operatorFeeNative && operatorFeeFiat !== null
      ? `${formatDecimalCeiling(operatorFeeNative)} ${quote.gas.nativeSymbol} (${formatFeeCurrency(operatorFeeFiat)})`
      : 'Unavailable'
  const routeAccountRentNative = quote?.gas.routeAccountRentNative
  const routeAccountRentFiat = routeAccountRentNative
    ? Number.parseFloat(routeAccountRentNative) * nativeAssetPrice
    : null
  const routeAccountRentValueLabel =
    quote && routeAccountRentNative && routeAccountRentFiat !== null
      ? `${formatDecimalCeiling(routeAccountRentNative)} ${quote.gas.nativeSymbol} (${formatFeeCurrency(routeAccountRentFiat)})`
      : 'Unavailable'
  const estimatedDurationLabel = quote
    ? swapDurationLabel(quote.estimatedDurationSeconds)
    : 'Unavailable'
  const priceImpactLabel =
    quote?.priceImpactBasisPoints === undefined
      ? 'Unavailable'
      : formatBasisPoints(quote.priceImpactBasisPoints)
  const unsupportedPair = availableProviders.length === 0
  const recommendationCandidates = visibleProviders.filter(
    (provider) =>
      enabledProviderIds.has(provider.id) && providerQuotes.has(provider.id)
  )
  const recommendationScores = recommendationCandidates.map((provider) => {
    const providerQuote = providerQuotes.get(provider.id)!
    const nativeFeeAsset = swapNativeFeeAsset(
      providerQuote.gas.nativeSymbol, providerQuote.fromAssetOptionId
    )
    const providerNativePrice =
      walletAssets.find((asset) => asset.id === nativeFeeAsset.assetId)?.price ??
      0
    return {
      provider,
      quote: providerQuote,
      score: expectedNetScore(
        providerQuote,
        toAsset.price,
        providerNativePrice,
        toAsset.decimals,
        nativeFeeAsset.decimals
      ),
      receivedFiatScore: expectedReceivedScore(
        providerQuote,
        toAsset.price,
        toAsset.decimals
      ),
      receivedAtomic: scaledDecimal(providerQuote.amountOut, toAsset.decimals)
    }
  })
  const recommendedProviderId =
    recommendationCandidates.length > 0 &&
    !quoteLoading &&
    recommendationCandidates.every(
      (provider) => !quoteNeedsRefresh(providerQuotes.get(provider.id)!.expiresAt)
    ) &&
    recommendationScores.every((candidate) => candidate.receivedAtomic !== null)
      ? recommendationScores.reduce((best, candidate) =>
          compareSwapRecommendations(
            {
              estimatedDurationSeconds:
                candidate.quote.estimatedDurationSeconds,
              netFiatScore: candidate.score,
              receivedFiatScore: candidate.receivedFiatScore,
              receivedAtomic: candidate.receivedAtomic
            },
            {
              estimatedDurationSeconds: best.quote.estimatedDurationSeconds,
              netFiatScore: best.score,
              receivedFiatScore: best.receivedFiatScore,
              receivedAtomic: best.receivedAtomic
            }
          ) < 0
            ? candidate
            : best
        ).provider.id
      : undefined
  const primaryDisabled =
    actionBusy !== null ||
    !settingsReady ||
    !runtimeStatus?.hasProfile ||
    fromAsset.id === toAsset.id ||
    (runtimeStatus.unlocked &&
      (Boolean(amountError) || unsupportedPair || (quoteLoading && !quote)))
  const primaryLabel = actionBusy
    ? actionBusy === 'unlock'
      ? 'Unlocking…'
      : quote?.gas.approvalRequired
        ? 'Authorizing and swapping…'
        : `Swapping on ${selectedProvider.name}…`
    : !runtimeStatus?.unlocked
      ? 'Unlock wallet to swap'
      : amountError
        ? amountError
        : unsupportedPair
          ? 'Select a supported asset route'
          : quoteLoading && !quote
            ? 'Finding the best route…'
            : !quote
              ? 'Refresh quote'
              : `Swap ${fromAsset.symbol} to ${toAsset.symbol}`
  const statusText =
    actionError ??
    actionMessage ??
    (quoteError ??
      (quote
        ? `Quote at ${fromAsset.networkName} ${quote.executionKind === 'cross-chain' || quote.networkId === 'solana' ? 'slot' : 'block'} ${quote.blockNumber.toLocaleString()} · rate valid until ${new Date(quote.expiresAt).toLocaleTimeString()}`
        : null))
  const statusIsError = Boolean(actionError || (!actionMessage && quoteError))
  const statusIsSuccess =
    !statusIsError &&
    Boolean(
      actionMessage?.startsWith('Swap completed') ||
        actionMessage?.endsWith('swaps completed.')
    )

  const fromNetworkStyle = {
    '--network-color': fromAsset.networkColor
  } as CSSProperties
  const toNetworkStyle = {
    '--network-color': toAsset.networkColor
  } as CSSProperties
  const selectedProviderStyle = {
    '--provider-color': selectedProvider.markColor
  } as CSSProperties

  return (
    <Page>
      <PageInner>
        <SwapColumns>
          <SwapCard>
            <SwapHeader>
              <Heading>
                <Title>Swap &amp; Bridge</Title>
              </Heading>
              <HeaderActions ref={toolbarRef}>
                <IconButton
                  type="button"
                  aria-label="Swap history"
                  aria-expanded={headerPanel === 'history'}
                  onClick={() =>
                    setHeaderPanel((current) =>
                      current === 'history' ? null : 'history'
                    )
                  }
                >
                  <History size={18} strokeWidth={1.7} />
                </IconButton>

                {headerPanel === 'history' && (
                  <HeaderPopover>
                    <PopoverTitle>Recent swaps</PopoverTitle>
                    {swapHistory.length === 0 ? (
                      <HistoryItem>
                        <HistoryIcon>
                          <ArrowLeftRight size={15} strokeWidth={1.7} />
                        </HistoryIcon>
                        <HistoryIdentity>
                          <span>No swap history</span>
                          <HistoryMeta>
                            Confirmed protocol swaps will appear here.
                          </HistoryMeta>
                        </HistoryIdentity>
                        <HistoryAmount>—</HistoryAmount>
                      </HistoryItem>
                    ) : (
                      swapHistory.slice(0, 4).map((item) => {
                        const source = liveSwapAssets.find(
                          (asset) => asset.id === item.fromAssetOptionId
                        )
                        const destination = liveSwapAssets.find(
                          (asset) => asset.id === item.toAssetOptionId
                        )
                        return (
                          <HistoryItem key={item.id}>
                            <HistoryIcon>
                              <ArrowLeftRight size={15} strokeWidth={1.7} />
                            </HistoryIcon>
                            <HistoryIdentity>
                              <span>
                                {source?.symbol} → {destination?.symbol}
                              </span>
                              <HistoryMeta>
                                {item.status === 'pending'
                                  ? 'Pending settlement'
                                  : item.status === 'refunded'
                                    ? 'Refunded'
                                    : item.status === 'failed'
                                      ? 'Failed'
                                      : `Completed · ${new Date(item.timestamp).toLocaleString()}`}
                              </HistoryMeta>
                            </HistoryIdentity>
                            <HistoryAmount>
                              <TransactionHashButton
                                type="button"
                                title={item.txHash}
                                onClick={() =>
                                  void copyTransactionHash(item.txHash)
                                }
                              >
                                {item.amountOut
                                  ? `${item.amountOut} ${destination?.symbol ?? ''}`
                                  : 'Amount unavailable'}
                              </TransactionHashButton>
                            </HistoryAmount>
                          </HistoryItem>
                        )
                      })
                    )}
                  </HeaderPopover>
                )}
              </HeaderActions>
            </SwapHeader>

            <Form>
              <AssetCard>
                <CardLabelRow>
                  <CardLabel>From</CardLabel>
                  <NetworkLabel style={fromNetworkStyle}>
                    <NetworkDot />
                    {fromAsset.networkName}
                  </NetworkLabel>
                </CardLabelRow>
                <CardMain>
                  <AmountBlock>
                    <AmountInput
                      value={amount}
                      inputMode="decimal"
                      aria-label={`Amount of ${fromAsset.symbol} to swap`}
                      placeholder="0"
                      onChange={(event) => handleAmountChange(event.target.value)}
                    />
                    <FiatAmount>
                      {formatCurrency(numericAmount * fromAsset.price)}
                    </FiatAmount>
                  </AmountBlock>
                  <TokenSelector
                    type="button"
                    aria-label={`Choose source asset, currently ${fromAsset.symbol} on ${fromAsset.networkName}`}
                    onClick={() => setPickerSide('from')}
                  >
                    <AssetIcon
                      assetId={fromAsset.assetId}
                      size={36}
                      symbol={fromAsset.symbol}
                      accent={fromAsset.networkColor}
                      logoDataUrl={fromAsset.logoDataUrl}
                      brandIcon={fromAsset.brandIcon}
                    />
                    <TokenIdentity>
                      <TokenSymbol>{fromAsset.symbol}</TokenSymbol>
                    </TokenIdentity>
                    <ChevronDown size={15} strokeWidth={1.7} />
                  </TokenSelector>
                </CardMain>
                <CardFooter>
                  <Percentages aria-label="Set source amount">
                    {[0.25, 0.5, 1].map((fraction) => (
                      <PercentageButton
                        key={fraction}
                        type="button"
                        onClick={() => setFraction(fraction)}
                      >
                        {fraction * 100}%
                      </PercentageButton>
                    ))}
                  </Percentages>
                  <Balance>
                    Balance {formatTokenAmount(fromAsset.balance, fromAsset.symbol)}
                    <MaxButton type="button" onClick={() => setFraction(1)}>
                      Max
                    </MaxButton>
                  </Balance>
                </CardFooter>
              </AssetCard>

              <ReverseButton
                type="button"
                aria-label="Reverse source and destination assets"
                onClick={reverseAssets}
              >
                <ArrowDown size={18} strokeWidth={1.8} />
              </ReverseButton>

              <AssetCard>
                <CardLabelRow>
                  <CardLabel>To</CardLabel>
                  <NetworkLabel style={toNetworkStyle}>
                    <NetworkDot />
                    {toAsset.networkName}
                  </NetworkLabel>
                </CardLabelRow>
                <CardMain>
                  <AmountBlock>
                    <OutputAmount
                      aria-label={`Estimated ${toAsset.symbol} received`}
                    >
                      {quote
                        ? formatTokenAmount(
                            Number.parseFloat(quote.amountOut),
                            toAsset.symbol
                          )
                        : quoteLoading
                          ? '…'
                          : '—'}
                    </OutputAmount>
                    <FiatAmount>
                      {quote
                        ? formatCurrency(
                            Number.parseFloat(quote.amountOut) * toAsset.price
                          )
                        : quoteError ?? 'Waiting for amount'}
                    </FiatAmount>
                  </AmountBlock>
                  <TokenSelector
                    type="button"
                    aria-label={`Choose destination asset, currently ${toAsset.symbol} on ${toAsset.networkName}`}
                    onClick={() => setPickerSide('to')}
                  >
                    <AssetIcon
                      assetId={toAsset.assetId}
                      size={36}
                      symbol={toAsset.symbol}
                      accent={toAsset.networkColor}
                      logoDataUrl={toAsset.logoDataUrl}
                      brandIcon={toAsset.brandIcon}
                    />
                    <TokenIdentity>
                      <TokenSymbol>{toAsset.symbol}</TokenSymbol>
                    </TokenIdentity>
                    <ChevronDown size={15} strokeWidth={1.7} />
                  </TokenSelector>
                </CardMain>
                <CardFooter>
                  <span />
                  <Balance>
                    Balance {formatTokenAmount(toAsset.balance, toAsset.symbol)}
                  </Balance>
                </CardFooter>
              </AssetCard>
            </Form>

            <QuoteButton
              type="button"
              disabled={primaryDisabled}
              data-refreshing={quoteLoading || actionBusy !== null}
              title={statusText ?? settingsError ?? capabilities?.reason}
              onClick={() => void runPrimaryAction()}
            >
              <QuoteButtonContent>
                {(quoteLoading || actionBusy !== null) && (
                  <RefreshCw size={15} strokeWidth={1.8} />
                )}
                {!settingsReady ? 'Loading swap engine…' : primaryLabel}
              </QuoteButtonContent>
            </QuoteButton>
            {statusText && (
              <SwapStatus
                data-error={statusIsError}
                data-success={statusIsSuccess}
              >
                {statusText}
              </SwapStatus>
            )}

            <RateSection>
              <RateTrigger
                type="button"
                aria-label="Quote details"
                aria-expanded={detailsOpen}
                onClick={toggleDetailsOpen}
              >
                <RateSummary>
                  <RefreshCw size={15} strokeWidth={1.7} />
                  {quote
                    ? `1 ${fromAsset.symbol} ≈ ${formatTokenAmount(
                        Number.parseFloat(quote.rate),
                        toAsset.symbol
                      )} ${toAsset.symbol}`
                    : quoteLoading
                      ? 'Refreshing route'
                      : 'Route unavailable'}
                </RateSummary>
                <RateTriggerRight data-open={detailsOpen}>
                  {!detailsOpen && (
                    <>
                      {selectedProviderId === recommendedProviderId && (
                        <RecommendedBadge>Best</RecommendedBadge>
                      )}
                      <RateProviderMark style={selectedProviderStyle}>
                        {selectedProvider.artwork ? (
                          <ProviderArtwork
                            src={selectedProvider.artwork}
                            alt=""
                            aria-hidden="true"
                            draggable={false}
                          />
                        ) : (
                          selectedProvider.mark
                        )}
                      </RateProviderMark>
                    </>
                  )}
                  <ChevronDown size={16} strokeWidth={1.8} />
                </RateTriggerRight>
              </RateTrigger>

              <DetailsAccordion data-open={detailsOpen}>
                <DetailsClip>
                  <DetailsBody>
                    <DetailRow>
                      <DetailLabel>
                        Est. gas cost
                      </DetailLabel>
                      <DetailValue>{totalNetworkFeeLabel}</DetailValue>
                    </DetailRow>
                    {quote?.gas.parentChainFeeNative && (
                      <DetailRow>
                        <DetailLabel>Parent-chain data fee</DetailLabel>
                        <DetailValue>{parentChainFeeLabel}</DetailValue>
                      </DetailRow>
                    )}
                    {quote?.gas.operatorFeeNative && (
                      <DetailRow>
                        <DetailLabel>OP operator fee</DetailLabel>
                        <DetailValue>{operatorFeeLabel}</DetailValue>
                      </DetailRow>
                    )}
                    {quote?.gas.feeWarning && (
                      <DetailRow>
                        <DetailLabel>Fee coverage</DetailLabel>
                        <DetailValue>
                          <Info
                            size={16}
                            strokeWidth={1.8}
                            color="#d8a95b"
                          />
                          {quote.gas.feeWarning}
                        </DetailValue>
                      </DetailRow>
                    )}
                    {quote?.routeWarning && (
                      <DetailRow>
                        <DetailLabel>Route warning</DetailLabel>
                        <DetailValue>
                          <Info size={16} strokeWidth={1.8} color="#d8a95b" />
                          {quote.routeWarning}
                        </DetailValue>
                      </DetailRow>
                    )}
                    {routeAccountRentNative && (
                      <DetailRow>
                        <DetailLabel>
                          {routeAccountRentLabel(
                            quote?.crossChainRoute?.protocol
                          )}
                        </DetailLabel>
                        <DetailValue>{routeAccountRentValueLabel}</DetailValue>
                      </DetailRow>
                    )}
                    <DetailRow>
                      <DetailLabel>Est. swap duration</DetailLabel>
                      <DetailValue>{estimatedDurationLabel}</DetailValue>
                    </DetailRow>
                    {quote?.crossChainRoute && (
                      <DetailRow>
                        <DetailLabel>Route</DetailLabel>
                        <DetailValue>
                          {quote.crossChainRoute.label} ·{' '}
                          {destinationAssetFormLabel(
                            quote.crossChainRoute.destinationAssetForm
                          )}
                        </DetailValue>
                      </DetailRow>
                    )}
                    <DetailRow>
                      <DetailLabel>Minimum received</DetailLabel>
                      <DetailValue>
                        {quote
                          ? `${quote.amountOutMinimum} ${toAsset.symbol}`
                          : 'Unavailable'}
                      </DetailValue>
                    </DetailRow>
                    <DetailRow>
                      <DetailLabel>Est. price impact</DetailLabel>
                      <DetailValue>{priceImpactLabel}</DetailValue>
                    </DetailRow>
                    {quote?.executionProtection && (
                      <DetailRow>
                        <DetailLabel>Broadcast protection</DetailLabel>
                        <DetailValue>
                          {quote.executionProtection.failClosed ? (
                            <ShieldCheck
                              size={16}
                              strokeWidth={1.8}
                              color="#38d996"
                            />
                          ) : (
                            <Info
                              size={16}
                              strokeWidth={1.8}
                              color="#d8a95b"
                            />
                          )}
                          {quote.executionProtection.label}
                        </DetailValue>
                      </DetailRow>
                    )}
                    {quote?.freshnessProtection && (
                      <DetailRow>
                        <DetailLabel>Quote freshness</DetailLabel>
                        <DetailValue>
                          {quote.freshnessProtection.label}
                        </DetailValue>
                      </DetailRow>
                    )}
                    <SlippageControl ref={slippageRef}>
                      <DetailActionRow
                        type="button"
                        aria-label="Slippage setting"
                        aria-expanded={slippageMenuOpen}
                        onClick={() => setSlippageMenuOpen((open) => !open)}
                      >
                        <DetailLabel>
                          Slippage
                          <Info size={13} strokeWidth={1.7} />
                        </DetailLabel>
                        <DetailValue>
                          <ShieldCheck
                            size={16}
                            strokeWidth={1.8}
                            color="#38d996"
                          />
                          {slippageLabel(slippage, quote)}
                          <ChevronRight size={15} strokeWidth={1.7} />
                        </DetailValue>
                      </DetailActionRow>
                      {slippageMenuOpen && (
                        <SlippageMenu>
                          {slippageOptions.map((option) => (
                            <SlippageOption
                              key={option.label}
                              type="button"
                              data-selected={
                                slippage.mode === option.value.mode &&
                                (option.value.mode === 'auto' ||
                                  slippage.basisPoints === option.value.basisPoints)
                              }
                              onClick={() => chooseSlippage(option.value)}
                            >
                              {option.label}
                              {slippage.mode === option.value.mode &&
                                (option.value.mode === 'auto' ||
                                  slippage.basisPoints ===
                                    option.value.basisPoints) && (
                                <Check size={15} strokeWidth={1.8} />
                              )}
                            </SlippageOption>
                          ))}
                        </SlippageMenu>
                      )}
                    </SlippageControl>
                  </DetailsBody>
                </DetailsClip>
              </DetailsAccordion>
            </RateSection>
          </SwapCard>

          <ProviderCard>
            <ProviderRailHeader
              data-open={providersOpen}
              onClick={(event) => {
                if (
                  (event.target as HTMLElement).closest(
                    'button[aria-label="Manage providers"]'
                  )
                ) {
                  return
                }

                toggleProvidersOpen()
              }}
            >
              <ProviderRailTitleButton
                type="button"
                aria-label="Toggle provider list"
                aria-expanded={providersOpen}
              >
                <ProviderRailTitle>Provider</ProviderRailTitle>
              </ProviderRailTitleButton>
              <ProviderManageButton
                type="button"
                aria-label="Manage providers"
                onClick={() => setManageProvidersOpen(true)}
              >
                <Settings2 size={16} strokeWidth={1.7} />
              </ProviderManageButton>
              <ProviderRailSpacer aria-hidden="true" />
              <ProviderRailTrigger
                type="button"
                aria-label="Provider list"
                aria-expanded={providersOpen}
              >
                <ProviderTriggerValue data-open={providersOpen}>
                  {!providersOpen && (
                    <RecommendedBadge>
                      {selectedProviderId === recommendedProviderId
                        ? 'Recommended'
                        : selectedProvider.name}
                    </RecommendedBadge>
                  )}
                  <ChevronDown size={16} strokeWidth={1.8} />
                </ProviderTriggerValue>
              </ProviderRailTrigger>
            </ProviderRailHeader>

            <ProviderAccordion data-open={providersOpen}>
              <ProviderClip>
                <ProviderPanel>
                  <ProviderPanelHeader>
                    <SortWrap ref={sortRef}>
                      <SortButton
                        type="button"
                        aria-expanded={sortMenuOpen}
                        onClick={() => setSortMenuOpen((open) => !open)}
                      >
                        {sortLabels[providerSort]}
                        <ChevronDown size={14} strokeWidth={1.7} />
                      </SortButton>
                      {sortMenuOpen && (
                        <SortMenu>
                          {(Object.keys(sortLabels) as ProviderSort[]).map(
                            (sort) => (
                              <SortOption
                                key={sort}
                                type="button"
                                data-selected={providerSort === sort}
                                onClick={() => chooseProviderSort(sort)}
                              >
                                {sortLabels[sort]}
                                {providerSort === sort && (
                                  <Check size={14} strokeWidth={1.8} />
                                )}
                              </SortOption>
                            )
                          )}
                        </SortMenu>
                      )}
                    </SortWrap>
                    <ProviderCount>
                      {visibleProviders.length}{' '}
                      {visibleProviders.length === 1 ? 'provider' : 'providers'}
                    </ProviderCount>
                  </ProviderPanelHeader>

                  <ProviderList>
                    {visibleProviders.map((provider) => {
                      const providerQuote = providerQuotes.get(provider.id)
                      const providerFailure = providerQuoteErrors.get(provider.id)
                      const providerNativeFee = providerQuote?.gas.networkFeeNative
                      const providerNativePrice = providerQuote
                        ? (walletAssets.find(
                            (asset) =>
                              asset.id ===
                              swapNativeFeeAsset(providerQuote.gas.nativeSymbol, providerQuote.fromAssetOptionId)
                                .assetId
                          )?.price ?? 0)
                        : 0
                      const providerFeeFiat = providerNativeFee
                        ? Number.parseFloat(providerNativeFee) *
                          providerNativePrice
                        : null
                      const providerNetworkFeeLabel =
                        providerFeeFiat === null
                          ? 'Gas pending'
                          : formatFeeCurrency(providerFeeFiat)
                      const providerCostKind = 'gas cost'
                      const providerDurationLabel = providerQuote
                        ? swapDurationLabel(
                            providerQuote.estimatedDurationSeconds
                          )
                        : 'Unavailable'
                      const providerStyle = {
                        '--provider-color': provider.markColor
                      } as CSSProperties

                      return (
                        <ProviderRow
                          key={provider.id}
                          type="button"
                          data-selected={selectedProviderId === provider.id}
                          onClick={() => chooseProvider(provider.id)}
                        >
                          <ProviderLeft>
                            <ProviderIdentity>
                              <ProviderMark style={providerStyle}>
                                {provider.artwork ? (
                                  <ProviderArtwork
                                    src={provider.artwork}
                                    alt=""
                                    aria-hidden="true"
                                    draggable={false}
                                  />
                                ) : (
                                  provider.mark
                                )}
                              </ProviderMark>
                              <ProviderName>{provider.name}</ProviderName>
                            </ProviderIdentity>
                            <ProviderStats>
                              {providerFailure ? (
                                <Stat>{providerFailure}</Stat>
                              ) : (
                                <>
                                  <Stat>
                                    {providerQuote && providerFeeFiat !== null
                                      ? `${providerNetworkFeeLabel} ${providerCostKind}`
                                      : 'Gas pending'}
                                  </Stat>
                                  <Stat>{providerDurationLabel}</Stat>
                                </>
                              )}
                            </ProviderStats>
                          </ProviderLeft>
                          <ProviderOutput>
                            <ProviderAmount>
                              {providerQuote
                                ? `${formatTokenAmount(
                                    Number.parseFloat(providerQuote.amountOut),
                                    toAsset.symbol
                                  )} ${toAsset.symbol}`
                                : '—'}
                            </ProviderAmount>
                            <ProviderFiat>
                              {providerQuote
                                ? formatCurrency(
                                    Number.parseFloat(providerQuote.amountOut) *
                                      toAsset.price
                                  )
                                : 'Unavailable'}
                            </ProviderFiat>
                            {selectedProviderId === provider.id && (
                              <Check
                                size={15}
                                strokeWidth={1.8}
                                color="#58a2ff"
                              />
                            )}
                          </ProviderOutput>
                        </ProviderRow>
                      )
                    })}
                  </ProviderList>
                </ProviderPanel>
              </ProviderClip>
            </ProviderAccordion>
          </ProviderCard>
        </SwapColumns>
      </PageInner>

      {pickerSide && (
        <AssetPicker
          side={pickerSide}
          selected={pickerSide === 'from' ? fromAsset : toAsset}
          assets={liveSwapAssets}
          recentAssetIds={recentAssetIds}
          onChoose={chooseAsset}
          onClose={() => setPickerSide(null)}
        />
      )}

      {longRouteConfirmation && (
        <ModalBackdrop onPointerDown={() => setLongRouteConfirmation(null)}>
          <ManageProvidersModal
            role="dialog"
            aria-modal="true"
            aria-labelledby="long-swap-route-title"
            aria-describedby="long-swap-route-message"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <ModalHeader>
              <ModalTitle id="long-swap-route-title">
                Long swap duration
              </ModalTitle>
              <CloseButton
                type="button"
                aria-label="Cancel long swap"
                onClick={() => setLongRouteConfirmation(null)}
              >
                <X size={19} strokeWidth={1.7} />
              </CloseButton>
            </ModalHeader>
            <LongRouteBody>
              <LongRouteMessage id="long-swap-route-message">
                This swap might take up to{' '}
                {longSwapRouteWarningLabel(
                  longRouteConfirmation.estimatedDurationSeconds
                )}.
              </LongRouteMessage>
              <LongRouteActions>
                <LongRouteAction
                  type="button"
                  onClick={() => setLongRouteConfirmation(null)}
                >
                  Cancel
                </LongRouteAction>
                <LongRouteAction
                  type="button"
                  data-confirm="true"
                  onClick={() =>
                    void runPrimaryAction(longRouteConfirmation.id)
                  }
                >
                  Confirm
                </LongRouteAction>
              </LongRouteActions>
            </LongRouteBody>
          </ManageProvidersModal>
        </ModalBackdrop>
      )}

      {unlockOpen && (
        <ModalBackdrop
          onPointerDown={() => {
            if (!actionBusy) setUnlockOpen(false)
          }}
        >
          <ManageProvidersModal
            role="dialog"
            aria-modal="true"
            aria-labelledby="swap-unlock-title"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <ModalHeader>
              <ModalTitle id="swap-unlock-title">Unlock wallet</ModalTitle>
              <CloseButton
                type="button"
                aria-label="Close unlock dialog"
                disabled={actionBusy !== null}
                onClick={() => setUnlockOpen(false)}
              >
                <X size={19} strokeWidth={1.7} />
              </CloseButton>
            </ModalHeader>
            <UnlockBody onSubmit={(event) => void unlockWallet(event)}>
              <UnlockMessage>
                <LockKeyhole
                  size={15}
                  strokeWidth={1.8}
                  style={{ marginRight: 7, verticalAlign: '-2px' }}
                />
                {runtimeStatus?.storageMode === 'password'
                  ? 'Enter the wallet password to enable signing.'
                  : runtimeStatus?.storageMode === 'device'
                    ? 'Retry Windows automatic wallet unlock.'
                    : 'Enter the recovery phrase once to migrate this older ARX wallet into encrypted local storage.'}
              </UnlockMessage>
              {runtimeStatus?.storageMode !== 'device' && (
                <UnlockInput
                  value={unlockPhrase}
                  autoFocus
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  placeholder={
                    runtimeStatus?.storageMode === 'password'
                      ? 'Enter wallet password'
                      : 'Enter the recovery phrase for this ARX wallet'
                  }
                  onChange={(event) => setUnlockPhrase(event.target.value)}
                />
              )}
              {actionError && (
                <SwapStatus data-error="true" role="alert">
                  {actionError}
                </SwapStatus>
              )}
              <UnlockButton
                type="submit"
                disabled={
                  actionBusy !== null ||
                  (runtimeStatus?.storageMode !== 'device' &&
                    unlockPhrase.length === 0)
                }
              >
                {actionBusy === 'unlock'
                  ? 'Unlocking…'
                  : 'Unlock wallet'}
              </UnlockButton>
            </UnlockBody>
          </ManageProvidersModal>
        </ModalBackdrop>
      )}

      {manageProvidersOpen && (
        <ModalBackdrop onPointerDown={() => setManageProvidersOpen(false)}>
          <ManageProvidersModal
            role="dialog"
            aria-modal="true"
            aria-labelledby="manage-providers-title"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <ModalHeader>
              <ModalTitle id="manage-providers-title">Manage providers</ModalTitle>
              <CloseButton
                type="button"
                aria-label="Close provider manager"
                onClick={() => setManageProvidersOpen(false)}
              >
                <X size={19} strokeWidth={1.7} />
              </CloseButton>
            </ModalHeader>
            <ManageProviderList>
              {availableProviders.map((provider) => {
                const enabled = enabledProviderIds.has(provider.id)
                const providerStyle = {
                  '--provider-color': provider.markColor
                } as CSSProperties

                return (
                  <ManageProviderRow key={provider.id}>
                    <ManageProviderIdentity>
                      <ProviderMark style={providerStyle}>
                        {provider.artwork ? (
                          <ProviderArtwork
                            src={provider.artwork}
                            alt=""
                            aria-hidden="true"
                            draggable={false}
                          />
                        ) : (
                          provider.mark
                        )}
                      </ProviderMark>
                      <ProviderName>{provider.name}</ProviderName>
                    </ManageProviderIdentity>
                    <ProviderToggle
                      type="button"
                      role="switch"
                      aria-label={`Enable ${provider.name}`}
                      aria-checked={enabled}
                      disabled={enabled && enabledProviderIds.size === 1}
                      onClick={() => toggleProvider(provider.id)}
                    />
                  </ManageProviderRow>
                )
              })}
            </ManageProviderList>
          </ManageProvidersModal>
        </ModalBackdrop>
      )}
    </Page>
  )
}
