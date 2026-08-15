import { createHash } from 'node:crypto'

import {
  getAddress,
  Interface,
  ZeroAddress,
  type Transaction,
  type TransactionRequest
} from 'ethers'

import type { ThorchainAsset } from './thorchainConfig'

export const THORCHAIN_ROUTER_INTERFACE = new Interface([
  'function depositWithExpiry(address vault,address asset,uint256 amount,string memo,uint256 expiration) payable',
  'event TransferOut(address indexed vault,address indexed to,address asset,uint256 amount,string memo)'
])

export interface ThorchainEvmIntent {
  readonly sourceAsset: ThorchainAsset & { readonly sourceKind: 'evm' }
  readonly sourceAddress: string
  readonly inboundAddress: string
  readonly router: string
  readonly amountInAtomic: bigint
  readonly memo: string
  readonly expirySeconds: number
  readonly chainId: number
}

export function buildThorchainEvmTransaction(
  intent: ThorchainEvmIntent
): TransactionRequest {
  if (intent.amountInAtomic <= 0n) {
    throw new Error('THORChain EVM amount must be positive')
  }
  if (!Number.isSafeInteger(intent.expirySeconds) || intent.expirySeconds <= 0) {
    throw new Error('THORChain EVM expiry is invalid')
  }
  return {
    from: getAddress(intent.sourceAddress),
    to: getAddress(intent.router),
    data: THORCHAIN_ROUTER_INTERFACE.encodeFunctionData('depositWithExpiry', [
      getAddress(intent.inboundAddress),
      intent.sourceAsset.native
        ? ZeroAddress
        : getAddress(intent.sourceAsset.tokenAddress!),
      intent.amountInAtomic,
      intent.memo,
      intent.expirySeconds
    ]),
    value: intent.sourceAsset.native ? intent.amountInAtomic : 0n,
    chainId: intent.chainId
  }
}

export function validateThorchainEvmTransaction(input: {
  readonly intent: ThorchainEvmIntent
  readonly transaction: TransactionRequest | Transaction
}): void {
  const { intent, transaction } = input
  if (
    getAddress(String(transaction.from)) !== getAddress(intent.sourceAddress) ||
    getAddress(String(transaction.to)) !== getAddress(intent.router) ||
    (transaction.chainId !== undefined &&
      transaction.chainId !== null &&
      BigInt(transaction.chainId) !== BigInt(intent.chainId)) ||
    BigInt(transaction.value ?? 0) !==
      (intent.sourceAsset.native ? intent.amountInAtomic : 0n)
  ) {
    throw new Error('THORChain EVM transaction changed its envelope')
  }
  const parsed = THORCHAIN_ROUTER_INTERFACE.parseTransaction({
    data: String(transaction.data ?? '0x'),
    value: transaction.value ?? 0
  })
  if (
    !parsed ||
    parsed.name !== 'depositWithExpiry' ||
    getAddress(String(parsed.args.vault)) !== getAddress(intent.inboundAddress) ||
    getAddress(String(parsed.args.asset)) !==
      (intent.sourceAsset.native
        ? ZeroAddress
        : getAddress(intent.sourceAsset.tokenAddress!)) ||
    BigInt(parsed.args.amount) !== intent.amountInAtomic ||
    String(parsed.args.memo) !== intent.memo ||
    Number(parsed.args.expiration) !== intent.expirySeconds
  ) {
    throw new Error('THORChain depositWithExpiry calldata changed after review')
  }
}

export function calculateThorchainEvmCommitment(input: {
  readonly intent: ThorchainEvmIntent
  readonly transaction: TransactionRequest | Transaction
  readonly destinationOptionId: string
  readonly destinationAddress: string
  readonly amountOutMinimumThorAtomic: bigint
}): string {
  validateThorchainEvmTransaction({
    intent: input.intent,
    transaction: input.transaction
  })
  return `0x${createHash('sha256')
    .update(
      JSON.stringify({
        sourceOptionId: input.intent.sourceAsset.optionId,
        destinationOptionId: input.destinationOptionId,
        sourceAddress: getAddress(input.intent.sourceAddress),
        destinationAddress: input.destinationAddress,
        inboundAddress: getAddress(input.intent.inboundAddress),
        router: getAddress(input.intent.router),
        amountInAtomic: input.intent.amountInAtomic.toString(),
        amountOutMinimumThorAtomic:
          input.amountOutMinimumThorAtomic.toString(),
        memo: input.intent.memo,
        expirySeconds: input.intent.expirySeconds,
        chainId: input.intent.chainId,
        to: getAddress(String(input.transaction.to)),
        data: String(input.transaction.data),
        value: BigInt(input.transaction.value ?? 0).toString()
      })
    )
    .digest('hex')}`
}
