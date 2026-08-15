import { describe, expect, it } from 'vitest'

import { BITCOIN_CASH_DEFINITION } from '../../src/main/chains/bitcoinCash/module'
import { DOGECOIN_DEFINITION } from '../../src/main/chains/dogecoin/module'
import { ChainAdapterError } from '../../src/main/chains/foundation/errors'
import { LITECOIN_DEFINITION } from '../../src/main/chains/litecoin/module'
import {
  dustThreshold,
  estimateTransactionVbytes,
  planUtxoSpend
} from '../../src/main/chains/utxo/planner'
import type {
  HydratedUtxo,
  UtxoChainDefinition,
  UtxoTokenStatus
} from '../../src/main/chains/utxo/types'

const P2PKH = Uint8Array.from([
  0x76,
  0xa9,
  0x14,
  ...new Array<number>(20).fill(0x11),
  0x88,
  0xac
])
const CHANGE_P2PKH = Uint8Array.from([
  0x76,
  0xa9,
  0x14,
  ...new Array<number>(20).fill(0x22),
  0x88,
  0xac
])
const P2WPKH = Uint8Array.from([
  0x00,
  0x14,
  ...new Array<number>(20).fill(0x33)
])

function utxo(
  index: number,
  value: bigint,
  options: {
    height?: number
    tokenStatus?: UtxoTokenStatus
  } = {}
): HydratedUtxo {
  return {
    txid: index.toString(16).padStart(64, '0'),
    vout: index % 3,
    value,
    scriptPubKey: Uint8Array.from(P2PKH),
    height: options.height ?? 100,
    addressType: 'legacy',
    derivationPath: `m/44'/2'/0'/0/${index}`,
    tokenStatus: options.tokenStatus ?? 'none'
  }
}

function expectPlannerError(
  operation: () => unknown,
  code: ChainAdapterError['code']
): ChainAdapterError {
  try {
    operation()
  } catch (error) {
    expect(error).toBeInstanceOf(ChainAdapterError)
    expect((error as ChainAdapterError).code).toBe(code)
    return error as ChainAdapterError
  }
  throw new Error(`Expected planner error ${code}`)
}

function fixedAmountPlan(
  utxos: readonly HydratedUtxo[],
  amount: bigint,
  options: {
    definition?: UtxoChainDefinition
    feeRate?: bigint
    confirmedOnly?: boolean
  } = {}
) {
  const definition = options.definition ?? LITECOIN_DEFINITION
  return planUtxoSpend({
    definition,
    utxos,
    recipientScript: P2PKH,
    changeScript: CHANGE_P2PKH,
    amount,
    feeRateAtomicPerVbyte:
      options.feeRate ?? definition.minimumFeeRateAtomicPerVbyte,
    sendMax: false,
    confirmedOnly: options.confirmedOnly ?? false
  })
}

describe('shared Bitcoin-family UTXO planner', () => {
  it('uses the exact maximum-weight model for legacy and SegWit inputs', () => {
    expect(
      estimateTransactionVbytes(
        LITECOIN_DEFINITION,
        [{ addressType: 'legacy' }],
        [P2PKH, CHANGE_P2PKH]
      )
    ).toBe(227)
    expect(
      estimateTransactionVbytes(
        LITECOIN_DEFINITION,
        [{ addressType: 'nested-segwit' }],
        [P2WPKH, P2WPKH]
      )
    ).toBe(164)
    expect(
      estimateTransactionVbytes(
        LITECOIN_DEFINITION,
        [{ addressType: 'native-segwit' }],
        [P2WPKH, P2WPKH]
      )
    ).toBe(141)
  })

  it('selects the lowest-waste single input and accounts for exact change', () => {
    const plan = fixedAmountPlan(
      [utxo(3, 105_000n), utxo(2, 100_000n), utxo(1, 60_000n)],
      90_000n
    )

    expect(plan.inputs.map((input) => input.txid)).toEqual([
      2n.toString(16).padStart(64, '0')
    ])
    expect(plan.estimatedVbytes).toBe(
      estimateTransactionVbytes(
        LITECOIN_DEFINITION,
        plan.inputs,
        [P2PKH, CHANGE_P2PKH]
      )
    )
    expect(plan.fee).toBe(
      BigInt(plan.estimatedVbytes) * plan.feeRateAtomicPerVbyte
    )
    expect(plan.change).toBe(100_000n - 90_000n - plan.fee)
    expect(plan.outputs).toEqual([
      {
        value: 90_000n,
        scriptPubKey: P2PKH,
        change: false
      },
      {
        value: plan.change,
        scriptPubKey: CHANGE_P2PKH,
        change: true
      }
    ])
    expect(plan.selectedTotal).toBe(100_000n)
  })

  it('finds an exact lower-waste combination and folds sub-dust change into fee', () => {
    const plan = fixedAmountPlan(
      [utxo(3, 100_000n), utxo(2, 50_000n), utxo(1, 40_000n)],
      89_624n
    )

    expect(plan.inputs.map((input) => input.value)).toEqual([40_000n, 50_000n])
    expect(plan.selectedTotal).toBe(90_000n)
    expect(plan.amount).toBe(89_624n)
    expect(plan.change).toBe(0n)
    expect(plan.outputs).toHaveLength(1)
    expect(plan.outputs[0]).toMatchObject({
      value: 89_624n,
      change: false
    })
    expect(plan.fee).toBe(376n)
    expect(plan.fee).toBe(plan.selectedTotal - plan.amount)
    expect(plan.estimatedVbytes).toBe(
      estimateTransactionVbytes(LITECOIN_DEFINITION, plan.inputs, [P2PKH])
    )
  })

  it('folds a remainder below the change dust threshold into fee', () => {
    const plan = fixedAmountPlan([utxo(1, 100_000n)], 95_000n)

    expect(dustThreshold(LITECOIN_DEFINITION, CHANGE_P2PKH)).toBe(5_460n)
    expect(plan.outputs).toHaveLength(1)
    expect(plan.change).toBe(0n)
    expect(plan.fee).toBe(5_000n)
    expect(plan.estimatedVbytes).toBe(
      estimateTransactionVbytes(LITECOIN_DEFINITION, plan.inputs, [P2PKH])
    )
  })

  it('rejects fee rates outside the chain bounds', () => {
    const below = expectPlannerError(
      () =>
        fixedAmountPlan([utxo(1, 100_000n)], 50_000n, {
          feeRate: LITECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte - 1n
        }),
      'invalid_amount'
    )
    const above = expectPlannerError(
      () =>
        fixedAmountPlan([utxo(1, 100_000n)], 50_000n, {
          feeRate: LITECOIN_DEFINITION.maximumFeeRateAtomicPerVbyte + 1n
        }),
      'invalid_amount'
    )

    expect(below.message).toContain('Fee rate must be between')
    expect(above.message).toContain('Fee rate must be between')
  })

  it('enforces both the UTXO-set and selected-input safety limits', () => {
    const definition: UtxoChainDefinition = {
      ...LITECOIN_DEFINITION,
      maxInputs: 2
    }
    const oversizedSet = Array.from({ length: 41 }, (_, index) =>
      utxo(index + 1, 10_000n)
    )
    expectPlannerError(
      () => fixedAmountPlan(oversizedSet, 10_000n, { definition }),
      'invalid_request'
    )

    const needsThreeInputs = [utxo(1, 10_000n), utxo(2, 10_000n), utxo(3, 10_000n)]
    expectPlannerError(
      () => fixedAmountPlan(needsThreeInputs, 25_000n, { definition }),
      'insufficient_balance'
    )
    expectPlannerError(
      () =>
        planUtxoSpend({
          definition,
          utxos: needsThreeInputs,
          recipientScript: P2PKH,
          feeRateAtomicPerVbyte: definition.minimumFeeRateAtomicPerVbyte,
          sendMax: true,
          confirmedOnly: false
        }),
      'invalid_request'
    )
  })

  it('excludes unconfirmed UTXOs when confirmed-only is requested', () => {
    const available = [utxo(1, 20_000n), utxo(2, 100_000n, { height: 0 })]

    const unrestricted = fixedAmountPlan(available, 50_000n)
    expect(unrestricted.inputs).toHaveLength(1)
    expect(unrestricted.inputs[0].height).toBe(0)

    expectPlannerError(
      () => fixedAmountPlan(available, 50_000n, { confirmedOnly: true }),
      'insufficient_balance'
    )
  })

  it('send-max spends every token-free UTXO and subtracts the exact fee', () => {
    const spendable = [utxo(9, 80_000n), utxo(2, 20_000n)]
    const plan = planUtxoSpend({
      definition: LITECOIN_DEFINITION,
      utxos: spendable,
      recipientScript: P2PKH,
      feeRateAtomicPerVbyte: 2n,
      sendMax: true,
      confirmedOnly: false
    })

    expect(plan.sendMax).toBe(true)
    expect(plan.inputs.map((input) => input.txid)).toEqual(
      spendable
        .map((input) => input.txid)
        .sort((left, right) => left.localeCompare(right))
    )
    expect(plan.selectedTotal).toBe(100_000n)
    expect(plan.outputs).toHaveLength(1)
    expect(plan.change).toBe(0n)
    expect(plan.fee).toBe(BigInt(plan.estimatedVbytes) * 2n)
    expect(plan.amount).toBe(plan.selectedTotal - plan.fee)
    expect(plan.outputs[0].value).toBe(plan.amount)
  })

  it('keeps send-max accounting exact above JavaScript safe integers', () => {
    const largeValue = 9_007_199_254_740_993n
    const plan = planUtxoSpend({
      definition: LITECOIN_DEFINITION,
      utxos: [utxo(1, largeValue)],
      recipientScript: P2PKH,
      feeRateAtomicPerVbyte: 2n,
      sendMax: true,
      confirmedOnly: false
    })

    expect(plan.selectedTotal).toBe(largeValue)
    expect(plan.fee).toBe(BigInt(plan.estimatedVbytes) * 2n)
    expect(plan.amount + plan.fee).toBe(largeValue)
    expect(plan.outputs[0].value).toBe(plan.amount)
  })

  it('never selects present, malformed, or unknown CashTokens UTXOs', () => {
    const plan = fixedAmountPlan(
      [
        utxo(1, 100_000n, { tokenStatus: 'present' }),
        utxo(2, 100_000n, { tokenStatus: 'malformed' }),
        utxo(3, 100_000n, { tokenStatus: 'unknown' }),
        utxo(4, 20_000n, { tokenStatus: 'none' })
      ],
      10_000n,
      { definition: BITCOIN_CASH_DEFINITION }
    )

    expect(plan.inputs).toHaveLength(1)
    expect(plan.inputs[0].tokenStatus).toBe('none')
    expect(plan.excludedTokenUtxos).toBe(2)
    expect(plan.excludedUnknownTokenUtxos).toBe(1)

    const noSafeCoins = expectPlannerError(
      () =>
        fixedAmountPlan(
          [
            utxo(1, 100_000n, { tokenStatus: 'present' }),
            utxo(2, 100_000n, { tokenStatus: 'malformed' }),
            utxo(3, 100_000n, { tokenStatus: 'unknown' })
          ],
          10_000n,
          { definition: BITCOIN_CASH_DEFINITION }
        ),
      'unsupported'
    )
    expect(noSafeCoins.message).toContain('CashTokens will not be spent')
  })

  it('reports insufficient balance without silently reducing a fixed amount', () => {
    const error = expectPlannerError(
      () => fixedAmountPlan([utxo(1, 10_000n)], 9_900n),
      'insufficient_balance'
    )

    expect(error.message).toContain('amount and exact planner fee')
  })
})

describe('chain-specific relay and dust policy', () => {
  it('models Dogecoin hard dust, soft-dust surcharge, and relay behavior', () => {
    expect(dustThreshold(DOGECOIN_DEFINITION, P2PKH)).toBe(100_000n)
    expect(dustThreshold(DOGECOIN_DEFINITION, Uint8Array.of(0x6a))).toBe(0n)
    expect(DOGECOIN_DEFINITION.fixedDustPolicy).toEqual({
      hardThresholdAtomic: 100_000n,
      softThresholdAtomic: 1_000_000n,
      softOutputFeeAtomic: 1_000_000n
    })
    expect(DOGECOIN_DEFINITION.defaultFeeRateAtomicPerVbyte).toBe(1_000n)
    expect(DOGECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte).toBe(100n)
    expectPlannerError(
      () =>
        fixedAmountPlan([utxo(1, 5_000_000n)], 99_999n, {
          definition: DOGECOIN_DEFINITION,
          feeRate: DOGECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte
        }),
      'invalid_amount'
    )

    const softDustPlan = fixedAmountPlan(
      [utxo(1, 5_000_000n)],
      999_999n,
      {
        definition: DOGECOIN_DEFINITION,
        feeRate: DOGECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte
      }
    )
    expect(softDustPlan.fee).toBe(
      BigInt(softDustPlan.estimatedVbytes) *
        DOGECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte +
        1_000_000n
    )

    const ordinaryPlan = fixedAmountPlan(
      [utxo(1, 5_000_000n)],
      1_000_000n,
      {
        definition: DOGECOIN_DEFINITION,
        feeRate: DOGECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte
      }
    )
    expect(ordinaryPlan.fee).toBe(
      BigInt(ordinaryPlan.estimatedVbytes) *
        DOGECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte
    )
    expect(DOGECOIN_DEFINITION.relayRejection('dust').code).toBe(
      'broadcast_rejected'
    )
    expect(DOGECOIN_DEFINITION.relayRejection('missing inputs').code).toBe(
      'stale_state'
    )
  })

  it('uses Litecoin Core legacy and witness dust thresholds', () => {
    expect(dustThreshold(LITECOIN_DEFINITION, P2PKH)).toBe(5_460n)
    expect(dustThreshold(LITECOIN_DEFINITION, P2WPKH)).toBe(2_940n)
    expect(LITECOIN_DEFINITION.minimumFeeRateAtomicPerVbyte).toBe(1n)
    expect(LITECOIN_DEFINITION.relayRejection('mempool min fee').code).toBe(
      'broadcast_rejected'
    )
    expect(LITECOIN_DEFINITION.relayRejection('inputs already spent').code).toBe(
      'stale_state'
    )
  })

  it('uses BCH dust, ForkID replay protection, and token-safe policy', () => {
    expect(dustThreshold(BITCOIN_CASH_DEFINITION, P2PKH)).toBe(546n)
    expect(BITCOIN_CASH_DEFINITION.sighashMode).toBe('forkid')
    expect(BITCOIN_CASH_DEFINITION.sighashType).toBe(0x41)
    expect(BITCOIN_CASH_DEFINITION.cashTokens).toBe(true)
    expect(BITCOIN_CASH_DEFINITION.relayRejection('token-prefix').code).toBe(
      'broadcast_rejected'
    )
    expect(
      BITCOIN_CASH_DEFINITION.relayRejection('bad-txns-inputs-spent').code
    ).toBe('stale_state')
  })
})
