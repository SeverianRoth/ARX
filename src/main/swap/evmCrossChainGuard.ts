import type { JsonRpcProvider, Transaction } from 'ethers'

import type {
  SwapQuote,
  UnifiedCrossChainSwapOperation
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { withEvmProvider } from '../wallet/evmRpc'
import type { EvmTransactionCoordinator } from '../wallet/evmTransactionCoordinator'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  submitSignedEvmCrossChainOperation,
  type EvmCrossChainTokenBalanceCheck
} from './crossChainEvmTransactions'
import type { DirectEvmSwapRuntime } from './ethereumSwapService'

const REVIEWED_GAS_MARGIN_NUMERATOR = 125n
const REVIEWED_FEE_HEADROOM_NUMERATOR = 150n
const REVIEWED_CAP_DENOMINATOR = 10_000n

/**
 * Serializes an EVM cross-chain execution or recovery phase against all other
 * wallet sends, direct swaps, and bridge operations for the same account and
 * network, while binding both public and private RPC providers.
 */
export async function runEvmCrossChainExclusiveWithProviders<T>(input: {
  readonly evmTransactions: EvmTransactionCoordinator
  readonly runtime: DirectEvmSwapRuntime
  readonly transport: NetworkTransport
  readonly owner: string
  readonly shouldRetry: () => boolean
  readonly operation: (
    publicProvider: JsonRpcProvider,
    privateProvider: JsonRpcProvider
  ) => Promise<T>
}): Promise<T> {
  return input.evmTransactions.runExclusive(
    input.runtime.networkId,
    input.owner,
    () =>
      withEvmProvider(
        input.runtime.network,
        input.transport,
        (publicProvider) =>
          input.runtime.withPrivateProvider(
            input.transport,
            (privateProvider) => input.operation(publicProvider, privateProvider),
            { shouldRetryOperation: input.shouldRetry }
          ),
        { shouldRetryOperation: input.shouldRetry }
      )
  )
}

/**
 * Computes the reviewed execution-time maximum total gas fee (wei, excluding
 * protocol native messaging/relay fees) from a reviewed cross-chain quote.
 * Accounts for the 1.25x execution gas-limit safety margin plus bounded
 * EIP-1559 base-fee movement between review and signing.
 */
export function reviewedCrossChainGasFeeCapAtomic(
  quote: SwapQuote
): bigint | undefined {
  let quotedGasWei: bigint | undefined
  if (quote.gas.totalFeeNative) {
    const totalWei = parseDecimalUnits(quote.gas.totalFeeNative, 18)
    const protocolWei = quote.gas.protocolFeeNative
      ? parseDecimalUnits(quote.gas.protocolFeeNative, 18)
      : 0n
    if (totalWei > protocolWei) {
      quotedGasWei = totalWei - protocolWei
    }
  } else if (quote.gas.networkFeeNative) {
    quotedGasWei = parseDecimalUnits(quote.gas.networkFeeNative, 18)
  } else if (quote.gas.swapFeeNative) {
    quotedGasWei = parseDecimalUnits(quote.gas.swapFeeNative, 18)
  }
  if (quotedGasWei === undefined || quotedGasWei <= 0n) return undefined
  return (
    (quotedGasWei *
      REVIEWED_GAS_MARGIN_NUMERATOR *
      REVIEWED_FEE_HEADROOM_NUMERATOR +
      REVIEWED_CAP_DENOMINATOR -
      1n) /
    REVIEWED_CAP_DENOMINATOR
  )
}

export function erc20SourceBalanceCheck(input: {
  readonly isNative: boolean
  readonly tokenAddress?: string
  readonly requiredAmount: bigint
  readonly tokenSymbol?: string
}): EvmCrossChainTokenBalanceCheck | undefined {
  if (input.isNative || !input.tokenAddress) return undefined
  return {
    tokenAddress: input.tokenAddress,
    requiredAmount: input.requiredAmount,
    ...(input.tokenSymbol ? { tokenSymbol: input.tokenSymbol } : {})
  }
}

/**
 * Reconciles the EVM source-chain phase of a persisted cross-chain operation
 * under the per-account EVM transaction coordinator lock. Re-reads the durable
 * operation inside the lock so background history polls that queued behind a
 * live execute() never overwrite or re-submit from a stale pre-lock snapshot.
 */
export async function recoverEvmCrossChainSourceOperation(input: {
  readonly evmTransactions: EvmTransactionCoordinator
  readonly store: PublicStateStore
  readonly runtime: DirectEvmSwapRuntime
  readonly transport: NetworkTransport
  readonly initial: UnifiedCrossChainSwapOperation
  readonly settlingMessage: string
  readonly revertedMessage?: string
  readonly checkSubmittedReceipt?: boolean
  readonly beforeSubmit?: (
    publicProvider: JsonRpcProvider,
    operation: UnifiedCrossChainSwapOperation
  ) => Promise<UnifiedCrossChainSwapOperation | void>
  readonly persist: (operation: UnifiedCrossChainSwapOperation) => Promise<void>
  readonly validateSource: (
    transaction: Transaction,
    operation: UnifiedCrossChainSwapOperation
  ) => void
}): Promise<UnifiedCrossChainSwapOperation> {
  return input.evmTransactions.runExclusive(
    input.runtime.networkId,
    input.initial.sourceAddress,
    async () => {
      let fresh =
        (await input.store.getCrossChainOperations(input.initial.profileId)).find(
          (candidate): candidate is UnifiedCrossChainSwapOperation =>
            candidate.version === 2 && candidate.id === input.initial.id
        ) ?? input.initial
      if (
        fresh.status === 'completed' ||
        fresh.status === 'refunded' ||
        fresh.status === 'failed' ||
        fresh.status === 'settling' ||
        fresh.status === 'refund-pending'
      ) {
        return fresh
      }
      return withEvmProvider(
        input.runtime.network,
        input.transport,
        (publicProvider) =>
          input.runtime.withPrivateProvider(
            input.transport,
            async (privateProvider) => {
              if (input.beforeSubmit) {
                const updated = await input.beforeSubmit(publicProvider, fresh)
                if (updated) fresh = updated
              }
              let current = await submitSignedEvmCrossChainOperation({
                operation: fresh,
                runtime: input.runtime,
                publicProvider,
                privateProvider,
                persist: input.persist,
                validateSource: (transaction) =>
                  input.validateSource(transaction, fresh)
              })
              if (
                input.checkSubmittedReceipt &&
                current.status === 'source-submitted'
              ) {
                const receipt = await publicProvider
                  .getTransactionReceipt(current.sourceTransaction.txHash)
                  .catch(() => null)
                if (receipt) {
                  const confirmed = receipt.status === 1
                  current = {
                    ...current,
                    status: confirmed ? 'settling' : 'failed',
                    sourceBlockNumber: receipt.blockNumber,
                    statusMessage: confirmed
                      ? input.settlingMessage
                      : (input.revertedMessage ??
                        'The cross-chain source transaction reverted'),
                    updatedAt: new Date().toISOString(),
                    ...(confirmed
                      ? {}
                      : { completedAt: new Date().toISOString() })
                  }
                  await input.persist(current)
                  return current
                }
              }
              if (current.status === 'source-confirmed') {
                current = {
                  ...current,
                  status: 'settling',
                  statusMessage: input.settlingMessage,
                  updatedAt: new Date().toISOString()
                }
                await input.persist(current)
              }
              return current
            },
            { shouldRetryOperation: () => false }
          ),
        { shouldRetryOperation: () => false }
      )
    }
  )
}
