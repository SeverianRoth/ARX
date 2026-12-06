import { styled } from '@linaria/react'
import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  Check,
  Clock3,
  Copy,
  History,
  LockKeyhole,
  RefreshCw,
  Send,
  ShieldCheck,
  TriangleAlert
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type {
  AnonymousFundingOperation,
  AnonymousFundingPreview,
  AnonymousFundingSourceAsset,
  AnonymousPrivateAsset,
  AnonymousPrivateOperation,
  AnonymousPrivateOperationPreview,
  AnonymousRailgunHistoryItem,
  AnonymousRailgunStatus,
  WithdrawalActivityReport
} from '../../../shared/privacy'
import type { OperationalWalletProfileKind } from '../../../shared/wallet'
import { stripIpcErrorPrefix } from '../features/ipcError'
import { formatPlainDecimal, formatTokenAmount } from '../features/wallet/format'
import {
  selectPortfolioRefreshing,
  selectRuntimeError,
  selectWalletAssets
} from '../features/wallet/selectors'
import { useAppSelector } from '../hooks'
import {
  formatAtomicAmount,
  privateHistoryCanLoad,
  privateOperationStageLabel,
  privateScanLabel,
  privateTransferPoiAvailabilityLabel,
  privateTransferProgress,
  privateTransferStageLabel,
  privateUsdtBucketTotals
} from '../features/privacy/privateTransferPresentation'

const Page = styled.main`
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: #000;
`

const Inner = styled.div`
  width: min(1120px, calc(100% - 52px));
  margin: 0 auto;
  padding: 28px 0 72px;
  animation: detail-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const Header = styled.header`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 16px;
  padding-bottom: 24px;
  border-bottom: 1px solid #191919;
`

const AssetHeading = styled.div`
  min-width: 0;
`

const Context = styled.div`
  display: flex;
  align-items: center;
  gap: 7px;
  color: #a78bfa;
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.085em;
  text-transform: uppercase;
`

const Title = styled.h1`
  margin: 7px 0 0;
  color: #ededed;
  font-size: 27px;
  font-weight: 610;
  letter-spacing: -0.045em;
`

const Subtitle = styled.p`
  margin: 7px 0 0;
  color: #737373;
  font-size: 12px;
  line-height: 1.5;
`

const SharedBadge = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 11px;
  border: 1px solid rgb(167 139 250 / 27%);
  border-radius: 11px;
  color: #c4b5fd;
  background: rgb(167 139 250 / 7%);
  font-size: 10px;
  font-weight: 590;
`

const BalanceArea = styled.section`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 24px;
  padding: 27px 0 23px;
`

const BalanceLabel = styled.div`
  color: #737373;
  font-size: 11px;
`

const Balance = styled.div`
  margin-top: 6px;
  color: #ededed;
  font-size: clamp(30px, 4vw, 44px);
  font-weight: 570;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.05em;
`

const BalanceSymbol = styled.span`
  margin-left: 9px;
  color: #8a8a8a;
  font-size: 14px;
  font-weight: 580;
  letter-spacing: 0;
`

const BucketLine = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 13px;
  margin-top: 9px;
  color: #666;
  font-size: 10px;
  font-variant-numeric: tabular-nums;

  strong {
    color: #a1a1a1;
    font-weight: 570;
  }
`

const Address = styled.button`
  max-width: 270px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 9px;
  padding: 10px 11px;
  border: 1px solid #242424;
  border-radius: 11px;
  color: #8a8a8a;
  background: #050505;
  font-family: 'Geist Mono Variable', monospace;
  font-size: 10px;

  span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &:hover:not(:disabled) {
    color: #ededed;
    border-color: #414141;
  }

  &:disabled {
    opacity: 0.45;
  }
`

const Actions = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding-bottom: 23px;
`

const ActionButton = styled.button`
  min-height: 62px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  border: 1px solid #242424;
  border-radius: 13px;
  color: #cfcfcf;
  background: #050505;
  font-size: 12px;
  font-weight: 590;
  transition: border-color 140ms ease, background-color 140ms ease;

  &:hover:not(:disabled) {
    border-color: #414141;
    background: #0b0b0b;
  }

  &[data-active='true'] {
    border-color: rgb(0 110 254 / 64%);
    color: #fff;
    background: rgb(0 110 254 / 10%);
  }

  &:disabled {
    cursor: default;
    opacity: 0.38;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const ActionPanel = styled.section`
  margin-bottom: 22px;
  padding: 20px;
  border: 1px solid #242424;
  border-radius: 17px;
  background: #030303;
`

const PanelHeader = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
`

const PanelTitle = styled.h2`
  margin: 0;
  color: #ededed;
  font-size: 16px;
  font-weight: 590;
  letter-spacing: -0.025em;
`

const PanelMeta = styled.div`
  margin-top: 5px;
  color: #737373;
  font-size: 11px;
`

const CloseAction = styled.button`
  border: 0;
  color: #737373;
  background: transparent;
  font-size: 11px;

  &:hover:not(:disabled) { color: #ededed; }
  &:disabled { cursor: default; opacity: 0.4; }
`

const FormGrid = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(260px, 0.7fr);
  align-items: end;
  gap: 12px;
`

const Field = styled.label`
  display: grid;
  gap: 7px;
  color: #8a8a8a;
  font-size: 10px;
  font-weight: 580;
`

const FieldHeader = styled.span`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
`

const Available = styled.span`
  color: #737373;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  font-weight: 500;
`

const PublicBalances = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 7px 15px;
  margin: 11px 0 12px;
  color: #737373;
  font-size: 10px;
  font-variant-numeric: tabular-nums;

  strong {
    color: #cfcfcf;
    font-weight: 580;
  }
`

const InputWrap = styled.div`
  min-height: 52px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 10px;
  padding: 0 13px;
  border: 1px solid #292929;
  border-radius: 12px;
  background: #000;

  &:focus-within { border-color: #525252; }
`

const Input = styled.input`
  min-width: 0;
  border: 0;
  outline: 0;
  color: #ededed;
  background: transparent;
  font-size: 17px;
  font-weight: 550;

  &::placeholder { color: #414141; }
`

const InputUnit = styled.span`
  color: #8a8a8a;
  font-size: 11px;
  font-weight: 620;
`

const MaxButton = styled.button`
  height: 28px;
  padding: 0 9px;
  border: 1px solid #303030;
  border-radius: 8px;
  color: #c4b5fd;
  background: #111016;
  font-size: 9px;
  font-weight: 650;

  &:hover:not(:disabled) {
    color: #fff;
    border-color: #6d5a98;
  }

  &:disabled { opacity: 0.38; }
`

const SourceToggle = styled.div`
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 3px;
  border: 1px solid #242424;
  border-radius: 10px;
  background: #000;
`

const SourceButton = styled.button`
  height: 33px;
  padding: 0 18px;
  border: 0;
  border-radius: 7px;
  color: #737373;
  background: transparent;
  font-size: 11px;
  font-weight: 590;

  &[data-active='true'] {
    color: #ededed;
    background: #181818;
  }

  &:disabled {
    cursor: default;
    opacity: 0.45;
  }
`

const PrimaryButton = styled.button`
  min-height: 52px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border: 0;
  border-radius: 12px;
  color: #fff;
  background: #006efe;
  font-size: 12px;
  font-weight: 630;

  &:hover:not(:disabled) { background: #167cff; }
  &:disabled { cursor: default; opacity: 0.38; }
`

const Preview = styled.div`
  display: grid;
  gap: 1px;
  margin-top: 15px;
  overflow: hidden;
  border: 1px solid #242424;
  border-radius: 12px;
  background: #242424;
`

const PreviewRow = styled.div`
  min-height: 43px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 14px;
  padding: 9px 12px;
  background: #070707;
  color: #737373;
  font-size: 10px;

  strong {
    max-width: 650px;
    overflow-wrap: anywhere;
    color: #ededed;
    font-size: 11px;
    font-weight: 570;
    text-align: right;
  }
`

const ErrorBox = styled.div`
  margin-top: 13px;
  padding: 11px 12px;
  border: 1px solid rgb(241 51 66 / 34%);
  border-radius: 10px;
  color: #f16772;
  background: rgb(241 51 66 / 5%);
  font-size: 11px;
  line-height: 1.45;

  details { margin-top: 7px; color: #9a5a60; }
  summary { cursor: pointer; }
`

const Tabs = styled.div`
  display: flex;
  gap: 4px;
  margin-bottom: 16px;
  padding: 4px;
  border: 1px solid #191919;
  border-radius: 12px;
  background: #030303;
`

const Tab = styled.button`
  min-width: 170px;
  height: 39px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border: 0;
  border-radius: 9px;
  color: #737373;
  background: transparent;
  font-size: 12px;
  font-weight: 590;

  &[data-active='true'] {
    color: #ededed;
    background: #181818;
  }
`

const Section = styled.section`
  margin-top: 14px;
  padding: 19px;
  border: 1px solid #191919;
  border-radius: 17px;
  background: #000;
`

const SectionHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 15px;
`

const SectionTitle = styled.h2`
  margin: 0;
  color: #ededed;
  font-size: 14px;
  font-weight: 590;
`

const QuietButton = styled.button`
  display: flex;
  align-items: center;
  gap: 6px;
  border: 0;
  color: #737373;
  background: transparent;
  font-size: 10px;

  &:hover:not(:disabled) { color: #ededed; }
  &:disabled { opacity: 0.4; }
`

const ActivityGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
`

const ActivityCard = styled.div`
  padding: 14px;
  border: 1px solid #292929;
  border-radius: 12px;
  background: #050505;

  &[data-tone='red'] { border-color: rgb(241 51 66 / 43%); }
  &[data-tone='yellow'] { border-color: rgb(245 158 11 / 44%); }
  &[data-tone='green'] { border-color: rgb(0 173 58 / 46%); }
`

const Denomination = styled.div`
  color: #ededed;
  font-size: 17px;
  font-weight: 590;
`

const ActivityCount = styled.div`
  margin-top: 7px;
  color: #8a8a8a;
  font-size: 10px;

  strong { color: #ededed; font-size: 14px; }
`

const Tone = styled.div`
  margin-top: 9px;
  color: #f16772;
  font-size: 10px;
  font-weight: 630;

  &[data-tone='yellow'] { color: #f0b44d; }
  &[data-tone='green'] { color: #30c667; }
`

const List = styled.div`
  display: grid;
  gap: 8px;
`

const HistoryRow = styled.div`
  min-height: 58px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 16px;
  padding: 10px 12px;
  border: 1px solid #191919;
  border-radius: 11px;
  background: #030303;
`

const RowTitle = styled.div`
  color: #ededed;
  font-size: 11px;
  font-weight: 580;
`

const RowMeta = styled.div`
  margin-top: 5px;
  overflow: hidden;
  color: #666;
  font-size: 9px;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const RowAmount = styled.div`
  color: #d4d4d4;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
`

const OperationCard = styled.div`
  padding: 13px;
  border: 1px solid #202020;
  border-radius: 12px;
  background: #030303;
`

const OperationHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: #ededed;
  font-size: 11px;
  font-weight: 580;
`

const OperationStatus = styled.span`
  color: #8a8a8a;
  font-size: 10px;
  font-weight: 520;

  &[data-success='true'] { color: #30c667; }
  &[data-failed='true'] { color: #f16772; }
`

const Progress = styled.div`
  height: 3px;
  margin-top: 10px;
  overflow: hidden;
  border-radius: 99px;
  background: #202020;

  div {
    height: 100%;
    border-radius: inherit;
    background: #a78bfa;
  }
`

const OperationMeta = styled.div`
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-top: 8px;
  color: #666;
  font-size: 9px;
`

const PoiAvailability = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  color: #a78bfa;
  font-size: 10px;
  font-variant-numeric: tabular-nums;

  &[data-ready='true'] { color: #30c667; }
  &[data-failed='true'] { color: #f16772; }
`

const Empty = styled.div`
  display: grid;
  place-items: center;
  min-height: 130px;
  padding: 24px;
  border: 1px dashed #242424;
  border-radius: 12px;
  color: #666;
  font-size: 11px;
  line-height: 1.5;
  text-align: center;
`

const Note = styled.div`
  margin-top: 12px;
  color: #666;
  font-size: 9px;
  line-height: 1.5;
`

const POLL_MS = 8_000
const ETH_SHIELD_FEE_RESERVE = 0.002

// UI-HIDDEN PRIVATE CONVERSION: keep `swap` in this internal state machine so
// existing reviewed operations and a future advanced-mode button can reuse the
// exact retained backend. The ordinary 0zk action row intentionally does not
// expose it; see railgunPrivateSwap.ts for the complete execution boundary.
type AssetAction = 'shield' | 'send' | 'swap' | 'out'
type ViewTab = 'activity' | 'route'
type ShieldOutReceiveAsset = 'usdt' | 'eth'

interface PrivateAssetViewProps {
  activeProfile: OperationalWalletProfileKind
  asset: AnonymousPrivateAsset
  unlocked: boolean
  onBack: () => void
  onTransactionFlowChange: (active: boolean) => void
}

function displayError(error: unknown): { summary: string; detail: string } {
  const detail = stripIpcErrorPrefix(error, 'The private action failed')
  const missingRuntimeDependency =
    /Cannot find module ['"]\.\/get-arguments-with-directives\.js['"]/u.test(detail)
  const firstLine = detail.split('\n')[0].trim()
  return {
    summary: missingRuntimeDependency
      ? 'The packaged private runtime is incomplete'
      : firstLine.split(/\.\s/u)[0].slice(0, 180) || 'The private action failed',
    detail
  }
}

function positiveDecimal(value: string): boolean {
  return /^\d+(?:\.\d+)?$/u.test(value) && Number(value) > 0
}

function decimalInput(value: number, maximumFractionDigits: number): string {
  if (!Number.isFinite(value) || value <= 0) return ''
  const formatted = formatPlainDecimal(value, maximumFractionDigits)
  return formatted === '0' ? '' : formatted
}

function decimalAtomic(value: string, decimals: number): bigint | null {
  if (!/^\d+(?:\.\d+)?$/u.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  if (fraction.length > decimals) return null
  return BigInt(whole) * (10n ** BigInt(decimals)) +
    BigInt(fraction.padEnd(decimals, '0') || '0')
}

function isoTime(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function newestUpdatedFirst(
  left: { readonly updatedAt: string },
  right: { readonly updatedAt: string }
): number {
  return isoTime(right.updatedAt) - isoTime(left.updatedAt)
}

function newestHistoryFirst(
  left: AnonymousRailgunHistoryItem,
  right: AnonymousRailgunHistoryItem
): number {
  const leftTime = left.timestamp ? isoTime(left.timestamp) : 0
  const rightTime = right.timestamp ? isoTime(right.timestamp) : 0
  if (leftTime !== rightTime) return rightTime - leftTime
  return (right.blockNumber ?? 0) - (left.blockNumber ?? 0)
}

function profileLabel(profile: OperationalWalletProfileKind): string {
  return `${profile[0].toUpperCase()}${profile.slice(1)}`
}

function historyTouchesAsset(
  item: AnonymousRailgunHistoryItem,
  asset: AnonymousPrivateAsset
): boolean {
  return [item.received, item.sent, item.unshielded, item.change]
    .some((amounts) => amounts.some((amount) => amount.asset === asset))
}

function operationTouchesAsset(
  operation: AnonymousPrivateOperation,
  asset: AnonymousPrivateAsset
): boolean {
  return operation.preview.inputAsset === asset ||
    operation.preview.outputAsset === asset
}

function historyAmount(
  item: AnonymousRailgunHistoryItem,
  asset: AnonymousPrivateAsset
): { amount: bigint; sign: '+' | '-' | '' } {
  const sum = (values: AnonymousRailgunHistoryItem['received']) => values
    .filter((value) => value.asset === asset)
    .reduce((total, value) => total + BigInt(value.amountAtomic), 0n)
  const incoming = sum(item.received)
  const outgoing = sum(item.sent) + sum(item.unshielded)
  if (incoming > 0n) return { amount: incoming, sign: '+' }
  if (outgoing > 0n) return { amount: outgoing, sign: '-' }
  const change = sum(item.change)
  return { amount: change, sign: '' }
}

function operationName(kind: AnonymousPrivateOperation['kind']): string {
  const names: Record<AnonymousPrivateOperation['kind'], string> = {
    'private-usdt-to-weth': 'Swap to 0zk ETH',
    'private-weth-to-usdt': 'Swap to 0zk USDT',
    'private-usdt-transfer': 'Private 0zk USDT send',
    'private-weth-transfer': 'Private 0zk ETH send',
    usdt: 'Shield out USDT',
    'weth-to-native-eth': 'Shield out ETH',
    'usdt-to-native-eth': 'Shield out USDT to ETH'
  }
  return names[kind]
}

type AssetActivityEntry =
  | {
      readonly type: 'history'
      readonly item: AnonymousRailgunHistoryItem
      readonly sortTime: number
      readonly sortBlock: number
    }
  | {
      readonly type: 'operation'
      readonly operation: AnonymousPrivateOperation
      readonly sortTime: number
      readonly sortBlock: number
    }

function newestActivityFirst(
  left: AssetActivityEntry,
  right: AssetActivityEntry
): number {
  if (left.sortTime !== right.sortTime) return right.sortTime - left.sortTime
  return right.sortBlock - left.sortBlock
}

function PoiAvailabilityLine({
  operation
}: {
  operation: AnonymousFundingOperation
}): React.JSX.Element {
  const needsCountdown =
    operation.stage === 'shield-confirmed' ||
    operation.stage === 'poi-standby'
  const [nowMilliseconds, setNowMilliseconds] = useState(() => Date.now())

  useEffect(() => {
    if (!needsCountdown) return
    const tick = (): void => {
      if (!document.hidden) setNowMilliseconds(Date.now())
    }
    tick()
    const timer = window.setInterval(tick, 1_000)
    const onVisibilityChange = (): void => tick()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [needsCountdown])

  return (
    <PoiAvailability
      data-ready={operation.stage === 'spendable'}
      data-failed={operation.stage === 'failed'}
    >
      <Clock3 size={12} />
      {privateTransferPoiAvailabilityLabel(operation, nowMilliseconds)}
      {operation.eligibilityBlock
        ? ` · eligibility block ${operation.eligibilityBlock}`
        : ''}
    </PoiAvailability>
  )
}

export function PrivateAssetView({
  activeProfile,
  asset,
  unlocked,
  onBack,
  onTransactionFlowChange
}: PrivateAssetViewProps): React.JSX.Element {
  const publicAssets = useAppSelector(selectWalletAssets)
  const portfolioRefreshing = useAppSelector(selectPortfolioRefreshing)
  const publicWalletError = useAppSelector(selectRuntimeError)
  const isUsdt = asset === '0zk-usdt'
  const decimals = isUsdt ? 6 : 18
  const symbol = isUsdt ? '0zk USDT' : '0zk ETH'
  const publicSymbol = isUsdt ? 'USDT' : 'ETH'
  const [tab, setTab] = useState<ViewTab>('activity')
  const [action, setAction] = useState<AssetAction | null>(null)
  const [sourceAsset, setSourceAsset] =
    useState<AnonymousFundingSourceAsset>(isUsdt ? 'usdt' : 'eth')
  const [shieldOutReceiveAsset, setShieldOutReceiveAsset] =
    useState<ShieldOutReceiveAsset>(isUsdt ? 'usdt' : 'eth')
  const [amount, setAmount] = useState('')
  const [recipient, setRecipient] = useState('')
  const [fundingPreview, setFundingPreview] =
    useState<AnonymousFundingPreview | null>(null)
  const [privatePreview, setPrivatePreview] =
    useState<AnonymousPrivateOperationPreview | null>(null)
  const [status, setStatus] = useState<AnonymousRailgunStatus | null>(null)
  const [activity, setActivity] = useState<WithdrawalActivityReport | null>(null)
  const [history, setHistory] = useState<readonly AnonymousRailgunHistoryItem[]>([])
  const [fundingOperations, setFundingOperations] =
    useState<readonly AnonymousFundingOperation[]>([])
  const [privateOperations, setPrivateOperations] =
    useState<readonly AnonymousPrivateOperation[]>([])
  const [busy, setBusy] = useState<'refresh' | 'review' | 'authorize' | null>(null)
  const [error, setError] = useState<{ summary: string; detail: string } | null>(null)
  const [loadError, setLoadError] =
    useState<{ summary: string; detail: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const loadInFlight = useRef<Map<AnonymousPrivateAsset, Promise<void>>>(new Map())
  const mountedRef = useRef(true)
  const activeAssetRef = useRef<AnonymousPrivateAsset>(asset)
  const reviewRequestIdRef = useRef(0)
  const busyRef = useRef<'refresh' | 'review' | 'authorize' | null>(null)
  const copyAddressTimerRef = useRef<number | null>(null)

  activeAssetRef.current = asset
  busyRef.current = busy

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reviewRequestIdRef.current += 1
      if (copyAddressTimerRef.current !== null) {
        window.clearTimeout(copyAddressTimerRef.current)
        copyAddressTimerRef.current = null
      }
      onTransactionFlowChange(false)
    }
  }, [onTransactionFlowChange])

  const load = useCallback((strict = false): Promise<void> => {
    const existing = loadInFlight.current.get(asset)
    if (existing) return existing
    const targetAsset = asset
    const isCurrent = (): boolean =>
      mountedRef.current && activeAssetRef.current === targetAsset
    const task = (async (): Promise<void> => {
      let nextLoadError: { summary: string; detail: string } | null = null
      let statusFailure: unknown | null = null
      let nextStatus: AnonymousRailgunStatus | null = null
      try {
        nextStatus = await window.arxAnonymous.getStatus()
        if (!isCurrent()) return
        setStatus(nextStatus)
        if (nextStatus.error) {
          nextLoadError = displayError(new Error(nextStatus.error))
        } else if (nextStatus.phase === 'error') {
          nextLoadError = displayError(
            new Error('The shared 0zk runtime could not start')
          )
        }
      } catch (error) {
        if (!isCurrent()) return
        statusFailure = error
        nextLoadError = displayError(error)
      }
      // The official RAILGUN initialization command owns the worker queue until
      // its first full history scan completes. Requesting private history while
      // that command is still running waits behind the scan and prevents this
      // view's status poll from observing subsequent progress callbacks.
      const historyRequest = privateHistoryCanLoad(nextStatus)
        ? window.arxAnonymous.getPrivateHistory()
        : Promise.resolve(null)
      const secondaryResults = Promise.allSettled([
        window.arxAnonymous.getWithdrawalActivity(targetAsset),
        historyRequest,
        window.arxAnonymous.listPrivateOperations(),
        window.arxPrivateTransfer.listOperations()
      ])
      const results = await secondaryResults
      if (!isCurrent()) return
      if (results[0].status === 'fulfilled') setActivity(results[0].value ?? null)
      if (results[1].status === 'fulfilled' && results[1].value !== null) {
        setHistory(results[1].value)
      }
      if (results[2].status === 'fulfilled') setPrivateOperations(results[2].value)
      if (results[3].status === 'fulfilled') setFundingOperations(results[3].value)
      const failure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      )
      setLoadError(nextLoadError ?? (failure ? displayError(failure.reason) : null))
      if (strict && (statusFailure !== null || failure)) {
        throw statusFailure ?? failure?.reason
      }
    })()
    loadInFlight.current.set(targetAsset, task)
    const clear = (): void => {
      if (loadInFlight.current.get(targetAsset) === task) {
        loadInFlight.current.delete(targetAsset)
      }
    }
    void task.then(clear, clear)
    return task
  }, [asset])

  useEffect(() => {
    reviewRequestIdRef.current += 1
    setAction(null)
    setSourceAsset(isUsdt ? 'usdt' : 'eth')
    setShieldOutReceiveAsset(isUsdt ? 'usdt' : 'eth')
    setAmount('')
    setRecipient('')
    setFundingPreview(null)
    setPrivatePreview(null)
    setActivity(null)
    setError(null)
    setLoadError(null)
    void load().catch(() => undefined)
  }, [asset, isUsdt, load])

  useEffect(() => {
    if (!unlocked) return
    const poll = (): void => {
      if (!document.hidden) void load().catch(() => undefined)
    }
    const timer = window.setInterval(poll, POLL_MS)
    const onVisibilityChange = (): void => poll()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [load, unlocked])

  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (busyRef.current !== null || document.querySelector('[role="dialog"]')) {
          return
        }
        event.preventDefault()
        onBack()
      }
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [onBack])

  const buckets = useMemo(() => {
    const selected = isUsdt ? status?.balances : status?.wethBalances
    return selected ? privateUsdtBucketTotals(selected) : null
  }, [isUsdt, status])
  const privateBalanceAvailable = Boolean(
    status?.initialized && status.networkReady && status.balancesLoaded
  )
  const assetHistory = useMemo(
    () => history
      .filter((item) => historyTouchesAsset(item, asset))
      .sort(newestHistoryFirst),
    [asset, history]
  )
  const assetPrivateOperations = useMemo(
    () => privateOperations
      .filter((item) => operationTouchesAsset(item, asset))
      .sort(newestUpdatedFirst),
    [asset, privateOperations]
  )
  const assetFundingOperations = useMemo(
    () => fundingOperations
      .filter((item) => item.terminalAsset === asset)
      .sort(newestUpdatedFirst),
    [asset, fundingOperations]
  )
  const assetActivity = useMemo(() => {
    const historyTransactionIds = new Set(
      assetHistory.flatMap((item) => [item.id, item.txid])
        .map((value) => value.toLowerCase())
    )
    const journalOnlyOperations = assetPrivateOperations.filter((operation) => {
      const reconciledTransactionIds = [
        operation.publicTransactionHash,
        ...(operation.settledPrivateHistoryTxids ?? [])
      ].filter((value): value is string => Boolean(value))
      return !reconciledTransactionIds.some((value) =>
        historyTransactionIds.has(value.toLowerCase())
      )
    })
    return [
      ...assetHistory.map((item): AssetActivityEntry => ({
        type: 'history',
        item,
        sortTime: item.timestamp ? isoTime(item.timestamp) : 0,
        sortBlock: item.blockNumber ?? 0
      })),
      ...journalOnlyOperations.map((operation): AssetActivityEntry => ({
        type: 'operation',
        operation,
        sortTime: isoTime(operation.updatedAt),
        sortBlock: operation.blockNumber ?? 0
      }))
    ].sort(newestActivityFirst)
  }, [assetHistory, assetPrivateOperations])
  const publicEthBalance = useMemo(
    () =>
      publicAssets
        .find((item) => item.id === 'eth')
        ?.networks.find((network) => network.id === 'ethereum')?.balance ?? 0,
    [publicAssets]
  )
  const publicUsdtBalance = useMemo(
    () =>
      publicAssets
        .find((item) => item.id === 'usdt')
        ?.networks.find((network) => network.id === 'ethereum')?.balance ?? 0,
    [publicAssets]
  )
  const shieldSourceAsset = isUsdt ? sourceAsset : 'eth'
  const publicSourceBalance = shieldSourceAsset === 'usdt'
    ? publicUsdtBalance
    : publicEthBalance
  const maxShieldBalance = shieldSourceAsset === 'eth'
    ? Math.max(0, publicEthBalance - ETH_SHIELD_FEE_RESERVE)
    : publicUsdtBalance
  const maxShieldAmount = decimalInput(
    maxShieldBalance,
    shieldSourceAsset === 'usdt' ? 6 : 18
  )
  const privateSpendableAtomic = buckets?.spendableAtomic ?? '0'
  const amountAtomic = action === 'shield'
    ? null
    : decimalAtomic(amount, decimals)
  const amountWithinBalance = action === 'shield'
    ? Number(amount) <= maxShieldBalance
    : amountAtomic !== null && amountAtomic <= BigInt(privateSpendableAtomic)
  const privateRuntimeReady = Boolean(
    status?.initialized &&
    status.networkReady &&
    status.phase === 'ready' &&
    !status.error
  )
  const canReview = unlocked && privateRuntimeReady && positiveDecimal(amount) &&
    amountWithinBalance &&
    (action !== 'send' || /^0zk[0-9a-z]+$/u.test(recipient))
  const resetReview = (): void => {
    reviewRequestIdRef.current += 1
    setFundingPreview(null)
    setPrivatePreview(null)
    setError(null)
  }

  const chooseAction = (next: AssetAction): void => {
    if (busyRef.current !== null) return
    setAction((current) => current === next ? null : next)
    setAmount('')
    setRecipient('')
    resetReview()
  }

  const review = async (): Promise<void> => {
    if (!action || !canReview || busyRef.current !== null) return
    const requestId = ++reviewRequestIdRef.current
    const targetAsset = asset
    const isCurrent = (): boolean =>
      mountedRef.current &&
      reviewRequestIdRef.current === requestId &&
      activeAssetRef.current === targetAsset
    busyRef.current = 'review'
    setBusy('review')
    setError(null)
    onTransactionFlowChange(true)
    try {
      if (action === 'shield') {
        const next = await window.arxPrivateTransfer.preview({
          sourceAsset: isUsdt ? sourceAsset : 'eth',
          sourceAmount: amount,
          targetAsset
        })
        if (!isCurrent()) return
        setFundingPreview(next)
        setPrivatePreview(null)
      } else {
        const next = action === 'swap'
          ? await window.arxAnonymous.previewPrivateSwap({
              inputAsset: targetAsset,
              amount
            })
          : action === 'send'
            ? await window.arxAnonymous.previewPrivateTransfer({
                recipientRailgunAddress: recipient,
                asset: targetAsset,
                amount
              })
            : isUsdt && shieldOutReceiveAsset === 'eth'
              ? await window.arxAnonymous.previewUnshield({
                  kind: 'usdt-to-native-eth',
                  amount
                })
              : await window.arxAnonymous.previewUnshield({
                  kind: isUsdt ? 'usdt' : 'weth-to-native-eth',
                  amount
                })
        if (!isCurrent()) return
        setPrivatePreview(next)
        setFundingPreview(null)
        if (next.withdrawalActivity) setActivity(next.withdrawalActivity)
      }
      setTab(action === 'shield' ? 'route' : 'activity')
      await load()
    } catch (nextError) {
      if (isCurrent()) {
        resetReview()
        setError(displayError(nextError))
      }
    } finally {
      onTransactionFlowChange(false)
      if (busyRef.current === 'review') busyRef.current = null
      if (mountedRef.current) setBusy(null)
    }
  }

  const authorize = async (): Promise<void> => {
    if ((!fundingPreview && !privatePreview) || busyRef.current !== null) return
    const targetAsset = asset
    busyRef.current = 'authorize'
    setBusy('authorize')
    setError(null)
    onTransactionFlowChange(true)
    try {
      if (fundingPreview) {
        await window.arxPrivateTransfer.authorize(fundingPreview.id)
      } else if (privatePreview) {
        await window.arxAnonymous.authorizePrivateOperation(privatePreview.id)
      }
      if (!mountedRef.current || activeAssetRef.current !== targetAsset) return
      setFundingPreview(null)
      setPrivatePreview(null)
      setAction(null)
      setAmount('')
      setRecipient('')
      await load(true)
    } catch (nextError) {
      if (mountedRef.current && activeAssetRef.current === targetAsset) {
        setError(displayError(nextError))
      }
    } finally {
      onTransactionFlowChange(false)
      if (busyRef.current === 'authorize') busyRef.current = null
      if (mountedRef.current) setBusy(null)
    }
  }

  const refresh = async (): Promise<void> => {
    if (busyRef.current !== null) return
    busyRef.current = 'refresh'
    setBusy('refresh')
    setLoadError(null)
    try {
      await load(true)
    } catch (nextError) {
      if (mountedRef.current) setLoadError(displayError(nextError))
    } finally {
      if (busyRef.current === 'refresh') busyRef.current = null
      if (mountedRef.current) setBusy(null)
    }
  }

  const copyAddress = async (): Promise<void> => {
    if (!status?.railgunAddress) return
    try {
      await navigator.clipboard.writeText(status.railgunAddress)
      if (!mountedRef.current) return
      setCopied(true)
      if (copyAddressTimerRef.current !== null) {
        window.clearTimeout(copyAddressTimerRef.current)
      }
      copyAddressTimerRef.current = window.setTimeout(() => {
        copyAddressTimerRef.current = null
        if (mountedRef.current) setCopied(false)
      }, 1_400)
    } catch {
      // Clipboard access can be denied in restricted environments.
    }
  }

  const shieldOutPublicSymbol =
    !isUsdt || shieldOutReceiveAsset === 'eth' ? 'ETH' : 'USDT'
  const actionTitle = action === 'shield'
    ? `Shield into ${symbol}`
    : action === 'send'
      ? `Send ${symbol} privately`
      : action === 'swap'
        ? `Swap to ${isUsdt ? '0zk ETH' : '0zk USDT'}`
        : `Receive ${shieldOutPublicSymbol} in ${profileLabel(activeProfile)}`
  const amountUnit = action === 'shield'
    ? (isUsdt ? sourceAsset.toUpperCase() : 'ETH')
    : symbol
  const amountLabel = action === 'out'
    ? `Total ${symbol} to spend`
    : 'Amount'
  const selectedPreview = fundingPreview ?? privatePreview

  return (
    <Page aria-label={`${symbol} wallet`}>
      <Inner>
        <Header>
          <AssetHeading>
            <Context>
              <LockKeyhole size={12} strokeWidth={1.9} />
              Shared 0zk account · opened from {profileLabel(activeProfile)}
            </Context>
            <Title>{symbol}</Title>
            <Subtitle>
              {isUsdt
                ? 'Private RAILGUN USDT. Shield out can receive USDT or native ETH in the active public wallet.'
                : 'Private RAILGUN WETH, presented as 0zk ETH. Shield out unwraps to native ETH.'}
            </Subtitle>
          </AssetHeading>
          <SharedBadge>
            <ShieldCheck size={14} strokeWidth={1.8} />
            Shared private reserve
          </SharedBadge>
        </Header>

        <BalanceArea>
          <div>
            <BalanceLabel>Spendable private balance</BalanceLabel>
            <Balance>
              {privateBalanceAvailable
                ? formatAtomicAmount(
                    buckets?.spendableAtomic ?? '0',
                    decimals,
                    isUsdt ? 6 : 8
                  )
                : loadError
                  ? '—'
                  : 'Scanning…'}
              <BalanceSymbol>{symbol}</BalanceSymbol>
            </Balance>
            <BucketLine>
              <span>Total <strong>{privateBalanceAvailable ? formatAtomicAmount(buckets?.totalAtomic ?? '0', decimals, isUsdt ? 6 : 8) : 'Scanning'}</strong></span>
              <span>POI standby <strong>{privateBalanceAvailable ? formatAtomicAmount(buckets?.standbyAtomic ?? '0', decimals, isUsdt ? 6 : 8) : 'Scanning'}</strong></span>
              <span>Proof submitted <strong>{privateBalanceAvailable ? formatAtomicAmount(buckets?.proofAtomic ?? '0', decimals, isUsdt ? 6 : 8) : 'Scanning'}</strong></span>
              {status && (
                <span>Scan <strong>{privateScanLabel(status)}</strong></span>
              )}
            </BucketLine>
          </div>
          <Address
            type="button"
            disabled={!status?.railgunAddress}
            title="Copy the shared 0zk address"
            onClick={() => void copyAddress()}
          >
            <span>{status?.railgunAddress ?? 'Shared 0zk address unavailable'}</span>
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </Address>
        </BalanceArea>

        {loadError && (
          <ErrorBox role="alert">
            {loadError.summary}
            {loadError.detail !== loadError.summary && (
              <details><summary>Technical details</summary>{loadError.detail}</details>
            )}
          </ErrorBox>
        )}

        <Actions aria-label={`${symbol} actions`}>
          <ActionButton type="button" disabled={busy !== null} data-active={action === 'shield'} onClick={() => chooseAction('shield')}>
            <ArrowDownToLine size={17} /> Shield in
          </ActionButton>
          <ActionButton type="button" disabled={busy !== null} data-active={action === 'out'} onClick={() => chooseAction('out')}>
            <ArrowUpFromLine size={17} /> Shield out
          </ActionButton>
          <ActionButton type="button" disabled={busy !== null} data-active={action === 'send'} onClick={() => chooseAction('send')}>
            <Send size={16} /> Private send
          </ActionButton>
        </Actions>

        {action && (
          <ActionPanel>
            <PanelHeader>
              <div>
                <PanelTitle>{actionTitle}</PanelTitle>
                <PanelMeta>
                  {action === 'out'
                    ? isUsdt
                      ? `The entered total includes the RAILGUN and broadcaster deductions. Output is fixed to the ${profileLabel(activeProfile)} public Ethereum address.`
                      : `The entered total includes the RAILGUN and broadcaster deductions, both paid in 0zk ETH. Output is fixed to the ${profileLabel(activeProfile)} public Ethereum address.`
                    : action === 'shield'
                      ? `Source: ${profileLabel(activeProfile)} public wallet · terminal asset: ${symbol}.`
                      : 'This is a separate, explicitly authorized private operation.'}
                </PanelMeta>
              </div>
              <CloseAction
                type="button"
                disabled={busy !== null}
                onClick={() => {
                  setAction(null)
                  resetReview()
                }}
              >
                Close
              </CloseAction>
            </PanelHeader>
            {action === 'shield' && isUsdt && (
              <SourceToggle aria-label="Public source asset">
                {(['usdt', 'eth'] as const).map((source) => (
                  <SourceButton
                    key={source}
                    type="button"
                    disabled={busy !== null}
                    data-active={sourceAsset === source}
                    onClick={() => {
                      setSourceAsset(source)
                      setAmount('')
                      resetReview()
                    }}
                  >
                    {source.toUpperCase()}
                  </SourceButton>
                ))}
              </SourceToggle>
            )}
            {action === 'out' && isUsdt && (
              <SourceToggle aria-label="Shield out receive asset">
                {(['usdt', 'eth'] as const).map((receiveAsset) => (
                  <SourceButton
                    key={receiveAsset}
                    type="button"
                    disabled={busy !== null || selectedPreview !== null}
                    data-active={shieldOutReceiveAsset === receiveAsset}
                    onClick={() => {
                      setShieldOutReceiveAsset(receiveAsset)
                      setAmount('')
                      resetReview()
                    }}
                  >
                    Receive {receiveAsset.toUpperCase()}
                  </SourceButton>
                ))}
              </SourceToggle>
            )}
            {action === 'shield' && (
              <PublicBalances data-private-public-balances="ethereum">
                <span>{profileLabel(activeProfile)} · Ethereum</span>
                <span><strong>{formatTokenAmount(publicUsdtBalance, 'USDT')}</strong> USDT</span>
                <span><strong>{formatTokenAmount(publicEthBalance, 'ETH')}</strong> ETH</span>
                {portfolioRefreshing && <span>Refreshing balances…</span>}
                {publicWalletError && <span>Public balance refresh needs attention</span>}
              </PublicBalances>
            )}
            <FormGrid>
              <Field>
                <FieldHeader>
                  <span>{amountLabel}</span>
                  {action === 'shield' ? (
                    <Available>
                      Available {formatTokenAmount(publicSourceBalance, amountUnit)} {amountUnit}
                    </Available>
                  ) : (
                    <Available>
                      {privateBalanceAvailable
                        ? `Available ${formatAtomicAmount(privateSpendableAtomic, decimals, isUsdt ? 6 : 8)} ${symbol}`
                        : 'Private balance is still scanning'}
                    </Available>
                  )}
                </FieldHeader>
                <InputWrap>
                  <Input
                    inputMode="decimal"
                    value={amount}
                    placeholder="0.00"
                    disabled={
                      busy !== null ||
                      ((action === 'swap' || action === 'out') &&
                        selectedPreview !== null)
                    }
                    onChange={(event) => {
                      setAmount(event.target.value.trim())
                      resetReview()
                    }}
                  />
                  {action === 'shield' && (
                    <MaxButton
                      type="button"
                      disabled={!maxShieldAmount || busy !== null}
                      title={shieldSourceAsset === 'eth'
                        ? `Keeps ${ETH_SHIELD_FEE_RESERVE} ETH for the reviewed public network fee`
                        : `Use all Ethereum USDT in ${profileLabel(activeProfile)}`}
                      onClick={() => {
                        setAmount(maxShieldAmount)
                        resetReview()
                      }}
                    >
                      Max
                    </MaxButton>
                  )}
                  <InputUnit>{amountUnit}</InputUnit>
                </InputWrap>
                {action === 'send' && !isUsdt && (
                  <Available>
                    Broadcaster fee balance: {formatAtomicAmount(status?.balances.spendable ?? '0', 6, 6)} 0zk USDT
                  </Available>
                )}
              </Field>
              {action === 'send' ? (
                <Field>
                  Recipient 0zk address
                  <InputWrap>
                    <Input
                      value={recipient}
                      placeholder="0zk1…"
                      disabled={busy !== null}
                      onChange={(event) => {
                        setRecipient(event.target.value.trim())
                        resetReview()
                      }}
                    />
                    <InputUnit>RAILGUN</InputUnit>
                  </InputWrap>
                </Field>
              ) : (
                <PrimaryButton
                  type="button"
                  disabled={!canReview || busy !== null}
                  onClick={() => void (selectedPreview ? authorize() : review())}
                >
                  {busy ? <RefreshCw size={15} className="spin" /> : selectedPreview ? <ShieldCheck size={15} /> : <ArrowLeftRight size={15} />}
                  {selectedPreview ? 'Authorize reviewed action' : 'Review exact route'}
                </PrimaryButton>
              )}
            </FormGrid>
            {action === 'send' && (
              <PrimaryButton
                type="button"
                disabled={!canReview || busy !== null}
                style={{ marginTop: 12, width: '100%' }}
                onClick={() => void (selectedPreview ? authorize() : review())}
              >
                {busy ? <RefreshCw size={15} className="spin" /> : selectedPreview ? <ShieldCheck size={15} /> : <Send size={15} />}
                {selectedPreview ? 'Authorize reviewed action' : 'Review private send'}
              </PrimaryButton>
            )}
            {fundingPreview && (
              <Preview>
                <PreviewRow><span>Terminal asset</span><strong>{symbol} only · no automatic unshield</strong></PreviewRow>
                <PreviewRow><span>Expected private output</span><strong>{formatAtomicAmount(fundingPreview.expectedPrivateAtomic, decimals, isUsdt ? 6 : 8)} {symbol}</strong></PreviewRow>
                <PreviewRow><span>ARX shield fee (0.5%)</span><strong>{formatAtomicAmount(fundingPreview.arxFeeAtomic, decimals, isUsdt ? 6 : 8)} {publicSymbol}</strong></PreviewRow>
                <PreviewRow><span>RAILGUN shield deduction</span><strong>{formatAtomicAmount(fundingPreview.protocolDeductionAtomic, decimals, isUsdt ? 6 : 8)} {publicSymbol}</strong></PreviewRow>
                <PreviewRow><span>Maximum public network fee</span><strong>{formatAtomicAmount(fundingPreview.maximumPublicNetworkFeeWei, 18, 8)} ETH</strong></PreviewRow>
                <PreviewRow><span>Route</span><strong>{fundingPreview.stages.join(' → ')}</strong></PreviewRow>
              </Preview>
            )}
            {privatePreview && (
              <Preview>
                <PreviewRow><span>Route</span><strong>{privatePreview.routeLabel}</strong></PreviewRow>
                <PreviewRow><span>Minimum output</span><strong>{formatAtomicAmount(privatePreview.minimumOutputAtomic, privatePreview.outputAsset === '0zk-usdt' || privatePreview.outputAsset === 'usdt' ? 6 : 18, 8)} {privatePreview.outputAsset === '0zk-weth' ? '0zk ETH' : privatePreview.outputAsset.toUpperCase()}</strong></PreviewRow>
                <PreviewRow><span>Protocol deductions</span><strong>{privatePreview.protocolFees.map((fee) => `${formatAtomicAmount(fee.amountAtomic, fee.asset === 'usdt' ? 6 : 18, 8)} ${fee.asset.toUpperCase()}`).join(' + ') || 'None'}</strong></PreviewRow>
                <PreviewRow><span>Broadcaster fee</span><strong>{formatAtomicAmount(privatePreview.broadcasterFeeUsdtAtomic, privatePreview.broadcasterFeeAsset === 'weth' ? 18 : 6, privatePreview.broadcasterFeeAsset === 'weth' ? 8 : 6)} {privatePreview.broadcasterFeeAsset === 'weth' ? '0zk ETH' : 'USDT'}</strong></PreviewRow>
                <PreviewRow><span>Route hops</span><strong>{privatePreview.routeHops.join(' → ')}</strong></PreviewRow>
              </Preview>
            )}
            {error && (
              <ErrorBox role="alert">
                {error.summary}
                {error.detail !== error.summary && (
                  <details><summary>Technical details</summary>{error.detail}</details>
                )}
              </ErrorBox>
            )}
          </ActionPanel>
        )}

        {!action && error && (
          <ErrorBox role="alert">
            {error.summary}
            {error.detail !== error.summary && (
              <details><summary>Technical details</summary>{error.detail}</details>
            )}
          </ErrorBox>
        )}

        <Tabs role="tablist" aria-label={`${symbol} wallet sections`}>
          <Tab type="button" role="tab" data-active={tab === 'activity'} aria-selected={tab === 'activity'} onClick={() => setTab('activity')}>
            <History size={15} /> Activity
          </Tab>
          <Tab type="button" role="tab" data-active={tab === 'route'} aria-selected={tab === 'route'} onClick={() => setTab('route')}>
            <ArrowLeftRight size={15} /> Route and progress
          </Tab>
        </Tabs>

        {tab === 'activity' ? (
          <>
            <Section>
              <SectionHeader>
                <SectionTitle>Activity</SectionTitle>
                <QuietButton type="button" disabled={busy !== null} onClick={() => void refresh()}>
                  <RefreshCw size={12} /> Refresh
                </QuietButton>
              </SectionHeader>
              {assetActivity.length > 0 ? (
                <List>
                  {assetActivity.slice(0, 40).map((entry) => {
                    if (entry.type === 'operation') {
                      const operation = entry.operation
                      return (
                        <HistoryRow key={`operation:${operation.id}`}>
                          <div>
                            <RowTitle>{operationName(operation.kind)}</RowTitle>
                            <RowMeta>{new Date(operation.updatedAt).toLocaleString()} · {operation.publicTransactionHash ?? operation.id}</RowMeta>
                          </div>
                          <OperationStatus data-success={operation.stage === 'confirmed'} data-failed={operation.stage === 'failed'}>{privateOperationStageLabel(operation.stage)}</OperationStatus>
                        </HistoryRow>
                      )
                    }
                    const item = entry.item
                    const value = historyAmount(item, asset)
                    return (
                      <HistoryRow key={`history:${item.id}`}>
                        <div>
                          <RowTitle>{item.category[0].toUpperCase() + item.category.slice(1)}</RowTitle>
                          <RowMeta>{item.timestamp ? new Date(item.timestamp).toLocaleString() : `Block ${item.blockNumber ?? 'pending'}`} · {item.txid}</RowMeta>
                        </div>
                        <RowAmount>{value.sign}{formatAtomicAmount(value.amount.toString(), decimals, isUsdt ? 6 : 8)} {symbol}</RowAmount>
                      </HistoryRow>
                    )
                  })}
                </List>
              ) : <Empty>No {symbol} activity yet.</Empty>}
            </Section>

            <Section>
              <SectionHeader>
                <div>
                  <SectionTitle>Withdrawal activity</SectionTitle>
                  <Note>Comparable confirmed {publicSymbol} unshields counted only after the selected notes became POI-spendable.</Note>
                </div>
              </SectionHeader>
              <ActivityGrid>
                {(activity?.cards ?? []).map((card) => (
                  <ActivityCard key={String(card.denomination)} data-tone={card.tone}>
                    <Denomination>{isUsdt ? `$${card.denomination}` : `${card.denomination} ETH`}</Denomination>
                    <ActivityCount><strong>{card.comparableConfirmedCount}</strong> comparable confirmations</ActivityCount>
                    <Tone data-tone={card.tone}>{card.label}</Tone>
                  </ActivityCard>
                ))}
              </ActivityGrid>
              {!activity && <Empty>Activity evidence appears after an exact Out review selects POI-spendable notes.</Empty>}
            </Section>
          </>
        ) : (
          <>
            <Section>
              <SectionHeader>
                <SectionTitle>Shielding operations</SectionTitle>
                <QuietButton type="button" disabled={busy !== null} onClick={() => void refresh()}>
                  <RefreshCw size={12} /> Refresh
                </QuietButton>
              </SectionHeader>
              {assetFundingOperations.length > 0 ? (
                <List>
                  {assetFundingOperations.slice(0, 20).map((operation) => (
                    <OperationCard key={operation.id}>
                      <OperationHeader>
                        <span>Shield from {profileLabel(operation.sourceProfile)}</span>
                        <OperationStatus data-success={operation.stage === 'spendable'} data-failed={operation.stage === 'failed'}>{privateTransferStageLabel(operation.stage)}</OperationStatus>
                      </OperationHeader>
                      <Progress><div style={{ width: `${privateTransferProgress(operation.stage)}%` }} /></Progress>
                      <OperationMeta>
                        <span>{operation.sourceAmount} {operation.sourceAsset.toUpperCase()} → {operation.terminalAsset === '0zk-weth' ? '0zk ETH' : '0zk USDT'}</span>
                        <span>{operation.shieldHash ?? operation.publicSwapHash ?? operation.id}</span>
                      </OperationMeta>
                      <PoiAvailabilityLine operation={operation} />
                    </OperationCard>
                  ))}
                </List>
              ) : <Empty>No {symbol} shielding operation yet. Use Shield in to create one.</Empty>}
              <Note><TriangleAlert size={11} /> Every Out action is separate and user-authorized. Shielding never automatically unshields or funds a public Anonymous address.</Note>
            </Section>
          </>
        )}
      </Inner>
    </Page>
  )
}
