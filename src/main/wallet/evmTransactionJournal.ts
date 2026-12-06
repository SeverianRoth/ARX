import {
  formatUnits,
  getAddress,
  hexlify,
  id,
  Interface,
  Transaction,
  type TransactionReceipt
} from 'ethers'

import type {
  EvmOutgoingTransaction,
  WalletActivityItem,
  WalletAssetId,
  WalletNetworkId
} from '../../shared/wallet'
import type {
  CustomAssetDefinition,
  CustomEvmNetworkDefinition,
  WalletAssetKey,
  WalletNetworkKey
} from '../../shared/assets'
import type { VerifiedPreparedTransaction } from '../chains/foundation/preparedTransaction'
import type { NetworkTransport } from '../network/transport'
import {
  assertEvmBroadcastEnabled,
  getEvmNetworkConfig,
  getEvmNetworkConfigByChainId,
  isEvmBroadcastEnabled,
  type WalletIntegratedEvmNetworkConfig
} from './evmNetworks'
import { withEvmProvider } from './evmRpc'
import { PublicStateStore } from './publicStateStore'

const EVM_HASH = /^0x[a-fA-F0-9]{64}$/u
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u
const REORG_RECHECK_BLOCKS = 64
const ERC20_INTERFACE = new Interface([
  'function transfer(address,uint256) returns (bool)'
])
const ERC20_TRANSFER_TOPIC = id('Transfer(address,address,uint256)').toLowerCase()
const JOURNALED_BUILTIN_ASSET_IDS = new Set<WalletAssetId>([
  'eth',
  'usdt',
  'usdc',
  'dai',
  'bnb',
  'pol',
  'avax',
  'hype',
  'xpl',
  'mon'
])

type IntegratedEvmNetworkId = Extract<
  EvmOutgoingTransaction['networkId'],
  WalletNetworkId
>
type CustomNetworkSnapshot = NonNullable<
  EvmOutgoingTransaction['customNetwork']
>
type CustomTokenSnapshot = NonNullable<EvmOutgoingTransaction['customToken']>

type JournalNetwork =
  | {
      readonly custom: false
      readonly config: WalletIntegratedEvmNetworkConfig
      readonly networkId: IntegratedEvmNetworkId
      readonly name: string
      readonly chainId: number
      readonly rpcUrls: readonly string[]
      readonly nativeAssetId: string
      readonly nativeSymbol: string
      readonly nativeDecimals: number
      readonly broadcastEnabled: boolean
    }
  | {
      readonly custom: true
      readonly networkId: CustomNetworkSnapshot['networkId']
      readonly name: string
      readonly chainId: number
      readonly rpcUrls: readonly [string]
      readonly nativeAssetId: string
      readonly nativeSymbol: string
      readonly nativeDecimals: 18
      readonly broadcastEnabled: true
      readonly snapshot: CustomNetworkSnapshot
    }

function asIntegratedNetwork(
  networkId: string
): WalletIntegratedEvmNetworkConfig {
  const network = getEvmNetworkConfig(networkId)
  if (!network) {
    throw new Error('EVM transaction journal received an unsupported network')
  }
  return network
}

function integratedJournalNetwork(
  networkId: string
): JournalNetwork {
  const config = asIntegratedNetwork(networkId)
  return {
    custom: false,
    config,
    networkId: config.networkId as IntegratedEvmNetworkId,
    name: config.name,
    chainId: config.chainId,
    rpcUrls: config.rpcUrls,
    nativeAssetId: config.nativeAssetId,
    nativeSymbol: config.nativeSymbol,
    nativeDecimals: config.nativeDecimals,
    broadcastEnabled: isEvmBroadcastEnabled(config)
  }
}

function customJournalNetwork(
  network: CustomEvmNetworkDefinition | CustomNetworkSnapshot
): JournalNetwork {
  const networkId = ('id' in network ? network.id : network.networkId) as
    CustomNetworkSnapshot['networkId']
  if (!networkId.startsWith('custom-evm-')) {
    throw new Error('Custom EVM journal network ID is invalid')
  }
  if (getEvmNetworkConfigByChainId(network.chainId)) {
    throw new Error('Custom EVM journal chain ID collides with a built-in network')
  }
  const snapshot: CustomNetworkSnapshot = {
    networkId,
    name: network.name,
    chainId: network.chainId,
    rpcUrl: network.rpcUrl,
    nativeSymbol: network.nativeSymbol
  }
  return {
    custom: true,
    networkId,
    name: snapshot.name,
    chainId: snapshot.chainId,
    rpcUrls: [snapshot.rpcUrl],
    nativeAssetId: `evm:native:${snapshot.chainId}`,
    nativeSymbol: snapshot.nativeSymbol,
    nativeDecimals: 18,
    broadcastEnabled: true,
    snapshot
  }
}

function journalNetworkForEntry(
  entry: EvmOutgoingTransaction
): JournalNetwork {
  return entry.customNetwork
    ? customJournalNetwork(entry.customNetwork)
    : integratedJournalNetwork(entry.networkId)
}

function journalToken(
  network: JournalNetwork,
  assetId: string,
  customAsset?: CustomAssetDefinition
): CustomTokenSnapshot | undefined {
  if (assetId.startsWith('custom-')) {
    if (
      !customAsset ||
      customAsset.id !== assetId ||
      customAsset.networkId !== network.networkId
    ) {
      throw new Error('Custom EVM journal asset identity is unavailable')
    }
    if (customAsset.protocol === 'evm-native') {
      if (
        !network.custom ||
        customAsset.adapterAssetId !== network.nativeAssetId ||
        customAsset.decimals !== network.nativeDecimals ||
        customAsset.symbol !== network.nativeSymbol
      ) {
        throw new Error('Custom EVM journal native asset is inconsistent')
      }
      return undefined
    }
    if (customAsset.protocol !== 'evm-erc20') {
      throw new Error('Custom EVM journal protocol is unsupported')
    }
    const contractAddress = customAsset.metadata.contractAddress
    if (
      !contractAddress ||
      customAsset.adapterAssetId.toLowerCase() !==
        `evm:erc20:${contractAddress.toLowerCase()}`
    ) {
      throw new Error('Custom EVM journal token contract is inconsistent')
    }
    return {
      address: getAddress(contractAddress.toLowerCase()),
      symbol: customAsset.symbol,
      decimals: customAsset.decimals
    }
  }
  if (customAsset) {
    throw new Error('Built-in EVM assets cannot carry custom token metadata')
  }
  if (network.custom) {
    throw new Error('Custom EVM networks require an explicit custom token')
  }
  if (!JOURNALED_BUILTIN_ASSET_IDS.has(assetId as WalletAssetId)) {
    throw new Error('EVM transaction journal received an unsupported asset')
  }
  if (assetId === network.nativeAssetId) return undefined
  const configured = network.config.tokens[assetId as WalletAssetId]
  if (!configured) {
    throw new Error('Journal transaction asset is not configured on its network')
  }
  return {
    address: configured.address,
    symbol: assetId.toUpperCase(),
    decimals: configured.decimals
  }
}

function replacementMetadata(
  transaction: VerifiedPreparedTransaction
): {
  operation?: 'speed-up' | 'cancel'
  replacesTxHash?: string
} {
  const value = transaction.prepared.chainData.replacement
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {}
  }
  const metadata = value as Readonly<Record<string, unknown>>
  const action = metadata.action
  const originalTxHash = metadata.originalTxHash
  if (
    (action !== 'speed-up' && action !== 'cancel') ||
    typeof originalTxHash !== 'string' ||
    !EVM_HASH.test(originalTxHash)
  ) {
    throw new Error('Prepared EVM replacement metadata is malformed')
  }
  return {
    operation: action,
    replacesTxHash: originalTxHash.toLowerCase()
  }
}

function transactionStatus(
  status: EvmOutgoingTransaction['status']
): WalletActivityItem['status'] {
  if (status === 'confirmed') return 'confirmed'
  if (status === 'failed') return 'failed'
  if (status === 'replaced') return 'replaced'
  return 'pending'
}

function journalTokenForEntry(
  network: JournalNetwork,
  transaction: EvmOutgoingTransaction
): CustomTokenSnapshot | undefined {
  if (transaction.customToken) return transaction.customToken
  if (network.custom) {
    if (transaction.assetId.startsWith('custom-')) return undefined
    throw new Error('Custom EVM journal asset metadata is unavailable')
  }
  if (transaction.assetId === network.nativeAssetId) return undefined
  const token = network.config.tokens[transaction.assetId as WalletAssetId]
  if (!token) {
    throw new Error('Journal transaction asset is not configured on its network')
  }
  return {
    address: token.address,
    symbol: transaction.assetId.toUpperCase(),
    decimals: token.decimals
  }
}

function transactionDecimals(transaction: EvmOutgoingTransaction): number {
  const network = journalNetworkForEntry(transaction)
  return (
    journalTokenForEntry(network, transaction)?.decimals ??
    network.nativeDecimals
  )
}

const MAX_SIGNED_RECOVERY_AGE_MS = 15 * 60_000

function receiptConfirmsJournalIntent(
  receipt: TransactionReceipt,
  network: JournalNetwork,
  transaction: EvmOutgoingTransaction
): boolean {
  if (receipt.status !== 1) return false
  if (transaction.operation === 'cancel') return true
  const token = journalTokenForEntry(network, transaction)
  if (!token) return true
  const fromTopic = `0x${transaction.from.slice(2).padStart(64, '0')}`.toLowerCase()
  const toTopic = `0x${transaction.to.slice(2).padStart(64, '0')}`.toLowerCase()
  const amount = BigInt(transaction.amountAtomic)
  return receipt.logs.some((log) => {
    try {
      if (
        log.address.toLowerCase() !== token.address.toLowerCase() ||
        log.topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC ||
        log.topics[1]?.toLowerCase() !== fromTopic ||
        log.topics[2]?.toLowerCase() !== toTopic
      ) {
        return false
      }
      const transferred = BigInt(log.data)
      // Allow exact matches and fee-on-transfer/rebasing tokens where a
      // confirmed receipt delivers a strictly positive amount <= requested.
      return amount === 0n
        ? transferred === 0n
        : transferred > 0n && transferred <= amount
    } catch {
      return false
    }
  })
}

function sameHash(first: string, second: string): boolean {
  return first.toLowerCase() === second.toLowerCase()
}

function assertSignedIntent(
  transaction: Transaction,
  token: CustomTokenSnapshot | undefined,
  nativeAsset: boolean,
  operation: EvmOutgoingTransaction['operation'],
  intent: VerifiedPreparedTransaction['prepared']['intent'],
  walletConnectUnsignedPayload?: Uint8Array
): void {
  const amount = BigInt(intent.amountAtomic)
  if (walletConnectUnsignedPayload) {
    if (
      operation !== 'send' ||
      token ||
      !nativeAsset ||
      transaction.to?.toLowerCase() !== intent.to.toLowerCase() ||
      transaction.value !== amount ||
      transaction.unsignedSerialized.toLowerCase() !==
        hexlify(walletConnectUnsignedPayload).toLowerCase()
    ) {
      throw new Error(
        'Signed WalletConnect transaction does not match its exact reviewed bytes'
      )
    }
  } else if (operation === 'cancel') {
    if (
      transaction.to?.toLowerCase() !== intent.from.toLowerCase() ||
      intent.to.toLowerCase() !== intent.from.toLowerCase() ||
      amount !== 0n ||
      transaction.value !== 0n ||
      transaction.data !== '0x'
    ) {
      throw new Error('Signed EVM cancellation does not match its journal intent')
    }
  } else if (!token && nativeAsset) {
    if (
      transaction.to?.toLowerCase() !== intent.to.toLowerCase() ||
      transaction.value !== amount ||
      transaction.data !== '0x'
    ) {
      throw new Error('Signed native EVM transfer does not match its journal intent')
    }
  } else {
    const expectedData = token
      ? ERC20_INTERFACE.encodeFunctionData('transfer', [intent.to, amount])
      : undefined
    if (
      !token ||
      transaction.to?.toLowerCase() !== token.address.toLowerCase() ||
      transaction.value !== 0n ||
      transaction.data.toLowerCase() !== expectedData?.toLowerCase()
    ) {
      throw new Error('Signed ERC-20 transfer does not match its journal intent')
    }
  }

  const feePerGas = transaction.gasPrice ?? transaction.maxFeePerGas
  if (
    feePerGas === null ||
    !intent.fee ||
    transaction.gasLimit * feePerGas !== BigInt(intent.fee.amountAtomic)
  ) {
    throw new Error('Signed EVM maximum fee does not match its journal intent')
  }
}

export class EvmTransactionJournal {
  readonly #store: PublicStateStore
  readonly #transport: NetworkTransport
  readonly #now: () => number
  #reconciliationQueue: Promise<void> = Promise.resolve()
  readonly #activeReconciliations = new Map<string, Promise<void>>()

  constructor(
    store: PublicStateStore,
    transport: NetworkTransport,
    now: () => number = Date.now
  ) {
    this.#store = store
    this.#transport = transport
    this.#now = now
  }

  async checkpointSigned(
    profileId: string,
    verified: VerifiedPreparedTransaction,
    customAsset?: CustomAssetDefinition,
    customNetwork?: CustomEvmNetworkDefinition
  ): Promise<EvmOutgoingTransaction> {
    if (verified.prepared.chainId !== 'evm') {
      throw new Error('Only EVM transactions can enter the EVM journal')
    }
    const network = customNetwork
      ? customJournalNetwork(customNetwork)
      : integratedJournalNetwork(verified.prepared.networkId)
    if (network.networkId !== verified.prepared.networkId) {
      throw new Error('EVM transaction journal received the wrong network identity')
    }
    if (network.custom) {
      if (!network.broadcastEnabled) {
        throw new Error('Custom EVM broadcasting is disabled')
      }
    } else {
      assertEvmBroadcastEnabled(network.config)
    }
    const rawTransaction = hexlify(verified.signed.encoded)
    const decoded = Transaction.from(rawTransaction)
    const txHash = decoded.hash
    const preparedAssetId = verified.prepared.intent.assetId
    if (
      customAsset &&
      preparedAssetId.toLowerCase() !== customAsset.adapterAssetId.toLowerCase()
    ) {
      throw new Error('Prepared custom EVM token identity does not match the catalog')
    }
    const assetId = (customAsset?.id ?? preparedAssetId) as
      EvmOutgoingTransaction['assetId']
    const token = journalToken(network, assetId, customAsset)
    const nativeAsset =
      preparedAssetId === network.nativeAssetId ||
      customAsset?.protocol === 'evm-native'
    const replacement = replacementMetadata(verified)
    const operation =
      replacement.operation ??
      (verified.prepared.operation === 'sweep' ? 'sweep' : 'send')
    if (
      !txHash ||
      !verified.signed.transactionId ||
      !sameHash(txHash, verified.signed.transactionId) ||
      decoded.chainId !== BigInt(network.chainId) ||
      decoded.from?.toLowerCase() !==
        verified.prepared.intent.from.toLowerCase() ||
      !EVM_ADDRESS.test(verified.prepared.intent.from) ||
      !EVM_ADDRESS.test(verified.prepared.intent.to) ||
      !verified.prepared.intent.fee
    ) {
      throw new Error('Signed EVM transaction does not match its journal intent')
    }
    assertSignedIntent(
      decoded,
      token,
      nativeAsset,
      operation,
      verified.prepared.intent,
      verified.prepared.chainData.walletConnect === undefined
        ? undefined
        : verified.prepared.signing.payload
    )
    const timestamp = new Date(this.#now()).toISOString()
    return this.#store.upsertEvmTransaction({
      version: 1,
      profileId,
      networkId: network.networkId,
      txHash: txHash.toLowerCase(),
      rawTransaction,
      operation,
      assetId,
      from: verified.prepared.intent.from,
      to: verified.prepared.intent.to,
      amountAtomic: verified.prepared.intent.amountAtomic,
      feeAmountAtomic: verified.prepared.intent.fee.amountAtomic,
      nonce: decoded.nonce,
      status: 'signed',
      createdAt: new Date(verified.prepared.createdAtMs).toISOString(),
      updatedAt: timestamp,
      ...(network.custom ? { customNetwork: network.snapshot } : {}),
      ...(assetId.startsWith('custom-') && token
        ? { customToken: token }
        : {}),
      ...replacement
    })
  }

  async markSubmitted(
    profileId: string,
    txHash: string,
    acceptedAt: string
  ): Promise<EvmOutgoingTransaction> {
    return this.#store.markEvmTransactionSubmitted(
      profileId,
      txHash,
      acceptedAt
    )
  }

  async markFailed(
    entry: EvmOutgoingTransaction
  ): Promise<EvmOutgoingTransaction> {
    return this.#store.upsertEvmTransaction({
      ...entry,
      status: 'failed',
      updatedAt: new Date(this.#now()).toISOString(),
      blockNumber: undefined,
      blockHash: undefined,
      reorgedFrom: undefined
    })
  }

  async getTransaction(
    profileId: string,
    txHash: string
  ): Promise<EvmOutgoingTransaction | undefined> {
    if (!EVM_HASH.test(txHash)) return undefined
    return (await this.#store.getEvmTransactions(profileId)).find((entry) =>
      sameHash(entry.txHash, txHash)
    )
  }

  async getWalletActivity(
    profileId: string,
    assetId: WalletAssetKey,
    networkId: WalletNetworkKey
  ): Promise<WalletActivityItem[]> {
    const entries = (await this.#store.getEvmTransactions(profileId)).filter(
      (entry) => entry.assetId === assetId && entry.networkId === networkId
    )
    return entries
      .map((entry): WalletActivityItem => ({
        id: entry.txHash,
        txid: entry.txHash,
        direction: entry.operation === 'cancel' ? 'self' : 'sent',
        amount: formatUnits(BigInt(entry.amountAtomic), transactionDecimals(entry)),
        counterparty: entry.to,
        timestamp: entry.acceptedAt ?? entry.createdAt,
        status: transactionStatus(entry.status),
        replaceable:
          !entry.customNetwork &&
          !entry.customToken &&
          (entry.operation === 'send' || entry.operation === 'speed-up') &&
          (entry.status === 'signed' ||
            entry.status === 'submitted' ||
            (entry.status === 'reorged' &&
              entry.reorgedFrom !== 'failed'))
      }))
      .sort((first, second) =>
        (second.timestamp ?? '').localeCompare(first.timestamp ?? '')
      )
  }

  /**
   * Reconciles durable checkpoints without making wallet startup depend on an
   * available node. Eligible missing unresolved transactions are rebroadcast
   * from their exact signed bytes under the active network policy.
   */
  reconcile(profileId: string): Promise<void> {
    const active = this.#activeReconciliations.get(profileId)
    if (active) return active
    const run = this.#reconciliationQueue.then(() => this.#reconcile(profileId))
    this.#reconciliationQueue = run.catch(() => undefined)
    this.#activeReconciliations.set(profileId, run)
    void run.then(
      () => {
        if (this.#activeReconciliations.get(profileId) === run) {
          this.#activeReconciliations.delete(profileId)
        }
      },
      () => {
        if (this.#activeReconciliations.get(profileId) === run) {
          this.#activeReconciliations.delete(profileId)
        }
      }
    )
    return run
  }

  async #reconcile(profileId: string): Promise<void> {
    const entries = await this.#store.getEvmTransactions(profileId)
    const byNetwork = new Map<string, EvmOutgoingTransaction[]>()
    for (const entry of entries) {
      const current = byNetwork.get(entry.networkId) ?? []
      current.push(entry)
      byNetwork.set(entry.networkId, current)
    }

    await Promise.all(
      [...byNetwork].map(async ([networkId, networkEntries]) => {
        let network: JournalNetwork
        try {
          network = journalNetworkForEntry(networkEntries[0])
          if (
            network.networkId !== networkId ||
            networkEntries.some((entry) => {
              const candidate = journalNetworkForEntry(entry)
              journalTokenForEntry(candidate, entry)
              return (
                candidate.chainId !== network.chainId ||
                candidate.rpcUrls.join('\u0000') !==
                  network.rpcUrls.join('\u0000')
              )
            })
          ) {
            return
          }
        } catch {
          return
        }
        const missingBroadcasts: EvmOutgoingTransaction[] = []
        try {
          await withEvmProvider(
            network,
            this.#transport,
            async (provider) => {
              const head = await provider.getBlockNumber()
              for (const entry of networkEntries) {
                if (entry.status === 'replaced') {
                  const replacement = networkEntries.find(
                    (candidate) =>
                      entry.replacedByTxHash &&
                      sameHash(candidate.txHash, entry.replacedByTxHash)
                  )
                  if (replacement?.status === 'confirmed') continue
                }
                if (
                  (entry.status === 'confirmed' || entry.status === 'failed') &&
                  entry.blockNumber !== undefined &&
                  head - entry.blockNumber > REORG_RECHECK_BLOCKS
                ) {
                  continue
                }

                const receipt = await provider.getTransactionReceipt(entry.txHash)
                if (receipt) {
                  await this.#store.upsertEvmTransaction({
                    ...entry,
                    status: receiptConfirmsJournalIntent(
                      receipt,
                      network,
                      entry
                    )
                      ? 'confirmed'
                      : 'failed',
                    updatedAt: new Date(this.#now()).toISOString(),
                    blockNumber: receipt.blockNumber,
                    blockHash: receipt.blockHash,
                    reorgedFrom: undefined
                  })
                  continue
                }

                if (entry.status === 'replaced') continue
                const remote = await provider.getTransaction(entry.txHash)
                if (remote) {
                  if (
                    entry.status !== 'submitted' ||
                    entry.blockNumber !== undefined ||
                    entry.blockHash !== undefined ||
                    entry.reorgedFrom !== undefined
                  ) {
                    await this.#store.upsertEvmTransaction({
                      ...entry,
                      status: 'submitted',
                      updatedAt: new Date(this.#now()).toISOString(),
                      blockNumber: undefined,
                      blockHash: undefined,
                      reorgedFrom: undefined
                    })
                  }
                  continue
                }

                if (entry.status === 'confirmed' || entry.status === 'failed') {
                  await this.#store.upsertEvmTransaction({
                    ...entry,
                    status: 'reorged',
                    updatedAt: new Date(this.#now()).toISOString(),
                    blockNumber: undefined,
                    blockHash: undefined,
                    reorgedFrom: entry.status
                  })
                  continue
                }

                const confirmedNonce = await provider.getTransactionCount(
                  entry.from,
                  'latest'
                )
                if (confirmedNonce > entry.nonce) {
                  await this.#store.upsertEvmTransaction({
                    ...entry,
                    status: 'replaced',
                    updatedAt: new Date(this.#now()).toISOString(),
                    blockNumber: undefined,
                    blockHash: undefined,
                    reorgedFrom: undefined
                  })
                  continue
                }

                if (
                  entry.status === 'signed' ||
                  entry.status === 'submitted' ||
                  (entry.status === 'reorged' &&
                    entry.reorgedFrom !== 'failed')
                ) {
                  if (entry.status === 'signed') {
                    const createdAtMs = Date.parse(entry.createdAt)
                    if (
                      Number.isFinite(createdAtMs) &&
                      this.#now() - createdAtMs > MAX_SIGNED_RECOVERY_AGE_MS
                    ) {
                      await this.markFailed(entry)
                      continue
                    }
                  }
                  missingBroadcasts.push(entry)
                }
              }
            }
          )
        } catch {
          return
        }

        // Deduplicate by (from, nonce) so competing speed-up/cancel transactions
        // for the same nonce are never simultaneously rebroadcast.
        const latestByNonce = new Map<string, EvmOutgoingTransaction>()
        for (const entry of missingBroadcasts) {
          const nonceKey = `${entry.from.toLowerCase()}:${entry.nonce}`
          const existing = latestByNonce.get(nonceKey)
          if (
            !existing ||
            entry.createdAt.localeCompare(existing.createdAt) > 0
          ) {
            latestByNonce.set(nonceKey, entry)
          }
        }
        for (const entry of latestByNonce.values()) {
          await this.#recoverSigned(network, entry)
        }
      })
    )
  }

  async #recoverSigned(
    network: JournalNetwork,
    entry: EvmOutgoingTransaction
  ): Promise<void> {
    try {
      if (network.custom) {
        if (!network.broadcastEnabled) throw new Error('Custom EVM recovery is disabled')
      } else {
        assertEvmBroadcastEnabled(network.config)
      }
      const signed = Transaction.from(entry.rawTransaction)
      if (
        !signed.hash ||
        !sameHash(signed.hash, entry.txHash) ||
        signed.chainId !== BigInt(network.chainId) ||
        signed.from?.toLowerCase() !== entry.from.toLowerCase()
      ) {
        throw new Error('Recovered EVM bytes do not match their journal identity')
      }
      const txHash = await withEvmProvider(
        network,
        this.#transport,
        async (provider) =>
          (await provider.broadcastTransaction(entry.rawTransaction)).hash
      )
      if (!sameHash(txHash, entry.txHash)) {
        throw new Error('Recovered EVM broadcast returned the wrong hash')
      }
      await this.markSubmitted(
        entry.profileId,
        entry.txHash,
        new Date(this.#now()).toISOString()
      )
    } catch {
      // Keep the exact signed checkpoint for a later proxy/RPC recovery pass.
    }
  }
}
