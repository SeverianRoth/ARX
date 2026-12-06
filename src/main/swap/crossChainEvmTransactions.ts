import {
  getAddress,
  Interface,
  isError,
  Transaction,
  type JsonRpcProvider,
  type TransactionReceipt,
  type TransactionRequest,
  type Wallet
} from 'ethers'

import type {
  CrossChainApprovalCleanupTransaction,
  CrossChainAuthorizationTransaction,
  UnifiedCrossChainSwapOperation
} from '../../shared/wallet'
import type { DirectEvmSwapRuntime } from './ethereumSwapService'
import {
  approvalSimulationSucceeded,
  shouldResetExactApproval
} from './uniswapApproval'

const RESET_APPROVAL_GAS_FALLBACK = 55_000n
const EXACT_APPROVAL_GAS_FALLBACK = 65_000n
export const NONCE_CANCEL_GAS_LIMIT = 21_000n
const CANCEL_FEE_BUMP_NUMERATOR = 120n
const CANCEL_FEE_BUMP_DENOMINATOR = 100n
const GAS_MARGIN_NUMERATOR = 125n
const GAS_MARGIN_DENOMINATOR = 100n
const CONFIRMATION_TIMEOUT_MS = 180_000
const SHORT_DEADLINE_FEE_HISTORY_BLOCKS = 8
const SHORT_DEADLINE_FEE_HISTORY_PERCENTILE = 25
const SHORT_DEADLINE_PRIORITY_FEE_FLOOR_WEI = 5_000_000n
const SHORT_DEADLINE_PRIORITY_FEE_CAP_WEI = 2_000_000_000n

export const CROSS_CHAIN_ERC20_INTERFACE = new Interface([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)'
])

export interface EvmAuthorizationIntent {
  readonly kind: 'reset' | 'approval'
  readonly tokenAddress: string
  readonly spender: string
  readonly amount: bigint
  readonly gasLimit: bigint
}

export interface EvmAuthorizationPlan {
  readonly approvalRequired: boolean
  readonly resetRequired: boolean
  readonly currentAllowance: bigint
  readonly intents: readonly EvmAuthorizationIntent[]
  readonly totalGasLimit: bigint
}

export interface SignedEvmCrossChainBatch {
  readonly authorizationTransactions: CrossChainAuthorizationTransaction[]
  readonly approvalCleanupTransactions: CrossChainApprovalCleanupTransaction[]
  readonly sourceTransaction: UnifiedCrossChainSwapOperation['sourceTransaction']
  readonly source: Transaction
}

function feeHistoryQuantity(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/iu.test(value)) {
    return undefined
  }
  try {
    return BigInt(value)
  } catch {
    return undefined
  }
}

/**
 * Short-lived bridge source transactions cannot safely rely on an RPC's
 * occasionally near-zero eth_maxPriorityFeePerGas answer. Use the median of
 * recent 25th-percentile rewards, with a small bounded floor. The value is
 * still clamped inside the transaction's existing maxFeePerGas below, so this
 * changes builder allocation without increasing the reviewed fee ceiling.
 */
export function shortDeadlineEvmPriorityFeeFromHistory(
  history: unknown
): bigint {
  const reward =
    typeof history === 'object' && history !== null && !Array.isArray(history)
      ? (history as Readonly<Record<string, unknown>>).reward
      : undefined
  const samples = Array.isArray(reward)
    ? reward.flatMap((row) => {
        if (!Array.isArray(row) || row.length !== 1) return []
        const value = feeHistoryQuantity(row[0])
        return value === undefined ? [] : [value]
      })
    : []
  if (samples.length === 0) return SHORT_DEADLINE_PRIORITY_FEE_FLOOR_WEI
  samples.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const median = samples[Math.floor(samples.length / 2)]
  const floored =
    median < SHORT_DEADLINE_PRIORITY_FEE_FLOOR_WEI
      ? SHORT_DEADLINE_PRIORITY_FEE_FLOOR_WEI
      : median
  return floored > SHORT_DEADLINE_PRIORITY_FEE_CAP_WEI
    ? SHORT_DEADLINE_PRIORITY_FEE_CAP_WEI
    : floored
}

export async function shortDeadlineEvmPriorityFeePerGas(
  provider: Pick<JsonRpcProvider, 'send'>
): Promise<bigint> {
  try {
    const history = await provider.send('eth_feeHistory', [
      `0x${SHORT_DEADLINE_FEE_HISTORY_BLOCKS.toString(16)}`,
      'latest',
      [SHORT_DEADLINE_FEE_HISTORY_PERCENTILE]
    ])
    return shortDeadlineEvmPriorityFeeFromHistory(history)
  } catch {
    return SHORT_DEADLINE_PRIORITY_FEE_FLOOR_WEI
  }
}

function decodeUint(data: string, label: string): bigint {
  const decoded = CROSS_CHAIN_ERC20_INTERFACE.decodeFunctionResult(label, data)
  const value = decoded[0]
  if (typeof value !== 'bigint') {
    throw new Error(`ERC-20 ${label} returned an invalid value`)
  }
  return value
}

export async function readErc20Balance(
  provider: JsonRpcProvider,
  tokenAddress: string,
  owner: string
): Promise<bigint> {
  const data = await provider.call({
    to: getAddress(tokenAddress),
    data: CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData('balanceOf', [
      getAddress(owner)
    ])
  })
  return decodeUint(data, 'balanceOf')
}

export async function readExactAllowance(
  provider: JsonRpcProvider,
  tokenAddress: string,
  owner: string,
  spender: string
): Promise<bigint> {
  const data = await provider.call({
    to: getAddress(tokenAddress),
    data: CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData('allowance', [
      getAddress(owner),
      getAddress(spender)
    ])
  })
  return decodeUint(data, 'allowance')
}

async function supportsDirectExactApproval(
  provider: JsonRpcProvider,
  tokenAddress: string,
  owner: string,
  spender: string,
  amount: bigint
): Promise<boolean> {
  try {
    const result = await provider.call({
      from: getAddress(owner),
      to: getAddress(tokenAddress),
      data: CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData('approve', [
        getAddress(spender),
        amount
      ])
    })
    return approvalSimulationSucceeded(result)
  } catch (error) {
    if (isError(error, 'CALL_EXCEPTION')) return false
    throw error
  }
}

async function approvalGas(
  provider: JsonRpcProvider,
  tokenAddress: string,
  owner: string,
  spender: string,
  amount: bigint,
  fallback: bigint
): Promise<bigint> {
  try {
    return await provider.estimateGas({
      from: getAddress(owner),
      to: getAddress(tokenAddress),
      data: CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData('approve', [
        getAddress(spender),
        amount
      ]),
      value: 0n
    })
  } catch {
    return fallback
  }
}

export async function planExactErc20Authorization(
  provider: JsonRpcProvider,
  input: {
    readonly tokenAddress: string
    readonly owner: string
    readonly spender: string
    readonly desiredAllowance: bigint
  }
): Promise<EvmAuthorizationPlan> {
  if (input.desiredAllowance <= 0n) {
    throw new Error('Cross-chain authorization amount must be positive')
  }
  const tokenAddress = getAddress(input.tokenAddress)
  const owner = getAddress(input.owner)
  const spender = getAddress(input.spender)
  const currentAllowance = await readExactAllowance(
    provider,
    tokenAddress,
    owner,
    spender
  )
  if (currentAllowance === input.desiredAllowance) {
    return {
      approvalRequired: false,
      resetRequired: false,
      currentAllowance,
      intents: [],
      totalGasLimit: 0n
    }
  }

  const directApprovalSupported =
    currentAllowance === 0n ||
    (await supportsDirectExactApproval(
      provider,
      tokenAddress,
      owner,
      spender,
      input.desiredAllowance
    ))
  const resetRequired = shouldResetExactApproval({
    currentAllowance,
    desiredAllowance: input.desiredAllowance,
    directApprovalSupported
  })
  const intents: EvmAuthorizationIntent[] = []
  if (resetRequired) {
    intents.push({
      kind: 'reset',
      tokenAddress,
      spender,
      amount: 0n,
      gasLimit: await approvalGas(
        provider,
        tokenAddress,
        owner,
        spender,
        0n,
        RESET_APPROVAL_GAS_FALLBACK
      )
    })
  }
  intents.push({
    kind: 'approval',
    tokenAddress,
    spender,
    amount: input.desiredAllowance,
    gasLimit: resetRequired
      ? EXACT_APPROVAL_GAS_FALLBACK
      : await approvalGas(
          provider,
          tokenAddress,
          owner,
          spender,
          input.desiredAllowance,
          EXACT_APPROVAL_GAS_FALLBACK
        )
  })
  return {
    approvalRequired: true,
    resetRequired,
    currentAllowance,
    intents,
    totalGasLimit: intents.reduce(
      (total, intent) => total + intent.gasLimit,
      0n
    )
  }
}

export function crossChainEvmGasLimitWithMargin(gas: bigint): bigint {
  return (
    (gas * GAS_MARGIN_NUMERATOR + GAS_MARGIN_DENOMINATOR - 1n) /
    GAS_MARGIN_DENOMINATOR
  )
}

export function crossChainEvmMaximumRequiredGasLimit(
  sourceGasLimit: bigint,
  authorizations: readonly EvmAuthorizationIntent[]
): bigint {
  const normalGas =
    crossChainEvmGasLimitWithMargin(sourceGasLimit) +
    authorizations.reduce(
      (total, authorization) =>
        total + crossChainEvmGasLimitWithMargin(authorization.gasLimit),
      0n
    )
  const requiresConditionalRevoke = authorizations.some(
    (authorization) => authorization.kind === 'approval'
  )
  return (
    normalGas +
    (requiresConditionalRevoke
      ? crossChainEvmGasLimitWithMargin(RESET_APPROVAL_GAS_FALLBACK)
      : 0n)
  )
}

function feeFields(
  runtime: DirectEvmSwapRuntime,
  feeData: Awaited<ReturnType<JsonRpcProvider['getFeeData']>>,
  minimumPriorityFeePerGas?: bigint
): TransactionRequest {
  if (
    runtime.transactionEnvelope !== 'legacy' &&
    feeData.maxFeePerGas !== null &&
    feeData.maxPriorityFeePerGas !== null
  ) {
    if (
      minimumPriorityFeePerGas !== undefined &&
      minimumPriorityFeePerGas <= 0n
    ) {
      throw new Error('Cross-chain minimum priority fee must be positive')
    }
    const maxPriorityFeePerGas =
      minimumPriorityFeePerGas !== undefined &&
      minimumPriorityFeePerGas > feeData.maxPriorityFeePerGas
        ? minimumPriorityFeePerGas > feeData.maxFeePerGas
          ? feeData.maxFeePerGas
          : minimumPriorityFeePerGas
        : feeData.maxPriorityFeePerGas
    return {
      type: 2,
      maxFeePerGas: feeData.maxFeePerGas,
      maxPriorityFeePerGas
    }
  }
  if (feeData.gasPrice !== null) {
    return { type: 0, gasPrice: feeData.gasPrice }
  }
  throw new Error(
    `${runtime.displayName} RPC did not return usable gas pricing`
  )
}

function bumpReplacementFee(value: bigint): bigint {
  if (value <= 0n) return 1n
  const bumped =
    (value * CANCEL_FEE_BUMP_NUMERATOR + CANCEL_FEE_BUMP_DENOMINATOR - 1n) /
    CANCEL_FEE_BUMP_DENOMINATOR
  return bumped > value ? bumped : value + 1n
}

/**
 * Produces >=20%-bumped replacement fee fields so a pre-signed same-nonce
 * cancellation can replace a pending transaction in standard EVM mempools.
 */
export function crossChainEvmReplacementFeeFields(
  fees: TransactionRequest
): TransactionRequest {
  if (
    fees.type === 2 &&
    fees.maxFeePerGas != null &&
    fees.maxPriorityFeePerGas != null
  ) {
    const maxFeePerGas = bumpReplacementFee(BigInt(fees.maxFeePerGas))
    const bumpedPriority = bumpReplacementFee(BigInt(fees.maxPriorityFeePerGas))
    return {
      type: 2,
      maxFeePerGas,
      maxPriorityFeePerGas:
        bumpedPriority > maxFeePerGas ? maxFeePerGas : bumpedPriority
    }
  }
  if (fees.gasPrice != null) {
    return {
      type: 0,
      gasPrice: bumpReplacementFee(BigInt(fees.gasPrice))
    }
  }
  throw new Error('Cross-chain replacement fee fields are missing gas pricing')
}

function transactionIntent(input: TransactionRequest): {
  readonly to: string
  readonly data: string
  readonly value: bigint
} {
  if (!input.to) throw new Error('Cross-chain source transaction has no target')
  const data = String(input.data ?? '0x')
  if (!/^0x(?:[a-fA-F0-9]{2})*$/u.test(data)) {
    throw new Error('Cross-chain source transaction has invalid calldata')
  }
  return {
    to: getAddress(String(input.to)),
    data,
    value: BigInt(input.value ?? 0)
  }
}

function assertSignedIntent(
  signed: Transaction,
  expected: {
    readonly chainId: number
    readonly owner: string
    readonly nonce: number
    readonly to: string
    readonly data: string
    readonly value: bigint
  }
): void {
  if (
    !signed.hash ||
    signed.chainId !== BigInt(expected.chainId) ||
    signed.from?.toLowerCase() !== expected.owner.toLowerCase() ||
    signed.nonce !== expected.nonce ||
    signed.to?.toLowerCase() !== expected.to.toLowerCase() ||
    signed.data.toLowerCase() !== expected.data.toLowerCase() ||
    signed.value !== expected.value
  ) {
    throw new Error('Signed cross-chain transaction does not match its intent')
  }
}

export interface EvmCrossChainTokenBalanceCheck {
  readonly tokenAddress: string
  readonly requiredAmount: bigint
  readonly tokenSymbol?: string
}

export async function signEvmCrossChainBatch(input: {
  readonly runtime: DirectEvmSwapRuntime
  readonly publicProvider: JsonRpcProvider
  readonly privateProvider: JsonRpcProvider
  readonly signer: Wallet
  readonly authorizations: readonly EvmAuthorizationIntent[]
  readonly sourceTransaction: TransactionRequest
  readonly sourceExpiresAt?: string
  /**
   * Optional inclusion floor for a short-lived EIP-1559 source call. It is
   * clamped to maxFeePerGas and ignored for legacy envelopes.
   */
  readonly minimumPriorityFeePerGas?: bigint
  /**
   * A quote-time estimate validated by the protocol adapter. This is required
   * for ERC-20 routes whose source call cannot be estimated until the exact
   * approval transaction ahead of it has confirmed.
   */
  readonly sourceGasLimit?: bigint
  /**
   * Optional explicit ERC-20 source balance check so signing/approvals fail
   * closed before touching nonce or approval state when balance is insufficient.
   */
  readonly tokenBalanceCheck?: EvmCrossChainTokenBalanceCheck
  /**
   * Optional reviewed maximum total gas fee (in wei, excluding protocol value)
   * covering authorizations + source transaction execution.
   */
  readonly reviewedMaxGasFeeAtomic?: bigint
}): Promise<SignedEvmCrossChainBatch> {
  const owner = getAddress(input.signer.address)
  const sourceIntent = transactionIntent(input.sourceTransaction)
  if (
    input.sourceTransaction.chainId != null &&
    BigInt(input.sourceTransaction.chainId) !== BigInt(input.runtime.chainId)
  ) {
    throw new Error('Cross-chain source transaction names the wrong chain')
  }
  const exactApproval = [...input.authorizations]
    .reverse()
    .find((authorization) => authorization.kind === 'approval')
  const effectiveTokenCheck =
    input.tokenBalanceCheck ??
    (exactApproval && typeof input.publicProvider.call === 'function'
      ? {
          tokenAddress: exactApproval.tokenAddress,
          requiredAmount: exactApproval.amount
        }
      : undefined)
  if (effectiveTokenCheck) {
    if (effectiveTokenCheck.requiredAmount <= 0n) {
      throw new Error('Cross-chain source token amount must be positive')
    }
    const tokenBalance = await readErc20Balance(
      input.publicProvider,
      effectiveTokenCheck.tokenAddress,
      owner
    )
    if (tokenBalance < effectiveTokenCheck.requiredAmount) {
      throw new Error(
        `Insufficient ${effectiveTokenCheck.tokenSymbol ?? 'token'} balance for the cross-chain route`
      )
    }
  }
  const [baseNonce, currentFeeData, estimatedSourceGas] = await Promise.all([
    input.runtime.getPendingNonce(input.privateProvider, owner),
    input.publicProvider.getFeeData(),
    input.sourceGasLimit !== undefined
      ? Promise.resolve(input.sourceGasLimit)
      : input.publicProvider.estimateGas({
          from: owner,
          ...sourceIntent
        })
  ])
  if (estimatedSourceGas <= 0n) {
    throw new Error('Cross-chain source gas limit must be positive')
  }
  const fees = feeFields(
    input.runtime,
    currentFeeData,
    input.minimumPriorityFeePerGas
  )
  const sourceGasLimit = crossChainEvmGasLimitWithMargin(estimatedSourceGas)
  const maximumFeeValue =
    'maxFeePerGas' in fees ? fees.maxFeePerGas : fees.gasPrice
  if (maximumFeeValue == null) {
    throw new Error(
      `${input.runtime.displayName} RPC omitted its maximum gas fee`
    )
  }
  const maximumFeePerGas = BigInt(maximumFeeValue)
  const normalGasLimit =
    sourceGasLimit +
    input.authorizations.reduce(
      (total, authorization) =>
        total + crossChainEvmGasLimitWithMargin(authorization.gasLimit),
      0n
    )
  if (input.reviewedMaxGasFeeAtomic !== undefined) {
    if (
      input.reviewedMaxGasFeeAtomic <= 0n ||
      normalGasLimit * maximumFeePerGas > input.reviewedMaxGasFeeAtomic
    ) {
      throw new Error(
        'The cross-chain transaction exceeds the reviewed maximum gas fee limit'
      )
    }
  }
  const cancelFees = exactApproval
    ? crossChainEvmReplacementFeeFields(fees)
    : undefined
  const cancelMaximumFeePerGas = cancelFees
    ? BigInt(
        'maxFeePerGas' in cancelFees && cancelFees.maxFeePerGas != null
          ? cancelFees.maxFeePerGas
          : cancelFees.gasPrice!
      )
    : 0n
  const requiredBalance =
    sourceIntent.value +
    crossChainEvmMaximumRequiredGasLimit(
      estimatedSourceGas,
      input.authorizations
    ) *
      maximumFeePerGas +
    (exactApproval ? NONCE_CANCEL_GAS_LIMIT * cancelMaximumFeePerGas : 0n)
  const availableBalance = await input.publicProvider.getBalance(owner)
  if (availableBalance < requiredBalance) {
    throw new Error(
      `Insufficient ${input.runtime.nativeSymbol} for the source amount, maximum gas, and conditional approval cleanup`
    )
  }

  const authorizationTransactions: CrossChainAuthorizationTransaction[] = []
  for (const [index, authorization] of input.authorizations.entries()) {
    const nonce = baseNonce + index
    const data = CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData('approve', [
      authorization.spender,
      authorization.amount
    ])
    const to = getAddress(authorization.tokenAddress)
    const rawTransaction = await input.signer.signTransaction({
      chainId: input.runtime.chainId,
      nonce,
      to,
      data,
      value: 0n,
      gasLimit: crossChainEvmGasLimitWithMargin(authorization.gasLimit),
      ...fees
    })
    const signed = Transaction.from(rawTransaction)
    assertSignedIntent(signed, {
      chainId: input.runtime.chainId,
      owner,
      nonce,
      to,
      data,
      value: 0n
    })
    authorizationTransactions.push({
      kind: authorization.kind,
      tokenAddress: to,
      spender: getAddress(authorization.spender),
      amountAtomic: authorization.amount.toString(),
      txHash: signed.hash!,
      rawTransaction,
      nonce,
      status: 'signed'
    })
  }

  const sourceNonce = baseNonce + authorizationTransactions.length
  const sourceRawTransaction = await input.signer.signTransaction({
    chainId: input.runtime.chainId,
    nonce: sourceNonce,
    ...sourceIntent,
    gasLimit: sourceGasLimit,
    ...fees
  })
  const source = Transaction.from(sourceRawTransaction)
  assertSignedIntent(source, {
    chainId: input.runtime.chainId,
    owner,
    nonce: sourceNonce,
    ...sourceIntent
  })
  const approvalCleanupTransactions: CrossChainApprovalCleanupTransaction[] = []
  if (exactApproval && cancelFees) {
    const cancelRawTransaction = await input.signer.signTransaction({
      chainId: input.runtime.chainId,
      nonce: sourceNonce,
      to: owner,
      data: '0x',
      value: 0n,
      gasLimit: NONCE_CANCEL_GAS_LIMIT,
      ...cancelFees
    })
    const cancel = Transaction.from(cancelRawTransaction)
    assertSignedIntent(cancel, {
      chainId: input.runtime.chainId,
      owner,
      nonce: sourceNonce,
      to: owner,
      data: '0x',
      value: 0n
    })
    const revokeData = CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData(
      'approve',
      [exactApproval.spender, 0n]
    )
    const revokeRawTransaction = await input.signer.signTransaction({
      chainId: input.runtime.chainId,
      nonce: sourceNonce + 1,
      to: exactApproval.tokenAddress,
      data: revokeData,
      value: 0n,
      gasLimit: crossChainEvmGasLimitWithMargin(RESET_APPROVAL_GAS_FALLBACK),
      ...fees
    })
    const revoke = Transaction.from(revokeRawTransaction)
    assertSignedIntent(revoke, {
      chainId: input.runtime.chainId,
      owner,
      nonce: sourceNonce + 1,
      to: getAddress(exactApproval.tokenAddress),
      data: revokeData,
      value: 0n
    })
    approvalCleanupTransactions.push(
      {
        kind: 'nonce-cancel',
        txHash: cancel.hash!,
        rawTransaction: cancelRawTransaction,
        nonce: sourceNonce,
        status: 'signed'
      },
      {
        kind: 'approval-revoke',
        tokenAddress: getAddress(exactApproval.tokenAddress),
        spender: getAddress(exactApproval.spender),
        txHash: revoke.hash!,
        rawTransaction: revokeRawTransaction,
        nonce: sourceNonce + 1,
        status: 'signed'
      }
    )
  }
  return {
    authorizationTransactions,
    approvalCleanupTransactions,
    sourceTransaction: {
      format: 'evm-raw-hex',
      txHash: source.hash!,
      rawTransaction: sourceRawTransaction,
      nonce: sourceNonce,
      ...(input.sourceExpiresAt ? { expiresAt: input.sourceExpiresAt } : {})
    },
    source
  }
}

export function assertPersistedEvmCrossChainBatch(
  operation: UnifiedCrossChainSwapOperation,
  runtime: DirectEvmSwapRuntime,
  validateSource: (transaction: Transaction) => void
): void {
  if (
    operation.sourceNetworkId !== runtime.networkId ||
    operation.sourceTransaction.format !== 'evm-raw-hex'
  ) {
    throw new Error('Persisted cross-chain operation has the wrong EVM runtime')
  }
  const source = Transaction.from(operation.sourceTransaction.rawTransaction)
  if (
    !source.hash ||
    source.hash.toLowerCase() !==
      operation.sourceTransaction.txHash.toLowerCase() ||
    source.from?.toLowerCase() !== operation.sourceAddress.toLowerCase() ||
    source.chainId !== BigInt(runtime.chainId) ||
    source.nonce !== operation.sourceTransaction.nonce
  ) {
    throw new Error('Persisted cross-chain source transaction is invalid')
  }
  for (const [
    index,
    authorization
  ] of operation.authorizationTransactions.entries()) {
    const signed = Transaction.from(authorization.rawTransaction)
    const expectedData = CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData(
      'approve',
      [authorization.spender, BigInt(authorization.amountAtomic)]
    )
    assertSignedIntent(signed, {
      chainId: runtime.chainId,
      owner: operation.sourceAddress,
      nonce: authorization.nonce,
      to: getAddress(authorization.tokenAddress),
      data: expectedData,
      value: 0n
    })
    if (
      signed.hash!.toLowerCase() !== authorization.txHash.toLowerCase() ||
      authorization.nonce !==
        operation.sourceTransaction.nonce! -
          operation.authorizationTransactions.length +
          index
    ) {
      throw new Error('Persisted cross-chain authorization batch is invalid')
    }
  }
  const cleanup = operation.approvalCleanupTransactions ?? []
  if (cleanup.length > 0) {
    if (
      cleanup.length !== 2 ||
      operation.authorizationTransactions.length === 0
    ) {
      throw new Error('Persisted cross-chain approval cleanup is invalid')
    }
    const cancel = Transaction.from(cleanup[0].rawTransaction)
    assertSignedIntent(cancel, {
      chainId: runtime.chainId,
      owner: operation.sourceAddress,
      nonce: operation.sourceTransaction.nonce!,
      to: getAddress(operation.sourceAddress),
      data: '0x',
      value: 0n
    })
    const authorization = operation.authorizationTransactions[0]
    const revokeData = CROSS_CHAIN_ERC20_INTERFACE.encodeFunctionData(
      'approve',
      [authorization.spender, 0n]
    )
    const revoke = Transaction.from(cleanup[1].rawTransaction)
    assertSignedIntent(revoke, {
      chainId: runtime.chainId,
      owner: operation.sourceAddress,
      nonce: operation.sourceTransaction.nonce! + 1,
      to: getAddress(authorization.tokenAddress),
      data: revokeData,
      value: 0n
    })
    if (
      cleanup[0].kind !== 'nonce-cancel' ||
      cleanup[0].nonce !== operation.sourceTransaction.nonce ||
      cancel.hash?.toLowerCase() !== cleanup[0].txHash.toLowerCase() ||
      cleanup[1].kind !== 'approval-revoke' ||
      cleanup[1].nonce !== operation.sourceTransaction.nonce! + 1 ||
      cleanup[1].tokenAddress?.toLowerCase() !==
        authorization.tokenAddress.toLowerCase() ||
      cleanup[1].spender?.toLowerCase() !==
        authorization.spender.toLowerCase() ||
      revoke.hash?.toLowerCase() !== cleanup[1].txHash.toLowerCase()
    ) {
      throw new Error('Persisted cross-chain approval cleanup is invalid')
    }
  }
  validateSource(source)
}

async function receiptFor(
  publicProvider: JsonRpcProvider,
  privateProvider: JsonRpcProvider,
  hash: string
): Promise<TransactionReceipt | null> {
  return (
    (await privateProvider.getTransactionReceipt(hash).catch(() => null)) ??
    (await publicProvider.getTransactionReceipt(hash).catch(() => null))
  )
}

async function waitForReceipt(
  publicProvider: JsonRpcProvider,
  privateProvider: JsonRpcProvider,
  hash: string
): Promise<TransactionReceipt | null> {
  let receipt: TransactionReceipt | null = null
  try {
    receipt = await privateProvider.waitForTransaction(
      hash,
      1,
      CONFIRMATION_TIMEOUT_MS
    )
  } catch {
    receipt = await receiptFor(publicProvider, privateProvider, hash)
  }
  return receipt
}

function assertReceipt(receipt: TransactionReceipt, hash: string): void {
  if (receipt.hash.toLowerCase() !== hash.toLowerCase()) {
    throw new Error('EVM RPC returned a receipt for the wrong transaction')
  }
}

function sourceTransactionExpired(
  operation: UnifiedCrossChainSwapOperation
): boolean {
  const expiresAt = operation.sourceTransaction.expiresAt
  if (!expiresAt) return false
  const deadline = Date.parse(expiresAt)
  if (!Number.isFinite(deadline)) {
    throw new Error('Persisted cross-chain source expiry is invalid')
  }
  return deadline <= Date.now()
}

async function transactionKnownPublicly(
  provider: JsonRpcProvider,
  hash: string
): Promise<boolean> {
  return Boolean(await provider.getTransaction(hash))
}

async function persistExpiredSourceWaiting(
  operation: UnifiedCrossChainSwapOperation,
  persist: (operation: UnifiedCrossChainSwapOperation) => Promise<void>,
  statusMessage: string
): Promise<UnifiedCrossChainSwapOperation> {
  const waiting: UnifiedCrossChainSwapOperation = {
    ...operation,
    statusMessage,
    updatedAt: new Date().toISOString()
  }
  await persist(waiting)
  return waiting
}

async function failUnexecutedSource(
  operation: UnifiedCrossChainSwapOperation,
  persist: (operation: UnifiedCrossChainSwapOperation) => Promise<void>,
  statusMessage: string
): Promise<UnifiedCrossChainSwapOperation> {
  const now = new Date().toISOString()
  const failed: UnifiedCrossChainSwapOperation = {
    ...operation,
    status: 'failed',
    statusMessage,
    updatedAt: now,
    completedAt: now
  }
  await persist(failed)
  return failed
}

async function reconcileExpiredSource(input: {
  readonly operation: UnifiedCrossChainSwapOperation
  readonly runtime: DirectEvmSwapRuntime
  readonly publicProvider: JsonRpcProvider
  readonly privateProvider: JsonRpcProvider
  readonly persist: (operation: UnifiedCrossChainSwapOperation) => Promise<void>
}): Promise<UnifiedCrossChainSwapOperation> {
  const source = Transaction.from(
    input.operation.sourceTransaction.rawTransaction
  )
  const [initialPrivateKnown, initiallyPublicKnown] = await Promise.all([
    input.runtime.isTransactionKnown(input.privateProvider, source),
    transactionKnownPublicly(
      input.publicProvider,
      input.operation.sourceTransaction.txHash
    )
  ])
  let privateKnown = initialPrivateKnown
  let publicKnown = initiallyPublicKnown

  if (privateKnown && input.runtime.cancelRelayTransaction) {
    await input.runtime.cancelRelayTransaction(
      input.privateProvider,
      input.operation.sourceTransaction.txHash
    )
    privateKnown = false
    const receiptAfterCancellation = await receiptFor(
      input.publicProvider,
      input.privateProvider,
      input.operation.sourceTransaction.txHash
    )
    if (receiptAfterCancellation) {
      return reconcileExistingSourceReceipt({
        operation: input.operation,
        receipt: receiptAfterCancellation,
        runtime: input.runtime,
        publicProvider: input.publicProvider,
        privateProvider: input.privateProvider,
        persist: input.persist
      })
    }
    publicKnown =
      publicKnown ||
      (await transactionKnownPublicly(
        input.publicProvider,
        input.operation.sourceTransaction.txHash
      ))
  }

  if (publicKnown || privateKnown) {
    return persistExpiredSourceWaiting(
      input.operation,
      input.persist,
      'The source transaction expired and remains pending; ARX will not rebroadcast it'
    )
  }
  const confirmedApproval = input.operation.authorizationTransactions.some(
    (authorization) =>
      authorization.kind === 'approval' && authorization.status === 'confirmed'
  )
  if (confirmedApproval) {
    return reconcileApprovalCleanup({
      operation: input.operation,
      runtime: input.runtime,
      publicProvider: input.publicProvider,
      privateProvider: input.privateProvider,
      includeNonceCancel: true,
      persist: input.persist
    })
  }
  return failUnexecutedSource(
    input.operation,
    input.persist,
    input.operation.authorizationTransactions.length === 0
      ? 'The source transaction expired without confirmation; no swap was executed'
      : 'The source route expired before its token authorization confirmed; no swap was executed'
  )
}

async function reconcileApprovalCleanup(input: {
  readonly operation: UnifiedCrossChainSwapOperation
  readonly runtime: DirectEvmSwapRuntime
  readonly publicProvider: JsonRpcProvider
  readonly privateProvider: JsonRpcProvider
  readonly includeNonceCancel: boolean
  readonly persist: (operation: UnifiedCrossChainSwapOperation) => Promise<void>
}): Promise<UnifiedCrossChainSwapOperation> {
  let operation = input.operation
  if (operation.authorizationTransactions.length === 0) {
    return failUnexecutedSource(
      operation,
      input.persist,
      operation.sourceBlockNumber === undefined
        ? 'The source transaction expired without confirmation; no swap was executed'
        : 'The cross-chain source transaction reverted; no swap was executed'
    )
  }
  const cleanup = operation.approvalCleanupTransactions ?? []
  const required = cleanup.filter(
    (transaction) =>
      input.includeNonceCancel || transaction.kind === 'approval-revoke'
  )
  if (
    required.length === 0 ||
    !required.some((transaction) => transaction.kind === 'approval-revoke')
  ) {
    const failed: UnifiedCrossChainSwapOperation = {
      ...operation,
      status: 'failed',
      statusMessage:
        'The source route failed after approval; no pre-signed allowance cleanup is available',
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    }
    await input.persist(failed)
    return failed
  }
  for (const selected of required) {
    const index = cleanup.findIndex(
      (transaction) => transaction.txHash === selected.txHash
    )
    let transaction = operation.approvalCleanupTransactions![index]
    if (transaction.status === 'failed') {
      throw new Error('The pre-signed approval cleanup reverted')
    }
    let receipt = await receiptFor(
      input.publicProvider,
      input.privateProvider,
      transaction.txHash
    )
    if (!receipt) {
      const signed = Transaction.from(transaction.rawTransaction)
      const known =
        transaction.status === 'submitted' &&
        (await input.runtime.isTransactionKnown(input.privateProvider, signed))
      if (!known) {
        const accepted = await input.runtime.submitRawTransaction(
          input.privateProvider,
          transaction.rawTransaction
        )
        if (accepted.toLowerCase() !== transaction.txHash.toLowerCase()) {
          throw new Error('EVM relay returned the wrong approval-cleanup hash')
        }
      }
      transaction = { ...transaction, status: 'submitted' }
      const updated = [...operation.approvalCleanupTransactions!]
      updated[index] = transaction
      operation = {
        ...operation,
        approvalCleanupTransactions: updated,
        statusMessage:
          transaction.kind === 'nonce-cancel'
            ? 'Expired source nonce is being cancelled before allowance cleanup'
            : 'Unused exact token approval is being revoked',
        updatedAt: new Date().toISOString()
      }
      await input.persist(operation)
      receipt = await waitForReceipt(
        input.publicProvider,
        input.privateProvider,
        transaction.txHash
      )
    }
    if (!receipt) {
      throw new Error(
        `${input.runtime.displayName} approval cleanup ${transaction.txHash} is pending; ARX retained the signed bytes for recovery`
      )
    }
    assertReceipt(receipt, transaction.txHash)
    const status = receipt.status === 1 ? 'confirmed' : 'failed'
    const updated = [...operation.approvalCleanupTransactions!]
    updated[index] = {
      ...transaction,
      status,
      blockNumber: receipt.blockNumber
    }
    operation = {
      ...operation,
      approvalCleanupTransactions: updated,
      statusMessage:
        status === 'failed'
          ? 'The pre-signed approval cleanup reverted; inspect the token allowance'
          : operation.statusMessage,
      updatedAt: new Date().toISOString()
    }
    await input.persist(operation)
    if (status === 'failed') {
      const failed = { ...operation, status: 'failed' as const }
      await input.persist(failed)
      throw new Error('The pre-signed approval cleanup reverted')
    }
  }
  const failed: UnifiedCrossChainSwapOperation = {
    ...operation,
    status: 'failed',
    statusMessage:
      'Source route was not executed; its exact token approval was revoked',
    updatedAt: new Date().toISOString(),
    completedAt: new Date().toISOString()
  }
  await input.persist(failed)
  return failed
}

async function reconcileExistingSourceReceipt(input: {
  readonly operation: UnifiedCrossChainSwapOperation
  readonly receipt: TransactionReceipt
  readonly runtime: DirectEvmSwapRuntime
  readonly publicProvider: JsonRpcProvider
  readonly privateProvider: JsonRpcProvider
  readonly persist: (operation: UnifiedCrossChainSwapOperation) => Promise<void>
}): Promise<UnifiedCrossChainSwapOperation> {
  assertReceipt(input.receipt, input.operation.sourceTransaction.txHash)
  if (input.receipt.status !== 1) {
    const reverted: UnifiedCrossChainSwapOperation = {
      ...input.operation,
      status: 'source-signed',
      sourceBlockNumber: input.receipt.blockNumber,
      statusMessage:
        'The cross-chain source transaction reverted; revoking its unused exact approval',
      updatedAt: new Date().toISOString()
    }
    await input.persist(reverted)
    return reconcileApprovalCleanup({
      operation: reverted,
      runtime: input.runtime,
      publicProvider: input.publicProvider,
      privateProvider: input.privateProvider,
      includeNonceCancel: false,
      persist: input.persist
    })
  }
  const confirmed: UnifiedCrossChainSwapOperation = {
    ...input.operation,
    status: 'source-confirmed',
    sourceBlockNumber: input.receipt.blockNumber,
    updatedAt: new Date().toISOString()
  }
  await input.persist(confirmed)
  return confirmed
}

export async function submitSignedEvmCrossChainOperation(input: {
  readonly operation: UnifiedCrossChainSwapOperation
  readonly runtime: DirectEvmSwapRuntime
  readonly publicProvider: JsonRpcProvider
  readonly privateProvider: JsonRpcProvider
  readonly persist: (operation: UnifiedCrossChainSwapOperation) => Promise<void>
  readonly validateSource: (transaction: Transaction) => void
}): Promise<UnifiedCrossChainSwapOperation> {
  let operation = input.operation
  assertPersistedEvmCrossChainBatch(
    operation,
    input.runtime,
    input.validateSource
  )
  const initialSourceReceipt = await receiptFor(
    input.publicProvider,
    input.privateProvider,
    operation.sourceTransaction.txHash
  )
  if (initialSourceReceipt) {
    return reconcileExistingSourceReceipt({
      operation,
      receipt: initialSourceReceipt,
      runtime: input.runtime,
      publicProvider: input.publicProvider,
      privateProvider: input.privateProvider,
      persist: input.persist
    })
  }
  if (
    operation.status === 'source-signed' &&
    sourceTransactionExpired(operation) &&
    operation.authorizationTransactions.every(
      (authorization) => authorization.status === 'signed'
    )
  ) {
    return reconcileExpiredSource({
      operation,
      runtime: input.runtime,
      publicProvider: input.publicProvider,
      privateProvider: input.privateProvider,
      persist: input.persist
    })
  }
  for (
    let index = 0;
    index < operation.authorizationTransactions.length;
    index += 1
  ) {
    let authorization = operation.authorizationTransactions[index]
    if (authorization.status === 'failed') {
      throw new Error('A persisted cross-chain authorization failed')
    }
    let receipt = await receiptFor(
      input.publicProvider,
      input.privateProvider,
      authorization.txHash
    )
    if (!receipt) {
      if (authorization.status === 'signed') {
        const accepted = await input.runtime.submitRawTransaction(
          input.privateProvider,
          authorization.rawTransaction
        )
        if (accepted.toLowerCase() !== authorization.txHash.toLowerCase()) {
          throw new Error('EVM relay returned the wrong authorization hash')
        }
        authorization = { ...authorization, status: 'submitted' }
        const updated = [...operation.authorizationTransactions]
        updated[index] = authorization
        operation = {
          ...operation,
          authorizationTransactions: updated,
          updatedAt: new Date().toISOString()
        }
        await input.persist(operation)
      }
      receipt = await waitForReceipt(
        input.publicProvider,
        input.privateProvider,
        authorization.txHash
      )
    }
    if (!receipt) {
      throw new Error(
        `${input.runtime.displayName} authorization ${authorization.txHash} is pending; ARX retained the signed batch for recovery`
      )
    }
    assertReceipt(receipt, authorization.txHash)
    const status = receipt.status === 1 ? 'confirmed' : 'failed'
    const updated = [...operation.authorizationTransactions]
    updated[index] = {
      ...authorization,
      status,
      blockNumber: receipt.blockNumber
    }
    operation = {
      ...operation,
      authorizationTransactions: updated,
      ...(status === 'failed'
        ? {
            status: 'failed' as const,
            statusMessage: 'The source-token authorization reverted'
          }
        : {}),
      updatedAt: new Date().toISOString()
    }
    await input.persist(operation)
    if (status === 'failed') {
      throw new Error('The source-token authorization reverted')
    }
  }

  const existingReceipt = await receiptFor(
    input.publicProvider,
    input.privateProvider,
    operation.sourceTransaction.txHash
  )
  if (existingReceipt) {
    return reconcileExistingSourceReceipt({
      operation,
      receipt: existingReceipt,
      runtime: input.runtime,
      publicProvider: input.publicProvider,
      privateProvider: input.privateProvider,
      persist: input.persist
    })
  }
  if (
    (operation.status === 'source-signed' ||
      operation.status === 'source-submitted') &&
    sourceTransactionExpired(operation)
  ) {
    return reconcileExpiredSource({
      operation,
      runtime: input.runtime,
      publicProvider: input.publicProvider,
      privateProvider: input.privateProvider,
      persist: input.persist
    })
  }
  if (operation.status === 'source-signed') {
    const accepted = await input.runtime.submitRawTransaction(
      input.privateProvider,
      operation.sourceTransaction.rawTransaction
    )
    if (
      accepted.toLowerCase() !==
      operation.sourceTransaction.txHash.toLowerCase()
    ) {
      throw new Error('EVM relay returned the wrong cross-chain source hash')
    }
    operation = {
      ...operation,
      status: 'source-submitted',
      statusMessage: `Source transaction submitted to ${input.runtime.displayName}`,
      updatedAt: new Date().toISOString()
    }
    await input.persist(operation)
  } else if (operation.status === 'source-submitted') {
    const source = Transaction.from(operation.sourceTransaction.rawTransaction)
    if (
      !(await input.runtime.isTransactionKnown(input.privateProvider, source))
    ) {
      const accepted = await input.runtime.submitRawTransaction(
        input.privateProvider,
        operation.sourceTransaction.rawTransaction
      )
      if (
        accepted.toLowerCase() !==
        operation.sourceTransaction.txHash.toLowerCase()
      ) {
        throw new Error('EVM relay returned the wrong recovered source hash')
      }
    }
  }
  return operation
}
