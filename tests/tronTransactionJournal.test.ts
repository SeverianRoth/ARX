import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  createPreparedTransaction,
  verifySignedPreparedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import type { NetworkTransport } from '../src/main/network/transport'
import {
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { TronTransactionJournal } from '../src/main/wallet/tronTransactionJournal'
import { TRON_SIGNED_FORMAT } from '../src/main/chains/tron/walletCoreCodec'
import {
  signedTrxTransaction,
  TRON_SOURCE,
  TRON_TRANSACTION_RECIPIENT,
  TRON_VECTOR_NOW,
  TRX_RAW_DATA_HEX,
  TRX_TRANSACTION_ID,
  unsignedTrxTransaction
} from './chains/tron/fixtures'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
type NodeState = 'missing' | 'submitted' | 'confirmed' | 'failed'

class TronJournalTransport implements NetworkTransport {
  state: NodeState = 'missing'
  broadcasts = 0

  async fetch(input: string): Promise<Response> {
    const path = new URL(input).pathname
    if (path.endsWith('/walletsolidity/gettransactioninfobyid')) {
      if (this.state === 'confirmed' || this.state === 'failed') {
        return Response.json({
          id: TRX_TRANSACTION_ID,
          blockNumber: 123,
          blockTimeStamp: TRON_VECTOR_NOW + 6_000,
          receipt:
            this.state === 'failed'
              ? { result: 'OUT_OF_BANDWIDTH' }
              : { net_usage: 267 }
        })
      }
      return Response.json({})
    }
    if (path.endsWith('/wallet/gettransactionbyid')) {
      return Response.json(
        this.state === 'submitted' ? signedTrxTransaction() : {}
      )
    }
    if (path.endsWith('/walletsolidity/getnowblock')) {
      return Response.json({
        blockID: '1'.repeat(64),
        block_header: {
          raw_data: {
            number: 124,
            timestamp: 1_539_331_539_000
          }
        }
      })
    }
    if (path.endsWith('/wallet/broadcasttransaction')) {
      this.broadcasts += 1
      this.state = 'submitted'
      return Response.json({ result: true, txid: TRX_TRANSACTION_ID })
    }
    throw new Error(`Unexpected TRON journal request ${path}`)
  }

  async getEthersUrl(): Promise<never> {
    throw new Error('Ethers transport is forbidden in TRON journal tests')
  }

  async connectTls(): Promise<never> {
    throw new Error('Direct TLS is forbidden in TRON journal tests')
  }
}

function verifiedFixture() {
  const prepared = createPreparedTransaction({
    chainId: 'tron',
    networkId: 'tron-mainnet',
    operation: 'send',
    createdAtMs: TRON_VECTOR_NOW,
    expiresAtMs: TRON_VECTOR_NOW + 60_000,
    intent: {
      from: TRON_SOURCE.base58,
      to: TRON_TRANSACTION_RECIPIENT.base58,
      assetId: 'tron:trx',
      amountAtomic: '2000000',
      fee: {
        assetId: 'tron:trx',
        amountAtomic: '0',
        maximum: true
      },
      warnings: []
    },
    signing: {
      engine: 'wallet-core',
      format: 'tron-wallet-core-signing-input-v1',
      signedFormat: TRON_SIGNED_FORMAT,
      key: { id: 'fixture-profile', kind: 'vault-profile' },
      payload: new TextEncoder().encode(JSON.stringify(unsignedTrxTransaction()))
    },
    chainData: {
      transactionId: TRX_TRANSACTION_ID,
      rawDataHex: TRX_RAW_DATA_HEX,
      refBlockBytes: '7b3b',
      refBlockHash: 'b21ace8d6ac20e7e',
      nodeExpirationMs: '1539331479000',
      transactionType: 'TransferContract',
      feeLimitAtomic: '0',
      bandwidthBytes: '267',
      recipientActivated: true
    }
  })
  return verifySignedPreparedTransaction(
    prepared,
    {
      chainId: prepared.chainId,
      networkId: prepared.networkId,
      preparedCommitment: prepared.commitment,
      signingPayloadHash: prepared.signing.payloadHash,
      format: TRON_SIGNED_FORMAT,
      encoded: new TextEncoder().encode(JSON.stringify(signedTrxTransaction())),
      transactionId: TRX_TRANSACTION_ID
    },
    TRON_VECTOR_NOW + 1
  )
}

async function journalState(transport: NetworkTransport, now: () => number) {
  const directory = await mkdtemp(join(tmpdir(), 'arx-tron-journal-'))
  const store = new PublicStateStore(join(directory, 'public-state.json'))
  const seed = mnemonicToSeed(STANDARD_MNEMONIC)
  const profile = derivePublicProfile(seed, {
    createdAt: '2026-08-01T00:00:00.000Z'
  })
  seed.fill(0)
  await store.setWalletProfile(profile)
  return {
    store,
    profile,
    journal: new TronTransactionJournal(store, transport, now)
  }
}

async function persistSignedFixture(
  store: PublicStateStore,
  profileId: string
) {
  const verified = verifiedFixture()
  return await store.upsertTronTransaction({
    version: 1,
    profileId,
    networkId: 'tron-mainnet',
    txid: TRX_TRANSACTION_ID,
    signedTransaction: Buffer.from(verified.signed.encoded).toString('base64'),
    operation: 'send',
    assetId: 'trx',
    from: TRON_SOURCE.base58,
    to: TRON_TRANSACTION_RECIPIENT.base58,
    amountAtomic: '2000000',
    feeAmountAtomic: '0',
    status: 'signed',
    createdAt: new Date(TRON_VECTOR_NOW).toISOString(),
    updatedAt: new Date(TRON_VECTOR_NOW).toISOString(),
    expiresAt: new Date(1_539_331_479_000).toISOString()
  })
}

describe('durable TRON outgoing transaction lifecycle', () => {
  it('keeps a durable pending txid without a background rebroadcast and confirms it by txid', async () => {
    let now = TRON_VECTOR_NOW + 1
    const transport = new TronJournalTransport()
    const { store, profile, journal } = await journalState(transport, () => now)
    const checkpoint = await journal.checkpointSigned(
      profile.id,
      verifiedFixture()
    )
    expect(checkpoint).toMatchObject({
      txid: TRX_TRANSACTION_ID,
      status: 'signed',
      assetId: 'trx',
      amountAtomic: '2000000'
    })
    expect(
      await journal.getWalletActivity(profile.id, 'trx', 'tron-mainnet')
    ).toEqual([
      expect.objectContaining({
        txid: TRX_TRANSACTION_ID,
        status: 'pending',
        amount: '2.0'
      })
    ])

    await Promise.all([journal.reconcile(profile.id), journal.reconcile(profile.id)])
    expect(transport.broadcasts).toBe(0)
    expect((await store.getTronTransactions(profile.id))[0]).toMatchObject({
      status: 'signed'
    })

    now += 6_000
    transport.state = 'confirmed'
    await journal.reconcile(profile.id)
    expect((await store.getTronTransactions(profile.id))[0]).toMatchObject({
      status: 'confirmed',
      blockNumber: 123,
      blockTimestamp: new Date(TRON_VECTOR_NOW + 6_000).toISOString()
    })
    expect(
      await journal.getWalletActivity(profile.id, 'trx', 'tron-mainnet')
    ).toEqual([expect.objectContaining({ status: 'confirmed' })])
  })

  it('marks a transaction failed only after expiry and successful not-found reads', async () => {
    let now = TRON_VECTOR_NOW + 1
    const transport = new TronJournalTransport()
    const { store, profile, journal } = await journalState(transport, () => now)
    await persistSignedFixture(store, profile.id)

    now = 1_539_331_479_000 + 60_000
    await journal.reconcile(profile.id)
    expect(transport.broadcasts).toBe(0)
    expect((await store.getTronTransactions(profile.id))[0]).toMatchObject({
      status: 'failed'
    })
  })

  it('retains a durable signed row without a surprise background broadcast', async () => {
    const transport = new TronJournalTransport()
    const { store, profile, journal } = await journalState(
      transport,
      () => TRON_VECTOR_NOW + 1
    )
    await persistSignedFixture(store, profile.id)

    await journal.reconcile(profile.id)
    expect(transport.broadcasts).toBe(0)
    expect((await store.getTronTransactions(profile.id))[0]).toMatchObject({
      status: 'signed'
    })
    await journal.reconcile(profile.id)
    expect(transport.broadcasts).toBe(0)
  })
})
