import { Ed25519PrivateKey } from '@aptos-labs/ts-sdk'
import { describe, expect, it } from 'vitest'

import { AptosChainAdapter } from '../../src/main/chains/aptos/adapter'
import {
  aptosAuthenticationKeyFromPublicKey,
  aptosHexToBytes,
  aptosPrimaryFungibleStoreAddress,
  assembleAptosSignedTransaction,
  bytesToAptosHex,
  computeAptosTransactionHash,
  normalizeAptosAddressLong,
  parseAptosAssetId
} from '../../src/main/chains/aptos/codec'
import {
  APTOS_NATIVE_ASSET_ID,
  APTOS_SIGNED_FORMAT
} from '../../src/main/chains/aptos/constants'
import type {
  AptosNetworkConfig,
  AptosPreparedData,
  AptosPublicAccount
} from '../../src/main/chains/aptos/types'
import {
  createChainAccountDeriver,
  type ChainAccountDerivationRequest
} from '../../src/main/chains/foundation/adapter'
import {
  verifySignedPreparedTransaction,
  type PreparedTransaction,
  type SignedTransaction
} from '../../src/main/chains/foundation/preparedTransaction'
import {
  createDeterministicFakeTransport,
  type FakeHttpExchange,
  type FakeHttpResponse
} from '../../src/main/chains/foundation/testing/fakeTransport'
import { withDirectNetworkBlocked } from '../../src/main/chains/foundation/testing/networkLeak'
import { createTestChainTransport } from '../../src/main/chains/foundation/transport'

const NOW = 1_700_000_000_000
const FULLNODE = 'https://fullnode.example.invalid/v1'
const INDEXER = 'https://indexer.example.invalid/v1/graphql'
const SIMULATE =
  `${FULLNODE}/transactions/simulate` +
  '?estimate_gas_unit_price=false&estimate_max_gas_amount=false'
const NETWORK: AptosNetworkConfig = Object.freeze({
  networkId: 'aptos-localtest',
  displayName: 'Aptos deterministic local test',
  chainId: 2,
  fullnodeUrl: FULLNODE,
  indexerUrl: INDEXER,
  defaultMaxGasAmount: '200000',
  maximumGasAmount: '2000000',
  maximumGasUnitPrice: '1000000',
  maximumFeeOctas: '100000000',
  transactionExpirationSeconds: 600,
  maximumClockSkewSeconds: 120
})

const SOURCE_PRIVATE_KEY = new Ed25519PrivateKey(new Uint8Array(32).fill(7))
const DESTINATION_PRIVATE_KEY = new Ed25519PrivateKey(
  new Uint8Array(32).fill(8)
)
const SOURCE_PUBLIC_KEY = SOURCE_PRIVATE_KEY.publicKey().toUint8Array()
const DESTINATION_PUBLIC_KEY =
  DESTINATION_PRIVATE_KEY.publicKey().toUint8Array()
const SOURCE_ADDRESS =
  aptosAuthenticationKeyFromPublicKey(SOURCE_PUBLIC_KEY).address
const DESTINATION_ADDRESS =
  aptosAuthenticationKeyFromPublicKey(DESTINATION_PUBLIC_KEY).address
const SOURCE_LONG = normalizeAptosAddressLong(SOURCE_ADDRESS)
const DESTINATION_LONG = normalizeAptosAddressLong(DESTINATION_ADDRESS)
const SOURCE_KEY = Object.freeze({
  id: 'profile:aptos-source',
  kind: 'vault-profile' as const
})
const COIN_TYPE = '0x1::test_coin::TestCoin'
const COIN_ASSET_ID = `aptos:coin:${COIN_TYPE}`
const FA_ASSET_ID = `aptos:fa:${DESTINATION_ADDRESS}`
const TWC_SLIP10_VECTOR = Object.freeze({
  // Public test fixture from Wallet Core HDWalletTests.cpp at the pinned commit.
  mnemonic:
    'ripple scissors kick mammal hire column oak again sun offer wealth tomorrow wagon turn fatal',
  derivationPath: "m/44'/637'/0'/0'/0'",
  privateKey:
    '0x7f2634c0e2414a621e96e39c41d09021700cee12ee43328ed094c5580cd0bd6f',
  publicKey:
    '0x633e5c7e355bdd484706436ce1f06fdf280bd7c2229a7f9b6489684412c6967c',
  address:
    '0x5dcfa687ff18a005927332aeaa51f2708eb647243a4aea5f41407539f60f6ea8'
})

function json(value: unknown, status = 200): FakeHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: value === undefined ? '' : JSON.stringify(value)
  }
}

function route(
  endpointClass: FakeHttpExchange['endpointClass'],
  url: string,
  method: string,
  body: unknown,
  status = 200
): FakeHttpExchange {
  return {
    endpointClass,
    url,
    method,
    response: json(body, status)
  }
}

function ledgerRoute(timestampMicros = '1700000000000000'): FakeHttpExchange {
  return route('node', FULLNODE, 'GET', {
    chain_id: 2,
    ledger_version: '50',
    ledger_timestamp: timestampMicros
  })
}

function accountRoute(
  address: string,
  options: {
    sequenceNumber?: string
    authenticationKey?: string
    missing?: boolean
    ledgerVersion?: string
  } = {}
): FakeHttpExchange {
  const endpoint = `${FULLNODE}/accounts/${normalizeAptosAddressLong(address)}`
  return route(
    'node',
    options.ledgerVersion
      ? `${endpoint}?ledger_version=${options.ledgerVersion}`
      : endpoint,
    'GET',
    options.missing
      ? {
          error_code: 'account_not_found',
          message: 'Account not found'
        }
      : {
          sequence_number: options.sequenceNumber ?? '7',
          authentication_key: options.authenticationKey ?? address
        },
    options.missing ? 404 : 200
  )
}

function gasRoute(gasEstimate = '100'): FakeHttpExchange {
  return route('node', `${FULLNODE}/estimate_gas_price`, 'GET', {
    gas_estimate: gasEstimate
  })
}

function balanceRoute(
  amount: string,
  ledgerVersion?: string
): FakeHttpExchange {
  return route(
    'node',
    ledgerVersion
      ? `${FULLNODE}/view?ledger_version=${ledgerVersion}`
      : `${FULLNODE}/view`,
    'POST',
    [amount]
  )
}

function simulationRoute(args: {
  maxGasAmount: string
  success?: boolean
  vmStatus?: string
  gasUsed?: string
  gasUnitPrice?: string
}): FakeHttpExchange {
  return route('node', SIMULATE, 'POST', [
    {
      success: args.success ?? true,
      vm_status: args.vmStatus ?? 'Executed successfully',
      gas_used: args.gasUsed ?? '1000',
      gas_unit_price: args.gasUnitPrice ?? '100',
      max_gas_amount: args.maxGasAmount,
      version: '50'
    }
  ])
}

function metadataRoute(): FakeHttpExchange {
  return route('indexer', INDEXER, 'POST', {
    data: {
      ledger_infos: [{ chain_id: 2 }],
      fungible_asset_metadata: [
        {
          asset_type: COIN_TYPE,
          decimals: 6,
          name: 'Test Coin',
          symbol: 'TCOIN',
          token_standard: 'v1'
        },
        {
          asset_type: DESTINATION_LONG,
          decimals: 8,
          name: 'Test Fungible Asset',
          symbol: 'TFA',
          token_standard: 'v2'
        }
      ]
    }
  })
}

function makePublicAccount(
  address: string,
  publicKey: Uint8Array,
  index: number
): AptosPublicAccount {
  return {
    chainId: 'aptos',
    networkId: NETWORK.networkId,
    accountId: `${NETWORK.networkId}:${normalizeAptosAddressLong(address)}`,
    address,
    derivationPath: `m/44'/637'/${index}'/0'/0'`,
    publicKey: bytesToAptosHex(publicKey),
    metadata: {
      authenticationKey: address,
      signingScheme: 'ed25519',
      accountIndex: index,
      addressIndex: 0
    }
  }
}

function harness(routes: readonly FakeHttpExchange[], now = NOW): {
  adapter: AptosChainAdapter
  fake: ReturnType<typeof createDeterministicFakeTransport>
  derivations: ChainAccountDerivationRequest[]
} {
  const fake = createDeterministicFakeTransport({ http: routes })
  const derivations: ChainAccountDerivationRequest[] = []
  const deriver = createChainAccountDeriver({
    async derivePublicAccount(request) {
      derivations.push(request)
      return {
        address: SOURCE_ADDRESS,
        publicKey: SOURCE_PUBLIC_KEY,
        derivationPath: request.derivationPath
      }
    }
  })
  return {
    fake,
    derivations,
    adapter: new AptosChainAdapter(
      { transport: fake.transport, deriver, now: () => now },
      [NETWORK]
    )
  }
}

async function deriveSource(adapter: AptosChainAdapter): Promise<AptosPublicAccount> {
  return await adapter.derivePublicAccount({
    networkId: NETWORK.networkId,
    key: SOURCE_KEY,
    accountIndex: 0
  })
}

function nativePreviewRoutes(args: {
  recipientMissing?: boolean
  balance?: string
  firstSimulation?: FakeHttpExchange
  secondSimulation?: FakeHttpExchange
} = {}): readonly FakeHttpExchange[] {
  return [
    ledgerRoute(),
    accountRoute(SOURCE_ADDRESS),
    accountRoute(DESTINATION_ADDRESS, {
      missing: args.recipientMissing ?? false
    }),
    gasRoute(),
    balanceRoute(args.balance ?? '100000000'),
    args.firstSimulation ?? simulationRoute({ maxGasAmount: '200000' }),
    args.secondSimulation ?? simulationRoute({ maxGasAmount: '1250' })
  ]
}

async function buildNativePreview(): Promise<
  PreparedTransaction<AptosPreparedData>
> {
  const { adapter, fake } = harness(
    nativePreviewRoutes({ recipientMissing: true })
  )
  const account = await deriveSource(adapter)
  const prepared = await withDirectNetworkBlocked(() =>
    adapter.previewSend({
      networkId: NETWORK.networkId,
      account,
      assetId: APTOS_NATIVE_ASSET_ID,
      to: DESTINATION_ADDRESS,
      amountAtomic: '1000000'
    })
  )
  fake.assertExhausted()
  return prepared
}

function signPrepared(
  prepared: PreparedTransaction<AptosPreparedData>
): {
  signed: SignedTransaction
  encoded: Uint8Array
  transactionHash: string
} {
  const raw = aptosHexToBytes(
    prepared.chainData.rawTransactionHex,
    'test raw transaction'
  )
  const signature = SOURCE_PRIVATE_KEY.sign(
    prepared.signing.payload
  ).toUint8Array()
  const encoded = assembleAptosSignedTransaction({
    rawTransactionBytes: raw,
    publicKeyBytes: SOURCE_PUBLIC_KEY,
    signatureBytes: signature
  })
  const transactionHash = computeAptosTransactionHash(encoded)
  return {
    encoded,
    transactionHash,
    signed: {
      chainId: 'aptos',
      networkId: NETWORK.networkId,
      preparedCommitment: prepared.commitment,
      signingPayloadHash: prepared.signing.payloadHash,
      format: APTOS_SIGNED_FORMAT,
      encoded,
      transactionId: transactionHash
    }
  }
}

describe('Aptos ChainAdapter public account operations', () => {
  it('consumes the pinned Wallet Core SLIP-0010 derivation vector only across the opaque boundary', async () => {
    const privateKey = Ed25519PrivateKey.fromDerivationPath(
      TWC_SLIP10_VECTOR.derivationPath,
      TWC_SLIP10_VECTOR.mnemonic
    )
    expect(bytesToAptosHex(privateKey.toUint8Array())).toBe(
      TWC_SLIP10_VECTOR.privateKey
    )
    const publicKey = privateKey.publicKey().toUint8Array()
    expect(bytesToAptosHex(publicKey)).toBe(TWC_SLIP10_VECTOR.publicKey)

    const fake = createDeterministicFakeTransport()
    const deriver = createChainAccountDeriver({
      async derivePublicAccount(request) {
        expect(request.derivationPath).toBe(TWC_SLIP10_VECTOR.derivationPath)
        return {
          address: TWC_SLIP10_VECTOR.address,
          publicKey,
          derivationPath: request.derivationPath
        }
      }
    })
    const adapter = new AptosChainAdapter(
      { transport: fake.transport, deriver, now: () => NOW },
      [NETWORK]
    )
    const account = await adapter.derivePublicAccount({
      networkId: NETWORK.networkId,
      key: SOURCE_KEY,
      accountIndex: 0
    })

    expect(account.address).toBe(TWC_SLIP10_VECTOR.address)
    expect(account.publicKey).toBe(TWC_SLIP10_VECTOR.publicKey)
    expect(JSON.stringify(account)).not.toContain(TWC_SLIP10_VECTOR.mnemonic)
    expect(JSON.stringify(account)).not.toContain(
      TWC_SLIP10_VECTOR.privateKey.slice(2)
    )
    fake.assertExhausted()
  })

  it('derives Ed25519 public state through only the opaque signer boundary', async () => {
    const { adapter, fake, derivations } = harness([])
    const account = await deriveSource(adapter)

    expect(account).toEqual(
      makePublicAccount(SOURCE_ADDRESS, SOURCE_PUBLIC_KEY, 0)
    )
    expect(derivations).toEqual([
      {
        chainId: 'aptos',
        networkId: NETWORK.networkId,
        engine: 'wallet-core',
        key: SOURCE_KEY,
        derivationPath: "m/44'/637'/0'/0'/0'",
        coinType: 637,
        options: {
          curve: 'ed25519-slip10',
          signingScheme: 'legacy-ed25519'
        }
      }
    ])
    expect(JSON.stringify(account)).not.toContain(SOURCE_KEY.id)
    expect(JSON.stringify(account)).not.toContain('private')
    expect(adapter.descriptor.capabilities.previewSweep).toBe(true)
    fake.assertExhausted()
  })

  it('validates AIP-40 addresses and exposes a single receive address', async () => {
    const { adapter } = harness([])
    const account = await deriveSource(adapter)

    await expect(
      adapter.validateAddress({
        networkId: NETWORK.networkId,
        address: SOURCE_ADDRESS
      })
    ).resolves.toMatchObject({
      valid: true,
      normalizedAddress: SOURCE_ADDRESS,
      metadata: { standard: 'AIP-40' }
    })
    await expect(
      adapter.validateAddress({
        networkId: NETWORK.networkId,
        address: '0x00'
      })
    ).resolves.toMatchObject({ valid: false })
    await expect(
      adapter.getReceiveAddress({
        networkId: NETWORK.networkId,
        account
      })
    ).resolves.toMatchObject({
      address: SOURCE_ADDRESS,
      derivationPath: "m/44'/637'/0'/0'/0'"
    })
    await expect(
      adapter.getReceiveAddress({
        networkId: NETWORK.networkId,
        account,
        addressIndex: 1
      })
    ).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('rejects forged account IDs and address/public-key mismatches', async () => {
    const { adapter } = harness([])
    const account = await deriveSource(adapter)
    await expect(
      adapter.getReceiveAddress({
        networkId: NETWORK.networkId,
        account: { ...account, accountId: 'forged' }
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    await expect(
      adapter.getReceiveAddress({
        networkId: NETWORK.networkId,
        account: { ...account, address: DESTINATION_ADDRESS }
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    await expect(
      adapter.getReceiveAddress({
        networkId: NETWORK.networkId,
        account: { ...account, derivationPath: "m/44'/637'/1'/0'/0'" }
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })
})

describe('Aptos balances and history', () => {
  it('refreshes exact APT, legacy Coin, and Fungible Asset balances', async () => {
    const { adapter, fake } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS, { ledgerVersion: '50' }),
      metadataRoute(),
      balanceRoute('9007199254740993000', '50'),
      balanceRoute('123456789012345678', '50'),
      balanceRoute('987654321098765432', '50')
    ])
    const account = await deriveSource(adapter)

    const snapshot = await withDirectNetworkBlocked(() =>
      adapter.refreshBalances({
        networkId: NETWORK.networkId,
        account,
        assets: [APTOS_NATIVE_ASSET_ID, COIN_ASSET_ID, FA_ASSET_ID]
      })
    )

    expect(snapshot.blockReference).toBe('50')
    expect(snapshot.observedAt).toBe('2023-11-14T22:13:20.000Z')
    expect(snapshot.balances).toEqual([
      {
        assetId: APTOS_NATIVE_ASSET_ID,
        symbol: 'APT',
        decimals: 8,
        amountAtomic: '9007199254740993000',
        metadata: {
          name: 'Aptos Coin',
          standard: 'native',
          lookupKey: '0x1::aptos_coin::AptosCoin',
          accountCreated: true,
          tokenStandard: 'native'
        }
      },
      expect.objectContaining({
        assetId: COIN_ASSET_ID,
        symbol: 'TCOIN',
        decimals: 6,
        amountAtomic: '123456789012345678',
        metadata: expect.objectContaining({
          standard: 'coin',
          tokenStandard: 'v1'
        })
      }),
      expect.objectContaining({
        assetId: FA_ASSET_ID,
        symbol: 'TFA',
        decimals: 8,
        amountAtomic: '987654321098765432',
        metadata: expect.objectContaining({
          standard: 'fungible-asset',
          tokenStandard: 'v2'
        })
      })
    ])
    fake.assertExhausted()
  })

  it('returns zero without balance views for an account not yet created', async () => {
    const { adapter, fake } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS, { missing: true, ledgerVersion: '50' })
    ])
    const account = await deriveSource(adapter)
    const snapshot = await adapter.refreshBalances({
      networkId: NETWORK.networkId,
      account
    })

    expect(snapshot.balances[0]).toMatchObject({
      assetId: APTOS_NATIVE_ASSET_ID,
      amountAtomic: '0',
      metadata: { accountCreated: false }
    })
    fake.assertExhausted()
  })

  it('rejects native/paired-FA aliases and non-account 404 responses', async () => {
    const noNetwork = harness([])
    const account = await deriveSource(noNetwork.adapter)
    const pairedAddress = parseAptosAssetId(COIN_ASSET_ID).balanceAliases[1]
    await expect(
      noNetwork.adapter.refreshBalances({
        networkId: NETWORK.networkId,
        account,
        assets: [COIN_ASSET_ID, `aptos:fa:${pairedAddress}`]
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })

    const unrelated404 = harness([
      ledgerRoute(),
      route(
        'node',
        `${FULLNODE}/accounts/${SOURCE_LONG}?ledger_version=50`,
        'GET',
        { error_code: 'internal_error', message: 'routing failure' },
        404
      )
    ])
    const unrelatedAccount = await deriveSource(unrelated404.adapter)
    await expect(
      unrelated404.adapter.refreshBalances({
        networkId: NETWORK.networkId,
        account: unrelatedAccount
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('builds paginated received/sent history and verifies fullnode transactions', async () => {
    const receivedHash = `0x${'1'.repeat(64)}`
    const sentHash = `0x${'2'.repeat(64)}`
    const nativeStore = aptosPrimaryFungibleStoreAddress(
      SOURCE_ADDRESS,
      '0xa'
    )
    const { adapter, fake } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS, { ledgerVersion: '50' }),
      route('indexer', INDEXER, 'POST', {
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '50'
            }
          ],
          fungible_asset_activities: [
            {
              amount: '25',
              asset_type: '0x1::aptos_coin::AptosCoin',
              block_height: '44',
              event_index: '0',
              is_gas_fee: false,
              is_transaction_success: true,
              owner_address: SOURCE_LONG,
              storage_id: nativeStore,
              token_standard: 'v2',
              transaction_timestamp: '2023-11-14T22:13:19Z',
              transaction_version: '12',
              type: '0x1::fungible_asset::Deposit'
            },
            {
              amount: '7',
              asset_type: '0x1::aptos_coin::AptosCoin',
              block_height: '43',
              event_index: '0',
              is_gas_fee: false,
              is_transaction_success: true,
              owner_address: SOURCE_LONG,
              storage_id: nativeStore,
              token_standard: 'v2',
              transaction_timestamp: '2023-11-14T22:13:18Z',
              transaction_version: '11',
              type: '0x1::fungible_asset::Withdraw'
            }
          ]
        }
      }),
      route('node', `${FULLNODE}/transactions/by_version/12`, 'GET', {
        hash: receivedHash,
        version: '12',
        sender: DESTINATION_ADDRESS,
        success: true,
        vm_status: 'Executed successfully',
        timestamp: '1700000000000000',
        gas_used: '321',
        events: [
          {
            guid: { creation_number: '0', account_address: '0x0' },
            sequence_number: '0',
            type: '0x1::fungible_asset::Deposit',
            data: { store: nativeStore, amount: '25' }
          }
        ],
        changes: []
      }),
      route('node', `${FULLNODE}/transactions/by_version/11`, 'GET', {
        hash: sentHash,
        version: '11',
        sender: SOURCE_ADDRESS,
        success: true,
        vm_status: 'Executed successfully',
        timestamp: '1699999999000000',
        gas_used: '654',
        events: [
          {
            guid: { creation_number: '0', account_address: '0x0' },
            sequence_number: '0',
            type: '0x1::fungible_asset::Withdraw',
            data: { store: nativeStore, amount: '7' }
          }
        ],
        changes: []
      })
    ])
    const account = await deriveSource(adapter)

    const history = await adapter.refreshHistory({
      networkId: NETWORK.networkId,
      account,
      limit: 2
    })

    expect(history.complete).toBe(false)
    expect(history.nextCursor).toBe('v1:50:11:0')
    expect(history.items).toEqual([
      expect.objectContaining({
        id: '12:0:aptos:apt',
        transactionId: receivedHash,
        status: 'confirmed',
        direction: 'received',
        amountAtomic: '25',
        timestamp: '2023-11-14T22:13:20.000Z'
      }),
      expect.objectContaining({
        id: '11:0:aptos:apt',
        transactionId: sentHash,
        status: 'confirmed',
        direction: 'sent',
        amountAtomic: '7',
        timestamp: '2023-11-14T22:13:19.000Z'
      })
    ])
    fake.assertExhausted()
  })

  it('binds legacy Coin activity to the exact CoinStore event handle', async () => {
    const nativeStore = aptosPrimaryFungibleStoreAddress(
      SOURCE_ADDRESS,
      '0xa'
    )
    const transactionHash = `0x${'4'.repeat(64)}`
    const routes = (
      eventCreationNumber: string,
      deletedCoinStore = false
    ): readonly FakeHttpExchange[] => [
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS, { ledgerVersion: '50' }),
      route('indexer', INDEXER, 'POST', {
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '50'
            }
          ],
          fungible_asset_activities: [
            {
              amount: '99',
              asset_type: '0x1::aptos_coin::AptosCoin',
              block_height: '45',
              event_index: '0',
              is_gas_fee: false,
              is_transaction_success: true,
              owner_address: SOURCE_LONG,
              storage_id: nativeStore,
              token_standard: 'v1',
              transaction_timestamp: '2023-11-14T22:13:20Z',
              transaction_version: '13',
              type: '0x1::coin::WithdrawEvent'
            }
          ]
        }
      }),
      route('node', `${FULLNODE}/transactions/by_version/13`, 'GET', {
        hash: transactionHash,
        version: '13',
        sender: SOURCE_ADDRESS,
        success: true,
        vm_status: 'Executed successfully',
        timestamp: '1700000000000000',
        gas_used: '10',
        events: [
          {
            guid: {
              creation_number: eventCreationNumber,
              account_address: SOURCE_ADDRESS
            },
            sequence_number: '8',
            type: '0x1::coin::WithdrawEvent',
            data: { amount: '99' }
          },
          ...(deletedCoinStore
            ? [
                {
                  guid: {
                    creation_number: '0',
                    account_address: '0x0'
                  },
                  sequence_number: '0',
                  type: '0x1::coin::CoinStoreDeletion',
                  data: {
                    coin_type: '0x1::aptos_coin::AptosCoin',
                    event_handle_creation_address: SOURCE_ADDRESS,
                    deleted_deposit_event_handle_creation_number: '1',
                    deleted_withdraw_event_handle_creation_number: '2'
                  }
                }
              ]
            : [])
        ],
        changes: deletedCoinStore
          ? []
          : [
              {
                type: 'write_resource',
                address: SOURCE_ADDRESS,
                data: {
                  type: '0x1::coin::CoinStore<0x1::aptos_coin::AptosCoin>',
                  data: {
                    coin: { value: '1000' },
                    frozen: false,
                    deposit_events: {
                      counter: '7',
                      guid: {
                        id: { addr: SOURCE_ADDRESS, creation_num: '1' }
                      }
                    },
                    withdraw_events: {
                      counter: '9',
                      guid: {
                        id: { addr: SOURCE_ADDRESS, creation_num: '2' }
                      }
                    }
                  }
                }
              }
            ]
      })
    ]
    const { adapter, fake } = harness(routes('2'))
    const account = await deriveSource(adapter)

    const history = await adapter.refreshHistory({
      networkId: NETWORK.networkId,
      account,
      limit: 10
    })

    expect(history.items).toEqual([
      expect.objectContaining({
        transactionId: transactionHash,
        direction: 'sent',
        assetId: APTOS_NATIVE_ASSET_ID,
        amountAtomic: '99'
      })
    ])
    fake.assertExhausted()

    const mismatch = harness(routes('3'))
    const mismatchAccount = await deriveSource(mismatch.adapter)
    await expect(
      mismatch.adapter.refreshHistory({
        networkId: NETWORK.networkId,
        account: mismatchAccount,
        limit: 10
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    mismatch.fake.assertExhausted()

    const migrated = harness(routes('2', true))
    const migratedAccount = await deriveSource(migrated.adapter)
    await expect(
      migrated.adapter.refreshHistory({
        networkId: NETWORK.networkId,
        account: migratedAccount,
        limit: 10
      })
    ).resolves.toMatchObject({
      items: [
        expect.objectContaining({
          direction: 'sent',
          amountAtomic: '99'
        })
      ]
    })
    migrated.fake.assertExhausted()
  })

  it('fails closed when the indexer returns another owner', async () => {
    const { adapter } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS, { ledgerVersion: '50' }),
      route('indexer', INDEXER, 'POST', {
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '50'
            }
          ],
          fungible_asset_activities: [
            {
              amount: '1',
              asset_type: '0x1::aptos_coin::AptosCoin',
              block_height: '1',
              event_index: '0',
              is_gas_fee: false,
              is_transaction_success: true,
              owner_address: DESTINATION_ADDRESS,
              storage_id: DESTINATION_ADDRESS,
              token_standard: 'v2',
              transaction_timestamp: '2023-11-14T22:13:20Z',
              transaction_version: '1',
              type: 'deposit'
            }
          ]
        }
      })
    ])
    const account = await deriveSource(adapter)
    await expect(
      adapter.refreshHistory({
        networkId: NETWORK.networkId,
        account
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })

  it.each([
    {
      label: 'an unsupported activity type',
      activityType: '0x1::unknown_history::Unexpected',
      activityAmount: '1',
      eventAmount: '1'
    },
    {
      label: 'a fabricated activity amount',
      activityType: '0x1::fungible_asset::Deposit',
      activityAmount: '2',
      eventAmount: '1'
    }
  ])('fails closed on $label', async ({
    activityType,
    activityAmount,
    eventAmount
  }) => {
    const nativeStore = aptosPrimaryFungibleStoreAddress(
      SOURCE_ADDRESS,
      '0xa'
    )
    const { adapter } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS, { ledgerVersion: '50' }),
      route('indexer', INDEXER, 'POST', {
        data: {
          ledger_infos: [{ chain_id: 2 }],
          processor_status: [
            {
              processor: 'fungible_asset_processor',
              last_success_version: '50'
            }
          ],
          fungible_asset_activities: [
            {
              amount: activityAmount,
              asset_type: '0x1::aptos_coin::AptosCoin',
              block_height: '1',
              event_index: '0',
              is_gas_fee: false,
              is_transaction_success: true,
              owner_address: SOURCE_LONG,
              storage_id: nativeStore,
              token_standard: 'v2',
              transaction_timestamp: '2023-11-14T22:13:20Z',
              transaction_version: '1',
              type: activityType
            }
          ]
        }
      }),
      route('node', `${FULLNODE}/transactions/by_version/1`, 'GET', {
        hash: `0x${'3'.repeat(64)}`,
        version: '1',
        sender: DESTINATION_ADDRESS,
        success: true,
        vm_status: 'Executed successfully',
        timestamp: '1700000000000000',
        gas_used: '1',
        events: [
          {
            guid: { creation_number: '0', account_address: '0x0' },
            sequence_number: '0',
            type: activityType,
            data: { store: nativeStore, amount: eventAmount }
          }
        ],
        changes: []
      })
    ])
    const account = await deriveSource(adapter)
    await expect(
      adapter.refreshHistory({
        networkId: NETWORK.networkId,
        account
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })
})

describe('Aptos send, sweep, simulation, and gas policy', () => {
  it('previews an account-creating APT send with two-stage gas simulation', async () => {
    const { adapter, fake } = harness(
      nativePreviewRoutes({ recipientMissing: true })
    )
    const account = await deriveSource(adapter)

    const prepared = await withDirectNetworkBlocked(() =>
      adapter.previewSend({
        networkId: NETWORK.networkId,
        account,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '1000000'
      })
    )

    expect(prepared.intent).toMatchObject({
      from: SOURCE_ADDRESS,
      to: DESTINATION_ADDRESS,
      amountAtomic: '1000000',
      fee: {
        assetId: APTOS_NATIVE_ASSET_ID,
        amountAtomic: '125000',
        maximum: true
      }
    })
    expect(prepared.intent.warnings[0]).toMatch(/creates/u)
    expect(prepared.expiresAtMs).toBe(NOW + 600_000)
    expect(prepared.chainData).toMatchObject({
      sequenceNumber: '7',
      chainId: 2,
      gasUnitPrice: '100',
      maxGasAmount: '1250',
      gasUsed: '1000',
      expirationTimestampSecs: '1700000600',
      assetStandard: 'native',
      entryFunction: '0x1::aptos_account::transfer',
      recipientAccountExisted: false,
      simulationLedgerVersion: '50'
    })
    expect(prepared.signing.key).toEqual(SOURCE_KEY)
    expect(prepared.signing.payload).toEqual(
      aptosHexToBytes(
        `0x${Buffer.from(prepared.signing.payload).toString('hex')}`,
        'round-trip payload'
      )
    )
    fake.assertExhausted()
  })

  it('sweeps APT while reserving the final maximum fee', async () => {
    const firstMaximum = '99999'
    const { adapter, fake } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS),
      gasRoute(),
      balanceRoute('10000000'),
      simulationRoute({ maxGasAmount: firstMaximum }),
      simulationRoute({ maxGasAmount: '1250' })
    ])
    const sourceAccount = await deriveSource(adapter)
    const destinationAccount = makePublicAccount(
      DESTINATION_ADDRESS,
      DESTINATION_PUBLIC_KEY,
      1
    )

    const prepared = await adapter.previewSweep({
      networkId: NETWORK.networkId,
      sourceAccount,
      destinationAccount,
      sourceKey: SOURCE_KEY,
      assetId: APTOS_NATIVE_ASSET_ID
    })

    expect(prepared.operation).toBe('sweep')
    expect(prepared.intent.amountAtomic).toBe('9875000')
    expect(prepared.intent.fee?.amountAtomic).toBe('125000')
    expect(prepared.intent.warnings[0]).toMatch(/reserves/u)
    fake.assertExhausted()
  })

  it('sweeps a Fungible Asset completely while preserving APT gas', async () => {
    const { adapter, fake } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS),
      gasRoute(),
      balanceRoute('100000000'),
      balanceRoute('444444444444444444'),
      simulationRoute({ maxGasAmount: '200000' }),
      simulationRoute({ maxGasAmount: '1250' })
    ])
    const sourceAccount = await deriveSource(adapter)
    const destinationAccount = makePublicAccount(
      DESTINATION_ADDRESS,
      DESTINATION_PUBLIC_KEY,
      1
    )

    const prepared = await adapter.previewSweep({
      networkId: NETWORK.networkId,
      sourceAccount,
      destinationAccount,
      sourceKey: SOURCE_KEY,
      assetId: FA_ASSET_ID
    })

    expect(prepared.intent.amountAtomic).toBe('444444444444444444')
    expect(prepared.intent.fee?.amountAtomic).toBe('125000')
    expect(prepared.chainData).toMatchObject({
      assetStandard: 'fungible-asset',
      entryFunction: '0x1::aptos_account::transfer_fungible_assets'
    })
    expect(prepared.intent.warnings[0]).toMatch(/complete token balance/u)
    fake.assertExhausted()
  })

  it.each([
    ['SEQUENCE_NUMBER_TOO_OLD', 'stale_state'],
    ['TRANSACTION_EXPIRED', 'preview_expired'],
    ['INSUFFICIENT_BALANCE_FOR_TRANSACTION_FEE', 'insufficient_balance'],
    ['OUT_OF_GAS', 'fee_unavailable'],
    ['INVALID_AUTH_KEY', 'signing_failed']
  ])(
    'maps simulation VM status %s to %s',
    async (vmStatus, expectedCode) => {
      const { adapter } = harness([
        ledgerRoute(),
        accountRoute(SOURCE_ADDRESS),
        accountRoute(DESTINATION_ADDRESS),
        gasRoute(),
        balanceRoute('100000000'),
        simulationRoute({
          maxGasAmount: '200000',
          success: false,
          vmStatus
        })
      ])
      const account = await deriveSource(adapter)
      await expect(
        adapter.previewSend({
          networkId: NETWORK.networkId,
          account,
          assetId: APTOS_NATIVE_ASSET_ID,
          to: DESTINATION_ADDRESS,
          amountAtomic: '1000000'
        })
      ).rejects.toMatchObject({ code: expectedCode })
    }
  )

  it('rejects insufficient resources, stale clocks, and rotated authentication keys', async () => {
    const insufficient = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS),
      gasRoute(),
      balanceRoute('100')
    ])
    const insufficientAccount = await deriveSource(insufficient.adapter)
    await expect(
      insufficient.adapter.previewSend({
        networkId: NETWORK.networkId,
        account: insufficientAccount,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '100'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })

    const staleClock = harness([
      ledgerRoute('1699999000000000'),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS),
      gasRoute()
    ])
    const staleAccount = await deriveSource(staleClock.adapter)
    await expect(
      staleClock.adapter.previewSend({
        networkId: NETWORK.networkId,
        account: staleAccount,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'stale_state' })

    const rotated = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS, {
        authenticationKey: DESTINATION_ADDRESS
      })
    ])
    const rotatedAccount = await deriveSource(rotated.adapter)
    await expect(
      rotated.adapter.previewSend({
        networkId: NETWORK.networkId,
        account: rotatedAccount,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'signer_unavailable' })
  })

  it('enforces explicit gas/fee limits and signer availability', async () => {
    const { adapter } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS)
    ])
    const account = await deriveSource(adapter)

    await expect(
      adapter.previewSend({
        networkId: NETWORK.networkId,
        account,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '1',
        options: { gasUnitPrice: '1000001' }
      })
    ).rejects.toMatchObject({ code: 'fee_unavailable' })

    adapter.dispose()
    await expect(
      adapter.previewSend({
        networkId: NETWORK.networkId,
        account,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'signer_unavailable' })
  })

  it('enforces maximum-gas and maximum-fee policy for explicit values', async () => {
    const excessiveGas = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS)
    ])
    const excessiveGasAccount = await deriveSource(excessiveGas.adapter)
    await expect(
      excessiveGas.adapter.previewSend({
        networkId: NETWORK.networkId,
        account: excessiveGasAccount,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '1',
        options: {
          gasUnitPrice: '100',
          maxGasAmount: '2000001'
        }
      })
    ).rejects.toMatchObject({ code: 'fee_unavailable' })

    const excessiveFee = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS),
      balanceRoute('1000000000'),
      simulationRoute({
        maxGasAmount: '101',
        gasUnitPrice: '1000000',
        gasUsed: '100'
      })
    ])
    const excessiveFeeAccount = await deriveSource(excessiveFee.adapter)
    await expect(
      excessiveFee.adapter.previewSend({
        networkId: NETWORK.networkId,
        account: excessiveFeeAccount,
        assetId: APTOS_NATIVE_ASSET_ID,
        to: DESTINATION_ADDRESS,
        amountAtomic: '1',
        options: {
          gasUnitPrice: '1000000',
          maxGasAmount: '101'
        }
      })
    ).rejects.toMatchObject({ code: 'fee_unavailable' })
  })

  it('re-simulates until the final gas usage retains the safety margin', async () => {
    const { adapter, fake } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      accountRoute(DESTINATION_ADDRESS),
      gasRoute(),
      balanceRoute('100000000'),
      simulationRoute({ maxGasAmount: '200000', gasUsed: '1000' }),
      simulationRoute({ maxGasAmount: '1250', gasUsed: '1200' }),
      simulationRoute({ maxGasAmount: '1500', gasUsed: '1200' })
    ])
    const account = await deriveSource(adapter)
    const prepared = await adapter.previewSend({
      networkId: NETWORK.networkId,
      account,
      assetId: APTOS_NATIVE_ASSET_ID,
      to: DESTINATION_ADDRESS,
      amountAtomic: '1'
    })

    expect(prepared.chainData.maxGasAmount).toBe('1500')
    expect(prepared.intent.fee?.amountAtomic).toBe('150000')
    fake.assertExhausted()
  })
})

describe('Aptos signed transaction broadcast verification', () => {
  it('verifies signature, committed fields, and local hash before proxy broadcast', async () => {
    const prepared = await buildNativePreview()
    const { signed, transactionHash } = signPrepared(prepared)
    const verified = verifySignedPreparedTransaction(prepared, signed, NOW + 1)
    const { adapter, fake } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      route('broadcast', `${FULLNODE}/transactions`, 'POST', {
        hash: transactionHash
      })
    ], NOW + 1)

    const result = await withDirectNetworkBlocked(() =>
      adapter.broadcastPrepared(verified)
    )

    expect(result).toEqual({
      transactionId: transactionHash,
      acceptedAt: '2023-11-14T22:13:20.001Z',
      endpointClass: 'broadcast',
      metadata: {
        sequenceNumber: '7',
        simulationVmStatus: 'Executed successfully',
        simulationLedgerVersion: '50'
      }
    })
    fake.assertExhausted()
  })

  it('broadcasts an immutable snapshot of the bytes verified before awaits', async () => {
    const prepared = await buildNativePreview()
    const { signed, encoded, transactionHash } = signPrepared(prepared)
    const verified = verifySignedPreparedTransaction(prepared, signed, NOW + 1)
    const expectedBytes = Uint8Array.from(encoded)
    const fake = createDeterministicFakeTransport({
      http: [
        ledgerRoute(),
        accountRoute(SOURCE_ADDRESS),
        route('broadcast', `${FULLNODE}/transactions`, 'POST', {
          hash: transactionHash
        })
      ]
    })
    let submittedBytes: Uint8Array | undefined
    const transport = createTestChainTransport({
      async fetch(endpointClass, input, init) {
        if (endpointClass === 'broadcast' && init?.body instanceof Uint8Array) {
          submittedBytes = Uint8Array.from(init.body)
        }
        return await fake.transport.fetch(endpointClass, input, init)
      },
      async getEthersUrl(request, signal) {
        return await fake.transport.getEthersUrl(request, signal)
      },
      async connectTls(endpointClass, host, port) {
        return await fake.transport.connectTls(endpointClass, host, port)
      }
    })
    const deriver = createChainAccountDeriver({
      async derivePublicAccount(request) {
        return {
          address: SOURCE_ADDRESS,
          publicKey: SOURCE_PUBLIC_KEY,
          derivationPath: request.derivationPath
        }
      }
    })
    const adapter = new AptosChainAdapter(
      { transport, deriver, now: () => NOW + 1 },
      [NETWORK]
    )

    const broadcast = adapter.broadcastPrepared(verified)
    signed.encoded.fill(0)
    await expect(broadcast).resolves.toMatchObject({
      transactionId: transactionHash
    })
    expect(submittedBytes).toEqual(expectedBytes)
    fake.assertExhausted()
  })

  it('rejects mutated signatures and signer-supplied hash mismatches before networking', async () => {
    const prepared = await buildNativePreview()
    const signedResult = signPrepared(prepared)
    const badHash: SignedTransaction = {
      ...signedResult.signed,
      transactionId: `0x${'f'.repeat(64)}`
    }
    const badHashVerified = verifySignedPreparedTransaction(
      prepared,
      badHash,
      NOW + 1
    )
    const noNetwork = harness([])
    await expect(
      noNetwork.adapter.broadcastPrepared(badHashVerified)
    ).rejects.toMatchObject({ code: 'verification_failed' })

    const mutated = Uint8Array.from(signedResult.encoded)
    mutated[mutated.length - 1] ^= 1
    const badSignature: SignedTransaction = {
      ...signedResult.signed,
      encoded: mutated,
      transactionId: undefined
    }
    const badSignatureVerified = verifySignedPreparedTransaction(
      prepared,
      badSignature,
      NOW + 1
    )
    await expect(
      noNetwork.adapter.broadcastPrepared(badSignatureVerified)
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })

  it('rejects stale sequence, expiry, and node hash mismatch', async () => {
    const prepared = await buildNativePreview()
    const { signed, transactionHash } = signPrepared(prepared)
    const verified = verifySignedPreparedTransaction(prepared, signed, NOW + 1)

    const stale = harness(
      [ledgerRoute(), accountRoute(SOURCE_ADDRESS, { sequenceNumber: '8' })],
      NOW + 1
    )
    await expect(
      stale.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'stale_state' })

    const expired = harness([ledgerRoute('1700000600000000')], NOW + 1)
    await expect(
      expired.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'preview_expired' })

    const mismatch = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      route('broadcast', `${FULLNODE}/transactions`, 'POST', {
        hash: `0x${'9'.repeat(64)}`
      })
    ], NOW + 1)
    await expect(
      mismatch.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'verification_failed' })
    expect(transactionHash).not.toBe(`0x${'9'.repeat(64)}`)
  })

  it('maps numeric Aptos REST VM rejection codes without trusting message text', async () => {
    const prepared = await buildNativePreview()
    const { signed } = signPrepared(prepared)
    const verified = verifySignedPreparedTransaction(prepared, signed, NOW + 1)
    const { adapter } = harness([
      ledgerRoute(),
      accountRoute(SOURCE_ADDRESS),
      route(
        'broadcast',
        `${FULLNODE}/transactions`,
        'POST',
        {
          error_code: 'vm_error',
          vm_error_code: 3,
          message: 'rejected'
        },
        400
      )
    ], NOW + 1)

    await expect(
      adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'stale_state' })
  })
})
