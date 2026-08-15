import { sign } from 'ripple-keypairs'
import { describe, expect, it, vi } from 'vitest'

import {
  type ChainAccountDerivationRequest,
  type ChainAccountDeriver,
  type JsonObject
} from '../../foundation/adapter'
import {
  createPreparedTransaction,
  verifySignedPreparedTransaction
} from '../../foundation/preparedTransaction'
import { createDeterministicFakeTransport } from '../../foundation/testing/fakeTransport'
import { withDirectNetworkBlocked } from '../../foundation/testing/networkLeak'
import { issuedDecimalToAtomic, rlusdAsset } from '../amounts'
import { XrpAdapter } from '../adapter'
import { compileXrpSignature, encodeXrpSigningPayload } from '../codec'
import { XRP_DESCRIPTOR } from '../module'
import {
  XRP_NETWORKS,
  type XrpPreparedData,
  type XrpPublicAccount
} from '../types'

const NOW = 1_700_000_000_000
const SOURCE = 'rGV1v1xw23PHcRn4Km4tF8R2mfh6yTZkcP'
const SOURCE_PUBLIC_KEY =
  '027EFC5F15071D2AE5E73EE09A0C17456C5D9170A41D67E3297C554829199BE80B'
const SOURCE_PRIVATE_KEY =
  '00ACF1BBF6264E699DA0CC65D17AC03FCCA6DED1522D19529DF7762DB46097FF9F'
const DESTINATION = 'rNLpgsBTCwiaZAnHe2ZViAN1GcXZtYW6rg'
const MAINNET_URL = XRP_NETWORKS['xrp-mainnet'].rpcUrl
const LEDGER_HASH = 'A'.repeat(64)

type EndpointClass = 'rpc' | 'broadcast'

function route(
  result: JsonObject,
  endpointClass: EndpointClass = 'rpc'
) {
  return {
    endpointClass,
    url: MAINNET_URL,
    method: 'POST',
    response: {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ result })
    }
  } as const
}

function rpcError(error: string, errorMessage: string) {
  return route({ status: 'error', error, error_message: errorMessage })
}

function accountResult(options: {
  address: string
  balance?: string
  ownerCount?: number
  sequence?: number
  ledgerIndex?: number
  requireDestinationTag?: boolean
  requireAuthorization?: boolean
  globalFreeze?: boolean
  transferRate?: number
}): JsonObject {
  return {
    status: 'success',
    validated: true,
    ledger_index: options.ledgerIndex ?? 100,
    account_data: {
      Account: options.address,
      Balance: options.balance ?? '5000000',
      OwnerCount: options.ownerCount ?? 1,
      Sequence: options.sequence ?? 5,
      Flags:
        (options.requireDestinationTag ? 0x0002_0000 : 0) |
        (options.requireAuthorization ? 0x0004_0000 : 0) |
        (options.globalFreeze ? 0x0040_0000 : 0),
      ...(options.transferRate === undefined
        ? {}
        : { TransferRate: options.transferRate })
    },
    account_flags: {
      requireDestinationTag: options.requireDestinationTag ?? false,
      requireAuthorization: options.requireAuthorization ?? false,
      globalFreeze: options.globalFreeze ?? false
    }
  }
}

function queueResult(options: {
  sequence?: number
  queued?: boolean
  authChangeQueued?: boolean
  maxSpend?: string
  balance?: string
  ownerCount?: number
} = {}): JsonObject {
  const queued = options.queued ?? false
  return {
    status: 'success',
    validated: false,
    ledger_current_index: 102,
    account_data: {
      Account: SOURCE,
      Balance: options.balance ?? '5000000',
      OwnerCount: options.ownerCount ?? 1,
      Sequence: options.sequence ?? 5,
      Flags: 0
    },
    queue_data: queued
      ? {
          txn_count: 1,
          highest_sequence: options.sequence ?? 5,
          max_spend_drops_total: options.maxSpend ?? '100000',
          auth_change_queued: options.authChangeQueued ?? false,
          transactions: [
            {
              seq: options.sequence ?? 5,
              fee: '10',
              fee_level: '256',
              max_spend_drops: options.maxSpend ?? '100000',
              LastLedgerSequence: 103
            }
          ]
        }
      : { txn_count: 0, max_spend_drops_total: '0', transactions: [] }
  }
}

function ledgerResult(options: {
  sequence?: number
  completeLedgers?: string
} = {}): JsonObject {
  return {
    status: 'success',
    state: {
      complete_ledgers: options.completeLedgers ?? '1-100',
      validated_ledger: {
        seq: options.sequence ?? 100,
        hash: LEDGER_HASH,
        reserve_base: 1_000_000,
        reserve_inc: 200_000,
        base_fee: 10
      }
    }
  }
}

function feeResult(
  openLedgerFee = '10',
  openLedgerLevel = '256'
): JsonObject {
  return {
    status: 'success',
    ledger_current_index: 101,
    drops: {
      base_fee: '10',
      minimum_fee: '10',
      open_ledger_fee: openLedgerFee
    },
    levels: {
      minimum_level: '256',
      open_ledger_level: openLedgerLevel,
      reference_level: '256'
    }
  }
}

function linesResult(
  lines: readonly JsonObject[],
  account = SOURCE
): JsonObject {
  return { status: 'success', validated: true, ledger_index: 100, account, lines }
}

async function createAdapter(
  http: readonly ReturnType<typeof route>[],
  allowMainnetBroadcast = true
) {
  const fake = createDeterministicFakeTransport({ http })
  const deriveDelegate = vi.fn(async (_request: ChainAccountDerivationRequest) => ({
    address: SOURCE,
    publicKey: Uint8Array.from(Buffer.from(SOURCE_PUBLIC_KEY, 'hex')),
    derivationPath: "m/44'/144'/0'/0/0"
  }))
  const adapter = new XrpAdapter({
    context: {
      transport: fake.transport,
      deriver: {
        derivePublicAccount: deriveDelegate
      } as unknown as ChainAccountDeriver,
      now: () => NOW
    },
    descriptor: XRP_DESCRIPTOR,
    networks: {
      ...XRP_NETWORKS,
      'xrp-mainnet': {
        ...XRP_NETWORKS['xrp-mainnet'],
        allowBroadcast: allowMainnetBroadcast
      }
    }
  })
  const account = await adapter.derivePublicAccount({
    networkId: 'xrp-mainnet',
    key: { id: 'fixture-profile', kind: 'vault-profile' },
    accountIndex: 0
  })
  return { adapter, account, fake, deriveDelegate }
}

function destinationAccount(): XrpPublicAccount {
  return {
    chainId: 'xrp',
    networkId: 'xrp-mainnet',
    accountId: `xrp:xrp-mainnet:${DESTINATION}`,
    address: DESTINATION,
    derivationPath: "m/44'/144'/1'/0/0",
    publicKey: SOURCE_PUBLIC_KEY,
    metadata: { accountIndex: 1, addressIndex: 0, coinType: 144 }
  }
}

function planningRoutes(options: {
  queued?: boolean
  openLedgerFee?: string
  openLedgerLevel?: string
  balance?: string
  ownerCount?: number
} = {}) {
  return [
    route(ledgerResult()),
    route(
      accountResult({
        address: SOURCE,
        balance: options.balance,
        ownerCount: options.ownerCount
      })
    ),
    route(
      queueResult({
        queued: options.queued,
        balance: options.balance,
        ownerCount: options.ownerCount
      })
    ),
    route(feeResult(options.openLedgerFee, options.openLedgerLevel))
  ] as const
}

describe('XRP ChainAdapter derivation and validated reads', () => {
  it('derives BIP-44 public state through the opaque ARX boundary', async () => {
    const { adapter, account, fake, deriveDelegate } = await createAdapter([])
    expect(account).toMatchObject({
      address: SOURCE,
      publicKey: SOURCE_PUBLIC_KEY,
      derivationPath: "m/44'/144'/0'/0/0",
      metadata: { coinType: 144, accountIndex: 0, addressIndex: 0 }
    })
    expect(deriveDelegate).toHaveBeenCalledWith(
      expect.objectContaining({
        chainId: 'xrp',
        networkId: 'xrp-mainnet',
        engine: 'wallet-core',
        coinType: 144,
        key: { id: 'fixture-profile', kind: 'vault-profile' }
      })
    )
    expect(deriveDelegate.mock.calls[0][0]).not.toHaveProperty('seed')
    const receive = await adapter.getReceiveAddress({
      networkId: 'xrp-mainnet',
      account,
      options: { format: 'x-address', destinationTag: '12345' }
    })
    expect(receive).toMatchObject({
      address: 'XVLsiTYRez5VEWtNhtXTeiQjSXorkMovFK1dyVMrNVYLQN6',
      memo: '12345'
    })
    expect(
      await adapter.validateAddress({
        networkId: 'xrp-mainnet',
        address: receive.address
      })
    ).toMatchObject({ valid: true, metadata: { destinationTag: 12_345 } })
    await expect(
      adapter.getReceiveAddress({
        networkId: 'xrp-mainnet',
        account,
        options: { format: 'classic', destinationTag: '0' }
      })
    ).resolves.toMatchObject({ address: SOURCE, memo: '0' })
    fake.assertExhausted()
  })

  it('returns native reserves and exact RLUSD balances from validated state', async () => {
    const rlusd = rlusdAsset('xrp-mainnet')
    const { adapter, account, fake } = await createAdapter([
      route(ledgerResult()),
      route(accountResult({ address: SOURCE, balance: '5000000', ownerCount: 1 })),
      route(
        linesResult([
          {
            account: rlusd.issuer,
            currency: rlusd.currency,
            balance: '12.5',
            limit: '1000',
            peer_authorized: true,
            freeze: false,
            freeze_peer: false,
            no_ripple: true
          }
        ])
      )
    ])
    const snapshot = await withDirectNetworkBlocked(() =>
      adapter.refreshBalances({ networkId: 'xrp-mainnet', account })
    )
    expect(snapshot.blockReference).toBe(LEDGER_HASH)
    expect(snapshot.balances).toEqual([
      expect.objectContaining({
        assetId: 'xrp',
        amountAtomic: '5000000',
        metadata: expect.objectContaining({
          reserveRequirementDrops: '1200000',
          spendableBeforeFeeDrops: '3800000'
        })
      }),
      expect.objectContaining({
        assetId: rlusd.assetId,
        symbol: 'RLUSD',
        amountAtomic: issuedDecimalToAtomic('12.5').toString(),
        metadata: expect.objectContaining({ verifiedRlusd: true })
      })
    ])
    expect(fake.requests.every((request) => request.endpointClass === 'rpc')).toBe(true)
    fake.assertExhausted()
  })

  it('maps validated payment history using delivered_amount and tec failure semantics', async () => {
    const rlusd = rlusdAsset('xrp-mainnet')
    const { adapter, account, fake } = await createAdapter([
      route({
        status: 'success',
        validated: true,
        account: SOURCE,
        transactions: [
          {
            validated: true,
            hash: 'B'.repeat(64),
            ledger_hash: 'C'.repeat(64),
            ledger_index: 99,
            close_time_iso: '2026-07-30T12:00:00Z',
            tx_json: {
              TransactionType: 'Payment',
              Account: rlusd.issuer,
              Destination: SOURCE,
              Amount: {
                currency: rlusd.currency,
                issuer: rlusd.issuer,
                value: '100'
              },
              Flags: 0x0002_0000
            },
            meta: {
              TransactionResult: 'tesSUCCESS',
              delivered_amount: {
                currency: rlusd.currency,
                issuer: rlusd.issuer,
                value: '2.5'
              }
            }
          },
          {
            validated: true,
            hash: 'D'.repeat(64),
            ledger_index: 100,
            tx_json: {
              TransactionType: 'Payment',
              Account: SOURCE,
              Destination: DESTINATION,
              Amount: '1000000'
            },
            meta: { TransactionResult: 'tecPATH_DRY' }
          },
          {
            validated: true,
            hash: 'E'.repeat(64),
            ledger_index: 98,
            tx_json: {
              TransactionType: 'Payment',
              Account: rlusd.issuer,
              Destination: SOURCE,
              Amount: '1000000',
              Flags: 0x0002_0000
            },
            meta: {
              TransactionResult: 'tesSUCCESS',
              delivered_amount: 'unavailable'
            }
          }
        ]
      })
    ])
    const history = await adapter.refreshHistory({
      networkId: 'xrp-mainnet',
      account,
      limit: 20
    })
    expect(history.complete).toBe(true)
    expect(history.items[0]).toMatchObject({
      status: 'confirmed',
      direction: 'received',
      assetId: rlusd.assetId,
      amountAtomic: issuedDecimalToAtomic('2.5').toString()
    })
    expect(history.items[1]).toMatchObject({
      status: 'failed',
      direction: 'sent',
      amountAtomic: '0',
      metadata: { resultCode: 'tecPATH_DRY', feeClaimed: true }
    })
    expect(history.items[2]).toMatchObject({
      status: 'confirmed',
      amountAtomic: '0',
      metadata: {
        partialPayment: true,
        deliveredAmountUnavailable: true
      }
    })
    fake.assertExhausted()
  })
})

describe('XRP queue-aware payment, sweep, and trust-line planning', () => {
  it('rejects a missing required tag and commits a matching tag, sequence, fee, and expiry', async () => {
    const missing = await createAdapter([
      ...planningRoutes({ queued: true }),
      route(
        accountResult({
          address: DESTINATION,
          balance: '1000000',
          ownerCount: 0,
          requireDestinationTag: true
        })
      )
    ])
    await expect(
      missing.adapter.previewSend({
        networkId: 'xrp-mainnet',
        account: missing.account,
        assetId: 'xrp',
        to: DESTINATION,
        amountAtomic: '1000000'
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })
    missing.fake.assertExhausted()

    const success = await createAdapter([
      ...planningRoutes({ queued: true }),
      route(
        accountResult({
          address: DESTINATION,
          balance: '1000000',
          ownerCount: 0,
          requireDestinationTag: true
        })
      )
    ])
    const prepared = await success.adapter.previewSend({
      networkId: 'xrp-mainnet',
      account: success.account,
      assetId: 'xrp',
      to: DESTINATION,
      amountAtomic: '1000000',
      memo: '123'
    })
    expect(prepared.chainData).toMatchObject({
      transaction: {
        DestinationTag: 123,
        Sequence: 6,
        LastLedgerSequence: 150,
        Fee: '10'
      },
      sequence: 6,
      lastLedgerSequence: 150,
      feeDrops: '10'
    })
    expect(prepared.signing.format).toBe('xrpl-signing-preimage-v1')
    expect(prepared.intent.warnings.join(' ')).toContain('queued')
    expect(JSON.stringify(prepared)).not.toMatch(
      /(?:seed|privateKey|ACF1BBF6264E699D)/iu
    )
    success.fake.assertExhausted()
  })

  it('fee-averages over queued transactions and rejects stale or unfunded planning state', async () => {
    const escalated = await createAdapter([
      ...planningRoutes({
        queued: true,
        openLedgerFee: '40',
        openLedgerLevel: '1000'
      }),
      route(
        accountResult({ address: DESTINATION, balance: '1000000', ownerCount: 0 })
      )
    ])
    const prepared = await escalated.adapter.previewSend({
      networkId: 'xrp-mainnet',
      account: escalated.account,
      assetId: 'xrp',
      to: DESTINATION,
      amountAtomic: '1'
    })
    expect(prepared.chainData).toMatchObject({
      sequence: 6,
      firstLedgerSequence: 101,
      lastLedgerSequence: 150,
      feeDrops: '69',
      transaction: { Fee: '69' }
    })
    escalated.fake.assertExhausted()

    const stale = await createAdapter([
      route(ledgerResult()),
      route(accountResult({ address: SOURCE, ledgerIndex: 99 }))
    ])
    await expect(
      stale.adapter.previewSend({
        networkId: 'xrp-mainnet',
        account: stale.account,
        assetId: 'xrp',
        to: DESTINATION,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'stale_state' })
    stale.fake.assertExhausted()

    const feeStarved = await createAdapter(planningRoutes({ balance: '9', ownerCount: 0 }))
    await expect(
      feeStarved.adapter.previewSend({
        networkId: 'xrp-mainnet',
        account: feeStarved.account,
        assetId: 'xrp',
        to: DESTINATION,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
    feeStarved.fake.assertExhausted()
  })

  it('fails closed on excessive fees and preserves reserve plus fee on sweep', async () => {
    const feeBlocked = await createAdapter(planningRoutes({ openLedgerFee: '3000000' }))
    await expect(
      feeBlocked.adapter.previewSend({
        networkId: 'xrp-mainnet',
        account: feeBlocked.account,
        assetId: 'xrp',
        to: DESTINATION,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'fee_unavailable' })
    feeBlocked.fake.assertExhausted()

    const sweep = await createAdapter([
      ...planningRoutes(),
      route(
        accountResult({ address: DESTINATION, balance: '1000000', ownerCount: 0 })
      )
    ])
    const prepared = await sweep.adapter.previewSweep({
      networkId: 'xrp-mainnet',
      sourceAccount: sweep.account,
      sourceKey: { id: 'fixture-profile', kind: 'vault-profile' },
      destinationAccount: destinationAccount(),
      assetId: 'xrp'
    })
    expect(prepared.intent.amountAtomic).toBe('3799990')
    expect(prepared.intent.fee?.amountAtomic).toBe('10')
    sweep.fake.assertExhausted()
  })

  it('builds an RLUSD trust line and validates issued-payment trust lines', async () => {
    const rlusd = rlusdAsset('xrp-mainnet')
    const trust = await createAdapter([
      ...planningRoutes(),
      route(linesResult([]))
    ])
    const trustSet = await trust.adapter.previewTrustSet({
      networkId: 'xrp-mainnet',
      account: trust.account,
      asset: rlusd,
      limitAtomic: issuedDecimalToAtomic('1000').toString()
    })
    expect(trustSet.chainData.transaction).toMatchObject({
      TransactionType: 'TrustSet',
      LimitAmount: {
        currency: rlusd.currency,
        issuer: rlusd.issuer,
        value: '1000'
      },
      Flags: 0x8002_0000
    })
    expect(trustSet.intent.warnings.join(' ')).toContain('verified')
    trust.fake.assertExhausted()

    const payment = await createAdapter([
      ...planningRoutes(),
      route(accountResult({ address: DESTINATION, balance: '1000000', ownerCount: 1 })),
      route(
        accountResult({
          address: rlusd.issuer,
          balance: '1000000',
          ownerCount: 0,
          requireAuthorization: true
        })
      ),
      route(
        linesResult([
          {
            account: rlusd.issuer,
            currency: rlusd.currency,
            balance: '5',
            limit: '100',
            peer_authorized: true
          }
        ])
      ),
      route(
        linesResult([
          {
            account: rlusd.issuer,
            currency: rlusd.currency,
            balance: '1',
            limit: '10',
            peer_authorized: true
          }
        ], DESTINATION)
      )
    ])
    const issuedPayment = await payment.adapter.previewSend({
      networkId: 'xrp-mainnet',
      account: payment.account,
      assetId: 'xrp:rlusd',
      to: DESTINATION,
      amountAtomic: issuedDecimalToAtomic('2').toString()
    })
    expect(issuedPayment.chainData.transaction.Amount).toEqual({
      currency: rlusd.currency,
      issuer: rlusd.issuer,
      value: '2'
    })
    payment.fake.assertExhausted()
  })

  it('applies the first-two trust-line reserve waiver but charges the third owner item', async () => {
    const rlusd = rlusdAsset('xrp-mainnet')
    const free = await createAdapter([
      ...planningRoutes({ balance: '1000000', ownerCount: 0 }),
      route(linesResult([]))
    ])
    await expect(
      free.adapter.previewTrustSet({
        networkId: 'xrp-mainnet',
        account: free.account,
        asset: rlusd,
        limitAtomic: issuedDecimalToAtomic('1').toString()
      })
    ).resolves.toMatchObject({ chainData: { transactionType: 'TrustSet' } })
    free.fake.assertExhausted()

    const third = await createAdapter([
      ...planningRoutes({ balance: '1500000', ownerCount: 2 }),
      route(linesResult([]))
    ])
    await expect(
      third.adapter.previewTrustSet({
        networkId: 'xrp-mainnet',
        account: third.account,
        asset: rlusd,
        limitAtomic: issuedDecimalToAtomic('1').toString()
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
    third.fake.assertExhausted()

    const removal = await createAdapter([
      ...planningRoutes(),
      route(
        linesResult([
          {
            account: rlusd.issuer,
            currency: rlusd.currency,
            balance: '0',
            limit: '100',
            no_ripple: true
          }
        ])
      )
    ])
    const removed = await removal.adapter.previewTrustSet({
      networkId: 'xrp-mainnet',
      account: removal.account,
      asset: rlusd,
      limitAtomic: '0'
    })
    expect(removed.chainData.transaction).toMatchObject({
      LimitAmount: { value: '0' },
      Flags: 0x8002_0000
    })
    removal.fake.assertExhausted()
  })

  it('commits exact SendMax bounds for transfer fees and sweeps the maximum deliverable token amount', async () => {
    const rlusd = rlusdAsset('xrp-mainnet')
    const sourceLine = {
      account: rlusd.issuer,
      currency: rlusd.currency,
      balance: '200',
      limit: '1000',
      peer_authorized: true
    }
    const destinationLine = {
      account: rlusd.issuer,
      currency: rlusd.currency,
      balance: '0',
      limit: '1000',
      peer_authorized: true
    }
    const transfer = await createAdapter([
      ...planningRoutes(),
      route(accountResult({ address: DESTINATION })),
      route(
        accountResult({
          address: rlusd.issuer,
          ownerCount: 0,
          transferRate: 1_002_500_000
        })
      ),
      route(linesResult([sourceLine])),
      route(linesResult([destinationLine], DESTINATION))
    ])
    const payment = await transfer.adapter.previewSend({
      networkId: 'xrp-mainnet',
      account: transfer.account,
      assetId: 'xrp:rlusd',
      to: DESTINATION,
      amountAtomic: issuedDecimalToAtomic('99.47').toString()
    })
    expect(payment.chainData.transaction).toMatchObject({
      Amount: { value: '99.47' },
      SendMax: { value: '99.718675' }
    })
    expect(payment.intent.warnings.join(' ')).toContain('transfer rate')
    transfer.fake.assertExhausted()

    const sweep = await createAdapter([
      ...planningRoutes(),
      route(accountResult({ address: DESTINATION })),
      route(linesResult([{ ...sourceLine, balance: '100' }])),
      route(
        accountResult({
          address: rlusd.issuer,
          ownerCount: 0,
          transferRate: 1_010_000_000
        })
      ),
      route(linesResult([destinationLine], DESTINATION))
    ])
    const swept = await sweep.adapter.previewSweep({
      networkId: 'xrp-mainnet',
      sourceAccount: sweep.account,
      sourceKey: { id: 'fixture-profile', kind: 'vault-profile' },
      destinationAccount: destinationAccount(),
      assetId: 'xrp:rlusd'
    })
    expect(swept.chainData.transaction.SendMax).toEqual({
      currency: rlusd.currency,
      issuer: rlusd.issuer,
      value: '100'
    })
    expect(BigInt(swept.intent.amountAtomic)).toBeLessThan(
      issuedDecimalToAtomic('100')
    )
    expect(BigInt(swept.intent.amountAtomic)).toBeGreaterThan(
      issuedDecimalToAtomic('99')
    )
    sweep.fake.assertExhausted()
  })
})

describe('XRP broadcast verification and validated finality', () => {
  const transaction: JsonObject = {
    TransactionType: 'Payment',
    Flags: 0,
    Sequence: 75_674_534,
    LastLedgerSequence: 75_674_797,
    Amount: '1000000',
    Fee: '10',
    SigningPubKey: SOURCE_PUBLIC_KEY,
    Account: SOURCE,
    Destination: DESTINATION
  }
  const expectedHash =
    '4B9D022E8C77D798B7D11C41FDFDCF468F03A5564151C520EECA1E96FF1A1610'

  function signedFixture() {
    const payload = encodeXrpSigningPayload(transaction)
    const signature = sign(
      Buffer.from(payload).toString('hex').toUpperCase(),
      SOURCE_PRIVATE_KEY
    )
    const encoded = compileXrpSignature(transaction, signature)
    const prepared = createPreparedTransaction<XrpPreparedData>({
      chainId: 'xrp',
      networkId: 'xrp-mainnet',
      operation: 'send',
      createdAtMs: NOW,
      expiresAtMs: NOW + 60_000,
      intent: {
        from: SOURCE,
        to: DESTINATION,
        assetId: 'xrp',
        amountAtomic: '1000000',
        warnings: []
      },
      signing: {
        engine: 'chain-native',
        format: 'xrpl-signing-preimage-v1',
        signedFormat: 'xrpl-binary-transaction-v1',
        key: { id: 'fixture-profile', kind: 'vault-profile' },
        payload
      },
      chainData: {
        transaction,
        transactionType: 'Payment',
        sequence: 75_674_534,
        firstLedgerSequence: 75_674_535,
        lastLedgerSequence: 75_674_797,
        feeDrops: '10',
        expectedPublicKey: SOURCE_PUBLIC_KEY
      }
    })
    const signed = {
      chainId: 'xrp',
      networkId: 'xrp-mainnet',
      preparedCommitment: prepared.commitment,
      signingPayloadHash: prepared.signing.payloadHash,
      format: 'xrpl-binary-transaction-v1',
      encoded,
      transactionId: expectedHash
    } as const
    return {
      prepared,
      signed,
      verified: verifySignedPreparedTransaction(prepared, signed, NOW + 1)
    }
  }

  it('submits only the verified blob and rejects a mismatched node hash', async () => {
    const fixture = signedFixture()
    const txBlob = Buffer.from(fixture.signed.encoded).toString('hex').toUpperCase()
    const success = await createAdapter([
      route(
        {
          status: 'success',
          accepted: true,
          broadcast: true,
          queued: false,
          engine_result: 'tesSUCCESS',
          tx_blob: txBlob,
          tx_json: { hash: expectedHash }
        },
        'broadcast'
      )
    ])
    await expect(success.adapter.broadcastPrepared(fixture.verified)).resolves.toMatchObject({
      transactionId: expectedHash,
      endpointClass: 'broadcast',
      metadata: { provisional: true, engineResult: 'tesSUCCESS' }
    })
    success.fake.assertExhausted()

    const recovered = await createAdapter([
      route(
        {
          status: 'success',
          accepted: true,
          broadcast: true,
          queued: false,
          engine_result: 'tesSUCCESS',
          tx_blob: txBlob,
          tx_json: { hash: expectedHash }
        },
        'broadcast'
      )
    ])
    await expect(
      recovered.adapter.rebroadcastSignedTransaction({
        networkId: 'xrp-mainnet',
        transactionId: expectedHash,
        signedTransaction: fixture.signed.encoded,
        firstLedgerSequence: 75_674_535,
        lastLedgerSequence: 75_674_797
      })
    ).resolves.toMatchObject({
      transactionId: expectedHash,
      endpointClass: 'broadcast',
      metadata: {
        provisional: true,
        firstLedgerSequence: 75_674_535,
        lastLedgerSequence: 75_674_797
      }
    })
    recovered.fake.assertExhausted()

    const alteredExpiry = await createAdapter([])
    await expect(
      alteredExpiry.adapter.rebroadcastSignedTransaction({
        networkId: 'xrp-mainnet',
        transactionId: expectedHash,
        signedTransaction: fixture.signed.encoded,
        firstLedgerSequence: 75_674_535,
        lastLedgerSequence: 75_674_798
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    alteredExpiry.fake.assertExhausted()

    const mismatch = await createAdapter([
      route(
        {
          status: 'success',
          accepted: true,
          engine_result: 'tesSUCCESS',
          tx_json: { hash: '0'.repeat(64) }
        },
        'broadcast'
      )
    ])
    await expect(
      mismatch.adapter.broadcastPrepared(signedFixture().verified)
    ).rejects.toMatchObject({ code: 'verification_failed' })
    mismatch.fake.assertExhausted()

    const rejected = await createAdapter([
      route(
        {
          status: 'success',
          accepted: true,
          engine_result: 'temMALFORMED',
          tx_json: { hash: expectedHash }
        },
        'broadcast'
      )
    ])
    await expect(
      rejected.adapter.broadcastPrepared(signedFixture().verified)
    ).rejects.toMatchObject({ code: 'broadcast_rejected' })
    rejected.fake.assertExhausted()

    const expired = await createAdapter([
      route(
        {
          status: 'success',
          accepted: false,
          engine_result: 'tefMAX_LEDGER',
          tx_json: { hash: expectedHash }
        },
        'broadcast'
      )
    ])
    await expect(
      expired.adapter.broadcastPrepared(signedFixture().verified)
    ).rejects.toMatchObject({
      code: 'preview_expired',
      message: expect.stringMatching(/expired while it was being reviewed/iu)
    })
    expired.fake.assertExhausted()
  })

  it('fails closed before sending a mainnet blob when broadcast is disabled', async () => {
    const blocked = await createAdapter([], false)
    await expect(
      blocked.adapter.broadcastPrepared(signedFixture().verified)
    ).rejects.toMatchObject({ code: 'network_policy_violation' })
    blocked.fake.assertExhausted()
  })

  it('treats validated tec as final failure and proves expiry only across complete ledgers', async () => {
    const fixture = signedFixture()
    const { Amount, ...apiV2Transaction } = transaction
    const txJson = {
      ...apiV2Transaction,
      DeliverMax: Amount,
      TxnSignature: (await import('ripple-binary-codec')).decode(
        Buffer.from(fixture.signed.encoded).toString('hex')
      ).TxnSignature
    } as JsonObject
    const failed = await createAdapter([
      route({
        status: 'success',
        validated: true,
        hash: expectedHash,
        ledger_index: 75_674_700,
        tx_json: txJson,
        meta: { TransactionResult: 'tecPATH_DRY' }
      })
    ])
    await expect(
      failed.adapter.getTransactionConfirmation({
        networkId: 'xrp-mainnet',
        transactionId: expectedHash,
        lastLedgerSequence: 75_674_797
      })
    ).resolves.toEqual({
      transactionId: expectedHash,
      state: 'failed',
      validated: true,
      ledgerIndex: 75_674_700,
      resultCode: 'tecPATH_DRY',
      feeClaimed: true
    })
    failed.fake.assertExhausted()

    const expired = await createAdapter([
      rpcError('txnNotFound', 'Transaction not found.'),
      route(ledgerResult({ sequence: 110, completeLedgers: '1-110' }))
    ])
    await expect(
      expired.adapter.getTransactionConfirmation({
        networkId: 'xrp-mainnet',
        transactionId: 'E'.repeat(64),
        firstLedgerSequence: 100,
        lastLedgerSequence: 104
      })
    ).resolves.toMatchObject({ state: 'expired', validated: false })
    expired.fake.assertExhausted()

    const gap = await createAdapter([
      rpcError('txnNotFound', 'Transaction not found.'),
      route(ledgerResult({ sequence: 110, completeLedgers: '1-101,103-110' }))
    ])
    await expect(
      gap.adapter.getTransactionConfirmation({
        networkId: 'xrp-mainnet',
        transactionId: 'F'.repeat(64),
        firstLedgerSequence: 100,
        lastLedgerSequence: 104
      })
    ).resolves.toMatchObject({ state: 'unknown', validated: false })
    gap.fake.assertExhausted()
  })
})
