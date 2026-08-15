import { describe, expect, it } from 'vitest'

import type {
  AnonymousFundingOperation,
  AnonymousFundingStage,
  AnonymousPrivateOperation
} from '../src/shared/privacy'
import {
  formatAtomicAmount,
  isPrivateOperationActive,
  isPrivateTransferActive,
  PRIVATE_OPERATION_STAGE_LABELS_MAP,
  PRIVATE_TRANSFER_STAGE_LABELS,
  privateOperationProgress,
  privateTransferPoiAvailabilityLabel,
  privateTransferProgress,
  privateUsdtBucketTotals
} from '../src/renderer/src/features/privacy/privateTransferPresentation'
import type { AnonymousPrivateOperationStage } from '../src/shared/privacy'

describe('Private Transfer renderer presentation', () => {
  it('formats private balances without floating-point conversion', () => {
    expect(formatAtomicAmount('9975000', 6)).toBe('9.975')
    expect(formatAtomicAmount('123456789012345678901', 6, 4)).toBe(
      '123456789012345.6789'
    )
    expect(formatAtomicAmount('0', 6)).toBe('0')
  })

  it('keeps spendable, standby, and proof balances visibly separate', () => {
    expect(
      privateUsdtBucketTotals({
        spendable: '6000000',
        shieldPending: '1000000',
        shieldBlocked: '500000',
        proofSubmitted: '750000',
        missingInternalPoi: '250000',
        missingExternalPoi: '500000'
      })
    ).toEqual({
      spendableAtomic: '6000000',
      standbyAtomic: '2250000',
      proofAtomic: '750000',
      totalAtomic: '9000000'
    })
  })

  it('maps every durable stage without adding an unshield transition', () => {
    const stages = Object.keys(
      PRIVATE_TRANSFER_STAGE_LABELS
    ) as AnonymousFundingStage[]
    expect(stages).toHaveLength(18)
    expect(stages.some((stage) => /unshield/ui.test(stage))).toBe(false)
    expect(stages.every((stage) => PRIVATE_TRANSFER_STAGE_LABELS[stage])).toBe(
      true
    )
    expect(privateTransferProgress('poi-standby')).toBeLessThan(
      privateTransferProgress('poi-generating')
    )
    expect(privateTransferProgress('spendable')).toBe(100)
  })

  it('ends activity only at spendable or explicit failure', () => {
    const operation = (stage: AnonymousFundingStage) =>
      ({ stage } as AnonymousFundingOperation)
    expect(isPrivateTransferActive(operation('shield-confirming'))).toBe(true)
    expect(isPrivateTransferActive(operation('spendable'))).toBe(false)
    expect(isPrivateTransferActive(operation('failed'))).toBe(false)
  })

  it('counts down the official shield POI standby window from confirmation', () => {
    const shieldConfirmedAt = '2026-08-10T00:02:17.586Z'
    const operation = {
      stage: 'poi-standby',
      shieldConfirmedAt,
      updatedAt: '2026-08-10T00:20:00.000Z'
    } as AnonymousFundingOperation
    const confirmedAt = Date.parse(shieldConfirmedAt)

    expect(
      privateTransferPoiAvailabilityLabel(operation, confirmedAt + 30 * 60_000)
    ).toBe('POI availability in 30m 00s')
    expect(
      privateTransferPoiAvailabilityLabel(operation, confirmedAt + 60 * 60_000)
    ).toBe('POI standby elapsed — waiting for POI proof')
    expect(
      privateTransferPoiAvailabilityLabel(
        { ...operation, stage: 'spendable' },
        confirmedAt
      )
    ).toBe('Private balance available')
  })

  it('maps every explicit private-operation stage and terminates at confirmation', () => {
    const stages = Object.keys(
      PRIVATE_OPERATION_STAGE_LABELS_MAP
    ) as AnonymousPrivateOperationStage[]
    const operation = (stage: AnonymousPrivateOperationStage) =>
      ({ stage } as AnonymousPrivateOperation)

    expect(stages).toHaveLength(8)
    expect(stages.every((stage) => PRIVATE_OPERATION_STAGE_LABELS_MAP[stage]))
      .toBe(true)
    expect(privateOperationProgress('proof-generating')).toBeLessThan(
      privateOperationProgress('broadcasting')
    )
    expect(privateOperationProgress('confirmed')).toBe(100)
    expect(isPrivateOperationActive(operation('proof-ready'))).toBe(true)
    expect(isPrivateOperationActive(operation('confirmed'))).toBe(false)
    expect(isPrivateOperationActive(operation('failed'))).toBe(false)
  })
})
