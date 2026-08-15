import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as signEd25519,
  type KeyObject
} from 'node:crypto'

import {
  Address,
  beginCell,
  Cell,
  loadMessageRelaxed
} from '@ton/core'
import { describe, expect, it } from 'vitest'

import { createChainAccountDeriver } from '../src/main/chains/foundation/adapter'
import {
  verifySignedPreparedTransaction,
  type PreparedTransaction,
  type VerifiedPreparedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import {
  createDeterministicFakeTransport,
  type FakeHttpExchange
} from '../src/main/chains/foundation/testing/fakeTransport'
import { withDirectNetworkBlocked } from '../src/main/chains/foundation/testing/networkLeak'
import {
  createTonAdapter,
  DEFAULT_TON_ADAPTER_CONFIG
} from '../src/main/chains/ton/adapter'
import {
  buildTonWalletV4R2State,
  createJettonTransferBody,
  parseJettonInternalTransferBody,
  parseJettonNotificationBody,
  parseJettonTransferBody
} from '../src/main/chains/ton/codec'
import {
  TON_JETTON_INTERNAL_TRANSFER_OPCODE,
  TON_JETTON_TRANSFER_NOTIFICATION_OPCODE,
  TON_MAINNET_ID,
  TON_NATIVE_ASSET_ID,
  TON_USDT_ASSET_ID,
  TON_USDT_MAINNET_MASTER
} from '../src/main/chains/ton/constants'
import { compileTonSignedTransaction } from '../src/main/chains/ton/signing'
import type {
  TonAdapterConfig,
  TonNetworkId,
  TonPreparedData,
  TonPublicAccount
} from '../src/main/chains/ton/types'

const TEST_MAINNET_ENDPOINT = 'https://ton-mainnet.example.invalid/rpc'
const TEST_NOW = 1_800_000_000_000

const TEST_CONFIG: TonAdapterConfig = {
  ...DEFAULT_TON_ADAPTER_CONFIG,
  networks: {
    [TON_MAINNET_ID]: {
      id: TON_MAINNET_ID,
      endpoint: TEST_MAINNET_ENDPOINT,
      testOnly: false,
      allowBroadcast: true
    }
  }
}

interface TestKey {
  privateKey: KeyObject
  publicKey: Buffer
}

function testKey(label: string): TestKey {
  const seed = createHash('sha256').update(`arx-ton-never-funded:${label}`).digest()
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      seed
    ]),
    format: 'der',
    type: 'pkcs8'
  })
  const publicKey = Buffer.from(
    createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  ).subarray(-32)
  return { privateKey, publicKey }
}

const TEST_KEYS = [testKey('account-0'), testKey('account-1'), testKey('wallet')]

function endpointFor(networkId: TonNetworkId): string {
  void networkId
  return TEST_MAINNET_ENDPOINT
}

function jsonResult(result: unknown, id = 1): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result })
}

function rpcRoute(
  networkId: TonNetworkId,
  result: unknown,
  endpointClass: FakeHttpExchange['endpointClass'] = 'rpc',
  id = 1
): FakeHttpExchange {
  return {
    endpointClass,
    url: endpointFor(networkId),
    method: 'POST',
    response: {
      headers: { 'content-type': 'application/json' },
      body: jsonResult(result, id)
    }
  }
}

function tonCenterRoute(
  networkId: TonNetworkId,
  result: unknown
): FakeHttpExchange {
  return {
    endpointClass: 'rpc',
    url: endpointFor(networkId),
    method: 'POST',
    response: {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, result })
    }
  }
}

function rpcErrorRoute(
  networkId: TonNetworkId,
  endpointClass: FakeHttpExchange['endpointClass'] = 'rpc'
): FakeHttpExchange {
  return {
    endpointClass,
    url: endpointFor(networkId),
    method: 'POST',
    response: {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        error: { code: -400, message: 'deterministic node rejection' }
      })
    }
  }
}

function accountResult(
  balance: string,
  state: 'active' | 'uninitialized' | 'frozen' = 'active'
) {
  return {
    state,
    balance,
    last_transaction_id: {
      lt: '9001',
      hash: 'dGVzdC10cmFuc2FjdGlvbi1oYXNo'
    }
  }
}

function seqnoResult(seqno: number) {
  return { exit_code: 0, stack: [['num', `0x${seqno.toString(16)}`]] }
}

function feeResult(options: {
  storage?: string
  forward?: string
  gas?: string
  inbound?: string
} = {}) {
  return {
    source_fees: {
      storage_fee: options.storage ?? '10',
      fwd_fee: options.forward ?? '20',
      gas_fee: options.gas ?? '30',
      in_fwd_fee: options.inbound ?? '40'
    },
    destination_fees: []
  }
}

function stackAddress(address: Address) {
  return [
    'slice',
    {
      bytes: beginCell()
        .storeAddress(address)
        .endCell()
        .toBoc({ idx: false, crc32: true })
        .toString('base64')
    }
  ]
}

function jettonDiscoveryRoutes(options: {
  networkId: TonNetworkId
  owner: Address
  master: Address
  wallet: Address
  balance: bigint
  returnedMaster?: Address
  startId?: number
}): FakeHttpExchange[] {
  const startId = options.startId ?? 1
  return [
    rpcRoute(options.networkId, {
      exit_code: 0,
      stack: [stackAddress(options.wallet)]
    }, 'rpc', startId),
    rpcRoute(
      options.networkId,
      accountResult('100000000', 'active'),
      'rpc',
      startId + 1
    ),
    rpcRoute(options.networkId, {
      exit_code: 0,
      stack: [
        ['num', `0x${options.balance.toString(16)}`],
        stackAddress(options.owner),
        stackAddress(options.returnedMaster ?? options.master),
        ['cell', { bytes: Cell.EMPTY.toBoc().toString('base64') }]
      ]
    }, 'rpc', startId + 2)
  ]
}

function historyBody(cell: Cell): string {
  return cell
    .toBoc({ idx: false, crc32: true })
    .toString('base64')
}

function jettonInternalTransferBody(options: {
  queryId: bigint
  amount: bigint
  from: Address
  responseAddress: Address
  forwardTonAmount: bigint
  comment?: string
}): Cell {
  const body = beginCell()
    .storeUint(TON_JETTON_INTERNAL_TRANSFER_OPCODE, 32)
    .storeUint(options.queryId, 64)
    .storeCoins(options.amount)
    .storeAddress(options.from)
    .storeAddress(options.responseAddress)
    .storeCoins(options.forwardTonAmount)
  if (options.comment) {
    body
      .storeBit(true)
      .storeRef(
        beginCell()
          .storeUint(0, 32)
          .storeStringTail(options.comment)
          .endCell()
      )
  } else {
    body.storeBit(false)
  }
  return body.endCell()
}

function jettonNotificationBody(options: {
  queryId: bigint
  amount: bigint
  sender: Address
  comment?: string
}): Cell {
  const body = beginCell()
    .storeUint(TON_JETTON_TRANSFER_NOTIFICATION_OPCODE, 32)
    .storeUint(options.queryId, 64)
    .storeCoins(options.amount)
    .storeAddress(options.sender)
  if (options.comment) {
    body
      .storeBit(true)
      .storeRef(
        beginCell()
          .storeUint(0, 32)
          .storeStringTail(options.comment)
          .endCell()
      )
  } else {
    body.storeBit(false)
  }
  return body.endCell()
}

function historyTransaction(options: {
  lt: string
  hash: string
  inMessage: Record<string, unknown>
  outMessages?: readonly Record<string, unknown>[]
  aborted?: boolean
  time?: number
}): Record<string, unknown> {
  return {
    transaction_id: { lt: options.lt, hash: options.hash },
    utime: options.time ?? 1_800_000_000,
    fee: '1',
    storage_fee: '0',
    other_fee: '1',
    in_msg: options.inMessage,
    out_msgs: options.outMessages ?? [],
    ...(options.aborted ? { description: { aborted: true } } : {})
  }
}

function harness(options: {
  http?: readonly FakeHttpExchange[]
  now?: { value: number }
  config?: TonAdapterConfig
} = {}) {
  const fake = createDeterministicFakeTransport({ http: options.http ?? [] })
  const now = options.now ?? { value: TEST_NOW }
  const deriver = createChainAccountDeriver({
    async derivePublicAccount(request) {
      const match = request.derivationPath.match(/\/(\d+)'$/u)
      const index = Number(match?.[1] ?? -1)
      const key = TEST_KEYS[index]
      if (!key) throw new Error('Unexpected deterministic account index')
      const wallet = buildTonWalletV4R2State(key.publicKey)
      return {
        address: wallet.address.toString({
          bounceable: false,
          // Mirrors Wallet Core's network-agnostic V4R2 friendly output.
          testOnly: false,
          urlSafe: true
        }),
        publicKey: Uint8Array.from(key.publicKey),
        publicKeyType: 4,
        derivationPath: request.derivationPath
      }
    }
  })
  return {
    fake,
    now,
    adapter: createTonAdapter(
      {
        transport: fake.transport,
        deriver,
        now: () => now.value
      },
      options.config ?? TEST_CONFIG
    )
  }
}

async function derive(
  adapter: ReturnType<typeof createTonAdapter>,
  networkId: TonNetworkId,
  index = 0
): Promise<TonPublicAccount> {
  return await adapter.derivePublicAccount({
    networkId,
    key: { id: `test-key:${index}`, kind: 'vault-profile' },
    accountIndex: index
  })
}

function signPrepared(
  prepared: PreparedTransaction<TonPreparedData>,
  key = TEST_KEYS[0]
) {
  const signature = signEd25519(
    null,
    Buffer.from(prepared.signing.payload),
    key.privateKey
  )
  return compileTonSignedTransaction(prepared, signature)
}

function verifiedPrepared(
  prepared: PreparedTransaction<TonPreparedData>,
  key = TEST_KEYS[0]
): VerifiedPreparedTransaction<TonPreparedData> {
  return verifySignedPreparedTransaction(
    prepared,
    signPrepared(prepared, key),
    prepared.createdAtMs + 1_000
  )
}

describe('TON Jetton history codecs', () => {
  it('parses canonical internal_transfer and notification bodies losslessly', () => {
    const sender = buildTonWalletV4R2State(TEST_KEYS[0].publicKey).address
    const response = buildTonWalletV4R2State(TEST_KEYS[1].publicKey).address
    const internal = jettonInternalTransferBody({
      queryId: 77n,
      amount: 9_007_199_254_740_993_123n,
      from: sender,
      responseAddress: response,
      forwardTonAmount: 1n,
      comment: 'canonical payload'
    })
    const parsedInternal = parseJettonInternalTransferBody(internal)
    expect(parsedInternal).toMatchObject({
      queryId: 77n,
      amountAtomic: 9_007_199_254_740_993_123n,
      forwardTonAtomic: 1n,
      comment: 'canonical payload'
    })
    expect(parsedInternal?.from.equals(sender)).toBe(true)
    expect(parsedInternal?.responseAddress.equals(response)).toBe(true)

    const notification = jettonNotificationBody({
      queryId: 77n,
      amount: 9_007_199_254_740_993_123n,
      sender,
      comment: 'canonical payload'
    })
    expect(parseJettonNotificationBody(notification)).toMatchObject({
      queryId: 77n,
      amountAtomic: 9_007_199_254_740_993_123n,
      comment: 'canonical payload',
      forwardPayloadHash: parsedInternal?.forwardPayloadHash
    })
  })

  it('rejects truncated, wrong-opcode, and trailing-reference Jetton bodies', () => {
    const sender = buildTonWalletV4R2State(TEST_KEYS[0].publicKey).address
    const response = buildTonWalletV4R2State(TEST_KEYS[1].publicKey).address
    expect(
      parseJettonInternalTransferBody(
        beginCell()
          .storeUint(TON_JETTON_INTERNAL_TRANSFER_OPCODE, 32)
          .storeUint(1, 64)
          .endCell()
      )
    ).toBeNull()
    expect(
      parseJettonInternalTransferBody(
        beginCell()
          .storeUint(0xdeadbeef, 32)
          .storeUint(1, 64)
          .storeCoins(1)
          .storeAddress(sender)
          .storeAddress(response)
          .storeCoins(0)
          .storeBit(false)
          .endCell()
      )
    ).toBeNull()
    expect(
      parseJettonInternalTransferBody(
        beginCell()
          .storeUint(TON_JETTON_INTERNAL_TRANSFER_OPCODE, 32)
          .storeUint(1, 64)
          .storeCoins(1)
          .storeAddress(sender)
          .storeAddress(response)
          .storeCoins(0)
          .storeBit(true)
          .storeRef(Cell.EMPTY)
          .storeRef(Cell.EMPTY)
          .endCell()
      )
    ).toBeNull()
  })
})

describe('TON adapter', () => {
  it('derives through the opaque boundary and exposes a V4R2 receive address', async () => {
    const { adapter, fake } = harness()
    const account = await derive(adapter, TON_MAINNET_ID)
    expect(account).toMatchObject({
      chainId: 'ton',
      networkId: TON_MAINNET_ID,
      derivationPath: "m/44'/607'/0'",
      walletVersion: 'v4r2',
      walletId: 0x29a9a317,
      signingKey: { id: 'test-key:0', kind: 'vault-profile' }
    })
    expect(account.address.startsWith('UQ')).toBe(true)
    expect(account).not.toHaveProperty('privateKey')
    const receive = await adapter.getReceiveAddress({
      networkId: TON_MAINNET_ID,
      account
    })
    expect(receive.address).toBe(account.address)
    expect(receive.metadata).toMatchObject({
      rawAddress: account.rawAddress,
      walletVersion: 'v4r2'
    })
    await expect(
      adapter.derivePublicAccount({
        networkId: TON_MAINNET_ID,
        key: { id: 'test-key:0', kind: 'vault-profile' },
        accountIndex: 0,
        options: { walletVersion: 'v5r1' }
      })
    ).rejects.toMatchObject({ code: 'unsupported' })
    fake.assertExhausted()
  })

  it('validates network tags, malformed input, and normalized address forms', async () => {
    const { adapter } = harness()
    const account = await derive(adapter, TON_MAINNET_ID)
    await expect(
      adapter.validateAddress({
        networkId: TON_MAINNET_ID,
        address: account.rawAddress
      })
    ).resolves.toMatchObject({
      valid: true,
      normalizedAddress: account.address,
      metadata: { networkTagged: false, testOnly: false }
    })
    const testTaggedAddress = Address.parse(account.rawAddress).toString({
      bounceable: false,
      testOnly: true,
      urlSafe: true
    })
    await expect(
      adapter.validateAddress({
        networkId: TON_MAINNET_ID,
        address: testTaggedAddress
      })
    ).resolves.toMatchObject({ valid: false })
    await expect(
      adapter.validateAddress({
        networkId: TON_MAINNET_ID,
        address: 'not-a-ton-address'
      })
    ).resolves.toMatchObject({ valid: false })
  })

  it('accepts TON Center envelopes without weakening JSON-RPC id binding', async () => {
    const tonCenter = harness({
      http: [
        tonCenterRoute(
          TON_MAINNET_ID,
          accountResult('2000000000', 'uninitialized')
        )
      ]
    })
    const account = await derive(tonCenter.adapter, TON_MAINNET_ID)
    await expect(
      tonCenter.adapter.refreshBalances({
        networkId: TON_MAINNET_ID,
        account
      })
    ).resolves.toMatchObject({
      balances: [
        expect.objectContaining({
          assetId: TON_NATIVE_ASSET_ID,
          amountAtomic: '2000000000'
        })
      ]
    })
    tonCenter.fake.assertExhausted()

    const mismatched = harness({
      http: [
        rpcRoute(
          TON_MAINNET_ID,
          accountResult('2000000000', 'uninitialized'),
          'rpc',
          999
        )
      ]
    })
    const mismatchedAccount = await derive(mismatched.adapter, TON_MAINNET_ID)
    await expect(
      mismatched.adapter.refreshBalances({
        networkId: TON_MAINNET_ID,
        account: mismatchedAccount
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    mismatched.fake.assertExhausted()
  })

  it('reads exact native balance, state, seqno, and paginated history through the fake transport', async () => {
    const balanceHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('900719925474099312345')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(17), 'rpc', 2)
      ]
    })
    const account = await derive(balanceHarness.adapter, TON_MAINNET_ID)
    const balances = await balanceHarness.adapter.refreshBalances({
      networkId: TON_MAINNET_ID,
      account
    })
    expect(balances.balances).toEqual([
      expect.objectContaining({
        assetId: TON_NATIVE_ASSET_ID,
        amountAtomic: '900719925474099312345',
        metadata: expect.objectContaining({ accountState: 'active', seqno: 17 })
      })
    ])
    balanceHarness.fake.assertExhausted()

    const other = buildTonWalletV4R2State(TEST_KEYS[1].publicKey).address
    const third = buildTonWalletV4R2State(TEST_KEYS[2].publicKey).address
    const historyHarness = harness({
      http: [
        rpcRoute(
          TON_MAINNET_ID,
          [
            {
              transaction_id: { lt: '12', hash: 'received-hash' },
              utime: 1_800_000_001,
              fee: '7',
              storage_fee: '2',
              other_fee: '5',
              in_msg: {
                source: other.toRawString(),
                destination: account.rawAddress,
                value: '12345678901234567890',
                message: 'incoming memo'
              },
              out_msgs: []
            },
            {
              transaction_id: { lt: '11', hash: 'sent-hash' },
              utime: 1_800_000_000,
              fee: '9',
              storage_fee: '3',
              other_fee: '6',
              in_msg: {
                source: '',
                destination: account.rawAddress,
                value: '0'
              },
              out_msgs: [
                {
                  source: account.rawAddress,
                  destination: other.toRawString(),
                  value: '555',
                  message: 'outgoing memo'
                },
                {
                  source: account.rawAddress,
                  destination: third.toRawString(),
                  value: '777',
                  message: 'second outgoing memo'
                }
              ],
              description: { aborted: true }
            }
          ],
          'indexer'
        )
      ]
    })
    const historyAccount = await derive(historyHarness.adapter, TON_MAINNET_ID)
    const history = await historyHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account: historyAccount,
      limit: 2
    })
    expect(history.items).toEqual([
      expect.objectContaining({
        transactionId: 'received-hash',
        direction: 'received',
        amountAtomic: '12345678901234567890',
        status: 'confirmed'
      }),
      expect.objectContaining({
        transactionId: 'sent-hash',
        direction: 'sent',
        amountAtomic: '555',
        status: 'failed'
      }),
      expect.objectContaining({
        transactionId: 'sent-hash',
        direction: 'sent',
        amountAtomic: '777',
        status: 'failed'
      })
    ])
    expect(history.complete).toBe(false)
    expect(history.nextCursor).toBeTypeOf('string')
    historyHarness.fake.assertExhausted()
  })

  it('drops TON Center inclusive history cursors so limit-one pagination advances', async () => {
    const seed = harness()
    const account = await derive(seed.adapter, TON_MAINNET_ID)
    const other = buildTonWalletV4R2State(TEST_KEYS[1].publicKey).address
    const transaction = (lt: string, hash: string, amount: string) => ({
      transaction_id: { lt, hash },
      utime: 1_800_000_000,
      fee: '1',
      storage_fee: '0',
      other_fee: '1',
      in_msg: {
        source: other.toRawString(),
        destination: account.rawAddress,
        value: amount
      },
      out_msgs: []
    })
    const newest = transaction('20', 'newest-hash', '20')
    const older = transaction('19', 'older-hash', '19')
    const firstHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, [newest], 'indexer')
      ]
    })
    const firstAccount = await derive(firstHarness.adapter, TON_MAINNET_ID)
    const first = await firstHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account: firstAccount,
      limit: 1
    })
    expect(first.items.map((item) => item.transactionId)).toEqual([
      'newest-hash'
    ])
    expect(first.nextCursor).toBeTypeOf('string')
    firstHarness.fake.assertExhausted()

    const secondHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, [newest, older], 'indexer')
      ]
    })
    const secondAccount = await derive(secondHarness.adapter, TON_MAINNET_ID)
    const cursor = first.nextCursor!
    const tamperedCursor =
      cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A')
    await expect(
      secondHarness.adapter.refreshHistory({
        networkId: TON_MAINNET_ID,
        account: secondAccount,
        cursor: tamperedCursor,
        limit: 1
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })
    const second = await secondHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account: secondAccount,
      cursor,
      limit: 1
    })
    expect(second.items.map((item) => item.transactionId)).toEqual([
      'older-hash'
    ])
    expect(second.nextCursor).not.toBe(first.nextCursor)
    secondHarness.fake.assertExhausted()
  })

  it('previews, signs, verifies, and proxy-broadcasts the exact native message', async () => {
    const previewHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 4)
      ]
    })
    const sender = await derive(previewHarness.adapter, TON_MAINNET_ID)
    const destination = await derive(previewHarness.adapter, TON_MAINNET_ID, 1)
    const prepared = await withDirectNetworkBlocked(() =>
      previewHarness.adapter.previewSend({
        networkId: TON_MAINNET_ID,
        account: sender,
        assetId: TON_NATIVE_ASSET_ID,
        to: destination.address,
        amountAtomic: '1000000000',
        memo: 'deterministic comment'
      })
    )
    expect(prepared.intent.fee).toEqual({
      assetId: TON_NATIVE_ASSET_ID,
      amountAtomic: '120',
      maximum: true
    })
    expect(prepared.intent.warnings).toEqual([
      'Fee is a buffered node estimate; final Gram fees are protocol-determined.'
    ])
    expect(prepared.chainData).toMatchObject({
      seqno: 2,
      bounce: false,
      storageFeeAtomic: '10',
      forwardFeeAtomic: '20',
      gasFeeAtomic: '30',
      inboundForwardFeeAtomic: '40'
    })
    const unsigned = Cell.fromBase64(prepared.chainData.unsignedBodyBoc).beginParse()
    expect(unsigned.loadUint(32)).toBe(0x29a9a317)
    expect(unsigned.loadUint(32)).toBe(Math.floor(TEST_NOW / 1_000) + 300)
    expect(unsigned.loadUint(32)).toBe(2)
    expect(unsigned.loadUint(8)).toBe(0)
    expect(unsigned.loadUint(8)).toBe(3)
    const internal = loadMessageRelaxed(unsigned.loadRef().beginParse())
    expect(internal.info).toMatchObject({ type: 'internal', bounce: false })
    expect(internal.body.beginParse().loadUint(32)).toBe(0)
    expect(internal.body.beginParse().skip(32).loadStringTail()).toBe(
      'deterministic comment'
    )
    const verified = verifiedPrepared(prepared)
    previewHarness.fake.assertExhausted()
    expect(previewHarness.fake.requests.every((item) => item.endpointClass === 'rpc')).toBe(true)

    const broadcastHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(
          TON_MAINNET_ID,
          { hash: verified.signed.transactionId },
          'broadcast',
          3
        )
      ]
    })
    const result = await withDirectNetworkBlocked(() =>
      broadcastHarness.adapter.broadcastPrepared(verified)
    )
    expect(result).toMatchObject({
      transactionId: verified.signed.transactionId,
      endpointClass: 'broadcast',
      metadata: { locallyVerified: true, remoteHashVerified: true }
    })
    expect(broadcastHarness.fake.requests.at(-1)?.endpointClass).toBe('broadcast')
    broadcastHarness.fake.assertExhausted()
    expect(JSON.stringify(prepared)).not.toContain(
      createHash('sha256')
        .update('arx-ton-never-funded:account-0')
        .digest('hex')
    )
  })

  it('fails closed on bounce risk, malformed recipients, insufficient resources, and fee limits', async () => {
    const malformed = harness()
    const malformedSender = await derive(malformed.adapter, TON_MAINNET_ID)
    await expect(
      malformed.adapter.previewSend({
        networkId: TON_MAINNET_ID,
        account: malformedSender,
        assetId: TON_NATIVE_ASSET_ID,
        to: 'broken',
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'invalid_address' })

    const frozenHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('1000000', 'frozen'))
      ]
    })
    const frozenSender = await derive(frozenHarness.adapter, TON_MAINNET_ID)
    const frozenDestination = await derive(
      frozenHarness.adapter,
      TON_MAINNET_ID,
      1
    )
    await expect(
      frozenHarness.adapter.previewSend({
        networkId: TON_MAINNET_ID,
        account: frozenSender,
        assetId: TON_NATIVE_ASSET_ID,
        to: frozenDestination.address,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'stale_state' })
    frozenHarness.fake.assertExhausted()

    const bounceHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('1000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(1), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3)
      ]
    })
    const bounceSender = await derive(bounceHarness.adapter, TON_MAINNET_ID)
    const bounceDestination = await derive(bounceHarness.adapter, TON_MAINNET_ID, 1)
    const bounceAddress = Address.parse(bounceDestination.address).toString({
      bounceable: true,
      testOnly: false
    })
    await expect(
      bounceHarness.adapter.previewSend({
        networkId: TON_MAINNET_ID,
        account: bounceSender,
        assetId: TON_NATIVE_ASSET_ID,
        to: bounceAddress,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })
    bounceHarness.fake.assertExhausted()

    const fundsHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('100')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(1), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 4)
      ]
    })
    const fundsSender = await derive(fundsHarness.adapter, TON_MAINNET_ID)
    const fundsDestination = await derive(fundsHarness.adapter, TON_MAINNET_ID, 1)
    await expect(
      fundsHarness.adapter.previewSend({
        networkId: TON_MAINNET_ID,
        account: fundsSender,
        assetId: TON_NATIVE_ASSET_ID,
        to: fundsDestination.address,
        amountAtomic: '1'
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
    fundsHarness.fake.assertExhausted()

    const feeHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('1000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(1), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 4)
      ]
    })
    const feeSender = await derive(feeHarness.adapter, TON_MAINNET_ID)
    const feeDestination = await derive(feeHarness.adapter, TON_MAINNET_ID, 1)
    await expect(
      feeHarness.adapter.previewSend({
        networkId: TON_MAINNET_ID,
        account: feeSender,
        assetId: TON_NATIVE_ASSET_ID,
        to: feeDestination.address,
        amountAtomic: '1',
        options: { maximumFeeAtomic: '119' }
      })
    ).rejects.toMatchObject({ code: 'fee_unavailable' })
  })

  it('builds native and Jetton sweeps with exact send-max accounting', async () => {
    const sweepHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('1000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(9), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 4)
      ]
    })
    const destination = await derive(sweepHarness.adapter, TON_MAINNET_ID, 1)
    const prepared = await sweepHarness.adapter.previewSweep({
      networkId: TON_MAINNET_ID,
      destinationAccount: destination,
      sourceKey: { id: 'test-key:0', kind: 'vault-profile' },
      assetId: TON_NATIVE_ASSET_ID,
      options: { accountIndex: 0 }
    })
    expect(prepared.operation).toBe('sweep')
    expect(prepared.intent.amountAtomic).toBe('880')
    expect(prepared.chainData).toMatchObject({
      sendMode: 130,
      attachedTonAtomic: '0',
      maximumFeeAtomic: '120',
      bounce: false
    })
    const unsigned = Cell.fromBase64(prepared.chainData.unsignedBodyBoc).beginParse()
    unsigned.skip(32 + 32 + 32 + 8)
    expect(unsigned.loadUint(8)).toBe(130)
    const message = loadMessageRelaxed(unsigned.loadRef().beginParse())
    expect(message.info.type === 'internal' && message.info.value.coins).toBe(0n)
    sweepHarness.fake.assertExhausted()

    const seed = harness()
    const jettonOwnerAccount = await derive(seed.adapter, TON_MAINNET_ID)
    const jettonDestination = await derive(seed.adapter, TON_MAINNET_ID, 1)
    const jettonOwner = Address.parse(jettonOwnerAccount.address)
    const jettonMaster = Address.parse(TON_USDT_MAINNET_MASTER)
    const jettonWallet = buildTonWalletV4R2State(TEST_KEYS[2].publicKey).address
    const jettonSweepHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(9), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        ...jettonDiscoveryRoutes({
          networkId: TON_MAINNET_ID,
          owner: jettonOwner,
          master: jettonMaster,
          wallet: jettonWallet,
          balance: 5_000_000n,
          startId: 4
        }),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 7)
      ]
    })
    const jettonSweepDestination = await derive(
      jettonSweepHarness.adapter,
      TON_MAINNET_ID,
      1
    )
    const jettonSweep = await jettonSweepHarness.adapter.previewSweep({
      networkId: TON_MAINNET_ID,
      destinationAccount: jettonSweepDestination,
      sourceKey: { id: 'test-key:0', kind: 'vault-profile' },
      assetId: TON_USDT_ASSET_ID,
      options: { accountIndex: 0, queryId: '70' }
    })
    expect(jettonSweep.intent.amountAtomic).toBe('5000000')
    expect(jettonSweep.chainData).toMatchObject({
      messageKind: 'jetton',
      sendMode: 3,
      jettonBalanceAtomic: '5000000',
      jettonWalletRawAddress: jettonWallet.toRawString()
    })
    const jettonUnsigned = Cell.fromBase64(
      jettonSweep.chainData.unsignedBodyBoc
    ).beginParse()
    jettonUnsigned.skip(32 + 32 + 32 + 8 + 8)
    const jettonInternal = loadMessageRelaxed(
      jettonUnsigned.loadRef().beginParse()
    )
    expect(parseJettonTransferBody(jettonInternal.body)?.amountAtomic).toBe(
      5_000_000n
    )
    jettonSweepHarness.fake.assertExhausted()
  })

  it('discovers canonical USDT wallets, reads exact balances, and rejects fake Jettons', async () => {
    const base = harness()
    const ownerAccount = await derive(base.adapter, TON_MAINNET_ID)
    const owner = Address.parse(ownerAccount.address)
    const master = Address.parse(TON_USDT_MAINNET_MASTER)
    const wallet = buildTonWalletV4R2State(TEST_KEYS[2].publicKey).address
    const balanceHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(4), 'rpc', 2),
        ...jettonDiscoveryRoutes({
          networkId: TON_MAINNET_ID,
          owner,
          master,
          wallet,
          balance: 12_345_678n,
          startId: 3
        })
      ]
    })
    const balanceAccount = await derive(balanceHarness.adapter, TON_MAINNET_ID)
    const snapshot = await balanceHarness.adapter.refreshBalances({
      networkId: TON_MAINNET_ID,
      account: balanceAccount,
      assets: [TON_NATIVE_ASSET_ID, TON_USDT_ASSET_ID]
    })
    expect(snapshot.balances).toEqual([
      expect.objectContaining({
        assetId: TON_NATIVE_ASSET_ID,
        amountAtomic: '2000000000'
      }),
      expect.objectContaining({
        assetId: TON_USDT_ASSET_ID,
        symbol: 'USDT',
        decimals: 6,
        amountAtomic: '12345678',
        metadata: expect.objectContaining({
          canonicalMasterValidated: true,
          jettonWalletRawAddress: wallet.toRawString()
        })
      })
    ])
    balanceHarness.fake.assertExhausted()

    const fakeMaster = buildTonWalletV4R2State(TEST_KEYS[1].publicKey).address
    const rejectionHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(4), 'rpc', 2),
        ...jettonDiscoveryRoutes({
          networkId: TON_MAINNET_ID,
          owner,
          master,
          wallet,
          balance: 999_999_999n,
          returnedMaster: fakeMaster,
          startId: 3
        })
      ]
    })
    const rejectionAccount = await derive(rejectionHarness.adapter, TON_MAINNET_ID)
    await expect(
      rejectionHarness.adapter.refreshBalances({
        networkId: TON_MAINNET_ID,
        account: rejectionAccount,
        assets: [TON_USDT_ASSET_ID]
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    rejectionHarness.fake.assertExhausted()
  })

  it('indexes canonical Jetton-wallet transfers with and without notifications and does not duplicate owner notifications', async () => {
    const seed = harness()
    const ownerAccount = await derive(seed.adapter, TON_MAINNET_ID)
    const owner = Address.parse(ownerAccount.address)
    const master = Address.parse(TON_USDT_MAINNET_MASTER)
    const wallet = buildTonWalletV4R2State(TEST_KEYS[2].publicKey).address
    const sender = buildTonWalletV4R2State(
      testKey('history-sender-owner').publicKey
    ).address
    const senderWallet = buildTonWalletV4R2State(
      testKey('history-sender-wallet').publicKey
    ).address
    const recipient = buildTonWalletV4R2State(
      testKey('history-recipient-owner').publicKey
    ).address
    const recipientWallet = buildTonWalletV4R2State(
      testKey('history-recipient-wallet').publicKey
    ).address
    const noNotification = jettonInternalTransferBody({
      queryId: 1n,
      amount: 5_000_000n,
      from: sender,
      responseAddress: sender,
      forwardTonAmount: 0n
    })
    const withNotification = jettonInternalTransferBody({
      queryId: 2n,
      amount: 7_000_000n,
      from: sender,
      responseAddress: sender,
      forwardTonAmount: 1n,
      comment: 'with notification'
    })
    const outgoing = createJettonTransferBody({
      queryId: 3n,
      amountAtomic: 2_000_000n,
      destinationOwner: recipient,
      responseDestination: owner,
      forwardTonAtomic: 1n,
      comment: 'outgoing'
    })
    const emittedOutgoing = jettonInternalTransferBody({
      queryId: 3n,
      amount: 2_000_000n,
      from: owner,
      responseAddress: owner,
      forwardTonAmount: 1n,
      comment: 'outgoing'
    })
    const notification = jettonNotificationBody({
      queryId: 2n,
      amount: 7_000_000n,
      sender,
      comment: 'with notification'
    })
    const historyHarness = harness({
      http: [
        ...jettonDiscoveryRoutes({
          networkId: TON_MAINNET_ID,
          owner,
          master,
          wallet,
          balance: 14_000_000n
        }),
        rpcRoute(
          TON_MAINNET_ID,
          [
            historyTransaction({
              lt: '45',
              hash: 'jetton-no-notification',
              inMessage: {
                source: senderWallet.toRawString(),
                destination: wallet.toRawString(),
                value: '10000000',
                body: historyBody(noNotification)
              }
            }),
            historyTransaction({
              lt: '35',
              hash: 'jetton-with-notification',
              inMessage: {
                source: senderWallet.toRawString(),
                destination: wallet.toRawString(),
                value: '10000000',
                body: historyBody(withNotification)
              },
              outMessages: [{
                source: wallet.toRawString(),
                destination: owner.toRawString(),
                value: '1',
                body: historyBody(notification)
              }]
            }),
            historyTransaction({
              lt: '25',
              hash: 'jetton-sent',
              inMessage: {
                source: owner.toRawString(),
                destination: wallet.toRawString(),
                value: '100000000',
                body: historyBody(outgoing)
              },
              outMessages: [{
                source: wallet.toRawString(),
                destination: recipientWallet.toRawString(),
                value: '50000000',
                body: historyBody(emittedOutgoing)
              }]
            })
          ],
          'indexer',
          4
        ),
        rpcRoute(
          TON_MAINNET_ID,
          [
            historyTransaction({
              lt: '50',
              hash: 'native-received',
              inMessage: {
                source: sender.toRawString(),
                destination: owner.toRawString(),
                value: '123'
              }
            }),
            historyTransaction({
              lt: '30',
              hash: 'owner-notification',
              inMessage: {
                source: wallet.toRawString(),
                destination: owner.toRawString(),
                value: '1',
                body: historyBody(notification)
              }
            })
          ],
          'indexer',
          5
        ),
        rpcRoute(TON_MAINNET_ID, {
          exit_code: 0,
          stack: [stackAddress(senderWallet)]
        }, 'rpc', 6),
        rpcRoute(TON_MAINNET_ID, {
          exit_code: 0,
          stack: [stackAddress(recipientWallet)]
        }, 'rpc', 7)
      ]
    })
    const account = await derive(historyHarness.adapter, TON_MAINNET_ID)
    const history = await historyHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account,
      assets: [TON_NATIVE_ASSET_ID, TON_USDT_ASSET_ID],
      limit: 5
    })
    expect(
      history.items
        .filter((item) => item.assetId === TON_USDT_ASSET_ID)
        .map((item) => ({
          transactionId: item.transactionId,
          direction: item.direction,
          amountAtomic: item.amountAtomic,
          status: item.status
        }))
    ).toEqual([
      {
        transactionId: 'jetton-no-notification',
        direction: 'received',
        amountAtomic: '5000000',
        status: 'confirmed'
      },
      {
        transactionId: 'jetton-with-notification',
        direction: 'received',
        amountAtomic: '7000000',
        status: 'confirmed'
      },
      {
        transactionId: 'jetton-sent',
        direction: 'sent',
        amountAtomic: '2000000',
        status: 'confirmed'
      }
    ])
    expect(
      history.items.filter((item) => item.transactionId === 'owner-notification')
    ).toHaveLength(1)
    expect(history.complete).toBe(true)
    expect(history.nextCursor).toBeUndefined()
    historyHarness.fake.assertExhausted()
  })

  it('keeps legitimate failed Jetton attempts while ignoring spoofed and malformed wallet bodies', async () => {
    const seed = harness()
    const ownerAccount = await derive(seed.adapter, TON_MAINNET_ID)
    const owner = Address.parse(ownerAccount.address)
    const master = Address.parse(TON_USDT_MAINNET_MASTER)
    const wallet = buildTonWalletV4R2State(TEST_KEYS[2].publicKey).address
    const sender = buildTonWalletV4R2State(
      testKey('failed-history-sender').publicKey
    ).address
    const senderWallet = buildTonWalletV4R2State(
      testKey('failed-history-sender-wallet').publicKey
    ).address
    const spoofWallet = buildTonWalletV4R2State(
      testKey('failed-history-spoof-wallet').publicKey
    ).address
    const recipient = buildTonWalletV4R2State(
      testKey('failed-history-recipient').publicKey
    ).address
    const failedOutgoing = createJettonTransferBody({
      queryId: 10n,
      amountAtomic: 3_000_000n,
      destinationOwner: recipient,
      responseDestination: owner,
      forwardTonAtomic: 1n
    })
    const incoming = jettonInternalTransferBody({
      queryId: 11n,
      amount: 4_000_000n,
      from: sender,
      responseAddress: sender,
      forwardTonAmount: 0n
    })
    const missingNotification = jettonInternalTransferBody({
      queryId: 12n,
      amount: 5_000_000n,
      from: sender,
      responseAddress: sender,
      forwardTonAmount: 1n
    })
    const historyHarness = harness({
      http: [
        ...jettonDiscoveryRoutes({
          networkId: TON_MAINNET_ID,
          owner,
          master,
          wallet,
          balance: 1_000_000n
        }),
        rpcRoute(
          TON_MAINNET_ID,
          [
            historyTransaction({
              lt: '40',
              hash: 'failed-outgoing',
              inMessage: {
                source: owner.toRawString(),
                destination: wallet.toRawString(),
                value: '100000000',
                body: historyBody(failedOutgoing)
              },
              aborted: true
            }),
            historyTransaction({
              lt: '30',
              hash: 'spoofed-incoming',
              inMessage: {
                source: spoofWallet.toRawString(),
                destination: wallet.toRawString(),
                value: '10000000',
                body: historyBody(incoming)
              }
            }),
            historyTransaction({
              lt: '20',
              hash: 'failed-incoming',
              inMessage: {
                source: senderWallet.toRawString(),
                destination: wallet.toRawString(),
                value: '10000000',
                body: historyBody(incoming)
              },
              aborted: true
            }),
            historyTransaction({
              lt: '15',
              hash: 'missing-notification',
              inMessage: {
                source: senderWallet.toRawString(),
                destination: wallet.toRawString(),
                value: '10000000',
                body: historyBody(missingNotification)
              }
            }),
            historyTransaction({
              lt: '10',
              hash: 'malformed-incoming',
              inMessage: {
                source: senderWallet.toRawString(),
                destination: wallet.toRawString(),
                value: '10000000',
                body: historyBody(
                  beginCell()
                    .storeUint(TON_JETTON_INTERNAL_TRANSFER_OPCODE, 32)
                    .storeUint(1, 64)
                    .endCell()
                )
              }
            })
          ],
          'indexer',
          4
        ),
        rpcRoute(TON_MAINNET_ID, {
          exit_code: 0,
          stack: [stackAddress(senderWallet)]
        }, 'rpc', 5)
      ]
    })
    const account = await derive(historyHarness.adapter, TON_MAINNET_ID)
    const history = await historyHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account,
      assets: [TON_USDT_ASSET_ID],
      limit: 10
    })
    expect(
      history.items.map((item) => ({
        transactionId: item.transactionId,
        direction: item.direction,
        status: item.status
      }))
    ).toEqual([
      {
        transactionId: 'failed-outgoing',
        direction: 'sent',
        status: 'failed'
      },
      {
        transactionId: 'failed-incoming',
        direction: 'received',
        status: 'failed'
      }
    ])
    historyHarness.fake.assertExhausted()
  })

  it('paginates owner and Jetton-wallet streams losslessly without duplicates', async () => {
    const seed = harness()
    const ownerAccount = await derive(seed.adapter, TON_MAINNET_ID)
    const owner = Address.parse(ownerAccount.address)
    const master = Address.parse(TON_USDT_MAINNET_MASTER)
    const wallet = buildTonWalletV4R2State(TEST_KEYS[2].publicKey).address
    const sender = buildTonWalletV4R2State(
      testKey('pagination-sender-owner').publicKey
    ).address
    const senderWallet = buildTonWalletV4R2State(
      testKey('pagination-sender-wallet').publicKey
    ).address
    const nativeTransaction = (lt: string, hash: string) =>
      historyTransaction({
        lt,
        hash,
        inMessage: {
          source: sender.toRawString(),
          destination: owner.toRawString(),
          value: lt
        }
      })
    const jettonTransaction = (lt: string, hash: string) =>
      historyTransaction({
        lt,
        hash,
        inMessage: {
          source: senderWallet.toRawString(),
          destination: wallet.toRawString(),
          value: '10000000',
          body: historyBody(
            jettonInternalTransferBody({
              queryId: BigInt(lt),
              amount: BigInt(lt) * 1_000_000n,
              from: sender,
              responseAddress: sender,
              forwardTonAmount: 0n
            })
          )
        }
      })
    const discovery = (startId = 1) =>
      jettonDiscoveryRoutes({
        networkId: TON_MAINNET_ID,
        owner,
        master,
        wallet,
        balance: 100_000_000n,
        startId
      })

    const firstHarness = harness({
      http: [
        ...discovery(),
        rpcRoute(
          TON_MAINNET_ID,
          [
            jettonTransaction('40', 'jetton-40'),
            jettonTransaction('20', 'jetton-20')
          ],
          'indexer',
          4
        ),
        rpcRoute(
          TON_MAINNET_ID,
          [
            nativeTransaction('50', 'native-50'),
            nativeTransaction('30', 'native-30')
          ],
          'indexer',
          5
        ),
        rpcRoute(TON_MAINNET_ID, {
          exit_code: 0,
          stack: [stackAddress(senderWallet)]
        }, 'rpc', 6)
      ]
    })
    const firstAccount = await derive(firstHarness.adapter, TON_MAINNET_ID)
    const first = await firstHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account: firstAccount,
      assets: [TON_NATIVE_ASSET_ID, TON_USDT_ASSET_ID],
      limit: 2
    })
    expect(first.items.map((item) => item.transactionId)).toEqual([
      'native-50',
      'jetton-40'
    ])
    expect(first.complete).toBe(false)
    expect(first.nextCursor).toBeTypeOf('string')
    firstHarness.fake.assertExhausted()

    const secondHarness = harness({
      http: [
        ...discovery(),
        rpcRoute(
          TON_MAINNET_ID,
          [
            jettonTransaction('40', 'jetton-40'),
            jettonTransaction('20', 'jetton-20')
          ],
          'indexer',
          4
        ),
        rpcRoute(
          TON_MAINNET_ID,
          [
            nativeTransaction('50', 'native-50'),
            nativeTransaction('30', 'native-30'),
            nativeTransaction('10', 'native-10')
          ],
          'indexer',
          5
        ),
        rpcRoute(TON_MAINNET_ID, {
          exit_code: 0,
          stack: [stackAddress(senderWallet)]
        }, 'rpc', 6)
      ]
    })
    const secondAccount = await derive(secondHarness.adapter, TON_MAINNET_ID)
    const second = await secondHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account: secondAccount,
      assets: [TON_NATIVE_ASSET_ID, TON_USDT_ASSET_ID],
      cursor: first.nextCursor,
      limit: 2
    })
    expect(second.items.map((item) => item.transactionId)).toEqual([
      'native-30',
      'jetton-20'
    ])
    expect(second.complete).toBe(false)
    expect(second.nextCursor).toBeTypeOf('string')
    secondHarness.fake.assertExhausted()

    const thirdHarness = harness({
      http: [
        ...discovery(),
        rpcRoute(
          TON_MAINNET_ID,
          [
            nativeTransaction('30', 'native-30'),
            nativeTransaction('10', 'native-10')
          ],
          'indexer',
          4
        )
      ]
    })
    const thirdAccount = await derive(thirdHarness.adapter, TON_MAINNET_ID)
    const third = await thirdHarness.adapter.refreshHistory({
      networkId: TON_MAINNET_ID,
      account: thirdAccount,
      assets: [TON_NATIVE_ASSET_ID, TON_USDT_ASSET_ID],
      cursor: second.nextCursor,
      limit: 2
    })
    expect(third.items.map((item) => item.transactionId)).toEqual([
      'native-10'
    ])
    expect(third.complete).toBe(true)
    expect(third.nextCursor).toBeUndefined()
    thirdHarness.fake.assertExhausted()

    const transactionIds = [
      ...first.items,
      ...second.items,
      ...third.items
    ].map((item) => item.transactionId)
    expect(transactionIds).toEqual([
      'native-50',
      'jetton-40',
      'native-30',
      'jetton-20',
      'native-10'
    ])
    expect(new Set(transactionIds).size).toBe(transactionIds.length)
  })

  it('prepares an allowlisted Jetton transfer with canonical wallet validation and notification amount', async () => {
    const seedHarness = harness()
    const ownerAccount = await derive(seedHarness.adapter, TON_MAINNET_ID)
    const destinationAccount = await derive(seedHarness.adapter, TON_MAINNET_ID, 1)
    const owner = Address.parse(ownerAccount.address)
    const master = Address.parse(TON_USDT_MAINNET_MASTER)
    const wallet = buildTonWalletV4R2State(TEST_KEYS[2].publicKey).address
    const previewHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(4), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        ...jettonDiscoveryRoutes({
          networkId: TON_MAINNET_ID,
          owner,
          master,
          wallet,
          balance: 5_000_000n,
          startId: 4
        }),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 7)
      ]
    })
    const previewOwner = await derive(previewHarness.adapter, TON_MAINNET_ID)
    const previewDestination = await derive(
      previewHarness.adapter,
      TON_MAINNET_ID,
      1
    )
    const prepared = await previewHarness.adapter.previewSend({
      networkId: TON_MAINNET_ID,
      account: previewOwner,
      assetId: TON_USDT_ASSET_ID,
      to: Address.parse(previewDestination.address).toString({
        bounceable: true,
        testOnly: false
      }),
      amountAtomic: '120000',
      memo: 'jetton memo',
      options: { queryId: '69' }
    })
    expect(prepared.chainData).toMatchObject({
      messageKind: 'jetton',
      attachedTonAtomic: '100000000',
      jettonForwardTonAtomic: '1',
      queryId: '69',
      jettonWalletRawAddress: wallet.toRawString(),
      jettonMasterRawAddress: master.toRawString()
    })
    const body = createJettonTransferBody({
      queryId: 69n,
      amountAtomic: 120_000n,
      destinationOwner: Address.parse(destinationAccount.address),
      responseDestination: owner,
      forwardTonAtomic: 1n,
      comment: 'jetton memo'
    })
    expect(parseJettonTransferBody(body)).toMatchObject({
      queryId: 69n,
      amountAtomic: 120_000n,
      forwardTonAtomic: 1n,
      comment: 'jetton memo'
    })
    const unsigned = Cell.fromBase64(prepared.chainData.unsignedBodyBoc).beginParse()
    unsigned.skip(32 + 32 + 32 + 8 + 8)
    const internal = loadMessageRelaxed(unsigned.loadRef().beginParse())
    expect(internal.info.type === 'internal' && internal.info.dest.toRawString()).toBe(
      wallet.toRawString()
    )
    const parsedTransfer = parseJettonTransferBody(internal.body)
    expect(parsedTransfer?.amountAtomic).toBe(120_000n)
    expect(parsedTransfer?.destination.toRawString()).toBe(
      Address.parse(previewDestination.address).toRawString()
    )
    previewHarness.fake.assertExhausted()

    const underfundedHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(4), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        ...jettonDiscoveryRoutes({
          networkId: TON_MAINNET_ID,
          owner,
          master,
          wallet,
          balance: 5_000_000n,
          startId: 4
        })
      ]
    })
    const underfundedOwner = await derive(
      underfundedHarness.adapter,
      TON_MAINNET_ID
    )
    const underfundedDestination = await derive(
      underfundedHarness.adapter,
      TON_MAINNET_ID,
      1
    )
    await expect(
      underfundedHarness.adapter.previewSend({
        networkId: TON_MAINNET_ID,
        account: underfundedOwner,
        assetId: TON_USDT_ASSET_ID,
        to: underfundedDestination.address,
        amountAtomic: '120000',
        options: {
          jettonAttachedTonAtomic: '1',
          jettonForwardTonAtomic: '1'
        }
      })
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
    underfundedHarness.fake.assertExhausted()
  })

  it('enforces expiry, stale seqno, node rejection, hash verification, and mainnet broadcast policy', async () => {
    const previewHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 4)
      ]
    })
    const sender = await derive(previewHarness.adapter, TON_MAINNET_ID)
    const destination = await derive(previewHarness.adapter, TON_MAINNET_ID, 1)
    const prepared = await previewHarness.adapter.previewSend({
      networkId: TON_MAINNET_ID,
      account: sender,
      assetId: TON_NATIVE_ASSET_ID,
      to: destination.address,
      amountAtomic: '1000',
      options: { validForSeconds: 30 }
    })
    const verified = verifiedPrepared(prepared)

    const expiredNow = { value: prepared.expiresAtMs }
    const expiredHarness = harness({ now: expiredNow })
    await expect(
      expiredHarness.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'preview_expired' })

    const staleHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(3), 'rpc', 2)
      ]
    })
    await expect(
      staleHarness.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'stale_state' })
    staleHarness.fake.assertExhausted()

    const bouncePreviewHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('1', 'active'), 'rpc', 3),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 4)
      ]
    })
    const bounceSender = await derive(
      bouncePreviewHarness.adapter,
      TON_MAINNET_ID
    )
    const bounceDestination = await derive(
      bouncePreviewHarness.adapter,
      TON_MAINNET_ID,
      1
    )
    const bouncePrepared = await bouncePreviewHarness.adapter.previewSend({
      networkId: TON_MAINNET_ID,
      account: bounceSender,
      assetId: TON_NATIVE_ASSET_ID,
      to: Address.parse(bounceDestination.address).toString({
        bounceable: true,
        testOnly: false
      }),
      amountAtomic: '1000'
    })
    expect(bouncePrepared.chainData.bounce).toBe(true)
    bouncePreviewHarness.fake.assertExhausted()
    const staleBounceHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3)
      ]
    })
    await expect(
      staleBounceHarness.adapter.broadcastPrepared(
        verifiedPrepared(bouncePrepared)
      )
    ).rejects.toMatchObject({ code: 'stale_state' })
    staleBounceHarness.fake.assertExhausted()

    const rejectedHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcErrorRoute(TON_MAINNET_ID, 'broadcast')
      ]
    })
    await expect(
      rejectedHarness.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'broadcast_rejected' })
    rejectedHarness.fake.assertExhausted()

    const omittedHashHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, {}, 'broadcast', 3)
      ]
    })
    await expect(
      omittedHashHarness.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'verification_failed' })
    omittedHashHarness.fake.assertExhausted()

    const mismatchHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(
          TON_MAINNET_ID,
          { hash: Buffer.alloc(32, 7).toString('base64url') },
          'broadcast',
          3
        )
      ]
    })
    await expect(
      mismatchHarness.adapter.broadcastPrepared(verified)
    ).rejects.toMatchObject({ code: 'verification_failed' })
    mismatchHarness.fake.assertExhausted()

    const correlationHarness = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('1'), 'rpc', 99)
      ]
    })
    const correlationAccount = await derive(
      correlationHarness.adapter,
      TON_MAINNET_ID
    )
    await expect(
      correlationHarness.adapter.refreshBalances({
        networkId: TON_MAINNET_ID,
        account: correlationAccount
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
    correlationHarness.fake.assertExhausted()

    const mainnetPreview = harness({
      http: [
        rpcRoute(TON_MAINNET_ID, accountResult('2000000000')),
        rpcRoute(TON_MAINNET_ID, seqnoResult(2), 'rpc', 2),
        rpcRoute(TON_MAINNET_ID, accountResult('0', 'uninitialized'), 'rpc', 3),
        rpcRoute(TON_MAINNET_ID, feeResult(), 'rpc', 4)
      ]
    })
    const mainnetSender = await derive(mainnetPreview.adapter, TON_MAINNET_ID)
    const mainnetDestination = await derive(
      mainnetPreview.adapter,
      TON_MAINNET_ID,
      1
    )
    const mainnetPrepared = await mainnetPreview.adapter.previewSend({
      networkId: TON_MAINNET_ID,
      account: mainnetSender,
      assetId: TON_NATIVE_ASSET_ID,
      to: mainnetDestination.address,
      amountAtomic: '1000'
    })
    expect(mainnetPrepared.networkId).toBe(TON_MAINNET_ID)
    expect(
      DEFAULT_TON_ADAPTER_CONFIG.networks[TON_MAINNET_ID].allowBroadcast
    ).toBe(true)
    mainnetPreview.fake.assertExhausted()
  })
})
