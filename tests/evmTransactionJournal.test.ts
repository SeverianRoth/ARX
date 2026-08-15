import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'
import { id, Transaction } from 'ethers'
import { describe, expect, it } from 'vitest'

import type { SwapExecutionCheckpoint } from '../src/shared/wallet'
import type { NetworkTransport } from '../src/main/network/transport'
import { BSC_SWAP_DEPLOYMENT } from '../src/main/swap/bscSwapConfig'
import {
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { EvmTransactionJournal } from '../src/main/wallet/evmTransactionJournal'
import { EVM_NETWORKS } from '../src/main/wallet/evmNetworks'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { TransactionService } from '../src/main/wallet/transactions'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const RECIPIENT = '0x000000000000000000000000000000000000dEaD'
const ZERO_32 = `0x${'00'.repeat(32)}`
const ZERO_256 = `0x${'00'.repeat(256)}`

interface RpcState {
  allowBroadcast: boolean
  blockNumber: number
  confirmedNonce: number
  receipts: Map<string, unknown>
  sent: string[]
}

class JournalRpcTransport implements NetworkTransport {
  readonly state: RpcState
  readonly #chainId: number

  constructor(state: RpcState, chainId = EVM_NETWORKS.ethereum.chainId) {
    this.state = state
    this.#chainId = chainId
  }

  async fetch(): Promise<never> {
    throw new Error('Unexpected fetch transport call')
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    signal?.checkSignal()
    const payload = JSON.parse(
      request.body ? Buffer.from(request.body).toString('utf8') : ''
    ) as
      | { id: number | string; method: string; params?: unknown[] }
      | Array<{ id: number | string; method: string; params?: unknown[] }>
    const list = Array.isArray(payload) ? payload : [payload]
    const responses = list.map((item) => {
      try {
        return {
          jsonrpc: '2.0',
          id: item.id,
          result: this.#handle(item.method, item.params ?? [])
        }
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: item.id,
          error: {
            code: -32000,
            message: error instanceof Error ? error.message : 'RPC rejected'
          }
        }
      }
    })
    return {
      statusCode: 200,
      statusMessage: 'OK',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(
        JSON.stringify(Array.isArray(payload) ? responses : responses[0])
      )
    }
  }

  async connectTls(): Promise<never> {
    throw new Error('Direct TLS is forbidden in EVM journal tests')
  }

  #handle(method: string, params: unknown[]): unknown {
    if (method === 'eth_chainId') return `0x${this.#chainId.toString(16)}`
    if (method === 'eth_blockNumber') {
      return `0x${this.state.blockNumber.toString(16)}`
    }
    if (method === 'eth_getTransactionCount') {
      return `0x${this.state.confirmedNonce.toString(16)}`
    }
    if (method === 'eth_estimateGas') return '0x5208'
    if (method === 'eth_gasPrice') return '0x3b9aca00'
    if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00'
    if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
    if (method === 'eth_call') {
      const data = String((params[0] as { data?: unknown })?.data ?? '')
      return data.startsWith('0xa9059cbb')
        ? `0x${'1'.padStart(64, '0')}`
        : `0x${(10_000_000n).toString(16).padStart(64, '0')}`
    }
    if (method === 'eth_getBlockByNumber') return evmBlock(this.state.blockNumber)
    if (method === 'eth_getTransactionReceipt') {
      return this.state.receipts.get(String(params[0]).toLowerCase()) ?? null
    }
    if (method === 'eth_getTransactionByHash') return null
    if (method === 'eth_sendRawTransaction') {
      if (!this.state.allowBroadcast) throw new Error('simulated transport loss')
      const raw = String(params[0])
      const hash = Transaction.from(raw).hash
      if (!hash) throw new Error('Signed transaction has no hash')
      this.state.sent.push(raw)
      return hash
    }
    throw new Error(`Unexpected EVM method ${method}`)
  }
}

function evmBlock(number: number) {
  return {
    hash: `0x${number.toString(16).padStart(64, '0')}`,
    parentHash: ZERO_32,
    number: `0x${number.toString(16)}`,
    timestamp: '0x1',
    nonce: '0x0000000000000000',
    difficulty: '0x0',
    gasLimit: '0x1c9c380',
    gasUsed: '0x5208',
    miner: '0x0000000000000000000000000000000000000000',
    extraData: '0x',
    transactions: [],
    baseFeePerGas: '0x3b9aca00',
    sha3Uncles: ZERO_32,
    logsBloom: ZERO_256,
    stateRoot: ZERO_32,
    receiptsRoot: ZERO_32,
    transactionsRoot: ZERO_32,
    uncles: []
  }
}

function successfulReceipt(
  txHash: string,
  blockNumber: number,
  blockHash: string,
  from: string,
  logs: unknown[] = []
) {
  return {
    transactionHash: txHash,
    transactionIndex: '0x0',
    blockHash,
    blockNumber: `0x${blockNumber.toString(16)}`,
    from,
    to: RECIPIENT,
    cumulativeGasUsed: '0x5208',
    gasUsed: '0x5208',
    contractAddress: null,
    logs,
    logsBloom: ZERO_256,
    status: '0x1',
    effectiveGasPrice: '0x3b9aca00',
    type: '0x2'
  }
}

async function createState() {
  const directory = await mkdtemp(join(tmpdir(), 'arx-evm-journal-'))
  const store = new PublicStateStore(join(directory, 'public-state.json'))
  const seed = mnemonicToSeed(STANDARD_MNEMONIC)
  const profile = derivePublicProfile(seed, {
    createdAt: '2026-07-31T00:00:00.000Z'
  })
  await store.setWalletProfile(profile)
  return { store, seed, profile }
}

describe('durable ordinary EVM transaction lifecycle', () => {
  it('checkpoints signed bytes before broadcast and recovers the exact bytes after restart', async () => {
    const { store, seed, profile } = await createState()
    let now = 1_800_000_000_000
    const state: RpcState = {
      allowBroadcast: false,
      blockNumber: 10,
      confirmedNonce: 3,
      receipts: new Map(),
      sent: []
    }
    const transport = new JournalRpcTransport(state)
    const service = new TransactionService(
      transport,
      () => now,
      undefined,
      store
    )
    await service.initialize()
    const preview = await service.previewSend(profile, Buffer.from(seed), {
      assetId: 'eth',
      networkId: 'ethereum',
      to: RECIPIENT,
      amount: '0.000001'
    })
    await expect(service.confirm(preview.id)).rejects.toMatchObject({
      code: 'broadcast_rejected'
    })
    const [checkpoint] = await store.getEvmTransactions(profile.id)
    expect(checkpoint).toMatchObject({
      txHash: expect.stringMatching(/^0x[a-f0-9]{64}$/u),
      rawTransaction: expect.stringMatching(/^0x/u),
      status: 'signed',
      nonce: 3
    })

    state.allowBroadcast = true
    const unauthenticatedRestart = new TransactionService(
      transport,
      () => now,
      undefined,
      store
    )
    await unauthenticatedRestart.initialize()
    expect(state.sent).toEqual([])
    unauthenticatedRestart.dispose()

    now += 1_000
    const restarted = new EvmTransactionJournal(store, transport, () => now)
    await Promise.all([
      restarted.reconcile(profile.id),
      restarted.reconcile(profile.id)
    ])
    const [recovered] = await store.getEvmTransactions(profile.id)
    expect(recovered.status).toBe('submitted')
    expect(state.sent).toHaveLength(1)
    expect(state.sent.at(-1)).toBe(checkpoint.rawTransaction)
    expect(Transaction.from(state.sent.at(-1)!).hash?.toLowerCase()).toBe(
      checkpoint.txHash
    )
    service.dispose()
    seed.fill(0)
  })

  it('builds same-nonce speed-up/cancel transactions and links the replacement journal atomically', async () => {
    const { store, seed, profile } = await createState()
    let now = 1_800_000_100_000
    const state: RpcState = {
      allowBroadcast: true,
      blockNumber: 20,
      confirmedNonce: 3,
      receipts: new Map(),
      sent: []
    }
    const transport = new JournalRpcTransport(state)
    const service = new TransactionService(
      transport,
      () => now,
      undefined,
      store
    )
    await service.initialize()
    try {
      const originalPreview = await service.previewSend(
        profile,
        Buffer.from(seed),
        {
          assetId: 'eth',
          networkId: 'ethereum',
          to: RECIPIENT,
          amount: '0.000001'
        }
      )
      const originalResult = await service.confirm(originalPreview.id)
      const original = Transaction.from(state.sent.at(-1)!)

      now += 1_000
      const speedPreview = await service.previewEvmPendingTransactionAction(
        profile,
        Buffer.from(seed),
        {
          networkId: 'ethereum',
          txid: originalResult.txid,
          action: 'speed-up'
        }
      )
      const speedResult = await service.confirm(speedPreview.id)
      const speed = Transaction.from(state.sent.at(-1)!)
      expect(speed.nonce).toBe(original.nonce)
      expect(speed.to).toBe(original.to)
      expect(speed.value).toBe(original.value)
      expect(speed.maxFeePerGas!).toBeGreaterThan(original.maxFeePerGas!)

      let entries = await store.getEvmTransactions(profile.id)
      expect(
        entries.find((entry) => entry.txHash === originalResult.txid.toLowerCase())
      ).toMatchObject({
        status: 'replaced',
        replacedByTxHash: speedResult.txid.toLowerCase()
      })
      expect(
        entries.find((entry) => entry.txHash === speedResult.txid.toLowerCase())
      ).toMatchObject({
        operation: 'speed-up',
        status: 'submitted',
        replacesTxHash: originalResult.txid.toLowerCase()
      })

      now += 1_000
      const cancelPreview = await service.previewEvmPendingTransactionAction(
        profile,
        Buffer.from(seed),
        {
          networkId: 'ethereum',
          txid: speedResult.txid,
          action: 'cancel'
        }
      )
      expect(cancelPreview).toMatchObject({
        amount: '0',
        from: profile.evmAddress,
        to: profile.evmAddress
      })
      const cancelResult = await service.confirm(cancelPreview.id)
      const cancellation = Transaction.from(state.sent.at(-1)!)
      expect(cancellation.nonce).toBe(original.nonce)
      expect(cancellation.to).toBe(profile.evmAddress)
      expect(cancellation.value).toBe(0n)
      expect(cancellation.data).toBe('0x')

      entries = await store.getEvmTransactions(profile.id)
      expect(
        entries.find((entry) => entry.txHash === speedResult.txid.toLowerCase())
      ).toMatchObject({
        status: 'replaced',
        replacedByTxHash: cancelResult.txid.toLowerCase()
      })
      expect(
        entries.find((entry) => entry.txHash === cancelResult.txid.toLowerCase())
      ).toMatchObject({ operation: 'cancel', status: 'submitted' })

      const activity = await new EvmTransactionJournal(
        store,
        transport,
        () => now
      ).getWalletActivity(profile.id, 'eth', 'ethereum')
      expect(activity.find((item) => item.txid === cancelResult.txid.toLowerCase()))
        .toMatchObject({ direction: 'self', amount: '0.0', status: 'pending' })
    } finally {
      service.dispose()
      seed.fill(0)
    }
  })

  it('binds a journaled ERC-20 transfer to its configured token, recipient, and amount', async () => {
    const { store, seed, profile } = await createState()
    const state: RpcState = {
      allowBroadcast: true,
      blockNumber: 15,
      confirmedNonce: 4,
      receipts: new Map(),
      sent: []
    }
    const service = new TransactionService(
      new JournalRpcTransport(state),
      () => 1_800_000_050_000,
      undefined,
      store
    )
    try {
      const preview = await service.previewSend(profile, Buffer.from(seed), {
        assetId: 'usdt',
        networkId: 'ethereum',
        to: RECIPIENT,
        amount: '1.25'
      })
      const result = await service.confirm(preview.id)
      const [entry] = await store.getEvmTransactions(profile.id)
      expect(entry).toMatchObject({
        txHash: result.txid.toLowerCase(),
        assetId: 'usdt',
        to: RECIPIENT,
        amountAtomic: '1250000',
        status: 'submitted'
      })
      const signed = Transaction.from(entry.rawTransaction)
      expect(signed.to?.toLowerCase()).not.toBe(RECIPIENT.toLowerCase())
      expect(signed.data.slice(0, 10)).toBe('0xa9059cbb')

      const cancelPreview = await service.previewEvmPendingTransactionAction(
        profile,
        Buffer.from(seed),
        {
          networkId: 'ethereum',
          txid: result.txid,
          action: 'cancel'
        }
      )
      expect(cancelPreview).toMatchObject({
        assetId: 'usdt',
        amount: '0',
        to: profile.evmAddress
      })
      const cancellation = await service.confirm(cancelPreview.id)
      expect(
        (await store.getEvmTransactions(profile.id)).find(
          (candidate) => candidate.txHash === cancellation.txid.toLowerCase()
        )
      ).toMatchObject({
        operation: 'cancel',
        assetId: 'usdt',
        amountAtomic: '0',
        status: 'submitted'
      })
    } finally {
      service.dispose()
      seed.fill(0)
    }
  })

  it('checkpoints and broadcasts an exact legacy USDT send on BSC', async () => {
    const { store, seed, profile } = await createState()
    const state: RpcState = {
      allowBroadcast: true,
      blockNumber: 15,
      confirmedNonce: 4,
      receipts: new Map(),
      sent: []
    }
    const service = new TransactionService(
      new JournalRpcTransport(state, EVM_NETWORKS.bsc.chainId),
      () => 1_800_000_060_000,
      undefined,
      store
    )
    try {
      const preview = await service.previewSend(profile, Buffer.from(seed), {
        assetId: 'usdt',
        networkId: 'bsc',
        to: RECIPIENT,
        amount: '0.000000000001'
      })
      const result = await service.confirm(preview.id)
      expect(state.sent).toHaveLength(1)
      const signed = Transaction.from(state.sent[0])
      expect(signed).toMatchObject({
        chainId: 56n,
        type: 0,
        nonce: 4,
        to: EVM_NETWORKS.bsc.tokens.usdt!.address
      })
      expect((await store.getEvmTransactions(profile.id))[0]).toMatchObject({
        txHash: result.txid.toLowerCase(),
        networkId: 'bsc',
        assetId: 'usdt',
        amountAtomic: '1000000',
        status: 'submitted'
      })
    } finally {
      service.dispose()
      seed.fill(0)
    }
  })

  it('blocks a BSC send while a protected BSC swap nonce is unresolved', async () => {
    const { store, seed, profile } = await createState()
    const timestamp = '2026-08-03T00:00:00.000Z'
    const checkpoint: SwapExecutionCheckpoint = {
      version: 2,
      id: '019fb847-c5f8-7a71-9b9a-13ab13164160',
      providerId: 'pancakeswap',
      networkId: 'bsc',
      owner: profile.evmAddress,
      fromAssetOptionId: 'bnb-bsc',
      toAssetOptionId: 'usdt-bsc',
      amountIn: '0.001',
      amountOutQuoted: '0.58',
      amountOutMinimum: '0.57',
      createdAt: timestamp,
      updatedAt: timestamp,
      prepared: {
        commitment: `0x${'33'.repeat(32)}`,
        deploymentId: BSC_SWAP_DEPLOYMENT.id,
        inputToken: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
        outputToken: EVM_NETWORKS.bsc.tokens.usdt!.address,
        transactionTo: BSC_SWAP_DEPLOYMENT.v3Router.address,
        transactionData: '0x1234',
        transactionValue: '1000000000000000',
        quoteBlock: 1,
        deadline: 2_000_000_000,
        expiresAt: '2033-05-18T03:33:20.000Z',
        mevEndpointMode: 'fullprivacy'
      },
      transactions: {
        swap: {
          txHash: `0x${'44'.repeat(32)}`,
          rawTransaction: '0x02',
          status: 'signed'
        }
      }
    }
    await store.upsertSwapExecution(checkpoint)
    const state: RpcState = {
      allowBroadcast: true,
      blockNumber: 15,
      confirmedNonce: 4,
      receipts: new Map(),
      sent: []
    }
    const service = new TransactionService(
      new JournalRpcTransport(state, EVM_NETWORKS.bsc.chainId),
      () => 1_800_000_061_000,
      undefined,
      store
    )
    try {
      const preview = await service.previewSend(profile, Buffer.from(seed), {
        assetId: 'bnb',
        networkId: 'bsc',
        to: RECIPIENT,
        amount: '0.000001'
      })
      await expect(service.confirm(preview.id)).rejects.toMatchObject({
        code: 'stale_state',
        message: expect.stringContaining('protected bsc swap')
      })
      expect(state.sent).toEqual([])
      expect(await store.getEvmTransactions(profile.id)).toEqual([])
    } finally {
      service.dispose()
      seed.fill(0)
    }
  })

  it('does not report a successful ERC-20 receipt as sent without the exact Transfer event', async () => {
    const { store, seed, profile } = await createState()
    const state: RpcState = {
      allowBroadcast: true,
      blockNumber: 15,
      confirmedNonce: 4,
      receipts: new Map(),
      sent: []
    }
    const transport = new JournalRpcTransport(state)
    const service = new TransactionService(
      transport,
      () => 1_800_000_075_000,
      undefined,
      store
    )
    try {
      const preview = await service.previewSend(profile, Buffer.from(seed), {
        assetId: 'usdt',
        networkId: 'ethereum',
        to: RECIPIENT,
        amount: '1.25'
      })
      const result = await service.confirm(preview.id)
      const blockHash = `0x${'31'.repeat(32)}`
      state.receipts.set(
        result.txid.toLowerCase(),
        successfulReceipt(
          result.txid,
          15,
          blockHash,
          profile.evmAddress
        )
      )

      const journal = new EvmTransactionJournal(
        store,
        transport,
        () => 1_800_000_076_000
      )
      await journal.reconcile(profile.id)
      expect((await store.getEvmTransactions(profile.id))[0].status).toBe(
        'failed'
      )

      const tokenAddress = EVM_NETWORKS.ethereum.tokens.usdt!.address
      const transferLog = {
        address: tokenAddress,
        topics: [
          id('Transfer(address,address,uint256)'),
          `0x${profile.evmAddress.slice(2).padStart(64, '0')}`,
          `0x${RECIPIENT.slice(2).padStart(64, '0')}`
        ],
        data: `0x${(1_250_000n).toString(16).padStart(64, '0')}`,
        blockNumber: '0xf',
        transactionHash: result.txid,
        transactionIndex: '0x0',
        blockHash,
        logIndex: '0x0',
        removed: false
      }
      state.receipts.set(
        result.txid.toLowerCase(),
        successfulReceipt(
          result.txid,
          15,
          blockHash,
          profile.evmAddress,
          [transferLog]
        )
      )
      await journal.reconcile(profile.id)
      expect((await store.getEvmTransactions(profile.id))[0].status).toBe(
        'confirmed'
      )
    } finally {
      service.dispose()
      seed.fill(0)
    }
  })

  it('marks a disappeared recent confirmation as reorged and accepts its new canonical receipt', async () => {
    const { store, seed, profile } = await createState()
    let now = 1_800_000_200_000
    const state: RpcState = {
      allowBroadcast: true,
      blockNumber: 12,
      confirmedNonce: 3,
      receipts: new Map(),
      sent: []
    }
    const transport = new JournalRpcTransport(state)
    const service = new TransactionService(
      transport,
      () => now,
      undefined,
      store
    )
    await service.initialize()
    const preview = await service.previewSend(profile, Buffer.from(seed), {
      assetId: 'eth',
      networkId: 'ethereum',
      to: RECIPIENT,
      amount: '0.000001'
    })
    const result = await service.confirm(preview.id)
    const [submitted] = await store.getEvmTransactions(profile.id)
    await store.upsertEvmTransaction({
      ...submitted,
      status: 'confirmed',
      blockNumber: 10,
      blockHash: `0x${'10'.repeat(32)}`,
      updatedAt: new Date(now).toISOString()
    })

    const journal = new EvmTransactionJournal(store, transport, () => now)
    await journal.reconcile(profile.id)
    expect((await store.getEvmTransactions(profile.id))[0].status).toBe('reorged')

    now += 1_000
    const sentBeforeRecovery = state.sent.length
    await journal.reconcile(profile.id)
    const [recovered] = await store.getEvmTransactions(profile.id)
    expect(recovered.status).toBe('submitted')
    expect(state.sent).toHaveLength(sentBeforeRecovery + 1)
    expect(state.sent.at(-1)).toBe(recovered.rawTransaction)

    now += 1_000
    const canonicalBlockHash = `0x${'20'.repeat(32)}`
    state.receipts.set(
      result.txid.toLowerCase(),
      successfulReceipt(
        result.txid,
        11,
        canonicalBlockHash,
        profile.evmAddress
      )
    )
    await journal.reconcile(profile.id)
    expect((await store.getEvmTransactions(profile.id))[0]).toMatchObject({
      status: 'confirmed',
      blockNumber: 11,
      blockHash: canonicalBlockHash
    })

    const [canonical] = await store.getEvmTransactions(profile.id)
    await store.upsertEvmTransaction({
      ...canonical,
      status: 'failed',
      updatedAt: new Date(now).toISOString()
    })
    state.receipts.delete(result.txid.toLowerCase())
    await journal.reconcile(profile.id)
    expect((await store.getEvmTransactions(profile.id))[0]).toMatchObject({
      status: 'reorged',
      reorgedFrom: 'failed'
    })
    const sentAfterFailedReorg = state.sent.length
    await journal.reconcile(profile.id)
    expect(state.sent).toHaveLength(sentAfterFailedReorg)
    expect((await store.getEvmTransactions(profile.id))[0]).toMatchObject({
      status: 'reorged',
      reorgedFrom: 'failed'
    })
    service.dispose()
    seed.fill(0)
  })
})
