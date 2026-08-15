import { join } from 'node:path'

import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  proportionalFeeAtomic
} from '../../shared/arxFees'

import type { RailgunPublicShieldPlan } from './railgunPublicShield'
import {
  RAILGUN_ETHEREUM_CHAIN_ID,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS
} from './railgunProtocol'
import {
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON
} from './railgunStorage'

interface StoredFundingPlan {
  readonly version: 1
  readonly operationId: string
  readonly plan: RailgunPublicShieldPlan
}

interface StoredFundingPlans {
  readonly version: 1
  readonly profileId: string
  readonly plans: readonly StoredFundingPlan[]
}

function assertAtomic(value: string, label: string): void {
  if (!/^\d+$/u.test(value)) throw new Error(`${label} is invalid`)
}

function validatePlan(value: unknown): StoredFundingPlan {
  if (!value || typeof value !== 'object') {
    throw new Error('Encrypted Anonymous funding plan is invalid')
  }
  const stored = value as StoredFundingPlan
  const plan = stored.plan
  const asset = plan?.asset ?? '0zk-usdt'
  const tokenAddress = plan?.tokenAddress ?? plan?.prepared?.tokenAddress
  const expectedTokenAddress = asset === '0zk-weth'
    ? RAILGUN_ETHEREUM_WETH_ADDRESS
    : RAILGUN_ETHEREUM_USDT_ADDRESS
  if (
    stored.version !== 1 ||
    typeof stored.operationId !== 'string' ||
    !plan ||
    typeof plan !== 'object' ||
    typeof plan.profileId !== 'string' ||
    !/^0x[a-fA-F0-9]{40}$/u.test(plan.owner) ||
    plan.prepared.transaction.chainId !== RAILGUN_ETHEREUM_CHAIN_ID ||
    !['0zk-usdt', '0zk-weth'].includes(asset) ||
    typeof tokenAddress !== 'string' ||
    tokenAddress.toLowerCase() !== expectedTokenAddress.toLowerCase() ||
    plan.prepared.tokenAddress.toLowerCase() !==
      expectedTokenAddress.toLowerCase() ||
    plan.prepared.amountAtomic !== plan.amountAtomic ||
    plan.arxFeeBasisPoints !== ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS ||
    plan.arxFeeTreasuryAddress !== ARX_RAILGUN_TREASURY_ADDRESS ||
    plan.prepared.treasuryRailgunAddress !== plan.arxFeeTreasuryAddress ||
    plan.prepared.treasuryAmountAtomic !== plan.arxFeeAtomic ||
    !Array.isArray(plan.decodedActions) ||
    !plan.decodedActions.some((action) => action.kind === 'shield')
  ) {
    throw new Error('Encrypted Anonymous funding plan is invalid')
  }
  for (const [label, atomic] of Object.entries({
    amount: plan.amountAtomic,
    expectedPrivate: plan.expectedPrivateAtomic,
    protocolDeduction: plan.protocolDeductionAtomic,
    arxFee: plan.arxFeeAtomic,
    preparedUserAmount: plan.prepared.userAmountAtomic,
    preparedTreasuryAmount: plan.prepared.treasuryAmountAtomic,
    preparedUserProtocolDeduction:
      plan.prepared.userProtocolDeductionAtomic,
    preparedTreasuryProtocolDeduction:
      plan.prepared.treasuryProtocolDeductionAtomic,
    balance: plan.usdtBalanceAtomic,
    anticipatedUsdt: plan.anticipatedUsdtAtomic ?? '0',
    allowance: plan.currentAllowanceAtomic,
    shieldGas: plan.shieldGasLimit,
    maximumNetworkFee: plan.maximumNetworkFeeAtomic,
    maximumFeePerGas: plan.maxFeePerGasAtomic,
    preparedAmount: plan.prepared.amountAtomic,
    preparedGas: plan.prepared.gasEstimate,
    preparedValue: plan.prepared.transaction.value
  })) {
    assertAtomic(atomic, `Anonymous funding plan ${label}`)
  }
  if (
    BigInt(plan.arxFeeAtomic) !==
      proportionalFeeAtomic(
        BigInt(plan.amountAtomic),
        ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
      ) ||
    BigInt(plan.prepared.userAmountAtomic) + BigInt(plan.arxFeeAtomic) !==
      BigInt(plan.amountAtomic)
  ) {
    throw new Error('Encrypted Anonymous funding plan has an invalid ARX fee')
  }
  const preparedUserAmount = BigInt(plan.prepared.userAmountAtomic)
  const userProtocolDeduction = BigInt(
    plan.prepared.userProtocolDeductionAtomic
  )
  const treasuryProtocolDeduction = BigInt(
    plan.prepared.treasuryProtocolDeductionAtomic
  )
  if (
    userProtocolDeduction < 0n ||
    userProtocolDeduction >= preparedUserAmount ||
    treasuryProtocolDeduction < 0n ||
    treasuryProtocolDeduction >= BigInt(plan.arxFeeAtomic) ||
    userProtocolDeduction + treasuryProtocolDeduction !==
      BigInt(plan.protocolDeductionAtomic) ||
    preparedUserAmount - userProtocolDeduction !==
      BigInt(plan.expectedPrivateAtomic)
  ) {
    throw new Error(
      'Encrypted Anonymous funding plan has invalid protocol deductions'
    )
  }
  if (
    plan.prepared.gasEstimateSource === 'deferred-pre-execution' &&
    (BigInt(plan.prepared.gasEstimate) !== 0n ||
      BigInt(plan.usdtBalanceAtomic) +
          BigInt(plan.anticipatedUsdtAtomic ?? '0') <
        BigInt(plan.amountAtomic) ||
      (BigInt(plan.usdtBalanceAtomic) >= BigInt(plan.amountAtomic) &&
        BigInt(plan.currentAllowanceAtomic) >= BigInt(plan.amountAtomic)))
  ) {
    throw new Error('Encrypted deferred Anonymous funding plan is invalid')
  }
  if (plan.wrapAmountAtomic !== undefined) {
    assertAtomic(plan.wrapAmountAtomic, 'Anonymous funding plan wrap amount')
    if (
      asset !== '0zk-weth' ||
      !plan.wrapGasLimit ||
      !plan.decodedActions.some((action) => action.kind === 'public-wrap')
    ) {
      throw new Error('Encrypted Anonymous WETH funding plan is invalid')
    }
    assertAtomic(plan.wrapGasLimit, 'Anonymous funding plan wrap gas')
  }
  return {
    ...structuredClone(stored),
    plan: {
      ...structuredClone(plan),
      asset,
      tokenAddress
    }
  }
}

export class AnonymousFundingPlanStore {
  readonly #filePath: string
  readonly #profileId: string
  #queue: Promise<void> = Promise.resolve()

  constructor(railgunDirectory: string, profileId: string) {
    this.#filePath = join(railgunDirectory, 'funding-plans.json.enc')
    this.#profileId = profileId
  }

  async get(
    entropy: Uint8Array,
    operationId: string
  ): Promise<RailgunPublicShieldPlan | undefined> {
    const stored = await this.#load(entropy)
    const match = stored.plans.find(
      (candidate) => candidate.operationId === operationId
    )
    return match ? structuredClone(match.plan) : undefined
  }

  async save(
    entropy: Uint8Array,
    operationId: string,
    plan: RailgunPublicShieldPlan
  ): Promise<void> {
    const candidate = validatePlan({
      version: 1,
      operationId,
      plan
    })
    await this.#mutate(entropy, (stored) => {
      const current = stored.plans.find(
        (value) => value.operationId === operationId
      )
      if (current) {
        if (JSON.stringify(current.plan) !== JSON.stringify(candidate.plan)) {
          throw new Error('Anonymous funding plan checkpoint conflicts')
        }
        return stored
      }
      return { ...stored, plans: [...stored.plans, candidate] }
    })
  }

  async #mutate(
    entropy: Uint8Array,
    mutation: (stored: StoredFundingPlans) => StoredFundingPlans
  ): Promise<void> {
    const entropyCopy = Uint8Array.from(entropy)
    const operation = this.#queue.then(async () => {
      const stored = await this.#load(entropyCopy)
      await this.#write(entropyCopy, mutation(stored))
    })
    this.#queue = operation.then(
      () => undefined,
      () => undefined
    )
    try {
      await operation
    } finally {
      entropyCopy.fill(0)
    }
  }

  async #load(entropy: Uint8Array): Promise<StoredFundingPlans> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      const value = await readEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'funding-plans'
      )
      if (value === undefined) {
        return { version: 1, profileId: this.#profileId, plans: [] }
      }
      if (
        !value ||
        typeof value !== 'object' ||
        Reflect.get(value, 'version') !== 1 ||
        Reflect.get(value, 'profileId') !== this.#profileId ||
        !Array.isArray(Reflect.get(value, 'plans'))
      ) {
        throw new Error('Encrypted Anonymous funding plans are invalid')
      }
      return {
        version: 1,
        profileId: this.#profileId,
        plans: (Reflect.get(value, 'plans') as unknown[]).map(validatePlan)
      }
    } finally {
      keys.wipe()
    }
  }

  async #write(
    entropy: Uint8Array,
    stored: StoredFundingPlans
  ): Promise<void> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      await writeEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'funding-plans',
        stored
      )
    } finally {
      keys.wipe()
    }
  }
}
