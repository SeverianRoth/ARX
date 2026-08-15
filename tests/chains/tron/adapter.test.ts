import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  createChainAccountDeriver,
  type ChainAdapterContext
} from '../../../src/main/chains/foundation/adapter'
import { verifySignedPreparedTransaction } from '../../../src/main/chains/foundation/preparedTransaction'
import {
  createDeterministicFakeTransport,
  type FakeHttpExchange
} from '../../../src/main/chains/foundation/testing/fakeTransport'
import { decodeTronAddress } from '../../../src/main/chains/tron/address'
import {
  createTronAdapter,
  type TronAdapter
} from '../../../src/main/chains/tron/adapter'
import { TRON_MAINNET_USDT } from '../../../src/main/chains/tron/config'
import { parseTronChainParameters } from '../../../src/main/chains/tron/nodeState'
import {
  TRON_ASSET_TRX,
  type TronNetworkConfig,
  type TronPreparedData,
  type TronPublicAccount,
  type TronTokenDefinition
} from '../../../src/main/chains/tron/types'
import { TRON_SIGNED_FORMAT } from '../../../src/main/chains/tron/walletCoreCodec'
import type { PreparedTransaction } from '../../../src/main/chains/foundation/preparedTransaction'
import {
  jsonResponse,
  signedTrxTransaction,
  TRON_SOURCE,
  TRON_TRANSACTION_RECIPIENT,
  TRON_VECTOR_NOW,
  TRX_TRANSACTION_ID,
  unsignedTrxTransaction
} from './fixtures'

const FULL_NODE = 'https://full.example.invalid'
const SOLIDITY_NODE = 'https://solid.example.invalid'
const SOURCE_KEY = { id: 'vault:tron-source', kind: 'vault-profile' } as const

const TEST_TOKEN: TronTokenDefinition = {
  assetId: 'tron:trc20:test-usd',
  contractAddress: TRON_TRANSACTION_RECIPIENT.base58,
  name: 'Test USD',
  symbol: 'TUSD',
  decimals: 6,
  metadataPolicy: 'exact',
  issuer: 'custom'
}

const FAKE_MAINNET: TronNetworkConfig = {
  networkId: 'tron-mainnet',
  displayName: 'TRON deterministic mainnet fixture',
  fullNodeUrl: FULL_NODE,
  solidityNodeUrl: SOLIDITY_NODE,
  isTestnet: false,
  broadcastPolicy: 'disabled',
  historyScanBlocks: 2,
  energySafetyMultiplierBps: 12_000,
  tokens: []
}

function route(
  endpointClass: 'node' | 'broadcast',
  url: string,
  value: unknown,
  status = 200
): FakeHttpExchange {
  return {
    endpointClass,
    url,
    method: 'POST',
    response: { status, ...jsonResponse(value) }
  }
}

function full(path: string, value: unknown, status = 200): FakeHttpExchange {
  return route('node', `${FULL_NODE}/wallet/${path}`, value, status)
}

function solidity(path: string, value: unknown): FakeHttpExchange {
  return route('node', `${SOLIDITY_NODE}/walletsolidity/${path}`, value)
}

function account(address: string, balance: string): Record<string, unknown> {
  return { address, balance }
}

function resources(options: {
  free?: string
  staked?: string
  energy?: string
} = {}): Record<string, unknown> {
  return {
    freeNetLimit: options.free ?? '0',
    freeNetUsed: '0',
    NetLimit: options.staked ?? '0',
    NetUsed: '0',
    EnergyLimit: options.energy ?? '0',
    EnergyUsed: '0'
  }
}

function chainParameters(): Record<string, unknown> {
  return {
    chainParameter: [
      { key: 'getTransactionFee', value: '1000' },
      { key: 'getEnergyFee', value: '100' },
      { key: 'getMaxFeeLimit', value: '15000000000' },
      { key: 'getCreateAccountFee', value: '100000' },
      {
        key: 'getCreateNewAccountFeeInSystemContract',
        value: '1000000'
      }
    ]
  }
}

function trxPreviewRoutes(options: {
  balance?: string
  resource?: Record<string, unknown>
  recipientActivated?: boolean
} = {}): FakeHttpExchange[] {
  return [
    solidity(
      'getaccount',
      account(TRON_SOURCE.hex, options.balance ?? '10000000')
    ),
    full('getaccountresource', options.resource ?? resources({ free: '1000' })),
    full('getchainparameters', chainParameters()),
    solidity(
      'getaccount',
      options.recipientActivated === false
        ? {}
        : account(TRON_TRANSACTION_RECIPIENT.hex, '0')
    ),
    full('createtransaction', unsignedTrxTransaction())
  ]
}

function adapterHarness(
  http: readonly FakeHttpExchange[],
  network: TronNetworkConfig = FAKE_MAINNET,
  now: () => number = () => TRON_VECTOR_NOW
): {
  readonly adapter: TronAdapter
  readonly fake: ReturnType<typeof createDeterministicFakeTransport>
} {
  const fake = createDeterministicFakeTransport({ http })
  const deriver = createChainAccountDeriver({
    async derivePublicAccount(request) {
      if (request.derivationPath.endsWith('/0/0')) {
        return {
          address: TRON_SOURCE.base58,
          publicKey: Buffer.from(TRON_SOURCE.publicKey, 'hex'),
          derivationPath: request.derivationPath
        }
      }
      if (request.derivationPath.endsWith('/0/1')) {
        return {
          address: TRON_TRANSACTION_RECIPIENT.base58,
          derivationPath: request.derivationPath
        }
      }
      throw new Error(`Unexpected derivation path ${request.derivationPath}`)
    }
  })
  const context: ChainAdapterContext = { transport: fake.transport, deriver, now }
  return {
    adapter: createTronAdapter(context, { networks: [network] }),
    fake
  }
}

async function sourceAccount(adapter: TronAdapter): Promise<TronPublicAccount> {
  return await adapter.derivePublicAccount({
    networkId: FAKE_MAINNET.networkId,
    key: SOURCE_KEY,
    accountIndex: 0,
    addressIndex: 0
  })
}

function signedFor(prepared: PreparedTransaction<TronPreparedData>) {
  return {
    chainId: prepared.chainId,
    networkId: prepared.networkId,
    preparedCommitment: prepared.commitment,
    signingPayloadHash: prepared.signing.payloadHash,
    format: TRON_SIGNED_FORMAT,
    encoded: new TextEncoder().encode(JSON.stringify(signedTrxTransaction())),
    transactionId: TRX_TRANSACTION_ID
  }
}

function abiWord(value: bigint): string {
  return value.toString(16).padStart(64, '0')
}

function abiBytes32(value: string): string {
  return Buffer.from(value, 'utf8').toString('hex').padEnd(64, '0')
}

function constantResult(data: string): Record<string, unknown> {
  return {
    result: { result: true },
    constant_result: [data],
    energy_used: '1'
  }
}

const TRC20_RECIPIENT_HEX = '41dbd7c53729b3310e1843083000fa84abad996961'
const TRC20_RECIPIENT = decodeTronAddress(TRC20_RECIPIENT_HEX).base58
const TRC20_DATA = `a9059cbb${TRC20_RECIPIENT_HEX.padStart(64, '0')}${abiWord(1_000n)}`
const TRC20_BASE_RAW_HEX =
  '0a027b3b2208b21ace8d6ac20e7e40d8abb9bae62c5aae01081f12a9010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e747261637412740a15415cd0fb0ab3ce40f3051414c604b27756e69e43db121541521ea197907927725ef36d70f25f850d1659c7c72244a9059cbb000000000000000000000041dbd7c53729b3310e1843083000fa84abad99696100000000000000000000000000000000000000000000000000000000000003e870d889a4a9e62c'
const TRC20_RAW_HEX = `${TRC20_BASE_RAW_HEX}9001809bee02`
const TRC20_TRANSACTION_ID = createHash('sha256')
  .update(Buffer.from(TRC20_RAW_HEX, 'hex'))
  .digest('hex')

function unsignedTrc20Transaction(callValue?: string): Record<string, unknown> {
  return {
    raw_data: {
      contract: [
        {
          parameter: {
            type_url: 'type.googleapis.com/protocol.TriggerSmartContract',
            value: {
              ...(callValue === undefined ? {} : { call_value: callValue }),
              contract_address: TRON_TRANSACTION_RECIPIENT.hex,
              data: TRC20_DATA,
              owner_address: TRON_SOURCE.hex
            }
          },
          type: 'TriggerSmartContract'
        }
      ],
      expiration: 1_539_331_479_000,
      fee_limit: 6_000_000,
      ref_block_bytes: '7b3b',
      ref_block_hash: 'b21ace8d6ac20e7e',
      timestamp: TRON_VECTOR_NOW
    },
    raw_data_hex: TRC20_RAW_HEX,
    txID: TRC20_TRANSACTION_ID,
    visible: false
  }
}

function tokenPreviewRoutes(options: {
  trxBalance?: string
  resource?: Record<string, unknown>
  symbol?: string
  callValue?: string
} = {}): FakeHttpExchange[] {
  return [
    solidity(
      'getaccount',
      account(TRON_SOURCE.hex, options.trxBalance ?? '10000000')
    ),
    full(
      'getaccountresource',
      options.resource ?? resources({ free: '1000' })
    ),
    full('getchainparameters', chainParameters()),
    solidity('getaccount', {}),
    solidity('triggerconstantcontract', constantResult(abiBytes32('Test USD'))),
    solidity(
      'triggerconstantcontract',
      constantResult(abiBytes32(options.symbol ?? 'TUSD'))
    ),
    solidity('triggerconstantcontract', constantResult(abiWord(6n))),
    solidity('triggerconstantcontract', constantResult(abiWord(1_000n))),
    full('estimateenergy', {}, 404),
    full('triggerconstantcontract', {
      result: { result: true },
      energy_used: '50000'
    }),
    full('triggersmartcontract', {
      result: { result: true },
      transaction: unsignedTrc20Transaction(options.callValue)
    })
  ]
}

describe('TRON ChainAdapter node behavior', () => {
  it('ignores unrelated extensible governance parameters with non-integer values', () => {
    expect(
      parseTronChainParameters({
        chainParameter: [
          { key: 'getTransactionFee', value: '1000' },
          { key: 'getEnergyFee', value: '100' },
          { key: 'getMaxFeeLimit', value: '15000000000' },
          { key: 'getCreateAccountFee', value: '100000' },
          {
            key: 'getCreateNewAccountFeeInSystemContract',
            value: '1000000'
          },
          { key: 'getUnrelatedFutureFlag' },
          { key: 'getUnrelatedFutureRatio', value: 0.25 }
        ]
      })
    ).toEqual({
      transactionFee: 1000n,
      energyFee: 100n,
      maxFeeLimit: 15_000_000_000n,
      createAccountFee: 100_000n,
      createNewAccountFee: 1_000_000n
    })
  })

  it('reads exact TRX balance and history from proxied node endpoints', async () => {
    const historyId = 'a'.repeat(64)
    const routes = [
      solidity('getaccount', account(TRON_SOURCE.hex, '9007199254740993')),
      full(
        'getaccountresource',
        resources({ free: '100', staked: '200', energy: '300' })
      ),
      solidity('getnowblock', {
        blockID: 'b'.repeat(64),
        block_header: {
          raw_data: { number: '9', timestamp: TRON_VECTOR_NOW }
        }
      }),
      solidity('getnowblock', {
        blockID: 'b'.repeat(64),
        block_header: {
          raw_data: { number: '9', timestamp: TRON_VECTOR_NOW }
        }
      }),
      solidity('getblockbynum', {
        block_header: {
          raw_data: { number: '9', timestamp: TRON_VECTOR_NOW }
        },
        transactions: [
          {
            txID: historyId,
            ret: [{ contractRet: 'SUCCESS' }],
            raw_data: {
              contract: [
                {
                  type: 'TransferContract',
                  parameter: {
                    value: {
                      owner_address: TRON_SOURCE.hex,
                      to_address: TRON_TRANSACTION_RECIPIENT.hex,
                      amount: '2000000'
                    }
                  }
                }
              ]
            }
          }
        ]
      })
    ]
    const { adapter, fake } = adapterHarness(routes)
    const source = await sourceAccount(adapter)

    await expect(
      adapter.refreshBalances({
        networkId: FAKE_MAINNET.networkId,
        account: source,
        assets: [TRON_ASSET_TRX]
      })
    ).resolves.toMatchObject({
      blockReference: 'b'.repeat(64),
      balances: [
        {
          assetId: TRON_ASSET_TRX,
          amountAtomic: '9007199254740993',
          metadata: {
            freeBandwidthAvailable: '100',
            stakedBandwidthAvailable: '200',
            bandwidthAvailable: '300',
            energyAvailable: '300'
          }
        }
      ]
    })
    await expect(
      adapter.refreshHistory({
        networkId: FAKE_MAINNET.networkId,
        account: source,
        assets: [TRON_ASSET_TRX],
        limit: 1
      })
    ).resolves.toMatchObject({
      items: [
        {
          transactionId: historyId,
          status: 'confirmed',
          amountAtomic: '2000000'
        }
      ],
      nextCursor: 'tron-history:8:0',
      complete: false
    })
    expect(fake.requests.every((request) => request.endpointClass === 'node')).toBe(
      true
    )
    fake.assertExhausted()
  })

  it('prepares and verifies the pinned Wallet Core TRX vector while mainnet broadcast fails closed', async () => {
    const { adapter, fake } = adapterHarness(trxPreviewRoutes())
    const source = await sourceAccount(adapter)
    const prepared = await adapter.previewSend({
      networkId: FAKE_MAINNET.networkId,
      account: source,
      assetId: TRON_ASSET_TRX,
      to: TRON_TRANSACTION_RECIPIENT.base58,
      amountAtomic: '2000000'
    })

    expect(prepared).toMatchObject({
      operation: 'send',
      intent: {
        amountAtomic: '2000000',
        fee: { assetId: TRON_ASSET_TRX, amountAtomic: '0', maximum: true }
      },
      chainData: {
        transactionId: TRX_TRANSACTION_ID,
        bandwidthBytes: '267',
        feeLimitAtomic: '0',
        recipientActivated: true
      }
    })
    const signingText = new TextDecoder().decode(prepared.signing.payload)
    expect(signingText).not.toContain(SOURCE_KEY.id)
    expect(signingText).not.toContain('private_key')

    const verified = verifySignedPreparedTransaction(
      prepared,
      signedFor(prepared),
      TRON_VECTOR_NOW + 1
    )
    expect(verified.signed.transactionId).toBe(TRX_TRANSACTION_ID)
    await expect(adapter.broadcastPrepared(verified)).rejects.toMatchObject({
      code: 'network_blocked'
    })
    fake.assertExhausted()
  })

  it('computes send-max and charges inactive-account fees using staked bandwidth only', async () => {
    const sweepHarness = adapterHarness(
      trxPreviewRoutes({ balance: '2000000' })
    )
    const destination = await sweepHarness.adapter.derivePublicAccount({
      networkId: FAKE_MAINNET.networkId,
      key: { id: 'vault:destination', kind: 'vault-profile' },
      accountIndex: 0,
      addressIndex: 1
    })
    await expect(
      sweepHarness.adapter.previewSweep({
        networkId: FAKE_MAINNET.networkId,
        destinationAccount: destination,
        sourceKey: SOURCE_KEY,
        assetId: TRON_ASSET_TRX
      })
    ).resolves.toMatchObject({
      operation: 'sweep',
      intent: { amountAtomic: '2000000', fee: { amountAtomic: '0' } }
    })
    sweepHarness.fake.assertExhausted()

    const activationHarness = adapterHarness(
      trxPreviewRoutes({
        balance: '5000000',
        resource: resources({ free: '1000', staked: '0' }),
        recipientActivated: false
      })
    )
    const source = await sourceAccount(activationHarness.adapter)
    await expect(
      activationHarness.adapter.previewSend({
        networkId: FAKE_MAINNET.networkId,
        account: source,
        assetId: TRON_ASSET_TRX,
        to: TRON_TRANSACTION_RECIPIENT.base58,
        amountAtomic: '2000000'
      })
    ).resolves.toMatchObject({
      intent: {
        fee: { amountAtomic: '1100000' },
        warnings: [
          expect.stringMatching(/not activated/u),
          expect.stringMatching(/Staked Bandwidth/u)
        ]
      },
      chainData: { recipientActivated: false }
    })
    activationHarness.fake.assertExhausted()
  })

  it('rejects insufficient TRX and watch-only sweeps', async () => {
    const insufficient = adapterHarness(
      trxPreviewRoutes({
        balance: '3000000',
        resource: resources({ free: '1000' }),
        recipientActivated: false
      })
    )
    const source = await sourceAccount(insufficient.adapter)
    await expect(
      insufficient.adapter.previewSend({
        networkId: FAKE_MAINNET.networkId,
        account: source,
        assetId: TRON_ASSET_TRX,
        to: TRON_TRANSACTION_RECIPIENT.base58,
        amountAtomic: '2000000'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
    insufficient.fake.assertExhausted()

    const noRoutes = adapterHarness([])
    const destination = await noRoutes.adapter.derivePublicAccount({
      networkId: FAKE_MAINNET.networkId,
      key: { id: 'vault:destination', kind: 'vault-profile' },
      accountIndex: 0,
      addressIndex: 1
    })
    await expect(
      noRoutes.adapter.previewSweep({
        networkId: FAKE_MAINNET.networkId,
        destinationAccount: destination,
        sourceKey: { id: 'watch:source', kind: 'watch-only' },
        assetId: TRON_ASSET_TRX
      })
    ).rejects.toMatchObject({ code: 'signer_unavailable' })

  })

  it('prepares an exact TRC-20 transfer with metadata validation and Energy fallback', async () => {
    expect(TRC20_TRANSACTION_ID).toBe(
      'ff35774a580a87c140869434b0f20512d115ae96a30e5248660ec8dafb7fbd0a'
    )
    const network = { ...FAKE_MAINNET, tokens: [TEST_TOKEN] }
    const { adapter, fake } = adapterHarness(tokenPreviewRoutes(), network)
    const source = await sourceAccount(adapter)
    const prepared = await adapter.previewSend({
      networkId: FAKE_MAINNET.networkId,
      account: source,
      assetId: TEST_TOKEN.assetId,
      to: TRC20_RECIPIENT,
      amountAtomic: '1000'
    })

    expect(prepared).toMatchObject({
      intent: {
        assetId: TEST_TOKEN.assetId,
        amountAtomic: '1000',
        fee: { amountAtomic: '6000000', maximum: true },
        warnings: [
          expect.stringMatching(/fee_limit/u),
          expect.stringMatching(/not activated/u),
          expect.stringMatching(/Energy/u)
        ]
      },
      chainData: {
        transactionId: TRC20_TRANSACTION_ID,
        transactionType: 'TriggerSmartContract',
        feeLimitAtomic: '6000000',
        bandwidthBytes: '345',
        recipientActivated: false
      }
    })
    expect(fake.requests.map((request) => request.target)).toContain(
      `${FULL_NODE}/wallet/triggerconstantcontract`
    )
    fake.assertExhausted()
  })

  it('fails closed on USDT metadata mismatch and mandatory token Bandwidth burn', async () => {
    const usdtNetwork: TronNetworkConfig = {
      ...FAKE_MAINNET,
      tokens: [TRON_MAINNET_USDT]
    }
    const metadataRoutes = [
      solidity('getaccount', account(TRON_SOURCE.hex, '10000000')),
      full('getaccountresource', resources({ free: '1000' })),
      solidity('getnowblock', {
        blockID: 'b'.repeat(64),
        block_header: {
          raw_data: { number: 9, timestamp: TRON_VECTOR_NOW }
        }
      }),
      solidity(
        'triggerconstantcontract',
        constantResult(abiBytes32('Tether USD'))
      ),
      solidity(
        'triggerconstantcontract',
        constantResult(abiBytes32('FAKE-USDT'))
      ),
      solidity('triggerconstantcontract', constantResult(abiWord(6n)))
    ]
    const metadata = adapterHarness(metadataRoutes, usdtNetwork)
    const metadataSource = await sourceAccount(metadata.adapter)
    await expect(
      metadata.adapter.refreshBalances({
        networkId: FAKE_MAINNET.networkId,
        account: metadataSource,
        assets: [TRON_MAINNET_USDT.assetId]
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    metadata.fake.assertExhausted()

    const noBandwidth = adapterHarness(
      tokenPreviewRoutes({
        trxBalance: '0',
        resource: resources({ energy: '60000' })
      }),
      { ...FAKE_MAINNET, tokens: [TEST_TOKEN] }
    )
    const tokenSource = await sourceAccount(noBandwidth.adapter)
    await expect(
      noBandwidth.adapter.previewSend({
        networkId: FAKE_MAINNET.networkId,
        account: tokenSource,
        assetId: TEST_TOKEN.assetId,
        to: TRC20_RECIPIENT,
        amountAtomic: '1000'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
    noBandwidth.fake.assertExhausted()
  })

  it('rejects a construction node that injects TRX into a TRC-20 call', async () => {
    const injected = adapterHarness(
      tokenPreviewRoutes({ callValue: '1' }),
      { ...FAKE_MAINNET, tokens: [TEST_TOKEN] }
    )
    const source = await sourceAccount(injected.adapter)
    await expect(
      injected.adapter.previewSend({
        networkId: FAKE_MAINNET.networkId,
        account: source,
        assetId: TEST_TOKEN.assetId,
        to: TRC20_RECIPIENT,
        amountAtomic: '1000'
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    injected.fake.assertExhausted()
  })
})
