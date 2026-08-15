import {
  hexlify,
  Interface,
  keccak256,
  Wallet,
  type JsonRpcProvider
} from 'ethers'
import { describe, expect, it, vi } from 'vitest'

import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  splitProportionalFeeAtomic
} from '../src/shared/arxFees'
import type { AnonymousRailgunService } from '../src/main/privacy/anonymousRailgunService'
import {
  assertSignedRailgunFundingTransaction,
  deriveRailgunShieldPrivateKey,
  RAILGUN_SINGLE_SHIELD_GAS_LIMIT_CAP,
  RailgunPublicShieldExecutor,
  RailgunPublicShieldPlanner,
  type RailgunFundingCheckpointAccess,
  type RailgunPublicShieldPlan,
  type RailgunShieldProviderAccess
} from '../src/main/privacy/railgunPublicShield'
import {
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS
} from '../src/main/privacy/railgunProtocol'
import { deriveEvmPrivateKey, mnemonicToSeed } from '../src/main/wallet/derivation'
import type { WalletEngine } from '../src/main/wallet/engine'
import type {
  AnonymousFundingTransactionCheckpoint,
  AnonymousFundingTransactionKind
} from '../src/main/privacy/anonymousFundingTransactions'
import { Transaction } from 'ethers'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const ERC20 = new Interface([
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)'
])
const WETH = new Interface(['function deposit() payable'])
const MOCK_RAILGUN_PROTOCOL_FEE_BASIS_POINTS = 25n

function shieldMetadata(amountAtomic: string) {
  const amount = BigInt(amountAtomic)
  const { feeAmount, netAmount } = splitProportionalFeeAtomic(
    amount,
    ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
  )
  const protocolDeduction = (value: bigint) =>
    (value * MOCK_RAILGUN_PROTOCOL_FEE_BASIS_POINTS) / 10_000n
  return {
    treasuryRailgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
    userAmountAtomic: netAmount.toString(),
    treasuryAmountAtomic: feeAmount.toString(),
    userProtocolDeductionAtomic: protocolDeduction(netAmount).toString(),
    treasuryProtocolDeductionAtomic: protocolDeduction(feeAmount).toString()
  }
}

function agentEngine(balanceSeed: Buffer): WalletEngine {
  const privateKey = deriveEvmPrivateKey(balanceSeed)
  const address = new Wallet(hexlify(privateKey)).address
  privateKey.fill(0)
  return {
    getSessionSeed: () => Buffer.from(balanceSeed),
    getStatus: vi.fn(async () => ({
      unlocked: true,
      profile: { id: 'agent-profile-test', evmAddress: address }
    }))
  } as unknown as WalletEngine
}

function anonymousService(gasEstimate = 70_000n): AnonymousRailgunService {
  return {
    getShieldSignatureMessage: vi.fn(async () => 'RAILGUN_SHIELD'),
    prepareShield: vi.fn(async ({
      from,
      amountAtomic,
      asset,
      deferGasEstimateUntilExecutable
    }) => ({
      transaction: {
        to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        data: `0x12345678${'00'.repeat(32)}`,
        value: '0',
        chainId: 1
      },
      gasEstimate: deferGasEstimateUntilExecutable
        ? '0'
        : gasEstimate.toString(),
      gasEstimateSource: deferGasEstimateUntilExecutable
        ? ('deferred-pre-execution' as const)
        : ('official-live' as const),
      recipientRailgunAddress: '0zk-test',
      tokenAddress: asset === '0zk-weth'
        ? RAILGUN_ETHEREUM_WETH_ADDRESS
        : RAILGUN_ETHEREUM_USDT_ADDRESS,
      amountAtomic,
      ...shieldMetadata(amountAtomic),
      from
    }))
  } as unknown as AnonymousRailgunService
}

function providers(options: {
  readonly balance: bigint
  readonly allowance: bigint
  readonly directApproval: boolean
  readonly shieldGasEstimate?: bigint
  readonly nativeBalance?: bigint
}): RailgunShieldProviderAccess {
  const provider = {
    call: vi.fn(async (request: { data: string }) => {
      const selector = request.data.slice(0, 10)
      if (selector === ERC20.getFunction('balanceOf')!.selector) {
        return ERC20.encodeFunctionResult('balanceOf', [options.balance])
      }
      if (selector === ERC20.getFunction('allowance')!.selector) {
        return ERC20.encodeFunctionResult('allowance', [options.allowance])
      }
      if (selector === ERC20.getFunction('approve')!.selector) {
        if (!options.directApproval) throw new Error('USDT reset required')
        return ERC20.encodeFunctionResult('approve', [true])
      }
      throw new Error('Unexpected call')
    }),
    getFeeData: vi.fn(async () => ({
      gasPrice: 18n,
      maxFeePerGas: 20n,
      maxPriorityFeePerGas: 2n
    })),
    getBalance: vi.fn(async () => options.nativeBalance ?? 0n),
    estimateGas: vi.fn(async (request: { data: string }) => {
      const selector = request.data.slice(0, 10)
      if (selector === WETH.getFunction('deposit')!.selector) return 40_000n
      if (selector === ERC20.getFunction('approve')!.selector) {
        const amount = BigInt(ERC20.decodeFunctionData('approve', request.data)[1])
        return amount === 0n ? 45_000n : 50_000n
      }
      return options.shieldGasEstimate ?? 60_000n
    })
  }
  return {
    run: async <T>(operation: (value: JsonRpcProvider) => Promise<T>) =>
      operation(provider as unknown as JsonRpcProvider)
  }
}

describe('Agent public RAILGUN shield planner', () => {
  it('matches the official signMessage then keccak256 authorization recipe', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const engine = agentEngine(seed)
    const privateKey = deriveEvmPrivateKey(seed)
    try {
      const expected = keccak256(
        await new Wallet(hexlify(privateKey)).signMessage('RAILGUN_SHIELD')
      )
      await expect(
        deriveRailgunShieldPrivateKey(engine, 'RAILGUN_SHIELD')
      ).resolves.toBe(expected)
    } finally {
      privateKey.fill(0)
      seed.fill(0)
    }
  })

  it('plans conditional reset, exact approval, and one two-recipient shield', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: agentEngine(seed),
      anonymousService: anonymousService(),
      providers: providers({
        balance: 12_000_000n,
        allowance: 1n,
        directApproval: false
      })
    })
    try {
      const plan = await planner.prepare('10000000')
      expect(plan).toMatchObject({
        amountAtomic: '10000000',
        expectedPrivateAtomic: '9925125',
        protocolDeductionAtomic: '25000',
        arxFeeAtomic: '50000',
        arxFeeBasisPoints: ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
        arxFeeTreasuryAddress: ARX_RAILGUN_TREASURY_ADDRESS,
        approvalRequired: true,
        resetRequired: true,
        resetGasLimit: '56250',
        approvalGasLimit: '62500',
        shieldGasLimit: RAILGUN_SINGLE_SHIELD_GAS_LIMIT_CAP.toString(),
        maximumNetworkFeeAtomic: '62375000'
      })
      expect(plan.decodedActions.map((value) => value.kind)).toEqual([
        'approval-reset',
        'approval',
        'shield'
      ])
      expect(plan.decodedActions.every((value) => value.chainId === 1)).toBe(
        true
      )
      expect(plan.prepared).toMatchObject({
        gasEstimate: '0',
        gasEstimateSource: 'deferred-pre-execution'
      })
    } finally {
      seed.fill(0)
    }
  })

  it('compares the official and independent live estimates when shield state is executable', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const anonymous = anonymousService()
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: agentEngine(seed),
      anonymousService: anonymous,
      providers: providers({
        balance: 12_000_000n,
        allowance: 10_000_000n,
        directApproval: true
      })
    })
    try {
      const plan = await planner.prepare('10000000')
      expect(plan).toMatchObject({
        approvalRequired: false,
        resetRequired: false,
        shieldGasLimit: '87500',
        maximumNetworkFeeAtomic: '1750000',
        prepared: {
          gasEstimate: '70000',
          gasEstimateSource: 'official-live'
        }
      })
      expect(anonymous.prepareShield).toHaveBeenCalledWith(
        expect.not.objectContaining({ deferGasEstimateUntilExecutable: true })
      )
    } finally {
      seed.fill(0)
    }
  })

  it('fails before planning if Agent canonical USDT is insufficient', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const anonymous = anonymousService()
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: agentEngine(seed),
      anonymousService: anonymous,
      providers: providers({
        balance: 9_999_999n,
        allowance: 0n,
        directApproval: true
      })
    })
    try {
      await expect(planner.prepare('10000000')).rejects.toThrow(
        'does not have enough canonical Ethereum USDT'
      )
      expect(anonymous.prepareShield).not.toHaveBeenCalled()
    } finally {
      seed.fill(0)
    }
  })

  it('defers only the shield estimate when a reviewed ETH swap supplies the USDT', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const anonymous = anonymousService()
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: agentEngine(seed),
      anonymousService: anonymous,
      providers: providers({
        balance: 0n,
        allowance: 0n,
        directApproval: true
      })
    })
    try {
      const plan = await planner.prepare('10000000', '10000000')
      expect(plan).toMatchObject({
        amountAtomic: '10000000',
        usdtBalanceAtomic: '0',
        anticipatedUsdtAtomic: '10000000',
        approvalGasLimit: '62500',
        shieldGasLimit: RAILGUN_SINGLE_SHIELD_GAS_LIMIT_CAP.toString(),
        maximumNetworkFeeAtomic: '61250000',
        prepared: {
          gasEstimate: '0',
          gasEstimateSource: 'deferred-pre-execution'
        }
      })
      expect(anonymous.prepareShield).toHaveBeenCalledWith(
        expect.objectContaining({ deferGasEstimateUntilExecutable: true })
      )
    } finally {
      seed.fill(0)
    }
  })

  it('wraps native ETH, approves exact WETH, and terminates in 0zk ETH', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const anonymous = anonymousService()
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: agentEngine(seed),
      anonymousService: anonymous,
      providers: providers({
        balance: 0n,
        allowance: 0n,
        directApproval: true,
        nativeBalance: 200_000_000_000_000_000n
      })
    })
    try {
      const amount = '100000000000000000'
      const plan = await planner.prepare(
        amount,
        amount,
        '0zk-weth',
        amount
      )
      expect(plan).toMatchObject({
        asset: '0zk-weth',
        tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
        wrapAmountAtomic: amount,
        wrapGasLimit: '50000',
        amountAtomic: amount,
        expectedPrivateAtomic: '99251250000000000',
        approvalRequired: true
      })
      expect(plan.decodedActions.map((action) => action.kind)).toEqual([
        'public-wrap',
        'approval',
        'shield'
      ])
      expect(anonymous.prepareShield).toHaveBeenCalledWith(
        expect.objectContaining({
          asset: '0zk-weth',
          amountAtomic: amount,
          deferGasEstimateUntilExecutable: true
        })
      )
    } finally {
      seed.fill(0)
    }
  })

  it('accepts a current official V2 shield estimate above the old 750k ceiling', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: agentEngine(seed),
      anonymousService: anonymousService(1_400_000n),
      providers: providers({
        balance: 12_000_000n,
        allowance: 10_000_000n,
        directApproval: true,
        shieldGasEstimate: 1_350_000n
      })
    })
    try {
      await expect(planner.prepare('10000000')).resolves.toMatchObject({
        shieldGasLimit: '1750000',
        maximumNetworkFeeAtomic: '35000000'
      })
    } finally {
      seed.fill(0)
    }
  })

  it('still rejects a shield estimate above the bounded 3m ceiling', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: agentEngine(seed),
      anonymousService: anonymousService(2_400_001n),
      providers: providers({
        balance: 12_000_000n,
        allowance: 10_000_000n,
        directApproval: true,
        shieldGasEstimate: 2_400_000n
      })
    })
    try {
      await expect(planner.prepare('10000000')).rejects.toThrow(
        'RAILGUN single-shield gas estimate exceeds ARX safety policy'
      )
    } finally {
      seed.fill(0)
    }
  })

  it('independently decodes signed bytes immediately before submission', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const privateKey = deriveEvmPrivateKey(seed)
    const signer = new Wallet(hexlify(privateKey))
    const data = ERC20.encodeFunctionData('approve', [
      RAILGUN_ETHEREUM_PROXY_ADDRESS,
      10_000_000n
    ])
    try {
      const rawTransaction = await signer.signTransaction({
        chainId: 1,
        nonce: 0,
        to: RAILGUN_ETHEREUM_USDT_ADDRESS,
        data,
        value: 0n,
        gasLimit: 50_000n,
        maxFeePerGas: 20n,
        maxPriorityFeePerGas: 2n,
        type: 2
      })
      expect(
        assertSignedRailgunFundingTransaction({
          rawTransaction,
          owner: signer.address,
          to: RAILGUN_ETHEREUM_USDT_ADDRESS,
          data,
          value: 0n
        }).from
      ).toBe(signer.address)
      expect(() =>
        assertSignedRailgunFundingTransaction({
          rawTransaction,
          owner: signer.address,
          to: RAILGUN_ETHEREUM_USDT_ADDRESS,
          data: '0x',
          value: 0n
        })
      ).toThrow('does not match intent')
    } finally {
      privateKey.fill(0)
      seed.fill(0)
    }
  })

  it('checkpoints exact signed bytes before each broadcast and resumes idempotently', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const privateKey = deriveEvmPrivateKey(seed)
    const signer = new Wallet(hexlify(privateKey))
    privateKey.fill(0)
    const engine = {
      getSessionSeed: () => Buffer.from(seed),
      runEthereumExclusive: async <T>(
        operation: (profile: {
          id: string
          evmAddress: string
        }) => Promise<T>
      ) =>
        operation({
          id: 'agent-profile-test',
          evmAddress: signer.address
        })
    } as unknown as WalletEngine
    const anonymous = {
      getShieldSignatureMessage: vi.fn(async () => 'RAILGUN_SHIELD'),
      validatePreparedShield: vi.fn(async () => undefined)
    } as unknown as AnonymousRailgunService
    let allowance = 1n
    const receipts = new Map<string, unknown>()
    const lifecycle: string[] = []
    const provider = {
      call: vi.fn(async (request: { data: string }) => {
        const selector = request.data.slice(0, 10)
        if (selector === ERC20.getFunction('balanceOf')!.selector) {
          return ERC20.encodeFunctionResult('balanceOf', [12_000_000n])
        }
        if (selector === ERC20.getFunction('allowance')!.selector) {
          return ERC20.encodeFunctionResult('allowance', [allowance])
        }
        if (selector === ERC20.getFunction('approve')!.selector) {
          throw new Error('USDT reset required')
        }
        throw new Error('Unexpected call')
      }),
      getTransactionCount: vi.fn(async () => receipts.size),
      estimateGas: vi.fn(async () => 100_000n),
      getFeeData: vi.fn(async () => ({
        gasPrice: 18n,
        maxFeePerGas: 20n,
        maxPriorityFeePerGas: 2n
      })),
      getTransactionReceipt: vi.fn(async (hashValue: string) =>
        receipts.get(hashValue)
      ),
      broadcastTransaction: vi.fn(async (rawTransaction: string) => {
        const transaction = Transaction.from(rawTransaction)
        lifecycle.push(`broadcast:${transaction.hash}`)
        expect(lifecycle.at(-2)).toBe(`saved:${transaction.hash}`)
        if (
          transaction.to?.toLowerCase() ===
          RAILGUN_ETHEREUM_USDT_ADDRESS.toLowerCase()
        ) {
          allowance = BigInt(
            ERC20.decodeFunctionData('approve', transaction.data)[1]
          )
        }
        const receipt = {
          status: 1,
          blockNumber: 25_000_000 + receipts.size,
          fee: 2_000_000n
        }
        receipts.set(transaction.hash!, receipt)
        return { hash: transaction.hash }
      }),
      getTransaction: vi.fn(async () => undefined),
      waitForTransaction: vi.fn(async (hashValue: string) =>
        receipts.get(hashValue)
      )
    }
    const access: RailgunShieldProviderAccess = {
      run: async <T>(operation: (value: JsonRpcProvider) => Promise<T>) =>
        operation(provider as unknown as JsonRpcProvider)
    }
    const stored = new Map<
      AnonymousFundingTransactionKind,
      AnonymousFundingTransactionCheckpoint
    >()
    const checkpoints: RailgunFundingCheckpointAccess = {
      get: async (kind) => stored.get(kind),
      saveSigned: async (kind, rawTransaction) => {
        const transaction = Transaction.from(rawTransaction)
        const now = new Date().toISOString()
        const checkpoint: AnonymousFundingTransactionCheckpoint = {
          version: 1,
          operationId: 'operation-test',
          kind,
          rawTransaction,
          transactionHash: transaction.hash!,
          nonce: transaction.nonce,
          status: 'signed',
          signedAt: now,
          updatedAt: now
        }
        stored.set(kind, checkpoint)
        lifecycle.push(`saved:${transaction.hash}`)
        return checkpoint
      },
      markSubmitted: async (kind) => {
        const current = stored.get(kind)!
        const next = { ...current, status: 'submitted' as const }
        stored.set(kind, next)
        return next
      },
      markConfirmed: async (kind, confirmation) => {
        const current = stored.get(kind)!
        const next = {
          ...current,
          ...confirmation,
          status: 'confirmed' as const
        }
        stored.set(kind, next)
        return next
      },
      markFailed: async (kind, error) => {
        const current = stored.get(kind)!
        const next = { ...current, error, status: 'failed' as const }
        stored.set(kind, next)
        return next
      }
    }
    const plan: RailgunPublicShieldPlan = {
      profileId: 'agent-profile-test',
      owner: signer.address,
      amountAtomic: '10000000',
      expectedPrivateAtomic: '9925125',
      protocolDeductionAtomic: '25000',
      arxFeeAtomic: '50000',
      arxFeeBasisPoints: ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
      arxFeeTreasuryAddress: ARX_RAILGUN_TREASURY_ADDRESS,
      usdtBalanceAtomic: '12000000',
      anticipatedUsdtAtomic: '0',
      currentAllowanceAtomic: '1',
      approvalRequired: true,
      resetRequired: true,
      resetGasLimit: '125000',
      approvalGasLimit: '125000',
      shieldGasLimit: '125000',
      maximumNetworkFeeAtomic: '7500000',
      maxFeePerGasAtomic: '20',
      maxPriorityFeePerGasAtomic: '2',
      prepared: {
        transaction: {
          to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          data: `0x12345678${'00'.repeat(32)}`,
          value: '0',
          chainId: 1
        },
        gasEstimate: '100000',
        gasEstimateSource: 'official-live',
        recipientRailgunAddress: '0zk-test',
        treasuryRailgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amountAtomic: '10000000',
        userAmountAtomic: '9950000',
        treasuryAmountAtomic: '50000',
        userProtocolDeductionAtomic: '24875',
        treasuryProtocolDeductionAtomic: '125'
      },
      decodedActions: [],
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }
    const progress = vi.fn()
    const executor = new RailgunPublicShieldExecutor({
      sourceEngine: engine,
      anonymousService: anonymous,
      providers: access
    })
    try {
      const result = await executor.execute({
        plan,
        checkpoints,
        onProgress: progress
      })
      expect(result).toMatchObject({
        approvalResetHash: expect.stringMatching(/^0x/u),
        approvalHash: expect.stringMatching(/^0x/u),
        shieldHash: expect.stringMatching(/^0x/u)
      })
      expect(provider.broadcastTransaction).toHaveBeenCalledTimes(3)
      expect([...stored.values()].map((value) => value.status)).toEqual([
        'confirmed',
        'confirmed',
        'confirmed'
      ])

      const resumed = await executor.execute({
        plan,
        checkpoints,
        onProgress: progress
      })
      expect(resumed.shieldHash).toBe(result.shieldHash)
      expect(provider.broadcastTransaction).toHaveBeenCalledTimes(3)

      const saveSignedOutsideReview = vi.fn()
      const emptyCheckpoints: RailgunFundingCheckpointAccess = {
        get: vi.fn(async () => undefined),
        saveSigned: saveSignedOutsideReview,
        markSubmitted: vi.fn(),
        markConfirmed: vi.fn(),
        markFailed: vi.fn()
      }
      await expect(
        executor.execute({
          plan: { ...plan, shieldGasLimit: '100000' },
          checkpoints: emptyCheckpoints,
          onProgress: vi.fn()
        })
      ).rejects.toThrow('gas exceeds the reviewed limit')
      expect(saveSignedOutsideReview).not.toHaveBeenCalled()
      expect(provider.broadcastTransaction).toHaveBeenCalledTimes(3)
    } finally {
      seed.fill(0)
    }
  })
})
