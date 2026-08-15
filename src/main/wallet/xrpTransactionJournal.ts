import { formatUnits } from 'ethers'

import type { WalletActivityItem, XrpOutgoingTransaction } from '../../shared/wallet'
import type { BroadcastResult } from '../chains/foundation/adapter'
import type { VerifiedPreparedTransaction } from '../chains/foundation/preparedTransaction'
import {
  decodeXrpTransaction,
  verifyXrpSignedBlob,
  xrpTransactionId
} from '../chains/xrp/codec'
import {
  XRP_CHAIN_ID,
  XRP_DROPS_DECIMALS,
  XRP_NATIVE_ASSET_ID,
  XRP_NETWORKS,
  type XrpPreparedData,
  type XrpTransactionConfirmation
} from '../chains/xrp/types'
import { PublicStateStore } from './publicStateStore'

const UINT32_MAX = 0xffff_ffff

export interface XrpConfirmationRequest {
  networkId: 'xrp-mainnet'
  transactionId: string
  firstLedgerSequence: number
  lastLedgerSequence: number
}

export type ResolveXrpConfirmation = (
  request: XrpConfirmationRequest
) => Promise<XrpTransactionConfirmation>

export interface XrpRebroadcastRequest extends XrpConfirmationRequest {
  signedTransaction: Uint8Array
}

export type RebroadcastXrpSignedTransaction = (
  request: XrpRebroadcastRequest
) => Promise<BroadcastResult>

export interface XrpReconciliationOperations {
  resolveConfirmation: ResolveXrpConfirmation
  rebroadcastSignedTransaction: RebroadcastXrpSignedTransaction
}

function uint32(value: unknown, label: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > UINT32_MAX
  ) {
    throw new Error(`${label} is malformed`)
  }
  return value
}

function canonicalSignedBytes(transaction: XrpOutgoingTransaction): Uint8Array {
  const bytes = Buffer.from(transaction.signedTransaction, 'base64')
  if (
    bytes.byteLength === 0 ||
    bytes.toString('base64') !== transaction.signedTransaction
  ) {
    bytes.fill(0)
    throw new Error('The stored XRP signed transaction is malformed')
  }
  try {
    if (xrpTransactionId(bytes) !== transaction.txid) {
      throw new Error('The stored XRP transaction hash does not match its bytes')
    }
    const decoded = decodeXrpTransaction(bytes)
    if (
      decoded.TransactionType !== 'Payment' ||
      decoded.Account !== transaction.from ||
      decoded.Destination !== transaction.to ||
      decoded.Amount !== transaction.amountAtomic ||
      decoded.Fee !== transaction.feeAmountAtomic ||
      decoded.LastLedgerSequence !== transaction.lastLedgerSequence
    ) {
      throw new Error('The stored XRP transaction metadata does not match its bytes')
    }
    return Uint8Array.from(bytes)
  } finally {
    bytes.fill(0)
  }
}

function transactionStatus(
  status: XrpOutgoingTransaction['status']
): WalletActivityItem['status'] {
  if (status === 'confirmed') return 'confirmed'
  if (status === 'failed') return 'failed'
  return 'pending'
}

export class XrpTransactionJournal {
  readonly #store: PublicStateStore
  readonly #now: () => number
  #reconciliationQueue: Promise<void> = Promise.resolve()
  readonly #activeReconciliations = new Map<string, Promise<void>>()

  constructor(store: PublicStateStore, now: () => number = Date.now) {
    this.#store = store
    this.#now = now
  }

  async checkpointSigned(
    profileId: string,
    verified: VerifiedPreparedTransaction
  ): Promise<XrpOutgoingTransaction> {
    if (
      verified.prepared.chainId !== XRP_CHAIN_ID ||
      verified.prepared.networkId !== 'xrp-mainnet'
    ) {
      throw new Error('Only XRP Ledger Mainnet transactions can enter the XRP journal')
    }
    if (!XRP_NETWORKS['xrp-mainnet'].allowBroadcast) {
      throw new Error('XRP Ledger Mainnet broadcasting is disabled')
    }
    const typed = verified as VerifiedPreparedTransaction<XrpPreparedData>
    const signed = verifyXrpSignedBlob(typed.prepared, typed.signed)
    const firstLedgerSequence = uint32(
      typed.prepared.chainData.firstLedgerSequence,
      'XRP first ledger sequence'
    )
    const lastLedgerSequence = uint32(
      typed.prepared.chainData.lastLedgerSequence,
      'XRP last ledger sequence'
    )
    if (
      firstLedgerSequence > lastLedgerSequence ||
      typed.prepared.intent.assetId !== XRP_NATIVE_ASSET_ID ||
      !typed.prepared.intent.fee ||
      typed.prepared.intent.fee.assetId !== XRP_NATIVE_ASSET_ID
    ) {
      throw new Error('Signed XRP transaction metadata is incomplete')
    }
    const timestamp = new Date(this.#now()).toISOString()
    return await this.#store.upsertXrpTransaction({
      version: 1,
      profileId,
      networkId: 'xrp-mainnet',
      txid: signed.transactionId,
      signedTransaction: Buffer.from(typed.signed.encoded).toString('base64'),
      operation: typed.prepared.operation,
      assetId: 'xrp',
      from: typed.prepared.intent.from,
      to: typed.prepared.intent.to,
      amountAtomic: typed.prepared.intent.amountAtomic,
      feeAmountAtomic: typed.prepared.intent.fee.amountAtomic,
      status: 'signed',
      createdAt: new Date(typed.prepared.createdAtMs).toISOString(),
      updatedAt: timestamp,
      firstLedgerSequence,
      lastLedgerSequence
    })
  }

  async markSubmitted(
    transaction: XrpOutgoingTransaction,
    acceptedAt: string
  ): Promise<XrpOutgoingTransaction> {
    return await this.#store.upsertXrpTransaction({
      ...transaction,
      status: 'submitted',
      acceptedAt,
      updatedAt: acceptedAt,
      ledgerIndex: undefined,
      resultCode: undefined
    })
  }

  async markFailed(
    transaction: XrpOutgoingTransaction
  ): Promise<XrpOutgoingTransaction> {
    return await this.#store.upsertXrpTransaction({
      ...transaction,
      status: 'failed',
      updatedAt: new Date(this.#now()).toISOString()
    })
  }

  async getWalletActivity(
    profileId: string,
    networkId: 'xrp-mainnet'
  ): Promise<WalletActivityItem[]> {
    return (await this.#store.getXrpTransactions(profileId))
      .filter((entry) => entry.networkId === networkId)
      .map((entry): WalletActivityItem => {
        const bytes = canonicalSignedBytes(entry)
        bytes.fill(0)
        return {
          id: entry.txid,
          txid: entry.txid,
          direction: 'sent',
          amount: formatUnits(BigInt(entry.amountAtomic), XRP_DROPS_DECIMALS),
          counterparty: entry.to,
          timestamp: entry.acceptedAt ?? entry.createdAt,
          status: transactionStatus(entry.status)
        }
      })
      .sort((first, second) =>
        (second.timestamp ?? '').localeCompare(first.timestamp ?? '')
      )
  }

  reconcile(
    profileId: string,
    operations: XrpReconciliationOperations
  ): Promise<void> {
    const active = this.#activeReconciliations.get(profileId)
    if (active) return active
    const run = this.#reconciliationQueue.then(() =>
      this.#reconcile(profileId, operations)
    )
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

  async #reconcile(
    profileId: string,
    operations: XrpReconciliationOperations
  ): Promise<void> {
    const unresolved = (await this.#store.getXrpTransactions(profileId)).filter(
      (entry) => entry.status === 'signed' || entry.status === 'submitted'
    )
    await Promise.all(
      unresolved.map(async (entry) => {
        try {
          const bytes = canonicalSignedBytes(entry)
          try {
            const confirmation = await operations.resolveConfirmation({
              networkId: entry.networkId,
              transactionId: entry.txid,
              firstLedgerSequence: entry.firstLedgerSequence,
              lastLedgerSequence: entry.lastLedgerSequence
            })
            if (confirmation.transactionId !== entry.txid) {
              throw new Error('The XRP confirmation hash does not match the journal')
            }
            if (confirmation.state === 'unknown') return
            if (confirmation.state === 'pending') {
              if (
                entry.status !== 'signed' ||
                !XRP_NETWORKS[entry.networkId].allowBroadcast
              ) {
                return
              }
              const rebroadcast = await operations.rebroadcastSignedTransaction({
                networkId: entry.networkId,
                transactionId: entry.txid,
                signedTransaction: bytes,
                firstLedgerSequence: entry.firstLedgerSequence,
                lastLedgerSequence: entry.lastLedgerSequence
              })
              if (rebroadcast.transactionId.toUpperCase() !== entry.txid) {
                throw new Error('The XRP rebroadcast hash does not match the journal')
              }
              await this.markSubmitted(entry, rebroadcast.acceptedAt)
              return
            }
            await this.#store.upsertXrpTransaction({
              ...entry,
              status:
                confirmation.state === 'confirmed' ? 'confirmed' : 'failed',
              updatedAt: new Date(this.#now()).toISOString(),
              ledgerIndex: confirmation.ledgerIndex,
              resultCode: confirmation.resultCode
            })
          } finally {
            bytes.fill(0)
          }
        } catch {
          // Verification and transport ambiguity must not erase a pending row.
        }
      })
    )
  }
}
