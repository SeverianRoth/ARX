import { ChainAdapterError } from '../foundation/errors'
import type {
  HydratedUtxo,
  UtxoAddressType,
  UtxoChainDefinition
} from './types'

export interface PlannedOutput {
  value: bigint
  scriptPubKey: Uint8Array
  change: boolean
}

export interface UtxoPlan {
  inputs: readonly HydratedUtxo[]
  outputs: readonly PlannedOutput[]
  fee: bigint
  feeRateAtomicPerVbyte: bigint
  estimatedVbytes: number
  amount: bigint
  change: bigint
  selectedTotal: bigint
  sendMax: boolean
  excludedTokenUtxos: number
  excludedUnknownTokenUtxos: number
}

export interface PlanUtxoSpendInput {
  definition: UtxoChainDefinition
  utxos: readonly HydratedUtxo[]
  recipientScript: Uint8Array
  changeScript?: Uint8Array
  amount?: bigint
  feeRateAtomicPerVbyte: bigint
  sendMax: boolean
  confirmedOnly: boolean
  /** Protocol data outputs appended after recipient and optional change. */
  trailingOutputs?: readonly PlannedOutput[]
}

interface Candidate {
  inputs: readonly HydratedUtxo[]
  outputs: readonly PlannedOutput[]
  fee: bigint
  noChangeFee: bigint
  estimatedVbytes: number
  amount: bigint
  change: bigint
  selectedTotal: bigint
}

function compactSizeLength(value: number): number {
  if (value < 0xfd) return 1
  if (value <= 0xffff) return 3
  if (value <= 0xffff_ffff) return 5
  return 9
}

function outputBytes(scriptPubKey: Uint8Array): number {
  return 8 + compactSizeLength(scriptPubKey.byteLength) + scriptPubKey.byteLength
}

function isWitnessProgram(scriptPubKey: Uint8Array): boolean {
  return (
    scriptPubKey.byteLength >= 4 &&
    scriptPubKey.byteLength <= 42 &&
    (scriptPubKey[0] === 0 || (scriptPubKey[0] >= 0x51 && scriptPubKey[0] <= 0x60)) &&
    scriptPubKey[1] + 2 === scriptPubKey.byteLength
  )
}

function isUnspendable(scriptPubKey: Uint8Array): boolean {
  return scriptPubKey[0] === 0x6a
}

export function dustThreshold(
  definition: UtxoChainDefinition,
  scriptPubKey: Uint8Array
): bigint {
  if (isUnspendable(scriptPubKey)) return 0n
  if (definition.fixedDustPolicy) {
    return definition.fixedDustPolicy.hardThresholdAtomic
  }
  const spendingVbytes = isWitnessProgram(scriptPubKey) ? 67 : 148
  const totalVbytes = BigInt(outputBytes(scriptPubKey) + spendingVbytes)
  let feeToSpend =
    (totalVbytes * definition.dustRelayFeeAtomicPerKvb) / 1_000n
  if (
    feeToSpend === 0n &&
    totalVbytes > 0n &&
    definition.dustRelayFeeAtomicPerKvb > 0n
  ) {
    feeToSpend = 1n
  }
  const calculated = feeToSpend * (definition.dustFeeMultiplier ?? 1n)
  return calculated > definition.minimumDustAtomic
    ? calculated
    : definition.minimumDustAtomic
}

function changeThreshold(
  definition: UtxoChainDefinition,
  scriptPubKey: Uint8Array
): bigint {
  if (isUnspendable(scriptPubKey)) return 0n
  return definition.fixedDustPolicy?.softThresholdAtomic ??
    dustThreshold(definition, scriptPubKey)
}

function softDustFee(
  definition: UtxoChainDefinition,
  value: bigint,
  scriptPubKey: Uint8Array
): bigint {
  const policy = definition.fixedDustPolicy
  if (
    !policy ||
    isUnspendable(scriptPubKey) ||
    value >= policy.softThresholdAtomic
  ) {
    return 0n
  }
  return policy.softOutputFeeAtomic
}

export function estimateTransactionVbytes(
  definition: UtxoChainDefinition,
  inputs: readonly Pick<HydratedUtxo, 'addressType'>[],
  outputScripts: readonly Uint8Array[]
): number {
  const hasWitness = inputs.some((input) => input.addressType !== 'legacy')
  const baseBytes =
    8 +
    compactSizeLength(inputs.length) +
    compactSizeLength(outputScripts.length) +
    inputs.reduce(
      (total, input) =>
        total + definition.inputWeights[input.addressType].baseBytes,
      0
    ) +
    outputScripts.reduce((total, script) => total + outputBytes(script), 0)
  if (!hasWitness) return baseBytes
  const witnessBytes =
    2 +
    inputs.reduce(
      (total, input) =>
        total + definition.inputWeights[input.addressType].witnessBytes,
      0
    )
  return Math.ceil((baseBytes * 4 + witnessBytes) / 4)
}

function estimateFee(
  definition: UtxoChainDefinition,
  inputs: readonly HydratedUtxo[],
  outputScripts: readonly Uint8Array[],
  feeRate: bigint,
  relaySurcharge = 0n
): { fee: bigint; vbytes: number } {
  const vbytes = estimateTransactionVbytes(definition, inputs, outputScripts)
  return { fee: BigInt(vbytes) * feeRate + relaySurcharge, vbytes }
}

function compareOutpoints(left: HydratedUtxo, right: HydratedUtxo): number {
  return left.txid.localeCompare(right.txid) || left.vout - right.vout
}

function canonicalInputs(inputs: readonly HydratedUtxo[]): HydratedUtxo[] {
  return [...inputs].sort(compareOutpoints)
}

function selectedTotal(inputs: readonly HydratedUtxo[]): bigint {
  return inputs.reduce((total, input) => total + input.value, 0n)
}

function candidateFor(
  definition: UtxoChainDefinition,
  selected: readonly HydratedUtxo[],
  recipientScript: Uint8Array,
  changeScript: Uint8Array,
  amount: bigint,
  feeRate: bigint,
  trailingOutputs: readonly PlannedOutput[]
): Candidate | undefined {
  if (selected.length === 0) return undefined
  const inputs = canonicalInputs(selected)
  const total = selectedTotal(inputs)
  const recipientSoftDustFee = softDustFee(
    definition,
    amount,
    recipientScript
  )
  const noChangeEstimate = estimateFee(
    definition,
    inputs,
    [recipientScript, ...trailingOutputs.map((output) => output.scriptPubKey)],
    feeRate,
    recipientSoftDustFee
  )
  if (total < amount + noChangeEstimate.fee) return undefined

  const withChangeEstimate = estimateFee(
    definition,
    inputs,
    [
      recipientScript,
      changeScript,
      ...trailingOutputs.map((output) => output.scriptPubKey)
    ],
    feeRate,
    recipientSoftDustFee
  )
  const change = total - amount - withChangeEstimate.fee
  if (change >= changeThreshold(definition, changeScript)) {
    return {
      inputs,
      outputs: [
        { value: amount, scriptPubKey: Uint8Array.from(recipientScript), change: false },
        { value: change, scriptPubKey: Uint8Array.from(changeScript), change: true },
        ...trailingOutputs.map((output) => ({
          ...output,
          scriptPubKey: Uint8Array.from(output.scriptPubKey)
        }))
      ],
      fee: withChangeEstimate.fee,
      noChangeFee: noChangeEstimate.fee,
      estimatedVbytes: withChangeEstimate.vbytes,
      amount,
      change,
      selectedTotal: total
    }
  }

  return {
    inputs,
    outputs: [
      { value: amount, scriptPubKey: Uint8Array.from(recipientScript), change: false },
      ...trailingOutputs.map((output) => ({
        ...output,
        scriptPubKey: Uint8Array.from(output.scriptPubKey)
      }))
    ],
    fee: total - amount,
    noChangeFee: noChangeEstimate.fee,
    estimatedVbytes: noChangeEstimate.vbytes,
    amount,
    change: 0n,
    selectedTotal: total
  }
}

function inputVbytes(
  definition: UtxoChainDefinition,
  addressType: UtxoAddressType
): bigint {
  const weight = definition.inputWeights[addressType]
  return BigInt(
    addressType === 'legacy'
      ? weight.baseBytes
      : Math.ceil((weight.baseBytes * 4 + weight.witnessBytes) / 4)
  )
}

function candidateScore(
  candidate: Candidate,
  definition: UtxoChainDefinition,
  changeScript: Uint8Array,
  feeRate: bigint
): readonly [bigint, bigint, number, string] {
  // Bitcoin Core Murch waste metric in quarter-units for exact bigint math:
  // returned change is NOT wasted fee; only input rate-delta, change
  // creation+future-spend cost, or burned changeless excess count as waste.
  const feeRateScaled = feeRate * 4n
  const minimumRateScaled = definition.minimumFeeRateAtomicPerVbyte * 4n
  const maximumLongTermScaled = feeRate * 3n
  const longTermRateScaled =
    minimumRateScaled < maximumLongTermScaled
      ? minimumRateScaled
      : maximumLongTermScaled
  const inputRateDelta = feeRateScaled - longTermRateScaled
  const totalInputVbytes = candidate.inputs.reduce(
    (total, input) => total + inputVbytes(definition, input.addressType),
    0n
  )
  const inputWasteScaled = totalInputVbytes * inputRateDelta
  let outputWasteScaled: bigint
  if (candidate.change > 0n) {
    const changeCreationScaled =
      BigInt(outputBytes(changeScript)) * feeRateScaled
    const changeSpendVbytes = BigInt(isWitnessProgram(changeScript) ? 67 : 148)
    outputWasteScaled =
      changeCreationScaled + changeSpendVbytes * longTermRateScaled
  } else {
    const burnedExcess =
      candidate.fee > candidate.noChangeFee
        ? candidate.fee - candidate.noChangeFee
        : 0n
    outputWasteScaled = burnedExcess * 4n
  }
  const wasteScaled = inputWasteScaled + outputWasteScaled
  const outpoints = candidate.inputs
    .map((input) => `${input.txid}:${input.vout.toString().padStart(10, '0')}`)
    .join('|')
  return [wasteScaled, candidate.fee, candidate.inputs.length, outpoints]
}

function betterCandidate(
  left: Candidate | undefined,
  right: Candidate,
  definition: UtxoChainDefinition,
  changeScript: Uint8Array,
  feeRate: bigint
): Candidate {
  if (!left) return right
  const leftScore = candidateScore(left, definition, changeScript, feeRate)
  const rightScore = candidateScore(right, definition, changeScript, feeRate)
  if (rightScore[0] !== leftScore[0]) {
    return rightScore[0] < leftScore[0] ? right : left
  }
  if (rightScore[1] !== leftScore[1]) {
    return rightScore[1] < leftScore[1] ? right : left
  }
  if (rightScore[2] !== leftScore[2]) {
    return rightScore[2] < leftScore[2] ? right : left
  }
  return rightScore[3] < leftScore[3] ? right : left
}

function searchCandidates(
  definition: UtxoChainDefinition,
  available: readonly HydratedUtxo[],
  recipientScript: Uint8Array,
  changeScript: Uint8Array,
  amount: bigint,
  feeRate: bigint,
  trailingOutputs: readonly PlannedOutput[]
): Candidate | undefined {
  let best: Candidate | undefined
  const consider = (inputs: readonly HydratedUtxo[]): void => {
    const candidate = candidateFor(
      definition,
      inputs,
      recipientScript,
      changeScript,
      amount,
      feeRate,
      trailingOutputs
    )
    if (candidate) {
      best = betterCandidate(best, candidate, definition, changeScript, feeRate)
    }
  }

  for (const utxo of available) consider([utxo])

  const descending = [...available].sort((left, right) =>
    left.value === right.value
      ? compareOutpoints(left, right)
      : left.value > right.value
        ? -1
        : 1
  )
  const ascending = [...descending].reverse()
  for (const order of [descending, ascending]) {
    const selected: HydratedUtxo[] = []
    for (const utxo of order) {
      selected.push(utxo)
      consider(selected)
      if (selected.length >= definition.maxInputs) break
    }
  }

  // A bounded branch-and-bound pass finds exact and near-exact combinations
  // without turning large wallets into an exponential-time operation.
  const branchPool = [...available]
    .sort((left, right) => {
      const leftDistance = left.value > amount ? left.value - amount : amount - left.value
      const rightDistance = right.value > amount ? right.value - amount : amount - right.value
      return leftDistance === rightDistance
        ? compareOutpoints(left, right)
        : leftDistance < rightDistance
          ? -1
          : 1
    })
    .slice(0, 18)
  const suffix = new Array<bigint>(branchPool.length + 1).fill(0n)
  for (let index = branchPool.length - 1; index >= 0; index -= 1) {
    suffix[index] = suffix[index + 1] + branchPool[index].value
  }
  const selected: HydratedUtxo[] = []
  const visit = (index: number, total: bigint): void => {
    if (selected.length > definition.maxInputs) return
    if (total + suffix[index] < amount) return
    if (index === branchPool.length) {
      consider(selected)
      return
    }
    selected.push(branchPool[index])
    visit(index + 1, total + branchPool[index].value)
    selected.pop()
    visit(index + 1, total)
  }
  visit(0, 0n)
  return best
}

function asPlan(
  candidate: Candidate,
  feeRateAtomicPerVbyte: bigint,
  sendMax: boolean,
  excludedTokenUtxos: number,
  excludedUnknownTokenUtxos: number
): UtxoPlan {
  return {
    ...candidate,
    feeRateAtomicPerVbyte,
    sendMax,
    excludedTokenUtxos,
    excludedUnknownTokenUtxos
  }
}

export function planUtxoSpend(input: PlanUtxoSpendInput): UtxoPlan {
  if (
    input.feeRateAtomicPerVbyte < input.definition.minimumFeeRateAtomicPerVbyte ||
    input.feeRateAtomicPerVbyte > input.definition.maximumFeeRateAtomicPerVbyte
  ) {
    throw new ChainAdapterError(
      'invalid_amount',
      `Fee rate must be between ${input.definition.minimumFeeRateAtomicPerVbyte} and ${input.definition.maximumFeeRateAtomicPerVbyte} atomic units per vbyte`
    )
  }
  if (input.utxos.length > input.definition.maxInputs * 20) {
    throw new ChainAdapterError(
      'invalid_request',
      'UTXO set exceeds the planner safety limit'
    )
  }
  const trailingOutputs = input.trailingOutputs ?? []
  if (
    trailingOutputs.length > 8 ||
    trailingOutputs.some(
      (output) =>
        output.change ||
        output.value !== 0n ||
        output.scriptPubKey.byteLength < 1 ||
        output.scriptPubKey.byteLength > 10_000
    )
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Protocol data outputs are malformed or exceed the output safety limit'
    )
  }

  const excludedTokenUtxos = input.utxos.filter(
    (utxo) => utxo.tokenStatus === 'present' || utxo.tokenStatus === 'malformed'
  ).length
  const excludedUnknownTokenUtxos = input.utxos.filter(
    (utxo) => utxo.tokenStatus === 'unknown'
  ).length
  const available = input.utxos.filter(
    (utxo) =>
      utxo.tokenStatus === 'none' && (!input.confirmedOnly || utxo.height > 0)
  )
  if (available.length === 0) {
    const tokenUnsafe = excludedTokenUtxos + excludedUnknownTokenUtxos > 0
    throw new ChainAdapterError(
      tokenUnsafe ? 'unsupported' : 'insufficient_balance',
      tokenUnsafe
        ? 'No token-free UTXOs are available; unsupported CashTokens will not be spent'
        : 'No spendable UTXOs are available'
    )
  }
  const recipientDust = dustThreshold(input.definition, input.recipientScript)
  if (input.sendMax) {
    if (available.length > input.definition.maxInputs) {
      throw new ChainAdapterError(
        'invalid_request',
        `Send-max requires more than the ${input.definition.maxInputs}-input safety limit`
      )
    }
    const inputs = canonicalInputs(available)
    const total = selectedTotal(inputs)
    const estimated = estimateFee(
      input.definition,
      inputs,
      [
        input.recipientScript,
        ...trailingOutputs.map((output) => output.scriptPubKey)
      ],
      input.feeRateAtomicPerVbyte
    )
    let amount = total - estimated.fee
    let fee = estimated.fee
    const surcharge = softDustFee(
      input.definition,
      amount,
      input.recipientScript
    )
    if (surcharge > 0n) {
      amount -= surcharge
      fee += surcharge
    }
    if (amount < recipientDust) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Spendable balance does not cover the fee and recipient dust threshold'
      )
    }
    return asPlan(
      {
        inputs,
        outputs: [
          {
            value: amount,
            scriptPubKey: Uint8Array.from(input.recipientScript),
            change: false
          },
          ...trailingOutputs.map((output) => ({
            ...output,
            scriptPubKey: Uint8Array.from(output.scriptPubKey)
          }))
        ],
        fee,
        noChangeFee: fee,
        estimatedVbytes: estimated.vbytes,
        amount,
        change: 0n,
        selectedTotal: total
      },
      input.feeRateAtomicPerVbyte,
      true,
      excludedTokenUtxos,
      excludedUnknownTokenUtxos
    )
  }

  if (input.amount === undefined || input.amount < recipientDust) {
    throw new ChainAdapterError(
      'invalid_amount',
      `Amount is below the ${recipientDust.toString()}-atomic-unit dust threshold`
    )
  }
  if (!input.changeScript) {
    throw new ChainAdapterError('invalid_request', 'A change script is required')
  }
  const candidate = searchCandidates(
    input.definition,
    available,
    input.recipientScript,
    input.changeScript,
    input.amount,
    input.feeRateAtomicPerVbyte,
    trailingOutputs
  )
  if (!candidate) {
    throw new ChainAdapterError(
      'insufficient_balance',
      'Spendable balance does not cover the amount and exact planner fee'
    )
  }
  return asPlan(
    candidate,
    input.feeRateAtomicPerVbyte,
    false,
    excludedTokenUtxos,
    excludedUnknownTokenUtxos
  )
}

export function validateInputWeights(
  inputWeights: UtxoChainDefinition['inputWeights']
): void {
  for (const weight of Object.values(inputWeights)) {
    if (
      !Number.isSafeInteger(weight.baseBytes) ||
      weight.baseBytes < 1 ||
      weight.baseBytes > 10_000 ||
      !Number.isSafeInteger(weight.witnessBytes) ||
      weight.witnessBytes < 1 ||
      weight.witnessBytes > 10_000
    ) {
      throw new ChainAdapterError('invalid_request', 'Input weight model is invalid')
    }
  }
}
