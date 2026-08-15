import type { BalanceChange } from '@mysten/sui/jsonRpc'
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { Transaction } from '@mysten/sui/transactions'
import { describe, expect, it } from 'vitest'

import {
  createChainAccountDeriver,
  type ChainAdapterContext
} from '../src/main/chains/foundation/adapter'
import {
  verifySignedPreparedTransaction,
  type SignedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import {
  createDeterministicFakeTransport,
  type FakeHttpExchange
} from '../src/main/chains/foundation/testing/fakeTransport'
import { withDirectNetworkBlocked } from '../src/main/chains/foundation/testing/networkLeak'
import { SuiAdapter } from '../src/main/chains/sui/adapter'
import {
  SUI_COIN_TYPE,
  SUI_SERIALIZED_SIGNATURE_FORMAT
} from '../src/main/chains/sui/constants'
import type {
  SuiObjectRef,
  SuiPublicAccount
} from '../src/main/chains/sui/types'
import {
  SUI_RECIPIENT,
  SUI_TEST_ADDRESS,
  SUI_TEST_MNEMONIC,
  SUI_TEST_PUBLIC_KEY,
  TEST_COIN_TYPE,
  coin,
  devInspectResult,
  digest,
  dryRunResult,
  effects,
  freshObjects,
  historyTransaction,
  objectId,
  rpcExchange,
  rpcFailureExchange
} from './fixtures/sui'

const NOW = 1_700_000_000_000

function testKeypair(): Ed25519Keypair {
  return Ed25519Keypair.deriveKeypair(
    SUI_TEST_MNEMONIC,
    "m/44'/784'/0'/0'/0'"
  )
}

function account(): SuiPublicAccount {
  return {
    chainId: 'sui',
    networkId: 'sui-mainnet',
    accountId: `sui-mainnet:${SUI_TEST_ADDRESS}`,
    address: SUI_TEST_ADDRESS,
    derivationPath: "m/44'/784'/0'/0'/0'",
    publicKey: SUI_TEST_PUBLIC_KEY,
    signingKey: { id: 'profile:test:0', kind: 'vault-profile' }
  }
}

function context(
  transport: ChainAdapterContext['transport'],
  keypair = testKeypair(),
  now: () => number = () => NOW
): ChainAdapterContext {
  return {
    transport,
    deriver: createChainAccountDeriver({
      async derivePublicAccount(request) {
        return {
          address: keypair.toSuiAddress(),
          publicKey: keypair.getPublicKey().toRawBytes(),
          derivationPath: request.derivationPath
        }
      }
    }),
    now
  }
}

function preparedRef(
  value: ReturnType<typeof coin>,
  role: SuiObjectRef['role'],
  coinType = value.coinType
): SuiObjectRef {
  return {
    objectId: value.coinObjectId,
    version: value.version,
    digest: value.digest,
    balance: value.balance,
    coinType,
    role
  }
}

function nativePreviewRoutes(
  values: readonly ReturnType<typeof coin>[],
  startId = 1,
  dryStatus: Parameters<typeof dryRunResult>[0] = { status: 'success' }
): FakeHttpExchange[] {
  const refs = values.map((value) => preparedRef(value, 'gas'))
  return [
    rpcExchange(startId, {
      data: values,
      hasNextPage: false,
      nextCursor: null
    }),
    rpcExchange(startId + 1, '1000'),
    rpcExchange(startId + 2, devInspectResult()),
    rpcExchange(startId + 3, freshObjects(refs)),
    rpcExchange(startId + 4, dryRunResult(dryStatus, values[0]))
  ]
}

async function previewNative(options: {
  amountAtomic?: string
  sendMax?: boolean
  values?: readonly ReturnType<typeof coin>[]
} = {}) {
  const values = options.values ?? [coin(1, 9_000_000n), coin(2, 8_000_000n)]
  const fake = createDeterministicFakeTransport({
    http: nativePreviewRoutes(values)
  })
  const adapter = new SuiAdapter(context(fake.transport))
  const prepared = await withDirectNetworkBlocked(() =>
    adapter.previewSend({
      networkId: 'sui-mainnet',
      account: account(),
      assetId: SUI_COIN_TYPE,
      to: SUI_RECIPIENT,
      amountAtomic: options.amountAtomic ?? '10000000',
      options:
        options.sendMax === undefined
          ? undefined
          : { sendMax: options.sendMax }
    })
  )
  fake.assertExhausted()
  return { adapter, fake, prepared, values }
}

async function signedFor(
  prepared: Awaited<ReturnType<SuiAdapter['previewSend']>>,
  keypair = testKeypair()
) {
  const signed = await keypair.signTransaction(prepared.signing.payload)
  const envelope: SignedTransaction = {
    chainId: 'sui',
    networkId: prepared.networkId,
    preparedCommitment: prepared.commitment,
    signingPayloadHash: prepared.signing.payloadHash,
    format: SUI_SERIALIZED_SIGNATURE_FORMAT,
    encoded: Buffer.from(signed.signature, 'base64'),
    transactionId: prepared.chainData.transactionDigest
  }
  return verifySignedPreparedTransaction(prepared, envelope, NOW + 1)
}

describe('Sui ChainAdapter', () => {
  it('derives through the opaque boundary and verifies the public key/address pair', async () => {
    const fake = createDeterministicFakeTransport()
    const adapter = new SuiAdapter(context(fake.transport))
    await expect(
      adapter.derivePublicAccount({
        networkId: 'sui-mainnet',
        key: { id: 'profile:test:0', kind: 'vault-profile' },
        accountIndex: 0
      })
    ).resolves.toEqual(
      expect.objectContaining({
        address: SUI_TEST_ADDRESS,
        publicKey: SUI_TEST_PUBLIC_KEY,
        derivationPath: "m/44'/784'/0'/0'/0'"
      })
    )

    const wrongKey = Ed25519Keypair.generate()
    const mismatched = new SuiAdapter({
      ...context(fake.transport),
      deriver: createChainAccountDeriver({
        async derivePublicAccount(request) {
          return {
            address: SUI_TEST_ADDRESS,
            publicKey: wrongKey.getPublicKey().toRawBytes(),
            derivationPath: request.derivationPath
          }
        }
      })
    })
    await expect(
      mismatched.derivePublicAccount({
        networkId: 'sui-mainnet',
        key: { id: 'profile:test:0', kind: 'vault-profile' },
        accountIndex: 0
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })

  it('validates normalized addresses and returns the fixed receive address', async () => {
    const adapter = new SuiAdapter(
      context(createDeterministicFakeTransport().transport)
    )
    await expect(
      adapter.validateAddress({
        networkId: 'sui-mainnet',
        address: SUI_TEST_ADDRESS.slice(2).toUpperCase()
      })
    ).resolves.toEqual({
      valid: true,
      normalizedAddress: SUI_TEST_ADDRESS,
      networkId: 'sui-mainnet'
    })
    await expect(
      adapter.validateAddress({
        networkId: 'sui-mainnet',
        address: '0xb1dc06bd64d4e179a482b97bb68243f6c02c1b92'
      })
    ).resolves.toMatchObject({ valid: false })
    await expect(
      adapter.getReceiveAddress({
        networkId: 'sui-mainnet',
        account: account()
      })
    ).resolves.toMatchObject({ address: SUI_TEST_ADDRESS })
  })

  it('prepares exact SUI bytes through proxy-only RPC with multiple gas objects', async () => {
    const { fake, prepared } = await previewNative()
    expect(prepared.intent).toMatchObject({
      amountAtomic: '10000000',
      fee: { amountAtomic: '3500000', maximum: true }
    })
    expect(prepared.chainData.objectRefs).toHaveLength(2)
    expect(prepared.chainData.objectRefs.every((ref) => ref.role === 'gas')).toBe(
      true
    )
    expect(prepared.chainData.devInspectGas.netFee).toBe('2500000')
    expect(prepared.chainData.dryRunGas.netFee).toBe('2500000')
    expect(
      Transaction.from(prepared.signing.payload).getData().commands.map(
        (command) => command.$kind
      )
    ).toEqual(['SplitCoins', 'TransferObjects'])
    expect(fake.requests.every((request) => request.endpointClass === 'rpc')).toBe(
      true
    )
    expect(fake.requests.every((request) => request.method === 'POST')).toBe(true)
  })

  it('implements native send-max without double-counting the gas budget', async () => {
    const { prepared } = await previewNative({
      amountAtomic: '0',
      sendMax: true
    })
    expect(prepared.intent.amountAtomic).toBe('14500000')
    expect(prepared.chainData.amountSemantics).toBe(
      'all-balance-minus-actual-gas'
    )
    expect(prepared.intent.warnings[0]).toMatch(/actual execution gas/u)
    expect(
      Transaction.from(prepared.signing.payload).getData().commands.map(
        (command) => command.$kind
      )
    ).toEqual(['TransferObjects'])
  })

  it('selects and merges generic coins while excluding an overlapping gas object', async () => {
    const assetOne = coin(1, 60n, TEST_COIN_TYPE)
    const assetTwo = coin(2, 50n, TEST_COIN_TYPE)
    const assetThree = coin(3, 40n, TEST_COIN_TYPE)
    const overlappingGas = coin(1, 50_000_000n, SUI_COIN_TYPE)
    const actualGas = coin(90, 10_000_000n, SUI_COIN_TYPE)
    const refs = [
      preparedRef(assetOne, 'asset', TEST_COIN_TYPE),
      preparedRef(assetTwo, 'asset', TEST_COIN_TYPE),
      preparedRef(actualGas, 'gas', SUI_COIN_TYPE)
    ]
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          data: [assetOne],
          hasNextPage: true,
          nextCursor: 'asset-page-2'
        }),
        rpcExchange(2, {
          data: [assetTwo, assetThree],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(3, {
          data: [overlappingGas, actualGas],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(4, '1000'),
        rpcExchange(5, devInspectResult()),
        rpcExchange(6, freshObjects(refs)),
        rpcExchange(7, dryRunResult(undefined, actualGas))
      ]
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const prepared = await adapter.previewSend({
      networkId: 'sui-mainnet',
      account: account(),
      assetId: TEST_COIN_TYPE,
      to: SUI_RECIPIENT,
      amountAtomic: '100'
    })
    expect(prepared.chainData.objectRefs.map((ref) => ref.objectId)).toEqual([
      assetOne.coinObjectId,
      assetTwo.coinObjectId,
      actualGas.coinObjectId
    ])
    expect(
      Transaction.from(prepared.signing.payload).getData().commands.map(
        (command) => command.$kind
      )
    ).toEqual(['MergeCoins', 'SplitCoins', 'TransferObjects'])
    fake.assertExhausted()
  })

  it('sweeps generic coin objects with the explicit source key reference', async () => {
    const assetOne = coin(11, 60n, TEST_COIN_TYPE)
    const assetTwo = coin(12, 50n, TEST_COIN_TYPE)
    const gas = coin(91, 10_000_000n)
    const refs = [
      preparedRef(assetOne, 'asset', TEST_COIN_TYPE),
      preparedRef(assetTwo, 'asset', TEST_COIN_TYPE),
      preparedRef(gas, 'gas')
    ]
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          data: [assetOne, assetTwo],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(2, {
          data: [gas],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(3, '1000'),
        rpcExchange(4, devInspectResult()),
        rpcExchange(5, freshObjects(refs)),
        rpcExchange(6, dryRunResult(undefined, gas))
      ]
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const prepared = await adapter.previewSweep({
      networkId: 'sui-mainnet',
      destinationAccount: account(),
      sourceKey: { id: 'imported:sweep', kind: 'imported-session' },
      assetId: TEST_COIN_TYPE,
      options: { sourceAddress: SUI_TEST_ADDRESS }
    })
    expect(prepared.operation).toBe('sweep')
    expect(prepared.intent.amountAtomic).toBe('110')
    expect(prepared.signing.key).toEqual({
      id: 'imported:sweep',
      kind: 'imported-session'
    })
    expect(
      Transaction.from(prepared.signing.payload).getData().commands.map(
        (command) => command.$kind
      )
    ).toEqual(['MergeCoins', 'TransferObjects'])
    fake.assertExhausted()
  })

  it('rebuilds once when object freshness changes, then commits only fresh refs', async () => {
    const staleCoin = coin(1, 20_000_000n, SUI_COIN_TYPE, '1')
    const freshCoin = coin(1, 20_000_000n, SUI_COIN_TYPE, '2')
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          data: [staleCoin],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(2, '1000'),
        rpcExchange(3, devInspectResult()),
        rpcExchange(
          4,
          freshObjects([preparedRef(freshCoin, 'gas')])
        ),
        rpcExchange(5, {
          data: [freshCoin],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(6, '1000'),
        rpcExchange(7, devInspectResult()),
        rpcExchange(8, freshObjects([preparedRef(freshCoin, 'gas')])),
        rpcExchange(9, dryRunResult(undefined, freshCoin))
      ]
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const prepared = await adapter.previewSend({
      networkId: 'sui-mainnet',
      account: account(),
      assetId: SUI_COIN_TYPE,
      to: SUI_RECIPIENT,
      amountAtomic: '1000000'
    })
    expect(prepared.chainData.staleRebuilds).toBe(1)
    expect(prepared.chainData.objectRefs[0].version).toBe('2')
    fake.assertExhausted()
  })

  it('rebuilds once when official stale-object details arrive in RPC error data', async () => {
    const staleCoin = coin(1, 20_000_000n, SUI_COIN_TYPE, '1')
    const freshCoin = coin(1, 20_000_000n, SUI_COIN_TYPE, '2')
    const freshRef = preparedRef(freshCoin, 'gas')
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          data: [staleCoin],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(2, '1000'),
        rpcFailureExchange(
          3,
          'Transaction execution failed',
          -32_000,
          'Transaction needs to be rebuilt because object 0x1 at version 1 is unavailable for consumption'
        ),
        rpcExchange(4, {
          data: [freshCoin],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(5, '1000'),
        rpcExchange(6, devInspectResult()),
        rpcExchange(7, freshObjects([freshRef])),
        rpcExchange(8, dryRunResult(undefined, freshCoin))
      ]
    })
    const prepared = await new SuiAdapter(context(fake.transport)).previewSend({
      networkId: 'sui-mainnet',
      account: account(),
      assetId: SUI_COIN_TYPE,
      to: SUI_RECIPIENT,
      amountAtomic: '1000000'
    })
    expect(prepared.chainData.staleRebuilds).toBe(1)
    expect(prepared.chainData.objectRefs[0].version).toBe('2')
    fake.assertExhausted()
  })

  it('fails closed for insufficient gas and dry-run rejection', async () => {
    const lowBalance = coin(1, 4_000_000n)
    const insufficient = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          data: [lowBalance],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(2, '1000'),
        rpcExchange(3, devInspectResult())
      ]
    })
    await expect(
      new SuiAdapter(context(insufficient.transport)).previewSend({
        networkId: 'sui-mainnet',
        account: account(),
        assetId: SUI_COIN_TYPE,
        to: SUI_RECIPIENT,
        amountAtomic: '1000000'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
    insufficient.assertExhausted()

    const rejected = createDeterministicFakeTransport({
      http: nativePreviewRoutes(
        [coin(2, 20_000_000n)],
        1,
        { status: 'failure', error: 'MoveAbort in transfer' }
      )
    })
    await expect(
      new SuiAdapter(context(rejected.transport)).previewSend({
        networkId: 'sui-mainnet',
        account: account(),
        assetId: SUI_COIN_TYPE,
        to: SUI_RECIPIENT,
        amountAtomic: '1000000'
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })
    rejected.assertExhausted()
  })

  it('returns exact native/generic balances and validates generic metadata', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          coinType: SUI_COIN_TYPE,
          coinObjectCount: 2,
          totalBalance: '9007199254740993',
          fundsInAddressBalance: '3',
          lockedBalance: {}
        }),
        rpcExchange(2, {
          coinType: TEST_COIN_TYPE,
          coinObjectCount: 1,
          totalBalance: '123456789012345678',
          fundsInAddressBalance: '0',
          lockedBalance: { epoch: '7' }
        }),
        rpcExchange(3, {
          decimals: 6,
          symbol: 'USDC',
          name: 'USD Coin',
          description: 'Test fixture coin',
          iconUrl: 'https://assets.example.invalid/usdc.png',
          id: objectId(77)
        })
      ]
    })
    const snapshot = await new SuiAdapter(context(fake.transport)).refreshBalances({
      networkId: 'sui-mainnet',
      account: account(),
      assets: [SUI_COIN_TYPE, TEST_COIN_TYPE]
    })
    expect(snapshot.balances).toEqual([
      expect.objectContaining({
        symbol: 'SUI',
        decimals: 9,
        amountAtomic: '9007199254740993'
      }),
      expect.objectContaining({
        symbol: 'USDC',
        decimals: 6,
        amountAtomic: '123456789012345678'
      })
    ])
    expect(snapshot.balances[1].metadata).toMatchObject({
      fundsInAddressBalance: '0',
      coinObjectBalance: '123456789012345678',
      addressBalanceSpendUnsupported: false
    })
    fake.assertExhausted()
  })

  it('rejects a requested balance response for the wrong coin type', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          coinType: TEST_COIN_TYPE,
          coinObjectCount: 1,
          totalBalance: '10',
          fundsInAddressBalance: '0',
          lockedBalance: {}
        })
      ]
    })
    await expect(
      new SuiAdapter(context(fake.transport)).refreshBalances({
        networkId: 'sui-mainnet',
        account: account(),
        assets: [SUI_COIN_TYPE]
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    fake.assertExhausted()
  })

  it('rejects malformed or unsafe coin metadata', async () => {
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          coinType: TEST_COIN_TYPE,
          coinObjectCount: 1,
          totalBalance: '10',
          lockedBalance: {}
        }),
        rpcExchange(2, {
          decimals: 999,
          symbol: 'BAD\u202e',
          name: 'Bad Coin',
          description: '',
          iconUrl: null,
          id: null
        })
      ]
    })
    await expect(
      new SuiAdapter(context(fake.transport)).refreshBalances({
        networkId: 'sui-mainnet',
        account: account(),
        assets: [TEST_COIN_TYPE]
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    fake.assertExhausted()
  })

  it('rejects MVR named coin types without direct or proxy network access', async () => {
    const fake = createDeterministicFakeTransport()
    const adapter = new SuiAdapter(context(fake.transport))
    await expect(
      withDirectNetworkBlocked(() =>
        adapter.refreshBalances({
          networkId: 'sui-mainnet',
          account: account(),
          assets: ['wallet.sui/coin::usdc::USDC']
        })
      )
    ).rejects.toMatchObject({ code: 'invalid_request' })
    expect(fake.requests).toHaveLength(0)
  })

  it('merges sent, received, and failed history with a composite cursor', async () => {
    const sentChange: BalanceChange = {
      owner: { AddressOwner: SUI_TEST_ADDRESS },
      coinType: SUI_COIN_TYPE,
      amount: '-2500123'
    }
    const receivedChange: BalanceChange = {
      owner: { AddressOwner: SUI_TEST_ADDRESS },
      coinType: TEST_COIN_TYPE,
      amount: '500'
    }
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, {
          data: [
            historyTransaction({
              transactionDigest: digest(30),
              sender: SUI_TEST_ADDRESS,
              balanceChanges: [sentChange]
            }),
            historyTransaction({
              transactionDigest: digest(31),
              sender: SUI_TEST_ADDRESS,
              status: { status: 'failure', error: 'MoveAbort' }
            }),
            historyTransaction({
              transactionDigest: digest(33),
              sender: SUI_TEST_ADDRESS,
              balanceChanges: [
                {
                  owner: { AddressOwner: SUI_TEST_ADDRESS },
                  coinType: TEST_COIN_TYPE,
                  amount: '-700'
                },
                {
                  owner: { AddressOwner: SUI_TEST_ADDRESS },
                  coinType: SUI_COIN_TYPE,
                  amount: '-2500000'
                }
              ]
            })
          ],
          hasNextPage: false,
          nextCursor: null
        }),
        rpcExchange(2, {
          data: [
            historyTransaction({
              transactionDigest: digest(32),
              sender: SUI_RECIPIENT,
              balanceChanges: [receivedChange],
              timestampMs: '1700000001000'
            })
          ],
          hasNextPage: true,
          nextCursor: digest(32)
        }),
        rpcExchange(3, {
          data: [],
          hasNextPage: false,
          nextCursor: null
        })
      ]
    })
    const adapter = new SuiAdapter(context(fake.transport))
    const first = await adapter.refreshHistory({
      networkId: 'sui-mainnet',
      account: account(),
      limit: 10
    })
    expect(first.complete).toBe(true)
    expect(first.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          transactionId: digest(30),
          direction: 'sent',
          amountAtomic: '123'
        }),
        expect.objectContaining({
          transactionId: digest(31),
          status: 'failed',
          amountAtomic: '0'
        }),
        expect.objectContaining({
          transactionId: digest(32),
          direction: 'received',
          amountAtomic: '500'
        }),
        expect.objectContaining({
          transactionId: digest(33),
          assetId: TEST_COIN_TYPE,
          direction: 'sent',
          amountAtomic: '700'
        })
      ])
    )
    expect(
      first.items.some(
        (item) =>
          item.transactionId === digest(33) && item.assetId === SUI_COIN_TYPE
      )
    ).toBe(false)
    expect(first.nextCursor).toBeUndefined()
    fake.assertExhausted()
  })

  it('broadcasts exact verified mainnet bytes through the injected transport', async () => {
    const { prepared } = await previewNative()
    const verified = await signedFor(prepared)
    const transactionDigest = prepared.chainData.transactionDigest
    const fake = createDeterministicFakeTransport({
      http: [
        rpcExchange(1, freshObjects(prepared.chainData.objectRefs)),
        rpcExchange(
          2,
          {
            digest: transactionDigest,
            effects: effects(transactionDigest)
          },
          'broadcast'
        )
      ]
    })
    await expect(
      withDirectNetworkBlocked(() =>
        new SuiAdapter(context(fake.transport, testKeypair(), () => NOW + 2))
          .broadcastPrepared(verified)
      )
    ).resolves.toMatchObject({
      transactionId: transactionDigest,
      endpointClass: 'broadcast'
    })
    expect(fake.requests).toHaveLength(2)
    fake.assertExhausted()
  })

  it('does not expose deterministic signing material in preview state or public errors', async () => {
    const { prepared } = await previewNative()
    const serialized = JSON.stringify(prepared)
    expect(serialized).not.toContain(SUI_TEST_MNEMONIC)
    expect(serialized).not.toContain('privateKey')
    expect(prepared.chainData.sdkVersion).toBe('2.23.1')

    const publicError = await new SuiAdapter(
      context(createDeterministicFakeTransport().transport)
    )
      .previewSend({
        networkId: 'sui-mainnet',
        account: account(),
        assetId: SUI_COIN_TYPE,
        to: 'not-an-address',
        amountAtomic: '1'
      })
      .catch((error: unknown) =>
        error instanceof Error && 'toPublicError' in error
          ? (error as { toPublicError(): unknown }).toPublicError()
          : error
      )
    expect(publicError).not.toHaveProperty('diagnostic')
    expect(publicError).not.toHaveProperty('cause')
  })
})
