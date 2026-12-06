import { formatUnits, getAddress, Interface } from 'ethers'
import { getWormholeChainIdByName } from '@mayanfinance/swap-sdk'
import { z } from 'zod'

import type {
  CrossChainSwapProviderId,
  SwapHistoryItem,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { createChainTransport } from '../chains/foundation/transport'
import { createSuiRpcClient } from '../chains/sui/rpc'
import { normalizeAccountAddress, normalizeCoinType } from '../chains/sui/validation'
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import {
  getMayanAutomaticAsset,
  isMayanAutomaticEvmNetworkId,
  type MayanAutomaticAsset
} from './mayanAutomaticConfig'
import { MAYAN_EXPLORER_API } from './mayanSwiftConfig'

const REQUEST_TIMEOUT_MS = 15_000
const ERC20_TRANSFER = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])
const MAYAN_REFUND_EVENTS = new Interface([
  'event OrderRefunded(bytes32 key,uint256 netAmount)',
  'event OrderCanceled(bytes32 key,uint64 sequence)',
  'event OrderRefunded(uint32 sourceDomain,uint64 sourceNonce,uint256 amount)'
])

/**
 * Verifies a Mayan native-EVM refund/cancellation receipt via Mayan protocol
 * refund/cancel event logs (since Mayan refunds execute through protocol
 * contracts and deliver native ETH via internal calls, not top-level EOA sends).
 */
export function verifyMayanNativeEvmRefundLogs(
  receipt: {
    readonly status: number | null
    readonly logs: readonly {
      readonly address: string
      readonly data: string
      readonly topics: readonly string[]
    }[]
  } | null,
  operation: Pick<UnifiedCrossChainSwapOperation, 'recovery' | 'refundAddress'>,
  expectedProtocolTarget?: string
): boolean {
  if (!receipt || receipt.status !== 1) return false
  let normalizedTarget: string | undefined
  if (expectedProtocolTarget) {
    try {
      normalizedTarget = getAddress(expectedProtocolTarget)
    } catch {
      return false
    }
  }
  const orderHash = operation.recovery.secondaryId?.toLowerCase()
  for (const log of receipt.logs) {
    if (normalizedTarget) {
      try {
        if (getAddress(log.address) !== normalizedTarget) continue
      } catch {
        continue
      }
    }
    try {
      const parsed = MAYAN_REFUND_EVENTS.parseLog(log)
      if (!parsed) continue
      if (parsed.name === 'OrderRefunded' && parsed.args.length === 2) {
        const key = String(parsed.args.key).toLowerCase()
        const netAmount = BigInt(parsed.args.netAmount)
        if (netAmount > 0n && (!orderHash || key === orderHash)) {
          return true
        }
      } else if (parsed.name === 'OrderCanceled') {
        const key = String(parsed.args.key).toLowerCase()
        if (orderHash && key === orderHash) {
          return true
        }
      } else if (parsed.name === 'OrderRefunded' && parsed.args.length === 3) {
        const amount = BigInt(parsed.args.amount)
        if (amount > 0n && normalizedTarget !== undefined) {
          return true
        }
      }
    } catch {
      // Ignore non-refund logs.
    }
  }
  return false
}

const explorerTransactionSchema = z
  .object({
    txHash: z.string().min(32).max(180),
    goals: z.array(z.string().max(40)).max(20).optional(),
    scannerUrl: z.string().url().optional()
  })
  .passthrough()

const explorerSwapSchema = z
  .object({
    trader: z.string().min(1).max(180).nullable().optional(),
    sourceTxHash: z.string().min(32).max(180),
    sourceChain: z.string().min(1).max(40),
    destChain: z.string().min(1).max(40),
    destAddress: z.string().min(1).max(180),
    fromTokenAddress: z.string().min(1).max(180),
    toTokenAddress: z.string().min(1).max(180),
    service: z.string().min(1).max(80),
    clientStatus: z.string().min(1).max(80).optional(),
    status: z.string().min(1).max(120).optional(),
    fulfillTxHash: z.string().min(32).max(180).nullable().optional(),
    refundTxHash: z.string().min(32).max(180).nullable().optional(),
    orderHash: z.string().min(1).max(180).nullable().optional(),
    toAmount64: z.string().regex(/^\d+$/u).nullable().optional(),
    txs: z.array(explorerTransactionSchema).max(60).optional()
  })
  .passthrough()

type ExplorerSwap = z.infer<typeof explorerSwapSchema>

export interface MayanSettlementTrackContext {
  /** Exact Mayan protocol target decoded from the committed source calldata. */
  readonly sourceProtocolTarget?: string
}

function exactAbiWord(value: string, expected: string): boolean {
  const encoded = value.toLowerCase().replace(/^0x/u, '')
  const word = expected.toLowerCase().replace(/^0x/u, '')
  if (
    !/^[a-f0-9]*$/u.test(encoded) ||
    !/^[a-f0-9]{64}$/u.test(word) ||
    encoded.length % 64 !== 0
  ) {
    return false
  }
  for (let offset = 0; offset < encoded.length; offset += 64) {
    if (encoded.slice(offset, offset + 64) === word) return true
  }
  return false
}

export function mayanSourceReceiptBindsOrderHash(
  receipt: {
    readonly status: number | null
    readonly logs: readonly {
      readonly address: string
      readonly data: string
      readonly topics: readonly string[]
    }[]
  } | null,
  protocolTarget: string,
  orderHash: string
): boolean {
  if (!receipt || receipt.status !== 1) return false
  let target: string
  try {
    target = getAddress(protocolTarget)
  } catch {
    return false
  }
  return receipt.logs.some((log) => {
    try {
      return (
        getAddress(log.address) === target &&
        [...log.topics, log.data].some((value) =>
          exactAbiWord(value, orderHash)
        )
      )
    } catch {
      return false
    }
  })
}

function normalizeToken(value: string): string {
  return /^0x[a-fA-F0-9]{40}$/u.test(value)
    ? value.toLowerCase()
    : value
}

function addressMatches(left: string, right: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/u.test(left) &&
    /^0x[a-fA-F0-9]{40}$/u.test(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

function protocolServiceMatches(
  service: string,
  protocol: UnifiedCrossChainSwapOperation['protocol']
): boolean {
  const normalized = service.toUpperCase()
  if (protocol === 'mayan-swift-v2') return normalized.includes('SWIFT')
  if (protocol === 'mayan-mctp' || protocol === 'mayan-fast-mctp') {
    return normalized.includes('MCTP')
  }
  return normalized.includes('WH') || normalized.includes('WORMHOLE')
}

export function mayanTransactionExplorerUrl(
  networkId: MayanAutomaticAsset['networkId'],
  hash: string
): string {
  if (networkId === 'solana') {
    return `https://solscan.io/tx/${encodeURIComponent(hash)}`
  }
  if (networkId === 'sui-mainnet') {
    return `https://suiscan.xyz/mainnet/tx/${encodeURIComponent(hash)}`
  }
  return `${EVM_NETWORKS[networkId].explorerUrl}/tx/${encodeURIComponent(hash)}`
}

export function mayanOperationHistory(
  operation: UnifiedCrossChainSwapOperation
): SwapHistoryItem {
  const status: SwapHistoryItem['status'] =
    operation.status === 'completed'
      ? 'confirmed'
      : operation.status === 'refunded'
        ? 'refunded'
        : operation.status === 'failed'
          ? 'failed'
          : 'pending'
  return {
    id: operation.id,
    providerId: operation.providerId,
    networkId: operation.sourceNetworkId,
    destinationNetworkId: operation.destinationNetworkId,
    fromAssetOptionId: operation.fromAssetOptionId,
    toAssetOptionId: operation.toAssetOptionId,
    amountIn: operation.amountIn,
    ...(operation.amountOutActual
      ? { amountOut: operation.amountOutActual }
      : operation.status === 'completed'
        ? { amountOut: operation.amountOutQuoted }
        : {}),
    txHash: operation.sourceTransaction.txHash,
    status,
    timestamp: operation.createdAt,
    explorerUrl: mayanTransactionExplorerUrl(
      operation.sourceNetworkId as MayanAutomaticAsset['networkId'],
      operation.sourceTransaction.txHash
    ),
    ...(operation.destinationTxHash
      ? {
          destinationTxHash: operation.destinationTxHash,
          destinationExplorerUrl:
            operation.destinationExplorerUrl ??
            mayanTransactionExplorerUrl(
              operation.destinationNetworkId as MayanAutomaticAsset['networkId'],
              operation.destinationTxHash
            )
        }
      : {}),
    ...(operation.statusMessage
      ? { statusMessage: operation.statusMessage }
      : {})
  }
}

function solanaDelta(
  transaction: NonNullable<
    Awaited<ReturnType<ReturnType<typeof createSolanaConnection>['getParsedTransaction']>>
  >,
  asset: MayanAutomaticAsset,
  owner: string
): bigint {
  if (asset.native) {
    const index = transaction.transaction.message.accountKeys.findIndex(
      (key) => key.pubkey.toBase58() === owner
    )
    if (index < 0 || !transaction.meta) return 0n
    const before = transaction.meta.preBalances[index]
    const after = transaction.meta.postBalances[index]
    if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) return 0n
    let delta = BigInt(after) - BigInt(before)
    const payer = transaction.transaction.message.accountKeys[0]?.pubkey.toBase58()
    if (delta < 0n && payer === owner) delta += BigInt(transaction.meta.fee)
    return delta
  }
  const balance = (side: 'preTokenBalances' | 'postTokenBalances'): bigint =>
    (transaction.meta?.[side] ?? [])
      .filter(
        (entry) =>
          entry.owner === owner && entry.mint === asset.canonicalToken
      )
      .reduce(
        (total, entry) => total + BigInt(entry.uiTokenAmount.amount),
        0n
      )
  return balance('postTokenBalances') - balance('preTokenBalances')
}

export class MayanSettlementTracker {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore

  constructor(transport: NetworkTransport, store: PublicStateStore) {
    this.#transport = transport
    this.#store = store
  }

  async persist(operation: UnifiedCrossChainSwapOperation): Promise<void> {
    await this.#store.upsertCrossChainOperation(operation)
    await this.#store.appendSwapHistory(mayanOperationHistory(operation))
  }

  async history(
    profile: WalletPublicProfile,
    providerId: CrossChainSwapProviderId
  ): Promise<SwapHistoryItem[]> {
    const operationIds = new Set(
      (await this.#store.getCrossChainOperations(profile.id))
        .filter(
          (operation) =>
            operation.version === 2 && operation.providerId === providerId
        )
        .map((operation) => operation.id)
    )
    return (await this.#store.getSwapHistory()).filter(
      (item) => item.providerId === providerId && operationIds.has(item.id)
    )
  }

  async track(
    initial: UnifiedCrossChainSwapOperation,
    context: MayanSettlementTrackContext = {}
  ): Promise<UnifiedCrossChainSwapOperation> {
    if (
      initial.status !== 'settling' &&
      initial.status !== 'refund-pending'
    ) {
      return initial
    }
    let operation = initial
    const { explorer, recoveredOrderHash } = await this.#getExplorer(
      operation,
      context
    )
    if (recoveredOrderHash) {
      operation = {
        ...operation,
        recovery: {
          ...operation.recovery,
          secondaryId: recoveredOrderHash
        },
        statusMessage:
          'Mayan order identity recovered from the confirmed source receipt',
        updatedAt: new Date().toISOString()
      }
      await this.persist(operation)
    }
    const status = explorer.clientStatus?.toUpperCase()
    if (status === 'COMPLETED') {
      const destinationHash = this.#destinationHash(explorer, operation)
      if (!destinationHash) return operation
      const amount = await this.#verifyDestination(
        operation,
        destinationHash,
        explorer.toAmount64 ?? undefined
      )
      const destinationAsset = getMayanAutomaticAsset(
        operation.toAssetOptionId
      )!
      operation = {
        ...operation,
        status: 'completed',
        amountOutActual: formatUnits(amount, destinationAsset.decimals),
        destinationTxHash: destinationHash,
        destinationExplorerUrl: mayanTransactionExplorerUrl(
          destinationAsset.networkId,
          destinationHash
        ),
        statusMessage: 'Automatic Mayan settlement verified on the destination chain',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.persist(operation)
      return operation
    }
    if (status === 'REFUNDED' && explorer.refundTxHash) {
      if (await this.#verifyRefund(operation, explorer.refundTxHash, context)) {
        operation = {
          ...operation,
          status: 'refunded',
          refundTxHash: explorer.refundTxHash,
          statusMessage: 'Mayan source refund verified on-chain',
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString()
        }
        await this.persist(operation)
      }
      return operation
    }
    if (
      status === 'FAILED' ||
      status === 'REFUND' ||
      explorer.status?.toUpperCase().includes('REFUND')
    ) {
      operation = {
        ...operation,
        status: 'refund-pending',
        statusMessage: 'Settlement failed; waiting for a verifiable source refund',
        updatedAt: new Date().toISOString()
      }
      await this.persist(operation)
    }
    return operation
  }

  async #getExplorer(
    operation: UnifiedCrossChainSwapOperation,
    context: MayanSettlementTrackContext
  ): Promise<{
    readonly explorer: ExplorerSwap
    readonly recoveredOrderHash?: string
  }> {
    const response = await this.#transport.fetch(
      `${MAYAN_EXPLORER_API}/${encodeURIComponent(operation.sourceTransaction.txHash)}`,
      {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      }
    )
    if (response.status === 404) throw new Error('Mayan settlement is not indexed yet')
    if (!response.ok) throw new Error('Mayan settlement status is unavailable')
    const explorer = explorerSwapSchema.parse(await response.json())
    const sourceAsset = getMayanAutomaticAsset(operation.fromAssetOptionId)!
    const destinationAsset = getMayanAutomaticAsset(operation.toAssetOptionId)!
    const sourceChainId = getWormholeChainIdByName(sourceAsset.chainName)
    const destinationChainId = getWormholeChainIdByName(destinationAsset.chainName)
    const chainMatches = (value: string, asset: MayanAutomaticAsset, id: number) =>
      value.toLowerCase() === asset.chainName || value === String(id)
    const tokenMatches = (value: string, asset: MayanAutomaticAsset) =>
      [asset.quoteToken, asset.canonicalToken].some(
        (candidate) => normalizeToken(candidate) === normalizeToken(value)
      )
    if (
      explorer.sourceTxHash.toLowerCase() !==
        operation.sourceTransaction.txHash.toLowerCase() ||
      !chainMatches(explorer.sourceChain, sourceAsset, sourceChainId) ||
      !chainMatches(explorer.destChain, destinationAsset, destinationChainId) ||
      !addressMatches(explorer.destAddress, operation.destinationAddress) ||
      (explorer.trader !== null &&
        explorer.trader !== undefined &&
        !addressMatches(explorer.trader, operation.sourceAddress)) ||
      !tokenMatches(explorer.fromTokenAddress, sourceAsset) ||
      !tokenMatches(explorer.toTokenAddress, destinationAsset) ||
      !protocolServiceMatches(explorer.service, operation.protocol)
    ) {
      throw new Error('Mayan explorer status does not match the signed route')
    }
    const orderHashMismatch = Boolean(
      operation.recovery.secondaryId &&
        explorer.orderHash &&
        explorer.orderHash.toLowerCase() !==
          operation.recovery.secondaryId.toLowerCase()
    )
    if (!orderHashMismatch) return { explorer }
    if (
      !explorer.orderHash ||
      !context.sourceProtocolTarget ||
      !isMayanAutomaticEvmNetworkId(sourceAsset.networkId)
    ) {
      throw new Error('Mayan explorer status does not match the signed route')
    }
    const sourceReceipt = await withEvmProvider(
      EVM_NETWORKS[sourceAsset.networkId],
      this.#transport,
      (provider) =>
        provider.getTransactionReceipt(operation.sourceTransaction.txHash)
    )
    if (
      !mayanSourceReceiptBindsOrderHash(
        sourceReceipt,
        context.sourceProtocolTarget,
        explorer.orderHash
      )
    ) {
      throw new Error('Mayan explorer status does not match the signed route')
    }
    return { explorer, recoveredOrderHash: explorer.orderHash }
  }

  #destinationHash(
    explorer: ExplorerSwap,
    operation: UnifiedCrossChainSwapOperation
  ): string | undefined {
    if (explorer.fulfillTxHash) return explorer.fulfillTxHash
    const destination = getMayanAutomaticAsset(operation.toAssetOptionId)!
    return explorer.txs?.find((transaction) => {
      const settled = transaction.goals?.some((goal) =>
        ['FULFILL', 'SETTLE', 'REDEEM', 'CLAIM'].includes(goal.toUpperCase())
      )
      if (!settled) return false
      if (!transaction.scannerUrl) return true
      if (destination.networkId === 'solana') {
        return transaction.scannerUrl.includes('solscan.io')
      }
      if (destination.networkId === 'sui-mainnet') {
        return /(?:suiscan\.xyz|suivision\.xyz)/u.test(transaction.scannerUrl)
      }
      return transaction.scannerUrl.startsWith(
        EVM_NETWORKS[destination.networkId].explorerUrl
      )
    })?.txHash
  }

  async #verifyDestination(
    operation: UnifiedCrossChainSwapOperation,
    transactionHash: string,
    explorerAmount?: string
  ): Promise<bigint> {
    const asset = getMayanAutomaticAsset(operation.toAssetOptionId)!
    const minimum = BigInt(operation.amountOutMinimumAtomic)
    let received: bigint
    if (asset.networkId === 'solana') {
      if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/u.test(transactionHash)) {
        throw new Error('Mayan returned an invalid Solana settlement signature')
      }
      const transaction = await createSolanaConnection(
        this.#transport,
        'solana'
      ).getParsedTransaction(transactionHash, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0
      })
      if (!transaction || transaction.meta?.err) {
        throw new Error('Mayan Solana settlement is not confirmed')
      }
      const delta = solanaDelta(transaction, asset, operation.destinationAddress)
      received = delta > 0n ? delta : 0n
    } else if (asset.networkId === 'sui-mainnet') {
      const client = createSuiRpcClient(
        createChainTransport(this.#transport),
        asset.networkId
      )
      const result = await client.getTransaction({
        digest: transactionHash,
        include: { balanceChanges: true, effects: true }
      })
      const transaction =
        result.$kind === 'Transaction'
          ? result.Transaction
          : result.FailedTransaction
      if (!transaction.status.success || !transaction.effects?.status.success) {
        throw new Error('Mayan Sui settlement is not confirmed')
      }
      const owner = normalizeAccountAddress(operation.destinationAddress)
      const coinType = normalizeCoinType(asset.canonicalToken)
      received = (transaction.balanceChanges ?? [])
        .filter(
          (change) =>
            normalizeAccountAddress(change.address) === owner &&
            normalizeCoinType(change.coinType) === coinType &&
            BigInt(change.amount) > 0n
        )
        .reduce((total, change) => total + BigInt(change.amount), 0n)
    } else {
      received = await withEvmProvider(
        EVM_NETWORKS[asset.networkId],
        this.#transport,
        async (provider) => {
          const receipt = await provider.getTransactionReceipt(transactionHash)
          if (!receipt || receipt.status !== 1) {
            throw new Error('Mayan destination transaction is not confirmed')
          }
          if (!asset.native) {
            let tokenReceived = 0n
            for (const log of receipt.logs) {
              if (log.address.toLowerCase() !== asset.canonicalToken.toLowerCase()) continue
              try {
                const parsed = ERC20_TRANSFER.parseLog(log)
                if (
                  parsed &&
                  getAddress(String(parsed.args.to)) ===
                    getAddress(operation.destinationAddress)
                ) {
                  tokenReceived += BigInt(parsed.args.value)
                }
              } catch {
                // Ignore unrelated token events.
              }
            }
            return tokenReceived
          }
          const transaction = await provider.getTransaction(transactionHash)
          let nativeReceived =
            transaction?.to?.toLowerCase() ===
            operation.destinationAddress.toLowerCase()
              ? transaction.value
              : 0n
          if (nativeReceived < minimum && receipt.blockNumber > 0) {
            const [before, after] = await Promise.all([
              provider.getBalance(operation.destinationAddress, receipt.blockNumber - 1),
              provider.getBalance(operation.destinationAddress, receipt.blockNumber)
            ])
            if (after > before) nativeReceived = after - before
          }
          return nativeReceived
        }
      )
    }
    if (received < minimum) {
      throw new Error('Mayan destination receipt does not satisfy the minimum output')
    }
    if (explorerAmount && BigInt(explorerAmount) > received) {
      throw new Error('Mayan explorer claims more output than the destination chain')
    }
    return received
  }

  async #verifyRefund(
    operation: UnifiedCrossChainSwapOperation,
    refundHash: string,
    context: MayanSettlementTrackContext = {}
  ): Promise<boolean> {
    const asset = getMayanAutomaticAsset(operation.fromAssetOptionId)!
    if (asset.networkId === 'solana') {
      if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/u.test(refundHash)) return false
      const transaction = await createSolanaConnection(
        this.#transport,
        'solana'
      ).getParsedTransaction(refundHash, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0
      })
      return Boolean(
        transaction &&
          !transaction.meta?.err &&
          solanaDelta(transaction, asset, operation.refundAddress) > 0n
      )
    }
    if (asset.networkId === 'sui-mainnet') {
      const client = createSuiRpcClient(
        createChainTransport(this.#transport),
        asset.networkId
      )
      const result = await client.getTransaction({
        digest: refundHash,
        include: { balanceChanges: true, effects: true }
      })
      const transaction =
        result.$kind === 'Transaction'
          ? result.Transaction
          : result.FailedTransaction
      if (!transaction.status.success || !transaction.effects?.status.success) {
        return false
      }
      const owner = normalizeAccountAddress(operation.refundAddress)
      const coinType = normalizeCoinType(asset.canonicalToken)
      return (transaction.balanceChanges ?? []).some(
        (change) =>
          normalizeAccountAddress(change.address) === owner &&
          normalizeCoinType(change.coinType) === coinType &&
          BigInt(change.amount) > 0n
      )
    }
    if (!isMayanAutomaticEvmNetworkId(asset.networkId)) return false
    return withEvmProvider(EVM_NETWORKS[asset.networkId], this.#transport, async (provider) => {
      const receipt = await provider.getTransactionReceipt(refundHash)
      if (!receipt || receipt.status !== 1) return false
      if (asset.native) {
        const transaction = await provider
          .getTransaction(refundHash)
          .catch(() => null)
        if (
          transaction?.to?.toLowerCase() ===
            operation.refundAddress.toLowerCase() &&
          transaction.value > 0n
        ) {
          return true
        }
        if (
          verifyMayanNativeEvmRefundLogs(
            receipt,
            operation,
            context.sourceProtocolTarget ?? transaction?.to ?? undefined
          )
        ) {
          return true
        }
        if (receipt.blockNumber > 0) {
          try {
            const [before, after] = await Promise.all([
              provider.getBalance(
                operation.refundAddress,
                receipt.blockNumber - 1
              ),
              provider.getBalance(operation.refundAddress, receipt.blockNumber)
            ])
            const selfPaidGas =
              transaction?.from?.toLowerCase() ===
              operation.refundAddress.toLowerCase()
                ? receipt.fee
                : 0n
            if (after - before + selfPaidGas > 0n) return true
          } catch {
            // Non-archive RPCs may reject historical balance reads.
          }
        }
        return false
      }
      return receipt.logs.some((log) => {
        if (log.address.toLowerCase() !== asset.canonicalToken.toLowerCase()) return false
        try {
          const parsed = ERC20_TRANSFER.parseLog(log)
          return Boolean(
            parsed &&
              getAddress(String(parsed.args.to)) === getAddress(operation.refundAddress) &&
              BigInt(parsed.args.value) > 0n
          )
        } catch {
          return false
        }
      })
    })
  }
}
