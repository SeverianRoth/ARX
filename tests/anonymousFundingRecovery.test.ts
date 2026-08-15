import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  hexlify,
  Interface,
  Transaction,
  Wallet,
  type JsonRpcProvider
} from 'ethers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AnonymousFundingCoordinator } from '../src/main/privacy/anonymousFundingCoordinator'
import { AnonymousFundingJournal } from '../src/main/privacy/anonymousFundingJournal'
import type { AnonymousRailgunService } from '../src/main/privacy/anonymousRailgunService'
import type { RailgunShieldProviderAccess } from '../src/main/privacy/railgunPublicShield'
import {
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS
} from '../src/main/privacy/railgunProtocol'
import { deriveEvmPrivateKey, mnemonicToSeed } from '../src/main/wallet/derivation'
import type { WalletEngine } from '../src/main/wallet/engine'
import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  splitProportionalFeeAtomic
} from '../src/shared/arxFees'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const ERC20 = new Interface([
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)'
])
const directories: string[] = []

function shieldMetadata(amountAtomic: string) {
  const { feeAmount, netAmount } = splitProportionalFeeAtomic(
    BigInt(amountAtomic),
    ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
  )
  return {
    treasuryRailgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
    userAmountAtomic: netAmount.toString(),
    treasuryAmountAtomic: feeAmount.toString(),
    userProtocolDeductionAtomic: ((netAmount * 25n) / 10_000n).toString(),
    treasuryProtocolDeductionAtomic: ((feeAmount * 25n) / 10_000n).toString()
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

async function waitForStage(
  coordinator: AnonymousFundingCoordinator,
  stage: string
): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const operations = await coordinator.listOperations()
    if (operations.some((operation) => operation.stage === stage)) return
    const failed = operations.find((operation) => operation.stage === 'failed')
    if (failed) {
      throw new Error(
        `Anonymous funding failed before ${stage}: ${failed.error ?? 'unknown error'}`
      )
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${stage}`)
}

describe('Anonymous funding restart recovery', () => {
  it('keeps listing read-only and preserves recoverable failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-failure-'))
    directories.push(directory)
    const anonymousEntropy = new Uint8Array(32).fill(92)
    const anonymousDataDirectory = join(directory, 'anonymous')
    const profileId = 'anonymous-failure-test'
    const journal = new AnonymousFundingJournal(
      join(anonymousDataDirectory, 'railgun'),
      profileId
    )
    const reviewed = await journal.create(anonymousEntropy, {
      authorizationScope: 'funded-test',
      sourceProfile: 'agent',
      sourceAsset: 'usdt',
      sourceAmount: '10',
      principalUsdtAtomic: '10000000'
    })
    await journal.transition(anonymousEntropy, reviewed.id, 'authorized')
    await journal.transition(anonymousEntropy, reviewed.id, 'failed', {
      error: 'The live gas cap changed before signing',
      recoverable: true
    })
    const sourceEngine = { getStatus: vi.fn() } as unknown as WalletEngine
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: `${profileId}-rotated-public` }
      })),
      getPrivacySessionEntropy: () => Buffer.from(anonymousEntropy),
      getPrivacyProfileId: () => profileId
    } as unknown as WalletEngine
    const coordinator = new AnonymousFundingCoordinator({
      mainEngine: { getStatus: vi.fn() } as unknown as WalletEngine,
      agentEngine: sourceEngine,
      anonymousEngine,
      anonymousService: {} as AnonymousRailgunService,
      providerAccess: {} as RailgunShieldProviderAccess,
      anonymousDataDirectory
    })
    const initialize = vi.spyOn(coordinator, 'initialize')

    await expect(coordinator.listOperations()).resolves.toMatchObject([
      {
        id: reviewed.id,
        stage: 'failed',
        error: 'The live gas cap changed before signing',
        recoverable: true
      }
    ])
    expect(initialize).not.toHaveBeenCalled()

    await coordinator.initialize()
    await expect(coordinator.listOperations()).resolves.toMatchObject([
      {
        id: reviewed.id,
        stage: 'failed',
        error: 'The live gas cap changed before signing',
        recoverable: true
      }
    ])
    expect(sourceEngine.getStatus).not.toHaveBeenCalled()

    await coordinator.dispose()
    anonymousEntropy.fill(0)
  })

  it('restores the encrypted exact shield plan and resumes POI without rebroadcast', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-restart-'))
    directories.push(directory)
    const sourceSeed = mnemonicToSeed(STANDARD_MNEMONIC)
    const sourcePrivateKey = deriveEvmPrivateKey(sourceSeed)
    const sourceAddress = new Wallet(hexlify(sourcePrivateKey)).address
    sourcePrivateKey.fill(0)
    const anonymousEntropy = new Uint8Array(32).fill(91)
    const sourceEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-restart-test', evmAddress: sourceAddress }
      })),
      getSessionSeed: () => Buffer.from(sourceSeed),
      runEthereumExclusive: async <T>(
        operation: (profile: {
          id: string
          evmAddress: string
        }) => Promise<T>
      ) =>
        operation({ id: 'agent-restart-test', evmAddress: sourceAddress })
    } as unknown as WalletEngine
    const mainEngine = { getStatus: vi.fn() } as unknown as WalletEngine
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'anonymous-restart-test-rotated-public' }
      })),
      getPrivacySessionEntropy: () => Buffer.from(anonymousEntropy),
      getPrivacyProfileId: () => 'anonymous-restart-test'
    } as unknown as WalletEngine
    let privateSpendable = false
    const prepareShield = vi.fn(async ({ amountAtomic }) => ({
      transaction: {
        to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        data: `0x12345678${'00'.repeat(32)}`,
        value: '0',
        chainId: 1
      },
      gasEstimate: '100000',
      recipientRailgunAddress: '0zk-restart-test',
      tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
      amountAtomic,
      ...shieldMetadata(amountAtomic)
    }))
    const anonymousService = {
      getStatus: vi.fn(async () => ({
        balances: {
          spendable: '0',
          shieldPending: '0',
          shieldBlocked: '0',
          proofSubmitted: '0',
          missingInternalPoi: '0',
          missingExternalPoi: '0'
        }
      })),
      getShieldSignatureMessage: vi.fn(async () => 'RAILGUN_SHIELD'),
      prepareShield,
      validatePreparedShield: vi.fn(async () => undefined),
      refreshBalances: vi.fn(async () => ({
        balances: {
          spendable: privateSpendable ? '9925125' : '0',
          shieldPending: privateSpendable ? '0' : '9925125',
          shieldBlocked: '0',
          proofSubmitted: '0',
          missingInternalPoi: '0',
          missingExternalPoi: '0'
        },
        poi: privateSpendable
          ? { progress: 100, operationId: 'poi-restart-test' }
          : { progress: 0, operationId: 'poi-restart-test' }
      }))
    } as unknown as AnonymousRailgunService
    const receipts = new Map<string, unknown>()
    const provider = {
      call: vi.fn(async (request: { data: string }) => {
        const selector = request.data.slice(0, 10)
        if (selector === ERC20.getFunction('balanceOf')!.selector) {
          return ERC20.encodeFunctionResult('balanceOf', [10_000_000n])
        }
        if (selector === ERC20.getFunction('allowance')!.selector) {
          return ERC20.encodeFunctionResult('allowance', [10_000_000n])
        }
        throw new Error('Unexpected provider call')
      }),
      estimateGas: vi.fn(async () => 100_000n),
      getFeeData: vi.fn(async () => ({
        gasPrice: 18n,
        maxFeePerGas: 20n,
        maxPriorityFeePerGas: 2n
      })),
      getTransactionCount: vi.fn(async () => 0),
      getTransactionReceipt: vi.fn(async (transactionHash: string) =>
        receipts.get(transactionHash)
      ),
      broadcastTransaction: vi.fn(async (rawTransaction: string) => {
        const transaction = Transaction.from(rawTransaction)
        const receipt = { status: 1, blockNumber: 25_700_100, fee: 2_000_000n }
        receipts.set(transaction.hash!, receipt)
        return { hash: transaction.hash }
      }),
      getTransaction: vi.fn(async () => undefined),
      waitForTransaction: vi.fn(async (transactionHash: string) =>
        receipts.get(transactionHash)
      )
    }
    const providerAccess: RailgunShieldProviderAccess = {
      run: async <T>(operation: (value: JsonRpcProvider) => Promise<T>) =>
        operation(provider as unknown as JsonRpcProvider)
    }
    const options = {
      mainEngine,
      agentEngine: sourceEngine,
      anonymousEngine,
      anonymousService,
      providerAccess,
      anonymousDataDirectory: join(directory, 'anonymous')
    }
    const first = new AnonymousFundingCoordinator(options)
    const preview = await first.previewFundedTest({
      sourceAsset: 'usdt',
      sourceAmount: '10'
    })
    await first.authorize(preview.id)
    await waitForStage(first, 'poi-standby')
    await first.dispose()

    expect(provider.broadcastTransaction).toHaveBeenCalledTimes(1)
    expect(prepareShield).toHaveBeenCalledTimes(1)
    const encryptedPlan = await readFile(
      join(
        directory,
        'anonymous',
        'railgun',
        'funding-plans.json.enc'
      ),
      'utf8'
    )
    expect(encryptedPlan).not.toContain(RAILGUN_ETHEREUM_PROXY_ADDRESS)
    expect(encryptedPlan).not.toContain('0zk-restart-test')

    privateSpendable = true
    const second = new AnonymousFundingCoordinator(options)
    await second.initialize()
    await second.waitForRun(preview.id)
    await expect(second.listOperations()).resolves.toMatchObject([
      {
        id: preview.id,
        stage: 'spendable',
        terminalAsset: '0zk-usdt',
        automaticUnshield: false,
        poiOperationId: 'poi-restart-test'
      }
    ])
    expect(provider.broadcastTransaction).toHaveBeenCalledTimes(1)
    expect(prepareShield).toHaveBeenCalledTimes(1)
    expect(mainEngine.getStatus).not.toHaveBeenCalled()

    await second.dispose()
    sourceSeed.fill(0)
    anonymousEntropy.fill(0)
  }, 45_000)
})
