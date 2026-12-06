import { styled } from '@linaria/react'
import {
  ArrowDownLeft,
  ArrowUpRight,
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  MoreHorizontal,
  RefreshCw,
  ShieldCheck,
  X
} from 'lucide-react'
import QRCode from 'qrcode'
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useAppDispatch, useAppSelector } from '../hooks'
import { stripIpcErrorPrefix } from '../features/ipcError'
import {
  formatCurrency,
  formatPlainDecimal,
  formatTokenAmount,
  formatTransactionDate
} from '../features/wallet/format'
import type { NetworkId, WalletAsset } from '../features/wallet/types'
import {
  selectedCustomAsset as resolveSelectedCustomAsset
} from '../features/wallet/assets'
import {
  selectPortfolioRefreshing,
  selectRuntimeStatus,
  selectSelectedAsset,
  selectSelectedNetwork,
  selectWalletAssets
} from '../features/wallet/selectors'
import { shouldShowImmediatePending } from '../features/wallet/transactionPolicy'
import {
  applyAssetCatalog,
  applyLocalEvmBroadcastSpend,
  applyPortfolioSnapshot,
  selectNetwork,
  setPortfolioRefreshing,
  setRuntimeStatus,
  upsertLocalPendingTransaction
} from '../features/wallet/walletSlice'
import { AssetIcon } from './AssetIcon'
import { PriceChart } from './PriceChart'
import { UnlockWalletModal } from './UnlockWalletModal'
import { getNetworkFiatBalance } from '../features/wallet/walletMath'
import {
  EVM_NATIVE_ASSET_BY_NETWORK,
  isEvmWalletNetworkId,
  isUtxoProductNetworkId,
  isWalletCoreProductNetworkId,
  isTronWalletNetworkId,
  type BtcAddressType,
  type EvmPendingTransactionAction,
  type EvmWalletNetworkId,
  type OperationalWalletProfileKind,
  type SwapAssetOptionId,
  type WalletAssetId,
  type WalletNetworkId,
  type WalletReceiveAddress,
  type WalletRuntimeStatus,
  type WalletTransactionPreview
} from '../../../shared/wallet'
import type {
  CustomAssetDefinition,
  CustomEvmNetworkId
} from '../../../shared/assets'

const Detail = styled.main`
  position: relative;
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: #000;
`

const DetailTopbar = styled.div`
  position: sticky;
  top: 0;
  z-index: 12;
  height: 72px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 24px 0 28px;
  border-bottom: 1px solid #191919;
  background: #000;
`

const AssetContext = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  color: #a1a1a1;
  font-size: 13px;
`

const ContextAsset = styled.span`
  color: #ededed;
  font-weight: 570;
`

const ContextDivider = styled.span`
  color: #414141;
`

const ContextNetwork = styled.span`
  color: var(--text-secondary);
`

const OverflowWrap = styled.div`
  position: relative;
`

const IconButton = styled.button`
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  border: 1px solid transparent;
  border-radius: 10px;
  color: #a1a1a1;
  background: transparent;
  transition:
    color 130ms ease,
    border-color 130ms ease,
    background-color 130ms ease,
    transform 130ms ease;

  &:hover,
  &[aria-expanded='true'] {
    color: #ededed;
    border-color: #191919;
    background: rgb(255 255 255 / 4%);
  }

  &:active {
    transform: scale(0.96);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const OverflowMenu = styled.div`
  position: absolute;
  top: 44px;
  right: 0;
  width: 224px;
  padding: 7px;
  border: 1px solid #191919;
  border-radius: 13px;
  background: #000;
  box-shadow: 0 22px 60px rgb(0 0 0 / 58%);
  transform-origin: top right;
  animation: menu-in 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const OverflowOption = styled.button`
  width: 100%;
  height: 40px;
  display: flex;
  align-items: center;
  padding: 0 11px;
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

  &[data-danger='true'] {
    color: #f16772;
  }

  &[data-danger='true']:hover {
    color: #ff7a85;
    background: rgb(241 51 66 / 8%);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: -2px;
  }
`

const MenuDivider = styled.div`
  height: 1px;
  margin: 6px;
  background: #191919;
`

const Content = styled.div`
  width: min(940px, calc(100% - 72px));
  margin: 0 auto;
  padding-bottom: 72px;
`

const Hero = styled.section`
  min-height: 334px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 32px 0 28px;
  text-align: center;
`

const AnimatedHeroContent = styled.div`
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  animation: detail-in 300ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const RefreshAssetButton = styled.button`
  position: relative;
  width: 84px;
  height: 84px;
  display: grid;
  place-items: center;
  margin-bottom: 17px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  transition:
    transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1),
    filter 180ms ease;

  &::after {
    content: '';
    position: absolute;
    inset: -6px;
    border: 1px solid transparent;
    border-radius: inherit;
    transition:
      border-color 160ms ease,
      transform 160ms ease;
  }

  &:hover {
    transform: translateY(-2px) scale(1.02);
    filter: brightness(1.06);
  }

  &:hover::after {
    border-color: #191919;
    transform: scale(1.03);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 7px;
  }
`

const RefreshIndicator = styled.span`
  position: absolute;
  right: -2px;
  bottom: 4px;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border: 3px solid #000;
  border-radius: 50%;
  color: #a1a1a1;
  background: #181818;
  opacity: 0;
  transform: scale(0.75);
  transition:
    opacity 150ms ease,
    transform 150ms ease;

  ${RefreshAssetButton}:hover &,
  &[data-refreshing='true'] {
    opacity: 1;
    transform: scale(1);
  }

  &[data-refreshing='true'] svg {
    animation: spin 620ms linear infinite;
  }
`

const NetworkPickerWrap = styled.div`
  position: relative;
  z-index: 8;
  margin-bottom: 12px;
`

const NetworkTrigger = styled.button`
  min-width: 122px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 0 11px;
  border: 1px solid #191919;
  border-radius: 999px;
  color: #a1a1a1;
  background: #000;
  font-size: 12px;
  font-weight: 540;
  transition:
    color 130ms ease,
    border-color 130ms ease,
    background-color 130ms ease;

  &:not(:disabled):hover,
  &[aria-expanded='true'] {
    color: #ededed;
    border-color: #414141;
    background: #000;
  }

  &:disabled {
    cursor: default;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const NetworkDot = styled.span`
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--network-color, #a1a1a1);
  box-shadow: 0 0 10px color-mix(in srgb, var(--network-color, #a1a1a1) 60%, transparent);
`

const NetworkMenu = styled.div`
  position: absolute;
  top: 42px;
  left: 50%;
  width: 282px;
  padding: 7px;
  border: 1px solid #191919;
  border-radius: 14px;
  background: #000;
  box-shadow: 0 22px 60px rgb(0 0 0 / 58%);
  transform: translateX(-50%);
  transform-origin: top center;
  animation: network-menu-in 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const NetworkOption = styled.button`
  width: 100%;
  min-height: 48px;
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) auto 18px;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border: 0;
  border-radius: 9px;
  color: #a1a1a1;
  background: transparent;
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

const NetworkName = styled.span`
  overflow: hidden;
  font-size: 13px;
  font-weight: 540;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const NetworkBalanceText = styled.span`
  color: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
`

const PrimaryBalance = styled.div`
  color: #ededed;
  font-size: clamp(46px, 5.1vw, 68px);
  font-weight: 460;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.055em;
  line-height: 1.03;
`

const BalanceSymbol = styled.span`
  margin-left: 10px;
  color: var(--text-secondary);
  font-size: 0.42em;
  font-weight: 520;
  letter-spacing: -0.02em;
`

const FiatBalance = styled.div`
  margin-top: 8px;
  color: #a1a1a1;
  font-size: 17px;
  font-variant-numeric: tabular-nums;
`

const ActionRow = styled.div`
  width: min(520px, 100%);
  display: grid;
  grid-template-columns: repeat(var(--action-count, 3), minmax(0, 1fr));
  gap: 12px;
  margin-top: 34px;
`

const ActionButton = styled.button`
  height: 48px;
  border: 2px solid var(--asset-accent);
  border-radius: 24px;
  color: #fff;
  background: #000;
  font-size: 14px;
  font-weight: 540;
  opacity: 0.9;
  transition:
    transform 150ms cubic-bezier(0.2, 0.8, 0.2, 1),
    opacity 150ms ease,
    box-shadow 180ms ease;

  &:hover {
    transform: translateY(-1px);
    opacity: 1;
    background: #000;
    box-shadow: 0 8px 24px color-mix(in srgb, var(--asset-accent) 22%, transparent);
  }

  &:active {
    transform: translateY(0) scale(0.99);
  }

  &:focus-visible {
    outline: 2px solid var(--asset-accent);
    outline-offset: 3px;
  }

  &[aria-disabled='true'] {
    cursor: not-allowed;
    opacity: 0.42;
  }

  &[aria-disabled='true']:hover {
    transform: none;
    opacity: 0.42;
    box-shadow: none;
  }
`

const Activity = styled.section`
  width: 100%;
  padding-top: 24px;
`

const ActivityHeader = styled.div`
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 12px;
`

const ActivityTitleGroup = styled.div`
  display: grid;
  gap: 5px;
`

const ActivityTitle = styled.h2`
  margin: 0;
  color: #ededed;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.015em;
`

const ActivityNetwork = styled.span`
  color: var(--text-secondary);
  font-size: 12px;
`

const TransactionCount = styled.span`
  color: var(--text-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
`

const TransactionList = styled.div`
  border-top: 1px solid #191919;
`

const TransactionRow = styled.div`
  min-height: 82px;
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) minmax(130px, auto);
  align-items: center;
  gap: 13px;
  border-bottom: 1px solid #191919;
  opacity: 0;
  transform: translateY(6px);
  animation: transaction-in 260ms ease forwards;
  transition: background-color 130ms ease;

  &:hover {
    background: #080808;
  }
`

const DirectionIcon = styled.span`
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: 1px solid rgb(0 173 58 / 40%);
  border-radius: 10px;
  color: #00ad3a;
  background: #000;

  &[data-direction='sent'] {
    border-color: #191919;
    color: #a1a1a1;
    background: #000;
  }

  &[data-direction='self'] {
    border-color: #191919;
    color: #a1a1a1;
    background: #000;
  }
`

const TransactionIdentity = styled.div`
  min-width: 0;
  display: grid;
  gap: 5px;
`

const TransactionPrimary = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
`

const TransactionKind = styled.span`
  color: #ededed;
  font-size: 13px;
  font-weight: 560;
  text-transform: capitalize;
`

const StatusBadge = styled.span`
  padding: 3px 6px;
  border: 1px solid #191919;
  border-radius: 6px;
  color: var(--text-secondary);
  background: #000;
  font-size: 10px;
  font-weight: 560;
  text-transform: capitalize;
`

const TransactionMeta = styled.div`
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--text-secondary);
  font-size: 11px;
  white-space: nowrap;
`

const TransactionMetaText = styled.span`
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const TransactionExplorerLink = styled.button`
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0;
  border: 0;
  color: var(--text-secondary);
  background: transparent;
  font: inherit;

  &:hover {
    color: #ededed;
  }

  &:focus-visible {
    outline: 1px solid #006efe;
    outline-offset: 2px;
  }
`

const TransactionIdActions = styled.span`
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
`

const TransactionCopyButton = styled.button`
  position: relative;
  width: 17px;
  height: 17px;
  flex: none;
  display: grid;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 4px;
  color: #666;
  background: transparent;

  &:hover,
  &[data-copied='true'] {
    color: #ededed;
    background: rgb(255 255 255 / 5%);
  }

  &[data-copied='true']::after {
    content: 'Copied';
    position: absolute;
    right: -7px;
    bottom: calc(100% + 6px);
    padding: 4px 6px;
    border: 1px solid #303030;
    border-radius: 6px;
    color: #ededed;
    background: #000;
    box-shadow: 0 8px 24px rgb(0 0 0 / 60%);
    font-size: 10px;
    font-weight: 560;
    white-space: nowrap;
    pointer-events: none;
  }

  &:focus-visible {
    outline: 1px solid #006efe;
    outline-offset: 1px;
  }
`

const PendingTransactionActions = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 5px;
`

const PendingTransactionAction = styled.button`
  padding: 3px 6px;
  border: 1px solid #191919;
  border-radius: 6px;
  color: var(--text-secondary);
  background: #000;
  font-size: 10px;

  &:hover {
    border-color: #414141;
    color: #ededed;
  }

  &:focus-visible {
    outline: 1px solid #006efe;
    outline-offset: 2px;
  }
`

const TransactionAmounts = styled.div`
  display: grid;
  gap: 5px;
  padding-right: 3px;
  text-align: right;
`

const TokenAmount = styled.span`
  color: #ededed;
  font-size: 13px;
  font-weight: 540;
  font-variant-numeric: tabular-nums;

  &[data-direction='received'] {
    color: #00ad3a;
  }
`

const FiatAmount = styled.span`
  color: var(--text-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
`

const Toast = styled.div`
  position: fixed;
  bottom: 28px;
  left: calc(360px + (100vw - 360px) / 2);
  z-index: 100;
  max-width: 360px;
  padding: 11px 15px;
  border: 1px solid #191919;
  border-radius: 11px;
  color: #ededed;
  background: #000;
  box-shadow: 0 18px 55px rgb(0 0 0 / 55%);
  font-size: 12px;
  transform: translateX(-50%);
  animation: toast-in 190ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const ModalBackdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 80;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgb(0 0 0 / 72%);
  animation: backdrop-in 140ms ease;
  -webkit-app-region: no-drag;
`

const Modal = styled.div`
  width: min(430px, 100%);
  max-height: calc(100vh - 52px);
  overflow-y: auto;
  padding: 22px;
  border: 1px solid #191919;
  border-radius: 18px;
  background: #000;
  box-shadow: 0 28px 90px rgb(0 0 0 / 70%);
  animation: modal-in 200ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const ModalHeader = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
`

const ModalTitleGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 12px;
`

const ModalTitle = styled.div`
  display: grid;
  gap: 3px;

  strong {
    color: #ededed;
    font-size: 16px;
    font-weight: 600;
  }

  span {
    color: var(--text-secondary);
    font-size: 12px;
  }
`

const ModalMessage = styled.p`
  margin: 24px 0;
  color: #a1a1a1;
  font-size: 13px;
  line-height: 1.55;
`

const ModalForm = styled.form`
  display: grid;
  gap: 15px;
  margin-top: 24px;
`

const Field = styled.label`
  display: grid;
  gap: 8px;
  color: #a1a1a1;
  font-size: 12px;
`

const TextInput = styled.input`
  width: 100%;
  height: 44px;
  padding: 0 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #000;
  font-size: 13px;
  user-select: text;

  &:focus {
    border-color: var(--asset-accent, #006efe);
  }

  &::placeholder {
    color: #5d5d5d;
  }
`

const PasswordFieldWrap = styled.div`
  position: relative;
`

const PasswordTextInput = styled(TextInput)`
  padding-right: 44px;
`

const PasswordRevealButton = styled.button`
  position: absolute;
  top: 0;
  right: 0;
  width: 42px;
  height: 44px;
  display: grid;
  place-items: center;
  border: 0;
  color: #a1a1a1;
  background: transparent;

  &:hover {
    color: #ededed;
  }
`

const ClipboardNotice = styled.div`
  margin-top: 10px;
  color: #a1a1a1;
  font-size: 11px;
  line-height: 1.45;
`

const RecipientFieldRow = styled.div`
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px;
  gap: 8px;
`

const AmountFieldRow = styled.div`
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 58px;
  gap: 8px;
`

const SendMaxButton = styled.button`
  height: 44px;
  border: 1px solid #303030;
  border-radius: 11px;
  color: #58a2ff;
  background: #000;
  font-size: 11px;
  font-weight: 620;

  &:hover,
  &[aria-pressed='true'] {
    color: #8dbfff;
    border-color: var(--asset-accent, #006efe);
    background: rgb(0 110 254 / 10%);
  }

  &:focus-visible {
    outline: 2px solid var(--asset-accent, #006efe);
    outline-offset: 2px;
  }

  &:disabled {
    cursor: default;
    opacity: 0.4;
  }
`

const AddressBookWrap = styled.div`
  position: relative;
`

const AddressBookButton = styled.button`
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 11px;
  color: #a1a1a1;
  background: #000;

  &:hover,
  &[data-open='true'] {
    color: #ededed;
    border-color: var(--asset-accent, #414141);
  }

  &:focus-visible {
    outline: 2px solid var(--asset-accent, #006efe);
    outline-offset: 2px;
  }

  &:disabled {
    cursor: default;
    opacity: 0.4;
  }
`

const AddressBookMenu = styled.div`
  position: absolute;
  top: 51px;
  right: 0;
  z-index: 4;
  width: 236px;
  padding: 7px;
  border: 1px solid #303030;
  border-radius: 12px;
  background: #000;
  box-shadow: 0 18px 55px rgb(0 0 0 / 72%);
`

const AddressBookItem = styled.button`
  width: 100%;
  min-height: 46px;
  display: grid;
  grid-template-columns: 31px minmax(0, 1fr);
  align-items: center;
  gap: 9px;
  padding: 6px 9px;
  border: 0;
  border-radius: 8px;
  color: #ededed;
  background: transparent;
  text-align: left;

  > span {
    min-width: 0;
    display: grid;
    gap: 2px;
  }

  small {
    overflow: hidden;
    color: #a1a1a1;
    font-size: 10px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &:hover:not(:disabled) {
    background: #181818;
  }

  &:disabled {
    opacity: 0.5;
  }
`

const AddressBookMark = styled.span`
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 8px;
  color: #c4b5fd;
`

const SecretInput = styled.textarea`
  width: 100%;
  min-height: 98px;
  resize: vertical;
  padding: 12px 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #000;
  font: 12px/1.55 "Geist Mono Variable", monospace;
  user-select: text;

  &:focus {
    border-color: var(--asset-accent, #006efe);
  }

  &::placeholder {
    color: #5d5d5d;
  }
`

const ErrorBox = styled.div`
  padding: 10px 12px;
  border: 1px solid rgb(241 51 66 / 42%);
  border-radius: 10px;
  color: #f16772;
  font-size: 12px;
  line-height: 1.45;
`

const AddressBox = styled.div`
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px;
  border: 1px solid #191919;
  border-radius: 11px;
  color: #ededed;
  background: #000;
  font: 12px/1.45 "Geist Mono Variable", monospace;
  user-select: text;
`

const AddressValueLine = styled.div`
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: baseline;
  overflow: hidden;
  color: #ededed;
  white-space: nowrap;
  font-family: "Geist Mono Variable", monospace;
  user-select: text;
`

const AddressEdge = styled.span`
  flex: none;
  color: var(--address-accent, #ededed);
  font-weight: 650;
`

const AddressMiddle = styled.span`
  min-width: 0;
  overflow: hidden;
  color: #a1a1a1;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const SecretText = styled.span`
  min-width: 0;
  overflow-wrap: anywhere;
`

const CopyButton = styled.button`
  width: 34px;
  height: 34px;
  flex: 0 0 34px;
  display: grid;
  place-items: center;
  margin-left: auto;
  border: 1px solid #303030;
  border-radius: 9px;
  color: #a1a1a1;
  background: #000;

  &:hover {
    color: #ededed;
    border-color: #414141;
  }
`

const QrImage = styled.img`
  width: 188px;
  height: 188px;
  display: block;
  margin: 24px auto 18px;
  padding: 9px;
  border-radius: 14px;
  background: white;
  image-rendering: crisp-edges;
`

const Preview = styled.div`
  display: grid;
  gap: 0;
  margin-top: 22px;
  border: 1px solid #191919;
  border-radius: 13px;
  overflow: hidden;
`

const PreviewRow = styled.div`
  min-height: 48px;
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr);
  align-items: center;
  gap: 14px;
  padding: 8px 12px;
  border-bottom: 1px solid #191919;
  font-size: 12px;

  &:last-child {
    border-bottom: 0;
  }

  & > :first-child {
    color: #a1a1a1;
  }

  & > :last-child {
    min-width: 0;
    overflow-wrap: anywhere;
    color: #ededed;
    font-family: "Geist Mono Variable", monospace;
    user-select: text;
  }
`

const WarningList = styled.div`
  display: grid;
  gap: 8px;
  margin-top: 14px;
`

const Warning = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 9px;
  color: #a1a1a1;
  font-size: 11px;
  line-height: 1.45;

  svg {
    flex: 0 0 auto;
    margin-top: 1px;
    color: #f5ac37;
  }
`

const ModalActions = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-top: 20px;
`

const ModalButton = styled.button`
  width: 100%;
  height: 44px;
  border: 1px solid #191919;
  border-radius: 11px;
  color: #ededed;
  background: #000;
  font-size: 13px;
  font-weight: 570;

  &:hover {
    border-color: #414141;
    background: #000;
  }

  &[data-danger='true'] {
    border-color: rgb(241 51 66 / 58%);
    color: #fff;
    background: #b42331;
  }

  &[data-danger='true']:hover:not(:disabled) {
    border-color: #f13342;
    background: #c72837;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }

  &:disabled {
    cursor: default;
    opacity: 0.45;
  }
`

const EmptyActivity = styled.div`
  min-height: 110px;
  display: grid;
  place-items: center;
  border-bottom: 1px solid #191919;
  color: var(--text-secondary);
  font-size: 12px;
`

const networkColors: Record<NetworkId, string> = {
  'bitcoin-taproot': '#f7931a',
  'bitcoin-native-segwit': '#f7931a',
  'bitcoin-nested-segwit': '#f7931a',
  'bitcoin-legacy': '#f7931a',
  ethereum: '#8c8cdb',
  solana: '#14f195',
  bsc: '#f3ba2f',
  base: '#006efe',
  arbitrum: '#28a0f0',
  polygon: '#8247e5',
  avalanche: '#e84142',
  optimism: '#ff0420',
  hyperevm: '#97fce4',
  plasma: '#569f8c',
  monad: '#836ef9',
  'tron-mainnet': '#ff0013',
  'ton-mainnet': '#0098ea',
  'xrp-mainnet': '#f2f2f2',
  'sui-mainnet': '#6fbcf0',
  'stellar-mainnet': '#f2f2f2',
  'aptos-mainnet': '#f2f2f2',
  'thorchain-mainnet': '#00cc9b',
  'mayachain-mainnet': '#f5b942',
  'dogecoin-mainnet': '#c2a633',
  'litecoin-mainnet': '#345d9d',
  'bitcoin-cash-mainnet': '#0ac18e',
  'monero-mainnet': '#ff6600',
  'zcash-mainnet': '#f4b728'
}

const bitcoinAddressTypes: Partial<Record<NetworkId, BtcAddressType>> = {
  'bitcoin-taproot': 'taproot',
  'bitcoin-native-segwit': 'nativeSegwit',
  'bitcoin-nested-segwit': 'nestedSegwit',
  'bitcoin-legacy': 'legacy'
}

type WalletAction =
  | 'send'
  | 'receive'
  | 'shield'
  | 'unshield'
  | 'unlock'
  | 'private-key'
  | 'xpub'
  | 'sweep'
  | 'speed-up'
  | 'cancel-transaction'
  | 'confirm-delete'

type PendingCustomDeleteTarget =
  | {
      kind: 'chain'
      networkId: CustomEvmNetworkId
      label: string
    }
  | {
      kind: 'coin'
      assetId: CustomAssetDefinition['id']
      label: string
    }

type AfterUnlockAction =
  | 'send'
  | 'private-key'
  | 'evm-pending-action'
  | 'zcash-pool-transfer'
  | null

interface PendingEvmActionTarget {
  txid: string
  networkId: EvmWalletNetworkId
  action: EvmPendingTransactionAction
}

type DeferredPortfolioRefresh =
  | {
      kind: 'built-in'
      assetId: WalletAssetId
      networkId: WalletNetworkId
    }
  | {
      kind: 'custom'
      assetId: CustomAssetDefinition['id']
    }

interface DeferredPortfolioRefreshEntry {
  target: DeferredPortfolioRefresh
  attempts: number
}

const POST_BROADCAST_REFRESH_DELAY_MS = 4_000
const ACTIVE_FLOW_RETRY_DELAY_MS = 1_000
const PRIVATE_KEY_CLIPBOARD_CLEAR_MS = 30_000

function getErrorMessage(error: unknown): string {
  return stripIpcErrorPrefix(error, 'Wallet operation failed')
}

function csvCell(value: string | number): string {
  const text = String(value)
  const safe = /^[=+\-@]/u.test(text) ? `'${text}` : text
  return `"${safe.replaceAll('"', '""')}"`
}

function formatTransactionId(txid: string): string {
  return txid.length <= 18 ? txid : `${txid.slice(0, 9)}…${txid.slice(-7)}`
}

function readableAddressAccent(accent: string): string {
  const match = /^#([a-f\d]{6})$/iu.exec(accent)
  if (!match) return '#ededed'
  const value = Number.parseInt(match[1], 16)
  const red = (value >> 16) & 0xff
  const green = (value >> 8) & 0xff
  const blue = value & 0xff
  const luminance = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255
  return luminance < 0.24 ? '#ededed' : accent
}

function HighlightedAddress({
  value,
  accent
}: {
  value: string
  accent: string
}): React.JSX.Element {
  const leading = value.length <= 8 ? value : value.slice(0, 4)
  const trailing = value.length > 8 ? value.slice(-4) : ''
  const middle = value.length > 8 ? value.slice(4, -4) : ''
  return (
    <AddressValueLine
      title={value}
      aria-label={value}
      style={
        {
          '--address-accent': readableAddressAccent(accent)
        } as CSSProperties
      }
    >
      <AddressEdge>{leading}</AddressEdge>
      {middle && <AddressMiddle>{middle}</AddressMiddle>}
      {trailing && <AddressEdge>{trailing}</AddressEdge>}
    </AddressValueLine>
  )
}

function receiveAssetForCustom(custom: CustomAssetDefinition): WalletAssetId {
  switch (custom.protocol) {
    case 'evm-native':
      return 'eth'
    case 'evm-erc20':
      return isEvmWalletNetworkId(custom.networkId)
        ? EVM_NATIVE_ASSET_BY_NETWORK[custom.networkId]
        : 'eth'
    case 'solana-spl':
      return 'sol'
    case 'tron-trc20':
      return 'trx'
    case 'ton-jetton':
      return 'ton'
    case 'sui-coin':
      return 'sui'
    case 'aptos-coin':
    case 'aptos-fa':
      return 'apt'
    case 'stellar-issued':
      return 'xlm'
    case 'xrp-issued':
      return 'xrp'
  }
}

function findCustomAssetDefinition(
  assets: readonly WalletAsset[],
  assetId: string
): CustomAssetDefinition | undefined {
  for (const asset of assets) {
    if (asset.custom?.id === assetId) return asset.custom
    for (const network of asset.networks) {
      if (network.customAsset?.id === assetId) return network.customAsset
    }
  }
  return undefined
}

function findCustomNativeAssetForNetwork(
  assets: readonly WalletAsset[],
  networkId: NetworkId
): CustomAssetDefinition | undefined {
  for (const asset of assets) {
    for (const network of asset.networks) {
      if (
        network.id === networkId &&
        network.customAsset?.protocol === 'evm-native'
      ) {
        return network.customAsset
      }
    }
  }
  return undefined
}

export function WalletDetail({
  onOpenSwap,
  onTransactionFlowChange,
  onRuntimeStatusUpdated,
  activeProfile,
  agentProfileVisible
}: {
  onOpenSwap: (sourceAssetOptionId?: SwapAssetOptionId) => void
  onTransactionFlowChange: (active: boolean) => void
  onRuntimeStatusUpdated?: (status: WalletRuntimeStatus) => void
  activeProfile: OperationalWalletProfileKind
  agentProfileVisible: boolean
}): React.JSX.Element {
  const dispatch = useAppDispatch()
  const assets = useAppSelector(selectWalletAssets)
  const asset = useAppSelector(selectSelectedAsset)
  const network = useAppSelector(selectSelectedNetwork)
  const runtimeStatus = useAppSelector(selectRuntimeStatus)
  const portfolioRefreshing = useAppSelector(selectPortfolioRefreshing)
  const apiAssetId = asset.id as WalletAssetId
  const apiNetworkId = network.id as WalletNetworkId
  const customAsset = resolveSelectedCustomAsset(asset, network.id)
  const [networkMenuOpen, setNetworkMenuOpen] = useState(false)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [copiedTransactionId, setCopiedTransactionId] = useState<string | null>(null)
  const [walletAction, setWalletAction] = useState<WalletAction | null>(null)
  const [afterUnlock, setAfterUnlock] = useState<AfterUnlockAction>(null)
  const [receiveAddress, setReceiveAddress] =
    useState<WalletReceiveAddress | null>(null)
  const [qrCode, setQrCode] = useState<string | null>(null)
  const [recipient, setRecipient] = useState('')
  const [addressBookOpen, setAddressBookOpen] = useState(false)
  const [addressBookBusy, setAddressBookBusy] = useState(false)
  const [amount, setAmount] = useState('')
  const [sendMax, setSendMax] = useState(false)
  const [sourceSecret, setSourceSecret] = useState('')
  const [exportPassword, setExportPassword] = useState('')
  const [showExportPassword, setShowExportPassword] = useState(false)
  const [revealedSecret, setRevealedSecret] = useState('')
  const [privateKeyCopiedNotice, setPrivateKeyCopiedNotice] = useState(false)
  const [preview, setPreview] = useState<WalletTransactionPreview | null>(null)
  const [pendingEvmAction, setPendingEvmAction] =
    useState<PendingEvmActionTarget | null>(null)
  const [pendingZcashDirection, setPendingZcashDirection] =
    useState<'shield' | 'unshield' | null>(null)
  const [pendingDeleteCustom, setPendingDeleteCustom] =
    useState<PendingCustomDeleteTarget | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const networkMenuRef = useRef<HTMLDivElement>(null)
  const overflowRef = useRef<HTMLDivElement>(null)
  const addressBookRef = useRef<HTMLDivElement>(null)
  const toastTimer = useRef<number | null>(null)
  const copiedTransactionTimer = useRef<number | null>(null)
  const privateKeyClipboardTimer = useRef<number | null>(null)
  const copiedPrivateKeyRef = useRef<string | null>(null)
  const previewRef = useRef<WalletTransactionPreview | null>(null)
  const walletActionRef = useRef<WalletAction | null>(null)
  const actionBusyRef = useRef(false)
  const mountedRef = useRef(true)
  const actionRequestIdRef = useRef(0)
  const addressBookRequestIdRef = useRef(0)
  const refreshRequestIdRef = useRef(0)
  const removeCustomRequestIdRef = useRef(0)
  const deferredGenerationRef = useRef(0)
  const activeProfileIdRef = useRef<string | null>(
    runtimeStatus?.profile?.id ?? null
  )
  const selectedContextRef = useRef(
    `${activeProfile}:${runtimeStatus?.profile?.id ?? ''}:${asset.id}:${network.id}`
  )
  const deferredRefreshTimer = useRef<number | null>(null)
  const deferredRefreshRunning = useRef(false)
  const deferredRefreshes = useRef(
    new Map<string, DeferredPortfolioRefreshEntry>()
  )

  actionBusyRef.current = actionBusy
  activeProfileIdRef.current = runtimeStatus?.profile?.id ?? null
  selectedContextRef.current = `${activeProfile}:${runtimeStatus?.profile?.id ?? ''}:${asset.id}:${network.id}`

  const selectedFiatBalance = getNetworkFiatBalance(
    network.id,
    network.balance,
    asset.price
  )
  const detailKey = `${asset.id}-${network.id}`
  const isNativeEvmAsset =
    isEvmWalletNetworkId(apiNetworkId) &&
    EVM_NATIVE_ASSET_BY_NETWORK[apiNetworkId] === apiAssetId
  const sendMaxAvailable =
    customAsset?.protocol === 'evm-native' ||
    customAsset?.protocol === 'evm-erc20' ||
    (isEvmWalletNetworkId(apiNetworkId) &&
      (!isNativeEvmAsset ||
        (apiNetworkId !== 'base' && apiNetworkId !== 'optimism')))

  const menuItems = useMemo(() => {
    const items = ['Export transactions']
    if (customAsset) {
      return [
        ...items,
        customAsset.protocol === 'evm-native' ? 'Delete chain' : 'Delete coin'
      ]
    }
    const privateKeyExportUnavailable =
      isTronWalletNetworkId(apiNetworkId) ||
      isWalletCoreProductNetworkId(apiNetworkId) ||
      isUtxoProductNetworkId(apiNetworkId)
    const importedSweepUnavailable =
      isTronWalletNetworkId(apiNetworkId) ||
      isWalletCoreProductNetworkId(apiNetworkId)
    if (!privateKeyExportUnavailable) items.push('View private keys')
    if (asset.id === 'btc') items.push('Export xPub')
    if (!importedSweepUnavailable) items.push('Move funds')
    return items
  }, [apiNetworkId, asset.id, customAsset])

  const triggerToast = (message: string): void => {
    if (toastTimer.current !== null) {
      window.clearTimeout(toastTimer.current)
    }
    setToast(message)
    toastTimer.current = window.setTimeout(() => setToast(null), 2_200)
  }

  const isActionRequestCurrent = (
    requestId: number,
    contextKey: string,
    profileId: string | null
  ): boolean =>
    mountedRef.current &&
    actionRequestIdRef.current === requestId &&
    selectedContextRef.current === contextKey &&
    activeProfileIdRef.current === profileId

  const scheduleDeferredRefreshDrain = (delay: number): void => {
    if (!mountedRef.current || deferredRefreshTimer.current !== null) return
    deferredRefreshTimer.current = window.setTimeout(() => {
      deferredRefreshTimer.current = null
      void drainDeferredRefreshes()
    }, delay)
  }

  const queueDeferredRefresh = (target: DeferredPortfolioRefresh): void => {
    const key =
      target.kind === 'custom'
        ? `custom:${target.assetId}`
        : `${target.assetId}:${target.networkId}`
    deferredRefreshes.current.set(key, { target, attempts: 0 })
    scheduleDeferredRefreshDrain(POST_BROADCAST_REFRESH_DELAY_MS)
  }

  const drainDeferredRefreshes = async (): Promise<void> => {
    if (
      !mountedRef.current ||
      deferredRefreshRunning.current ||
      deferredRefreshes.current.size === 0
    ) {
      return
    }
    if (walletActionRef.current !== null) {
      scheduleDeferredRefreshDrain(ACTIVE_FLOW_RETRY_DELAY_MS)
      return
    }

    const next = deferredRefreshes.current.entries().next().value as
      | [string, DeferredPortfolioRefreshEntry]
      | undefined
    if (!next) return
    const [key, entry] = next
    const { target } = entry
    const generation = deferredGenerationRef.current
    const profileId = activeProfileIdRef.current
    const isCurrent = (): boolean =>
      mountedRef.current &&
      deferredGenerationRef.current === generation &&
      activeProfileIdRef.current === profileId
    deferredRefreshRunning.current = true
    try {
      if (target.kind === 'custom') {
        const networkSnapshot = await window.arxWallet.refreshCustomAsset({
          assetId: target.assetId
        })
        if (!isCurrent()) return
        if (networkSnapshot.error) throw new Error(networkSnapshot.error)
        dispatch(
          applyPortfolioSnapshot({
            updatedAt: networkSnapshot.updatedAt,
            networks: [networkSnapshot],
            market: []
          })
        )
      } else {
        const snapshot = await window.arxWallet.refreshPortfolio({
          assetIds: [target.assetId],
          networkIds: [target.networkId],
          includeMarket: false
        })
        if (!isCurrent()) return
        const refreshedNetwork = snapshot.networks.find(
          (candidate) =>
            candidate.assetId === target.assetId &&
            candidate.networkId === target.networkId
        )
        if (!refreshedNetwork) {
          throw new Error('The requested wallet network was not refreshed')
        }
        if (refreshedNetwork.error) throw new Error(refreshedNetwork.error)
        dispatch(applyPortfolioSnapshot(snapshot))
      }
      if (isCurrent() && deferredRefreshes.current.get(key) === entry) {
        deferredRefreshes.current.delete(key)
      }
    } catch {
      if (isCurrent() && deferredRefreshes.current.get(key) === entry) {
        entry.attempts += 1
        if (entry.attempts >= 2) {
          deferredRefreshes.current.delete(key)
        }
      }
    } finally {
      deferredRefreshRunning.current = false
      if (isCurrent() && deferredRefreshes.current.size > 0) {
        scheduleDeferredRefreshDrain(
          walletActionRef.current === null
            ? ACTIVE_FLOW_RETRY_DELAY_MS
            : POST_BROADCAST_REFRESH_DELAY_MS
        )
      }
    }
  }

  const queuePreviewRefresh = (current: WalletTransactionPreview): void => {
    if (
      current.networkId === 'zcash-mainnet' &&
      (current.assetId === 'zec' || current.assetId === 'zec-unshielded')
    ) {
      queueDeferredRefresh({
        kind: 'built-in',
        assetId: 'zec',
        networkId: 'zcash-mainnet'
      })
      queueDeferredRefresh({
        kind: 'built-in',
        assetId: 'zec-unshielded',
        networkId: 'zcash-mainnet'
      })
      return
    }
    const previewCustomAsset = findCustomAssetDefinition(
      assets,
      current.assetId
    )
    queueDeferredRefresh(
      previewCustomAsset
        ? { kind: 'custom', assetId: previewCustomAsset.id }
        : {
            kind: 'built-in',
            assetId: current.assetId as WalletAssetId,
            networkId: current.networkId as WalletNetworkId
          }
    )
    if (isEvmWalletNetworkId(current.networkId)) {
      queueDeferredRefresh({
        kind: 'built-in',
        assetId: EVM_NATIVE_ASSET_BY_NETWORK[current.networkId],
        networkId: current.networkId
      })
    } else if (current.networkId.startsWith('custom-evm-')) {
      const nativeCustomAsset = findCustomNativeAssetForNetwork(
        assets,
        current.networkId
      )
      if (
        nativeCustomAsset &&
        nativeCustomAsset.id !== previewCustomAsset?.id
      ) {
        queueDeferredRefresh({
          kind: 'custom',
          assetId: nativeCustomAsset.id
        })
      }
    }
  }

  const clearActionState = (): void => {
    actionRequestIdRef.current += 1
    addressBookRequestIdRef.current += 1
    setWalletAction(null)
    setAfterUnlock(null)
    setReceiveAddress(null)
    setQrCode(null)
    setRecipient('')
    setAddressBookOpen(false)
    setAddressBookBusy(false)
    setAmount('')
    setSendMax(false)
    setSourceSecret('')
    setExportPassword('')
    setShowExportPassword(false)
    setRevealedSecret('')
    setPrivateKeyCopiedNotice(false)
    setPreview(null)
    setPendingEvmAction(null)
    setPendingZcashDirection(null)
    setPendingDeleteCustom(null)
    setActionBusy(false)
    setActionError(null)
  }

  const closeWalletAction = (): void => {
    if (actionBusyRef.current) return
    const currentPreview = previewRef.current
    previewRef.current = null
    if (currentPreview) {
      void window.arxWallet.cancelTransaction(currentPreview.id)
    }
    clearActionState()
  }

  const requireUnlock = (nextAction: Exclude<AfterUnlockAction, null>): boolean => {
    if (runtimeStatus?.unlocked) return true
    setAfterUnlock(nextAction)
    setWalletAction('unlock')
    setActionError(null)
    return false
  }

  const openReceive = async (): Promise<void> => {
    const requestId = ++actionRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    setWalletAction('receive')
    setReceiveAddress(null)
    setQrCode(null)
    setActionBusy(true)
    setActionError(null)
    try {
      const nativeResult =
        customAsset?.networkId.startsWith('custom-evm-')
          ? {
              assetId: customAsset.id,
              networkId: customAsset.networkId,
              address: runtimeStatus?.profile?.evmAddress ?? ''
            }
          : await window.arxWallet.getReceiveAddress({
              assetId: customAsset
                ? receiveAssetForCustom(customAsset)
                : apiAssetId,
              networkId: apiNetworkId
            })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) return
      const result: WalletReceiveAddress = customAsset
        ? {
            ...nativeResult,
            assetId: customAsset.id,
            networkId: customAsset.networkId
          }
        : nativeResult
      if (!result.address) throw new Error('Wallet receive address is unavailable')
      const dataUrl = await QRCode.toDataURL(result.address, {
        width: 360,
        margin: 1,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#000000',
          light: '#ffffff'
        }
      })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) return
      setReceiveAddress(result)
      setQrCode(dataUrl)
    } catch (error) {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionBusy(false)
      }
    }
  }

  const openSend = (): void => {
    if (!requireUnlock('send')) return
    setSendMax(false)
    setWalletAction('send')
    setActionError(null)
  }

  const selectLinkedWalletRecipient = async (): Promise<void> => {
    if (activeProfile === 'anonymous') return
    const profile = activeProfile === 'main' ? 'agent' : 'main'
    const requestId = ++addressBookRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    const networkName = network.name
    setAddressBookBusy(true)
    setActionError(null)
    try {
      const linked = await window.arxWallet.getLinkedProfileReceiveAddress({
        profile,
        assetId: customAsset
          ? receiveAssetForCustom(customAsset)
          : apiAssetId,
        networkId: customAsset?.networkId ?? apiNetworkId
      })
      if (
        !mountedRef.current ||
        addressBookRequestIdRef.current !== requestId ||
        selectedContextRef.current !== contextKey ||
        activeProfileIdRef.current !== profileId
      ) {
        return
      }
      setRecipient(linked.address)
      setAddressBookOpen(false)
      triggerToast(`${linked.label} ${networkName} address selected`)
    } catch (error) {
      if (
        mountedRef.current &&
        addressBookRequestIdRef.current === requestId &&
        selectedContextRef.current === contextKey &&
        activeProfileIdRef.current === profileId
      ) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      if (
        mountedRef.current &&
        addressBookRequestIdRef.current === requestId &&
        selectedContextRef.current === contextKey &&
        activeProfileIdRef.current === profileId
      ) {
        setAddressBookBusy(false)
      }
    }
  }

  const buildZcashPoolTransferPreview = async (
    direction: 'shield' | 'unshield'
  ): Promise<void> => {
    const requestId = ++actionRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    setPendingZcashDirection(direction)
    setWalletAction(direction)
    setActionBusy(true)
    setActionError(null)
    try {
      const result = await window.arxWallet.previewZcashPoolTransfer({
        direction
      })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) {
        void window.arxWallet.cancelTransaction(result.id)
        return
      }
      previewRef.current = result
      setPreview(result)
    } catch (error) {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionBusy(false)
      }
    }
  }

  const openZcashPoolTransfer = (
    direction: 'shield' | 'unshield'
  ): void => {
    setPendingZcashDirection(direction)
    if (!runtimeStatus?.unlocked) {
      setAfterUnlock('zcash-pool-transfer')
      setWalletAction('unlock')
      setActionError(null)
      return
    }
    void buildZcashPoolTransferPreview(direction)
  }

  const buildEvmPendingActionPreview = async (
    target: PendingEvmActionTarget
  ): Promise<void> => {
    const requestId = ++actionRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    setPendingEvmAction(target)
    setWalletAction(
      target.action === 'speed-up' ? 'speed-up' : 'cancel-transaction'
    )
    setActionBusy(true)
    setActionError(null)
    try {
      const result = await window.arxWallet.previewEvmPendingTransactionAction({
        networkId: target.networkId,
        txid: target.txid,
        action: target.action
      })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) {
        void window.arxWallet.cancelTransaction(result.id)
        return
      }
      previewRef.current = result
      setPreview(result)
    } catch (error) {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionBusy(false)
      }
    }
  }

  const openEvmPendingAction = (
    txid: string,
    action: EvmPendingTransactionAction
  ): void => {
    if (!isEvmWalletNetworkId(network.id)) {
      return
    }
    const target: PendingEvmActionTarget = {
      txid,
      networkId: network.id,
      action
    }
    if (!runtimeStatus?.unlocked) {
      setPendingEvmAction(target)
      setAfterUnlock('evm-pending-action')
      setWalletAction('unlock')
      setActionError(null)
      return
    }
    void buildEvmPendingActionPreview(target)
  }

  const openTransactionExplorer = async (txid: string): Promise<void> => {
    try {
      await window.arxWallet.openTransactionExplorer({
        networkId: apiNetworkId,
        txid
      })
    } catch (error) {
      triggerToast(getErrorMessage(error))
    }
  }

  const exportPrivateKeyNow = async (password?: string): Promise<void> => {
    const requestId = ++actionRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    setWalletAction('private-key')
    setActionBusy(true)
    setActionError(null)
    try {
      const result = await window.arxWallet.exportPrivateKey({
        assetId: apiAssetId,
        networkId: apiNetworkId,
        ...(password !== undefined ? { password } : {})
      })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) return
      setRevealedSecret(result.value)
    } catch (error) {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      setExportPassword('')
      setShowExportPassword(false)
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionBusy(false)
      }
    }
  }

  const revealPrivateKey = async (): Promise<void> => {
    if (!requireUnlock('private-key')) return
    setRevealedSecret('')
    setPrivateKeyCopiedNotice(false)
    setExportPassword('')
    setShowExportPassword(false)
    setActionError(null)
    setWalletAction('private-key')
    if (runtimeStatus?.storageMode === 'password') {
      return
    }
    await exportPrivateKeyNow()
  }

  const submitPrivateKeyExportPassword = async (
    event: React.FormEvent
  ): Promise<void> => {
    event.preventDefault()
    if (actionBusyRef.current || exportPassword.length === 0) return
    await exportPrivateKeyNow(exportPassword)
  }

  const exportXpub = async (): Promise<void> => {
    const addressType = bitcoinAddressTypes[network.id]
    if (!addressType) return
    const requestId = ++actionRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    setWalletAction('xpub')
    setRevealedSecret('')
    setActionBusy(true)
    setActionError(null)
    try {
      const xpub = await window.arxWallet.exportBitcoinXpub(addressType)
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) return
      setRevealedSecret(xpub)
    } catch (error) {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionBusy(false)
      }
    }
  }

  const exportTransactions = async (): Promise<void> => {
    const header = [
      'txid',
      'status',
      'direction',
      'amount',
      'asset',
      'counterparty',
      'timestamp'
    ]
    const rows = network.transactions.map((transaction) => [
      transaction.txid ?? transaction.id,
      transaction.status,
      transaction.direction,
      transaction.amount,
      asset.symbol,
      transaction.counterparty,
      transaction.timestamp
    ])
    const csv = [header, ...rows]
      .map((row) => row.map((value) => csvCell(value)).join(','))
      .join('\r\n')
    const saved = await window.arxWallet.saveTransactionExport({
      suggestedName: `arx-${asset.id}-${network.id}-transactions.csv`,
      csv: `${csv}\r\n`
    })
    if (saved && mountedRef.current) triggerToast('Transaction export saved')
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      actionRequestIdRef.current += 1
      addressBookRequestIdRef.current += 1
      refreshRequestIdRef.current += 1
      removeCustomRequestIdRef.current += 1
      deferredGenerationRef.current += 1
      deferredRefreshes.current.clear()
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
      if (copiedTransactionTimer.current !== null) {
        window.clearTimeout(copiedTransactionTimer.current)
      }
      if (privateKeyClipboardTimer.current !== null) {
        window.clearTimeout(privateKeyClipboardTimer.current)
        privateKeyClipboardTimer.current = null
      }
      copiedPrivateKeyRef.current = null
      if (deferredRefreshTimer.current !== null) {
        window.clearTimeout(deferredRefreshTimer.current)
        deferredRefreshTimer.current = null
      }
      const currentPreview = previewRef.current
      previewRef.current = null
      if (currentPreview) {
        void window.arxWallet.cancelTransaction(currentPreview.id)
      }
    }
  }, [])

  useEffect(() => {
    deferredGenerationRef.current += 1
    refreshRequestIdRef.current += 1
    removeCustomRequestIdRef.current += 1
    deferredRefreshes.current.clear()
    if (deferredRefreshTimer.current !== null) {
      window.clearTimeout(deferredRefreshTimer.current)
      deferredRefreshTimer.current = null
    }
  }, [activeProfile, runtimeStatus?.profile?.id])

  useEffect(() => {
    walletActionRef.current = walletAction
    onTransactionFlowChange(walletAction !== null)
  }, [onTransactionFlowChange, walletAction])

  useEffect(
    () => () => {
      onTransactionFlowChange(false)
    },
    [onTransactionFlowChange]
  )

  useEffect(() => {
    setNetworkMenuOpen(false)
    setOverflowOpen(false)
    if (!actionBusyRef.current) {
      closeWalletAction()
    }
    // Asset changes discard idle previews without interrupting an active broadcast.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProfile, asset.id, network.id])

  const hasOpenOverlay =
    networkMenuOpen ||
    overflowOpen ||
    addressBookOpen ||
    (walletAction !== null && walletAction !== 'unlock')

  useEffect(() => {
    if (!hasOpenOverlay) return

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (networkMenuOpen && !networkMenuRef.current?.contains(target)) {
        setNetworkMenuOpen(false)
      }
      if (overflowOpen && !overflowRef.current?.contains(target)) {
        setOverflowOpen(false)
      }
      if (addressBookOpen && !addressBookRef.current?.contains(target)) {
        setAddressBookOpen(false)
      }
    }

    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setNetworkMenuOpen(false)
      setOverflowOpen(false)
      setAddressBookOpen(false)
      if (!actionBusyRef.current) {
        closeWalletAction()
      }
    }

    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onEscape)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onEscape)
    }
    // Global listeners intentionally read current refs for active modal/busy state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addressBookOpen, hasOpenOverlay, networkMenuOpen, overflowOpen])

  const refreshBlockchain = async (): Promise<void> => {
    if (refreshing || portfolioRefreshing) return
    const requestId = ++refreshRequestIdRef.current
    const profileId = activeProfileIdRef.current
    const assetName = asset.name
    setRefreshing(true)
    dispatch(setPortfolioRefreshing(true))
    try {
      if (customAsset) {
        const networkSnapshot = await window.arxWallet.refreshCustomAsset({
          assetId: customAsset.id
        })
        if (
          !mountedRef.current ||
          refreshRequestIdRef.current !== requestId ||
          activeProfileIdRef.current !== profileId
        ) {
          return
        }
        if (networkSnapshot.error) throw new Error(networkSnapshot.error)
        dispatch(
          applyPortfolioSnapshot({
            updatedAt: networkSnapshot.updatedAt,
            networks: [networkSnapshot],
            market: []
          })
        )
      } else {
        const snapshot = await window.arxWallet.refreshPortfolio({
          assetIds: [apiAssetId],
          networkIds: [apiNetworkId]
        })
        if (
          !mountedRef.current ||
          refreshRequestIdRef.current !== requestId ||
          activeProfileIdRef.current !== profileId
        ) {
          return
        }
        const refreshedNetwork = snapshot.networks.find(
          (candidate) =>
            candidate.assetId === apiAssetId &&
            candidate.networkId === apiNetworkId
        )
        if (!refreshedNetwork) {
          throw new Error('The requested wallet network was not refreshed')
        }
        if (refreshedNetwork.error) throw new Error(refreshedNetwork.error)
        dispatch(applyPortfolioSnapshot(snapshot))
      }
      triggerToast(`${assetName} balances are up to date`)
    } catch (error) {
      if (
        mountedRef.current &&
        refreshRequestIdRef.current === requestId &&
        activeProfileIdRef.current === profileId
      ) {
        triggerToast(getErrorMessage(error))
      }
    } finally {
      if (mountedRef.current && refreshRequestIdRef.current === requestId) {
        setRefreshing(false)
        dispatch(setPortfolioRefreshing(false))
      }
    }
  }

  const confirmDeleteCustomAsset = async (): Promise<void> => {
    const target = pendingDeleteCustom
    if (!target || actionBusyRef.current) return
    const requestId = ++removeCustomRequestIdRef.current
    const profileId = activeProfileIdRef.current
    setActionBusy(true)
    setActionError(null)
    try {
      const catalog =
        target.kind === 'chain'
          ? await window.arxWallet.removeCustomEvmNetwork({
              networkId: target.networkId
            })
          : await window.arxWallet.removeCustomAsset({
              assetId: target.assetId
            })
      if (
        !mountedRef.current ||
        removeCustomRequestIdRef.current !== requestId ||
        activeProfileIdRef.current !== profileId
      ) {
        return
      }
      dispatch(applyAssetCatalog(catalog))
      clearActionState()
      triggerToast(`${target.label} removed`)
    } catch (error) {
      if (
        mountedRef.current &&
        removeCustomRequestIdRef.current === requestId &&
        activeProfileIdRef.current === profileId
      ) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      if (mountedRef.current && removeCustomRequestIdRef.current === requestId) {
        setActionBusy(false)
      }
    }
  }

  const runMenuAction = (label: string): void => {
    setOverflowOpen(false)
    if (label === 'Export transactions') {
      void exportTransactions().catch((error: unknown) => {
        if (mountedRef.current) triggerToast(getErrorMessage(error))
      })
    } else if (label === 'View private keys') {
      void revealPrivateKey()
    } else if (label === 'Export xPub') {
      void exportXpub()
    } else if (label === 'Move funds') {
      setWalletAction('sweep')
      setActionError(null)
    } else if (label === 'Delete chain' && customAsset?.protocol === 'evm-native') {
      setPendingDeleteCustom({
        kind: 'chain',
        networkId: customAsset.networkId as CustomEvmNetworkId,
        label: network.name
      })
      setWalletAction('confirm-delete')
      setActionError(null)
    } else if (label === 'Delete coin' && customAsset) {
      setPendingDeleteCustom({
        kind: 'coin',
        assetId: customAsset.id,
        label: asset.symbol
      })
      setWalletAction('confirm-delete')
      setActionError(null)
    }
  }

  const buildSendPreview = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (actionBusyRef.current) return
    const requestId = ++actionRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    setActionBusy(true)
    setActionError(null)
    try {
      const validation = await window.arxWallet.validateRecipient({
        assetId: customAsset?.id ?? asset.id,
        networkId: network.id,
        address: recipient
      })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) return
      if (!validation.valid) {
        throw new Error(validation.reason ?? `Invalid ${network.name} address`)
      }
      const validatedRecipient =
        validation.normalizedAddress ?? recipient.trim()
      const result = customAsset
        ? await window.arxWallet.previewCustomAssetSend({
            assetId: customAsset.id,
            to: validatedRecipient,
            amount,
            ...(sendMax ? { sendMax: true } : {})
          })
        : await window.arxWallet.previewSend({
            assetId: apiAssetId,
            networkId: apiNetworkId,
            to: validatedRecipient,
            amount,
            ...(sendMax ? { sendMax: true } : {})
          })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) {
        void window.arxWallet.cancelTransaction(result.id)
        return
      }
      previewRef.current = result
      setPreview(result)
    } catch (error) {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionBusy(false)
      }
    }
  }

  const buildSweepPreview = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (actionBusyRef.current) return
    const requestId = ++actionRequestIdRef.current
    const contextKey = selectedContextRef.current
    const profileId = activeProfileIdRef.current
    const secret = sourceSecret
    setActionBusy(true)
    setActionError(null)
    try {
      const result = await window.arxWallet.previewSweep({
        assetId: apiAssetId,
        networkId: apiNetworkId,
        sourceSecret: secret
      })
      if (!isActionRequestCurrent(requestId, contextKey, profileId)) {
        void window.arxWallet.cancelTransaction(result.id)
        return
      }
      previewRef.current = result
      setPreview(result)
    } catch (error) {
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionError(getErrorMessage(error))
      }
    } finally {
      setSourceSecret('')
      if (isActionRequestCurrent(requestId, contextKey, profileId)) {
        setActionBusy(false)
      }
    }
  }

  const confirmPreview = async (): Promise<void> => {
    const current = previewRef.current
    if (!current || actionBusyRef.current) return
    const profileId = activeProfileIdRef.current
    previewRef.current = null
    setActionBusy(true)
    setActionError(null)
    try {
      const result = await window.arxWallet.confirmTransaction(current.id)
      if (!mountedRef.current || activeProfileIdRef.current !== profileId) return
      if (shouldShowImmediatePending(current.networkId)) {
        dispatch(
          upsertLocalPendingTransaction({
            assetId: current.assetId,
            networkId: current.networkId,
            txid: result.txid,
            amount: Number.parseFloat(current.amount) || 0,
            counterparty: current.to,
            timestamp: new Date().toISOString()
          })
        )
      }
      const previewCustomAsset = findCustomAssetDefinition(
        assets,
        current.assetId
      )
      if (
        walletActionRef.current === 'send' &&
        (isEvmWalletNetworkId(current.networkId) ||
          previewCustomAsset?.protocol === 'evm-native' ||
          previewCustomAsset?.protocol === 'evm-erc20')
      ) {
        const customNativeAsset = current.networkId.startsWith('custom-evm-')
          ? findCustomNativeAssetForNetwork(assets, current.networkId)
          : undefined
        dispatch(
          applyLocalEvmBroadcastSpend({
            assetId: current.assetId,
            networkId: current.networkId,
            amount:
              current.from.toLowerCase() === current.to.toLowerCase()
                ? '0'
                : current.amount,
            feeAmount: current.feeAmount,
            ...(isEvmWalletNetworkId(current.networkId)
              ? {
                  nativeAssetId:
                    EVM_NATIVE_ASSET_BY_NETWORK[current.networkId]
                }
              : customNativeAsset
                ? { nativeAssetId: customNativeAsset.id }
                : {})
          })
        )
      }
      setPreview(null)
      clearActionState()
      triggerToast(`Broadcast ${result.txid.slice(0, 12)}…`)
      queuePreviewRefresh(current)
    } catch (error) {
      if (mountedRef.current && activeProfileIdRef.current === profileId) {
        setPreview(null)
        setActionError(getErrorMessage(error))
        if (shouldShowImmediatePending(current.networkId)) {
          queuePreviewRefresh(current)
        }
      }
    } finally {
      if (mountedRef.current) {
        setActionBusy(false)
      }
    }
  }

  const handleWalletUnlocked = async (
    status: WalletRuntimeStatus
  ): Promise<void> => {
    if (onRuntimeStatusUpdated) {
      onRuntimeStatusUpdated(status)
    } else {
      dispatch(setRuntimeStatus(status))
    }
    const nextAction = afterUnlock
    setAfterUnlock(null)
    if (nextAction === 'send') {
      setWalletAction('send')
    } else if (nextAction === 'private-key') {
      setRevealedSecret('')
      setPrivateKeyCopiedNotice(false)
      setExportPassword('')
      setShowExportPassword(false)
      setActionError(null)
      setWalletAction('private-key')
      if (status.storageMode !== 'password') {
        await exportPrivateKeyNow()
      }
    } else if (nextAction === 'evm-pending-action' && pendingEvmAction) {
      await buildEvmPendingActionPreview(pendingEvmAction)
    } else if (
      nextAction === 'zcash-pool-transfer' &&
      pendingZcashDirection
    ) {
      await buildZcashPoolTransferPreview(pendingZcashDirection)
    } else {
      clearActionState()
    }
  }

  const copyPublicValue = async (value: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(value)
      if (mountedRef.current) triggerToast('Copied to clipboard')
      return true
    } catch {
      if (mountedRef.current) triggerToast('Clipboard access failed')
      return false
    }
  }

  const copyPrivateKeyValue = async (secret: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(secret)
      if (!mountedRef.current) return
      copiedPrivateKeyRef.current = secret
      setPrivateKeyCopiedNotice(true)
      triggerToast('Private key copied — clipboard auto-clears in 30s')
      if (privateKeyClipboardTimer.current !== null) {
        window.clearTimeout(privateKeyClipboardTimer.current)
      }
      privateKeyClipboardTimer.current = window.setTimeout(() => {
        privateKeyClipboardTimer.current = null
        const expected = copiedPrivateKeyRef.current
        copiedPrivateKeyRef.current = null
        if (mountedRef.current) setPrivateKeyCopiedNotice(false)
        if (!expected) return
        void navigator.clipboard
          .readText()
          .then((current) => {
            if (current === expected) {
              return navigator.clipboard.writeText('')
            }
            return undefined
          })
          .catch(() => undefined)
      }, PRIVATE_KEY_CLIPBOARD_CLEAR_MS)
    } catch {
      if (mountedRef.current) triggerToast('Clipboard access failed')
    }
  }

  const copyTransactionId = async (txid: string): Promise<void> => {
    if (!(await copyPublicValue(txid))) return
    if (copiedTransactionTimer.current !== null) {
      window.clearTimeout(copiedTransactionTimer.current)
    }
    setCopiedTransactionId(txid)
    copiedTransactionTimer.current = window.setTimeout(() => {
      setCopiedTransactionId(null)
      copiedTransactionTimer.current = null
    }, 1_600)
  }

  const pasteClipboardValue = async (
    event: React.MouseEvent<HTMLInputElement>,
    updateValue: (value: string) => void,
    label: string
  ): Promise<void> => {
    event.preventDefault()
    event.stopPropagation()
    const input = event.currentTarget
    try {
      const value = (await navigator.clipboard.readText()).trim()
      if (!value) {
        triggerToast('Clipboard is empty')
        return
      }
      updateValue(value)
      setActionError(null)
      input.focus()
      window.requestAnimationFrame(() => {
        input.setSelectionRange(value.length, value.length)
      })
      triggerToast(`${label} pasted`)
    } catch {
      triggerToast('Clipboard access failed')
    }
  }

  const discardPreview = (): void => {
    const current = previewRef.current
    previewRef.current = null
    if (current) void window.arxWallet.cancelTransaction(current.id)
    if (
      walletAction === 'speed-up' ||
      walletAction === 'cancel-transaction'
    ) {
      closeWalletAction()
    } else {
      setPreview(null)
      setActionError(null)
    }
  }

  const previewAsset = preview
    ? assets.find((candidate) => candidate.id === preview.assetId)
    : undefined
  const previewNetwork = previewAsset?.networks.find(
    (candidate) => candidate.id === preview?.networkId
  )
  const modalAsset = previewAsset ?? asset
  const modalNetwork = previewNetwork ?? network

  const actionTitle =
    walletAction === 'send'
      ? `Send ${modalAsset.symbol}`
      : walletAction === 'receive'
        ? `Receive ${modalAsset.symbol}`
        : walletAction === 'shield'
          ? 'Shield ZEC'
          : walletAction === 'unshield'
            ? 'Unshield ZEC'
            : walletAction === 'private-key'
              ? `${modalAsset.symbol} private key`
              : walletAction === 'xpub'
                ? 'Bitcoin xPub'
                : walletAction === 'sweep'
                  ? `Move ${modalAsset.symbol} funds`
                  : walletAction === 'speed-up'
                    ? 'Speed up transaction'
                    : walletAction === 'cancel-transaction'
                      ? 'Cancel transaction'
                      : walletAction === 'confirm-delete'
                        ? pendingDeleteCustom?.kind === 'chain'
                          ? `Delete ${pendingDeleteCustom.label}`
                          : `Delete ${pendingDeleteCustom?.label ?? modalAsset.symbol}`
                        : ''

  const networkStyle = {
    '--network-color': networkColors[network.id] ?? asset.accent
  } as CSSProperties

  return (
    <Detail>
      <DetailTopbar>
        <AssetContext data-wallet-selected-asset={asset.id}>
          <AssetIcon assetId={asset.id} size={24} symbol={asset.symbol} accent={asset.accent} logoDataUrl={asset.custom?.logoDataUrl} brandIcon={asset.custom?.metadata.displayBrand === 'gram' ? 'gram' : undefined} />
          <ContextAsset>{asset.name}</ContextAsset>
          <ContextDivider>/</ContextDivider>
          <ContextNetwork data-wallet-selected-network={network.id}>
            {network.name}
          </ContextNetwork>
        </AssetContext>

        <OverflowWrap ref={overflowRef}>
          <IconButton
            type="button"
            aria-label={`${asset.name} actions`}
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            onClick={() => setOverflowOpen((open) => !open)}
          >
            <MoreHorizontal size={19} strokeWidth={1.8} />
          </IconButton>
          {overflowOpen && (
            <OverflowMenu role="menu">
              {menuItems.map((item, index) => (
                <div key={item}>
                  {(item === 'Move funds' || item === 'Delete coin' || item === 'Delete chain') && index > 0 && <MenuDivider />}
                  <OverflowOption
                    type="button"
                    role="menuitem"
                    data-danger={item === 'Delete coin' || item === 'Delete chain'}
                    onClick={() => runMenuAction(item)}
                  >
                    {item}
                  </OverflowOption>
                </div>
              ))}
            </OverflowMenu>
          )}
        </OverflowWrap>
      </DetailTopbar>

      <Content>
        <Hero>
          <AnimatedHeroContent key={detailKey}>
            <RefreshAssetButton
              type="button"
              title={`Refresh ${network.name}`}
              aria-label={`Refresh ${network.name} blockchain`}
              onClick={() => void refreshBlockchain()}
            >
              <AssetIcon assetId={asset.id} size={76} symbol={asset.symbol} accent={asset.accent} logoDataUrl={asset.custom?.logoDataUrl} brandIcon={asset.custom?.metadata.displayBrand === 'gram' ? 'gram' : undefined} />
              <RefreshIndicator data-refreshing={refreshing}>
                <RefreshCw size={12} strokeWidth={2} />
              </RefreshIndicator>
            </RefreshAssetButton>

            <NetworkPickerWrap ref={networkMenuRef}>
              <NetworkTrigger
                type="button"
                data-wallet-network-trigger="true"
                disabled={asset.networks.length === 1}
                aria-haspopup={asset.networks.length > 1 ? 'listbox' : undefined}
                aria-expanded={asset.networks.length > 1 ? networkMenuOpen : undefined}
                onClick={() => {
                  if (asset.networks.length > 1) {
                    setNetworkMenuOpen((open) => !open)
                  }
                }}
              >
                <NetworkDot style={networkStyle} />
                {network.name}
                {asset.networks.length > 1 && <ChevronDown size={13} strokeWidth={1.8} />}
              </NetworkTrigger>

              {networkMenuOpen && (
                <NetworkMenu role="listbox" aria-label={`${asset.name} networks`}>
                  {asset.networks.map((candidate) => {
                    const selected = candidate.id === network.id
                    const candidateStyle = {
                      '--network-color': networkColors[candidate.id] ?? asset.accent
                    } as CSSProperties

                    return (
                      <NetworkOption
                        key={candidate.id}
                        type="button"
                        data-wallet-network-id={candidate.id}
                        role="option"
                        aria-selected={selected}
                        data-selected={selected}
                        onClick={() => {
                          dispatch(
                            selectNetwork({
                              assetId: asset.id,
                              networkId: candidate.id
                            })
                          )
                          setNetworkMenuOpen(false)
                        }}
                      >
                        <NetworkDot style={candidateStyle} />
                        <NetworkName>{candidate.name}</NetworkName>
                        <NetworkBalanceText>
                          {formatTokenAmount(candidate.balance, asset.symbol)} {asset.symbol}
                        </NetworkBalanceText>
                        {selected && <Check size={14} strokeWidth={2} />}
                      </NetworkOption>
                    )
                  })}
                </NetworkMenu>
              )}
            </NetworkPickerWrap>

            <PrimaryBalance data-wallet-balance={network.balance}>
              {formatTokenAmount(network.balance, asset.symbol)}
              <BalanceSymbol>{asset.symbol}</BalanceSymbol>
            </PrimaryBalance>
            <FiatBalance>{formatCurrency(selectedFiatBalance)}</FiatBalance>

            <ActionRow
              style={
                {
                  '--asset-accent': asset.accent,
                  '--action-count':
                    asset.id === 'zec' || asset.id === 'zec-unshielded'
                      ? 4
                      : 3
                } as CSSProperties
              }
            >
              <ActionButton
                type="button"
                data-wallet-action="send"
                onClick={openSend}
              >
                Send
              </ActionButton>
              <ActionButton
                type="button"
                data-wallet-action="receive"
                onClick={() => void openReceive()}
              >
                Receive
              </ActionButton>
              <ActionButton
                type="button"
                data-wallet-action="swap"
                aria-disabled={
                  Boolean(customAsset)
                }
                title={
                  customAsset
                    ? 'Custom asset swaps are not connected yet'
                    : undefined
                }
                onClick={() => {
                  if (customAsset) {
                    triggerToast('Custom asset swaps are not connected yet')
                    return
                  }
                  onOpenSwap(
                    asset.id === 'zec' ? 'zec-zcash'
                      : asset.id === 'zec-unshielded' ? 'zec-unshielded-zcash'
                        : undefined
                  )
                }}
              >
                Swap
              </ActionButton>
              {(asset.id === 'zec' || asset.id === 'zec-unshielded') && (
                <ActionButton
                  type="button"
                  data-wallet-action={
                    asset.id === 'zec' ? 'unshield' : 'shield'
                  }
                  onClick={() =>
                    openZcashPoolTransfer(
                      asset.id === 'zec' ? 'unshield' : 'shield'
                    )
                  }
                >
                  {asset.id === 'zec' ? 'Unshield' : 'Shield'}
                </ActionButton>
              )}
            </ActionRow>
          </AnimatedHeroContent>
        </Hero>

        <PriceChart asset={asset} />

        <Activity>
          <ActivityHeader>
            <ActivityTitleGroup>
              <ActivityTitle>Activity</ActivityTitle>
              <ActivityNetwork>{network.name}</ActivityNetwork>
            </ActivityTitleGroup>
            <TransactionCount
              data-wallet-transaction-count={network.transactions.length}
            >
              {network.transactions.length}{' '}
              {network.transactions.length === 1 ? 'transaction' : 'transactions'}
            </TransactionCount>
          </ActivityHeader>

          <TransactionList key={detailKey}>
            {network.transactions.length === 0 && (
              <EmptyActivity>
                {customAsset
                  ? 'Custom-token history is not indexed.'
                  : 'No on-chain activity returned for this account.'}
              </EmptyActivity>
            )}
            {network.transactions.map((transaction, index) => {
              const received = transaction.direction === 'received'
              const self = transaction.direction === 'self'
              const prefix = received ? '+' : self ? '' : '−'
              const txid = transaction.txid ?? transaction.id

              return (
                <TransactionRow
                  key={transaction.id}
                  data-wallet-transaction-id={txid}
                  style={{ animationDelay: `${Math.min(index, 8) * 45}ms` }}
                >
                  <DirectionIcon data-direction={transaction.direction}>
                    {received ? (
                      <ArrowDownLeft size={16} strokeWidth={1.8} />
                    ) : self ? (
                      <RefreshCw size={15} strokeWidth={1.8} />
                    ) : (
                      <ArrowUpRight size={16} strokeWidth={1.8} />
                    )}
                  </DirectionIcon>
                  <TransactionIdentity>
                    <TransactionPrimary>
                      <TransactionKind>{transaction.direction}</TransactionKind>
                      <StatusBadge>{transaction.status}</StatusBadge>
                      {transaction.replaceable && (
                        <PendingTransactionActions>
                          <PendingTransactionAction
                            type="button"
                            onClick={() =>
                              openEvmPendingAction(txid, 'speed-up')
                            }
                          >
                            Speed up
                          </PendingTransactionAction>
                          <PendingTransactionAction
                            type="button"
                            onClick={() => openEvmPendingAction(txid, 'cancel')}
                          >
                            Cancel
                          </PendingTransactionAction>
                        </PendingTransactionActions>
                      )}
                    </TransactionPrimary>
                    <TransactionMeta>
                      <TransactionMetaText>
                        {formatTransactionDate(transaction.timestamp)} ·{' '}
                        {transaction.counterparty}
                      </TransactionMetaText>
                      <span aria-hidden="true">·</span>
                      <TransactionIdActions
                        onContextMenu={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          void copyTransactionId(txid)
                        }}
                      >
                        {network.id.startsWith('custom-evm-') ? (
                          <TransactionMetaText title={txid}>
                            {formatTransactionId(txid)}
                          </TransactionMetaText>
                        ) : (
                          <TransactionExplorerLink
                            type="button"
                            title={`Open ${txid} in the ${network.name} explorer`}
                            aria-label={`Open transaction ${txid} in the ${network.name} explorer`}
                            onClick={() => void openTransactionExplorer(txid)}
                          >
                            {formatTransactionId(txid)}
                            <ArrowUpRight size={11} strokeWidth={1.9} />
                          </TransactionExplorerLink>
                        )}
                        <TransactionCopyButton
                          type="button"
                          data-copied={copiedTransactionId === txid}
                          title={
                            copiedTransactionId === txid
                              ? 'Copied'
                              : 'Copy transaction ID'
                          }
                          aria-label={`Copy transaction ID ${txid}`}
                          onClick={(event) => {
                            event.stopPropagation()
                            void copyTransactionId(txid)
                          }}
                        >
                          {copiedTransactionId === txid ? (
                            <Check size={11} strokeWidth={2.2} />
                          ) : (
                            <Copy size={11} strokeWidth={1.9} />
                          )}
                        </TransactionCopyButton>
                      </TransactionIdActions>
                    </TransactionMeta>
                  </TransactionIdentity>
                  <TransactionAmounts>
                    <TokenAmount data-direction={transaction.direction}>
                      {prefix}
                      {formatTokenAmount(transaction.amount, asset.symbol)} {asset.symbol}
                    </TokenAmount>
                    <FiatAmount>
                      {prefix}
                      {formatCurrency(transaction.fiatAmount)}
                    </FiatAmount>
                  </TransactionAmounts>
                </TransactionRow>
              )
            })}
          </TransactionList>
        </Activity>
      </Content>

      {toast && (
        <Toast role="status" data-wallet-toast="true">
          {toast}
        </Toast>
      )}

      {walletAction === 'unlock' && (
        <UnlockWalletModal
          status={runtimeStatus}
          titleId="wallet-action-modal-title"
          onUnlocked={handleWalletUnlocked}
          onClose={closeWalletAction}
          onBusyChange={setActionBusy}
        />
      )}

      {walletAction && walletAction !== 'unlock' && (
        <ModalBackdrop
          role="presentation"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget && !actionBusy) {
              closeWalletAction()
            }
          }}
        >
          <Modal
            role="dialog"
            aria-modal="true"
            aria-labelledby="wallet-action-modal-title"
            style={{ '--asset-accent': modalAsset.accent } as CSSProperties}
          >
            <ModalHeader>
              <ModalTitleGroup>
                <AssetIcon assetId={modalAsset.id} size={40} symbol={modalAsset.symbol} accent={modalAsset.accent} logoDataUrl={modalAsset.custom?.logoDataUrl} brandIcon={modalAsset.custom?.metadata.displayBrand === 'gram' ? 'gram' : undefined} />
                <ModalTitle>
                  <strong id="wallet-action-modal-title">{actionTitle}</strong>
                  <span>{modalNetwork.name}</span>
                </ModalTitle>
              </ModalTitleGroup>
              <IconButton
                type="button"
                aria-label="Close"
                disabled={actionBusy}
                onClick={closeWalletAction}
              >
                <X size={17} strokeWidth={1.8} />
              </IconButton>
            </ModalHeader>

            {walletAction === 'receive' && (
              <>
                {actionBusy && <ModalMessage>Deriving receive address…</ModalMessage>}
                {qrCode && <QrImage src={qrCode} alt={`${asset.symbol} receive QR code`} />}
                {receiveAddress && (
                  <>
                    <AddressBox data-wallet-receive-address="true">
                      <HighlightedAddress
                        value={receiveAddress.address}
                        accent={modalAsset.accent}
                      />
                      <CopyButton
                        type="button"
                        aria-label="Copy receive address"
                        onClick={() =>
                          void copyPublicValue(receiveAddress.address)
                        }
                      >
                        <Copy size={15} strokeWidth={1.8} />
                      </CopyButton>
                    </AddressBox>
                  </>
                )}
              </>
            )}

            {walletAction === 'confirm-delete' && pendingDeleteCustom && (
              <>
                <ModalMessage>
                  {pendingDeleteCustom.kind === 'chain'
                    ? `Remove custom chain ${pendingDeleteCustom.label} and its custom tokens from this wallet profile? Funds remain on-chain and can be re-added later.`
                    : `Remove custom token ${pendingDeleteCustom.label} from this wallet profile? Funds remain on-chain and can be re-added later.`}
                </ModalMessage>
                {actionError && <ErrorBox role="alert">{actionError}</ErrorBox>}
                <ModalActions>
                  <ModalButton
                    type="button"
                    disabled={actionBusy}
                    onClick={closeWalletAction}
                  >
                    Cancel
                  </ModalButton>
                  <ModalButton
                    type="button"
                    data-danger="true"
                    disabled={actionBusy}
                    onClick={() => void confirmDeleteCustomAsset()}
                  >
                    {actionBusy
                      ? 'Removing…'
                      : pendingDeleteCustom.kind === 'chain'
                        ? 'Delete chain'
                        : 'Delete coin'}
                  </ModalButton>
                </ModalActions>
              </>
            )}

            {(walletAction === 'send' || walletAction === 'sweep') && !preview && (
              <ModalForm
                onSubmit={(event) =>
                  walletAction === 'send'
                    ? void buildSendPreview(event)
                    : void buildSweepPreview(event)
                }
              >
                {walletAction === 'send' ? (
                  <>
                    <Field>
                      Recipient
                      <RecipientFieldRow>
                        <TextInput
                          data-wallet-recipient="true"
                          value={recipient}
                          spellCheck={false}
                          autoCapitalize="none"
                          placeholder={`${network.name} address`}
                          onChange={(event) => setRecipient(event.target.value)}
                          onContextMenu={(event) =>
                            void pasteClipboardValue(event, setRecipient, 'Recipient')
                          }
                        />
                        {activeProfile !== 'anonymous' &&
                          (activeProfile !== 'main' || agentProfileVisible) && (
                          <AddressBookWrap ref={addressBookRef}>
                            <AddressBookButton
                              type="button"
                              data-open={addressBookOpen}
                              title={`Choose ${
                                activeProfile === 'main' ? 'Agent' : 'Main'
                              } wallet address`}
                              aria-label="Choose linked wallet address"
                              aria-haspopup="menu"
                              aria-expanded={addressBookOpen}
                              onClick={() =>
                                setAddressBookOpen((open) => !open)
                              }
                            >
                              <BookOpen size={17} strokeWidth={1.7} />
                            </AddressBookButton>
                            {addressBookOpen && (
                              <AddressBookMenu
                                role="menu"
                                aria-label="Linked wallet addresses"
                              >
                                <AddressBookItem
                                  type="button"
                                  role="menuitem"
                                  disabled={addressBookBusy}
                                  onClick={() =>
                                    void selectLinkedWalletRecipient()
                                  }
                                >
                                  <AddressBookMark>
                                    <BookOpen size={14} strokeWidth={1.7} />
                                  </AddressBookMark>
                                  <span>
                                    <strong>
                                      {activeProfile === 'main'
                                        ? 'Agent'
                                        : 'Main'}
                                    </strong>
                                    <small>{network.name} address</small>
                                  </span>
                                </AddressBookItem>
                              </AddressBookMenu>
                            )}
                          </AddressBookWrap>
                        )}
                      </RecipientFieldRow>
                    </Field>
                    <Field>
                      Amount
                      <AmountFieldRow>
                        <TextInput
                          data-wallet-amount="true"
                          value={amount}
                          inputMode="decimal"
                          placeholder={`0 ${asset.symbol}`}
                          onChange={(event) => {
                            setSendMax(false)
                            setAmount(event.target.value)
                          }}
                          onContextMenu={(event) =>
                            void pasteClipboardValue(
                              event,
                              (value) => {
                                setSendMax(false)
                                setAmount(value)
                              },
                              'Amount'
                            )
                          }
                        />
                        {sendMaxAvailable && (
                          <SendMaxButton
                            type="button"
                            data-wallet-send-max="true"
                            aria-pressed={sendMax}
                            disabled={
                              actionBusy ||
                              !Number.isFinite(network.balance) ||
                              network.balance <= 0
                            }
                            title={
                              isNativeEvmAsset
                                ? 'Use the live balance minus the reviewed maximum network fee'
                                : 'Use the full live token balance; network gas is paid separately'
                            }
                            onClick={() => {
                              if (
                                !Number.isFinite(network.balance) ||
                                network.balance <= 0
                              ) {
                                return
                              }
                              setSendMax(true)
                              setAmount(formatPlainDecimal(network.balance))
                              setActionError(null)
                            }}
                          >
                            Max
                          </SendMaxButton>
                        )}
                      </AmountFieldRow>
                    </Field>
                    {sendMax && (
                      <ModalMessage data-wallet-send-max-note="true">
                        {isNativeEvmAsset
                          ? 'Max uses the live balance and reserves the reviewed maximum gas fee. If the network charges less, that difference remains in this wallet.'
                          : `Max uses the live ${asset.symbol} balance. Network gas is paid separately.`}
                      </ModalMessage>
                    )}
                    {network.feeBalance && (
                      <ModalMessage>
                        Network fees use {network.feeBalance.symbol}.{' '}
                        {formatTokenAmount(
                          network.feeBalance.balance,
                          network.feeBalance.symbol
                        )}{' '}
                        {network.feeBalance.symbol} available.
                      </ModalMessage>
                    )}
                  </>
                ) : (
                  <>
                    <ModalMessage>
                      Sweep all spendable {asset.symbol} controlled by an external private
                      key into this ARX wallet. This does not merge recovery phrases.
                    </ModalMessage>
                    <Field>
                      {network.id.startsWith('bitcoin-') ||
                      isUtxoProductNetworkId(apiNetworkId)
                        ? `${asset.symbol} WIF private key`
                        : network.id === 'solana'
                          ? 'Solana base58 secret key'
                          : 'EVM hex private key'}
                      <SecretInput
                        value={sourceSecret}
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        placeholder="Private key"
                        onChange={(event) => setSourceSecret(event.target.value)}
                      />
                    </Field>
                  </>
                )}
                {actionError && <ErrorBox role="alert">{actionError}</ErrorBox>}
                <ModalButton
                  type="submit"
                  data-primary="true"
                  data-wallet-review="true"
                  disabled={
                    actionBusy ||
                    (walletAction === 'send'
                      ? recipient.trim().length === 0 || amount.trim().length === 0
                      : sourceSecret.trim().length === 0)
                  }
                >
                  {actionBusy ? 'Building exact preview…' : 'Review transaction'}
                </ModalButton>
              </ModalForm>
            )}

            {(walletAction === 'speed-up' ||
              walletAction === 'cancel-transaction') &&
              !preview && (
                <>
                  {actionBusy && (
                    <ModalMessage>Checking the pending nonce and current fee…</ModalMessage>
                  )}
                  {actionError && <ErrorBox role="alert">{actionError}</ErrorBox>}
                </>
              )}

            {(walletAction === 'shield' || walletAction === 'unshield') &&
              !preview && (
                <>
                  {actionBusy && (
                    <ModalMessage>
                      Building the exact all-funds Zcash conversion…
                    </ModalMessage>
                  )}
                  {actionError && <ErrorBox role="alert">{actionError}</ErrorBox>}
                </>
              )}

            {(walletAction === 'send' ||
              walletAction === 'sweep' ||
              walletAction === 'speed-up' ||
              walletAction === 'cancel-transaction' ||
              walletAction === 'shield' ||
              walletAction === 'unshield') &&
              preview && (
              <>
                <Preview data-wallet-preview="true">
                  <PreviewRow>
                    <span>From</span>
                    <HighlightedAddress
                      value={preview.from}
                      accent={modalAsset.accent}
                    />
                  </PreviewRow>
                  <PreviewRow>
                    <span>To</span>
                    <HighlightedAddress
                      value={preview.to}
                      accent={modalAsset.accent}
                    />
                  </PreviewRow>
                  <PreviewRow>
                    <span>Amount</span>
                    <span>
                      {preview.amount} {modalAsset.symbol}
                    </span>
                  </PreviewRow>
                  <PreviewRow>
                    <span>
                      {walletAction === 'shield' || walletAction === 'unshield'
                        ? 'Fee'
                        : 'Max fee'}
                    </span>
                    <span>
                      {preview.feeAmount} {preview.feeSymbol}
                    </span>
                  </PreviewRow>
                  {preview.networkId !== 'monero-mainnet' && (
                    <PreviewRow>
                      <span>Expires</span>
                      <span>{new Date(preview.expiresAt).toLocaleTimeString()}</span>
                    </PreviewRow>
                  )}
                </Preview>
                <WarningList>
                  {preview.warnings.map((warning, index) => (
                    <Warning key={`${index}:${warning}`}>
                      <AlertTriangle size={14} strokeWidth={1.8} />
                      {warning}
                    </Warning>
                  ))}
                </WarningList>
                {actionError && <ErrorBox role="alert">{actionError}</ErrorBox>}
                <ModalActions>
                  <ModalButton type="button" disabled={actionBusy} onClick={discardPreview}>
                    Back
                  </ModalButton>
                  <ModalButton
                    type="button"
                    data-primary="true"
                    data-wallet-confirm="true"
                    disabled={actionBusy}
                    onClick={() => void confirmPreview()}
                  >
                    {actionBusy
                      ? 'Broadcasting…'
                      : walletAction === 'speed-up'
                          ? 'Sign and speed up'
                          : walletAction === 'cancel-transaction'
                            ? 'Sign and cancel'
                            : 'Sign and broadcast'}
                  </ModalButton>
                </ModalActions>
              </>
            )}

            {(walletAction === 'private-key' || walletAction === 'xpub') && (
              <>
                {walletAction === 'private-key' &&
                  runtimeStatus?.storageMode === 'password' &&
                  !revealedSecret && (
                    <ModalForm
                      onSubmit={(event) =>
                        void submitPrivateKeyExportPassword(event)
                      }
                    >
                      <ModalMessage>
                        Enter your wallet password to reveal this account’s private key.
                      </ModalMessage>
                      <Field>
                        Password
                        <PasswordFieldWrap>
                          <PasswordTextInput
                            type={showExportPassword ? 'text' : 'password'}
                            value={exportPassword}
                            autoFocus
                            autoComplete="current-password"
                            disabled={actionBusy}
                            placeholder="Enter wallet password"
                            onChange={(event) =>
                              setExportPassword(event.target.value)
                            }
                          />
                          <PasswordRevealButton
                            type="button"
                            aria-label={
                              showExportPassword
                                ? 'Hide password'
                                : 'Show password'
                            }
                            onClick={() =>
                              setShowExportPassword((visible) => !visible)
                            }
                          >
                            {showExportPassword ? (
                              <EyeOff size={16} strokeWidth={1.7} />
                            ) : (
                              <Eye size={16} strokeWidth={1.7} />
                            )}
                          </PasswordRevealButton>
                        </PasswordFieldWrap>
                      </Field>
                      {actionError && <ErrorBox role="alert">{actionError}</ErrorBox>}
                      <ModalButton
                        type="submit"
                        data-primary="true"
                        disabled={actionBusy || exportPassword.length === 0}
                      >
                        {actionBusy ? 'Deriving…' : 'Reveal private key'}
                      </ModalButton>
                    </ModalForm>
                  )}
                {actionBusy &&
                  !(
                    walletAction === 'private-key' &&
                    runtimeStatus?.storageMode === 'password' &&
                    !revealedSecret
                  ) && <ModalMessage>Deriving account material…</ModalMessage>}
                {revealedSecret && (
                  <>
                    <WarningList>
                      <Warning>
                        {walletAction === 'private-key' ? (
                          <AlertTriangle size={14} strokeWidth={1.8} />
                        ) : (
                          <ShieldCheck size={14} strokeWidth={1.8} />
                        )}
                        {walletAction === 'private-key'
                          ? 'Anyone with this value can spend the funds for this account. Do not paste it into a website or chat.'
                          : 'An xPub cannot spend funds, but it reveals this account’s addresses and transaction history.'}
                      </Warning>
                    </WarningList>
                    <AddressBox>
                      <SecretText>{revealedSecret}</SecretText>
                      <CopyButton
                        type="button"
                        aria-label={`Copy ${walletAction === 'xpub' ? 'xPub' : 'private key'}`}
                        onClick={() =>
                          walletAction === 'private-key'
                            ? void copyPrivateKeyValue(revealedSecret)
                            : void copyPublicValue(revealedSecret)
                        }
                      >
                        <Copy size={15} strokeWidth={1.8} />
                      </CopyButton>
                    </AddressBox>
                    {walletAction === 'private-key' && privateKeyCopiedNotice && (
                      <ClipboardNotice role="status">
                        Copied to clipboard. Clipboard will automatically clear in 30 seconds if unchanged.
                      </ClipboardNotice>
                    )}
                  </>
                )}
              </>
            )}

            {actionError &&
              (walletAction === 'receive' ||
                walletAction === 'xpub' ||
                (walletAction === 'private-key' &&
                  (runtimeStatus?.storageMode !== 'password' ||
                    Boolean(revealedSecret)))) && (
              <ErrorBox role="alert">{actionError}</ErrorBox>
            )}
          </Modal>
        </ModalBackdrop>
      )}
    </Detail>
  )
}
