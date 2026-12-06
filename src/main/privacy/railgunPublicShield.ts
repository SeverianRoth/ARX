import {
  getAddress,
  hexlify,
  Interface,
  keccak256,
  Transaction,
  Wallet,
  type JsonRpcProvider,
  type TransactionReceipt,
  type TransactionRequest
} from 'ethers'

import type { AnonymousFundingDecodedAction } from '../../shared/privacy'
import type { WalletPublicProfile } from '../../shared/wallet'
import { approvalSimulationSucceeded, shouldResetExactApproval } from '../swap/uniswapApproval'
import { deriveEvmPrivateKey } from '../wallet/derivation'
import type { WalletEngine } from '../wallet/engine'
import {
  RAILGUN_ETHEREUM_CHAIN_ID,
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunPreparedShield
} from './railgunProtocol'
import type { AnonymousRailgunService } from './anonymousRailgunService'
import type {
  AnonymousFundingTransactionCheckpoint,
  AnonymousFundingTransactionKind
} from './anonymousFundingTransactions'
import { signEvmTransaction } from '../wallet/evmSigning'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  proportionalFeeAtomic
} from '../../shared/arxFees'

const ERC20_INTERFACE = new Interface([
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)'
])
const WETH_INTERFACE = new Interface(['function deposit() payable'])
const PREVIEW_TTL_MS = 5 * 60_000
const CONFIRMATION_TIMEOUT_MS = 180_000
const GAS_MARGIN_NUMERATOR = 125n
const GAS_MARGIN_DENOMINATOR = 100n
const FEE_HEADROOM_NUMERATOR = 125n
const FEE_HEADROOM_DENOMINATOR = 100n
const EXACT_APPROVAL_GAS_FALLBACK = 50_000n

// A live Ethereum V2 shield can exceed 750k gas after the required 25% signing
// margin. This remains a fail-closed per-transaction ceiling; the planner and
// executor still use the larger of the official SDK and exact RPC estimates,
// and the signed transaction is decoded again immediately before submission.
export const RAILGUN_SINGLE_SHIELD_GAS_LIMIT_CAP = 3_000_000n

export interface RailgunShieldProviderAccess {
  run<T>(operation: (provider: JsonRpcProvider) => Promise<T>): Promise<T>
}

export interface RailgunPublicShieldPlan {
  readonly asset: '0zk-usdt' | '0zk-weth'
  readonly tokenAddress: string
  readonly profileId: string
  readonly owner: string
  readonly amountAtomic: string
  readonly expectedPrivateAtomic: string
  readonly protocolDeductionAtomic: string
  readonly arxFeeAtomic: string
  readonly arxFeeBasisPoints: number
  readonly arxFeeTreasuryAddress: string
  readonly usdtBalanceAtomic: string
  readonly anticipatedUsdtAtomic: string
  readonly wrapAmountAtomic?: string
  readonly wrapGasLimit?: string
  readonly currentAllowanceAtomic: string
  readonly approvalRequired: boolean
  readonly resetRequired: boolean
  readonly resetGasLimit?: string
  readonly approvalGasLimit?: string
  readonly shieldGasLimit: string
  readonly maximumNetworkFeeAtomic: string
  readonly maxFeePerGasAtomic: string
  readonly maxPriorityFeePerGasAtomic?: string
  readonly prepared: RailgunPreparedShield
  readonly decodedActions: readonly AnonymousFundingDecodedAction[]
  readonly expiresAt: string
}

export interface RailgunFundingCheckpointAccess {
  get(
    kind: AnonymousFundingTransactionKind
  ): Promise<AnonymousFundingTransactionCheckpoint | undefined>
  saveSigned(
    kind: AnonymousFundingTransactionKind,
    rawTransaction: string
  ): Promise<AnonymousFundingTransactionCheckpoint>
  markSubmitted(
    kind: AnonymousFundingTransactionKind
  ): Promise<AnonymousFundingTransactionCheckpoint>
  markConfirmed(
    kind: AnonymousFundingTransactionKind,
    confirmation: { readonly blockNumber: number; readonly feePaidAtomic: string }
  ): Promise<AnonymousFundingTransactionCheckpoint>
  markFailed(
    kind: AnonymousFundingTransactionKind,
    error: string
  ): Promise<AnonymousFundingTransactionCheckpoint>
}

export type RailgunFundingTransactionProgress = (
  kind: AnonymousFundingTransactionKind,
  status: 'submitting' | 'confirming' | 'confirmed',
  transactionHash?: string
) => void | Promise<void>

interface RailgunFundingTransactionLimits {
  readonly gasLimit: bigint
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas?: bigint
}

export interface RailgunPublicShieldResult {
  readonly wrapHash?: string
  readonly approvalResetHash?: string
  readonly approvalHash?: string
  readonly shieldHash: string
  readonly shieldBlockNumber: number
}

function decodeUint(data: string, functionName: 'allowance' | 'balanceOf'): bigint {
  return BigInt(ERC20_INTERFACE.decodeFunctionResult(functionName, data)[0])
}

function gasLimitWithMargin(estimate: bigint): bigint {
  if (estimate <= 0n) {
    throw new Error('Ethereum RPC returned an invalid gas estimate')
  }
  return (
    (estimate * GAS_MARGIN_NUMERATOR + GAS_MARGIN_DENOMINATOR - 1n) /
    GAS_MARGIN_DENOMINATOR
  )
}

export function reviewedShieldFeeLimit(feePerGas: bigint): bigint {
  if (feePerGas <= 0n) {
    throw new Error('Ethereum RPC returned an invalid gas fee limit')
  }
  return (
    (feePerGas * FEE_HEADROOM_NUMERATOR + FEE_HEADROOM_DENOMINATOR - 1n) /
    FEE_HEADROOM_DENOMINATOR
  )
}

function action(
  kind: AnonymousFundingDecodedAction['kind'],
  functionName: string,
  contract: string,
  data: string,
  amountAtomic?: bigint,
  tokenAddress = RAILGUN_ETHEREUM_USDT_ADDRESS,
  nativeValueAtomic = 0n
): AnonymousFundingDecodedAction {
  return {
    kind,
    chainId: RAILGUN_ETHEREUM_CHAIN_ID,
    contract: getAddress(contract),
    functionName,
    ...(amountAtomic === undefined
      ? {}
      : {
          tokenAddress,
          amountAtomic: amountAtomic.toString()
        }),
    nativeValueAtomic: nativeValueAtomic.toString(),
    calldataHash: keccak256(data)
  }
}

export async function deriveRailgunShieldPrivateKey(
  engine: WalletEngine,
  officialMessage: string
): Promise<string> {
  const seed = engine.getSessionSeed()
  const privateKey = deriveEvmPrivateKey(seed)
  try {
    const signer = new Wallet(hexlify(privateKey))
    return keccak256(await signer.signMessage(officialMessage))
  } finally {
    privateKey.fill(0)
    seed.fill(0)
  }
}

export class RailgunPublicShieldPlanner {
  readonly #sourceEngine: WalletEngine
  readonly #anonymous: AnonymousRailgunService
  readonly #providers: RailgunShieldProviderAccess

  constructor(options: {
    readonly sourceEngine: WalletEngine
    readonly anonymousService: AnonymousRailgunService
    readonly providers: RailgunShieldProviderAccess
  }) {
    this.#sourceEngine = options.sourceEngine
    this.#anonymous = options.anonymousService
    this.#providers = options.providers
  }

  async prepare(
    amountAtomicValue: string,
    anticipatedUsdtAtomicValue = '0',
    asset: '0zk-usdt' | '0zk-weth' = '0zk-usdt',
    wrapAmountAtomicValue = '0'
  ): Promise<RailgunPublicShieldPlan> {
    const amount = BigInt(amountAtomicValue)
    const anticipatedUsdt = BigInt(anticipatedUsdtAtomicValue)
    const wrapAmount = BigInt(wrapAmountAtomicValue)
    if (amount <= 0n) throw new Error('RAILGUN shield amount must be positive')
    if (anticipatedUsdt < 0n) {
      throw new Error('Anticipated shield output cannot be negative')
    }
    if (wrapAmount < 0n || (asset === '0zk-usdt' && wrapAmount !== 0n)) {
      throw new Error('Reviewed public wrap amount is invalid')
    }
    const wallet = await this.#sourceEngine.getStatus()
    if (!wallet.unlocked || !wallet.profile) {
      throw new Error('Unlock the source wallet before preparing Anonymous funding')
    }
    const profile = wallet.profile
    const owner = getAddress(profile.evmAddress)
    const tokenAddress = asset === '0zk-weth'
      ? RAILGUN_ETHEREUM_WETH_ADDRESS
      : RAILGUN_ETHEREUM_USDT_ADDRESS
    return this.#providers.run(async (provider) => {
      const [balanceData, allowanceData, feeData, nativeBalance] = await Promise.all([
        provider.call({
          to: tokenAddress,
          data: ERC20_INTERFACE.encodeFunctionData('balanceOf', [owner])
        }),
        provider.call({
          to: tokenAddress,
          data: ERC20_INTERFACE.encodeFunctionData('allowance', [
            owner,
            RAILGUN_ETHEREUM_PROXY_ADDRESS
          ])
        }),
        provider.getFeeData(),
        wrapAmount > 0n ? provider.getBalance(owner) : Promise.resolve(0n)
      ])
      const balance = decodeUint(balanceData, 'balanceOf')
      const allowance = decodeUint(allowanceData, 'allowance')
      if (balance + anticipatedUsdt < amount) {
        throw new Error(
          asset === '0zk-usdt'
            ? 'Source wallet does not have enough canonical Ethereum USDT'
            : 'Source wallet does not have enough reviewed WETH for shielding'
        )
      }
      const maxFeePerGas = feeData.maxFeePerGas ?? feeData.gasPrice
      if (!maxFeePerGas || maxFeePerGas <= 0n) {
        throw new Error('Ethereum RPC did not return a usable maximum gas price')
      }
      const deferGasEstimateUntilExecutable =
        balance < amount || allowance < amount
      const officialMessage = await this.#anonymous.getShieldSignatureMessage()
      const shieldPrivateKey = await deriveRailgunShieldPrivateKey(
        this.#sourceEngine,
        officialMessage
      )
      let prepared: RailgunPreparedShield
      try {
        prepared = await this.#anonymous.prepareShield({
          from: owner,
          amountAtomic: amount.toString(),
          asset,
          shieldPrivateKey,
          ...(deferGasEstimateUntilExecutable
            ? { deferGasEstimateUntilExecutable: true }
            : {})
        })
      } finally {
        // The key is a short-lived immutable JS string; it is never retained in
        // the plan, journal, renderer response, or worker after this command.
      }
      if (
        deferGasEstimateUntilExecutable &&
        (prepared.gasEstimateSource !== 'deferred-pre-execution' ||
          BigInt(prepared.gasEstimate) !== 0n)
      ) {
        throw new Error('RAILGUN did not return a deferred post-swap shield plan')
      }
      if (
        !deferGasEstimateUntilExecutable &&
        prepared.gasEstimateSource === 'deferred-pre-execution'
      ) {
        throw new Error('Direct-USDT RAILGUN shield estimation was deferred')
      }
      return this.#completePlan({
        provider,
        profile,
        asset,
        tokenAddress,
        amount,
        anticipatedUsdt,
        wrapAmount,
        nativeBalance,
        balance,
        allowance,
        maxFeePerGas,
        maxPriorityFeePerGas: feeData.maxPriorityFeePerGas,
        deferGasEstimateUntilExecutable,
        prepared
      })
    })
  }

  async #completePlan(input: {
    readonly provider: JsonRpcProvider
    readonly profile: WalletPublicProfile
    readonly asset: '0zk-usdt' | '0zk-weth'
    readonly tokenAddress: string
    readonly amount: bigint
    readonly anticipatedUsdt: bigint
    readonly wrapAmount: bigint
    readonly nativeBalance: bigint
    readonly balance: bigint
    readonly allowance: bigint
    readonly maxFeePerGas: bigint
    readonly maxPriorityFeePerGas: bigint | null
    readonly deferGasEstimateUntilExecutable: boolean
    readonly prepared: RailgunPreparedShield
  }): Promise<RailgunPublicShieldPlan> {
    const {
      provider,
      profile,
      asset,
      tokenAddress,
      amount,
      anticipatedUsdt,
      wrapAmount,
      nativeBalance,
      balance,
      allowance,
      maxFeePerGas,
      maxPriorityFeePerGas,
      deferGasEstimateUntilExecutable,
      prepared
    } = input
    const owner = getAddress(profile.evmAddress)
    const approvalRequired = allowance !== amount
    let directApprovalSupported = allowance === 0n
    const approvalData = ERC20_INTERFACE.encodeFunctionData('approve', [
      RAILGUN_ETHEREUM_PROXY_ADDRESS,
      amount
    ])
    if (approvalRequired && allowance > 0n) {
      try {
        directApprovalSupported = approvalSimulationSucceeded(
          await provider.call({
            from: owner,
            to: tokenAddress,
            data: approvalData
          })
        )
      } catch {
        directApprovalSupported = false
      }
    }
    const resetRequired =
      approvalRequired &&
      shouldResetExactApproval({
        currentAllowance: allowance,
        desiredAllowance: amount,
        directApprovalSupported
      })
    const resetData = ERC20_INTERFACE.encodeFunctionData('approve', [
      RAILGUN_ETHEREUM_PROXY_ADDRESS,
      0n
    ])
    const [
      wrapGasEstimate,
      resetGasEstimate,
      approvalGasEstimate,
      independentlyEstimatedShieldGas
    ] = await Promise.all([
        wrapAmount > 0n
          ? provider.estimateGas({
              from: owner,
              to: RAILGUN_ETHEREUM_WETH_ADDRESS,
              data: WETH_INTERFACE.encodeFunctionData('deposit'),
              value: wrapAmount
            })
          : undefined,
        resetRequired
          ? provider.estimateGas({
              from: owner,
              to: tokenAddress,
              data: resetData,
              value: 0n
            })
          : undefined,
        approvalRequired
          ? resetRequired
            ? EXACT_APPROVAL_GAS_FALLBACK
            : provider.estimateGas({
                from: owner,
                to: tokenAddress,
                data: approvalData,
                value: 0n
              })
          : undefined,
        deferGasEstimateUntilExecutable
          ? undefined
          : provider.estimateGas({
              from: owner,
              to: prepared.transaction.to,
              data: prepared.transaction.data,
              value: 0n
            })
      ])
    const wrapGas =
      wrapGasEstimate === undefined
        ? undefined
        : gasLimitWithMargin(wrapGasEstimate)
    const resetGas =
      resetGasEstimate === undefined
        ? undefined
        : gasLimitWithMargin(resetGasEstimate)
    const approvalGas =
      approvalGasEstimate === undefined
        ? undefined
        : gasLimitWithMargin(approvalGasEstimate)
    const shieldGas = deferGasEstimateUntilExecutable
      ? RAILGUN_SINGLE_SHIELD_GAS_LIMIT_CAP
      : gasLimitWithMargin(
          independentlyEstimatedShieldGas! > BigInt(prepared.gasEstimate)
            ? independentlyEstimatedShieldGas!
            : BigInt(prepared.gasEstimate)
        )
    if (shieldGas > RAILGUN_SINGLE_SHIELD_GAS_LIMIT_CAP) {
      throw new Error('RAILGUN single-shield gas estimate exceeds ARX safety policy')
    }
    const totalGas =
      (wrapGas ?? 0n) + (resetGas ?? 0n) + (approvalGas ?? 0n) + shieldGas
    if (wrapAmount > 0n && nativeBalance < wrapAmount + totalGas * maxFeePerGas) {
      throw new Error('Source wallet does not have enough ETH for wrap and reviewed fees')
    }
    const userAmount = BigInt(prepared.userAmountAtomic)
    const arxFee = BigInt(prepared.treasuryAmountAtomic)
    const userProtocolDeduction = BigInt(
      prepared.userProtocolDeductionAtomic
    )
    const treasuryProtocolDeduction = BigInt(
      prepared.treasuryProtocolDeductionAtomic
    )
    if (
      userAmount <= 0n ||
      arxFee <= 0n ||
      arxFee !== proportionalFeeAtomic(
        amount,
        ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
      ) ||
      userAmount + arxFee !== amount ||
      prepared.treasuryRailgunAddress !== ARX_RAILGUN_TREASURY_ADDRESS ||
      userProtocolDeduction < 0n ||
      userProtocolDeduction >= userAmount ||
      treasuryProtocolDeduction < 0n ||
      treasuryProtocolDeduction >= arxFee
    ) {
      throw new Error('RAILGUN shield fee split does not match ARX policy')
    }
    const protocolDeduction =
      userProtocolDeduction + treasuryProtocolDeduction
    const decodedActions: AnonymousFundingDecodedAction[] = []
    if (wrapAmount > 0n) {
      decodedActions.push(
        action(
          'public-wrap',
          'deposit',
          RAILGUN_ETHEREUM_WETH_ADDRESS,
          WETH_INTERFACE.encodeFunctionData('deposit'),
          wrapAmount,
          RAILGUN_ETHEREUM_WETH_ADDRESS,
          wrapAmount
        )
      )
    }
    if (resetRequired) {
      decodedActions.push(
        action(
          'approval-reset',
          'approve',
          tokenAddress,
          resetData,
          0n,
          tokenAddress
        )
      )
    }
    if (approvalRequired) {
      decodedActions.push(
        action(
          'approval',
          'approve',
          tokenAddress,
          approvalData,
          amount,
          tokenAddress
        )
      )
    }
    decodedActions.push(
      action(
        'shield',
        'shield',
        prepared.transaction.to,
        prepared.transaction.data,
        amount,
        tokenAddress
      )
    )
    return {
      asset,
      tokenAddress,
      profileId: profile.id,
      owner,
      amountAtomic: amount.toString(),
      expectedPrivateAtomic: (userAmount - userProtocolDeduction).toString(),
      protocolDeductionAtomic: protocolDeduction.toString(),
      arxFeeAtomic: arxFee.toString(),
      arxFeeBasisPoints: ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
      arxFeeTreasuryAddress: ARX_RAILGUN_TREASURY_ADDRESS,
      usdtBalanceAtomic: balance.toString(),
      anticipatedUsdtAtomic: anticipatedUsdt.toString(),
      ...(wrapAmount > 0n
        ? {
            wrapAmountAtomic: wrapAmount.toString(),
            wrapGasLimit: wrapGas!.toString()
          }
        : {}),
      currentAllowanceAtomic: allowance.toString(),
      approvalRequired,
      resetRequired,
      ...(resetGas === undefined ? {} : { resetGasLimit: resetGas.toString() }),
      ...(approvalGas === undefined
        ? {}
        : { approvalGasLimit: approvalGas.toString() }),
      shieldGasLimit: shieldGas.toString(),
      maximumNetworkFeeAtomic: (totalGas * maxFeePerGas).toString(),
      maxFeePerGasAtomic: maxFeePerGas.toString(),
      ...(maxPriorityFeePerGas === null
        ? {}
        : {
            maxPriorityFeePerGasAtomic: maxPriorityFeePerGas.toString()
          }),
      prepared,
      decodedActions,
      expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString()
    }
  }
}

export class RailgunPublicShieldExecutor {
  readonly #sourceEngine: WalletEngine
  readonly #anonymous: AnonymousRailgunService
  readonly #providers: RailgunShieldProviderAccess

  constructor(options: {
    readonly sourceEngine: WalletEngine
    readonly anonymousService: AnonymousRailgunService
    readonly providers: RailgunShieldProviderAccess
  }) {
    this.#sourceEngine = options.sourceEngine
    this.#anonymous = options.anonymousService
    this.#providers = options.providers
  }

  async execute(input: {
    readonly plan: RailgunPublicShieldPlan
    readonly checkpoints: RailgunFundingCheckpointAccess
    readonly onProgress: RailgunFundingTransactionProgress
  }): Promise<RailgunPublicShieldResult> {
    return this.#sourceEngine.runEthereumExclusive(async (profile) => {
      if (
        profile.id !== input.plan.profileId ||
        profile.evmAddress.toLowerCase() !== input.plan.owner.toLowerCase()
      ) {
        throw new Error('Source profile changed after Anonymous funding review')
      }
      const officialMessage = await this.#anonymous.getShieldSignatureMessage()
      const shieldPrivateKey = await deriveRailgunShieldPrivateKey(
        this.#sourceEngine,
        officialMessage
      )
      await this.#anonymous.validatePreparedShield(input.plan.prepared, {
        from: input.plan.owner,
        amountAtomic: input.plan.amountAtomic,
        asset: input.plan.asset,
        shieldPrivateKey
      })
      const seed = this.#sourceEngine.getSessionSeed()
      const privateKey = deriveEvmPrivateKey(seed)
      try {
        return await this.#providers.run((provider) =>
          this.#executeWithProvider(
            provider,
            input.plan,
            privateKey,
            input.checkpoints,
            input.onProgress
          )
        )
      } finally {
        privateKey.fill(0)
        seed.fill(0)
      }
    })
  }

  async #executeWithProvider(
    provider: JsonRpcProvider,
    plan: RailgunPublicShieldPlan,
    privateKey: Uint8Array,
    checkpoints: RailgunFundingCheckpointAccess,
    onProgress: RailgunFundingTransactionProgress
  ): Promise<RailgunPublicShieldResult> {
    const amount = BigInt(plan.amountAtomic)
    const tokenAddress = plan.tokenAddress ??
      plan.prepared.tokenAddress ??
      RAILGUN_ETHEREUM_USDT_ADDRESS
    let wrapHash: string | undefined
    if (BigInt(plan.wrapAmountAtomic ?? '0') > 0n) {
      const wrapAmount = BigInt(plan.wrapAmountAtomic!)
      const wrap = await this.#send(
        provider,
        privateKey,
        plan.owner,
        'wrap',
        {
          to: RAILGUN_ETHEREUM_WETH_ADDRESS,
          data: WETH_INTERFACE.encodeFunctionData('deposit'),
          value: wrapAmount
        },
        this.#transactionLimits(plan, 'wrap'),
        checkpoints,
        onProgress
      )
      wrapHash = wrap.transactionHash
    }
    const balance = decodeUint(
      await provider.call({
        to: tokenAddress,
        data: ERC20_INTERFACE.encodeFunctionData('balanceOf', [plan.owner])
      }),
      'balanceOf'
    )
    if (balance < amount) {
      throw new Error('Source shield asset fell below the reviewed amount')
    }
    let allowance = await this.#allowance(provider, plan.owner, tokenAddress)
    let approvalResetHash: string | undefined
    let approvalHash: string | undefined
    if (allowance !== amount) {
      const approvalData = ERC20_INTERFACE.encodeFunctionData('approve', [
        RAILGUN_ETHEREUM_PROXY_ADDRESS,
        amount
      ])
      let directApprovalSupported = allowance === 0n
      if (allowance > 0n) {
        try {
          directApprovalSupported = approvalSimulationSucceeded(
            await provider.call({
              from: plan.owner,
              to: tokenAddress,
              data: approvalData
            })
          )
        } catch {
          directApprovalSupported = false
        }
      }
      if (
        shouldResetExactApproval({
          currentAllowance: allowance,
          desiredAllowance: amount,
          directApprovalSupported
        })
      ) {
        const resetData = ERC20_INTERFACE.encodeFunctionData('approve', [
          RAILGUN_ETHEREUM_PROXY_ADDRESS,
          0n
        ])
        const reset = await this.#send(
          provider,
          privateKey,
          plan.owner,
          'approval-reset',
          {
            to: tokenAddress,
            data: resetData,
            value: 0n
          },
          this.#transactionLimits(plan, 'approval-reset'),
          checkpoints,
          onProgress
        )
        approvalResetHash = reset.transactionHash
        allowance = await this.#allowance(
          provider,
          plan.owner,
          tokenAddress
        )
        if (allowance !== 0n) {
          throw new Error('Shield-asset allowance reset did not reach zero')
        }
      }
      const approval = await this.#send(
        provider,
        privateKey,
        plan.owner,
        'approval',
        {
          to: tokenAddress,
          data: approvalData,
          value: 0n
        },
        this.#transactionLimits(plan, 'approval'),
        checkpoints,
        onProgress
      )
      approvalHash = approval.transactionHash
      allowance = await this.#allowance(provider, plan.owner, tokenAddress)
      if (allowance !== amount) {
        throw new Error('Shield asset did not retain the exact allowance')
      }
    }
    const shield = await this.#send(
      provider,
      privateKey,
      plan.owner,
      'shield',
      {
        to: plan.prepared.transaction.to,
        data: plan.prepared.transaction.data,
        value: 0n
      },
      this.#transactionLimits(plan, 'shield'),
      checkpoints,
      onProgress
    )
    return {
      ...(wrapHash ? { wrapHash } : {}),
      ...(approvalResetHash ? { approvalResetHash } : {}),
      ...(approvalHash ? { approvalHash } : {}),
      shieldHash: shield.transactionHash,
      shieldBlockNumber: shield.blockNumber
    }
  }

  async #allowance(
    provider: JsonRpcProvider,
    owner: string,
    tokenAddress: string
  ): Promise<bigint> {
    return decodeUint(
      await provider.call({
        to: tokenAddress,
        data: ERC20_INTERFACE.encodeFunctionData('allowance', [
          owner,
          RAILGUN_ETHEREUM_PROXY_ADDRESS
        ])
      }),
      'allowance'
    )
  }

  #transactionLimits(
    plan: RailgunPublicShieldPlan,
    kind: AnonymousFundingTransactionKind
  ): RailgunFundingTransactionLimits {
    const gasLimitValue =
      kind === 'wrap'
        ? plan.wrapGasLimit
        : kind === 'approval-reset'
        ? plan.resetGasLimit
        : kind === 'approval'
          ? plan.approvalGasLimit
          : plan.shieldGasLimit
    if (!gasLimitValue) {
      throw new Error(`Anonymous funding ${kind} was not approved in the preview`)
    }
    const gasLimit = BigInt(gasLimitValue)
    const maxFeePerGas = BigInt(plan.maxFeePerGasAtomic)
    if (gasLimit <= 0n || maxFeePerGas <= 0n) {
      throw new Error(`Anonymous funding ${kind} has invalid reviewed fee limits`)
    }
    const maxPriorityFeePerGas =
      plan.maxPriorityFeePerGasAtomic === undefined
        ? undefined
        : BigInt(plan.maxPriorityFeePerGasAtomic)
    return {
      gasLimit,
      maxFeePerGas: reviewedShieldFeeLimit(maxFeePerGas),
      ...(maxPriorityFeePerGas === undefined
        ? {}
        : {
            maxPriorityFeePerGas:
              maxPriorityFeePerGas > 0n
                ? reviewedShieldFeeLimit(maxPriorityFeePerGas)
                : 0n
          })
    }
  }

  async #send(
    provider: JsonRpcProvider,
    privateKey: Uint8Array,
    owner: string,
    kind: AnonymousFundingTransactionKind,
    intent: { readonly to: string; readonly data: string; readonly value: bigint },
    limits: RailgunFundingTransactionLimits,
    checkpoints: RailgunFundingCheckpointAccess,
    onProgress: RailgunFundingTransactionProgress
  ): Promise<{
    readonly transactionHash: string
    readonly blockNumber: number
  }> {
    let checkpoint = await checkpoints.get(kind)
    if (checkpoint?.status === 'confirmed') {
      return {
        transactionHash: checkpoint.transactionHash,
        blockNumber: checkpoint.blockNumber!
      }
    }
    if (checkpoint?.status === 'failed') {
      throw new Error(`Anonymous funding ${kind} transaction previously failed`)
    }
    await onProgress(kind, 'submitting', checkpoint?.transactionHash)
    if (!checkpoint) {
      const [nonce, gasEstimate, feeData] = await Promise.all([
        provider.getTransactionCount(owner, 'pending'),
        provider.estimateGas({ from: owner, ...intent }),
        provider.getFeeData()
      ])
      const gasLimit = gasLimitWithMargin(gasEstimate)
      if (gasLimit > limits.gasLimit) {
        throw new Error(`Anonymous funding ${kind} gas exceeds the reviewed limit`)
      }
      if (
        feeData.maxFeePerGas !== null &&
        feeData.maxPriorityFeePerGas !== null
      ) {
        if (
          limits.maxPriorityFeePerGas === undefined ||
          feeData.maxFeePerGas > limits.maxFeePerGas ||
          feeData.maxPriorityFeePerGas > limits.maxPriorityFeePerGas
        ) {
          throw new Error(`Anonymous funding ${kind} fees exceed the reviewed limit`)
        }
      } else if (
        feeData.gasPrice === null ||
        feeData.gasPrice > limits.maxFeePerGas
      ) {
        throw new Error(`Anonymous funding ${kind} fees exceed the reviewed limit`)
      }
      const transaction: TransactionRequest = {
        chainId: RAILGUN_ETHEREUM_CHAIN_ID,
        nonce,
        to: intent.to,
        data: intent.data,
        value: intent.value,
        gasLimit,
        ...(feeData.maxFeePerGas && feeData.maxPriorityFeePerGas
          ? {
              type: 2,
              maxFeePerGas: feeData.maxFeePerGas,
              maxPriorityFeePerGas: feeData.maxPriorityFeePerGas
            }
          : feeData.gasPrice
            ? { type: 0, gasPrice: feeData.gasPrice }
            : {})
      }
      if (transaction.type === undefined) {
        throw new Error('Ethereum RPC did not return usable transaction fees')
      }
      const rawTransaction = await signEvmTransaction(
        EVM_NETWORKS.ethereum,
        transaction,
        privateKey
      )
      const signed = assertSignedRailgunFundingTransaction({
        rawTransaction,
        owner,
        ...intent
      })
      this.#assertReviewedLimits(kind, signed, limits)
      checkpoint = await checkpoints.saveSigned(kind, rawTransaction)
    } else {
      const signed = assertSignedRailgunFundingTransaction({
        rawTransaction: checkpoint.rawTransaction,
        owner,
        ...intent
      })
      this.#assertReviewedLimits(kind, signed, limits)
    }

    let receipt = await provider.getTransactionReceipt(
      checkpoint.transactionHash
    )
    if (!receipt) {
      try {
        const submitted = await provider.broadcastTransaction(
          checkpoint.rawTransaction
        )
        if (
          submitted.hash.toLowerCase() !==
          checkpoint.transactionHash.toLowerCase()
        ) {
          throw new Error('Ethereum RPC returned the wrong transaction hash')
        }
        checkpoint = await checkpoints.markSubmitted(kind)
      } catch (error) {
        const known = await provider.getTransaction(checkpoint.transactionHash)
        if (!known) throw error
        checkpoint = await checkpoints.markSubmitted(kind)
      }
      await onProgress(kind, 'confirming', checkpoint.transactionHash)
      receipt = await provider.waitForTransaction(
        checkpoint.transactionHash,
        1,
        CONFIRMATION_TIMEOUT_MS
      )
    }
    if (!receipt) {
      throw new Error(`Anonymous funding ${kind} confirmation timed out`)
    }
    if (receipt.status !== 1) {
      await checkpoints.markFailed(kind, `Anonymous funding ${kind} reverted`)
      throw new Error(`Anonymous funding ${kind} reverted`)
    }
    await checkpoints.markConfirmed(kind, {
      blockNumber: receipt.blockNumber,
      feePaidAtomic: this.#receiptFee(receipt).toString()
    })
    await onProgress(kind, 'confirmed', checkpoint.transactionHash)
    return {
      transactionHash: checkpoint.transactionHash,
      blockNumber: receipt.blockNumber
    }
  }

  #receiptFee(receipt: TransactionReceipt): bigint {
    return receipt.fee
  }

  #assertReviewedLimits(
    kind: AnonymousFundingTransactionKind,
    transaction: Transaction,
    limits: RailgunFundingTransactionLimits
  ): void {
    const feePerGas = transaction.maxFeePerGas ?? transaction.gasPrice
    if (
      transaction.gasLimit <= 0n ||
      transaction.gasLimit > limits.gasLimit ||
      feePerGas === null ||
      feePerGas > limits.maxFeePerGas ||
      (transaction.maxPriorityFeePerGas !== null &&
        (limits.maxPriorityFeePerGas === undefined ||
          transaction.maxPriorityFeePerGas > limits.maxPriorityFeePerGas))
    ) {
      throw new Error(`Signed Anonymous funding ${kind} exceeds reviewed limits`)
    }
  }
}

export function assertSignedRailgunFundingTransaction(input: {
  readonly rawTransaction: string
  readonly owner: string
  readonly to: string
  readonly data: string
  readonly value: bigint
}): Transaction {
  const transaction = Transaction.from(input.rawTransaction)
  if (
    transaction.chainId !== BigInt(RAILGUN_ETHEREUM_CHAIN_ID) ||
    transaction.from?.toLowerCase() !== input.owner.toLowerCase() ||
    transaction.to?.toLowerCase() !== input.to.toLowerCase() ||
    transaction.data.toLowerCase() !== input.data.toLowerCase() ||
    transaction.value !== input.value
  ) {
    throw new Error('Signed Anonymous funding transaction does not match intent')
  }
  return transaction
}
