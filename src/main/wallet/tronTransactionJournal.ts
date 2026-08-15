import { formatUnits } from 'ethers'

import type {
  TronOutgoingTransaction,
  WalletActivityItem,
  WalletNetworkId
} from '../../shared/wallet'
import type { VerifiedPreparedTransaction } from '../chains/foundation/preparedTransaction'
import { createChainTransport } from '../chains/foundation/transport'
import { decodeTronAddress } from '../chains/tron/address'
import { verifySignedTronTransaction } from '../chains/tron/codec'
import { DEFAULT_TRON_NETWORKS } from '../chains/tron/config'
import { parseTronJson } from '../chains/tron/json'
import { TronNodeClient } from '../chains/tron/nodeClient'
import { parseTronBlockReference } from '../chains/tron/nodeState'
import {
  TRON_ASSET_TRX,
  TRON_ASSET_USDT,
  TRON_CHAIN_ID,
  type TronNetworkConfig
} from '../chains/tron/types'
import type { NetworkTransport } from '../network/transport'
import { PublicStateStore } from './publicStateStore'

const TRANSACTION_ID = /^[0-9a-f]{64}$/u
const DECIMAL_INTEGER = /^(?:0|[1-9][0-9]*)$/u
const EXPIRATION_GRACE_MS = 60_000

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('The TRON node returned a malformed transaction response')
  }
  return value as Record<string, unknown>
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value === undefined ? undefined : asRecord(value)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function safeInteger(value: unknown, label: string): number {
  const text =
    typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : typeof value === 'string' && DECIMAL_INTEGER.test(value)
        ? value
        : undefined
  if (text === undefined) throw new Error(`${label} is malformed`)
  const parsed = Number(text)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label} is outside the safe integer range`)
  }
  return parsed
}

function networkFor(networkId: WalletNetworkId): TronNetworkConfig {
  const network = DEFAULT_TRON_NETWORKS.find(
    (candidate) => candidate.networkId === networkId
  )
  if (!network) throw new Error('TRON transaction journal received an unknown network')
  return network
}

function walletAssetId(assetId: string): TronOutgoingTransaction['assetId'] {
  if (assetId === TRON_ASSET_TRX) return 'trx'
  if (assetId === TRON_ASSET_USDT) return 'usdt'
  throw new Error('TRON transaction journal received an unsupported asset')
}

function transactionStatus(
  status: TronOutgoingTransaction['status']
): WalletActivityItem['status'] {
  if (status === 'confirmed') return 'confirmed'
  if (status === 'failed') return 'failed'
  return 'pending'
}

function confirmationFromResponse(
  response: unknown,
  expectedTxid: string
):
  | {
      status: 'confirmed' | 'failed'
      blockNumber: number
      blockTimestamp?: string
    }
  | undefined {
  const value = asRecord(response)
  if (Object.keys(value).length === 0) return undefined
  const id = optionalString(value.id)?.toLowerCase()
  if (!id || !TRANSACTION_ID.test(id) || id !== expectedTxid) {
    throw new Error('The TRON Solidity node returned a different transaction ID')
  }
  const blockNumber = safeInteger(value.blockNumber, 'TRON confirmation block')
  const receiptResult = optionalString(optionalRecord(value.receipt)?.result)
  const result = optionalString(value.result)
  const failed =
    (receiptResult !== undefined && receiptResult !== 'SUCCESS') ||
    (result !== undefined && result !== 'SUCCESS')
  const timestamp =
    value.blockTimeStamp === undefined
      ? undefined
      : safeInteger(value.blockTimeStamp, 'TRON confirmation timestamp')
  return {
    status: failed ? 'failed' : 'confirmed',
    blockNumber,
    ...(timestamp === undefined
      ? {}
      : { blockTimestamp: new Date(timestamp).toISOString() })
  }
}

function fullNodeKnowsTransaction(response: unknown, expectedTxid: string): boolean {
  const value = asRecord(response)
  if (Object.keys(value).length === 0) return false
  const txid = optionalString(value.txID)?.toLowerCase()
  if (!txid || !TRANSACTION_ID.test(txid) || txid !== expectedTxid) {
    throw new Error('The TRON full node returned a different transaction ID')
  }
  return true
}

export class TronTransactionJournal {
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
    verified: VerifiedPreparedTransaction
  ): Promise<TronOutgoingTransaction> {
    if (verified.prepared.chainId !== TRON_CHAIN_ID) {
      throw new Error('Only TRON transactions can enter the TRON journal')
    }
    const network = networkFor(verified.prepared.networkId as WalletNetworkId)
    if (network.broadcastPolicy === 'disabled') {
      throw new Error('TRON journaling is unavailable while broadcasting is disabled')
    }
    const txid = verified.signed.transactionId?.toLowerCase()
    const transactionId = optionalString(verified.prepared.chainData.transactionId)
      ?.toLowerCase()
    const rawDataHex = optionalString(verified.prepared.chainData.rawDataHex)
    const expirationText = optionalString(
      verified.prepared.chainData.nodeExpirationMs
    )
    if (
      !txid ||
      !TRANSACTION_ID.test(txid) ||
      transactionId !== txid ||
      !rawDataHex ||
      !expirationText ||
      !DECIMAL_INTEGER.test(expirationText) ||
      !verified.prepared.intent.fee
    ) {
      throw new Error('Signed TRON transaction metadata is incomplete')
    }
    decodeTronAddress(verified.prepared.intent.from)
    decodeTronAddress(verified.prepared.intent.to)
    const preparedJson = asRecord(
      parseTronJson(
        new TextDecoder('utf-8', { fatal: true }).decode(
          verified.prepared.signing.payload
        )
      )
    )
    verifySignedTronTransaction({
      encoded: verified.signed.encoded,
      expectedTransactionId: txid,
      expectedRawDataHex: rawDataHex,
      expectedRawData: preparedJson.raw_data
    })
    const expiresAtMs = safeInteger(expirationText, 'TRON node expiration')
    const timestamp = new Date(this.#now()).toISOString()
    return await this.#store.upsertTronTransaction({
      version: 1,
      profileId,
      networkId: network.networkId as TronOutgoingTransaction['networkId'],
      txid,
      signedTransaction: Buffer.from(verified.signed.encoded).toString('base64'),
      operation: verified.prepared.operation,
      assetId: walletAssetId(verified.prepared.intent.assetId),
      from: verified.prepared.intent.from,
      to: verified.prepared.intent.to,
      amountAtomic: verified.prepared.intent.amountAtomic,
      feeAmountAtomic: verified.prepared.intent.fee.amountAtomic,
      status: 'signed',
      createdAt: new Date(verified.prepared.createdAtMs).toISOString(),
      updatedAt: timestamp,
      expiresAt: new Date(expiresAtMs).toISOString()
    })
  }

  async markSubmitted(
    transaction: TronOutgoingTransaction,
    acceptedAt: string
  ): Promise<TronOutgoingTransaction> {
    return await this.#store.upsertTronTransaction({
      ...transaction,
      status: 'submitted',
      acceptedAt,
      updatedAt: acceptedAt,
      blockNumber: undefined,
      blockTimestamp: undefined
    })
  }

  async markFailed(
    transaction: TronOutgoingTransaction
  ): Promise<TronOutgoingTransaction> {
    return await this.#store.upsertTronTransaction({
      ...transaction,
      status: 'failed',
      updatedAt: new Date(this.#now()).toISOString()
    })
  }

  async getWalletActivity(
    profileId: string,
    assetId: TronOutgoingTransaction['assetId'],
    networkId: TronOutgoingTransaction['networkId']
  ): Promise<WalletActivityItem[]> {
    return (await this.#store.getTronTransactions(profileId))
      .filter(
        (entry) => entry.assetId === assetId && entry.networkId === networkId
      )
      .map((entry): WalletActivityItem => ({
        id: entry.txid,
        txid: entry.txid,
        direction: 'sent',
        amount: formatUnits(BigInt(entry.amountAtomic), 6),
        counterparty: entry.to,
        timestamp: entry.acceptedAt ?? entry.createdAt,
        status: transactionStatus(entry.status)
      }))
      .sort((first, second) =>
        (second.timestamp ?? '').localeCompare(first.timestamp ?? '')
      )
  }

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
    const unresolved = (await this.#store.getTronTransactions(profileId)).filter(
      (entry) => entry.status === 'signed' || entry.status === 'submitted'
    )
    await Promise.all(
      unresolved.map(async (entry) => {
        try {
          await this.#reconcileTransaction(entry)
        } catch {
          // A read or verification failure must not erase the durable pending row.
        }
      })
    )
  }

  async #reconcileTransaction(entry: TronOutgoingTransaction): Promise<void> {
    const network = networkFor(entry.networkId)
    const client = new TronNodeClient(createChainTransport(this.#transport), network)
    let confirmationRead = false
    try {
      const response = await client.solidity('gettransactioninfobyid', {
        value: entry.txid
      })
      const confirmation = confirmationFromResponse(response, entry.txid)
      confirmationRead = true
      if (confirmation) {
        await this.#store.upsertTronTransaction({
          ...entry,
          ...confirmation,
          updatedAt: new Date(this.#now()).toISOString()
        })
        return
      }
    } catch {
      // The full node can still prove submission while Solidity catches up.
    }

    let fullNodeRead = false
    try {
      const response = await client.full('gettransactionbyid', {
        value: entry.txid
      })
      fullNodeRead = true
      if (fullNodeKnowsTransaction(response, entry.txid)) {
        if (entry.status === 'signed') {
          await this.markSubmitted(entry, new Date(this.#now()).toISOString())
        }
        return
      }
    } catch {
      return
    }

    const expirationMs = Date.parse(entry.expiresAt)
    if (
      confirmationRead &&
      fullNodeRead &&
      this.#now() >= expirationMs + EXPIRATION_GRACE_MS
    ) {
      const head = parseTronBlockReference(
        await client.solidity('getnowblock')
      )
      if (
        head.timestampMs >=
        BigInt(expirationMs + EXPIRATION_GRACE_MS)
      ) {
        await this.markFailed(entry)
      }
      return
    }
    // The foreground send coordinator owns the initial exact-byte broadcast.
    // Background history reconciliation observes the durable txid but never
    // surprises the user with a new network submission after restart.
  }
}

Object.freeze(TronTransactionJournal.prototype)
