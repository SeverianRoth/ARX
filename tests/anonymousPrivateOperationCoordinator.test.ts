import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Interface, type JsonRpcProvider, type TransactionReceipt } from 'ethers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AnonymousPrivateOperationCoordinator,
  isRetryablePrivateObservationError,
  privateFailureRequiresFreshReview,
  type AnonymousPrivateProviderAccess
} from '../src/main/privacy/anonymousPrivateOperationCoordinator'
import { AnonymousPrivateOperationJournal } from '../src/main/privacy/anonymousPrivateOperationJournal'
import type { AnonymousRailgunService } from '../src/main/privacy/anonymousRailgunService'
import {
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunPreparedPrivateTransaction,
  type RailgunPrivateSwapEstimate,
  type RailgunPrivateTransferEstimate,
  type RailgunUnshieldCostEstimate,
  type RailgunUnshieldEstimate,
  type RailgunUnshieldKind
} from '../src/main/privacy/railgunProtocol'
import type { RailgunPrivateSwapRoutePlan } from '../src/main/privacy/railgunPrivateSwap'
import type { ProxyService } from '../src/main/network/proxyService'
import type { WalletEngine } from '../src/main/wallet/engine'

const TRANSFER = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])
const PROFILE_ID = 'anonymous-private-coordinator-test'
const RECIPIENT = '0x00000000000000000000000000000000000000A1'
const HASH_ONE = `0x${'11'.repeat(32)}`
const HASH_TWO = `0x${'22'.repeat(32)}`
const NULLIFIER = `0x${'33'.repeat(32)}`
const HISTORY_TXID = `0x${'55'.repeat(32)}`
const PRIVATE_RECIPIENT = `0zk${'q'.repeat(100)}`
const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

function balances(spendable = '10000000') {
  return {
    spendable,
    shieldPending: '0',
    shieldBlocked: '0',
    proofSubmitted: '0',
    missingInternalPoi: '0',
    missingExternalPoi: '0'
  }
}

function wethBalances(spendable = '5000000000000000') {
  return {
    spendable,
    shieldPending: '0',
    shieldBlocked: '0',
    proofSubmitted: '0',
    missingInternalPoi: '0',
    missingExternalPoi: '0'
  }
}

function withdrawalActivity(asset: '0zk-usdt' | '0zk-weth' = '0zk-usdt') {
  const denominations = asset === '0zk-usdt'
    ? ([100, 500, 1000] as const)
    : (['0.1', '0.5', '1'] as const)
  return {
    version: 1 as const,
    asset,
    eligibilityBlock: 21_999_000,
    scannedFromBlock: 21_999_001,
    scannedToBlock: 21_999_988,
    confirmationDepth: 12,
    generatedAt: new Date().toISOString(),
    cards: denominations.map((denomination) => ({
      asset,
      denomination,
      ...(asset === '0zk-usdt' ? { denominationUsd: denomination } : {}),
      netOutputAtomic: asset === '0zk-usdt'
        ? `${denomination}000000`
        : denomination === '0.1'
          ? '100000000000000000'
          : denomination === '0.5'
            ? '500000000000000000'
            : '1000000000000000000',
      similarityBandAtomic: '300000',
      comparableConfirmedCount: 0,
      tone: 'red' as const,
      label: 'Unsafe' as const,
      matchingTransactionHashes: []
    })) as unknown as readonly [
      ReturnType<typeof activityCard>,
      ReturnType<typeof activityCard>,
      ReturnType<typeof activityCard>
    ]
  }
}

function activityCard() {
  return {
    asset: '0zk-usdt' as const,
    denomination: 100 as const,
    denominationUsd: 100 as const,
    netOutputAtomic: '100000000',
    similarityBandAtomic: '300000',
    comparableConfirmedCount: 0,
    tone: 'red' as const,
    label: 'Unsafe' as const,
    matchingTransactionHashes: [] as readonly string[]
  }
}

function estimate(
  operationId: string,
  kind: RailgunUnshieldKind
): RailgunUnshieldEstimate {
  const native = kind === 'weth-to-native-eth'
  return {
    operationId,
    kind,
    tokenAddress: native
      ? RAILGUN_ETHEREUM_WETH_ADDRESS
      : RAILGUN_ETHEREUM_USDT_ADDRESS,
    recipientAddress: RECIPIENT,
    targetNetOutputAtomic: native ? '1000000000000000' : '1000000',
    grossPrivateDebitAtomic: native ? '1002506265664161' : '1002507',
    protocolFeeAtomic: native ? '2506265664161' : '2507',
    netPublicOutputAtomic: native ? '1000000000000000' : '1000000',
    gasEstimate: '600000',
    gasPrice: '1000000000',
    broadcasterFeeUsdtAtomic: '10000',
    overallBatchMinGasPrice: '1000000000',
    broadcaster: {
      railgunAddress: `0zk${'q'.repeat(100)}`,
      tokenAddress: native
        ? RAILGUN_ETHEREUM_WETH_ADDRESS
        : RAILGUN_ETHEREUM_USDT_ADDRESS,
      feePerUnitGas: '1000000000000',
      expiration: Date.now() + 120_000,
      feesId: 'fixture-fee',
      relayAdapt: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      reliability: 1,
      availableWallets: 2,
      useRelayAdapt: native
    },
    selectedNotes: [{ nullifier: NULLIFIER, eligibilityBlock: 21_999_000 }]
  }
}

function prepared(value: RailgunUnshieldEstimate): RailgunPreparedPrivateTransaction {
  return {
    version: 1,
    operationId: value.operationId,
    operationKind: value.kind,
    useRelayAdapt: value.kind === 'weth-to-native-eth',
    transaction: {
      to: value.kind === 'weth-to-native-eth'
        ? RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS
        : RAILGUN_ETHEREUM_PROXY_ADDRESS,
      data: '0x0102',
      value: '0',
      chainId: 1
    },
    nullifiers: [NULLIFIER],
    preTransactionPois: { fixture: true },
    overallBatchMinGasPrice: value.overallBatchMinGasPrice,
    broadcaster: value.broadcaster,
    generatedAt: new Date().toISOString()
  }
}

function usdtReceipt(hash: string, amount: bigint): TransactionReceipt {
  const encoded = TRANSFER.encodeEventLog(TRANSFER.getEvent('Transfer'), [
    RAILGUN_ETHEREUM_PROXY_ADDRESS,
    RECIPIENT,
    amount
  ])
  return {
    hash,
    status: 1,
    blockNumber: 22_000_000,
    gasUsed: 500_000n,
    gasPrice: 1_000_000_000n,
    logs: [{
      address: RAILGUN_ETHEREUM_USDT_ADDRESS,
      topics: encoded.topics,
      data: encoded.data
    }]
  } as unknown as TransactionReceipt
}

function nativeReceipt(hash: string): TransactionReceipt {
  return {
    hash,
    status: 1,
    blockNumber: 22_000_000,
    gasUsed: 500_000n,
    gasPrice: 1_000_000_000n,
    logs: []
  } as unknown as TransactionReceipt
}

function harness(options: {
  readonly directory: string
  readonly kind: RailgunUnshieldKind
  readonly broadcast: (
    request: { readonly prepared: RailgunPreparedPrivateTransaction }
  ) => Promise<{ readonly transactionHash: string; readonly submittedAt: string }>
  readonly receipt: (hash: string) => TransactionReceipt
  readonly nativeDelta?: bigint
  readonly initialUsdtAtomic?: string
  readonly initialWethAtomic?: string
  readonly settledUsdtAtomic?: string
  readonly settledWethAtomic?: string
  readonly nativeFeeAsset?: 'weth' | 'usdt'
}) {
  const entropy = Buffer.alloc(32, 41)
  const anonymousEngine = {
    getStatus: vi.fn(async () => ({
      unlocked: true,
      profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
    })),
    getPrivacySessionEntropy: () => Buffer.from(entropy),
    getPrivacyProfileId: () => PROFILE_ID,
    registerSessionDisposer: vi.fn(() => vi.fn())
  } as unknown as WalletEngine
  const prepareUnshield = vi.fn(async (request: {
    readonly operationId: string
    readonly estimate: RailgunUnshieldEstimate
  }) => prepared(request.estimate))
  let settled = false
  const broadcastPrivateTransaction = vi.fn(async (request: {
    readonly prepared: RailgunPreparedPrivateTransaction
  }) => {
    const result = await options.broadcast(request)
    settled = true
    return result
  })
  const validateRelayAdaptReceipt = vi.fn(async () => ({ succeeded: true }))
  const scanWithdrawalActivity = vi.fn(async (request?: {
    readonly asset?: '0zk-usdt' | '0zk-weth'
  }) => withdrawalActivity(request?.asset))
  const settledUsdtAtomic = options.settledUsdtAtomic ??
    (options.kind === 'usdt'
      ? '8987493'
      : options.nativeFeeAsset === 'usdt'
        ? '9990000'
        : '10000000')
  const settledWethAtomic = options.settledWethAtomic ??
    (options.kind === 'weth-to-native-eth'
      ? options.nativeFeeAsset === 'usdt'
        ? '3997493734335839'
        : '3997493734325839'
      : '5000000000000000')
  const currentStatus = () => ({
    balances: balances(
      settled ? settledUsdtAtomic : options.initialUsdtAtomic
    ),
    wethBalances: wethBalances(
      settled ? settledWethAtomic : options.initialWethAtomic
    )
  })
  const service = {
    getStatus: vi.fn(async () => currentStatus()),
    refreshBalances: vi.fn(async () => currentStatus()),
    estimateUnshield: vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
    }) => {
      const value = estimate(request.operationId, request.kind)
      return request.kind === 'weth-to-native-eth' &&
          options.nativeFeeAsset === 'usdt'
        ? {
            ...value,
            broadcaster: {
              ...value.broadcaster,
              tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS
            }
          }
        : value
    }),
    scanWithdrawalActivity,
    prepareUnshield,
    broadcastPrivateTransaction,
    validateRelayAdaptReceipt
  } as unknown as AnonymousRailgunService
  const provider = {
    getTransactionReceipt: vi.fn(async (hash: string) => options.receipt(hash)),
    getBlockNumber: vi.fn(async () => 22_000_001),
    getBalance: vi.fn(async (_address: string, blockTag: number) => {
      const before = 5_000_000_000_000_000n
      return blockTag === 21_999_999
        ? before
        : before + (options.nativeDelta ?? 1_000_000_000_000_000n)
    })
  } as unknown as JsonRpcProvider
  const providerAccess: AnonymousPrivateProviderAccess = {
    run: <T>(operation: (value: JsonRpcProvider) => Promise<T>) =>
      operation(provider)
  }
  const coordinator = new AnonymousPrivateOperationCoordinator({
    anonymousEngine,
    service,
    proxyService: {} as ProxyService,
    railgunDirectory: options.directory,
    planner: {
      currentGasPrice: vi.fn(async () => '1000000000'),
      quote: vi.fn()
    },
    providerAccess
  })
  return {
    coordinator,
    entropy,
    service,
    prepareUnshield,
    broadcastPrivateTransaction,
    validateRelayAdaptReceipt,
    scanWithdrawalActivity
  }
}

describe('Anonymous private-operation coordinator', () => {
  it('binds pending reviews and operation history to their creating channel and profile', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-origin-'))
    directories.push(directory)
    const setup = harness({ directory, kind: 'usdt', broadcast: vi.fn(), receipt: vi.fn() })
    try {
      const request = { kind: 'usdt', netOutput: '1' } as const
      const desktop = await setup.coordinator.previewUnshield(request)
      const bridge = await setup.coordinator.previewUnshield(request, 'agent-bridge')
      const operations = (profile: 'main' | 'anonymous', origin: 'desktop' | 'agent-bridge') =>
        setup.coordinator.listOperations(profile, origin).then((items) => items.map((item) => item.id))
      expect(await operations('anonymous', 'agent-bridge')).toEqual([bridge.id])
      expect(await operations('anonymous', 'desktop')).toEqual([desktop.id])
      expect(await operations('main', 'desktop')).toEqual([])
      await expect(setup.coordinator.authorize(desktop.id, 'anonymous', 'agent-bridge')).rejects.toThrow()
      await expect(setup.coordinator.authorize(bridge.id, 'anonymous', 'desktop')).rejects.toThrow()
      await expect(setup.coordinator.authorize(desktop.id, 'main', 'desktop')).rejects.toThrow()
      expect(setup.prepareUnshield).not.toHaveBeenCalled()
    } finally {
      await setup.coordinator.dispose()
      setup.entropy.fill(0)
    }
  })

  it('retries only transient post-broadcast observation failures', () => {
    expect(
      isRetryablePrivateObservationError(
        Object.assign(new Error('provider failed'), { code: 'NETWORK_ERROR' })
      )
    ).toBe(true)
    expect(
      isRetryablePrivateObservationError(
        new Error('Anonymous RAILGUN refresh-balances timed out')
      )
    ).toBe(true)
    expect(
      isRetryablePrivateObservationError(
        new Error('Confirmed private debit exceeds reviewed amount')
      )
    ).toBe(false)
    expect(
      isRetryablePrivateObservationError(
        new Error('Private transaction reverted')
      )
    ).toBe(false)
    expect(
      privateFailureRequiresFreshReview(
        new Error(
          'Gas cost is too high for this broadcaster. Select Fee Ratio 1:1.'
        )
      )
    ).toBe(true)
    expect(
      privateFailureRequiresFreshReview(
        new Error('Gas cost is too high, please refresh and try again')
      )
    ).toBe(true)
    expect(
      privateFailureRequiresFreshReview(
        new Error(
          'RAILGUN broadcaster rejected the private transaction: any retained provider diagnostic'
        )
      )
    ).toBe(true)
  })

  it('settles a private send only after exact official history reconciliation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const entropy = Buffer.alloc(32, 41)
    let settled = false
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => PROFILE_ID,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine
    const transferEstimate = (
      operationId: string
    ): RailgunPrivateTransferEstimate => ({
      operationId,
      recipientRailgunAddress: PRIVATE_RECIPIENT,
      amountUsdtAtomic: '2500000',
      gasEstimate: '500000',
      gasPrice: '1000000000',
      broadcasterFeeUsdtAtomic: '10000',
      overallBatchMinGasPrice: '1000000000',
      broadcaster: estimate('fixture', 'usdt').broadcaster,
      selectedNullifiers: [NULLIFIER]
    })
    const preparePrivateTransfer = vi.fn(async (request: {
      readonly operationId: string
    }): Promise<RailgunPreparedPrivateTransaction> => ({
      version: 1,
      operationId: request.operationId,
      operationKind: 'private-usdt-transfer',
      useRelayAdapt: false,
      transaction: {
        to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        data: '0x0102',
        value: '0',
        chainId: 1
      },
      nullifiers: [NULLIFIER],
      preTransactionPois: { fixture: true },
      overallBatchMinGasPrice: '1000000000',
      broadcaster: transferEstimate(request.operationId).broadcaster,
      generatedAt: new Date().toISOString()
    }))
    const preparePrivateSwap = vi.fn()
    const prepareUnshield = vi.fn()
    const validateRelayAdaptReceipt = vi.fn()
    const getPrivateHistory = vi.fn(async () => settled
      ? [{
          id: HISTORY_TXID,
          txid: HISTORY_TXID,
          category: 'send' as const,
          timestamp: new Date().toISOString(),
          blockNumber: 22_000_000,
          received: [],
          sent: [{
            asset: '0zk-usdt' as const,
            amountAtomic: '2500000',
            counterpartyAddress: PRIVATE_RECIPIENT,
            hasValidPoi: true
          }],
          unshielded: [],
          change: [{
            asset: '0zk-usdt' as const,
            amountAtomic: '7490000',
            hasValidPoi: true
          }],
          broadcasterFeeUsdtAtomic: '10000'
        }]
      : [])
    const currentStatus = () => ({
      balances: balances(settled ? '7490000' : undefined),
      wethBalances: wethBalances()
    })
    const service = {
      getStatus: vi.fn(async () => currentStatus()),
      refreshBalances: vi.fn(async () => currentStatus()),
      getPrivateHistory,
      estimatePrivateTransfer: vi.fn(async (request: {
        readonly operationId: string
      }) => transferEstimate(request.operationId)),
      preparePrivateTransfer,
      preparePrivateSwap,
      prepareUnshield,
      broadcastPrivateTransaction: vi.fn(async () => {
        settled = true
        return {
          transactionHash: HASH_ONE,
          submittedAt: new Date().toISOString()
        }
      }),
      validateRelayAdaptReceipt
    } as unknown as AnonymousRailgunService
    const provider = {
      getTransactionReceipt: vi.fn(async () => nativeReceipt(HASH_ONE)),
      getBlockNumber: vi.fn(async () => 22_000_001)
    } as unknown as JsonRpcProvider
    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: directory,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote: vi.fn()
      },
      providerAccess: { run: (operation) => operation(provider) }
    })
    try {
      const preview = await coordinator.previewPrivateTransfer({
        recipientRailgunAddress: PRIVATE_RECIPIENT,
        amountUsdt: '2.5'
      })
      expect(preview).toMatchObject({
        kind: 'private-usdt-transfer',
        outputAsset: '0zk-usdt',
        privateRecipientAddress: PRIVATE_RECIPIENT,
        automaticFundingStage: false
      })
      expect(preview.recipientAddress).toBeUndefined()
      await coordinator.authorize(preview.id)
      await coordinator.waitForRun(preview.id)
      await expect(coordinator.listOperations()).resolves.toEqual([
        expect.objectContaining({
          id: preview.id,
          stage: 'confirmed',
          settledOutputAtomic: '2500000',
          settledPrivateUsdtDebitAtomic: '2510000',
          settledPrivateUsdtRemainderAtomic: '7490000',
          settledPrivateWethRemainderAtomic: '5000000000000000',
          settledPrivateHistoryTxids: [HISTORY_TXID]
        })
      ])
      expect(preparePrivateTransfer).toHaveBeenCalledTimes(1)
      expect(preparePrivateSwap).not.toHaveBeenCalled()
      expect(prepareUnshield).not.toHaveBeenCalled()
      expect(validateRelayAdaptReceipt).not.toHaveBeenCalled()
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })

  it('deducts the broadcaster fee from a near-max swap and reconciles the exact total', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const entropy = Buffer.alloc(32, 41)
    let settled = false
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => PROFILE_ID,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine
    const swapAmounts = (grossUsdtAmountAtomic: string) => {
      const gross = BigInt(grossUsdtAmountAtomic)
      const unshieldFee = gross / 400n
      return {
        grossUsdtAmountAtomic,
        dexInputUsdtAtomic: (gross - unshieldFee).toString(),
        unshieldFeeUsdtAtomic: unshieldFee.toString()
      }
    }
    const estimateFor = (
      operationId: string,
      grossUsdtAmountAtomic: string
    ): RailgunPrivateSwapEstimate => ({
      operationId,
      ...swapAmounts(grossUsdtAmountAtomic),
      minimumWethBeforeShieldAtomic: '1300000000000000',
      minimumPrivateWethAtomic: '1296750000000000',
      shieldFeeWethAtomic: '3250000000000',
      gasEstimate: '800000',
      gasPrice: '1000000000',
      broadcasterFeeUsdtAtomic: '10000',
      overallBatchMinGasPrice: '1000000000',
      broadcaster: estimate('fixture', 'usdt').broadcaster
    })
    const planFor = (
      operationId: string,
      grossUsdtAmountAtomic: string
    ): RailgunPrivateSwapRoutePlan => ({
      version: 1,
      operationId,
      provider: 'uniswap',
      ...swapAmounts(grossUsdtAmountAtomic),
      quotedWethAtomic: '1310000000000000',
      minimumWethBeforeShieldAtomic: '1300000000000000',
      slippageBasisPoints: 100,
      quoteBlock: 22_000_000,
      deadline: Math.floor(Date.now() / 1000) + 180,
      expiresAt: new Date(Date.now() + 180_000).toISOString(),
      gasPrice: '1000000000',
      route: {} as RailgunPrivateSwapRoutePlan['route'],
      publicRoute: [{
        poolAddress: '0x0000000000000000000000000000000000000010',
        tokenInSymbol: 'USDT',
        tokenOutSymbol: 'ETH',
        feeBasisPoints: 5
      }],
      crossContractCalls: [{
        to: RAILGUN_ETHEREUM_USDT_ADDRESS,
        data: '0x0102',
        value: '0'
      }]
    })
    const preparePrivateSwap = vi.fn(async (request: {
      readonly operationId: string
      readonly estimate: RailgunPrivateSwapEstimate
    }): Promise<RailgunPreparedPrivateTransaction> => ({
      version: 1,
      operationId: request.operationId,
      operationKind: 'private-usdt-to-weth',
      useRelayAdapt: true,
      transaction: {
        to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
        data: '0x0102',
        value: '0',
        chainId: 1
      },
      nullifiers: [NULLIFIER],
      preTransactionPois: { fixture: true },
      expectedShieldNpk: `0x${'44'.repeat(32)}`,
      overallBatchMinGasPrice: '1000000000',
      broadcaster: request.estimate.broadcaster,
      generatedAt: new Date().toISOString()
    }))
    const prepareUnshield = vi.fn()
    const validateRelayAdaptReceipt = vi.fn(async () => ({ succeeded: true }))
    const currentStatus = () => ({
      balances: balances(settled ? '0' : '2500000'),
      wethBalances: wethBalances(
        settled ? '6300000000000000' : undefined
      )
    })
    const service = {
      getStatus: vi.fn(async () => currentStatus()),
      refreshBalances: vi.fn(async () => currentStatus()),
      getPrivateSwapAmounts: vi.fn(async (request: {
        readonly grossUsdtAmountAtomic: string
      }) => swapAmounts(request.grossUsdtAmountAtomic)),
      estimatePrivateSwap: vi.fn(async (request: {
        readonly operationId: string
        readonly grossUsdtAmountAtomic: string
      }) => estimateFor(request.operationId, request.grossUsdtAmountAtomic)),
      preparePrivateSwap,
      prepareUnshield,
      broadcastPrivateTransaction: vi.fn(async () => {
        settled = true
        return {
          transactionHash: HASH_ONE,
          submittedAt: new Date().toISOString()
        }
      }),
      validateRelayAdaptReceipt
    } as unknown as AnonymousRailgunService
    const provider = {
      getTransactionReceipt: vi.fn(async () => nativeReceipt(HASH_ONE)),
      getBlockNumber: vi.fn(async () => 22_000_001)
    } as unknown as JsonRpcProvider
    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: directory,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote: vi.fn(async (request) => planFor(
          request.operationId,
          request.amounts.grossUsdtAmountAtomic
        ))
      },
      providerAccess: { run: (operation) => operation(provider) }
    })
    try {
      const preview = await coordinator.previewPrivateSwap({ amountUsdt: '2.5' })
      expect(preview).toMatchObject({
        inputAmountAtomic: '2500000',
        broadcasterFeeUsdtAtomic: '10000'
      })
      await coordinator.authorize(preview.id)
      await coordinator.waitForRun(preview.id)
      await expect(coordinator.listOperations()).resolves.toEqual([
        expect.objectContaining({
          id: preview.id,
          kind: 'private-usdt-to-weth',
          stage: 'confirmed',
          settledOutputAtomic: '1300000000000000',
          settledPrivateUsdtDebitAtomic: '2500000',
          settledPrivateUsdtRemainderAtomic: '0',
          settledPrivateWethRemainderAtomic: '6300000000000000'
        })
      ])
      expect(preparePrivateSwap).toHaveBeenCalledTimes(1)
      expect(service.getPrivateSwapAmounts).toHaveBeenNthCalledWith(1, {
        grossUsdtAmountAtomic: '2500000'
      })
      expect(service.getPrivateSwapAmounts).toHaveBeenNthCalledWith(2, {
        grossUsdtAmountAtomic: '2490000'
      })
      expect(service.estimatePrivateSwap).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          reviewedBroadcaster: expect.objectContaining({
            feesId: 'fixture-fee'
          })
        })
      )
      expect(prepareUnshield).not.toHaveBeenCalled()
      expect(validateRelayAdaptReceipt).toHaveBeenCalledTimes(1)
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })

  it('pins the broadcaster and keeps a high-water fee reserve inside a near-max USDT shield-out total', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const entropy = Buffer.alloc(32, 42)
    const agentRecipient = '0x00000000000000000000000000000000000000B2'
    const amountsFor = (grossPrivateDebitAtomic: string) => {
      const gross = BigInt(grossPrivateDebitAtomic)
      const protocolFee = gross / 400n
      return {
        grossPrivateDebitAtomic,
        protocolFeeAtomic: protocolFee.toString(),
        netPublicOutputAtomic: (gross - protocolFee).toString()
      }
    }
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => PROFILE_ID,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine
    const agentEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-near-max-test', evmAddress: agentRecipient }
      }))
    } as unknown as WalletEngine
    const getUnshieldAmounts = vi.fn(async (request: {
      readonly grossPrivateDebitAtomic: string
    }) => amountsFor(request.grossPrivateDebitAtomic))
    let unpinnedCostCalls = 0
    const estimateUnshieldCost = vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
      readonly grossPrivateDebitAtomic: string
      readonly recipientAddress: string
      readonly reviewedBroadcaster?: RailgunUnshieldCostEstimate['broadcaster']
    }): Promise<RailgunUnshieldCostEstimate> => {
      const amounts = amountsFor(request.grossPrivateDebitAtomic)
      const base = estimate(request.operationId, request.kind)
      const broadcasterFee = request.reviewedBroadcaster
        ? '10000'
        : (++unpinnedCostCalls % 2 === 1 ? '12000' : '10000')
      return {
        operationId: request.operationId,
        kind: request.kind,
        tokenAddress: base.tokenAddress,
        recipientAddress: request.recipientAddress,
        ...amounts,
        gasEstimate: base.gasEstimate,
        gasPrice: base.gasPrice,
        broadcasterFeeUsdtAtomic: broadcasterFee,
        overallBatchMinGasPrice: base.overallBatchMinGasPrice,
        broadcaster: request.reviewedBroadcaster ?? base.broadcaster
      }
    })
    const estimateUnshield = vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
      readonly targetNetOutputAtomic: string
      readonly recipientAddress: string
      readonly reviewedCost?: RailgunUnshieldCostEstimate
    }): Promise<RailgunUnshieldEstimate> => {
      const cost = request.reviewedCost
      if (!cost || cost.netPublicOutputAtomic !== request.targetNetOutputAtomic) {
        throw new Error('Unreviewed fixture cost')
      }
      if (
        BigInt(cost.grossPrivateDebitAtomic) +
          BigInt(cost.broadcasterFeeUsdtAtomic) > 2_500_000n
      ) {
        throw new Error('Fixture simulates exact-Max note-selection rejection')
      }
      return {
        ...cost,
        targetNetOutputAtomic: request.targetNetOutputAtomic,
        selectedNotes: estimate(request.operationId, request.kind).selectedNotes
      }
    })
    const service = {
      getStatus: vi.fn(async () => ({
        balances: balances('2500000'),
        wethBalances: wethBalances()
      })),
      getUnshieldAmounts,
      estimateUnshieldCost,
      estimateUnshield,
      scanWithdrawalActivity: vi.fn(async () => withdrawalActivity())
    } as unknown as AnonymousRailgunService
    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      publicEngines: {
        main: anonymousEngine,
        agent: agentEngine,
        anonymous: anonymousEngine
      },
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: directory,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote: vi.fn()
      },
      providerAccess: { run: vi.fn() } as unknown as AnonymousPrivateProviderAccess
    })
    try {
      const preview = await coordinator.previewUnshield({
        kind: 'usdt',
        amount: '2.5',
        destinationProfile: 'agent'
      })
      expect(preview).toMatchObject({
        kind: 'usdt',
        inputAmountAtomic: '2500000',
        outputAmountAtomic: '2481780',
        minimumOutputAtomic: '2481780',
        protocolFeeAtomic: '6220',
        broadcasterFeeUsdtAtomic: '10000',
        recipientAddress: agentRecipient,
        walletContextProfile: 'agent'
      })
      expect(getUnshieldAmounts).toHaveBeenNthCalledWith(1, {
        grossPrivateDebitAtomic: '2500000'
      })
      expect(getUnshieldAmounts).toHaveBeenNthCalledWith(2, {
        grossPrivateDebitAtomic: '2488000'
      })
      expect(estimateUnshieldCost).toHaveBeenNthCalledWith(1,
        expect.objectContaining({ grossPrivateDebitAtomic: '2500000' })
      )
      expect(estimateUnshieldCost).toHaveBeenNthCalledWith(2,
        expect.objectContaining({
          grossPrivateDebitAtomic: '2488000',
          reviewedBroadcaster: expect.objectContaining({
            feesId: 'fixture-fee'
          })
        })
      )
      expect(estimateUnshield).toHaveBeenCalledTimes(1)
      expect(estimateUnshield).toHaveBeenCalledWith(
        expect.objectContaining({
          targetNetOutputAtomic: '2481780',
          recipientAddress: agentRecipient,
          reviewedCost: expect.objectContaining({
            grossPrivateDebitAtomic: '2488000',
            broadcasterFeeUsdtAtomic: '10000'
          })
        })
      )
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })

  it('deducts a WETH broadcaster fee inside a near-max 0zk ETH shield-out total', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const entropy = Buffer.alloc(32, 44)
    const totalWeth = 2_500_000_000_000_000n
    const agentRecipient = '0x00000000000000000000000000000000000000B2'
    const amountsFor = (grossPrivateDebitAtomic: string) => {
      const gross = BigInt(grossPrivateDebitAtomic)
      const protocolFee = gross / 400n
      return {
        grossPrivateDebitAtomic,
        protocolFeeAtomic: protocolFee.toString(),
        netPublicOutputAtomic: (gross - protocolFee).toString()
      }
    }
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => PROFILE_ID,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine
    const agentEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-weth-near-max-test', evmAddress: agentRecipient }
      }))
    } as unknown as WalletEngine
    const getUnshieldAmounts = vi.fn(async (request: {
      readonly grossPrivateDebitAtomic: string
    }) => amountsFor(request.grossPrivateDebitAtomic))
    const estimateUnshieldCost = vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
      readonly grossPrivateDebitAtomic: string
      readonly recipientAddress: string
    }): Promise<RailgunUnshieldCostEstimate> => {
      const amounts = amountsFor(request.grossPrivateDebitAtomic)
      const base = estimate(request.operationId, request.kind)
      return {
        operationId: request.operationId,
        kind: request.kind,
        tokenAddress: base.tokenAddress,
        recipientAddress: request.recipientAddress,
        ...amounts,
        gasEstimate: base.gasEstimate,
        gasPrice: base.gasPrice,
        broadcasterFeeUsdtAtomic: base.broadcasterFeeUsdtAtomic,
        overallBatchMinGasPrice: base.overallBatchMinGasPrice,
        broadcaster: base.broadcaster
      }
    })
    const estimateUnshield = vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
      readonly targetNetOutputAtomic: string
      readonly recipientAddress: string
      readonly reviewedCost?: RailgunUnshieldCostEstimate
    }): Promise<RailgunUnshieldEstimate> => {
      const cost = request.reviewedCost
      if (!cost || cost.netPublicOutputAtomic !== request.targetNetOutputAtomic) {
        throw new Error('Unreviewed fixture cost')
      }
      if (
        BigInt(cost.grossPrivateDebitAtomic) +
          BigInt(cost.broadcasterFeeUsdtAtomic) > totalWeth
      ) {
        throw new Error('Fixture simulates exact-Max WETH note-selection rejection')
      }
      return {
        ...cost,
        targetNetOutputAtomic: request.targetNetOutputAtomic,
        selectedNotes: estimate(request.operationId, request.kind).selectedNotes
      }
    })
    const service = {
      getStatus: vi.fn(async () => ({
        balances: balances('0'),
        wethBalances: wethBalances(totalWeth.toString())
      })),
      getUnshieldAmounts,
      estimateUnshieldCost,
      estimateUnshield,
      scanWithdrawalActivity: vi.fn(async () => withdrawalActivity('0zk-weth'))
    } as unknown as AnonymousRailgunService
    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      publicEngines: {
        main: anonymousEngine,
        agent: agentEngine,
        anonymous: anonymousEngine
      },
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: directory,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote: vi.fn()
      },
      providerAccess: { run: vi.fn() } as unknown as AnonymousPrivateProviderAccess
    })
    try {
      const preview = await coordinator.previewUnshield({
        kind: 'weth-to-native-eth',
        amount: '0.0025',
        destinationProfile: 'agent'
      })
      expect(preview).toMatchObject({
        kind: 'weth-to-native-eth',
        inputAmountAtomic: totalWeth.toString(),
        outputAmountAtomic: '2493749999990025',
        minimumOutputAtomic: '2493749999990025',
        protocolFeeAtomic: '6249999999975',
        broadcasterFeeAsset: 'weth',
        broadcasterFeeUsdtAtomic: '10000',
        recipientAddress: agentRecipient,
        walletContextProfile: 'agent'
      })
      expect(getUnshieldAmounts).toHaveBeenNthCalledWith(1, {
        grossPrivateDebitAtomic: totalWeth.toString()
      })
      expect(getUnshieldAmounts).toHaveBeenNthCalledWith(2, {
        grossPrivateDebitAtomic: '2499999999990000'
      })
      expect(estimateUnshield).toHaveBeenCalledTimes(1)
      expect(estimateUnshield).toHaveBeenCalledWith(
        expect.objectContaining({
          targetNetOutputAtomic: '2493749999990025',
          reviewedCost: expect.objectContaining({
            grossPrivateDebitAtomic: '2499999999990000',
            broadcasterFeeUsdtAtomic: '10000',
            broadcaster: expect.objectContaining({
              tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS
            })
          })
        })
      )
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })

  it('keeps the complete WETH total when a USDT broadcaster is the approved fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const entropy = Buffer.alloc(32, 45)
    const totalWeth = 2_500_000_000_000_000n
    const fallbackFee = 125_000n
    const agentRecipient = '0x00000000000000000000000000000000000000B2'
    let usdtSpendable = 1_000_000n
    const amountsFor = (grossPrivateDebitAtomic: string) => {
      const gross = BigInt(grossPrivateDebitAtomic)
      const protocolFee = gross / 400n
      return {
        grossPrivateDebitAtomic,
        protocolFeeAtomic: protocolFee.toString(),
        netPublicOutputAtomic: (gross - protocolFee).toString()
      }
    }
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => PROFILE_ID,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine
    const agentEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-usdt-fallback-test', evmAddress: agentRecipient }
      }))
    } as unknown as WalletEngine
    const getUnshieldAmounts = vi.fn(async (request: {
      readonly grossPrivateDebitAtomic: string
    }) => amountsFor(request.grossPrivateDebitAtomic))
    const estimateUnshieldCost = vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
      readonly grossPrivateDebitAtomic: string
      readonly recipientAddress: string
    }): Promise<RailgunUnshieldCostEstimate> => {
      const base = estimate(request.operationId, request.kind)
      return {
        operationId: request.operationId,
        kind: request.kind,
        tokenAddress: base.tokenAddress,
        recipientAddress: request.recipientAddress,
        ...amountsFor(request.grossPrivateDebitAtomic),
        gasEstimate: base.gasEstimate,
        gasPrice: base.gasPrice,
        broadcasterFeeUsdtAtomic: fallbackFee.toString(),
        overallBatchMinGasPrice: base.overallBatchMinGasPrice,
        broadcaster: {
          ...base.broadcaster,
          tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS
        }
      }
    })
    const estimateUnshield = vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
      readonly targetNetOutputAtomic: string
      readonly reviewedCost?: RailgunUnshieldCostEstimate
    }): Promise<RailgunUnshieldEstimate> => {
      if (
        !request.reviewedCost ||
        request.reviewedCost.netPublicOutputAtomic !==
          request.targetNetOutputAtomic
      ) {
        throw new Error('Unreviewed fixture cost')
      }
      return {
        ...request.reviewedCost,
        targetNetOutputAtomic: request.targetNetOutputAtomic,
        selectedNotes: estimate(
          request.operationId,
          request.kind
        ).selectedNotes
      }
    })
    const service = {
      getStatus: vi.fn(async () => ({
        balances: balances(usdtSpendable.toString()),
        wethBalances: wethBalances(totalWeth.toString())
      })),
      getUnshieldAmounts,
      estimateUnshieldCost,
      estimateUnshield,
      scanWithdrawalActivity: vi.fn(async () => withdrawalActivity('0zk-weth'))
    } as unknown as AnonymousRailgunService
    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      publicEngines: {
        main: anonymousEngine,
        agent: agentEngine,
        anonymous: anonymousEngine
      },
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: directory,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote: vi.fn()
      },
      providerAccess: { run: vi.fn() } as unknown as AnonymousPrivateProviderAccess
    })
    try {
      const preview = await coordinator.previewUnshield({
        kind: 'weth-to-native-eth',
        amount: '0.0025',
        destinationProfile: 'agent'
      })
      expect(preview).toMatchObject({
        inputAmountAtomic: totalWeth.toString(),
        outputAmountAtomic: '2493750000000000',
        minimumOutputAtomic: '2493750000000000',
        broadcasterFeeAsset: 'usdt',
        broadcasterFeeUsdtAtomic: fallbackFee.toString(),
        recipientAddress: agentRecipient
      })
      expect(getUnshieldAmounts).toHaveBeenCalledTimes(1)
      expect(getUnshieldAmounts).toHaveBeenCalledWith({
        grossPrivateDebitAtomic: totalWeth.toString()
      })
      expect(estimateUnshield).toHaveBeenCalledWith(
        expect.objectContaining({
          reviewedCost: expect.objectContaining({
            grossPrivateDebitAtomic: totalWeth.toString(),
            broadcaster: expect.objectContaining({
              tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS
            })
          })
        })
      )

      usdtSpendable = fallbackFee - 1n
      await expect(
        coordinator.previewUnshield({
          kind: 'weth-to-native-eth',
          amount: '0.0025',
          destinationProfile: 'agent'
        })
      ).rejects.toThrow(/cannot pay the fallback broadcaster fee/i)
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })

  it('deducts all near-max fees before quoting USDT to native ETH for the fixed public wallet', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const entropy = Buffer.alloc(32, 43)
    const agentRecipient = '0x00000000000000000000000000000000000000B2'
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => PROFILE_ID,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine
    const agentEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-public-native-test', evmAddress: agentRecipient }
      }))
    } as unknown as WalletEngine
    const swapAmounts = (grossUsdtAmountAtomic: string) => {
      const gross = BigInt(grossUsdtAmountAtomic)
      const unshieldFee = gross / 400n
      return {
        grossUsdtAmountAtomic,
        dexInputUsdtAtomic: (gross - unshieldFee).toString(),
        unshieldFeeUsdtAtomic: unshieldFee.toString()
      }
    }
    const getPrivateSwapAmounts = vi.fn(async (request: {
      readonly grossUsdtAmountAtomic: string
    }) => swapAmounts(request.grossUsdtAmountAtomic))
    const quote = vi.fn(async (request: {
      readonly operationId: string
      readonly amounts: ReturnType<typeof swapAmounts>
      readonly outputMode?: 'private' | 'public-native'
      readonly recipientAddress?: string
    }): Promise<RailgunPrivateSwapRoutePlan> => ({
      version: 1,
      operationId: request.operationId,
      provider: 'uniswap',
      outputMode: request.outputMode,
      recipientAddress: request.recipientAddress,
      ...request.amounts,
      quotedWethAtomic: '2100000000000000',
      minimumWethBeforeShieldAtomic: '2000000000000000',
      slippageBasisPoints: 100,
      quoteBlock: 22_000_000,
      deadline: Math.floor(Date.now() / 1000) + 180,
      expiresAt: new Date(Date.now() + 180_000).toISOString(),
      gasPrice: '1000000000',
      route: {
        kind: 'uniswap-v3',
        assets: [],
        pools: [],
        fees: [],
        path: '0x'
      },
      publicRoute: [{
        poolAddress: '0x0000000000000000000000000000000000000010',
        tokenInSymbol: 'USDT',
        tokenOutSymbol: 'WETH',
        feeBasisPoints: 5
      }],
      crossContractCalls: []
    }))
    const estimatePrivateSwap = vi.fn(async (request: {
      readonly operationId: string
      readonly outputMode?: 'private' | 'public-native'
      readonly recipientAddress?: string
      readonly grossUsdtAmountAtomic: string
      readonly minimumWethBeforeShieldAtomic: string
    }): Promise<RailgunPrivateSwapEstimate> => ({
      operationId: request.operationId,
      outputMode: request.outputMode,
      recipientAddress: request.recipientAddress,
      outputAsset: 'eth',
      ...swapAmounts(request.grossUsdtAmountAtomic),
      minimumWethBeforeShieldAtomic: request.minimumWethBeforeShieldAtomic,
      minimumPrivateWethAtomic: request.minimumWethBeforeShieldAtomic,
      shieldFeeWethAtomic: '0',
      gasEstimate: '900000',
      gasPrice: '1000000000',
      broadcasterFeeUsdtAtomic: '10000',
      overallBatchMinGasPrice: '1000000000',
      broadcaster: estimate('fixture', 'usdt').broadcaster
    }))
    const service = {
      getStatus: vi.fn(async () => ({
        balances: balances('5000000'),
        wethBalances: wethBalances()
      })),
      getPrivateSwapAmounts,
      estimatePrivateSwap
    } as unknown as AnonymousRailgunService
    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      publicEngines: {
        main: anonymousEngine,
        agent: agentEngine,
        anonymous: anonymousEngine
      },
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: directory,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote
      },
      providerAccess: { run: vi.fn() } as unknown as AnonymousPrivateProviderAccess
    })
    try {
      const preview = await coordinator.previewUnshield({
        kind: 'usdt-to-native-eth',
        amount: '5',
        destinationProfile: 'agent'
      })
      expect(preview).toMatchObject({
        kind: 'usdt-to-native-eth',
        inputAsset: '0zk-usdt',
        outputAsset: 'eth',
        inputAmountAtomic: '5000000',
        minimumOutputAtomic: '2000000000000000',
        protocolFeeAtomic: '12475',
        broadcasterFeeUsdtAtomic: '10000',
        recipientAddress: agentRecipient,
        walletContextProfile: 'agent'
      })
      expect(preview.protocolFees).toEqual([{
        asset: 'usdt',
        amountAtomic: '12475',
        label: 'RAILGUN unshield deduction'
      }])
      expect(getPrivateSwapAmounts).toHaveBeenNthCalledWith(1, {
        grossUsdtAmountAtomic: '5000000'
      })
      expect(getPrivateSwapAmounts).toHaveBeenNthCalledWith(2, {
        grossUsdtAmountAtomic: '4990000'
      })
      expect(quote).toHaveBeenLastCalledWith(
        expect.objectContaining({
          outputMode: 'public-native',
          recipientAddress: agentRecipient,
          amounts: expect.objectContaining({
            grossUsdtAmountAtomic: '4990000',
            dexInputUsdtAtomic: '4977525'
          })
        })
      )
      expect(estimatePrivateSwap).toHaveBeenLastCalledWith(
        expect.objectContaining({
          outputMode: 'public-native',
          recipientAddress: agentRecipient,
          grossUsdtAmountAtomic: '4990000'
        })
      )
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })

  it('confirms only an exact USDT receipt output and rejects a one-unit mismatch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    let count = 0
    let receiptAmount = 1_000_000n
    const setup = harness({
      directory,
      kind: 'usdt',
      broadcast: async () => ({
        transactionHash: count++ === 0 ? HASH_ONE : HASH_TWO,
        submittedAt: new Date().toISOString()
      }),
      receipt: (hash) => usdtReceipt(hash, receiptAmount)
    })
    try {
      const exact = await setup.coordinator.previewUnshield({
        kind: 'usdt',
        netOutput: '1'
      })
      expect(exact.withdrawalActivity?.eligibilityBlock).toBe(21_999_000)
      expect(setup.scanWithdrawalActivity).toHaveBeenCalledWith({
        asset: '0zk-usdt',
        selectedNoteEligibilityBlocks: [21_999_000],
        ownTransactionHashes: []
      })
      await setup.coordinator.authorize(exact.id)
      await setup.coordinator.waitForRun(exact.id)
      expect(await setup.coordinator.listOperations()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: exact.id,
            stage: 'confirmed',
            settledOutputAtomic: '1000000',
            settledPrivateUsdtDebitAtomic: '1012507',
            settledPrivateUsdtRemainderAtomic: '8987493',
            settledPrivateWethRemainderAtomic: '5000000000000000',
            publicTransactionHash: HASH_ONE
          })
        ])
      )

      receiptAmount = 999_999n
      const mismatched = await setup.coordinator.previewUnshield({
        kind: 'usdt',
        netOutput: '1'
      })
      await setup.coordinator.authorize(mismatched.id)
      await setup.coordinator.waitForRun(mismatched.id)
      expect(await setup.coordinator.listOperations()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: mismatched.id,
            stage: 'failed',
            recoverable: false,
            error: expect.stringMatching(/output differs from review/i)
          })
        ])
      )
      expect(setup.validateRelayAdaptReceipt).not.toHaveBeenCalled()
    } finally {
      await setup.coordinator.dispose()
      setup.entropy.fill(0)
    }
  })

  it('validates Relay Adapt and the exact native ETH block delta', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const setup = harness({
      directory,
      kind: 'weth-to-native-eth',
      initialUsdtAtomic: '0',
      settledUsdtAtomic: '0',
      broadcast: async () => ({
        transactionHash: HASH_ONE,
        submittedAt: new Date().toISOString()
      }),
      receipt: nativeReceipt,
      nativeDelta: 1_000_000_000_000_000n
    })
    try {
      const preview = await setup.coordinator.previewUnshield({
        kind: 'weth-to-native-eth',
        netOutput: '0.001'
      })
      await setup.coordinator.authorize(preview.id)
      await setup.coordinator.waitForRun(preview.id)
      expect(await setup.coordinator.listOperations()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: preview.id,
            stage: 'confirmed',
            settledOutputAtomic: '1000000000000000',
            settledPrivateUsdtDebitAtomic: '0',
            settledPrivateWethDebitAtomic: '1002506265674161',
            settledPrivateUsdtRemainderAtomic: '0',
            settledPrivateWethRemainderAtomic: '3997493734325839'
          })
        ])
      )
      expect(setup.validateRelayAdaptReceipt).toHaveBeenCalledTimes(1)
    } finally {
      await setup.coordinator.dispose()
      setup.entropy.fill(0)
    }
  })

  it('reconciles a native ETH shield out whose broadcaster fee is paid in USDT', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const setup = harness({
      directory,
      kind: 'weth-to-native-eth',
      nativeFeeAsset: 'usdt',
      broadcast: async () => ({
        transactionHash: HASH_ONE,
        submittedAt: new Date().toISOString()
      }),
      receipt: nativeReceipt,
      nativeDelta: 1_000_000_000_000_000n
    })
    try {
      const preview = await setup.coordinator.previewUnshield({
        kind: 'weth-to-native-eth',
        netOutput: '0.001'
      })
      expect(preview.broadcasterFeeAsset).toBe('usdt')
      await setup.coordinator.authorize(preview.id)
      await setup.coordinator.waitForRun(preview.id)
      expect(await setup.coordinator.listOperations()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: preview.id,
            stage: 'confirmed',
            settledPrivateUsdtDebitAtomic: '10000',
            settledPrivateWethDebitAtomic: '1002506265664161',
            settledPrivateUsdtRemainderAtomic: '9990000',
            settledPrivateWethRemainderAtomic: '3997493734335839'
          })
        ])
      )
    } finally {
      await setup.coordinator.dispose()
      setup.entropy.fill(0)
    }
  })

  it('fails closed when the private USDT debit exceeds review by one unit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    const setup = harness({
      directory,
      kind: 'usdt',
      broadcast: async () => ({
        transactionHash: HASH_ONE,
        submittedAt: new Date().toISOString()
      }),
      receipt: (hash) => usdtReceipt(hash, 1_000_000n),
      settledUsdtAtomic: '8987492'
    })
    try {
      const preview = await setup.coordinator.previewUnshield({
        kind: 'usdt',
        netOutput: '1'
      })
      await setup.coordinator.authorize(preview.id)
      await setup.coordinator.waitForRun(preview.id)
      expect(await setup.coordinator.listOperations()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: preview.id,
            stage: 'failed',
            recoverable: false,
            error: expect.stringMatching(/debit exceeds reviewed amount/i)
          })
        ])
      )
    } finally {
      await setup.coordinator.dispose()
      setup.entropy.fill(0)
    }
  })

  it('recovers a checkpointed proof without regenerating it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    let failFirstBroadcast = true
    const options = {
      directory,
      kind: 'usdt' as const,
      broadcast: async () => {
        if (failFirstBroadcast) {
          failFirstBroadcast = false
          throw new Error('simulated broadcaster interruption')
        }
        return {
          transactionHash: HASH_ONE,
          submittedAt: new Date().toISOString()
        }
      },
      receipt: (hash: string) => usdtReceipt(hash, 1_000_000n)
    }
    const first = harness(options)
    const preview = await first.coordinator.previewUnshield({
      kind: 'usdt',
      netOutput: '1'
    })
    await first.coordinator.authorize(preview.id)
    await first.coordinator.waitForRun(preview.id)
    const failedRecord = await new AnonymousPrivateOperationJournal(
      directory,
      PROFILE_ID
    ).get(first.entropy, preview.id)
    expect(failedRecord).toMatchObject({
      operation: { stage: 'failed', recoverable: true },
      prepared: { operationId: preview.id }
    })
    await first.coordinator.dispose()

    const second = harness(options)
    try {
      await second.coordinator.initialize()
      await second.coordinator.waitForRun(preview.id)
      expect(await second.coordinator.listOperations()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: preview.id, stage: 'confirmed' })
        ])
      )
      expect(first.prepareUnshield).toHaveBeenCalledTimes(1)
      expect(second.prepareUnshield).not.toHaveBeenCalled()
      expect(first.broadcastPrivateTransaction).toHaveBeenCalledTimes(1)
      expect(second.broadcastPrivateTransaction).toHaveBeenCalledTimes(1)
    } finally {
      await second.coordinator.dispose()
      first.entropy.fill(0)
      second.entropy.fill(0)
    }
  })

  it('resumes a recoverable proof only once per unlocked session', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    let broadcastAttempts = 0
    const options = {
      directory,
      kind: 'usdt' as const,
      broadcast: async () => {
        broadcastAttempts += 1
        throw new Error('simulated persistent broadcaster rejection')
      },
      receipt: (hash: string) => usdtReceipt(hash, 1_000_000n)
    }
    const first = harness(options)
    const preview = await first.coordinator.previewUnshield({
      kind: 'usdt',
      netOutput: '1'
    })
    await first.coordinator.authorize(preview.id)
    await first.coordinator.waitForRun(preview.id)
    expect(broadcastAttempts).toBe(1)
    await first.coordinator.dispose()

    const second = harness(options)
    try {
      await second.coordinator.initialize()
      await second.coordinator.waitForRun(preview.id)
      expect(broadcastAttempts).toBe(2)

      await second.coordinator.listOperations()
      await second.coordinator.waitForRun(preview.id)
      await second.coordinator.listOperations()
      await second.coordinator.waitForRun(preview.id)
      expect(broadcastAttempts).toBe(2)
      expect(second.prepareUnshield).not.toHaveBeenCalled()
    } finally {
      await second.coordinator.dispose()
      first.entropy.fill(0)
      second.entropy.fill(0)
    }
  })

  it('requires a fresh review instead of replaying an underfunded broadcaster proof', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-coordinator-'))
    directories.push(directory)
    let broadcastAttempts = 0
    const options = {
      directory,
      kind: 'weth-to-native-eth' as const,
      broadcast: async () => {
        broadcastAttempts += 1
        throw new Error(
          'RAILGUN broadcaster rejected the private transaction: the fee changed after proof generation'
        )
      },
      receipt: (hash: string) => nativeReceipt(hash)
    }
    const first = harness(options)
    const preview = await first.coordinator.previewUnshield({
      kind: 'weth-to-native-eth',
      netOutput: '0.001'
    })
    await first.coordinator.authorize(preview.id)
    await first.coordinator.waitForRun(preview.id)
    expect(broadcastAttempts).toBe(1)
    expect(await first.coordinator.listOperations()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: preview.id,
          stage: 'failed',
          recoverable: false
        })
      ])
    )
    await first.coordinator.dispose()

    const second = harness(options)
    try {
      await second.coordinator.initialize()
      await second.coordinator.waitForRun(preview.id)
      expect(broadcastAttempts).toBe(1)
      expect(second.prepareUnshield).not.toHaveBeenCalled()
      expect(second.broadcastPrivateTransaction).not.toHaveBeenCalled()
    } finally {
      await second.coordinator.dispose()
      first.entropy.fill(0)
      second.entropy.fill(0)
    }
  })

  it('binds Out to the wallet that opened 0zk and previews a separate 0zk ETH send', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-context-'))
    directories.push(directory)
    const entropy = Buffer.alloc(32, 91)
    const agentRecipient = '0x00000000000000000000000000000000000000B2'
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: PROFILE_ID, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => PROFILE_ID,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine
    const agentEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-context-test', evmAddress: agentRecipient }
      }))
    } as unknown as WalletEngine
    const estimateUnshield = vi.fn(async (request: {
      readonly operationId: string
      readonly kind: RailgunUnshieldKind
      readonly recipientAddress: string
    }) => ({
      ...estimate(request.operationId, request.kind),
      recipientAddress: request.recipientAddress
    }))
    const estimatePrivateTransfer = vi.fn(async (request: {
      readonly operationId: string
      readonly recipientRailgunAddress: string
      readonly asset?: '0zk-usdt' | '0zk-weth'
      readonly amountAtomic?: string
    }): Promise<RailgunPrivateTransferEstimate> => ({
      operationId: request.operationId,
      recipientRailgunAddress: request.recipientRailgunAddress,
      asset: request.asset,
      tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
      amountAtomic: request.amountAtomic,
      amountUsdtAtomic: request.amountAtomic!,
      gasEstimate: '500000',
      gasPrice: '1000000000',
      broadcasterFeeUsdtAtomic: '10000',
      overallBatchMinGasPrice: '1000000000',
      broadcaster: estimate('fixture', 'usdt').broadcaster,
      selectedNullifiers: [NULLIFIER]
    }))
    const getPrivateSwapAmounts = vi.fn(async (request: {
      readonly grossInputAmountAtomic?: string
    }) => ({
      direction: 'weth-to-usdt' as const,
      grossInputAmountAtomic: request.grossInputAmountAtomic!,
      dexInputAmountAtomic: '997500000000000',
      unshieldFeeInputAtomic: '2500000000000',
      grossUsdtAmountAtomic: request.grossInputAmountAtomic!,
      dexInputUsdtAtomic: '997500000000000',
      unshieldFeeUsdtAtomic: '2500000000000'
    }))
    const quote = vi.fn(async (request: {
      readonly operationId: string
    }): Promise<RailgunPrivateSwapRoutePlan> => ({
      version: 1,
      operationId: request.operationId,
      provider: 'uniswap',
      direction: 'weth-to-usdt',
      grossInputAtomic: '1000000000000000',
      dexInputAtomic: '997500000000000',
      unshieldFeeInputAtomic: '2500000000000',
      quotedOutputAtomic: '3000000',
      minimumOutputBeforeShieldAtomic: '2900000',
      grossUsdtAmountAtomic: '1000000000000000',
      dexInputUsdtAtomic: '997500000000000',
      unshieldFeeUsdtAtomic: '2500000000000',
      quotedWethAtomic: '3000000',
      minimumWethBeforeShieldAtomic: '2900000',
      slippageBasisPoints: 100,
      quoteBlock: 22_000_000,
      deadline: Math.floor(Date.now() / 1000) + 180,
      expiresAt: new Date(Date.now() + 180_000).toISOString(),
      gasPrice: '1000000000',
      route: {
        kind: 'uniswap-v3',
        assets: [],
        pools: [],
        fees: [],
        path: '0x'
      },
      publicRoute: [{
        tokenInSymbol: 'WETH',
        tokenOutSymbol: 'USDT',
        poolAddress: '0x0000000000000000000000000000000000000001',
        feeBasisPoints: 5
      }],
      crossContractCalls: []
    }))
    const estimatePrivateSwap = vi.fn(async (request: {
      readonly operationId: string
    }): Promise<RailgunPrivateSwapEstimate> => ({
      operationId: request.operationId,
      direction: 'weth-to-usdt',
      inputAsset: '0zk-weth',
      outputAsset: '0zk-usdt',
      inputTokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
      outputTokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
      grossInputAmountAtomic: '1000000000000000',
      dexInputAmountAtomic: '997500000000000',
      unshieldFeeInputAtomic: '2500000000000',
      minimumOutputBeforeShieldAtomic: '2900000',
      minimumPrivateOutputAtomic: '2892750',
      shieldFeeOutputAtomic: '7250',
      grossUsdtAmountAtomic: '1000000000000000',
      dexInputUsdtAtomic: '997500000000000',
      unshieldFeeUsdtAtomic: '2500000000000',
      minimumWethBeforeShieldAtomic: '2900000',
      minimumPrivateWethAtomic: '2892750',
      shieldFeeWethAtomic: '7250',
      gasEstimate: '900000',
      gasPrice: '1000000000',
      broadcasterFeeUsdtAtomic: '10000',
      overallBatchMinGasPrice: '1000000000',
      broadcaster: estimate('fixture', 'usdt').broadcaster
    }))
    const service = {
      getStatus: vi.fn(async () => ({
        balances: balances(),
        wethBalances: wethBalances()
      })),
      getPrivateHistory: vi.fn(async () => []),
      estimateUnshield,
      estimatePrivateTransfer,
      getPrivateSwapAmounts,
      estimatePrivateSwap,
      scanWithdrawalActivity: vi.fn(async () => withdrawalActivity())
    } as unknown as AnonymousRailgunService
    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      publicEngines: {
        main: anonymousEngine,
        agent: agentEngine,
        anonymous: anonymousEngine
      },
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: directory,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote
      },
      providerAccess: {
        run: vi.fn()
      } as unknown as AnonymousPrivateProviderAccess
    })
    try {
      const out = await coordinator.previewUnshield({
        kind: 'usdt',
        netOutput: '1',
        destinationProfile: 'agent'
      })
      expect(out).toMatchObject({
        outputAsset: 'usdt',
        recipientAddress: agentRecipient,
        walletContextProfile: 'agent'
      })
      expect(estimateUnshield).toHaveBeenCalledWith(
        expect.objectContaining({ recipientAddress: agentRecipient })
      )

      const send = await coordinator.previewPrivateTransfer({
        recipientRailgunAddress: PRIVATE_RECIPIENT,
        asset: '0zk-weth',
        amount: '0.001',
        walletContextProfile: 'agent'
      })
      expect(send).toMatchObject({
        kind: 'private-weth-transfer',
        inputAsset: '0zk-weth',
        outputAsset: '0zk-weth',
        inputAmountAtomic: '1000000000000000',
        walletContextProfile: 'agent'
      })
      expect(estimatePrivateTransfer).toHaveBeenCalledWith(
        expect.objectContaining({
          asset: '0zk-weth',
          amountAtomic: '1000000000000000'
        })
      )

      const swap = await coordinator.previewPrivateSwap({
        inputAsset: '0zk-weth',
        amount: '0.001',
        walletContextProfile: 'agent'
      })
      expect(swap).toMatchObject({
        kind: 'private-weth-to-usdt',
        inputAsset: '0zk-weth',
        outputAsset: '0zk-usdt',
        minimumOutputAtomic: '2892750',
        walletContextProfile: 'agent'
      })
      expect(getPrivateSwapAmounts).toHaveBeenCalledWith(
        expect.objectContaining({ direction: 'weth-to-usdt' })
      )
      expect(estimatePrivateSwap).toHaveBeenCalledWith(
        expect.objectContaining({ direction: 'weth-to-usdt' })
      )
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })
})
