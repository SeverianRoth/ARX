import { mkdtemp, rm } from 'node:fs/promises'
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

import {
  AnonymousFundingCoordinator,
  reviewAnonymousFundingSwapQuote
} from '../src/main/privacy/anonymousFundingCoordinator'
import type { AnonymousRailgunService } from '../src/main/privacy/anonymousRailgunService'
import type { RailgunShieldProviderAccess } from '../src/main/privacy/railgunPublicShield'
import {
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS
} from '../src/main/privacy/railgunProtocol'
import { deriveEvmPrivateKey, mnemonicToSeed } from '../src/main/wallet/derivation'
import type { WalletEngine } from '../src/main/wallet/engine'
import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  splitProportionalFeeAtomic
} from '../src/shared/arxFees'
import type { SwapQuote } from '../src/shared/wallet'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const HASH_ONE = `0x${'11'.repeat(32)}`
const LIVE_V4_POOL_ID =
  '0x2287a9620adcbf6250dc71be9ee9b2d3a1ec85a464fc6f5c06669e8d07b61bba'
const ERC20 = new Interface([
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)'
])
const WETH = new Interface(['function deposit() payable'])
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

function balances(spendable: string) {
  return {
    spendable,
    shieldPending: '0',
    shieldBlocked: '0',
    proofSubmitted: '0',
    missingInternalPoi: '0',
    missingExternalPoi: '0'
  }
}

function ethFundingQuote(): SwapQuote {
  return {
    id: 'agent-eth-to-usdt-fixture',
    providerId: 'uniswap',
    networkId: 'ethereum',
    chainId: 1,
    fromAssetOptionId: 'eth-ethereum',
    toAssetOptionId: 'usdt-ethereum',
    amountIn: '0.005',
    amountOut: '10.05',
    amountOutMinimum: '10',
    rate: '2010',
    route: [
      {
        poolAddress: LIVE_V4_POOL_ID,
        tokenInSymbol: 'ETH',
        tokenOutSymbol: 'USDT',
        feeBasisPoints: 1
      }
    ],
    effectiveSlippageBasisPoints: 50,
    autoSuggestedSlippageBasisPoints: 50,
    providerFeeBasisPoints: 0.9999999999998899,
    protocolVersion: 'v4',
    executionProtection: {
      mode: 'mev-blocker-fullprivacy',
      label: 'MEV Blocker full privacy',
      failClosed: true
    },
    freshnessProtection: {
      mode: 'onchain-deadline',
      label: 'Hard on-chain deadline',
      onchainDeadline: true
    },
    gas: {
      approvalRequired: false,
      resetRequired: false,
      currentAllowance: '0',
      swapGasLimit: '157416',
      swapFeeNative: '0.00002',
      totalGasLimit: '157416',
      totalFeeNative: '0.00002',
      feeEstimateComplete: true,
      nativeSymbol: 'ETH'
    },
    estimatedDurationSeconds: { minimum: 12, maximum: 30 },
    blockNumber: 25_700_000,
    expiresAt: new Date(Date.now() + 180_000).toISOString()
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('one-button Anonymous funding coordinator', () => {
  it('binds complete direct-route and fee policy and rejects drift', () => {
    const quote = ethFundingQuote()
    const policy = {
      authorizationScope: 'funded-test' as const,
      sourceAmount: '0.005',
      principalUsdtAtomic: '10000000'
    }
    const review = reviewAnonymousFundingSwapQuote(quote, policy)
    expect(review).toMatchObject({
      networkFeeWei: 20_000_000_000_000n,
      protocolVersion: 'v4',
      executionProtection: { failClosed: true },
      freshnessProtection: { onchainDeadline: true }
    })
    expect(review.routeCommitment).toMatch(/^0x[a-f0-9]{64}$/u)

    expect(
      reviewAnonymousFundingSwapQuote(
        {
          ...quote,
          protocolVersion: 'v3',
          route: [
            {
              ...quote.route[0],
              poolAddress: '0x0000000000000000000000000000000000000001'
            }
          ]
        },
        policy
      ).protocolVersion
    ).toBe('v3')
    expect(() =>
      reviewAnonymousFundingSwapQuote(
        { ...quote, protocolVersion: 'v3' },
        policy
      )
    ).toThrow('approved direct route')

    expect(() =>
      reviewAnonymousFundingSwapQuote(
        {
          ...quote,
          route: [
            {
              ...quote.route[0],
              poolAddress: '0x0000000000000000000000000000000000000001'
            }
          ]
        },
        policy
      )
    ).toThrow('approved direct route')
    expect(() =>
      reviewAnonymousFundingSwapQuote(
        { ...quote, providerFeeBasisPoints: Number.NaN },
        policy
      )
    ).toThrow('approved direct route')

    expect(() =>
      reviewAnonymousFundingSwapQuote(
        {
          ...quote,
          gas: { ...quote.gas, feeEstimateComplete: false }
        },
        policy
      )
    ).toThrow('approved direct route')
    expect(() =>
      reviewAnonymousFundingSwapQuote(quote, {
        ...policy,
        expectedProvider: 'uniswap',
        maximumNetworkFeeWei: '19999999999999',
        routeCommitment: review.routeCommitment
      })
    ).toThrow('authorized route policy')
    expect(() =>
      reviewAnonymousFundingSwapQuote(
        {
          ...quote,
          route: [
            {
              ...quote.route[0],
              poolAddress: HASH_ONE
            }
          ]
        },
        {
          ...policy,
          expectedProvider: 'uniswap',
          maximumNetworkFeeWei: review.networkFeeWei.toString(),
          routeCommitment: review.routeCommitment
        }
      )
    ).toThrow('authorized route policy')
  })

  it('terminates only in spendable 0zk USDT and never invokes unshield', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-coordinator-'))
    directories.push(directory)
    const sourceSeed = mnemonicToSeed(STANDARD_MNEMONIC)
    const sourcePrivateKey = deriveEvmPrivateKey(sourceSeed)
    const sourceAddress = new Wallet(hexlify(sourcePrivateKey)).address
    sourcePrivateKey.fill(0)
    const anonymousEntropy = new Uint8Array(32).fill(73)
    const sourceEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-coordinator-test', evmAddress: sourceAddress }
      })),
      getSessionSeed: () => Buffer.from(sourceSeed),
      runEthereumExclusive: async <T>(
        operation: (profile: {
          id: string
          evmAddress: string
        }) => Promise<T>
      ) =>
        operation({
          id: 'agent-coordinator-test',
          evmAddress: sourceAddress
        })
    } as unknown as WalletEngine
    const mainEngine = {
      getStatus: vi.fn()
    } as unknown as WalletEngine
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'anonymous-coordinator-test' }
      })),
      getPrivacySessionEntropy: () => Buffer.from(anonymousEntropy),
      getPrivacyProfileId: () => 'anonymous-coordinator-test'
    } as unknown as WalletEngine
    const unshield = vi.fn()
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
      prepareShield: vi.fn(async ({ amountAtomic }) => ({
        transaction: {
          to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          data: `0x12345678${'00'.repeat(32)}`,
          value: '0',
          chainId: 1
        },
        gasEstimate: '100000',
        gasEstimateSource: 'official-live',
        recipientRailgunAddress: '0zk-coordinator-test',
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amountAtomic,
        ...shieldMetadata(amountAtomic)
      })),
      validatePreparedShield: vi.fn(async () => undefined),
      refreshBalances: vi.fn(async () => ({
        balances: {
          spendable: '9925125',
          shieldPending: '0',
          shieldBlocked: '0',
          proofSubmitted: '0',
          missingInternalPoi: '0',
          missingExternalPoi: '0'
        },
        poi: { progress: 100, operationId: 'poi-test' }
      })),
      unshield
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
        expect(transaction.to?.toLowerCase()).toBe(
          RAILGUN_ETHEREUM_PROXY_ADDRESS.toLowerCase()
        )
        const receipt = { status: 1, blockNumber: 25_700_000, fee: 2_000_000n }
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
    const coordinator = new AnonymousFundingCoordinator({
      mainEngine,
      agentEngine: sourceEngine,
      anonymousEngine,
      anonymousService,
      providerAccess,
      anonymousDataDirectory: join(directory, 'anonymous')
    })
    try {
      const userReview = await coordinator.previewUser('agent', { sourceAsset: 'usdt', sourceAmount: '10' })
      await expect(coordinator.authorize(userReview.id, 'agent', 'funded-test')).rejects.toThrow(/scope/)
      expect((await coordinator.listOperations()).find((item) => item.id === userReview.id)?.stage).toBe('reviewed')
      expect(provider.broadcastTransaction).not.toHaveBeenCalled()
      const preview = await coordinator.previewFundedTest({
        sourceAsset: 'usdt',
        sourceAmount: '10'
      })
      expect(preview).toMatchObject({
        sourceProfile: 'agent',
        shieldUsdtAtomic: '10000000',
        expectedPrivateUsdtAtomic: '9925125',
        successfulTerminalAsset: '0zk-usdt',
        automaticUnshield: false
      })
      await expect(coordinator.authorize(preview.id, 'agent', 'user')).rejects.toThrow(/scope/)
      expect((await coordinator.listOperations()).find((item) => item.id === preview.id)?.stage).toBe('reviewed')
      expect(provider.broadcastTransaction).not.toHaveBeenCalled()
      await coordinator.authorize(preview.id, 'agent', 'funded-test')
      await coordinator.waitForRun(preview.id)
      expect((await coordinator.listOperations()).filter((item) => item.id === preview.id)).toMatchObject([
        {
          sourceProfile: 'agent',
          destinationProfile: 'anonymous',
          stage: 'spendable',
          terminalAsset: '0zk-usdt',
          automaticUnshield: false,
          shieldHash: expect.stringMatching(/^0x/u),
          shieldConfirmedAt: expect.stringMatching(/Z$/u),
          poiOperationId: 'poi-test'
        }
      ])
      expect(provider.broadcastTransaction).toHaveBeenCalledTimes(1)
      expect(unshield).not.toHaveBeenCalled()
      expect(mainEngine.getStatus).not.toHaveBeenCalled()
    } finally {
      await coordinator.dispose()
      sourceSeed.fill(0)
      anonymousEntropy.fill(0)
    }
  })

  it('converts Agent ETH once and still terminates only in spendable 0zk USDT', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-coordinator-'))
    directories.push(directory)
    const sourceSeed = mnemonicToSeed(STANDARD_MNEMONIC)
    const sourcePrivateKey = deriveEvmPrivateKey(sourceSeed)
    const sourceAddress = new Wallet(hexlify(sourcePrivateKey)).address
    sourcePrivateKey.fill(0)
    const anonymousEntropy = new Uint8Array(32).fill(74)
    let converted = false
    let quoteCount = 0
    const getSwapQuote = vi.fn(async () => ({
      ...ethFundingQuote(),
      id: `agent-eth-to-usdt-fixture-${++quoteCount}`,
      expiresAt: new Date(Date.now() + 180_000).toISOString()
    }))
    let executeAttempts = 0
    const executeSwap = vi.fn(async () => {
      executeAttempts += 1
      if (executeAttempts <= 2) {
        throw Object.assign(
          new Error('Transient proxied RPC internal error before signing'),
          { code: 'UNKNOWN_ERROR' }
        )
      }
      converted = true
      return {
        txHash: HASH_ONE,
        status: 'confirmed' as const,
        explorerUrl: 'https://example.invalid/fixture'
      }
    })
    const reconcileEthereumSwap = vi.fn(async () => ({ status: 'none' as const }))
    const sourceEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'agent-eth-coordinator-test', evmAddress: sourceAddress }
      })),
      getSessionSeed: () => Buffer.from(sourceSeed),
      getSwapQuote,
      executeSwap,
      reconcileEthereumSwap,
      runEthereumExclusive: async <T>(
        operation: (profile: { id: string; evmAddress: string }) => Promise<T>
      ) => operation({
        id: 'agent-eth-coordinator-test',
        evmAddress: sourceAddress
      })
    } as unknown as WalletEngine
    const mainEngine = { getStatus: vi.fn() } as unknown as WalletEngine
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'anonymous-eth-coordinator-test' }
      })),
      getPrivacySessionEntropy: () => Buffer.from(anonymousEntropy),
      getPrivacyProfileId: () => 'anonymous-eth-coordinator-test'
    } as unknown as WalletEngine
    const unshield = vi.fn()
    const anonymousService = {
      getStatus: vi.fn(async () => ({ balances: balances('0') })),
      getShieldSignatureMessage: vi.fn(async () => 'RAILGUN_SHIELD'),
      prepareShield: vi.fn(async ({
        amountAtomic,
        deferGasEstimateUntilExecutable
      }) => ({
        transaction: {
          to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          data: `0x12345678${'00'.repeat(32)}`,
          value: '0',
          chainId: 1
        },
        gasEstimate: deferGasEstimateUntilExecutable ? '0' : '100000',
        gasEstimateSource: deferGasEstimateUntilExecutable
          ? 'deferred-pre-execution'
          : 'official-live',
        recipientRailgunAddress: '0zk-eth-coordinator-test',
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amountAtomic,
        ...shieldMetadata(amountAtomic)
      })),
      validatePreparedShield: vi.fn(async () => undefined),
      refreshBalances: vi.fn(async () => ({
        balances: balances('9925125'),
        poi: { progress: 100, operationId: 'poi-eth-test' }
      })),
      unshield
    } as unknown as AnonymousRailgunService
    const receipts = new Map<string, unknown>()
    const provider = {
      call: vi.fn(async (request: { data: string }) => {
        const selector = request.data.slice(0, 10)
        if (selector === ERC20.getFunction('balanceOf')!.selector) {
          return ERC20.encodeFunctionResult('balanceOf', [
            converted ? 10_000_000n : 0n
          ])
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
        expect(transaction.to?.toLowerCase()).toBe(
          RAILGUN_ETHEREUM_PROXY_ADDRESS.toLowerCase()
        )
        const receipt = { status: 1, blockNumber: 25_700_001, fee: 2_000_000n }
        receipts.set(transaction.hash!, receipt)
        return { hash: transaction.hash }
      }),
      getTransaction: vi.fn(async () => undefined),
      waitForTransaction: vi.fn(async (transactionHash: string) =>
        receipts.get(transactionHash)
      )
    }
    const coordinator = new AnonymousFundingCoordinator({
      mainEngine,
      agentEngine: sourceEngine,
      anonymousEngine,
      anonymousService,
      providerAccess: {
        run: async <T>(operation: (value: JsonRpcProvider) => Promise<T>) =>
          operation(provider as unknown as JsonRpcProvider)
      },
      anonymousDataDirectory: join(directory, 'anonymous'),
      publicSwapRetryDelaysMs: [0]
    })
    try {
      const preview = await coordinator.previewFundedTest({
        sourceAsset: 'eth',
        sourceAmount: '0.005'
      })
      expect(preview).toMatchObject({
        sourceProfile: 'agent',
        sourceAsset: 'eth',
        shieldUsdtAtomic: '10000000',
        expectedPrivateUsdtAtomic: '9925125',
        maximumPublicNetworkFeeWei: '20000060000000',
        maximumApprovalShieldNetworkFeeWei: '60000000',
        successfulTerminalAsset: '0zk-usdt',
        automaticUnshield: false,
        publicSwap: {
          provider: 'uniswap',
          expectedUsdt: '10.05',
          minimumUsdt: '10',
          protocolVersion: 'v4',
          networkFeeWei: '20000000000000',
          route: [
            {
              tokenInSymbol: 'ETH',
              tokenOutSymbol: 'USDT',
              feeBasisPoints: 1
            }
          ]
        }
      })
      expect(preview.stages.every((stage) => !/unshield/iu.test(stage))).toBe(true)
      expect(anonymousService.prepareShield).toHaveBeenCalledWith(
        expect.objectContaining({ deferGasEstimateUntilExecutable: true })
      )
      await coordinator.authorize(preview.id, 'agent', 'funded-test')
      await coordinator.waitForRun(preview.id)
      const [failedOperation] = await coordinator.listOperations()
      expect(failedOperation).toMatchObject({
        id: preview.id,
        stage: 'failed',
        recoverable: true,
        publicSwapRetryCount: 2,
        lastPublicSwapRetryError:
          'Transient proxied RPC internal error before signing'
      })
      expect(failedOperation.publicSwapHash).toBeUndefined()

      await expect(coordinator.authorize(preview.id, 'agent', 'user')).rejects.toThrow(/scope/)
      expect((await coordinator.listOperations())[0].stage).toBe('failed')
      await coordinator.authorize(preview.id, 'agent', 'funded-test')
      await coordinator.waitForRun(preview.id)
      await expect(coordinator.listOperations()).resolves.toMatchObject([{
        id: preview.id,
        sourceProfile: 'agent',
        stage: 'spendable',
        publicSwapHash: HASH_ONE,
        publicSwapRetryCount: 0,
        terminalAsset: '0zk-usdt',
        automaticUnshield: false
      }])
      expect(getSwapQuote).toHaveBeenCalledTimes(3)
      for (const [request] of getSwapQuote.mock.calls.slice(1)) {
        expect(request).toMatchObject({
          providerId: 'uniswap',
          routeCommitment: preview.publicSwap!.routeCommitment
        })
      }
      expect(executeSwap).toHaveBeenCalledTimes(3)
      expect(provider.broadcastTransaction).toHaveBeenCalledTimes(1)
      expect(unshield).not.toHaveBeenCalled()
      expect(mainEngine.getStatus).not.toHaveBeenCalled()
    } finally {
      await coordinator.dispose()
      sourceSeed.fill(0)
      anonymousEntropy.fill(0)
    }
  })

  it('wraps public ETH and terminates only in spendable 0zk ETH', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-weth-coordinator-'))
    directories.push(directory)
    const sourceSeed = mnemonicToSeed(STANDARD_MNEMONIC)
    const sourcePrivateKey = deriveEvmPrivateKey(sourceSeed)
    const sourceAddress = new Wallet(hexlify(sourcePrivateKey)).address
    sourcePrivateKey.fill(0)
    const anonymousEntropy = new Uint8Array(32).fill(83)
    const sourceEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'main-weth-coordinator-test', evmAddress: sourceAddress }
      })),
      getSessionSeed: () => Buffer.from(sourceSeed),
      runEthereumExclusive: async <T>(
        operation: (profile: { id: string; evmAddress: string }) => Promise<T>
      ) => operation({
        id: 'main-weth-coordinator-test',
        evmAddress: sourceAddress
      }),
      executeSwap: vi.fn()
    } as unknown as WalletEngine
    const agentEngine = { getStatus: vi.fn() } as unknown as WalletEngine
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'anonymous-weth-coordinator-test' }
      })),
      getPrivacySessionEntropy: () => Buffer.from(anonymousEntropy),
      getPrivacyProfileId: () => 'anonymous-weth-coordinator-test'
    } as unknown as WalletEngine
    const amount = 100_000_000_000_000_000n
    const expectedPrivate = 99_251_250_000_000_000n
    const anonymousService = {
      getStatus: vi.fn(async () => ({
        balances: balances('0'),
        wethBalances: balances('0')
      })),
      getShieldSignatureMessage: vi.fn(async () => 'RAILGUN_SHIELD'),
      prepareShield: vi.fn(async (request: {
        readonly amountAtomic: string
        readonly asset?: '0zk-usdt' | '0zk-weth'
        readonly deferGasEstimateUntilExecutable?: boolean
      }) => ({
        transaction: {
          to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          data: `0x12345678${'00'.repeat(32)}`,
          value: '0',
          chainId: 1
        },
        gasEstimate: request.deferGasEstimateUntilExecutable ? '0' : '100000',
        gasEstimateSource: request.deferGasEstimateUntilExecutable
          ? 'deferred-pre-execution'
          : 'official-live',
        recipientRailgunAddress: '0zk-weth-coordinator-test',
        tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
        amountAtomic: request.amountAtomic,
        ...shieldMetadata(request.amountAtomic)
      })),
      validatePreparedShield: vi.fn(async () => undefined),
      refreshBalances: vi.fn(async () => ({
        balances: balances('0'),
        wethBalances: balances(expectedPrivate.toString()),
        poi: { progress: 100, operationId: 'poi-weth-test' }
      }))
    } as unknown as AnonymousRailgunService
    let wethBalance = 0n
    let allowance = 0n
    const receipts = new Map<string, unknown>()
    const provider = {
      call: vi.fn(async (request: { data: string }) => {
        const selector = request.data.slice(0, 10)
        if (selector === ERC20.getFunction('balanceOf')!.selector) {
          return ERC20.encodeFunctionResult('balanceOf', [wethBalance])
        }
        if (selector === ERC20.getFunction('allowance')!.selector) {
          return ERC20.encodeFunctionResult('allowance', [allowance])
        }
        if (selector === ERC20.getFunction('approve')!.selector) {
          return ERC20.encodeFunctionResult('approve', [true])
        }
        throw new Error('Unexpected provider call')
      }),
      getBalance: vi.fn(async () => amount * 2n),
      estimateGas: vi.fn(async (request: { data: string }) =>
        request.data.slice(0, 10) === WETH.getFunction('deposit')!.selector
          ? 40_000n
          : 100_000n
      ),
      getFeeData: vi.fn(async () => ({
        gasPrice: 18n,
        maxFeePerGas: 20n,
        maxPriorityFeePerGas: 2n
      })),
      getTransactionCount: vi.fn(async () => receipts.size),
      getTransactionReceipt: vi.fn(async (hash: string) => receipts.get(hash)),
      broadcastTransaction: vi.fn(async (raw: string) => {
        const transaction = Transaction.from(raw)
        if (
          transaction.to?.toLowerCase() ===
          RAILGUN_ETHEREUM_WETH_ADDRESS.toLowerCase()
        ) {
          if (transaction.data === WETH.encodeFunctionData('deposit')) {
            wethBalance += transaction.value
          } else {
            allowance = BigInt(
              ERC20.decodeFunctionData('approve', transaction.data)[1]
            )
          }
        }
        const receipt = {
          status: 1,
          blockNumber: 25_800_000 + receipts.size,
          fee: 2_000_000n
        }
        receipts.set(transaction.hash!, receipt)
        return { hash: transaction.hash }
      }),
      getTransaction: vi.fn(async () => undefined),
      waitForTransaction: vi.fn(async (hash: string) => receipts.get(hash))
    }
    const coordinator = new AnonymousFundingCoordinator({
      mainEngine: sourceEngine,
      agentEngine,
      anonymousEngine,
      anonymousService,
      providerAccess: {
        run: async <T>(operation: (value: JsonRpcProvider) => Promise<T>) =>
          operation(provider as unknown as JsonRpcProvider)
      },
      anonymousDataDirectory: join(directory, 'anonymous')
    })
    try {
      const preview = await coordinator.previewUser('main', {
        sourceAsset: 'eth',
        sourceAmount: '0.1',
        targetAsset: '0zk-weth'
      })
      expect(preview).toMatchObject({
        sourceProfile: 'main',
        targetAsset: '0zk-weth',
        expectedPrivateAtomic: expectedPrivate.toString(),
        successfulTerminalAsset: '0zk-weth',
        automaticUnshield: false
      })
      expect(preview.stages).toContain('Wrap native ETH to WETH')
      await coordinator.authorize(preview.id, 'main', 'user')
      await coordinator.waitForRun(preview.id)
      await expect(coordinator.listOperations()).resolves.toMatchObject([{
        id: preview.id,
        stage: 'spendable',
        terminalAsset: '0zk-weth',
        publicSwapHash: expect.stringMatching(/^0x/u),
        approvalHash: expect.stringMatching(/^0x/u),
        shieldHash: expect.stringMatching(/^0x/u),
        poiOperationId: 'poi-weth-test'
      }])
      expect(provider.broadcastTransaction).toHaveBeenCalledTimes(3)
      expect(sourceEngine.executeSwap).not.toHaveBeenCalled()
    } finally {
      await coordinator.dispose()
      sourceSeed.fill(0)
      anonymousEntropy.fill(0)
    }
  })
})
