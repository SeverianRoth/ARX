import { formatUnits, getAddress, Interface } from 'ethers'
import { toChainId } from '@wormhole-foundation/sdk-base'

import type {
  CrossChainSwapProviderId,
  SwapHistoryItem,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import {
  getWormholeAutomaticAsset,
  isWormholeAutomaticEvmNetwork,
  type WormholeAutomaticAsset
} from './wormholeAutomaticConfig'
import { getWormholeSdkRuntime } from './wormholeSdkRuntime'

const ERC20_TRANSFER = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])

export function wormholeTransactionExplorerUrl(
  networkId: WormholeAutomaticAsset['networkId'],
  hash: string
): string {
  return networkId === 'solana'
    ? `https://solscan.io/tx/${encodeURIComponent(hash)}`
    : `${EVM_NETWORKS[networkId].explorerUrl}/tx/${encodeURIComponent(hash)}`
}

export function wormholeOperationHistory(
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
  const sourceAsset = getWormholeAutomaticAsset(operation.fromAssetOptionId)
  const destinationAsset = getWormholeAutomaticAsset(operation.toAssetOptionId)
  if (!sourceAsset || !destinationAsset) {
    throw new Error('Persisted Wormhole operation names an unknown asset')
  }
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
    explorerUrl: wormholeTransactionExplorerUrl(
      sourceAsset.networkId,
      operation.sourceTransaction.txHash
    ),
    ...(operation.destinationTxHash
      ? {
          destinationTxHash: operation.destinationTxHash,
          destinationExplorerUrl:
            operation.destinationExplorerUrl ??
            wormholeTransactionExplorerUrl(
              destinationAsset.networkId,
              operation.destinationTxHash
            )
        }
      : {}),
    ...(operation.statusMessage
      ? { statusMessage: operation.statusMessage }
      : {})
  }
}

export class WormholeSettlementTracker {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore

  constructor(transport: NetworkTransport, store: PublicStateStore) {
    this.#transport = transport
    this.#store = store
  }

  async persist(operation: UnifiedCrossChainSwapOperation): Promise<void> {
    await this.#store.upsertCrossChainOperation(operation)
    await this.#store.appendSwapHistory(wormholeOperationHistory(operation))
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
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    if (initial.status !== 'settling') return initial
    const sourceAsset = getWormholeAutomaticAsset(initial.fromAssetOptionId)
    const destinationAsset = getWormholeAutomaticAsset(initial.toAssetOptionId)
    if (!sourceAsset || !destinationAsset) {
      throw new Error('Persisted Wormhole route names an unknown asset')
    }
    const wh = await getWormholeSdkRuntime(this.#transport)
    const statuses = await wh.getExecutorTxStatus(
      initial.sourceTransaction.txHash,
      sourceAsset.chain
    )
    const matching = statuses.find(
      (status) =>
        status.txHash.toLowerCase() ===
          initial.sourceTransaction.txHash.toLowerCase() &&
        status.chainId === toChainId(sourceAsset.chain)
    )
    if (!matching) return initial
    const destinationTransaction = matching.txs?.find(
      (transaction) =>
        transaction.chainId === toChainId(destinationAsset.chain) &&
        transaction.txHash.toLowerCase() !==
          initial.sourceTransaction.txHash.toLowerCase()
    )
    if (!destinationTransaction) {
      if (
        matching.status === 'failed' ||
        matching.status === 'unsupported' ||
        matching.status === 'underpaid' ||
        matching.status === 'aborted'
      ) {
        // Source funds are already locked/burned on-chain and remain
        // redeemable via VAA/CCTP manual recovery or a later relay retry.
        // Keep the operation non-terminal ('settling') so recovery polling
        // detects completion if redeemed later instead of stranding funds.
        const recoverableMessage =
          `Wormhole automatic delivery reported ${matching.status}; ` +
          'source funds remain locked/burned on-chain and redeemable via protocol recovery'
        if (initial.statusMessage !== recoverableMessage) {
          const recoverable: UnifiedCrossChainSwapOperation = {
            ...initial,
            status: 'settling',
            statusMessage: recoverableMessage,
            updatedAt: new Date().toISOString()
          }
          await this.persist(recoverable)
          return recoverable
        }
      }
      return initial
    }
    const amount = await this.#verifyDestination(
      initial,
      destinationAsset,
      destinationTransaction.txHash
    )
    const completed: UnifiedCrossChainSwapOperation = {
      ...initial,
      status: 'completed',
      amountOutActual: formatUnits(amount, destinationAsset.decimals),
      destinationTxHash: destinationTransaction.txHash,
      destinationExplorerUrl: wormholeTransactionExplorerUrl(
        destinationAsset.networkId,
        destinationTransaction.txHash
      ),
      statusMessage: 'Automatic Wormhole delivery verified on the destination chain',
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    }
    await this.persist(completed)
    return completed
  }

  async #verifyDestination(
    operation: UnifiedCrossChainSwapOperation,
    asset: WormholeAutomaticAsset,
    transactionHash: string
  ): Promise<bigint> {
    const minimum = BigInt(operation.amountOutMinimumAtomic)
    if (isWormholeAutomaticEvmNetwork(asset.networkId)) {
      if (asset.native) {
        throw new Error('WTT native destination output is not admitted by ARX')
      }
      return withEvmProvider(
        EVM_NETWORKS[asset.networkId],
        this.#transport,
        async (provider) => {
          const receipt = await provider.getTransactionReceipt(transactionHash)
          if (!receipt || receipt.status !== 1) {
            throw new Error('Wormhole destination transaction is not confirmed')
          }
          let received = 0n
          for (const log of receipt.logs) {
            if (log.address.toLowerCase() !== asset.token.toLowerCase()) continue
            try {
              const parsed = ERC20_TRANSFER.parseLog(log)
              if (
                parsed &&
                getAddress(String(parsed.args.to)) ===
                  getAddress(operation.destinationAddress)
              ) {
                received += BigInt(parsed.args.value)
              }
            } catch {
              // Non-Transfer logs from the destination token are irrelevant.
            }
          }
          if (received < minimum) {
            throw new Error('Destination token delivery is below the reviewed minimum')
          }
          return received
        }
      )
    }

    if (asset.native) {
      throw new Error('WTT native SOL destination output is not admitted by ARX')
    }
    const transaction = await createSolanaConnection(
      this.#transport,
      'solana'
    ).getParsedTransaction(transactionHash, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0
    })
    if (!transaction?.meta || transaction.meta.err) {
      throw new Error('Wormhole Solana destination transaction is not confirmed')
    }
    const balance = (side: 'preTokenBalances' | 'postTokenBalances'): bigint =>
      (transaction.meta?.[side] ?? [])
        .filter(
          (entry) =>
            entry.owner === operation.destinationAddress &&
            entry.mint === asset.token
        )
        .reduce(
          (total, entry) => total + BigInt(entry.uiTokenAmount.amount),
          0n
        )
    const received = balance('postTokenBalances') - balance('preTokenBalances')
    if (received < minimum) {
      throw new Error('Destination SPL-token delivery is below the reviewed minimum')
    }
    return received
  }
}
