import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  createPreparedTransaction,
  verifySignedPreparedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import type { XrpPreparedData } from '../src/main/chains/xrp/types'
import {
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import {
  XrpTransactionJournal,
  type RebroadcastXrpSignedTransaction,
  type ResolveXrpConfirmation,
  type XrpReconciliationOperations
} from '../src/main/wallet/xrpTransactionJournal'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const NOW = 1_700_000_000_000
const ACCOUNT = 'rGV1v1xw23PHcRn4Km4tF8R2mfh6yTZkcP'
const DESTINATION = 'rNLpgsBTCwiaZAnHe2ZViAN1GcXZtYW6rg'
const PUBLIC_KEY =
  '027EFC5F15071D2AE5E73EE09A0C17456C5D9170A41D67E3297C554829199BE80B'
const SIGNED =
  '1200002200000000240482B3A6201B0482B4AD6140000000000F424068400000000000000A7321027EFC5F15071D2AE5E73EE09A0C17456C5D9170A41D67E3297C554829199BE80B74473045022100E1C746C3AEEBC8278C627EE4C2CE5CAE97E3856292C7FE5388F803920230A37B02207D2ECCB76CD35DD379D6B24C2CABD786E62D34A564CF083E863176109C5B6BB48114AA000C09C692EF1F82787E51E22833149941EA2083149232EF60695ADD51F0F84534CC4084E4FDFC698E'
const TXID = '4B9D022E8C77D798B7D11C41FDFDCF468F03A5564151C520EECA1E96FF1A1610'

function verifiedFixture() {
  const transaction = {
    TransactionType: 'Payment',
    Flags: 0,
    Sequence: 75_674_534,
    LastLedgerSequence: 75_674_797,
    Amount: '1000000',
    Fee: '10',
    SigningPubKey: PUBLIC_KEY,
    Account: ACCOUNT,
    Destination: DESTINATION
  }
  const prepared = createPreparedTransaction<XrpPreparedData>({
    chainId: 'xrp',
    networkId: 'xrp-mainnet',
    operation: 'send',
    createdAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    intent: {
      from: ACCOUNT,
      to: DESTINATION,
      assetId: 'xrp',
      amountAtomic: '1000000',
      fee: { assetId: 'xrp', amountAtomic: '10', maximum: false },
      warnings: []
    },
    signing: {
      engine: 'chain-native',
      format: 'xrpl-signing-preimage-v1',
      signedFormat: 'xrpl-binary-transaction-v1',
      key: { id: 'fixture', kind: 'vault-profile' },
      payload: Buffer.from(
        '535458001200002200000000240482B3A6201B0482B4AD6140000000000F424068400000000000000A7321027EFC5F15071D2AE5E73EE09A0C17456C5D9170A41D67E3297C554829199BE80B8114AA000C09C692EF1F82787E51E22833149941EA2083149232EF60695ADD51F0F84534CC4084E4FDFC698E',
        'hex'
      )
    },
    chainData: {
      transaction,
      transactionType: 'Payment',
      sequence: 75_674_534,
      firstLedgerSequence: 75_674_535,
      lastLedgerSequence: 75_674_797,
      feeDrops: '10',
      expectedPublicKey: PUBLIC_KEY
    }
  })
  return verifySignedPreparedTransaction(
    prepared,
    {
      chainId: 'xrp',
      networkId: 'xrp-mainnet',
      preparedCommitment: prepared.commitment,
      signingPayloadHash: prepared.signing.payloadHash,
      format: 'xrpl-binary-transaction-v1',
      encoded: Buffer.from(SIGNED, 'hex'),
      transactionId: TXID
    },
    NOW + 1
  )
}

async function journalState(now: () => number) {
  const directory = await mkdtemp(join(tmpdir(), 'arx-xrp-journal-'))
  const store = new PublicStateStore(join(directory, 'public-state.json'))
  const seed = mnemonicToSeed(STANDARD_MNEMONIC)
  const profile = derivePublicProfile(seed, {
    createdAt: '2026-08-01T00:00:00.000Z'
  })
  seed.fill(0)
  await store.setWalletProfile(profile)
  return { store, profile, journal: new XrpTransactionJournal(store, now) }
}

async function persistSignedFixture(
  store: PublicStateStore,
  profileId: string
) {
  return await store.upsertXrpTransaction({
    version: 1,
    profileId,
    networkId: 'xrp-mainnet',
    txid: TXID,
    signedTransaction: Buffer.from(SIGNED, 'hex').toString('base64'),
    operation: 'send',
    assetId: 'xrp',
    from: ACCOUNT,
    to: DESTINATION,
    amountAtomic: '1000000',
    feeAmountAtomic: '10',
    status: 'signed',
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    firstLedgerSequence: 75_674_535,
    lastLedgerSequence: 75_674_797
  })
}

function reconciliation(
  resolveConfirmation: ResolveXrpConfirmation,
  rebroadcastSignedTransaction: RebroadcastXrpSignedTransaction = async () => {
    throw new Error('The test did not expect an XRP rebroadcast')
  }
): XrpReconciliationOperations {
  return { resolveConfirmation, rebroadcastSignedTransaction }
}

describe('durable XRP outgoing transaction lifecycle', () => {
  it('shows the accepted hash immediately and reconciles it exactly once', async () => {
    let now = NOW + 1
    const { store, profile, journal } = await journalState(() => now)
    const checkpoint = await journal.checkpointSigned(
      profile.id,
      verifiedFixture()
    )
    await journal.markSubmitted(checkpoint, new Date(now).toISOString())

    expect(await journal.getWalletActivity(profile.id, 'xrp-mainnet')).toEqual([
      expect.objectContaining({ txid: TXID, status: 'pending', amount: '1.0' })
    ])

    let calls = 0
    const resolver = async () => {
      calls += 1
      return {
        transactionId: TXID,
        state: 'pending' as const,
        validated: false,
        feeClaimed: false
      }
    }
    await Promise.all([
      journal.reconcile(profile.id, reconciliation(resolver)),
      journal.reconcile(profile.id, reconciliation(resolver))
    ])
    expect(calls).toBe(1)

    now += 4_000
    await journal.reconcile(
      profile.id,
      reconciliation(async () => ({
        transactionId: TXID,
        state: 'confirmed',
        validated: true,
        ledgerIndex: 75_674_540,
        resultCode: 'tesSUCCESS',
        feeClaimed: false
      }))
    )
    expect((await store.getXrpTransactions(profile.id))[0]).toMatchObject({
      status: 'confirmed',
      ledgerIndex: 75_674_540,
      resultCode: 'tesSUCCESS'
    })
    expect(await journal.getWalletActivity(profile.id, 'xrp-mainnet')).toEqual([
      expect.objectContaining({ status: 'confirmed' })
    ])
  })

  it('maps proven expiry to failed without inventing a confirmation', async () => {
    const { store, profile, journal } = await journalState(() => NOW + 1)
    await persistSignedFixture(store, profile.id)
    await journal.reconcile(
      profile.id,
      reconciliation(async () => ({
        transactionId: TXID,
        state: 'expired',
        validated: false,
        feeClaimed: false
      }))
    )
    expect((await store.getXrpTransactions(profile.id))[0]).toMatchObject({
      status: 'failed',
      ledgerIndex: undefined,
      resultCode: undefined
    })
  })

  it('never trusts locally tampered signed bytes', async () => {
    const { store, profile, journal } = await journalState(() => NOW + 1)
    const checkpoint = await persistSignedFixture(store, profile.id)
    const tampered = Buffer.from(checkpoint.signedTransaction, 'base64')
    tampered[tampered.length - 1] ^= 1
    await store.upsertXrpTransaction({
      ...checkpoint,
      signedTransaction: tampered.toString('base64')
    })
    tampered.fill(0)

    let called = false
    await journal.reconcile(
      profile.id,
      reconciliation(async () => {
        called = true
        throw new Error('must not query')
      })
    )
    expect(called).toBe(false)
    await expect(
      journal.getWalletActivity(profile.id, 'xrp-mainnet')
    ).rejects.toThrow(/hash does not match/iu)
  })

  it('rebroadcasts a signed checkpoint exactly once after restart', async () => {
    let now = NOW + 1
    const { store, profile, journal } = await journalState(() => now)
    await persistSignedFixture(store, profile.id)
    const restarted = new XrpTransactionJournal(store, () => now)
    let rebroadcasts = 0
    const acceptedAt = new Date(now + 500).toISOString()

    await restarted.reconcile(
      profile.id,
      reconciliation(
        async () => ({
          transactionId: TXID,
          state: 'pending',
          validated: false,
          feeClaimed: false
        }),
        async (request) => {
          void request
          rebroadcasts += 1
          return { transactionId: TXID, acceptedAt, endpointClass: 'broadcast' }
        }
      )
    )

    expect(rebroadcasts).toBe(1)
    expect((await store.getXrpTransactions(profile.id))[0]).toMatchObject({
      status: 'submitted',
      acceptedAt
    })

    now += 1_000
    await restarted.reconcile(
      profile.id,
      reconciliation(async () => ({
        transactionId: TXID,
        state: 'pending',
        validated: false,
        feeClaimed: false
      }))
    )
    expect(rebroadcasts).toBe(1)
  })
})
