import { toChainId } from '@wormhole-foundation/sdk-base'
import { formatUnits, getAddress, Interface } from 'ethers'
import { z } from 'zod'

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
import { getEvmSwapAsset } from './evmSwapConfig'
import {
  getWormholeAutomaticAsset,
  isWormholeAutomaticEvmNetwork
} from './wormholeAutomaticConfig'
import {
  wormholeOperationHistory,
  wormholeTransactionExplorerUrl
} from './wormholeSettlementTracker'
import {
  wormholePorticoAddress,
  wormholePorticoGroupForAsset
} from './wormholePorticoConfig'

const WORMHOLESCAN_OPERATIONS_API =
  'https://api.wormholescan.io/api/v1/operations'
const REQUEST_TIMEOUT_MS = 15_000

// Pinned from @wormhole-foundation/sdk-evm-portico 6.1.4.
const PORTICO_SWAP_FINISHED_TOPIC =
  '0xc2addcb063016f6dc1647fc8cd7206c3436cc4293c4acffe4feac288459ca7fc'

const PORTICO_SWAP_FINISHED = new Interface([
  'event PorticoSwapFinish(bool swapCompleted, uint256 finaluserAmount, uint256 relayerFeeAmount, (bytes32 flags, address finalTokenAddress, address recipientAddress, uint256 canonAssetAmount, uint256 minAmountFinish, uint256 relayerFee) data)'
])

const ERC20_TRANSFER = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])

const wormholescanOperationSchema = z
  .object({
    content: z
      .object({
        payload: z
          .object({
            callerAppId: z.string().max(80).optional(),
            parsedPayload: z
              .object({
                finalTokenAddress: z.string().min(1).max(160),
                minAmountFinish: z.string().regex(/^\d+$/u),
                recipientAddress: z.string().min(1).max(160),
                relayerFee: z.string().regex(/^\d+$/u),
                flagSet: z
                  .object({
                    recipientChain: z.number().int().positive()
                  })
                  .passthrough()
              })
              .passthrough()
          })
          .passthrough()
      })
      .passthrough(),
    sourceChain: z
      .object({
        chainId: z.number().int().positive(),
        from: z.string().min(1).max(160).optional(),
        status: z.string().max(80).optional(),
        transaction: z
          .object({ txHash: z.string().min(32).max(180) })
          .passthrough()
      })
      .passthrough(),
    targetChain: z
      .object({
        chainId: z.number().int().positive(),
        status: z.string().max(80).optional(),
        to: z.string().min(1).max(160).optional(),
        transaction: z
          .object({ txHash: z.string().min(32).max(180) })
          .passthrough()
          .optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough()

const wormholescanEnvelopeSchema = z
  .object({
    operations: z.array(wormholescanOperationSchema).max(20)
  })
  .passthrough()

function exactAddress(left: string, right: string): boolean {
  return getAddress(left).toLowerCase() === getAddress(right).toLowerCase()
}

export class WormholePorticoSettlementTracker {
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
    if (
      !sourceAsset ||
      !destinationAsset ||
      !isWormholeAutomaticEvmNetwork(sourceAsset.networkId) ||
      !isWormholeAutomaticEvmNetwork(destinationAsset.networkId)
    ) {
      throw new Error('Persisted Portico route names an unsupported asset')
    }
    const group = wormholePorticoGroupForAsset(sourceAsset)
    if (!group || group !== wormholePorticoGroupForAsset(destinationAsset)) {
      throw new Error('Persisted Portico route crosses unrelated token groups')
    }
    const url = new URL(WORMHOLESCAN_OPERATIONS_API)
    url.searchParams.set('txHash', initial.sourceTransaction.txHash)
    url.searchParams.set('pageSize', '5')
    const response = await this.#transport.fetch(url.toString(), {
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) return initial
    const operations = wormholescanEnvelopeSchema.parse(await response.json())
    const operation = operations.operations.find(
      (candidate) =>
        candidate.sourceChain.transaction.txHash.toLowerCase() ===
          initial.sourceTransaction.txHash.toLowerCase() &&
        candidate.sourceChain.chainId === toChainId(sourceAsset.chain) &&
        candidate.targetChain?.chainId === toChainId(destinationAsset.chain)
    )
    const target = operation?.targetChain
    const destinationHash = target?.transaction?.txHash
    if (!operation || !target || !destinationHash) return initial

    const payload = operation.content.payload.parsedPayload
    const destinationEvmAsset = getEvmSwapAsset(destinationAsset.optionId)
    if (
      !destinationEvmAsset ||
      payload.flagSet.recipientChain !== toChainId(destinationAsset.chain) ||
      !exactAddress(payload.recipientAddress, initial.destinationAddress) ||
      !exactAddress(payload.finalTokenAddress, destinationEvmAsset.address) ||
      !target.to ||
      !exactAddress(
        target.to,
        wormholePorticoAddress(destinationAsset.chain, group)
      )
    ) {
      throw new Error('Wormholescan returned a Portico operation for another intent')
    }
    const minimumFromMessage =
      BigInt(payload.minAmountFinish) - BigInt(payload.relayerFee)
    if (minimumFromMessage < BigInt(initial.amountOutMinimumAtomic)) {
      throw new Error('Portico destination message is below the reviewed minimum')
    }

    const amount = await withEvmProvider(
      EVM_NETWORKS[destinationAsset.networkId],
      this.#transport,
      async (provider) => {
        const receipt = await provider.getTransactionReceipt(destinationHash)
        if (!receipt || receipt.status !== 1) {
          throw new Error('Portico destination transaction is not confirmed')
        }
        const portico = wormholePorticoAddress(destinationAsset.chain, group)
        let finishEvent:
          | { readonly swapCompleted: boolean; readonly finalUserAmount: bigint }
          | undefined
        for (const log of receipt.logs) {
          if (
            log.address.toLowerCase() !== portico.toLowerCase() ||
            log.topics[0]?.toLowerCase() !== PORTICO_SWAP_FINISHED_TOPIC
          ) {
            continue
          }
          try {
            const parsed = PORTICO_SWAP_FINISHED.parseLog(log)
            if (!parsed || parsed.name !== 'PorticoSwapFinish') continue
            const data = parsed.args.data as {
              readonly finalTokenAddress: string
              readonly recipientAddress: string
            }
            if (
              !exactAddress(
                String(data.recipientAddress),
                initial.destinationAddress
              ) ||
              !exactAddress(
                String(data.finalTokenAddress),
                destinationEvmAsset.address
              )
            ) {
              continue
            }
            finishEvent = {
              swapCompleted: Boolean(parsed.args.swapCompleted),
              finalUserAmount: BigInt(parsed.args.finaluserAmount)
            }
            break
          } catch {
            // Ignore malformed completion logs.
          }
        }
        if (!finishEvent || !finishEvent.swapCompleted) {
          throw new Error('Portico completion event is absent or did not settle the final asset')
        }
        if (destinationAsset.native) {
          if (finishEvent.finalUserAmount < BigInt(initial.amountOutMinimumAtomic)) {
            throw new Error('Portico delivered less than the reviewed minimum')
          }
          return finishEvent.finalUserAmount
        }
        let received = 0n
        for (const log of receipt.logs) {
          if (log.address.toLowerCase() !== destinationAsset.token.toLowerCase()) {
            continue
          }
          try {
            const parsed = ERC20_TRANSFER.parseLog(log)
            if (
              parsed &&
              exactAddress(String(parsed.args.to), initial.destinationAddress)
            ) {
              received += BigInt(parsed.args.value)
            }
          } catch {
            // Other destination-token logs are irrelevant.
          }
        }
        if (received < BigInt(initial.amountOutMinimumAtomic)) {
          throw new Error('Portico delivered less than the reviewed minimum')
        }
        return received
      }
    )

    const completed: UnifiedCrossChainSwapOperation = {
      ...initial,
      status: 'completed',
      amountOutActual: formatUnits(amount, destinationAsset.decimals),
      destinationTxHash: destinationHash,
      destinationExplorerUrl: wormholeTransactionExplorerUrl(
        destinationAsset.networkId,
        destinationHash
      ),
      statusMessage: 'Wormhole Portico delivery verified on the destination chain',
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    }
    await this.persist(completed)
    return completed
  }
}

