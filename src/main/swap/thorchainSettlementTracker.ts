import { Transaction, ZeroAddress, getAddress } from 'ethers'
import { Transaction as SolanaTransaction } from '@solana/web3.js'
import {
  address as bitcoinAddress,
  payments as bitcoinPayments,
  Transaction as BitcoinTransaction
} from 'bitcoinjs-lib'

import type {
  CrossChainSwapProtocolId,
  CrossChainSwapProviderId,
  SwapAssetOptionId,
  SwapHistoryItem,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { withEvmProvider } from '../wallet/evmRpc'
import { getTransactionExplorerUrl } from '../wallet/explorers'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import type { PublicStateStore } from '../wallet/publicStateStore'
import { createSolanaConnection } from '../wallet/solanaRpc'
import { parseDecimalUnits } from '../wallet/amounts'
import {
  getThorchainAsset,
  getThorchainUnderlyingEvmAsset,
  sameThorchainAddress,
  type ThorchainAsset,
  type ThorchainChain
} from './thorchainConfig'
import { THORCHAIN_ROUTER_INTERFACE } from './thorchainEvmTransaction'
import type {
  ThorchainRuntime,
  ThorchainTransactionSnapshot,
  ThorchainTransactionSources
} from './thorchainRuntime'
import { formatThorchainOutput } from './thorchainValidation'

const BITCOIN_ESPLORA_APIS = Object.freeze([
  'https://blockstream.info/api',
  'https://mempool.space/api'
] as const)
const BITCOIN_EXPLORER_TIMEOUT_MS = 8_000

/** Verify the actual received output when a confirmed payout misses review. */
export async function verifyBitcoinPayout(
  transport: NetworkTransport,
  txHash: string,
  destination: string,
  amountSats: bigint
): Promise<boolean> {
  const hash = normalizedHash(txHash)
  if (!/^[a-f0-9]{64}$/u.test(hash) || amountSats <= 0n) {
    throw new Error('Bitcoin payout verification received an invalid identity')
  }
  const script = bitcoinAddress.toOutputScript(destination)
  let lastError: unknown
  for (const api of BITCOIN_ESPLORA_APIS) {
    try {
      const response = await transport.fetch(`${api}/tx/${hash}/hex`, {
        redirect: 'error', credentials: 'omit',
        signal: AbortSignal.timeout(BITCOIN_EXPLORER_TIMEOUT_MS),
        headers: { Accept: 'text/plain' }
      })
      if (!response.ok) throw new Error(`Bitcoin explorer returned ${response.status}`)
      const raw = (await response.text()).trim()
      if (!/^(?:[a-fA-F0-9]{2})+$/u.test(raw)) throw new Error('Bitcoin explorer returned invalid transaction bytes')
      const transaction = BitcoinTransaction.fromHex(raw)
      if (transaction.getId() !== hash) throw new Error('Bitcoin explorer returned the wrong payout transaction')
      return transaction.outs.reduce(
        (sum, output) => Buffer.from(output.script).equals(Buffer.from(script)) ? sum + output.value : sum,
        0n
      ) === amountSats
    } catch (error) {
      lastError = error
    }
  }
  throw new Error('Bitcoin payout bytes are unavailable through the configured proxy', { cause: lastError })
}

export type BitcoinTransactionStatus =
  | { readonly state: 'not-found' }
  | { readonly state: 'pending' }
  | {
      readonly state: 'confirmed'
      readonly blockHeight: number
      readonly blockHash: string
    }

/**
 * Reads the standard Esplora transaction-status wire through ARX's injected
 * transport. Blockstream is the primary view and mempool.space is a strict
 * failover; a provider outage must not strand THORChain/MAYAChain recovery.
 */
export async function readBitcoinTransactionStatus(
  transport: NetworkTransport,
  txHash: string
): Promise<BitcoinTransactionStatus> {
  const normalized = normalizedHash(txHash)
  if (!/^[a-f0-9]{64}$/u.test(normalized)) {
    throw new Error('Bitcoin confirmation received an invalid transaction id')
  }

  let sawNotFound = false
  let lastError: unknown
  for (const api of BITCOIN_ESPLORA_APIS) {
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(),
      BITCOIN_EXPLORER_TIMEOUT_MS
    )
    try {
      const response = await transport.fetch(
        `${api}/tx/${normalized}/status`,
        {
          redirect: 'error',
          credentials: 'omit',
          signal: controller.signal,
          headers: { Accept: 'application/json' }
        }
      )
      if (response.status === 404) {
        sawNotFound = true
        continue
      }
      if (!response.ok) {
        throw new Error(`Bitcoin explorer returned ${response.status}`)
      }
      const value = (await response.json()) as {
        confirmed?: unknown
        block_height?: unknown
        block_hash?: unknown
      }
      if (typeof value.confirmed !== 'boolean') {
        throw new Error('Bitcoin explorer returned an invalid status')
      }
      if (!value.confirmed) return { state: 'pending' }
      if (
        !Number.isSafeInteger(value.block_height) ||
        (value.block_height as number) <= 0 ||
        typeof value.block_hash !== 'string' ||
        !/^[a-fA-F0-9]{64}$/u.test(value.block_hash)
      ) {
        throw new Error('Bitcoin explorer omitted the confirmed block proof')
      }
      return {
        state: 'confirmed',
        blockHeight: value.block_height as number,
        blockHash: value.block_hash.toLowerCase()
      }
    } catch (error) {
      lastError = error
    } finally {
      clearTimeout(timer)
    }
  }
  if (sawNotFound) return { state: 'not-found' }
  throw new Error(
    'Bitcoin confirmation services are unavailable through the configured route',
    { cause: lastError }
  )
}

export interface ThresholdSettlementRuntime {
  transaction(txHash: string): Promise<ThorchainTransactionSources>
  inboundAddresses(): Promise<readonly (readonly import('@xchainjs/xchain-thornode').InboundAddress[])[]>
}

export interface ThresholdSettlementContext {
  readonly providerId: CrossChainSwapProviderId
  readonly protocol: CrossChainSwapProtocolId
  readonly label: string
  resolveAsset(
    profileId: string,
    optionId: SwapAssetOptionId
  ): Promise<ThorchainAsset | undefined>
  getUnderlyingEvmAsset(asset: ThorchainAsset): ReturnType<
    typeof getThorchainUnderlyingEvmAsset
  >
  sameAddress(chain: ThorchainChain, left: string, right: string): boolean
  formatOutput(amount: bigint, asset: ThorchainAsset): string
}

const THORCHAIN_SETTLEMENT_CONTEXT: ThresholdSettlementContext = {
  providerId: 'thorchain',
  protocol: 'thorchain-swap',
  label: 'THORChain',
  async resolveAsset(_profileId, optionId) {
    return getThorchainAsset(optionId)
  },
  getUnderlyingEvmAsset: getThorchainUnderlyingEvmAsset,
  sameAddress: sameThorchainAddress,
  formatOutput: formatThorchainOutput
}

function normalizedHash(value: string | undefined): string {
  return (value ?? '').replace(/^0x/iu, '').toLowerCase()
}

function canonicalTransactionId(value: string): string {
  return /^(?:0x)?[a-fA-F0-9]{64}$/u.test(value)
    ? value.toLowerCase()
    : value
}

function explorer(
  networkId: UnifiedCrossChainSwapOperation['sourceNetworkId'],
  txHash: string
): string | undefined {
  try {
    return getTransactionExplorerUrl(networkId, txHash)
  } catch {
    return undefined
  }
}

function historyItem(
  operation: UnifiedCrossChainSwapOperation,
  context: ThresholdSettlementContext
): SwapHistoryItem {
  const sourceExplorer = explorer(
    operation.sourceNetworkId,
    operation.sourceTransaction.txHash
  )
  if (!sourceExplorer) {
    throw new Error(`${context.label} source explorer is not configured`)
  }
  return {
    id: operation.id,
    providerId: context.providerId,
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
    explorerUrl: sourceExplorer,
    ...(operation.destinationTxHash
      ? {
          destinationTxHash: operation.destinationTxHash,
          ...(operation.destinationExplorerUrl
            ? { destinationExplorerUrl: operation.destinationExplorerUrl }
            : {})
        }
      : {}),
    ...(operation.statusMessage
      ? { statusMessage: operation.statusMessage }
      : {})
  }
}

function sourceMemo(
  operation: UnifiedCrossChainSwapOperation,
  label: string
): string {
  if (operation.sourceTransaction.format === 'chain-native-reference') {
    let reference: unknown
    try {
      reference = JSON.parse(
        Buffer.from(
          operation.sourceTransaction.rawTransaction,
          'base64'
        ).toString('utf8')
      )
    } catch {
      throw new Error(`Persisted ${label} source reference is malformed`)
    }
    if (
      typeof reference !== 'object' ||
      reference === null ||
      !('memo' in reference) ||
      typeof reference.memo !== 'string'
    ) {
      throw new Error(`Persisted ${label} source reference omitted its memo`)
    }
    return reference.memo
  }
  if (operation.sourceTransaction.format === 'solana-base64') {
    const transaction = SolanaTransaction.from(
      Buffer.from(operation.sourceTransaction.rawTransaction, 'base64')
    )
    const memos = transaction.instructions.flatMap((instruction) =>
      instruction.programId.toBase58() ===
      'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
        ? [Buffer.from(instruction.data).toString('utf8')]
        : []
    )
    if (memos.length !== 1) {
      throw new Error(`Persisted ${label} Solana source has no unique memo`)
    }
    return memos[0]
  }
  if (operation.sourceTransaction.format === 'utxo-hex') {
    const transaction = BitcoinTransaction.fromHex(
      operation.sourceTransaction.rawTransaction
    )
    const memos = transaction.outs.flatMap((output) => {
      const embedded = bitcoinPayments.embed({
        output: Buffer.from(output.script)
      }).data
      return embedded?.length === 1
        ? [Buffer.from(embedded[0]).toString('utf8')]
        : []
    })
    if (memos.length !== 1) {
      throw new Error(`Persisted ${label} Bitcoin source has no unique memo`)
    }
    return memos[0]
  }
  if (operation.sourceTransaction.format !== 'evm-raw-hex') {
    throw new Error(`${label} settlement received an unsupported source`)
  }
  const signed = Transaction.from(operation.sourceTransaction.rawTransaction)
  const parsed = THORCHAIN_ROUTER_INTERFACE.parseTransaction({
    data: signed.data,
    value: signed.value
  })
  if (!parsed || parsed.name !== 'depositWithExpiry') {
    throw new Error(`Persisted ${label} source is not depositWithExpiry`)
  }
  return String(parsed.args.memo)
}

interface ReconciledOutcome {
  readonly reverted: boolean
  readonly finalised: boolean
  readonly outbound?: {
    readonly id: string
    readonly chain: string
    readonly toAddress: string
    readonly asset: string
    readonly amountThorAtomic: bigint
  }
}

function outcome(
  snapshot: ThorchainTransactionSnapshot,
  operation: UnifiedCrossChainSwapOperation,
  sourceAsset: ThorchainAsset,
  destinationAsset: ThorchainAsset,
  context: ThresholdSettlementContext
): ReconciledOutcome {
  const observed =
    snapshot.transaction.observed_tx?.tx ?? snapshot.details.tx?.tx
  if (
    !observed ||
    (sourceAsset.chain === 'SOL'
      ? observed.id !== operation.sourceTransaction.txHash
      : normalizedHash(observed.id) !==
        normalizedHash(operation.sourceTransaction.txHash)) ||
    observed.chain?.toUpperCase() !== sourceAsset.chain ||
    observed.memo !== sourceMemo(operation, context.label)
  ) {
    throw new Error(`${snapshot.endpoint} returned the wrong ${context.label} inbound`)
  }
  const expectedInputThorAtomic = parseDecimalUnits(
    operation.amountIn,
    sourceAsset.protocolSettlement ? sourceAsset.decimals : 8
  )
  const sourceCoins = observed.coins.filter(
    (coin) => coin.asset.toUpperCase() === sourceAsset.poolAsset.toUpperCase()
  )
  if (
    sourceCoins.length !== 1 ||
    BigInt(sourceCoins[0].amount) !== expectedInputThorAtomic
  ) {
    throw new Error(`${snapshot.endpoint} changed the ${context.label} inbound amount`)
  }
  const reverted = snapshot.details.reverted === true
  const expectedChain = reverted ? sourceAsset.chain : destinationAsset.chain
  const expectedAddress = reverted
    ? operation.refundAddress
    : operation.destinationAddress
  const expectedAsset = reverted
    ? sourceAsset.poolAsset
    : destinationAsset.poolAsset
  const candidates = snapshot.details.out_txs.flatMap((transaction) => {
    const coin = transaction.coins.find(
      (candidate) =>
        candidate.asset.toUpperCase() === expectedAsset.toUpperCase()
    )
    return transaction.chain?.toUpperCase() === expectedChain &&
      transaction.to_address !== undefined &&
      context.sameAddress(expectedChain, transaction.to_address, expectedAddress) &&
      transaction.id &&
      coin
      ? [
          {
            id: transaction.id,
            chain: transaction.chain,
            toAddress: transaction.to_address,
            asset: coin.asset,
            amountThorAtomic: BigInt(coin.amount)
          }
        ]
      : []
  })
  if (candidates.length > 1) {
    throw new Error(`${snapshot.endpoint} returned duplicate ${context.label} outbounds`)
  }
  if (!reverted && candidates[0] && destinationAsset.sourceKind !== 'bitcoin') {
    const minimum = operation.protocolAmountOutMinimumAtomic
      ? BigInt(operation.protocolAmountOutMinimumAtomic)
      : parseDecimalUnits(operation.amountOutMinimum, 8)
    if (candidates[0].amountThorAtomic < minimum) {
      throw new Error(`${context.label} outbound is below the persisted price limit`)
    }
  }
  return {
    reverted,
    finalised:
      Number.isSafeInteger(snapshot.details.finalised_height) &&
      (snapshot.details.finalised_height ?? 0) > 0,
    ...(candidates[0] ? { outbound: candidates[0] } : {})
  }
}

function reconcileOutcome(
  snapshots: ThorchainTransactionSources,
  operation: UnifiedCrossChainSwapOperation,
  sourceAsset: ThorchainAsset,
  destinationAsset: ThorchainAsset,
  context: ThresholdSettlementContext
): ReconciledOutcome {
  const left = outcome(
    snapshots[0],
    operation,
    sourceAsset,
    destinationAsset,
    context
  )
  const right = snapshots[1]
    ? outcome(
        snapshots[1],
        operation,
        sourceAsset,
        destinationAsset,
        context
      )
    : undefined
  if (!right) return left
  const leftOutbound = left.outbound
  const rightOutbound = right.outbound
  if (
    left.reverted !== right.reverted ||
    left.finalised !== right.finalised ||
    Boolean(leftOutbound) !== Boolean(rightOutbound) ||
    (leftOutbound &&
      rightOutbound &&
      ((leftOutbound.chain.toUpperCase() === 'SOL'
        ? leftOutbound.id !== rightOutbound.id
        : normalizedHash(leftOutbound.id) !== normalizedHash(rightOutbound.id)) ||
        leftOutbound.chain !== rightOutbound.chain ||
        !context.sameAddress(
          leftOutbound.chain.toUpperCase() as ThorchainChain,
          leftOutbound.toAddress,
          rightOutbound.toAddress
        ) ||
        leftOutbound.asset.toUpperCase() !== rightOutbound.asset.toUpperCase() ||
        leftOutbound.amountThorAtomic !== rightOutbound.amountThorAtomic))
  ) {
    throw new Error(`${context.label} nodes disagree on settlement`)
  }
  return left
}

export class ThorchainSettlementTracker {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #runtime: ThresholdSettlementRuntime
  readonly #context: ThresholdSettlementContext

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    runtime: ThorchainRuntime | ThresholdSettlementRuntime,
    context: ThresholdSettlementContext = THORCHAIN_SETTLEMENT_CONTEXT
  ) {
    this.#transport = transport
    this.#store = store
    this.#runtime = runtime
    this.#context = context
  }

  async persist(operation: UnifiedCrossChainSwapOperation): Promise<void> {
    await this.#store.upsertCrossChainOperation(operation)
    await this.#store.appendSwapHistory(historyItem(operation, this.#context))
  }

  async history(profile: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    const operationIds = new Set(
      (await this.#store.getCrossChainOperations(profile.id))
        .filter(
          (operation) =>
            operation.version === 2 &&
            operation.providerId === this.#context.providerId &&
            operation.protocol === this.#context.protocol
        )
        .map((operation) => operation.id)
    )
    return (await this.#store.getSwapHistory()).filter(
      (item) =>
        item.providerId === this.#context.providerId && operationIds.has(item.id)
    )
  }

  async track(
    initial: UnifiedCrossChainSwapOperation
  ): Promise<UnifiedCrossChainSwapOperation> {
    if (initial.status !== 'settling') return initial
    const [sourceAsset, destinationAsset] = await Promise.all([
      this.#context.resolveAsset(initial.profileId, initial.fromAssetOptionId),
      this.#context.resolveAsset(initial.profileId, initial.toAssetOptionId)
    ])
    if (!sourceAsset || !destinationAsset) {
      throw new Error(`${this.#context.label} settlement received an unsupported operation`)
    }
    const source = await this.#sourceStatus(initial, sourceAsset)
    if (source.status === 'pending') return initial
    if (source.status === 'failed') {
      const failed: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'failed',
        ...(source.blockNumber !== undefined
          ? { sourceBlockNumber: source.blockNumber }
          : {}),
        statusMessage: `The ${this.#context.label} source transaction reverted`,
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.persist(failed)
      return failed
    }
    const result = reconcileOutcome(
      await this.#runtime.transaction(initial.sourceTransaction.txHash),
      initial,
      sourceAsset,
      destinationAsset,
      this.#context
    )
    if (!result.outbound || !result.finalised) return initial
    if (result.reverted) {
      const refunded: UnifiedCrossChainSwapOperation = {
        ...initial,
        status: 'refunded',
        sourceBlockNumber: source.blockNumber,
        refundTxHash: result.outbound.id,
        statusMessage: `${this.#context.label} rejected the swap and returned the source asset`,
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      }
      await this.persist(refunded)
      return refunded
    }
    const destinationTxHash = canonicalTransactionId(result.outbound.id)
    if (!(await this.#verifyDestination(initial, result.outbound.id))) {
      const pending: UnifiedCrossChainSwapOperation = {
        ...initial,
        sourceBlockNumber: source.blockNumber,
        destinationTxHash,
        ...(explorer(destinationAsset.networkId, destinationTxHash)
          ? {
              destinationExplorerUrl: explorer(
                destinationAsset.networkId,
                destinationTxHash
              )!
            }
          : {}),
        statusMessage:
          destinationAsset.chain === 'BTC'
            ? `${this.#context.label} broadcast the Bitcoin payout; waiting for confirmation`
            : `${this.#context.label} broadcast the destination transaction; waiting for confirmation`,
        updatedAt: new Date().toISOString()
      }
      await this.persist(pending)
      return pending
    }
    let completed: UnifiedCrossChainSwapOperation = {
      ...initial,
      status: 'completed',
      sourceBlockNumber: source.blockNumber,
      amountOutActual: this.#context.formatOutput(
        result.outbound.amountThorAtomic,
        destinationAsset
      ),
      destinationTxHash,
      ...(explorer(destinationAsset.networkId, destinationTxHash)
        ? {
            destinationExplorerUrl: explorer(
              destinationAsset.networkId,
              destinationTxHash
            )!
          }
        : {}),
      statusMessage: `${this.#context.label} swap completed on the destination chain`,
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    }
    const reviewedMinimum = initial.protocolAmountOutMinimumAtomic
      ? BigInt(initial.protocolAmountOutMinimumAtomic)
      : parseDecimalUnits(initial.amountOutMinimum, 8)
    if (destinationAsset.sourceKind === 'bitcoin' && result.outbound.amountThorAtomic < reviewedMinimum) {
      // This is a received payment, not authorization for a new transaction.
      // Verify its exact bytes, recipient and amount, then retain the shortfall
      // visibly instead of leaving an irreversible payout pending forever.
      if (!(await verifyBitcoinPayout(this.#transport, destinationTxHash, initial.destinationAddress, result.outbound.amountThorAtomic))) {
        throw new Error('Bitcoin payout does not match the observed recipient and amount')
      }
      completed = { ...completed, statusMessage: `${this.#context.label} swap completed; received ${completed.amountOutActual} BTC, below the reviewed minimum of ${initial.amountOutMinimum} BTC` }
    }
    await this.persist(completed)
    return completed
  }

  async #sourceStatus(
    operation: UnifiedCrossChainSwapOperation,
    sourceAsset: ThorchainAsset
  ): Promise<
    | { readonly status: 'pending' }
    | { readonly status: 'failed'; readonly blockNumber?: number }
    | { readonly status: 'confirmed'; readonly blockNumber: number }
  > {
    if (sourceAsset.sourceKind === 'evm') {
      const network = EVM_NETWORKS[
        sourceAsset.networkId as keyof typeof EVM_NETWORKS
      ]
      if (!network) {
        throw new Error(`${this.#context.label} EVM source network disappeared`)
      }
      const receipt = await withEvmProvider(
        network,
        this.#transport,
        (provider) =>
          provider.getTransactionReceipt(operation.sourceTransaction.txHash)
      )
      if (!receipt) return { status: 'pending' }
      return receipt.status === 1
        ? { status: 'confirmed', blockNumber: receipt.blockNumber }
        : { status: 'failed', blockNumber: receipt.blockNumber }
    }
    if (sourceAsset.sourceKind === 'solana') {
      const status = await createSolanaConnection(
        this.#transport,
        'solana'
      ).getSignatureStatus(operation.sourceTransaction.txHash, {
        searchTransactionHistory: true
      })
      if (!status.value) return { status: 'pending' }
      if (status.value.err !== null) {
        return {
          status: 'failed',
          ...(Number.isSafeInteger(status.context.slot)
            ? { blockNumber: status.context.slot }
            : {})
        }
      }
      return ['confirmed', 'finalized'].includes(
        status.value.confirmationStatus ?? ''
      )
        ? { status: 'confirmed', blockNumber: status.context.slot }
        : { status: 'pending' }
    }
    if (sourceAsset.sourceKind === 'bitcoin') {
      const status = await readBitcoinTransactionStatus(
        this.#transport,
        operation.sourceTransaction.txHash
      )
      if (status.state !== 'confirmed') return { status: 'pending' }
      return {
        status: 'confirmed',
        blockNumber: status.blockHeight
      }
    }
    if (
      sourceAsset.sourceKind === 'utxo-product' ||
      sourceAsset.sourceKind === 'tron' ||
      sourceAsset.sourceKind === 'xrp' ||
      sourceAsset.sourceKind === 'zcash' ||
      sourceAsset.sourceKind === 'protocol-native'
    ) {
      try {
        const snapshots = await this.#runtime.transaction(
          operation.sourceTransaction.txHash
        )
        const heights = snapshots.map(
          (snapshot) => snapshot.details.finalised_height ?? 0
        )
        if (heights.some((height) => !Number.isSafeInteger(height) || height <= 0)) {
          return { status: 'pending' }
        }
        return {
          status: 'confirmed',
          blockNumber: Math.min(...heights)
        }
      } catch {
        return { status: 'pending' }
      }
    }
    throw new Error(`${this.#context.label} source confirmation is not implemented`)
  }

  async #verifyDestination(
    operation: UnifiedCrossChainSwapOperation,
    txHash: string
  ): Promise<boolean> {
    const destinationAsset = await this.#context.resolveAsset(
      operation.profileId,
      operation.toAssetOptionId
    )
    if (!destinationAsset) return false
    if (destinationAsset.sourceKind === 'evm') {
      const evmAsset = this.#context.getUnderlyingEvmAsset(destinationAsset)
      if (!evmAsset) return false
      return withEvmProvider(
        EVM_NETWORKS[evmAsset.networkId],
        this.#transport,
        async (provider) => {
          const inboundResponses = await this.#runtime.inboundAddresses()
          const inbounds = inboundResponses.map((items) =>
            items.find(
              (inbound) =>
                inbound.chain?.toUpperCase() === destinationAsset.chain
            )
          )
          if (
            inbounds.length === 0 ||
            inbounds.some((inbound) => !inbound?.router) ||
            new Set(
              inbounds.map((inbound) => inbound!.router!.toLowerCase())
            ).size !== 1
          ) {
            throw new Error(
              `${this.#context.label} nodes disagree on the destination router`
            )
          }
          const router = getAddress(inbounds[0]!.router!)
          const [receipt, transaction] = await Promise.all([
            provider.getTransactionReceipt(txHash),
            provider.getTransaction(txHash)
          ])
          if (
            !receipt ||
            !transaction ||
            receipt.status !== 1 ||
            transaction.to === null ||
            getAddress(transaction.to) !== router
          ) {
            return false
          }
          const minimum = BigInt(operation.amountOutMinimumAtomic)
          const transfers = receipt.logs.flatMap((log) => {
            if (getAddress(log.address) !== router) return []
            try {
              const parsed = THORCHAIN_ROUTER_INTERFACE.parseLog(log)
              return parsed?.name === 'TransferOut' &&
                getAddress(String(parsed.args.to)) ===
                  getAddress(operation.destinationAddress) &&
                getAddress(String(parsed.args.asset)) ===
                  (evmAsset.native ? ZeroAddress : getAddress(evmAsset.address))
                ? [BigInt(parsed.args.amount)]
                : []
            } catch {
              return []
            }
          })
          return transfers.reduce((sum, value) => sum + value, 0n) >= minimum
        }
      )
    }
    if (destinationAsset.chain === 'BTC') {
      return (
        await readBitcoinTransactionStatus(this.#transport, txHash)
      ).state === 'confirmed'
    }
    if (destinationAsset.chain === 'SOL') {
      const status = await createSolanaConnection(
        this.#transport,
        'solana'
      ).getSignatureStatus(txHash, { searchTransactionHistory: true })
      return (
        status.value?.err === null &&
        ['confirmed', 'finalized'].includes(status.value.confirmationStatus ?? '')
      )
    }
    if (
      destinationAsset.sourceKind === 'utxo-product' ||
      destinationAsset.sourceKind === 'tron' ||
      destinationAsset.sourceKind === 'xrp' ||
      destinationAsset.sourceKind === 'zcash' ||
      destinationAsset.sourceKind === 'protocol-native'
    ) {
      // reconcileOutcome already requires two protocol-node views to agree on the
      // exact outbound hash, asset, amount floor, and wallet address. These
      // chains do not share one credential-free explorer API; shielded Zcash
      // deliberately has no public recipient/amount proof at all. The two
      // independent threshold-node views are the portable settlement authority.
      return txHash.length >= 32
    }
    return false
  }
}
