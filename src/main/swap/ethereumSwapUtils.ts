import {
  concat,
  getAddress,
  hexlify,
  keccak256,
  toBeHex,
  toUtf8Bytes,
  type JsonRpcProvider
} from 'ethers'

import type { PinnedEthereumContract } from './ethereumSwapConfig'
import type { DirectEvmRouteCommitmentInput } from './ethereumSwapTypes'
import { isRetryableEvmProviderError } from '../wallet/evmRpc'

const DEFAULT_PINNED_CODE_RETRY_DELAYS_MS = Object.freeze([1_000, 3_000])

interface PinnedCodeRetryOptions {
  readonly blockTag: number
  readonly retryDelaysMs?: readonly number[]
  readonly wait?: (milliseconds: number) => Promise<void>
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('Swap concurrency must be a positive integer')
  }
  const results = new Array<R>(values.length)
  let cursor = 0

  async function worker(): Promise<void> {
    while (cursor < values.length) {
      const index = cursor
      cursor += 1
      results[index] = await mapper(values[index])
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(values.length, 1)) },
      () => worker()
    )
  )
  return results
}

export function encodeV3Path(
  addresses: readonly string[],
  fees: readonly number[]
): string {
  if (addresses.length < 2 || addresses.length !== fees.length + 1) {
    throw new Error('A V3 path needs one fee per pool')
  }
  const chunks: string[] = []
  addresses.forEach((address, index) => {
    chunks.push(getAddress(address))
    if (index < fees.length) {
      const fee = fees[index]
      if (!Number.isInteger(fee) || fee < 0 || fee > 0xffffff) {
        throw new Error('A V3 fee is outside uint24')
      }
      chunks.push(toBeHex(fee, 3))
    }
  })
  return hexlify(concat(chunks))
}

export function getV2ExactInputAmountOut(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeNumerator = 997n,
  feeDenominator = 1_000n
): bigint {
  if (
    amountIn <= 0n ||
    reserveIn <= 0n ||
    reserveOut <= 0n ||
    feeNumerator <= 0n ||
    feeDenominator <= 0n ||
    feeNumerator > feeDenominator
  ) {
    return 0n
  }
  const amountInWithFee = amountIn * feeNumerator
  return (
    (amountInWithFee * reserveOut) /
    (reserveIn * feeDenominator + amountInWithFee)
  )
}

export async function assertPinnedContractCode(
  provider: JsonRpcProvider,
  contract: PinnedEthereumContract,
  blockTag?: number
): Promise<void> {
  if (
    blockTag !== undefined &&
    (!Number.isSafeInteger(blockTag) || blockTag < 0)
  ) {
    throw new Error('Pinned-contract validation block is invalid')
  }
  const code =
    blockTag === undefined
      ? await provider.getCode(contract.address)
      : await provider.getCode(contract.address, blockTag)
  if (code === '0x') {
    throw new Error(`${contract.source} is not deployed at its pinned address`)
  }
  const hash = keccak256(code)
  if (
    contract.runtimeCodeHash &&
    hash.toLowerCase() !== contract.runtimeCodeHash.toLowerCase()
  ) {
    throw new Error(`${contract.source} bytecode does not match the pinned deployment`)
  }
}

export async function assertPinnedContractSet(
  provider: JsonRpcProvider,
  contracts: readonly PinnedEthereumContract[],
  blockTag?: number
): Promise<void> {
  const results = await Promise.allSettled(
    contracts.map((contract) =>
      assertPinnedContractCode(provider, contract, blockTag)
    )
  )
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected'
  )
  if (failure) throw failure.reason
}

async function assertPinnedContractSetSequentially(
  provider: JsonRpcProvider,
  contracts: readonly PinnedEthereumContract[],
  blockTag: number
): Promise<void> {
  for (const contract of contracts) {
    await assertPinnedContractCode(provider, contract, blockTag)
  }
}

/**
 * Repeats the complete pinned-bytecode comparison at the prepared quote's
 * explicit block when an approved proxied RPC reports a transient read failure
 * immediately before signing. The code is re-fetched on every attempt; only
 * the immutable, already reviewed block identifier is reused. Quote
 * construction deliberately does not use this helper: this is a bounded
 * execution-time recovery and never turns an absent or mismatched deployment
 * into a retryable condition.
 */
export async function assertPinnedContractSetWithTransientRetry(
  provider: JsonRpcProvider,
  contracts: readonly PinnedEthereumContract[],
  options: PinnedCodeRetryOptions
): Promise<void> {
  const blockTag = options.blockTag
  if (!Number.isSafeInteger(blockTag) || blockTag < 0) {
    throw new Error('Pinned-contract validation block is invalid')
  }
  const retryDelaysMs =
    options.retryDelaysMs ?? DEFAULT_PINNED_CODE_RETRY_DELAYS_MS
  if (
    retryDelaysMs.some(
      (delay) => !Number.isSafeInteger(delay) || delay < 0 || delay > 10_000
    )
  ) {
    throw new Error('Pinned-contract retry delay is invalid')
  }
  const waitForRetry = options.wait ?? wait
  for (let attempt = 0; ; attempt += 1) {
    try {
      if (attempt === 0) {
        await assertPinnedContractSet(provider, contracts, blockTag)
      } else {
        await assertPinnedContractSetSequentially(
          provider,
          contracts,
          blockTag
        )
      }
      return
    } catch (error) {
      const retryDelay = retryDelaysMs[attempt]
      if (
        retryDelay === undefined ||
        !isRetryableEvmProviderError(error)
      ) {
        throw error
      }
      await waitForRetry(retryDelay)
    }
  }
}

export function calculatePinnedContractSetCommitment(
  contracts: readonly PinnedEthereumContract[],
  blockNumber: number
): string {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new Error('Pinned-contract attestation block is invalid')
  }
  const pinned = contracts.map((contract) => {
    if (!/^0x[a-fA-F0-9]{64}$/u.test(contract.runtimeCodeHash ?? '')) {
      throw new Error(
        `${contract.source} needs a runtime hash for a code attestation`
      )
    }
    return {
      address: getAddress(contract.address),
      runtimeCodeHash: contract.runtimeCodeHash!.toLowerCase()
    }
  })
  return keccak256(
    toUtf8Bytes(JSON.stringify({ blockNumber, contracts: pinned }))
  )
}

export function calculatePreparedSwapCommitment(value: {
  chainId: number
  providerId: string
  deploymentId: string
  owner: string
  inputToken: string
  outputToken: string
  amountIn: bigint
  amountOutMinimum: bigint
  transactionTo: string
  transactionData: string
  transactionValue: bigint
  quoteBlock: number
  codeAttestation?: {
    readonly blockNumber: number
    readonly commitment: string
  }
  deadline: number
  expiresAt: string
}): string {
  const canonical = JSON.stringify({
    chainId: value.chainId,
    providerId: value.providerId,
    deploymentId: value.deploymentId,
    owner: getAddress(value.owner),
    inputToken: getAddress(value.inputToken),
    outputToken: getAddress(value.outputToken),
    amountIn: value.amountIn.toString(),
    amountOutMinimum: value.amountOutMinimum.toString(),
    transactionTo: getAddress(value.transactionTo),
    transactionData: value.transactionData.toLowerCase(),
    transactionValue: value.transactionValue.toString(),
    quoteBlock: value.quoteBlock,
    ...(value.codeAttestation
      ? {
          codeAttestation: {
            blockNumber: value.codeAttestation.blockNumber,
            commitment: value.codeAttestation.commitment.toLowerCase()
          }
        }
      : {}),
    deadline: value.deadline,
    expiresAt: value.expiresAt
  })
  return keccak256(toUtf8Bytes(canonical))
}

export function calculateDirectEvmRouteCommitment(
  value: DirectEvmRouteCommitmentInput
): string {
  return keccak256(
    toUtf8Bytes(
      JSON.stringify({
        provider: value.providerId,
        chainId: value.chainId,
        fromAsset: value.fromAssetOptionId,
        toAsset: value.toAssetOptionId,
        protocolVersion: value.protocolVersion,
        route: value.route,
        providerFeeBasisPoints: value.providerFeeBasisPoints,
        arxFee: value.arxFee
          ? {
              basisPoints: value.arxFee.basisPoints,
              chargedOn: value.arxFee.chargedOn,
              treasuryAddress: value.arxFee.treasuryAddress
            }
          : undefined,
        effectiveSlippageBasisPoints: value.effectiveSlippageBasisPoints,
        executionProtection: value.executionProtection,
        freshnessProtection: value.freshnessProtection
      })
    )
  )
}

export function isZeroAddress(address: string): boolean {
  return BigInt(address) === 0n
}
