import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { AnonymousFundingPlanStore } from '../src/main/privacy/anonymousFundingPlans'
import type { RailgunPublicShieldPlan } from '../src/main/privacy/railgunPublicShield'
import {
  RAILGUN_ETHEREUM_CHAIN_ID,
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS
} from '../src/main/privacy/railgunProtocol'
import {
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON
} from '../src/main/privacy/railgunStorage'
import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS
} from '../src/shared/arxFees'

const directories: string[] = []
const PROFILE_ID = 'anonymous-funding-plan-test'

function halfUsdtPlan(): RailgunPublicShieldPlan {
  return {
    asset: '0zk-usdt',
    tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
    profileId: 'main-funding-plan-test',
    owner: '0x1111111111111111111111111111111111111111',
    amountAtomic: '500000',
    expectedPrivateAtomic: '496257',
    protocolDeductionAtomic: '1249',
    arxFeeAtomic: '2500',
    arxFeeBasisPoints: ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
    arxFeeTreasuryAddress: ARX_RAILGUN_TREASURY_ADDRESS,
    usdtBalanceAtomic: '500000',
    anticipatedUsdtAtomic: '0',
    currentAllowanceAtomic: '0',
    approvalRequired: true,
    resetRequired: false,
    approvalGasLimit: '75000',
    shieldGasLimit: '3000000',
    maximumNetworkFeeAtomic: '6150000000000000',
    maxFeePerGasAtomic: '2000000000',
    maxPriorityFeePerGasAtomic: '1000000000',
    prepared: {
      transaction: {
        to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        data: `0x12345678${'00'.repeat(32)}`,
        value: '0',
        chainId: RAILGUN_ETHEREUM_CHAIN_ID
      },
      gasEstimate: '0',
      gasEstimateSource: 'deferred-pre-execution',
      recipientRailgunAddress: '0zk-current-recipient',
      treasuryRailgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
      tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
      amountAtomic: '500000',
      userAmountAtomic: '497500',
      treasuryAmountAtomic: '2500',
      userProtocolDeductionAtomic: '1243',
      treasuryProtocolDeductionAtomic: '6'
    },
    decodedActions: [
      {
        kind: 'shield',
        chainId: RAILGUN_ETHEREUM_CHAIN_ID,
        contract: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        functionName: 'shield',
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amountAtomic: '500000',
        nativeValueAtomic: '0',
        calldataHash: `0x${'22'.repeat(32)}`
      }
    ],
    expiresAt: new Date(Date.now() + 300_000).toISOString()
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('Anonymous encrypted funding plans', () => {
  it('accepts a 0.5 USDT plan without trusting an unrelated legacy entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-plans-'))
    directories.push(directory)
    const entropy = new Uint8Array(32).fill(41)
    const filePath = join(directory, 'funding-plans.json.enc')
    const keys = deriveRailgunKeys(entropy, PROFILE_ID)
    const legacy = {
      version: 1,
      operationId: 'completed-legacy-operation',
      plan: { profileId: 'legacy-schema-without-current-fields' }
    }
    try {
      await writeEncryptedRailgunJSON(
        filePath,
        keys.journalKey,
        'funding-plans',
        { version: 1, profileId: PROFILE_ID, plans: [legacy] }
      )
    } finally {
      keys.wipe()
    }

    const store = new AnonymousFundingPlanStore(directory, PROFILE_ID)
    const current = halfUsdtPlan()
    await expect(
      store.save(entropy, 'current-half-usdt-operation', current)
    ).resolves.toBeUndefined()
    await expect(
      store.get(entropy, 'current-half-usdt-operation')
    ).resolves.toEqual(current)
    await expect(
      store.get(entropy, 'completed-legacy-operation')
    ).rejects.toThrow('Encrypted Anonymous funding plan is invalid')

    const readKeys = deriveRailgunKeys(entropy, PROFILE_ID)
    try {
      const stored = await readEncryptedRailgunJSON<{
        readonly plans: readonly unknown[]
      }>(filePath, readKeys.journalKey, 'funding-plans')
      expect(stored?.plans).toHaveLength(2)
      expect(stored?.plans[0]).toEqual(legacy)
    } finally {
      readKeys.wipe()
      entropy.fill(0)
    }
  })

  it('still rejects a corrupt plan for the requested operation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-plans-'))
    directories.push(directory)
    const entropy = new Uint8Array(32).fill(42)
    const filePath = join(directory, 'funding-plans.json.enc')
    const keys = deriveRailgunKeys(entropy, PROFILE_ID)
    try {
      await writeEncryptedRailgunJSON(
        filePath,
        keys.journalKey,
        'funding-plans',
        {
          version: 1,
          profileId: PROFILE_ID,
          plans: [
            {
              version: 1,
              operationId: 'requested-corrupt-operation',
              plan: { profileId: 'corrupt' }
            }
          ]
        }
      )
    } finally {
      keys.wipe()
    }

    const store = new AnonymousFundingPlanStore(directory, PROFILE_ID)
    await expect(
      store.get(entropy, 'requested-corrupt-operation')
    ).rejects.toThrow('Encrypted Anonymous funding plan is invalid')
    entropy.fill(0)
  })
})
