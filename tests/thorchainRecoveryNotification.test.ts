import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import bs58 from 'bs58'
import { Transaction } from 'ethers'
import { address as bitcoinAddress, Transaction as BitcoinTransaction } from 'bitcoinjs-lib'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { NotificationService } from '../src/main/notifications/notificationService'
import { BLOCKED_NETWORK_TRANSPORT, type NetworkTransport } from '../src/main/network/transport'
import { getThorchainAsset } from '../src/main/swap/thorchainConfig'
import { buildThorchainEvmTransaction } from '../src/main/swap/thorchainEvmTransaction'
import { ThorchainRuntime, type ThorchainNodeClient } from '../src/main/swap/thorchainRuntime'
import { ThorchainSettlementTracker, verifyBitcoinPayout } from '../src/main/swap/thorchainSettlementTracker'
import type { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type { SwapHistoryItem, UnifiedCrossChainSwapOperation } from '../src/shared/wallet'

vi.mock('../src/main/wallet/evmRpc', () => ({
  withEvmProvider: async (_network: unknown, _transport: unknown, read: (provider: unknown) => Promise<unknown>) =>
    read({ getTransactionReceipt: async () => ({ status: 1, blockNumber: 123 }) })
}))

const SOURCE_HASH = 'ab12'.repeat(16)
const SOURCE = '0x1111111111111111111111111111111111111111'
const VAULT = '0x2222222222222222222222222222222222222222'
const ROUTER = '0x3333333333333333333333333333333333333333'
const OUTBOUND_HASH = 'cd34'.repeat(16)
const DESTINATION = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
const PROFILE = { kind: 'main' as const, id: 'notification-recovery-profile' }
const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('THORChain transaction lookup identity', () => {
  it.each([SOURCE_HASH, `0x${SOURCE_HASH}`, `0X${SOURCE_HASH.toUpperCase()}`])(
    'uses the protocol transaction id for %s', async hash => {
      const client = {
        getTxData: vi.fn(async () => ({})),
        getTxDetail: vi.fn(async () => ({}))
      } as unknown as ThorchainNodeClient
      const runtime = new ThorchainRuntime([
        { endpoint: 'https://one.example', client },
        { endpoint: 'https://two.example', client }
      ])
      await runtime.transaction(hash)
      const expected = hash.replace(/^0x/iu, '')
      expect(client.getTxData).toHaveBeenNthCalledWith(1, expected)
      expect(client.getTxData).toHaveBeenNthCalledWith(2, expected)
      expect(client.getTxDetail).toHaveBeenNthCalledWith(1, expected)
      expect(client.getTxDetail).toHaveBeenNthCalledWith(2, expected)
    }
  )

  it('preserves case-sensitive Solana signatures', async () => {
    const signature = bs58.encode(Uint8Array.from({ length: 64 }, (_, i) => i + 1))
    const client = { getTxData: vi.fn(async () => ({})), getTxDetail: vi.fn(async () => ({})) } as unknown as ThorchainNodeClient
    const runtime = new ThorchainRuntime([{ endpoint: 'https://one.example', client }], BLOCKED_NETWORK_TRANSPORT)
    await runtime.transaction(signature)
    expect(client.getTxData).toHaveBeenCalledWith(signature)
    expect(client.getTxDetail).toHaveBeenCalledWith(signature)
    await expect(runtime.transaction('0xnot-a-transaction')).rejects.toThrow('malformed')
    expect(client.getTxData).toHaveBeenCalledOnce()
  })
})

describe('BSC USDT to BTC completion notification recovery', () => {
  it.each([5178n, 4999n])('recovers a %s-satoshi payout, waits for Bitcoin, and alerts exactly once across restarts', async amountSats => {
    const payout = new BitcoinTransaction()
    payout.addInput(Buffer.alloc(32, 1), 0)
    payout.addOutput(bitcoinAddress.toOutputScript(DESTINATION), amountSats)
    const OUTBOUND_HASH = payout.getId()
    const sourceAsset = getThorchainAsset('usdt-bsc')!
    const memo = `=:b:${DESTINATION}:5000/1/0`
    const request = buildThorchainEvmTransaction({ sourceAsset, sourceAddress: SOURCE,
        inboundAddress: VAULT, router: ROUTER, amountInAtomic: 100n * 10n ** 18n,
        memo, expirySeconds: 1_794_900_000, chainId: 56 })
    delete request.from
    const sourceTransaction = Transaction.from({
      ...request,
      type: 0, nonce: 0, gasPrice: 1n, gasLimit: 200_000n
    }).unsignedSerialized
    const operation: UnifiedCrossChainSwapOperation = {
      version: 2, id: 'bsc-usdt-bitcoin-recovery', profileId: PROFILE.id,
      providerId: 'thorchain', protocol: 'thorchain-swap', status: 'settling',
      sourceNetworkId: 'bsc', destinationNetworkId: 'bitcoin-taproot',
      sourceAddress: SOURCE, destinationAddress: DESTINATION, refundAddress: SOURCE,
      fromAssetOptionId: 'usdt-bsc', toAssetOptionId: 'btc-bitcoin', amountIn: '100',
      amountInAtomic: (100n * 10n ** 18n).toString(), amountOutQuoted: '0.00005178',
      amountOutMinimum: '0.00005', amountOutMinimumAtomic: '5000', protocolAmountOutMinimumAtomic: '5000',
      providerQuoteId: 'fixture-quote', quoteDeadline: '2026-11-16T00:00:00.000Z',
      preparedCommitment: `0x${'d'.repeat(64)}`, authorizationTransactions: [],
      sourceTransaction: { format: 'evm-raw-hex', txHash: `0x${SOURCE_HASH}`, rawTransaction: sourceTransaction },
      recovery: { kind: 'thorchain-inbound', primaryId: `0x${SOURCE_HASH}` },
      createdAt: '2026-11-15T19:55:00.000Z', updatedAt: '2026-11-15T19:56:00.000Z'
    }
    const observed = { id: SOURCE_HASH.toUpperCase(), chain: 'BSC', from_address: SOURCE,
      to_address: VAULT, coins: [{ asset: sourceAsset.poolAsset, amount: '10000000000' }], gas: [], memo }
    let bitcoinConfirmed = false
    const fetch = vi.fn(async (url: string) => {
      let response: unknown
      if (url.endsWith(`/thorchain/tx/${SOURCE_HASH}`)) response = { observed_tx: { tx: observed } }
      else if (url.endsWith(`/thorchain/tx/details/${SOURCE_HASH}`)) response = {
        tx: { tx: observed }, finalised_height: 27_417_812, reverted: false,
        out_txs: [{ id: OUTBOUND_HASH.toUpperCase(), chain: 'BTC', to_address: DESTINATION,
          coins: [{ asset: 'BTC.BTC', amount: amountSats.toString() }] }]
      }
      else if (url === `https://blockstream.info/api/tx/${OUTBOUND_HASH}/hex`) return new Response(payout.toHex())
      else if (url === `https://blockstream.info/api/tx/${OUTBOUND_HASH}`) response = {
        txid: OUTBOUND_HASH,
        status: { confirmed: bitcoinConfirmed, ...(bitcoinConfirmed ? { block_height: 970_352, block_hash: 'ef'.repeat(32) } : {}) }
      }
      else return new Response(JSON.stringify({ message: 'transaction does not exist' }), { status: 400 })
      return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } })
    })
    const transport = { fetch } as unknown as NetworkTransport
    const runtime = new ThorchainRuntime(undefined, transport)
    let history: SwapHistoryItem[] = []
    const store = {
      upsertCrossChainOperation: vi.fn(async () => undefined),
      appendSwapHistory: async (item: SwapHistoryItem) => { history = [item] }
    } as unknown as PublicStateStore
    const tracker = new ThorchainSettlementTracker(transport, store, runtime)
    const directory = await mkdtemp(join(tmpdir(), 'arx-thor-completion-'))
    directories.push(directory)
    const statePath = join(directory, 'notifications.json')
    const show = vi.fn()
    const createService = () => new NotificationService({ statePath, presenter: { isSupported: () => true, show } })
    const notifications = createService()
    await tracker.persist(operation)
    await notifications.observeSwapHistory(PROFILE, history)
    const waiting = await tracker.track(operation)
    expect(waiting).toMatchObject({ status: 'settling', destinationTxHash: OUTBOUND_HASH })
    await notifications.observeSwapHistory(PROFILE, history)
    expect(show).not.toHaveBeenCalled()
    bitcoinConfirmed = true
    const restarted = createService()
    const completed = await tracker.track(waiting)
    expect(completed).toMatchObject({ status: 'completed', amountOutActual: amountSats === 5178n ? '0.00005178' : '0.00004999' })
    await restarted.observeSwapHistory(PROFILE, history)
    await restarted.observeSwapHistory(PROFILE, history)
    expect((await restarted.getState()).items).toMatchObject([{ kind: 'swap-confirmed' }])
    expect(show).toHaveBeenCalledOnce()
    if (amountSats < 5000n) {
      expect(completed.statusMessage).toContain('below the reviewed minimum')
      expect((await restarted.getState()).items[0].title).toBe('Swap confirmed below minimum')
    }
    const again = createService()
    await again.observeSwapHistory(PROFILE, history)
    expect(show).toHaveBeenCalledOnce()
    expect(fetch.mock.calls.every(([url]) => !url.includes(`/tx/0x`) && !url.includes(`/details/0x`))).toBe(true)
  })
})

describe('Bitcoin received-amount evidence', () => {
  function payout() {
    const transaction = new BitcoinTransaction()
    transaction.addInput(Buffer.alloc(32, 1), 0)
    transaction.addOutput(bitcoinAddress.toOutputScript(DESTINATION), 4999n)
    return transaction
  }

  it.each(['recipient', 'amount'] as const)('rejects a different payout %s', async difference => {
    const tx = payout()
    const transport = { fetch: vi.fn(async () => new Response(tx.toHex())) } as unknown as NetworkTransport
    await expect(verifyBitcoinPayout(transport, tx.getId(), difference === 'recipient' ? '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa' : DESTINATION, difference === 'amount' ? 5000n : 4999n)).resolves.toBe(false)
  })

  it('rejects unrelated transaction bytes from both explorers', async () => {
    const tx = payout()
    const transport = { fetch: vi.fn(async () => new Response(tx.toHex())) } as unknown as NetworkTransport
    await expect(verifyBitcoinPayout(transport, OUTBOUND_HASH, DESTINATION, 4999n)).rejects.toThrow('payout bytes are unavailable')
    expect(transport.fetch).toHaveBeenCalledTimes(2)
  })

  it('uses the existing Esplora backup when the primary is unavailable', async () => {
    const tx = payout()
    const fetch = vi.fn().mockRejectedValueOnce(new Error('primary unavailable')).mockResolvedValueOnce(new Response(tx.toHex()))
    await expect(verifyBitcoinPayout({ fetch } as unknown as NetworkTransport, tx.getId(), DESTINATION, 4999n)).resolves.toBe(true)
    expect(fetch.mock.calls[1][0]).toBe(`https://mempool.space/api/tx/${tx.getId()}/hex`)
  })
})
