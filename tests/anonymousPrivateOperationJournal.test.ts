import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { AnonymousPrivateOperationPreview } from '../src/shared/privacy'
import {
  AnonymousPrivateOperationJournal,
  type AnonymousPrivateOperationRecord
} from '../src/main/privacy/anonymousPrivateOperationJournal'
import {
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunBroadcasterQuote,
  type RailgunPreparedPrivateTransaction,
  type RailgunPrivateSwapEstimate
} from '../src/main/privacy/railgunProtocol'
import type { RailgunPrivateSwapRoutePlan } from '../src/main/privacy/railgunPrivateSwap'
import { getEthereumSwapAsset } from '../src/main/swap/ethereumSwapConfig'
import { encodeV3Path } from '../src/main/swap/ethereumSwapUtils'

const operationId = 'private-operation-test-0001'
const entropy = Buffer.alloc(32, 7)

function broadcaster(): RailgunBroadcasterQuote {
  return {
    railgunAddress: `0zk${'q'.repeat(100)}`,
    tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
    feePerUnitGas: '1000000000000',
    expiration: Date.now() + 120_000,
    feesId: 'fee-test',
    relayAdapt: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
    reliability: 1,
    availableWallets: 2,
    useRelayAdapt: true
  }
}

function plan(): RailgunPrivateSwapRoutePlan {
  const usdt = getEthereumSwapAsset('usdt-ethereum')!
  const weth = getEthereumSwapAsset('eth-ethereum')!
  return {
    version: 1,
    operationId,
    provider: 'uniswap',
    grossUsdtAmountAtomic: '2500000',
    dexInputUsdtAtomic: '2493750',
    unshieldFeeUsdtAtomic: '6250',
    quotedWethAtomic: '1300000000000000',
    minimumWethBeforeShieldAtomic: '1287000000000000',
    slippageBasisPoints: 100,
    quoteBlock: 22_000_000,
    deadline: Math.floor(Date.now() / 1000) + 180,
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
    gasPrice: '1000000000',
    route: {
      kind: 'uniswap-v3',
      assets: [usdt, weth],
      pools: ['0x0000000000000000000000000000000000000010'],
      fees: [500],
      path: encodeV3Path([usdt.address, weth.address], [500])
    },
    publicRoute: [{
      poolAddress: '0x0000000000000000000000000000000000000010',
      tokenInSymbol: 'USDT',
      tokenOutSymbol: 'ETH',
      feeBasisPoints: 5
    }],
    crossContractCalls: [
      {
        to: RAILGUN_ETHEREUM_USDT_ADDRESS,
        data: '0x0102',
        value: '0'
      }
    ]
  }
}

function estimate(): RailgunPrivateSwapEstimate {
  return {
    operationId,
    grossUsdtAmountAtomic: '2500000',
    dexInputUsdtAtomic: '2493750',
    unshieldFeeUsdtAtomic: '6250',
    minimumWethBeforeShieldAtomic: '1287000000000000',
    minimumPrivateWethAtomic: '1283782500000000',
    shieldFeeWethAtomic: '3217500000000',
    gasEstimate: '800000',
    gasPrice: '1000000000',
    broadcasterFeeUsdtAtomic: '10000',
    overallBatchMinGasPrice: '1000000000',
    broadcaster: broadcaster()
  }
}

function preview(): AnonymousPrivateOperationPreview {
  return {
    version: 1,
    id: operationId,
    kind: 'private-usdt-to-weth',
    inputAsset: '0zk-usdt',
    outputAsset: '0zk-weth',
    inputAmountAtomic: '2500000',
    outputAmountAtomic: '1300000000000000',
    minimumOutputAtomic: '1283782500000000',
    protocolFeeAtomic: '6250',
    protocolFees: [
      {
        asset: 'usdt',
        amountAtomic: '6250',
        label: 'RAILGUN unshield deduction'
      },
      {
        asset: 'weth',
        amountAtomic: '3217500000000',
        label: 'RAILGUN reshield deduction'
      }
    ],
    broadcasterFeeUsdtAtomic: '10000',
    gasEstimate: '800000',
    gasPrice: '1000000000',
    routeLabel: 'RAILGUN + direct Uniswap private swap',
    routeHops: ['USDT → WETH'],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    userAuthorizationRequired: true,
    automaticFundingStage: false
  }
}

function record(): AnonymousPrivateOperationRecord {
  const now = new Date().toISOString()
  return {
    version: 1,
    operation: {
      version: 1,
      id: operationId,
      kind: 'private-usdt-to-weth',
      stage: 'reviewed',
      preview: preview(),
      createdAt: now,
      updatedAt: now
    },
    baselineUsdtSpendableAtomic: '9975000',
    baselineWethSpendableAtomic: '0',
    baselineUsdtTotalAtomic: '9975000',
    baselineWethTotalAtomic: '0',
    privateSwap: { plan: plan(), estimate: estimate() }
  }
}

function prepared(): RailgunPreparedPrivateTransaction {
  return {
    version: 1,
    operationId,
    operationKind: 'private-usdt-to-weth',
    useRelayAdapt: true,
    transaction: {
      to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      data: '0x0102',
      value: '0',
      chainId: 1
    },
    nullifiers: [`0x${'11'.repeat(32)}`],
    preTransactionPois: { list: { leaf: { proof: 'encrypted-test' } } },
    expectedShieldNpk: `0x${'33'.repeat(32)}`,
    overallBatchMinGasPrice: '1000000000',
    broadcaster: broadcaster(),
    generatedAt: new Date().toISOString()
  }
}

describe('Anonymous private-operation encrypted journal', () => {
  it('keeps concurrent writes from independent instances and admits one active operation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-concurrent-'))
    const journals = Array.from({ length: 5 }, () =>
      new AnonymousPrivateOperationJournal(directory, 'anonymous:test-profile'))
    const ids = journals.map((_, index) => 'private-concurrent-test-' + index)
    await Promise.all(journals.map((journal, index) => {
      const entry: AnonymousPrivateOperationRecord = JSON.parse(
        JSON.stringify(record()).replaceAll(operationId, ids[index]))
      return journal.create(entropy, entry)
    }))
    expect((await journals[0].list(entropy)).map(({ operation }) => operation.id).sort())
      .toEqual(ids)
    const attempts = await Promise.allSettled(journals.map((journal, index) =>
      journal.transition(entropy, ids[index], 'authorized')))
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    expect((await journals[0].list(entropy)).filter(({ operation }) => operation.stage === 'authorized')).toHaveLength(1)
  })

  it('checkpoints the exact proof before broadcast and resumes every stage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-journal-'))
    const journal = new AnonymousPrivateOperationJournal(
      directory,
      'anonymous:test-profile'
    )
    await journal.create(entropy, record())
    await journal.transition(entropy, operationId, 'authorized')
    await journal.transition(entropy, operationId, 'proof-generating')
    const proofReady = await journal.savePrepared(
      entropy,
      operationId,
      prepared()
    )
    expect(proofReady.operation.stage).toBe('proof-ready')
    expect(proofReady.prepared?.transaction.data).toBe('0x0102')
    await journal.transition(entropy, operationId, 'broadcasting')
    await journal.transition(entropy, operationId, 'confirming', {
      publicTransactionHash: `0x${'22'.repeat(32)}`,
      submittedAt: new Date().toISOString()
    })
    const confirmed = await journal.transition(
      entropy,
      operationId,
      'confirmed',
      {
        confirmedAt: new Date().toISOString(),
        blockNumber: 22_000_001,
        networkFeeWei: '1234',
        settledOutputAtomic: '1283782500000000',
        settledPrivateUsdtDebitAtomic: '2510000',
        settledPrivateUsdtRemainderAtomic: '7465000',
        settledPrivateWethRemainderAtomic: '1283782500000000'
      }
    )
    expect(confirmed.operation.stage).toBe('confirmed')
    expect(confirmed.operation.publicTransactionHash).toBe(
      `0x${'22'.repeat(32)}`
    )
    await expect(
      journal.transition(entropy, operationId, 'broadcasting')
    ).rejects.toThrow(/cannot transition/)

    const serialized = await readFile(
      join(directory, 'private-operations.json.enc'),
      'utf8'
    )
    expect(serialized).not.toContain(operationId)
    expect(serialized).not.toContain('encrypted-test')
    expect(serialized).not.toContain(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS)
  })

  it('rejects a proof checkpoint before explicit authorization', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-journal-'))
    const journal = new AnonymousPrivateOperationJournal(
      directory,
      'anonymous:test-profile'
    )
    await journal.create(entropy, record())
    await expect(
      journal.savePrepared(entropy, operationId, prepared())
    ).rejects.toThrow(/only checkpoint while generating/)
  })
})
