import { createHash } from 'node:crypto'
import { address, networks, payments, Transaction } from 'bitcoinjs-lib'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import { ThorchainBitcoinRouteAdapter } from '../src/main/swap/thorchainBitcoinRouteAdapter'
import { readBitcoinSwapMemo, readBitcoinTransactionStatus } from '../src/main/swap/thorchainSettlementTracker'
import * as bitcoin from '../src/main/wallet/bitcoinTransactions'
import type { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type { SwapHistoryItem, UnifiedCrossChainSwapOperation, WalletPublicProfile } from '../src/shared/wallet'

const profile = { id: '0123456789abcdef01234567' } as WalletPublicProfile
const vault = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
const destination = '0x000000000000000000000000000000000000dEaD'
const memo = `=:BSC.USDT:${destination}:100000000/1/0`

function setup(expired: boolean, visible = false) {
  const transaction = new Transaction()
  transaction.addInput(Buffer.alloc(32, 7), 0)
  transaction.addOutput(address.toOutputScript(vault, networks.bitcoin), 30_000n)
  transaction.addOutput(payments.p2wpkh({ hash: Buffer.alloc(20, 4) }).output!, 60_000n)
  transaction.addOutput(payments.embed({ data: [Buffer.from(memo)] }).output!, 0n)
  const txid = transaction.getId()
  const quoteDeadline = new Date(Date.now() + (expired ? -60_000 : 60_000)).toISOString()
  const intent = {
    sourceAddress: 'fixture-source', destinationOptionId: 'usdt-bsc', destinationAddress: destination,
    inboundAddress: vault, amountSats: '30000', amountOutMinimumThorAtomic: '100000000', memo, quoteDeadline
  }
  let operation: UnifiedCrossChainSwapOperation = {
    version: 2, id: 'source-recovery', profileId: profile.id,
    providerId: 'thorchain', protocol: 'thorchain-swap', status: 'source-signed',
    sourceNetworkId: 'bitcoin-taproot', destinationNetworkId: 'bsc',
    fromAssetOptionId: 'btc-bitcoin', toAssetOptionId: 'usdt-bsc',
    sourceAddress: intent.sourceAddress, refundAddress: intent.sourceAddress, destinationAddress: destination,
    amountIn: '0.0003', amountInAtomic: intent.amountSats, amountOutQuoted: '1.05',
    amountOutMinimum: '1', amountOutMinimumAtomic: '1000000000000000000',
    protocolAmountOutMinimumAtomic: intent.amountOutMinimumThorAtomic, quoteDeadline,
    preparedCommitment: '0x' + createHash('sha256').update(JSON.stringify(intent)).digest('hex'),
    providerQuoteId: 'fixture-quote', authorizationTransactions: [],
    sourceTransaction: { format: 'utxo-hex', txHash: txid, rawTransaction: transaction.toHex(), expiresAt: quoteDeadline },
    recovery: { kind: 'thorchain-inbound', primaryId: txid },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  }
  let history: SwapHistoryItem[] = []
  const store = {
    getState: async () => ({ walletProfile: profile }),
    getCrossChainOperations: async () => [operation],
    upsertCrossChainOperation: async (next: UnifiedCrossChainSwapOperation) => { operation = next },
    getSwapHistory: async () => history,
    appendSwapHistory: async (item: SwapHistoryItem) => { history = [item] }
  } as unknown as PublicStateStore
  const fetch = vi.fn(async (url: string) => {
    // Esplora returns this even for an unknown transaction.
    if (url.endsWith('/status')) return Response.json({ confirmed: false })
    if (!url.endsWith('/tx/' + txid)) throw new Error('Unexpected fixture request')
    return visible
      ? Response.json({ txid, status: { confirmed: false } })
      : new Response('Transaction not found', { status: 404 })
  })
  const transport = { fetch } as unknown as NetworkTransport
  const runtime = {
    inboundAddresses: vi.fn(async () => [[{ chain: 'BTC', address: vault, halted: false }]])
  }
  vi.spyOn(bitcoin, 'isBitcoinRawTransactionKnown').mockResolvedValue(false)
  const relay = vi.spyOn(bitcoin, 'broadcastBitcoinRawTransaction').mockImplementation(async () => {
    visible = true
    return txid
  })
  const adapter = new ThorchainBitcoinRouteAdapter(transport, store, runtime)
  return { adapter, fetch, relay, runtime, transaction, transport, txid, operation: () => operation }
}

afterEach(() => vi.restoreAllMocks())

describe('Bitcoin swap source recovery', () => {
  it('releases a verified absent, expired deposit at the next swap and records its failure in history', async () => {
    const { adapter, operation, relay, runtime } = setup(true)
    await expect(adapter.execute(profile, Buffer.alloc(0), 'missing-quote')).rejects.toThrow('request a fresh quote')
    expect(operation().status).toBe('failed')
    expect(await adapter.getHistory(profile)).toMatchObject([{ status: 'failed' }])
    expect(runtime.inboundAddresses).not.toHaveBeenCalled()
    expect(relay).not.toHaveBeenCalled()
  })

  it('relays the exact reviewed bytes once when the deposit is absent and the quote is live', async () => {
    const { adapter, operation, relay, transaction, transport } = setup(false)
    await adapter.getHistory(profile)
    await adapter.getHistory(profile)
    expect(relay).toHaveBeenCalledExactlyOnceWith(transport, transaction.toHex())
    expect(operation().status).toBe('source-submitted')
  })

  it('keeps a visible Bitcoin deposit pending across quote expiry and blocks a duplicate', async () => {
    const { adapter, operation, relay } = setup(true, true)
    await expect(adapter.execute(profile, Buffer.alloc(0), 'another-quote')).rejects.toThrow('previous Bitcoin')
    expect(operation().status).toBe('source-submitted')
    expect(relay).not.toHaveBeenCalled()
  })

  it('leaves a signed deposit untouched if the source vault has paused before relay', async () => {
    const { adapter, operation, relay, runtime } = setup(false)
    runtime.inboundAddresses.mockResolvedValue([[{ chain: 'BTC', address: vault, halted: true }]])
    await adapter.getHistory(profile)
    expect(operation().status).toBe('source-signed')
    expect(relay).not.toHaveBeenCalled()
  })

  it('rejects a transaction record for a different hash', async () => {
    const { fetch, transport, txid } = setup(true)
    fetch.mockImplementation(async () => Response.json({ txid: 'ab'.repeat(32), status: { confirmed: false } }))
    await expect(readBitcoinTransactionStatus(transport, txid)).rejects.toThrow('unavailable')
  })

  it('reads the unique zero-value memo among payment outputs and rejects an ambiguous memo', () => {
    const { transaction } = setup(true)
    expect(readBitcoinSwapMemo(transaction, 'THORChain')).toBe(memo)
    transaction.addOutput(transaction.outs[2].script, 0n)
    expect(() => readBitcoinSwapMemo(transaction, 'THORChain')).toThrow('unique OP_RETURN')
  })
})
