import type {
  AnonymousFundingOperation,
  AnonymousFundingStage,
  AnonymousPrivateOperation,
  AnonymousPrivateOperationStage,
  AnonymousRailgunBucketBalances,
  AnonymousRailgunStatus
} from '../../../../shared/privacy'

const STAGE_LABELS: Readonly<Record<AnonymousFundingStage, string>> = {
  reviewed: 'Route reviewed',
  authorized: 'Shield route authorized',
  'public-swap-submitting': 'Submitting public asset preparation',
  'public-swap-confirming': 'Confirming public asset preparation',
  'public-swap-confirmed': 'Public asset preparation confirmed',
  'approval-reset-submitting': 'Resetting existing token approval',
  'approval-reset-confirming': 'Confirming approval reset',
  'approval-reset-confirmed': 'Approval reset confirmed',
  'approval-submitting': 'Submitting exact token approval',
  'approval-confirming': 'Confirming exact USDT approval',
  'approval-confirmed': 'Exact token approval confirmed',
  'shield-submitting': 'Submitting RAILGUN shield',
  'shield-confirming': 'Confirming RAILGUN shield',
  'shield-confirmed': 'Shield confirmed',
  'poi-standby': 'POI standby — return only',
  'poi-generating': 'Generating and verifying POI',
  spendable: 'Private asset spendable',
  failed: 'Shield route needs attention'
}

const STAGE_PROGRESS: Readonly<Record<AnonymousFundingStage, number>> = {
  reviewed: 0,
  authorized: 4,
  'public-swap-submitting': 8,
  'public-swap-confirming': 15,
  'public-swap-confirmed': 22,
  'approval-reset-submitting': 26,
  'approval-reset-confirming': 30,
  'approval-reset-confirmed': 34,
  'approval-submitting': 38,
  'approval-confirming': 43,
  'approval-confirmed': 48,
  'shield-submitting': 54,
  'shield-confirming': 62,
  'shield-confirmed': 70,
  'poi-standby': 76,
  'poi-generating': 88,
  spendable: 100,
  failed: 0
}

const PRIVATE_OPERATION_STAGE_LABELS: Readonly<
  Record<AnonymousPrivateOperationStage, string>
> = {
  reviewed: 'Awaiting explicit authorization',
  authorized: 'Private operation authorized',
  'proof-generating': 'Generating private proof',
  'proof-ready': 'Proof encrypted and ready',
  broadcasting: 'Submitting through Waku broadcaster',
  confirming: 'Confirming and reconciling output',
  confirmed: 'Output reconciled',
  failed: 'Private operation needs attention'
}

const PRIVATE_OPERATION_STAGE_PROGRESS: Readonly<
  Record<AnonymousPrivateOperationStage, number>
> = {
  reviewed: 0,
  authorized: 8,
  'proof-generating': 28,
  'proof-ready': 58,
  broadcasting: 68,
  confirming: 84,
  confirmed: 100,
  failed: 0
}

// Official @railgun-community/shared-models 8.0.1
// POI_SHIELD_PENDING_SEC. Keep this presentation timer pinned to the reused
// protocol constant; spendability is still decided only by worker state.
export const RAILGUN_POI_SHIELD_PENDING_SECONDS = 60 * 60

export function privateHistoryCanLoad(
  status: AnonymousRailgunStatus | null
): boolean {
  return status?.phase === 'ready' && status.balancesLoaded
}

export function privateScanLabel(status: AnonymousRailgunStatus): string {
  if (status.phase === 'ready') return 'Ready'
  if (
    status.scan.utxoStatus === 'Incomplete' ||
    status.scan.txidStatus === 'Incomplete'
  ) {
    return 'Sync incomplete'
  }
  const activeProgress =
    status.scan.utxoStatus === 'Complete' &&
    status.scan.txidStatus !== 'Complete'
      ? status.scan.txidProgress
      : Math.max(status.scan.utxoProgress, status.scan.txidProgress)
  const progress = Math.round(Math.min(1, activeProgress) * 100)
  if (!status.initialized || !status.networkReady || progress < 10) {
    return 'Starting…'
  }
  if (status.scan.utxoStatus !== 'Complete' && progress <= 10) {
    return 'Downloading history…'
  }
  if (
    status.scan.utxoStatus === 'Complete' &&
    status.scan.txidStatus !== 'Complete'
  ) {
    return `Verifying ${progress}%`
  }
  if (
    status.scan.utxoStatus === 'Complete' &&
    status.scan.txidStatus === 'Complete'
  ) {
    return 'Finishing…'
  }
  return `${progress}%`
}

function parseAtomic(value: string): bigint {
  if (!/^\d+$/u.test(value)) return 0n
  return BigInt(value)
}

export function formatAtomicAmount(
  value: string,
  decimals: number,
  maximumFractionDigits = decimals
): string {
  const atomic = parseAtomic(value)
  const scale = 10n ** BigInt(decimals)
  const whole = atomic / scale
  const fraction = (atomic % scale).toString().padStart(decimals, '0')
  const visible = fraction
    .slice(0, Math.max(0, maximumFractionDigits))
    .replace(/0+$/u, '')
  return visible ? `${whole}.${visible}` : whole.toString()
}

export function privateUsdtBucketTotals(
  balances: AnonymousRailgunBucketBalances
): {
  readonly spendableAtomic: string
  readonly standbyAtomic: string
  readonly proofAtomic: string
  readonly totalAtomic: string
} {
  const spendable = parseAtomic(balances.spendable)
  const standby =
    parseAtomic(balances.shieldPending) +
    parseAtomic(balances.shieldBlocked) +
    parseAtomic(balances.missingInternalPoi) +
    parseAtomic(balances.missingExternalPoi)
  const proof = parseAtomic(balances.proofSubmitted)
  return {
    spendableAtomic: spendable.toString(),
    standbyAtomic: standby.toString(),
    proofAtomic: proof.toString(),
    totalAtomic: (spendable + standby + proof).toString()
  }
}

export function privateTransferStageLabel(
  stage: AnonymousFundingStage
): string {
  return STAGE_LABELS[stage]
}

export function privateTransferProgress(stage: AnonymousFundingStage): number {
  return STAGE_PROGRESS[stage]
}

export function isPrivateTransferActive(
  operation: AnonymousFundingOperation
): boolean {
  return operation.stage !== 'spendable' && operation.stage !== 'failed'
}

function countdownDuration(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  const minuteLabel = hours > 0
    ? minutes.toString().padStart(2, '0')
    : minutes.toString()
  return `${hours > 0 ? `${hours}h ` : ''}${minuteLabel}m ${seconds
    .toString()
    .padStart(2, '0')}s`
}

export function privateTransferPoiAvailabilityLabel(
  operation: AnonymousFundingOperation,
  nowMilliseconds = Date.now()
): string {
  if (operation.stage === 'spendable') return 'Private balance available'
  if (operation.stage === 'failed') {
    return 'Shielding stopped before private availability'
  }
  if (operation.stage === 'poi-generating') {
    return 'POI standby complete — generating and verifying POI'
  }
  if (
    operation.stage !== 'shield-confirmed' &&
    operation.stage !== 'poi-standby'
  ) {
    return 'POI countdown starts after shield confirmation'
  }
  const confirmedAt = Date.parse(
    operation.shieldConfirmedAt ?? operation.updatedAt
  )
  if (!Number.isFinite(confirmedAt)) {
    return 'POI standby — availability time unavailable'
  }
  const remainingSeconds = Math.max(
    0,
    Math.ceil(
      (confirmedAt + RAILGUN_POI_SHIELD_PENDING_SECONDS * 1_000 -
        nowMilliseconds) /
        1_000
    )
  )
  return remainingSeconds > 0
    ? `POI availability in ${countdownDuration(remainingSeconds)}`
    : 'POI standby elapsed — waiting for POI proof'
}

export function privateOperationStageLabel(
  stage: AnonymousPrivateOperationStage
): string {
  return PRIVATE_OPERATION_STAGE_LABELS[stage]
}

export function privateOperationProgress(
  stage: AnonymousPrivateOperationStage
): number {
  return PRIVATE_OPERATION_STAGE_PROGRESS[stage]
}

export function isPrivateOperationActive(
  operation: AnonymousPrivateOperation
): boolean {
  return operation.stage !== 'confirmed' && operation.stage !== 'failed'
}

export const PRIVATE_TRANSFER_STAGE_LABELS = STAGE_LABELS
export const PRIVATE_OPERATION_STAGE_LABELS_MAP = PRIVATE_OPERATION_STAGE_LABELS
