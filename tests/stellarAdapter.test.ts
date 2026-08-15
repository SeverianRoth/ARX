import {
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder
} from '@stellar/stellar-sdk/base'
import { describe, expect, it, vi } from 'vitest'

import {
  BLOCKED_CHAIN_ACCOUNT_DERIVER,
  createChainAccountDeriver,
  type ChainAccountDeriver
} from '../src/main/chains/foundation/adapter'
import {
  verifySignedPreparedTransaction,
  type SignedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import {
  createDeterministicFakeTransport,
  type FakeHttpExchange
} from '../src/main/chains/foundation/testing/fakeTransport'
import {
  createStellarAdapter,
  type StellarAdapter
} from '../src/main/chains/stellar/adapter'
import {
  buildStellarTransaction,
  createStellarPaymentOperation,
  encodeStellarMuxedAddress,
  parseStellarAssetId,
  verifyStellarSignedEnvelope
} from '../src/main/chains/stellar/codec'
import { stellarFailureToError } from '../src/main/chains/stellar/horizon'
import {
  STELLAR_NATIVE_ASSET_ID,
  STELLAR_NETWORKS,
  STELLAR_MAINNET_ID
} from '../src/main/chains/stellar/network'
import {
  STELLAR_TEST_LEDGER_CLOSE,
  STELLAR_TEST_NOW_MS,
  STELLAR_VECTOR_DESTINATION,
  STELLAR_VECTOR_SEED_HEX,
  STELLAR_VECTOR_SOURCE,
  horizonAccountFixture,
  horizonFeeStatsFixture,
  horizonLedgerCollectionFixture,
  jsonBody,
  stellarTestPublicAccount
} from './fixtures/stellar'

const HORIZON = 'https://horizon.stellar.org'
const MAINNET = STELLAR_NETWORKS[STELLAR_MAINNET_ID]
const VECTOR_KEYPAIR = Keypair.fromRawEd25519Seed(
  Buffer.from(STELLAR_VECTOR_SEED_HEX, 'hex')
)

function get(path: string, body: unknown, status = 200): FakeHttpExchange {
  return {
    endpointClass: 'indexer',
    url: `${HORIZON}/${path}`,
    response: { status, body: jsonBody(body) }
  }
}

function submit(hash: string): FakeHttpExchange {
  return {
    endpointClass: 'broadcast',
    url: `${HORIZON}/transactions`,
    method: 'POST',
    response: {
      body: jsonBody({ hash, successful: true, ledger: 123456 })
    }
  }
}

function adapterWith(
  http: readonly FakeHttpExchange[],
  deriver: ChainAccountDeriver = BLOCKED_CHAIN_ACCOUNT_DERIVER
): {
  adapter: StellarAdapter
  fake: ReturnType<typeof createDeterministicFakeTransport>
} {
  const fake = createDeterministicFakeTransport({ http })
  return {
    fake,
    adapter: createStellarAdapter({
      transport: fake.transport,
      deriver,
      now: () => STELLAR_TEST_NOW_MS
    })
  }
}

function planningRoutes(input: {
  source?: Record<string, unknown>
  destination?: Record<string, unknown>
  destinationStatus?: number
  ledger?: Record<string, unknown>
  feeStats?: Record<string, unknown>
  asset?: { code: string; issuer: string; metadata: Record<string, unknown> }
} = {}): FakeHttpExchange[] {
  const routes: FakeHttpExchange[] = [
    get(
      `accounts/${STELLAR_VECTOR_SOURCE}`,
      input.source ?? horizonAccountFixture()
    ),
    get(
      `accounts/${STELLAR_VECTOR_DESTINATION}`,
      input.destination ??
        horizonAccountFixture({ address: STELLAR_VECTOR_DESTINATION }),
      input.destinationStatus ?? 200
    ),
    get('fee_stats', input.feeStats ?? horizonFeeStatsFixture()),
    get(
      'ledgers?order=desc&limit=1',
      input.ledger ?? horizonLedgerCollectionFixture()
    )
  ]
  if (input.asset) {
    routes.push(
      get(
        `assets?asset_code=${input.asset.code}&asset_issuer=${input.asset.issuer}&limit=1`,
        { _embedded: { records: [input.asset.metadata] } }
      )
    )
  }
  return routes
}

function signPrepared(
  prepared: Awaited<ReturnType<StellarAdapter['previewSend']>>,
  keypair = VECTOR_KEYPAIR
): SignedTransaction {
  const transaction = TransactionBuilder.fromXDR(
    prepared.chainData.unsignedEnvelopeXdr,
    MAINNET.networkPassphrase
  )
  transaction.sign(keypair)
  return {
    chainId: prepared.chainId,
    networkId: prepared.networkId,
    preparedCommitment: prepared.commitment,
    signingPayloadHash: prepared.signing.payloadHash,
    format: prepared.signing.signedFormat,
    encoded: Uint8Array.from(Buffer.from(transaction.toXDR(), 'base64')),
    transactionId: transaction.hash().toString('hex')
  }
}

describe('Stellar public account and read lifecycle', () => {
  it('derives through the opaque SEP-0005 boundary and validates G/M only', async () => {
    const derivePublicAccount = vi.fn(async (request) => ({
      address: STELLAR_VECTOR_SOURCE,
      publicKey: Uint8Array.from(VECTOR_KEYPAIR.rawPublicKey()),
      derivationPath: request.derivationPath
    }))
    const deriver = createChainAccountDeriver({ derivePublicAccount })
    const { adapter } = adapterWith([], deriver)
    const account = await adapter.derivePublicAccount({
      networkId: STELLAR_MAINNET_ID,
      key: { id: 'profile:stellar', kind: 'vault-profile' },
      accountIndex: 0,
      addressIndex: 0
    })
    expect(derivePublicAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        chainId: 'stellar',
        engine: 'wallet-core',
        coinType: 148,
        derivationPath: "m/44'/148'/0'",
        options: { curve: 'ed25519-slip10', standard: 'SEP-0005' }
      })
    )
    expect(account).toMatchObject({
      address: STELLAR_VECTOR_SOURCE,
      derivationPath: "m/44'/148'/0'",
      signingKey: { id: 'profile:stellar', kind: 'vault-profile' }
    })
    expect(account).not.toHaveProperty('seed')
    expect(account).not.toHaveProperty('privateKey')

    const missingPublicKey = createChainAccountDeriver({
      async derivePublicAccount(request) {
        return {
          address: STELLAR_VECTOR_SOURCE,
          derivationPath: request.derivationPath
        }
      }
    })
    await expect(
      adapterWith([], missingPublicKey).adapter.derivePublicAccount({
        networkId: STELLAR_MAINNET_ID,
        key: { id: 'profile:stellar', kind: 'vault-profile' },
        accountIndex: 0
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })

    await expect(
      adapter.validateAddress({
        networkId: STELLAR_MAINNET_ID,
        address: STELLAR_VECTOR_SOURCE
      })
    ).resolves.toMatchObject({ valid: true, metadata: { kind: 'account' } })
    const muxed = encodeStellarMuxedAddress(STELLAR_VECTOR_SOURCE, '42')
    await expect(
      adapter.validateAddress({
        networkId: STELLAR_MAINNET_ID,
        address: muxed
      })
    ).resolves.toMatchObject({
      valid: true,
      metadata: { kind: 'muxed', muxedId: '42' }
    })
    await expect(
      adapter.validateAddress({
        networkId: STELLAR_MAINNET_ID,
        address: VECTOR_KEYPAIR.secret()
      })
    ).resolves.toMatchObject({ valid: false })

    await expect(
      adapter.getReceiveAddress({
        networkId: STELLAR_MAINNET_ID,
        account,
        options: { muxedId: '42' }
      })
    ).resolves.toMatchObject({ address: muxed, metadata: { muxedId: '42' } })
    await expect(
      adapter.getReceiveAddress({
        networkId: STELLAR_MAINNET_ID,
        account,
        options: { muxedId: '' }
      })
    ).rejects.toMatchObject({ code: 'invalid_amount' })
  })

  it('maps exact native/issued balances and paged payment history', async () => {
    const issued = {
      asset_type: 'credit_alphanum4',
      asset_code: 'MOBI',
      asset_issuer: 'GA6HCMBLTZS5VYYBCATRBRZ3BZJMAFUDKYYF6AH6MVCMGWMRDNSWJPIH',
      balance: '12.3456789',
      limit: '1000.0000000',
      buying_liabilities: '0.1000000',
      selling_liabilities: '0.2000000',
      is_authorized: true
    }
    const lowercaseUsdc = {
      ...issued,
      asset_code: 'usdc',
      asset_issuer: MAINNET.trustedUsdcIssuer,
      balance: '1.0000000'
    }
    const payments = {
      _embedded: {
        records: [
          {
            id: 'payment:1',
            paging_token: '9001',
            type: 'payment',
            transaction_hash: 'a'.repeat(64),
            transaction_successful: true,
            created_at: '2026-07-30T11:59:00Z',
            from: STELLAR_VECTOR_DESTINATION,
            to: STELLAR_VECTOR_SOURCE,
            amount: '1.2345678',
            asset_type: 'native'
          }
        ]
      }
    }
    const { adapter, fake } = adapterWith([
      get(
        `accounts/${STELLAR_VECTOR_SOURCE}`,
        horizonAccountFixture({ issuedBalances: [issued, lowercaseUsdc] })
      ),
      get(
        `accounts/${STELLAR_VECTOR_SOURCE}`,
        horizonAccountFixture({ issuedBalances: [issued, lowercaseUsdc] })
      ),
      get(
        `accounts/${STELLAR_VECTOR_SOURCE}/payments?order=desc&limit=2`,
        payments
      )
    ])
    const account = stellarTestPublicAccount()
    const balances = await adapter.refreshBalances({
      networkId: STELLAR_MAINNET_ID,
      account
    })
    expect(balances.balances).toEqual([
      expect.objectContaining({
        assetId: STELLAR_NATIVE_ASSET_ID,
        amountAtomic: '100000000'
      }),
      expect.objectContaining({
        assetId:
          'stellar:MOBI:GA6HCMBLTZS5VYYBCATRBRZ3BZJMAFUDKYYF6AH6MVCMGWMRDNSWJPIH',
        amountAtomic: '123456789',
        metadata: expect.objectContaining({
          limitAtomic: '10000000000',
          sellingLiabilitiesAtomic: '2000000'
        })
      }),
      expect.objectContaining({
        assetId: `stellar:usdc:${MAINNET.trustedUsdcIssuer}`,
        amountAtomic: '10000000',
        metadata: expect.objectContaining({ trustedIssuer: false })
      })
    ])
    const history = await adapter.refreshHistory({
      networkId: STELLAR_MAINNET_ID,
      account,
      limit: 2
    })
    expect(history).toMatchObject({ complete: true, nextCursor: '9001' })
    expect(history.items).toEqual([
      expect.objectContaining({
        transactionId: 'a'.repeat(64),
        direction: 'received',
        assetId: STELLAR_NATIVE_ASSET_ID,
        amountAtomic: '12345678'
      })
    ])
    fake.assertExhausted()
  })

  it('returns a zero native balance and empty history for an unactivated account', async () => {
    const missing = { status: 404, body: jsonBody({ title: 'Resource Missing' }) }
    const { adapter, fake } = adapterWith([
      {
        endpointClass: 'indexer',
        url: `${HORIZON}/accounts/${STELLAR_VECTOR_SOURCE}`,
        response: missing
      },
      {
        endpointClass: 'indexer',
        url: `${HORIZON}/accounts/${STELLAR_VECTOR_SOURCE}`,
        response: missing
      }
    ])
    const account = stellarTestPublicAccount()
    await expect(
      adapter.refreshBalances({ networkId: STELLAR_MAINNET_ID, account })
    ).resolves.toMatchObject({
      balances: [expect.objectContaining({ amountAtomic: '0' })]
    })
    await expect(
      adapter.refreshHistory({ networkId: STELLAR_MAINNET_ID, account })
    ).resolves.toMatchObject({ items: [], complete: true })
    fake.assertExhausted()
  })
})

describe('Stellar send, sweep, trustline, fee-bump, and broadcast lifecycle', () => {
  it('previews exact reserve/sequence/fee/timebounds and verifies broadcast hash', async () => {
    const destination = horizonAccountFixture({
      address: STELLAR_VECTOR_DESTINATION,
      data: { 'config.memo_required': Buffer.from('1').toString('base64') }
    })
    const { adapter, fake } = adapterWith(
      planningRoutes({
        source: horizonAccountFixture({ subentries: 1 }),
        destination
      })
    )
    const prepared = await adapter.previewSend({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId: STELLAR_NATIVE_ASSET_ID,
      to: STELLAR_VECTOR_DESTINATION,
      amountAtomic: '20000000'
    })
    expect(prepared.intent).toMatchObject({
      amountAtomic: '20000000',
      fee: { amountAtomic: '100', maximum: true }
    })
    expect(prepared.intent.warnings).toEqual([
      expect.stringContaining('SEP-0029')
    ])
    expect(prepared.chainData).toMatchObject({
      kind: 'payment',
      sequence: '101',
      baseFeeAtomic: '100',
      totalFeeAtomic: '100',
      reserveUnits: '3',
      minimumBalanceAtomic: '15000000',
      ledgerSequence: '123456'
    })
    const unsigned = TransactionBuilder.fromXDR(
      prepared.chainData.unsignedEnvelopeXdr,
      Networks.PUBLIC
    )
    expect(unsigned).toBeInstanceOf(Transaction)
    expect((unsigned as Transaction).timeBounds).toEqual({
      minTime: '0',
      maxTime: (BigInt(Math.floor(STELLAR_TEST_NOW_MS / 1_000)) + 180n).toString()
    })
    expect(unsigned.hash().toString('hex')).toBe(
      prepared.chainData.transactionHash
    )
    fake.assertExhausted()

    const signed = signPrepared(prepared)
    const verified = verifySignedPreparedTransaction(
      prepared,
      signed,
      STELLAR_TEST_NOW_MS + 1
    )
    expect(
      verifyStellarSignedEnvelope({
        network: MAINNET,
        encodedEnvelope: signed.encoded,
        expectedSignatureBase: prepared.signing.payload,
        expectedHash: prepared.chainData.transactionHash,
        expectedSigner: prepared.chainData.sourceAddress,
        expectedFeeBump: false
      })
    ).toMatchObject({ transactionHash: prepared.chainData.transactionHash })
    const broadcastFake = createDeterministicFakeTransport({
      http: [submit(prepared.chainData.transactionHash)]
    })
    const broadcaster = createStellarAdapter({
      transport: broadcastFake.transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => STELLAR_TEST_NOW_MS + 2
    })
    await expect(broadcaster.broadcastPrepared(verified)).resolves.toMatchObject({
      transactionId: prepared.chainData.transactionHash,
      endpointClass: 'broadcast',
      metadata: { ledger: 123456, feeBump: false }
    })
    broadcastFake.assertExhausted()
  })

  it('uses fees actually charged instead of inflated maximum bids', async () => {
    const { adapter, fake } = adapterWith(
      planningRoutes({
        feeStats: {
          last_ledger: '123456',
          last_ledger_base_fee: '100',
          ledger_capacity_usage: '0.10',
          fee_charged: { p90: '250' },
          max_fee: { p90: '10000000' }
        }
      })
    )
    const prepared = await adapter.previewSend({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId: STELLAR_NATIVE_ASSET_ID,
      to: STELLAR_VECTOR_DESTINATION,
      amountAtomic: '20000000'
    })

    expect(prepared.chainData.baseFeeAtomic).toBe('250')
    expect(prepared.intent.fee?.amountAtomic).toBe('250')
    fake.assertExhausted()
  })

  it('computes sweep/send-max after minimum balance, liabilities, and fee', async () => {
    const deriver = createChainAccountDeriver({
      async derivePublicAccount(request) {
        return {
          address: STELLAR_VECTOR_SOURCE,
          publicKey: Uint8Array.from(VECTOR_KEYPAIR.rawPublicKey()),
          derivationPath: request.derivationPath
        }
      }
    })
    const { adapter, fake } = adapterWith(
      planningRoutes({
        source: horizonAccountFixture({ nativeBalance: '2.0000200' })
      }),
      deriver
    )
    const prepared = await adapter.previewSweep({
      networkId: STELLAR_MAINNET_ID,
      destinationAccount: stellarTestPublicAccount(
        STELLAR_MAINNET_ID,
        STELLAR_VECTOR_DESTINATION
      ),
      sourceKey: { id: 'sweep:key', kind: 'imported-session' },
      assetId: STELLAR_NATIVE_ASSET_ID
    })
    expect(prepared.operation).toBe('sweep')
    expect(prepared.intent.amountAtomic).toBe('10000100')
    expect(prepared.intent.fee?.amountAtomic).toBe('100')
    expect(prepared.chainData.minimumBalanceAtomic).toBe('10000000')
    fake.assertExhausted()
  })

  it('uses CreateAccount for an unfunded G-address and enforces two base reserves', async () => {
    const createHarness = adapterWith(
      planningRoutes({
        destinationStatus: 404,
        destination: { title: 'Resource Missing' }
      })
    )
    const prepared = await createHarness.adapter.previewSend({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId: STELLAR_NATIVE_ASSET_ID,
      to: STELLAR_VECTOR_DESTINATION,
      amountAtomic: '10000000'
    })
    expect(prepared.chainData.kind).toBe('create-account')
    const transaction = TransactionBuilder.fromXDR(
      prepared.chainData.unsignedEnvelopeXdr,
      Networks.PUBLIC
    ) as Transaction
    expect(transaction.operations[0]).toMatchObject({
      type: 'createAccount',
      destination: STELLAR_VECTOR_DESTINATION,
      startingBalance: '1.0000000'
    })
    createHarness.fake.assertExhausted()

    const tooSmall = adapterWith(
      planningRoutes({
        destinationStatus: 404,
        destination: { title: 'Resource Missing' }
      })
    )
    await expect(
      tooSmall.adapter.previewSend({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId: STELLAR_NATIVE_ASSET_ID,
        to: STELLAR_VECTOR_DESTINATION,
        amountAtomic: '9999999'
      })
    ).rejects.toMatchObject({ code: 'invalid_amount' })
  })

  it('preserves muxed destinations and warns when a redundant memo is supplied', async () => {
    const muxed = encodeStellarMuxedAddress(STELLAR_VECTOR_DESTINATION, '420')
    const harness = adapterWith(planningRoutes())
    const prepared = await harness.adapter.previewSend({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId: STELLAR_NATIVE_ASSET_ID,
      to: muxed,
      amountAtomic: '10000000',
      memo: '9',
      options: { memoType: 'id' }
    })
    expect(prepared.chainData).toMatchObject({
      destinationAddress: muxed,
      destinationBaseAddress: STELLAR_VECTOR_DESTINATION,
      memoType: 'id',
      memoValue: '9'
    })
    expect(prepared.intent.warnings).toEqual([
      expect.stringContaining('muxed-account ID')
    ])
    const transaction = TransactionBuilder.fromXDR(
      prepared.chainData.unsignedEnvelopeXdr,
      Networks.PUBLIC
    ) as Transaction
    expect(transaction.operations[0]).toMatchObject({ destination: muxed })
    expect(transaction.memo).toMatchObject({ type: 'id', value: '9' })
    harness.fake.assertExhausted()
  })

  it('creates a pinned-USDC trustline and transfers only to an authorized line', async () => {
    const issuer = MAINNET.trustedUsdcIssuer
    const assetId = `stellar:USDC:${issuer}`
    const metadata = {
      _links: {
        toml: {
          href: 'https://circle.com/.well-known/stellar.toml'
        }
      },
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: issuer
    }
    const trustlineRoutes = [
      get(
        `accounts/${STELLAR_VECTOR_SOURCE}`,
        horizonAccountFixture({ nativeBalance: '5.0000000' })
      ),
      get('fee_stats', horizonFeeStatsFixture()),
      get('ledgers?order=desc&limit=1', horizonLedgerCollectionFixture()),
      get(`assets?asset_code=USDC&asset_issuer=${issuer}&limit=1`, {
        _embedded: { records: [metadata] }
      })
    ]
    const trustlineHarness = adapterWith(trustlineRoutes)
    const trustline = await trustlineHarness.adapter.previewTrustline({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId,
      options: { expectedSequence: '101' }
    })
    expect(trustline.chainData).toMatchObject({
      kind: 'change-trust',
      sequence: '101',
      assetCode: 'USDC',
      assetIssuer: issuer,
      limitAtomic: '9223372036854775807'
    })
    expect(trustline.intent.warnings).toEqual([
      expect.stringContaining('reserves 5000000 stroops')
    ])
    trustlineHarness.fake.assertExhausted()

    const sourceLine = {
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: issuer,
      balance: '50.0000000',
      limit: '1000.0000000',
      buying_liabilities: '0.0000000',
      selling_liabilities: '1.0000000',
      is_authorized: true
    }
    const destinationLine = {
      ...sourceLine,
      balance: '1.0000000',
      selling_liabilities: '0.0000000'
    }
    const lowLimitHarness = adapterWith([
      get(
        `accounts/${STELLAR_VECTOR_SOURCE}`,
        horizonAccountFixture({
          subentries: 1,
          issuedBalances: [
            {
              ...sourceLine,
              balance: '5.0000000',
              buying_liabilities: '1.0000000',
              selling_liabilities: '0.0000000'
            }
          ]
        })
      ),
      get('fee_stats', horizonFeeStatsFixture()),
      get('ledgers?order=desc&limit=1', horizonLedgerCollectionFixture()),
      get(`assets?asset_code=USDC&asset_issuer=${issuer}&limit=1`, {
        _embedded: { records: [metadata] }
      })
    ])
    await expect(
      lowLimitHarness.adapter.previewTrustline({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId,
        limitAtomic: '59999999'
      })
    ).rejects.toMatchObject({ code: 'invalid_amount' })
    lowLimitHarness.fake.assertExhausted()

    const transferHarness = adapterWith(
      planningRoutes({
        source: horizonAccountFixture({
          subentries: 1,
          issuedBalances: [sourceLine]
        }),
        destination: horizonAccountFixture({
          address: STELLAR_VECTOR_DESTINATION,
          subentries: 1,
          issuedBalances: [destinationLine]
        }),
        asset: { code: 'USDC', issuer, metadata }
      })
    )
    const transfer = await transferHarness.adapter.previewSend({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId,
      to: STELLAR_VECTOR_DESTINATION,
      amountAtomic: '100000000'
    })
    expect(transfer.intent).toMatchObject({
      assetId,
      amountAtomic: '100000000',
      fee: { amountAtomic: '100' }
    })
    transferHarness.fake.assertExhausted()

    const counterfeit = `stellar:USDC:${STELLAR_VECTOR_DESTINATION}`
    await expect(
      adapterWith([]).adapter.previewTrustline({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId: counterfeit
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })

    await expect(
      adapterWith([]).adapter.previewTrustline({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(STELLAR_MAINNET_ID, issuer),
        assetId
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })

    const mismatchedMetadata = adapterWith([
      get(`accounts/${STELLAR_VECTOR_SOURCE}`, horizonAccountFixture()),
      get('fee_stats', horizonFeeStatsFixture()),
      get('ledgers?order=desc&limit=1', horizonLedgerCollectionFixture()),
      get(`assets?asset_code=USDC&asset_issuer=${issuer}&limit=1`, {
        _embedded: {
          records: [
            {
              ...metadata,
              asset_issuer: STELLAR_VECTOR_DESTINATION
            }
          ]
        }
      })
    ])
    await expect(
      mismatchedMetadata.adapter.previewTrustline({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })

    const nonexistentFlatTomlField = adapterWith([
      get(`accounts/${STELLAR_VECTOR_SOURCE}`, horizonAccountFixture()),
      get('fee_stats', horizonFeeStatsFixture()),
      get('ledgers?order=desc&limit=1', horizonLedgerCollectionFixture()),
      get(`assets?asset_code=USDC&asset_issuer=${issuer}&limit=1`, {
        _embedded: {
          records: [
            {
              asset_type: 'credit_alphanum4',
              asset_code: 'USDC',
              asset_issuer: issuer,
              toml: 'https://circle.com/.well-known/stellar.toml'
            }
          ]
        }
      })
    ])
    await expect(
      nonexistentFlatTomlField.adapter.previewTrustline({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    nonexistentFlatTomlField.fake.assertExhausted()
  })

  it('builds and verifies fee bumps with the ten-times replacement rule', async () => {
    const inner = buildStellarTransaction({
      network: MAINNET,
      sourceAddress: STELLAR_VECTOR_SOURCE,
      currentSequence: '100',
      baseFeeAtomic: '100',
      minTime: '0',
      maxTime: (BigInt(Math.floor(STELLAR_TEST_NOW_MS / 1_000)) + 180n).toString(),
      operations: [
        createStellarPaymentOperation({
          destination: STELLAR_VECTOR_DESTINATION,
          asset: parseStellarAssetId(STELLAR_NATIVE_ASSET_ID),
          amountAtomic: '10000000',
          createAccount: false
        })
      ]
    })
    inner.transaction.sign(VECTOR_KEYPAIR)
    const { adapter, fake } = adapterWith([
      get(`accounts/${STELLAR_VECTOR_SOURCE}`, horizonAccountFixture()),
      get('ledgers?order=desc&limit=1', horizonLedgerCollectionFixture())
    ])
    const prepared = await adapter.previewFeeBump({
      networkId: STELLAR_MAINNET_ID,
      feeSource: stellarTestPublicAccount(),
      innerEnvelopeXdr: inner.transaction.toXDR(),
      baseFeeAtomic: '1000',
      replacement: true
    })
    expect(prepared.chainData).toMatchObject({
      kind: 'fee-bump',
      baseFeeAtomic: '1000',
      totalFeeAtomic: '2000'
    })
    expect(prepared.signing.payload).toEqual(
      Uint8Array.from(
        TransactionBuilder.fromXDR(
          prepared.chainData.unsignedEnvelopeXdr,
          Networks.PUBLIC
        ).signatureBase()
      )
    )
    fake.assertExhausted()

    const verifiedFeeBump = verifySignedPreparedTransaction(
      prepared,
      signPrepared(prepared),
      STELLAR_TEST_NOW_MS + 1
    )
    expect(
      verifyStellarSignedEnvelope({
        network: MAINNET,
        encodedEnvelope: verifiedFeeBump.signed.encoded,
        expectedSignatureBase: prepared.signing.payload,
        expectedHash: prepared.chainData.transactionHash,
        expectedSigner: prepared.chainData.sourceAddress,
        expectedFeeBump: true
      })
    ).toMatchObject({
      transactionHash: prepared.chainData.transactionHash,
      feeBump: true
    })
    const broadcastFake = createDeterministicFakeTransport({
      http: [submit(prepared.chainData.transactionHash)]
    })
    const broadcaster = createStellarAdapter({
      transport: broadcastFake.transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => STELLAR_TEST_NOW_MS + 2
    })
    await expect(
      broadcaster.broadcastPrepared(verifiedFeeBump)
    ).resolves.toMatchObject({
      transactionId: prepared.chainData.transactionHash,
      endpointClass: 'broadcast',
      metadata: { ledger: 123456, feeBump: true }
    })
    broadcastFake.assertExhausted()

    const lowFeeHarness = adapterWith([
      get(`accounts/${STELLAR_VECTOR_SOURCE}`, horizonAccountFixture()),
      get('ledgers?order=desc&limit=1', horizonLedgerCollectionFixture())
    ])
    await expect(
      lowFeeHarness.adapter.previewFeeBump({
        networkId: STELLAR_MAINNET_ID,
        feeSource: stellarTestPublicAccount(),
        innerEnvelopeXdr: inner.transaction.toXDR(),
        baseFeeAtomic: '999',
        replacement: true
      })
    ).rejects.toMatchObject({ code: 'fee_unavailable' })
  })

  it('rejects wrong prepared-account signatures and mismatched Horizon hashes', async () => {
    const previewHarness = adapterWith(planningRoutes())
    const prepared = await previewHarness.adapter.previewSend({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId: STELLAR_NATIVE_ASSET_ID,
      to: STELLAR_VECTOR_DESTINATION,
      amountAtomic: '10000000'
    })
    previewHarness.fake.assertExhausted()

    const wrongSigner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7))
    const structurallyVerified = verifySignedPreparedTransaction(
      prepared,
      signPrepared(prepared, wrongSigner),
      STELLAR_TEST_NOW_MS + 1
    )
    expect(() =>
      verifyStellarSignedEnvelope({
        network: MAINNET,
        encodedEnvelope: structurallyVerified.signed.encoded,
        expectedSignatureBase: prepared.signing.payload,
        expectedHash: prepared.chainData.transactionHash,
        expectedSigner: prepared.chainData.sourceAddress,
        expectedFeeBump: false
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))

    const signedWithWrongHint = signPrepared(prepared)
    const wrongHintEnvelope = TransactionBuilder.fromXDR(
      Buffer.from(signedWithWrongHint.encoded).toString('base64'),
      Networks.PUBLIC
    )
    wrongHintEnvelope.signatures[0].hint(Buffer.alloc(4))
    const wrongHintVerified = verifySignedPreparedTransaction(
      prepared,
      {
        ...signedWithWrongHint,
        encoded: Uint8Array.from(
          Buffer.from(wrongHintEnvelope.toXDR(), 'base64')
        )
      },
      STELLAR_TEST_NOW_MS + 1
    )
    expect(() =>
      verifyStellarSignedEnvelope({
        network: MAINNET,
        encodedEnvelope: wrongHintVerified.signed.encoded,
        expectedSignatureBase: prepared.signing.payload,
        expectedHash: prepared.chainData.transactionHash,
        expectedSigner: prepared.chainData.sourceAddress,
        expectedFeeBump: false
      })
    ).toThrowError(expect.objectContaining({ code: 'verification_failed' }))

    const correctPreview = adapterWith(planningRoutes())
    const preparedAgain = await correctPreview.adapter.previewSend({
      networkId: STELLAR_MAINNET_ID,
      account: stellarTestPublicAccount(),
      assetId: STELLAR_NATIVE_ASSET_ID,
      to: STELLAR_VECTOR_DESTINATION,
      amountAtomic: '10000000'
    })
    const verified = verifySignedPreparedTransaction(
      preparedAgain,
      signPrepared(preparedAgain),
      STELLAR_TEST_NOW_MS + 1
    )
    const wrongHashFake = createDeterministicFakeTransport({
      http: [submit('f'.repeat(64))]
    })
    const wrongHashAdapter = createStellarAdapter({
      transport: wrongHashFake.transport,
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => STELLAR_TEST_NOW_MS + 2
    })
    await expect(
      wrongHashAdapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'verification_failed' })
    wrongHashFake.assertExhausted()
  })

  it('fails closed on stale ledgers, insufficient reserve, and node result codes', async () => {
    const staleHarness = adapterWith(
      planningRoutes({
        ledger: horizonLedgerCollectionFixture({
          closedAt: '2026-07-30T11:00:00Z'
        })
      })
    )
    await expect(
      staleHarness.adapter.previewSend({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId: STELLAR_NATIVE_ASSET_ID,
        to: STELLAR_VECTOR_DESTINATION,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'stale_state' })

    const poorHarness = adapterWith(
      planningRoutes({
        source: horizonAccountFixture({ nativeBalance: '1.0000000' })
      })
    )
    await expect(
      poorHarness.adapter.previewSend({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId: STELLAR_NATIVE_ASSET_ID,
        to: STELLAR_VECTOR_DESTINATION,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })

    const sequenceHarness = adapterWith(planningRoutes())
    await expect(
      sequenceHarness.adapter.previewSend({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId: STELLAR_NATIVE_ASSET_ID,
        to: STELLAR_VECTOR_DESTINATION,
        amountAtomic: '1',
        options: { expectedSequence: '102' }
      })
    ).rejects.toMatchObject({ code: 'stale_state' })

    const expiredHarness = adapterWith(planningRoutes())
    await expect(
      expiredHarness.adapter.previewSend({
        networkId: STELLAR_MAINNET_ID,
        account: stellarTestPublicAccount(),
        assetId: STELLAR_NATIVE_ASSET_ID,
        to: STELLAR_VECTOR_DESTINATION,
        amountAtomic: '1',
        options: {
          maxTime: Math.floor(STELLAR_TEST_NOW_MS / 1_000).toString()
        }
      })
    ).rejects.toMatchObject({ code: 'preview_expired' })

    expect(
      stellarFailureToError(
        { status: 400, transactionCode: 'tx_bad_seq', operationCodes: [] },
        STELLAR_MAINNET_ID
      )
    ).toMatchObject({ code: 'stale_state', retryable: true })
    expect(
      stellarFailureToError(
        {
          status: 400,
          transactionCode: 'tx_failed',
          operationCodes: ['op_underfunded']
        },
        STELLAR_MAINNET_ID
      )
    ).toMatchObject({ code: 'insufficient_balance' })
    expect(
      stellarFailureToError(
        { status: 400, transactionCode: 'tx_insufficient_fee', operationCodes: [] },
        STELLAR_MAINNET_ID
      )
    ).toMatchObject({ code: 'fee_unavailable', retryable: true })
  })
})
