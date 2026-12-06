import {
  formatUnits,
  getAddress,
  Transaction,
  zeroPadValue,
  type JsonRpcProvider,
  type Log,
  type TransactionReceipt
} from 'ethers'

import {
  ARX_SWAP_FEE_BASIS_POINTS,
  proportionalFeeAtomic
} from '../../shared/arxFees'
import type {
  SwapHistoryItem,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { getEvmSwapAsset } from './evmSwapConfig'
import {
  getStargateV2Deployment,
  stargateV2GroupForAsset
} from './stargateV2Config'
import {
  convertStargateV2LocalAmount,
  inspectStargateV2SourceTransaction,
  validateStargateV2SendTransaction
} from './stargateV2Transaction'

const DESTINATION_SCAN_CHUNK = 2_000
const MAX_DESTINATION_SCAN_BLOCKS_PER_POLL = 20_000
const SCAN_CURSOR_REORG_OVERLAP = 5
const TIMESTAMP_SAFETY_SECONDS = 3_600
const INITIAL_BACKWARD_SEARCH_STEP = 2_000

function explorerUrl(networkId: keyof typeof EVM_NETWORKS, hash: string): string {
  return `${EVM_NETWORKS[networkId].explorerUrl}/tx/${hash}`
}

function historyItem(
  operation: UnifiedCrossChainSwapOperation
): SwapHistoryItem {
  if (!(operation.sourceNetworkId in EVM_NETWORKS)) {
    throw new Error('Stargate operation names a non-EVM source')
  }
  const sourceNetworkId = operation.sourceNetworkId as keyof typeof EVM_NETWORKS
  const destinationNetworkId = operation.destinationNetworkId as keyof typeof EVM_NETWORKS
  return {
    id: operation.id,
    providerId: 'stargate',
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
      sourceNetworkId,
      operation.sourceTransaction.txHash
    ),
    ...(operation.destinationTxHash
      ? {
          destinationTxHash: operation.destinationTxHash,
          destinationExplorerUrl:
            operation.destinationExplorerUrl ??
            explorerUrl(destinationNetworkId, operation.destinationTxHash)
        }
      : {}),
    ...(operation.statusMessage
      ? { statusMessage: operation.statusMessage }
      : {})
  }
}

async function blockAtOrBefore(
  provider: JsonRpcProvider,
  timestamp: number,
  latest: number
): Promise<number> {
  const latestBlock = await provider.getBlock(latest)
  if (!latestBlock) {
    throw new Error('Destination RPC omitted the latest block during recovery')
  }
  if (latestBlock.timestamp <= timestamp) return latest

  // Step backward exponentially from latest so recent cross-chain transfers
  // bracket the target block in 1-3 RPC calls instead of binary searching from
  // genesis (~25-29 RPC calls).
  let high = latest
  let low = latest
  let step = INITIAL_BACKWARD_SEARCH_STEP
  while (low > 0) {
    const candidate = Math.max(0, low - step)
    const block = await provider.getBlock(candidate)
    if (!block) throw new Error('Destination RPC omitted a block during recovery')
    if (block.timestamp <= timestamp) {
      low = candidate
      break
    }
    high = candidate
    low = candidate
    step *= 2
  }
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    const block = await provider.getBlock(middle)
    if (!block) throw new Error('Destination RPC omitted a block during recovery')
    if (block.timestamp <= timestamp) low = middle
    else high = middle - 1
  }
  return low
}

async function findDestinationLog(input: {
  readonly provider: JsonRpcProvider
  readonly address: string
  readonly topic: string
  readonly guid: string
  readonly recipient: string
  readonly sourceTimestamp: number
  readonly lastScannedBlock?: number
}): Promise<{ readonly log?: Log; readonly lastScannedBlock: number }> {
  const latest = await input.provider.getBlockNumber()
  const start =
    input.lastScannedBlock !== undefined
      ? Math.max(0, input.lastScannedBlock - SCAN_CURSOR_REORG_OVERLAP)
      : await blockAtOrBefore(
          input.provider,
          Math.max(0, input.sourceTimestamp - TIMESTAMP_SAFETY_SECONDS),
          latest
        )
  if (start > latest) {
    return { lastScannedBlock: latest }
  }
  const scanEnd = Math.min(
    latest,
    start + MAX_DESTINATION_SCAN_BLOCKS_PER_POLL - 1
  )
  const recipientTopic = zeroPadValue(getAddress(input.recipient), 32)
  for (
    let fromBlock = start;
    fromBlock <= scanEnd;
    fromBlock += DESTINATION_SCAN_CHUNK
  ) {
    const toBlock = Math.min(scanEnd, fromBlock + DESTINATION_SCAN_CHUNK - 1)
    const logs = await input.provider.getLogs({
      address: getAddress(input.address),
      topics: [input.topic, input.guid, recipientTopic],
      fromBlock,
      toBlock
    })
    if (logs.length > 1) {
      throw new Error('Stargate recovery found duplicate destination deliveries')
    }
    if (logs.length === 1) {
      return { log: logs[0], lastScannedBlock: toBlock }
    }
  }
  return { lastScannedBlock: scanEnd }
}

export function validateStargateV2SourceReceiptFacts(
  receipt: TransactionReceipt,
  operation: UnifiedCrossChainSwapOperation
): {
  readonly guid: string
  readonly amountReceivedAtomic: bigint
} {
  const sourceAsset = getEvmSwapAsset(operation.fromAssetOptionId)
  const destinationAsset = getEvmSwapAsset(operation.toAssetOptionId)
  if (!sourceAsset || !destinationAsset) {
    throw new Error('Stargate operation names an unknown EVM asset')
  }
  const source = getStargateV2Deployment(sourceAsset)
  const destination = getStargateV2Deployment(destinationAsset)
  if (
    !source ||
    !destination ||
    stargateV2GroupForAsset(sourceAsset) !==
      stargateV2GroupForAsset(destinationAsset)
  ) {
    throw new Error('Stargate operation names an unsupported deployment')
  }
  if (operation.sourceTransaction.format !== 'evm-raw-hex') {
    throw new Error('Stargate operation has a non-EVM source transaction')
  }
  const signed = Transaction.from(operation.sourceTransaction.rawTransaction)
  const decoded = inspectStargateV2SourceTransaction({
    sourceAsset,
    destinationAsset,
    sourceAddress: operation.sourceAddress,
    destinationAddress: operation.destinationAddress,
    transaction: signed
  })
  validateStargateV2SendTransaction(
    {
      sourceAsset,
      destinationAsset,
      sourceAddress: operation.sourceAddress,
      destinationAddress: operation.destinationAddress,
      amountInAtomic: BigInt(operation.amountInAtomic),
      sourceAmountOutMinimumAtomic: BigInt(
        operation.sourceAmountOutMinimumAtomic ??
          operation.amountOutMinimumAtomic
      ),
      nativeMessagingFee: decoded.nativeMessagingFee,
      transaction: signed
    },
    { allowLegacyDirect: true }
  )

  let bridgeAmountInAtomic = decoded.bridgeAmountInAtomic
  if (decoded.mode === 'official-oft-wrapper') {
    const wrapperEvents = receipt.logs.flatMap((log) => {
      if (log.address.toLowerCase() !== source.wrapperAddress.toLowerCase()) {
        return []
      }
      try {
        const parsed = source.wrapperInterface.parseLog(log)
        return parsed?.name === 'WrapperFees' ? [parsed] : []
      } catch {
        return []
      }
    })
    if (wrapperEvents.length !== 1) {
      throw new Error('Stargate source receipt has no unique WrapperFees event')
    }
    const wrapperEvent = wrapperEvents[0]
    const wrapperFeeAtomic = BigInt(wrapperEvent.args.wrapperFee)
    const callerFeeAtomic = BigInt(wrapperEvent.args.callerFee)
    const expectedCallerFeeAtomic = proportionalFeeAtomic(
      decoded.grossAmountInAtomic,
      ARX_SWAP_FEE_BASIS_POINTS
    )
    bridgeAmountInAtomic =
      decoded.grossAmountInAtomic - wrapperFeeAtomic - callerFeeAtomic
    if (
      String(wrapperEvent.args.partnerId).toLowerCase() !== '0x0000' ||
      getAddress(String(wrapperEvent.args.token)) !==
        getAddress(sourceAsset.address) ||
      callerFeeAtomic !== expectedCallerFeeAtomic ||
      bridgeAmountInAtomic <= 0n
    ) {
      throw new Error('Stargate WrapperFees event differs from the signed fee intent')
    }
  }
  if (bridgeAmountInAtomic === undefined) {
    throw new Error('Stargate source transaction has no bridge amount')
  }
  const events = receipt.logs.flatMap((log) => {
    if (log.address.toLowerCase() !== source.poolAddress.toLowerCase()) return []
    try {
      const parsed = source.poolInterface.parseLog(log)
      return parsed?.name === 'OFTSent' ? [parsed] : []
    } catch {
      return []
    }
  })
  if (events.length !== 1) {
    throw new Error('Stargate source receipt has no unique OFTSent event')
  }
  const event = events[0]
  if (
    Number(event.args.dstEid) !== destination.endpointId ||
    getAddress(String(event.args.fromAddress)) !==
      getAddress(decoded.expectedPoolCallerAddress) ||
    BigInt(event.args.amountSentLD) !== bridgeAmountInAtomic ||
    BigInt(event.args.amountReceivedLD) <
      BigInt(
        operation.sourceAmountOutMinimumAtomic ??
          operation.amountOutMinimumAtomic
      )
  ) {
    throw new Error('Stargate OFTSent event differs from the persisted intent')
  }
  return {
    guid: String(event.args.guid).toLowerCase(),
    amountReceivedAtomic: BigInt(event.args.amountReceivedLD)
  }
}

export class StargateV2SettlementTracker {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #scanCursors = new Map<string, number>()
  readonly #sourceTimestamps = new Map<string, number>()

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
            operation.version === 2 && operation.providerId === 'stargate'
        )
        .map((operation) => operation.id)
    )
    return (await this.#store.getSwapHistory()).filter(
      (item) => item.providerId === 'stargate' && operationIds.has(item.id)
    )
  }

  async track(
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    if (initial.status !== 'settling') return initial
    const sourceAsset = getEvmSwapAsset(initial.fromAssetOptionId)
    const destinationAsset = getEvmSwapAsset(initial.toAssetOptionId)
    if (
      !sourceAsset ||
      !destinationAsset
    ) {
      throw new Error('Persisted Stargate route names an unsupported asset')
    }
    const source = getStargateV2Deployment(sourceAsset)
    const destination = getStargateV2Deployment(destinationAsset)
    if (!source || !destination || source.group !== destination.group) {
      throw new Error('Persisted Stargate route crosses unrelated pools')
    }
    return withEvmProvider(
      EVM_NETWORKS[sourceAsset.networkId],
      this.#transport,
      async (sourceProvider) => {
        const receipt = await sourceProvider.getTransactionReceipt(
          initial.sourceTransaction.txHash
        )
        if (!receipt) return initial
        const cursorKey = `${initial.id}:${destinationAsset.networkId}`
        if (receipt.status !== 1) {
          this.#scanCursors.delete(cursorKey)
          this.#sourceTimestamps.delete(initial.id)
          const failed: UnifiedCrossChainSwapOperation = {
            ...initial,
            status: 'failed',
            sourceBlockNumber: receipt.blockNumber,
            statusMessage: 'The Stargate source transaction reverted',
            updatedAt: new Date().toISOString(),
            completedAt: new Date().toISOString()
          }
          await this.persist(failed)
          return failed
        }
        const sourceEvent = validateStargateV2SourceReceiptFacts(
          receipt,
          initial
        )
        let sourceTimestamp = this.#sourceTimestamps.get(initial.id)
        if (sourceTimestamp === undefined) {
          const sourceBlock = await sourceProvider.getBlock(receipt.blockNumber)
          if (!sourceBlock) {
            throw new Error('Source RPC omitted the Stargate block')
          }
          sourceTimestamp = sourceBlock.timestamp
          this.#sourceTimestamps.set(initial.id, sourceTimestamp)
        }
        let current = initial
        if (initial.recovery.secondaryId !== sourceEvent.guid) {
          current = {
            ...initial,
            recovery: {
              ...initial.recovery,
              secondaryId: sourceEvent.guid
            },
            sourceBlockNumber: receipt.blockNumber,
            updatedAt: new Date().toISOString()
          }
          await this.persist(current)
        }
        return withEvmProvider(
          EVM_NETWORKS[destinationAsset.networkId],
          this.#transport,
          async (destinationProvider) => {
            const event = destination.poolInterface.getEvent('OFTReceived')
            if (!event) throw new Error('Official Stargate ABI omitted OFTReceived')
            const scan = await findDestinationLog({
              provider: destinationProvider,
              address: destination.poolAddress,
              topic: event.topicHash,
              guid: sourceEvent.guid,
              recipient: initial.destinationAddress,
              sourceTimestamp,
              lastScannedBlock: this.#scanCursors.get(cursorKey)
            })
            this.#scanCursors.set(cursorKey, scan.lastScannedBlock)
            const log = scan.log
            if (!log) return current
            const destinationReceipt = await destinationProvider.getTransactionReceipt(
              log.transactionHash
            )
            if (!destinationReceipt || destinationReceipt.status !== 1) {
              throw new Error('Stargate destination receipt is not confirmed')
            }
            const parsed = destination.poolInterface.parseLog(log)
            const sourceAmountReceivedOnDestination =
              convertStargateV2LocalAmount(
                sourceEvent.amountReceivedAtomic,
                sourceAsset.decimals,
                destinationAsset.decimals
              )
            const destinationMinimum = BigInt(
              initial.sourceAmountOutMinimumAtomic
                ? initial.amountOutMinimumAtomic
                : convertStargateV2LocalAmount(
                    BigInt(initial.amountOutMinimumAtomic),
                    sourceAsset.decimals,
                    destinationAsset.decimals
                  )
            )
            if (
              !parsed ||
              parsed.name !== 'OFTReceived' ||
              String(parsed.args.guid).toLowerCase() !== sourceEvent.guid ||
              Number(parsed.args.srcEid) !== source.endpointId ||
              getAddress(String(parsed.args.toAddress)) !==
                getAddress(initial.destinationAddress) ||
              BigInt(parsed.args.amountReceivedLD) < destinationMinimum ||
              BigInt(parsed.args.amountReceivedLD) !==
                sourceAmountReceivedOnDestination
            ) {
              throw new Error('Stargate destination event differs from the source intent')
            }
            const completed: UnifiedCrossChainSwapOperation = {
              ...current,
              status: 'completed',
              amountOutActual: formatUnits(
                BigInt(parsed.args.amountReceivedLD),
                destinationAsset.decimals
              ),
              destinationTxHash: log.transactionHash,
              destinationExplorerUrl: explorerUrl(
                destinationAsset.networkId,
                log.transactionHash
              ),
              statusMessage:
                'Stargate V2 Taxi delivery verified on the destination chain',
              updatedAt: new Date().toISOString(),
              completedAt: new Date().toISOString()
            }
            this.#scanCursors.delete(cursorKey)
            this.#sourceTimestamps.delete(initial.id)
            await this.persist(completed)
            return completed
          }
        )
      }
    )
  }
}
