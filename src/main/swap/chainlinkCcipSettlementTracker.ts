import type { Chain } from '@chainlink/ccip-sdk/dist/chain.js'
import { ExecutionState } from '@chainlink/ccip-sdk/dist/types.js'
import { PublicKey } from '@solana/web3.js'
import {
  dataLength,
  dataSlice,
  formatUnits,
  getAddress,
  isHexString,
  type JsonRpcProvider
} from 'ethers'

import type {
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
  getChainlinkCcipAsset,
  getChainlinkCcipNetwork,
  type ChainlinkCcipNetworkConfig,
  type ChainlinkCcipNetworkId
} from './chainlinkCcipConfig'
import {
  createChainlinkCcipEvmChain,
  createChainlinkCcipSolanaChain
} from './chainlinkCcipRuntime'
import { inspectChainlinkCcipTopology } from './chainlinkCcipValidation'

const TIMESTAMP_SAFETY_SECONDS = 3_600

function explorerUrl(networkId: ChainlinkCcipNetworkId, hash: string): string {
  if (networkId === 'solana') {
    return `https://solscan.io/tx/${encodeURIComponent(hash)}`
  }
  return `${EVM_NETWORKS[networkId].explorerUrl}/tx/${hash}`
}

function historyItem(
  operation: UnifiedCrossChainSwapOperation
): SwapHistoryItem {
  return {
    id: operation.id,
    providerId: 'chainlink-ccip',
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
    status:
      operation.status === 'completed'
        ? 'confirmed'
        : operation.status === 'refunded'
          ? 'refunded'
          : operation.status === 'failed'
            ? 'failed'
            : 'pending',
    timestamp: operation.createdAt,
    explorerUrl: explorerUrl(
      operation.sourceNetworkId as ChainlinkCcipNetworkId,
      operation.sourceTransaction.txHash
    ),
    ...(operation.destinationTxHash
      ? {
          destinationTxHash: operation.destinationTxHash,
          destinationExplorerUrl:
            operation.destinationExplorerUrl ??
            explorerUrl(
              operation.destinationNetworkId as ChainlinkCcipNetworkId,
              operation.destinationTxHash
            )
        }
      : {}),
    ...(operation.statusMessage
      ? { statusMessage: operation.statusMessage }
      : {})
  }
}

async function withChainlinkChain<T>(
  transport: NetworkTransport,
  networkId: ChainlinkCcipNetworkId,
  operation: (chain: Chain, provider?: JsonRpcProvider) => Promise<T>
): Promise<T> {
  if (networkId === 'solana') {
    return operation(
      createChainlinkCcipSolanaChain(
        createSolanaConnection(transport, 'solana'),
        transport
      )
    )
  }
  return withEvmProvider(EVM_NETWORKS[networkId], transport, (provider) =>
    operation(createChainlinkCcipEvmChain(provider, networkId, transport), provider)
  )
}

function normalizedAddress(
  family: ChainlinkCcipNetworkConfig['family'],
  value: string
): string {
  if (family === 'solana') {
    return isHexString(value, 32)
      ? new PublicKey(Buffer.from(value.slice(2), 'hex')).toBase58()
      : new PublicKey(value).toBase58()
  }
  if (isHexString(value, 32)) value = dataSlice(value, 12)
  return getAddress(value).toLowerCase()
}

function getField(record: unknown, ...names: string[]): unknown {
  if (!record || typeof record !== 'object') return undefined
  for (const name of names) {
    if (name in record) return (record as Record<string, unknown>)[name]
  }
  return undefined
}

function assertRequest(input: {
  readonly request: {
    readonly lane: {
      readonly sourceChainSelector: bigint
      readonly destChainSelector: bigint
      readonly onRamp: string
      readonly version: string
    }
    readonly message: unknown
    readonly log: { readonly address: string; readonly transactionHash: string }
    readonly tx: { readonly timestamp: number; readonly from: string }
  }
  readonly operation: UnifiedCrossChainSwapOperation
  readonly sourceOnRamp: string
  readonly sourcePool: string
}): { readonly messageId: string; readonly amountOutAtomic: bigint } {
  const sourceAsset = getChainlinkCcipAsset(input.operation.fromAssetOptionId)!
  const destinationAsset = getChainlinkCcipAsset(
    input.operation.toAssetOptionId
  )!
  const source = getChainlinkCcipNetwork(sourceAsset.networkId)!
  const destination = getChainlinkCcipNetwork(destinationAsset.networkId)!
  const message = input.request.message
  const sourceSelector = BigInt(
    String(getField(message, 'sourceChainSelector') ?? -1)
  )
  const destinationSelector = BigInt(
    String(getField(message, 'destChainSelector') ?? -1)
  )
  const sender = String(getField(message, 'sender') ?? '')
  const receiver = String(getField(message, 'receiver') ?? '')
  const tokenAmounts = getField(message, 'tokenAmounts')
  const data = getField(message, 'data') ?? '0x'
  const messageId = String(getField(message, 'messageId') ?? '')
  if (
    input.request.lane.version !==
      (source.family === 'solana' ? '1.6.0' : '2.0.0') ||
    input.request.lane.sourceChainSelector !== source.chainSelector ||
    input.request.lane.destChainSelector !== destination.chainSelector ||
    sourceSelector !== source.chainSelector ||
    destinationSelector !== destination.chainSelector ||
    normalizedAddress(source.family, input.request.lane.onRamp) !==
      normalizedAddress(source.family, input.sourceOnRamp) ||
    normalizedAddress(source.family, input.request.log.address) !==
      normalizedAddress(source.family, input.sourceOnRamp) ||
    normalizedAddress(source.family, sender) !==
      normalizedAddress(source.family, input.operation.sourceAddress) ||
    normalizedAddress(source.family, input.request.tx.from) !==
      normalizedAddress(source.family, input.operation.sourceAddress) ||
    dataLength(data as string) !== 0 ||
    !/^0x[0-9a-f]{64}$/i.test(messageId) ||
    !Array.isArray(tokenAmounts) ||
    tokenAmounts.length !== 1
  ) {
    throw new Error('CCIP source message differs from the persisted intent')
  }
  const transfer = tokenAmounts[0]
  const sourceToken = String(
    getField(transfer, 'sourceTokenAddress', 'token') ?? ''
  )
  const sourcePool = String(getField(transfer, 'sourcePoolAddress') ?? '')
  const destinationToken = String(
    getField(transfer, 'destTokenAddress') ?? ''
  )
  const tokenReceiver = String(getField(transfer, 'tokenReceiver') ?? receiver)
  const amount = BigInt(String(getField(transfer, 'amount') ?? -1))
  if (
    (source.family === 'solana'
      ? normalizedAddress(source.family, sourcePool) !==
        normalizedAddress(source.family, input.sourcePool)
      : normalizedAddress(source.family, sourceToken) !==
        normalizedAddress(source.family, sourceAsset.token)) ||
    normalizedAddress(destination.family, destinationToken) !==
      normalizedAddress(destination.family, destinationAsset.token) ||
    normalizedAddress(destination.family, tokenReceiver) !==
      normalizedAddress(destination.family, input.operation.destinationAddress) ||
    amount < BigInt(input.operation.amountOutMinimumAtomic) ||
    amount > BigInt(input.operation.amountInAtomic)
  ) {
    throw new Error('CCIP token transfer differs from the persisted intent')
  }
  return { messageId: messageId.toLowerCase(), amountOutAtomic: amount }
}

export class ChainlinkCcipSettlementTracker {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore

  constructor(transport: NetworkTransport, store: PublicStateStore) {
    this.#transport = transport
    this.#store = store
  }

  async persist(operation: UnifiedCrossChainSwapOperation): Promise<void> {
    await this.#store.upsertCrossChainOperation(operation)
    await this.#store.appendSwapHistory(historyItem(operation))
  }

  async history(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    const operationIds = new Set(
      (await this.#store.getCrossChainOperations(profile.id))
        .filter(
          (operation) =>
            operation.version === 2 &&
            operation.providerId === 'chainlink-ccip'
        )
        .map((operation) => operation.id)
    )
    return (await this.#store.getSwapHistory()).filter(
      (item) =>
        item.providerId === 'chainlink-ccip' && operationIds.has(item.id)
    )
  }

  async track(
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    if (initial.status !== 'settling') return initial
    const sourceAsset = getChainlinkCcipAsset(initial.fromAssetOptionId)
    const destinationAsset = getChainlinkCcipAsset(initial.toAssetOptionId)
    if (!sourceAsset || !destinationAsset) {
      throw new Error('Persisted CCIP route names an unsupported asset')
    }
    return withChainlinkChain(
      this.#transport,
      sourceAsset.networkId as ChainlinkCcipNetworkId,
      async (sourceChain, sourceProvider) => {
        let sourceBlockNumber: number
        let requests
        if (sourceProvider) {
          if (initial.sourceTransaction.format !== 'evm-raw-hex') return initial
          const receipt = await sourceProvider.getTransactionReceipt(
            initial.sourceTransaction.txHash
          )
          if (!receipt) return initial
          sourceBlockNumber = receipt.blockNumber
          if (receipt.status !== 1) {
            const failed: UnifiedCrossChainSwapOperation = {
              ...initial,
              status: 'failed',
              sourceBlockNumber,
              statusMessage: 'The CCIP source transaction reverted',
              updatedAt: new Date().toISOString(),
              completedAt: new Date().toISOString()
            }
            await this.persist(failed)
            return failed
          }
          requests = await sourceChain.getMessagesInTx(
            initial.sourceTransaction.txHash
          )
        } else {
          if (initial.sourceTransaction.format !== 'solana-base64') return initial
          const sourceTransaction = await sourceChain.getTransaction(
            initial.sourceTransaction.txHash
          )
          sourceBlockNumber = sourceTransaction.blockNumber
          if (sourceTransaction.error) {
            const failed: UnifiedCrossChainSwapOperation = {
              ...initial,
              status: 'failed',
              sourceBlockNumber,
              statusMessage: 'The CCIP Solana source transaction failed',
              updatedAt: new Date().toISOString(),
              completedAt: new Date().toISOString()
            }
            await this.persist(failed)
            return failed
          }
          requests = await sourceChain.getMessagesInTx(sourceTransaction)
        }
        if (requests.length !== 1) {
          throw new Error('CCIP source transaction emitted no unique message')
        }
        if (requests[0].log.transactionHash !== initial.sourceTransaction.txHash) {
          const failed: UnifiedCrossChainSwapOperation = {
            ...initial,
            status: 'failed',
            sourceBlockNumber,
            statusMessage: 'The CCIP message points to a different transaction',
            updatedAt: new Date().toISOString(),
            completedAt: new Date().toISOString()
          }
          await this.persist(failed)
          return failed
        }
        return withChainlinkChain(
          this.#transport,
          destinationAsset.networkId as ChainlinkCcipNetworkId,
          async (destinationChain) => {
            const topology = await inspectChainlinkCcipTopology({
              source: sourceChain,
              destination: destinationChain,
              sourceAsset,
              destinationAsset,
              amountInAtomic: BigInt(initial.amountInAtomic),
              amountOutMinimumAtomic: BigInt(initial.amountOutMinimumAtomic)
            })
            const decoded = assertRequest({
              request: requests[0],
              operation: initial,
              sourceOnRamp: topology.sourceOnRamp,
              sourcePool: topology.sourcePool
            })
            let current = initial
            if (
              initial.recovery.secondaryId?.toLowerCase() !== decoded.messageId ||
              initial.sourceBlockNumber !== sourceBlockNumber
            ) {
              current = {
                ...initial,
                sourceBlockNumber,
                recovery: {
                  ...initial.recovery,
                  secondaryId: decoded.messageId
                },
                updatedAt: new Date().toISOString()
              }
              await this.persist(current)
            }
            const successes = []
            let sawFailure = false
            for (const offRamp of topology.destinationOffRamps) {
              for await (const execution of destinationChain.getExecutionReceipts({
                offRamp,
                messageId: decoded.messageId,
                sourceChainSelector: getChainlinkCcipNetwork(
                  sourceAsset.networkId
                )!.chainSelector,
                startTime: Math.max(
                  0,
                  requests[0].tx.timestamp - TIMESTAMP_SAFETY_SECONDS
                )
              })) {
                if (execution.receipt.state === ExecutionState.Success) {
                  successes.push(execution)
                } else if (execution.receipt.state === ExecutionState.Failed) {
                  sawFailure = true
                }
              }
            }
            if (successes.length > 1) {
              throw new Error('CCIP recovery found duplicate successful executions')
            }
            if (successes.length === 0) {
              if (sawFailure && !current.statusMessage?.includes('automatic retry')) {
                current = {
                  ...current,
                  statusMessage:
                    'Destination execution failed once; CCIP automatic retry is pending',
                  updatedAt: new Date().toISOString()
                }
                await this.persist(current)
              }
              return current
            }
            const execution = successes[0]
            if (
              execution.receipt.messageId.toLowerCase() !== decoded.messageId ||
              execution.receipt.sourceChainSelector !== undefined &&
                execution.receipt.sourceChainSelector !==
                  getChainlinkCcipNetwork(sourceAsset.networkId)!.chainSelector
            ) {
              throw new Error('CCIP destination receipt differs from the source message')
            }
            const completed: UnifiedCrossChainSwapOperation = {
              ...current,
              status: 'completed',
              amountOutActual: formatUnits(
                decoded.amountOutAtomic,
                destinationAsset.decimals
              ),
              destinationTxHash: execution.log.transactionHash,
              destinationExplorerUrl: explorerUrl(
                destinationAsset.networkId as ChainlinkCcipNetworkId,
                execution.log.transactionHash
              ),
              statusMessage: 'CCIP delivery completed',
              updatedAt: new Date().toISOString(),
              completedAt: new Date().toISOString()
            }
            await this.persist(completed)
            return completed
          }
        )
      }
    )
  }
}
