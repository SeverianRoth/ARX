import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  FetchCancelSignal,
  FetchRequest,
  GetUrlResponse
} from 'ethers'
import { hexlify, Interface, parseEther, Transaction } from 'ethers'
import {
  ComputeBudgetProgram,
  Keypair,
  Message,
  PublicKey,
  Transaction as SolanaTransaction
} from '@solana/web3.js'
import bs58 from 'bs58'
import { describe, expect, it } from 'vitest'

import {
  BLOCKED_CHAIN_ACCOUNT_DERIVER,
  createChainAccountDeriver
} from '../src/main/chains/foundation/adapter'
import { verifySignedPreparedTransaction } from '../src/main/chains/foundation/preparedTransaction'
import { withDirectNetworkBlocked } from '../src/main/chains/foundation/testing/networkLeak'
import { createChainTransport } from '../src/main/chains/foundation/transport'
import type { NetworkTransport } from '../src/main/network/transport'
import {
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import {
  EVM_NETWORK_IDS,
  EVM_NETWORKS
} from '../src/main/wallet/evmNetworks'
import {
  createEvmChainAdapter,
  type EvmWalletConnectTransactionRequest
} from '../src/main/wallet/evmTransactions'
import {
  SOLANA_RPC_URL,
  SOLANA_TOKENS
} from '../src/main/wallet/networkConfig'
import {
  createSolanaChainAdapter
} from '../src/main/wallet/solanaTransactions'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID
} from '../src/main/wallet/solanaTokenInstructions'
import { walletChainAccount } from '../src/main/wallet/chainAdapterSupport'
import { SessionSigningKeyStore } from '../src/main/wallet/signingKeyStore'
import { TransactionService } from '../src/main/wallet/transactions'
import { PortfolioService } from '../src/main/wallet/portfolio'
import { EvmTransactionJournal } from '../src/main/wallet/evmTransactionJournal'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import {
  createCustomEvmNativeAsset,
  CustomAssetInspector
} from '../src/main/wallet/customAssets'
import type {
  CustomAssetDefinition,
  CustomEvmNetworkDefinition
} from '../src/shared/assets'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const NOW = 1_700_000_000_000
const ZERO_32 = `0x${'00'.repeat(32)}`
const ZERO_256 = `0x${'00'.repeat(256)}`
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

interface RpcCall {
  url: string
  method: string
  params: unknown[]
}

type RpcHandler = (
  method: string,
  params: unknown[],
  url: string
) => unknown

class JsonRpcTransport implements NetworkTransport {
  readonly calls: RpcCall[] = []
  readonly #handler: RpcHandler
  readonly #logoResponse?: Response
  fetchCalls = 0
  ethersCalls = 0
  tlsCalls = 0

  constructor(handler: RpcHandler, logoResponse?: Response) {
    this.#handler = handler
    this.#logoResponse = logoResponse
  }

  async fetch(input: string, init?: RequestInit): Promise<Response> {
    this.fetchCalls += 1
    if (
      this.#logoResponse &&
      input.includes('/blockchains/xdai/info/logo.png')
    ) {
      return this.#logoResponse.clone()
    }
    const payload = JSON.parse(String(init?.body ?? '')) as
      | {
          jsonrpc: '2.0'
          id: number | string
          method: string
          params?: unknown[]
        }
      | Array<{
          jsonrpc: '2.0'
          id: number | string
          method: string
          params?: unknown[]
        }>
    const list = Array.isArray(payload) ? payload : [payload]
    const responses = list.map((item) => {
      const params = item.params ?? []
      this.calls.push({ url: input, method: item.method, params })
      try {
        return {
          jsonrpc: '2.0' as const,
          id: item.id,
          result: this.#handler(item.method, params, input)
        }
      } catch (error) {
        return {
          jsonrpc: '2.0' as const,
          id: item.id,
          error: {
            code: -32000,
            message: error instanceof Error ? error.message : 'RPC rejected'
          }
        }
      }
    })
    return Response.json(Array.isArray(payload) ? responses : responses[0])
  }

  async getEthersUrl(
    request: FetchRequest,
    signal?: FetchCancelSignal
  ): Promise<GetUrlResponse> {
    this.ethersCalls += 1
    signal?.checkSignal()
    const payload = JSON.parse(
      request.body ? Buffer.from(request.body).toString('utf8') : ''
    ) as
      | { id: number | string; method: string; params?: unknown[] }
      | Array<{ id: number | string; method: string; params?: unknown[] }>
    const list = Array.isArray(payload) ? payload : [payload]
    const responses = list.map((item) => {
      const params = item.params ?? []
      this.calls.push({ url: request.url, method: item.method, params })
      try {
        return {
          jsonrpc: '2.0',
          id: item.id,
          result: this.#handler(item.method, params, request.url)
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
    this.tlsCalls += 1
    throw new Error('Direct TLS is forbidden in JSON-RPC adapter tests')
  }
}

function evmBlock() {
  return {
    hash: ZERO_32,
    parentHash: ZERO_32,
    number: '0x1',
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

function evmHandler(revert: boolean, transferAccepted = true): RpcHandler {
  return (method, params) => {
    if (method === 'eth_chainId') return '0x38'
    if (method === 'eth_getTransactionCount') return '0x7'
    if (method === 'eth_estimateGas') {
      if (revert) throw new Error('execution reverted: frozen mock contract')
      return '0x11170'
    }
    if (method === 'eth_gasPrice') return '0xb2d05e00'
    if (method === 'eth_maxPriorityFeePerGas') return '0x0'
    if (method === 'eth_getBlockByNumber') return evmBlock()
    if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
    if (method === 'eth_getCode') return '0x'
    if (method === 'eth_call') {
      const data = String((params[0] as { data?: unknown })?.data ?? '')
      return data.startsWith('0xa9059cbb')
        ? `0x${(transferAccepted ? 1n : 0n).toString(16).padStart(64, '0')}`
        : `0x${(5_000_000n).toString(16).padStart(64, '0')}`
    }
    if (method === 'eth_blockNumber') return '0x1'
    throw new Error(`Unexpected EVM method ${method}`)
  }
}

function evmMatrixHandler(chainId: number): RpcHandler {
  return (method, params) => {
    if (method === 'eth_chainId') return `0x${chainId.toString(16)}`
    if (method === 'eth_getTransactionCount') return '0x4'
    if (method === 'eth_estimateGas') return '0x5208'
    if (method === 'eth_gasPrice') return '0xb2d05e00'
    if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00'
    if (method === 'eth_getBlockByNumber') return evmBlock()
    if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
    if (method === 'eth_getCode') return '0x'
    if (method === 'eth_call') {
      const data = String((params[0] as { data?: unknown })?.data ?? '')
      return data.startsWith('0xa9059cbb')
        ? `0x${1n.toString(16).padStart(64, '0')}`
        : `0x${5_000_000n.toString(16).padStart(64, '0')}`
    }
    if (method === 'eth_blockNumber') return '0x1'
    throw new Error(`Unexpected EVM matrix method ${method}`)
  }
}

function ethereumHandler(returnWrongHash = false): RpcHandler {
  return (method, params) => {
    if (method === 'eth_chainId') return '0x1'
    if (method === 'eth_getTransactionCount') return '0x3'
    if (method === 'eth_estimateGas') return '0x5208'
    if (method === 'eth_gasPrice') return '0xb2d05e00'
    if (method === 'eth_maxPriorityFeePerGas') return '0x77359400'
    if (method === 'eth_getBlockByNumber') return evmBlock()
    if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
    if (method === 'eth_getCode') return '0x'
    if (method === 'eth_blockNumber') return '0x1'
    if (method === 'eth_sendRawTransaction') {
      if (returnWrongHash) return `0x${'11'.repeat(32)}`
      const signed = Transaction.from(String(params[0]))
      if (!signed.hash) throw new Error('Signed EVM transaction has no hash')
      return signed.hash
    }
    if (method === 'eth_getTransactionByHash') return null
    throw new Error(`Unexpected Ethereum method ${method}`)
  }
}

function solanaAccountValue(
  owner: PublicKey,
  mint: PublicKey,
  state: 'initialized' | 'frozen',
  options: {
    parsedOwner?: string
    programOwner?: string
  } = {}
) {
  return {
    data: {
      program: 'spl-token',
      parsed: {
        type: 'account',
        info: {
          mint: mint.toBase58(),
          owner: options.parsedOwner ?? owner.toBase58(),
          state,
          tokenAmount: {
            amount: '5000000',
            decimals: 6,
            uiAmount: 5,
            uiAmountString: '5'
          }
        }
      },
      space: 165
    },
    executable: false,
    lamports: 2_039_280,
    owner:
      options.programOwner ??
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    rentEpoch: 1
  }
}

describe('existing adapter deterministic RPC behavior', () => {
  const seed = mnemonicToSeed(STANDARD_MNEMONIC)
  const profile = derivePublicProfile(seed, {
    createdAt: '2026-01-01T00:00:00.000Z'
  })

  it('returns an EVM balance without waiting for transaction history', async () => {
    const transport = new JsonRpcTransport((method) => {
      if (method === 'eth_chainId') return '0x1'
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
      throw new Error(`Unexpected balance-only method ${method}`)
    })
    const portfolio = new PortfolioService(transport)
    await portfolio.initialize()
    try {
      const result = await portfolio.refresh(profile, {
        assetIds: ['eth'],
        networkIds: ['ethereum'],
        includeMarket: false,
        includeHistory: false
      })
      expect(result.networks).toMatchObject([
        {
          assetId: 'eth',
          networkId: 'ethereum',
          balance: '1.0',
          activity: [],
          activityComplete: false
        }
      ])
      expect(transport.calls.map((call) => call.method)).not.toContain(
        'eth_getLogs'
      )
      expect(
        transport.calls.find((call) => call.method === 'eth_getBalance')
          ?.params[1]
      ).toBe('pending')
    } finally {
      portfolio.dispose()
    }
  })

  it('previews ERC-20 bytes with the pending nonce and maps a revert stably', async () => {
    const token = EVM_NETWORKS.bsc.tokens.usdt
    if (!token) throw new Error('BSC USDT test metadata is missing')
    const signingKey = { id: 'test:evm', kind: 'vault-profile' as const }
    const account = walletChainAccount(profile, 'bsc', signingKey)
    const transport = new JsonRpcTransport(evmHandler(false))
    const adapter = createEvmChainAdapter({
      transport: createChainTransport(transport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    const prepared = await adapter.previewSend({
      networkId: 'bsc',
      account,
      assetId: 'usdt',
      to: '0x000000000000000000000000000000000000dEaD',
      amountAtomic: '1500000',
      signingKey
    } as never)
    const unsigned = Transaction.from(hexlify(prepared.signing.payload))
    const transfer = new Interface([
      'function transfer(address,uint256) returns (bool)'
    ])
    expect(unsigned).toMatchObject({
      chainId: 56n,
      nonce: 7,
      type: 0,
      to: token.address,
      gasLimit: 84_000n
    })
    expect(transfer.decodeFunctionData('transfer', unsigned.data)).toEqual([
      '0x000000000000000000000000000000000000dEaD',
      1_500_000n
    ])
    expect(
      transport.calls.find((call) => call.method === 'eth_getTransactionCount')
        ?.params[1]
    ).toBe('pending')
    expect(transport.fetchCalls).toBe(0)
    expect(transport.tlsCalls).toBe(0)
    prepared.signing.payload.fill(0)

    const reverting = new JsonRpcTransport(evmHandler(true))
    const revertingAdapter = createEvmChainAdapter({
      transport: createChainTransport(reverting),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      revertingAdapter.previewSend({
        networkId: 'bsc',
        account,
        assetId: 'usdt',
        to: '0x000000000000000000000000000000000000dEaD',
        amountAtomic: '1',
        signingKey
      } as never)
    ).rejects.toMatchObject({ code: 'broadcast_rejected' })

    const refusing = new JsonRpcTransport(evmHandler(false, false))
    const refusingAdapter = createEvmChainAdapter({
      transport: createChainTransport(refusing),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      refusingAdapter.previewSend({
        networkId: 'bsc',
        account,
        assetId: 'usdt',
        to: '0x000000000000000000000000000000000000dEaD',
        amountAtomic: '1',
        signingKey
      } as never)
    ).rejects.toMatchObject({
      code: 'broadcast_rejected',
      message: expect.stringMatching(/returned false/iu)
    })
  })

  it('reserves the reviewed maximum native fee and preserves full-token Max', async () => {
    const signingKey = { id: 'test:evm-max', kind: 'vault-profile' as const }
    const ethereumAccount = walletChainAccount(
      profile,
      'ethereum',
      signingKey
    )
    const ethereumTransport = new JsonRpcTransport(ethereumHandler())
    const ethereumAdapter = createEvmChainAdapter({
      transport: createChainTransport(ethereumTransport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    const nativePrepared = await ethereumAdapter.previewSend({
      networkId: 'ethereum',
      account: ethereumAccount,
      assetId: 'eth',
      to: '0x000000000000000000000000000000000000dEaD',
      amountAtomic: '0',
      options: { sendMax: true },
      signingKey
    } as never)
    const nativeUnsigned = Transaction.from(
      hexlify(nativePrepared.signing.payload)
    )
    expect(
      BigInt(nativePrepared.intent.amountAtomic) +
        BigInt(nativePrepared.intent.fee!.amountAtomic)
    ).toBe(1_000_000_000_000_000_000n)
    expect(nativeUnsigned.value).toBe(
      BigInt(nativePrepared.intent.amountAtomic)
    )
    expect(nativePrepared.intent.fee?.maximum).toBe(true)
    expect(nativePrepared.intent.warnings.join(' ')).toMatch(
      /reserves the reviewed maximum gas fee/iu
    )
    nativePrepared.signing.payload.fill(0)

    const token = EVM_NETWORKS.bsc.tokens.usdt
    if (!token) throw new Error('BSC USDT test metadata is missing')
    const bscAccount = walletChainAccount(profile, 'bsc', signingKey)
    const bscAdapter = createEvmChainAdapter({
      transport: createChainTransport(new JsonRpcTransport(evmHandler(false))),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    const tokenPrepared = await bscAdapter.previewSend({
      networkId: 'bsc',
      account: bscAccount,
      assetId: 'usdt',
      to: '0x000000000000000000000000000000000000dEaD',
      amountAtomic: '0',
      options: { sendMax: true },
      signingKey
    } as never)
    const tokenUnsigned = Transaction.from(hexlify(tokenPrepared.signing.payload))
    const transfer = new Interface([
      'function transfer(address,uint256) returns (bool)'
    ])
    expect(tokenPrepared.intent.amountAtomic).toBe('5000000')
    expect(transfer.decodeFunctionData('transfer', tokenUnsigned.data)[1]).toBe(
      5_000_000n
    )
    tokenPrepared.signing.payload.fill(0)

    const baseAccount = walletChainAccount(profile, 'base', signingKey)
    const baseAdapter = createEvmChainAdapter({
      transport: createChainTransport(
        new JsonRpcTransport(evmMatrixHandler(EVM_NETWORKS.base.chainId))
      ),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      baseAdapter.previewSend({
        networkId: 'base',
        account: baseAccount,
        assetId: 'eth',
        to: '0x000000000000000000000000000000000000dEaD',
        amountAtomic: '0',
        options: { sendMax: true },
        signingKey
      } as never)
    ).rejects.toMatchObject({ code: 'fee_unavailable' })
  })

  it.each(
    EVM_NETWORK_IDS.filter(
      (networkId) => !['ethereum', 'bsc', 'base'].includes(networkId)
    )
  )(
    'derives, reads, previews, and locally signs the %s mainnet lifecycle',
    async (networkId) => {
      const network = EVM_NETWORKS[networkId]
      const keys = new SessionSigningKeyStore()
      const signingKey = keys.addVault('evm', Buffer.from(seed), 0)
      const account = walletChainAccount(profile, networkId, signingKey)
      const transport = new JsonRpcTransport(evmMatrixHandler(network.chainId))
      const adapter = createEvmChainAdapter({
        transport: createChainTransport(transport),
        deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
        now: () => NOW
      })

      try {
        await expect(
          adapter.validateAddress({
            networkId,
            address: '0x000000000000000000000000000000000000dEaD'
          })
        ).resolves.toMatchObject({
          valid: true,
          normalizedAddress: '0x000000000000000000000000000000000000dEaD'
        })

        await expect(
          adapter.refreshBalances({
            networkId,
            account,
            assets: [network.nativeAssetId]
          })
        ).resolves.toMatchObject({
          balances: [
            {
              assetId: network.nativeAssetId,
              amountAtomic: '1000000000000000000'
            }
          ]
        })

        const prepared = await adapter.previewSend({
          networkId,
          account,
          assetId: network.nativeAssetId,
          to: '0x000000000000000000000000000000000000dEaD',
          amountAtomic: '1',
          signingKey
        } as never)
        const unsigned = Transaction.from(hexlify(prepared.signing.payload))
        expect(unsigned).toMatchObject({
          chainId: BigInt(network.chainId),
          nonce: 4,
          to: '0x000000000000000000000000000000000000dEaD',
          value: 1n
        })
        expect(prepared.intent.fee.assetId).toBe(network.nativeAssetId)
        expect(prepared.chainData.presentation).toMatchObject({
          feeSymbol: network.nativeSymbol,
          feeDecimals: 18
        })

        const signed = await keys.signPrepared(prepared)
        const verified = verifySignedPreparedTransaction(
          prepared,
          signed,
          NOW + 1
        )
        const decoded = Transaction.from(hexlify(verified.signed.encoded))
        expect(decoded.chainId).toBe(BigInt(network.chainId))
        expect(decoded.from).toBe(profile.evmAddress)
        expect(decoded.hash).toBe(verified.signed.transactionId)
        expect(transport.fetchCalls).toBe(0)
        expect(transport.tlsCalls).toBe(0)

        verified.signed.encoded.fill(0)
        prepared.signing.payload.fill(0)

        const transfer = new Interface([
          'function transfer(address,uint256) returns (bool)'
        ])
        for (const [assetId, token] of Object.entries(network.tokens)) {
          if (!token) continue
          await expect(
            adapter.refreshBalances({
              networkId,
              account,
              assets: [assetId]
            })
          ).resolves.toMatchObject({
            balances: [{ assetId, amountAtomic: '5000000' }]
          })

          const tokenPrepared = await adapter.previewSend({
            networkId,
            account,
            assetId,
            to: '0x000000000000000000000000000000000000dEaD',
            amountAtomic: '1',
            signingKey
          } as never)
          const tokenUnsigned = Transaction.from(
            hexlify(tokenPrepared.signing.payload)
          )
          expect(tokenUnsigned.to).toBe(token.address)
          expect(
            transfer.parseTransaction({ data: tokenUnsigned.data })?.args
          ).toEqual([
            '0x000000000000000000000000000000000000dEaD',
            1n
          ])
          expect(tokenPrepared.intent.fee.assetId).toBe(network.nativeAssetId)

          const tokenSigned = await keys.signPrepared(tokenPrepared)
          const tokenVerified = verifySignedPreparedTransaction(
            tokenPrepared,
            tokenSigned,
            NOW + 1
          )
          const tokenDecoded = Transaction.from(
            hexlify(tokenVerified.signed.encoded)
          )
          expect(tokenDecoded.chainId).toBe(BigInt(network.chainId))
          expect(tokenDecoded.from).toBe(profile.evmAddress)
          expect(tokenDecoded.hash).toBe(tokenVerified.signed.transactionId)

          tokenVerified.signed.encoded.fill(0)
          tokenPrepared.signing.payload.fill(0)
        }
      } finally {
        keys.disposeAll()
      }
    }
  )

  it('uses the ordinary EVM signer and exact preview for a profile custom token', async () => {
    const network: CustomEvmNetworkDefinition = {
      id: 'custom-evm-111111111111111111111111',
      name: 'Local Custom EVM',
      rpcUrl: 'https://custom-evm.invalid',
      chainId: 1_337,
      nativeSymbol: 'TETH',
      explorerUrl: 'https://custom-explorer.invalid',
      supportsEip1559: false,
      createdAt: new Date(NOW).toISOString()
    }
    const tokenAddress = '0x2222222222222222222222222222222222222222'
    const asset: CustomAssetDefinition = {
      id: 'custom-222222222222222222222222',
      protocol: 'evm-erc20',
      networkId: network.id,
      networkName: network.name,
      environment: 'custom',
      adapterAssetId: `evm:erc20:${tokenAddress}`,
      name: 'Custom Dollar',
      symbol: 'CUSD',
      decimals: 6,
      accent: '#006efe',
      createdAt: new Date(NOW).toISOString(),
      metadata: { contractAddress: tokenAddress }
    }
    let allowBroadcast = false
    const submittedRaw: string[] = []
    const transport = new JsonRpcTransport((method, params) => {
      if (method === 'eth_chainId') return '0x539'
      if (method === 'eth_getTransactionCount') return '0x2'
      if (method === 'eth_estimateGas') return '0x11170'
      if (method === 'eth_gasPrice') return '0x3b9aca00'
      if (method === 'eth_maxPriorityFeePerGas') return '0x0'
      if (method === 'eth_getBlockByNumber') return evmBlock()
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
      if (method === 'eth_call') {
        const data = String((params[0] as { data?: unknown })?.data ?? '')
        return data.startsWith('0xa9059cbb')
          ? `0x${'1'.padStart(64, '0')}`
          : `0x${(5_000_000n).toString(16).padStart(64, '0')}`
      }
      if (method === 'eth_blockNumber') return '0x1'
      if (method === 'eth_getTransactionReceipt') return null
      if (method === 'eth_sendRawTransaction') {
        if (!allowBroadcast) throw new Error('simulated custom RPC outage')
        const signed = Transaction.from(String(params[0]))
        if (!signed.hash) throw new Error('Signed custom EVM transaction has no hash')
        submittedRaw.push(String(params[0]))
        return signed.hash
      }
      if (method === 'eth_getTransactionByHash') return null
      throw new Error(`Unexpected custom EVM method ${method}`)
    })
    const portfolio = new PortfolioService(transport)
    await portfolio.initialize()
    const snapshot = await portfolio.refreshCustomAsset(
      profile,
      asset,
      network
    )
    expect(snapshot).toMatchObject({
      assetId: asset.id,
      networkId: network.id,
      balance: '5.0',
      feeBalance: { symbol: 'TETH', balance: '1.0' },
      activity: [],
      activityComplete: false
    })
    portfolio.dispose()
    const directory = await mkdtemp(join(tmpdir(), 'arx-custom-evm-journal-'))
    const publicState = new PublicStateStore(join(directory, 'public-state.json'))
    await publicState.setWalletProfile(profile)
    const service = new TransactionService(
      transport,
      () => NOW,
      undefined,
      publicState
    )
    await service.initialize()
    try {
      await expect(
        service.previewCustomAssetSend(
          profile,
          Buffer.from(seed),
          {
            ...asset,
            metadata: {
              contractAddress: '0x3333333333333333333333333333333333333333'
            }
          },
          network,
          {
            assetId: asset.id,
            to: '0x000000000000000000000000000000000000dEaD',
            amount: '1.5'
          }
        )
      ).rejects.toThrow('custom EVM token contract identity is inconsistent')

      const preview = await service.previewCustomAssetSend(
        profile,
        Buffer.from(seed),
        asset,
        network,
        {
          assetId: asset.id,
          to: '0x000000000000000000000000000000000000dEaD',
          amount: '1.5'
        }
      )
      expect(preview).toMatchObject({
        assetId: asset.id,
        networkId: network.id,
        amount: '1.5',
        feeSymbol: 'TETH'
      })
      expect(preview.warnings).toContain(
        `Custom token contract ${tokenAddress} on EVM chain ID 1337. Verify both before signing.`
      )
      await expect(service.confirm(preview.id)).rejects.toMatchObject({
        code: 'broadcast_rejected'
      })
      const [checkpoint] = await publicState.getEvmTransactions(profile.id)
      expect(checkpoint).toMatchObject({
        networkId: network.id,
        assetId: asset.id,
        status: 'signed',
        customNetwork: {
          networkId: network.id,
          name: network.name,
          chainId: network.chainId,
          rpcUrl: network.rpcUrl,
          nativeSymbol: network.nativeSymbol
        },
        customToken: {
          address: tokenAddress,
          symbol: asset.symbol,
          decimals: asset.decimals
        }
      })
      const signed = Transaction.from(checkpoint.rawTransaction)
      expect(signed.gasLimit).toBe(84_000n)
      expect(signed.chainId).toBe(1_337n)
      expect(signed.to).toBe(tokenAddress)
      expect(signed.hash?.toLowerCase()).toBe(checkpoint.txHash)
      await expect(
        new EvmTransactionJournal(
          publicState,
          transport,
          () => NOW
        ).getWalletActivity(profile.id, asset.id, network.id)
      ).resolves.toEqual([
        expect.objectContaining({
          txid: checkpoint.txHash,
          status: 'pending',
          replaceable: false
        })
      ])

      allowBroadcast = true
      await new EvmTransactionJournal(
        publicState,
        transport,
        () => NOW + 1_000
      ).reconcile(profile.id)
      expect(submittedRaw).toEqual([checkpoint.rawTransaction])
      expect((await publicState.getEvmTransactions(profile.id))[0]).toMatchObject({
        txHash: checkpoint.txHash,
        status: 'submitted'
      })
      expect(
        transport.calls.find(
          (call) =>
            call.method === 'eth_sendRawTransaction' &&
            call.params[0] === checkpoint.rawTransaction
        )?.url
      ).toBe(network.rpcUrl)
      expect(
        transport.calls.filter(
          (call) => call.method === 'eth_getTransactionCount'
        )
      ).toHaveLength(3)
    } finally {
      service.dispose()
    }
  })

  it('verifies, refreshes, previews, and journals a standalone custom EVM native coin', async () => {
    const transport = new JsonRpcTransport((method) => {
      if (method === 'eth_chainId') return '0x539'
      if (method === 'eth_getBlockByNumber') return evmBlock()
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
      if (method === 'eth_getTransactionCount') return '0x2'
      if (method === 'eth_estimateGas') return '0x5208'
      if (method === 'eth_gasPrice') return '0x3b9aca00'
      if (method === 'eth_maxPriorityFeePerGas') return '0x0'
      if (method === 'eth_blockNumber') return '0x1'
      if (method === 'eth_getTransactionReceipt') return null
      if (method === 'eth_getTransactionByHash') return null
      if (method === 'eth_sendRawTransaction') {
        throw new Error('simulated custom RPC outage')
      }
      throw new Error(`Unexpected custom EVM method ${method}`)
    })
    const inspector = new CustomAssetInspector(transport)
    const inspected = await inspector.inspectEvmNetwork({
      name: 'Local Custom EVM',
      rpcUrl: 'https://custom-evm.invalid',
      chainId: 1_337,
      nativeSymbol: 'ETH',
      explorerUrl: 'https://custom-explorer.invalid'
    })
    expect(inspected.network).toMatchObject({
      name: 'Local Custom EVM',
      chainId: 1_337,
      nativeSymbol: 'ETH'
    })
    expect(inspected.nativeAsset).toEqual(
      createCustomEvmNativeAsset(inspected.network)
    )

    const portfolio = new PortfolioService(transport)
    await portfolio.initialize()
    await expect(
      portfolio.refreshCustomAsset(
        profile,
        inspected.nativeAsset,
        inspected.network
      )
    ).resolves.toMatchObject({
      assetId: inspected.nativeAsset.id,
      networkId: inspected.network.id,
      balance: '1.0',
      activity: [],
      activityComplete: false
    })
    portfolio.dispose()

    const directory = await mkdtemp(join(tmpdir(), 'arx-custom-evm-native-'))
    const publicState = new PublicStateStore(join(directory, 'public-state.json'))
    await publicState.setWalletProfile(profile)
    const service = new TransactionService(
      transport,
      () => NOW,
      undefined,
      publicState
    )
    await service.initialize()
    try {
      const preview = await service.previewCustomAssetSend(
        profile,
        Buffer.from(seed),
        inspected.nativeAsset,
        inspected.network,
        {
          assetId: inspected.nativeAsset.id,
          to: '0x000000000000000000000000000000000000dEaD',
          amount: '0.1'
        }
      )
      expect(preview).toMatchObject({
        assetId: inspected.nativeAsset.id,
        networkId: inspected.network.id,
        amount: '0.1',
        feeSymbol: 'ETH'
      })
      await expect(service.confirm(preview.id)).rejects.toMatchObject({
        code: 'broadcast_rejected'
      })
      const [checkpoint] = await publicState.getEvmTransactions(profile.id)
      expect(checkpoint).toMatchObject({
        networkId: inspected.network.id,
        assetId: inspected.nativeAsset.id,
        status: 'signed',
        customNetwork: {
          networkId: inspected.network.id,
          chainId: 1_337,
          nativeSymbol: 'ETH'
        }
      })
      expect(checkpoint.customToken).toBeUndefined()
      const signed = Transaction.from(checkpoint.rawTransaction)
      expect(signed.value).toBe(parseEther('0.1'))
      expect(signed.to).toBe('0x000000000000000000000000000000000000dEaD')
      await expect(
        new EvmTransactionJournal(
          publicState,
          transport,
          () => NOW
        ).getWalletActivity(
          profile.id,
          inspected.nativeAsset.id,
          inspected.network.id
        )
      ).resolves.toEqual([
        expect.objectContaining({
          txid: checkpoint.txHash,
          status: 'pending',
          replaceable: false
        })
      ])
    } finally {
      service.dispose()
    }
  })

  it('returns the Gnosis native asset with its logo on initial chain enrollment', async () => {
    const transport = new JsonRpcTransport(
      (method) => {
        if (method === 'eth_chainId') return '0x64'
        if (method === 'eth_getBlockByNumber') return evmBlock()
        throw new Error(`Unexpected Gnosis enrollment method ${method}`)
      },
      new Response(ONE_PIXEL_PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    )
    const inspected = await new CustomAssetInspector(
      transport
    ).inspectEvmNetwork({
      name: 'Gnosis',
      rpcUrl: 'https://rpc.gnosischain.com',
      chainId: 100,
      nativeSymbol: 'xDAI',
      explorerUrl: 'https://gnosisscan.io'
    })

    expect(inspected.nativeAsset).toMatchObject({
      protocol: 'evm-native',
      adapterAssetId: 'evm:native:100',
      symbol: 'xDAI',
      logoDataUrl: `data:image/png;base64,${ONE_PIXEL_PNG.toString('base64')}`
    })
    expect(transport.fetchCalls).toBe(1)
  })

  it('previews, signs, and journals WalletConnect calldata on a saved custom EVM chain', async () => {
    const network = Object.freeze({
      id: 'custom-evm-111111111111111111111111',
      name: 'Gnosis',
      rpcUrl: 'https://rpc.gnosischain.com',
      chainId: 100,
      nativeSymbol: 'xDAI',
      explorerUrl: 'https://gnosisscan.io',
      supportsEip1559: false,
      createdAt: '2026-08-19T00:00:00.000Z'
    }) satisfies CustomEvmNetworkDefinition
    const nativeAsset = createCustomEvmNativeAsset(network)
    const transport = new JsonRpcTransport((method) => {
      if (method === 'eth_chainId') return '0x64'
      if (method === 'eth_getBlockByNumber') return evmBlock()
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000'
      if (method === 'eth_getTransactionCount') return '0x3'
      if (method === 'eth_call') return '0x'
      if (method === 'eth_estimateGas') return '0x15f90'
      if (method === 'eth_gasPrice') return '0x3b9aca00'
      if (method === 'eth_sendRawTransaction') {
        throw new Error('simulated Gnosis RPC outage')
      }
      throw new Error(`Unexpected Gnosis WalletConnect method ${method}`)
    })
    const directory = await mkdtemp(join(tmpdir(), 'arx-wc-custom-evm-'))
    const publicState = new PublicStateStore(join(directory, 'public-state.json'))
    await publicState.setWalletProfile(profile)
    const service = new TransactionService(
      transport,
      () => NOW,
      undefined,
      publicState
    )
    await service.initialize()
    const request: Omit<EvmWalletConnectTransactionRequest, 'signingKey'> = {
      networkId: network.id,
      from: profile.evmAddress,
      transaction: {
        chainId: network.chainId,
        to: '0x2222222222222222222222222222222222222222',
        value: 0n,
        data: '0x1234'
      },
      metadata: { source: 'walletconnect-test' },
      warnings: ['Requested by a WalletConnect dApp on Gnosis.']
    }
    try {
      await expect(
        service.previewWalletConnectTransaction(
          profile,
          Buffer.from(seed),
          request
        )
      ).rejects.toThrow(/definition is unavailable/u)

      const preview = await service.previewWalletConnectTransaction(
        profile,
        Buffer.from(seed),
        request,
        network
      )
      expect(preview).toMatchObject({
        assetId: nativeAsset.id,
        networkId: network.id,
        feeSymbol: 'xDAI'
      })
      await expect(service.confirm(preview.id)).rejects.toMatchObject({
        code: 'broadcast_rejected'
      })

      const [checkpoint] = await publicState.getEvmTransactions(profile.id)
      expect(checkpoint).toMatchObject({
        networkId: network.id,
        assetId: nativeAsset.id,
        status: 'signed',
        customNetwork: {
          networkId: network.id,
          chainId: network.chainId,
          nativeSymbol: 'xDAI'
        }
      })
      const signed = Transaction.from(checkpoint.rawTransaction)
      expect(signed.chainId).toBe(100n)
      expect(signed.data).toBe('0x1234')
      expect(signed.to).toBe(request.transaction.to)
      expect(
        transport.calls.find((call) => call.method === 'eth_call')?.url
      ).toBe(network.rpcUrl)
    } finally {
      service.dispose()
    }
  })

  it(
    'drives the runtime service through exact signing, broadcast, single-use, expiry, and txid checks',
    async () => {
      await withDirectNetworkBlocked(async () => {
        let currentTime = NOW
        const transport = new JsonRpcTransport(ethereumHandler())
        const service = new TransactionService(transport, () => currentTime)
        await service.initialize()
        try {
          const maxPreview = await service.previewSend(
            profile,
            Buffer.from(seed),
            {
              networkId: 'ethereum',
              assetId: 'eth',
              to: '0x000000000000000000000000000000000000dEaD',
              amount: '1',
              sendMax: true
            }
          )
          expect(
            parseEther(maxPreview.amount) + parseEther(maxPreview.feeAmount)
          ).toBe(1_000_000_000_000_000_000n)
          expect(maxPreview.warnings.join(' ')).toMatch(
            /reserves the reviewed maximum gas fee/iu
          )
          service.cancel(maxPreview.id)

          const preview = await service.previewSend(
            profile,
            Buffer.from(seed),
            {
              networkId: 'ethereum',
              assetId: 'eth',
              to: '0x000000000000000000000000000000000000dEaD',
              amount: '0.000001'
            }
          )
          expect(preview).toMatchObject({
            operation: 'send',
            networkId: 'ethereum',
            assetId: 'eth',
            amount: '0.000001'
          })
          const publicPreview = JSON.stringify(preview)
          expect(publicPreview).not.toContain('vault:')
          expect(publicPreview).not.toContain('signing')
          expect(publicPreview).not.toContain(STANDARD_MNEMONIC)

          const result = await service.confirm(preview.id)
          const sent = transport.calls.find(
            (call) => call.method === 'eth_sendRawTransaction'
          )
          const signed = Transaction.from(String(sent?.params[0]))
          expect(result.txid).toBe(signed.hash)
          await expect(service.confirm(preview.id)).rejects.toMatchObject({
            code: 'preview_already_used'
          })

          const expiring = await service.previewSend(
            profile,
            Buffer.from(seed),
            {
              networkId: 'ethereum',
              assetId: 'eth',
              to: '0x2222222222222222222222222222222222222222',
              amount: '0.000001'
            }
          )
          const broadcastsBeforeExpiry = transport.calls.filter(
            (call) => call.method === 'eth_sendRawTransaction'
          ).length
          currentTime += 120_000
          await expect(service.confirm(expiring.id)).rejects.toMatchObject({
            code: 'preview_expired'
          })
          expect(
            transport.calls.filter(
              (call) => call.method === 'eth_sendRawTransaction'
            )
          ).toHaveLength(broadcastsBeforeExpiry)
        } finally {
          service.dispose()
        }

        const mismatchTransport = new JsonRpcTransport(ethereumHandler(true))
        const mismatchService = new TransactionService(
          mismatchTransport,
          () => NOW
        )
        await mismatchService.initialize()
        try {
          const preview = await mismatchService.previewSend(
            profile,
            Buffer.from(seed),
            {
              networkId: 'ethereum',
              assetId: 'eth',
              to: '0x3333333333333333333333333333333333333333',
              amount: '0.000001'
            }
          )
          await expect(
            mismatchService.confirm(preview.id)
          ).rejects.toMatchObject({
            code: 'broadcast_rejected'
          })
        } finally {
          mismatchService.dispose()
        }
      })
    },
    30_000
  )

  it('accounts for ATA rent and priority fees and rejects a frozen source', async () => {
    const token = SOLANA_TOKENS.usdc
    if (!token) throw new Error('Solana USDC test metadata is missing')
    const owner = new PublicKey(profile.solanaAddress)
    const recipient = new PublicKey(
      '11111111111111111111111111111111'
    )
    const mint = new PublicKey(token.mint)
    const sourceAta = getAssociatedTokenAddressSync(mint, owner)
    const destinationAta = getAssociatedTokenAddressSync(mint, recipient)
    const handler = (
      state: 'initialized' | 'frozen',
      invalidAccount: 'none' | 'program' | 'authority' | 'mint' = 'none'
    ): RpcHandler =>
      (method, params) => {
        if (method === 'getBalance') return { context: { slot: 1 }, value: 10_000_000 }
        if (method === 'getAccountInfo') {
          const address = String(params[0])
          if (address === sourceAta.toBase58()) {
            return {
              context: { slot: 1 },
              value: solanaAccountValue(owner, mint, state, {
                ...(invalidAccount === 'program'
                  ? { programOwner: '11111111111111111111111111111111' }
                  : {}),
                ...(invalidAccount === 'authority'
                  ? { parsedOwner: recipient.toBase58() }
                  : {})
              })
            }
          }
          if (address === destinationAta.toBase58()) {
            return { context: { slot: 1 }, value: null }
          }
        }
        if (method === 'getTokenAccountBalance') {
          return {
            context: { slot: 1 },
            value: {
              amount: '5000000',
              decimals: 6,
              uiAmount: 5,
              uiAmountString: '5'
            }
          }
        }
        if (method === 'getMinimumBalanceForRentExemption') return 2_039_280
        if (method === 'getRecentPrioritizationFees') {
          return [
            { slot: 1, prioritizationFee: 1_000 },
            { slot: 2, prioritizationFee: 5_000 },
            { slot: 3, prioritizationFee: 9_000 }
          ]
        }
        if (method === 'getLatestBlockhash') {
          return {
            context: { slot: 1 },
            value: {
              blockhash: '11111111111111111111111111111111',
              lastValidBlockHeight: 100
            }
          }
        }
        if (method === 'getFeeForMessage') {
          return { context: { slot: 1 }, value: 5_500 }
        }
        throw new Error(`Unexpected Solana method ${method}`)
      }
    const signingKey = { id: 'test:solana', kind: 'vault-profile' as const }
    const account = walletChainAccount(profile, 'solana', signingKey)
    const transport = new JsonRpcTransport(handler('initialized'))
    const adapter = createSolanaChainAdapter({
      transport: createChainTransport(transport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    const prepared = await adapter.previewSend({
      networkId: 'solana',
      account,
      assetId: 'usdc',
      to: recipient.toBase58(),
      amountAtomic: '1500000',
      signingKey
    } as never)
    expect(prepared.intent.fee?.amountAtomic).toBe('2044780')
    expect(prepared.intent.warnings.join(' ')).toMatch(/Priority fee: 5000/u)
    expect(prepared.intent.warnings.join(' ')).toMatch(/Compute-unit limit: 300000/u)
    const messagePrograms = Message.from(prepared.signing.payload)
      .programIds()
      .map((program) => program.toBase58())
    expect(messagePrograms).toContain(ComputeBudgetProgram.programId.toBase58())
    expect(messagePrograms).toContain(ASSOCIATED_TOKEN_PROGRAM_ID.toBase58())
    expect(messagePrograms).toContain(TOKEN_PROGRAM_ID.toBase58())
    expect(transport.ethersCalls).toBe(0)
    expect(transport.tlsCalls).toBe(0)
    prepared.signing.payload.fill(0)

    const frozenTransport = new JsonRpcTransport(handler('frozen'))
    const frozenAdapter = createSolanaChainAdapter({
      transport: createChainTransport(frozenTransport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      frozenAdapter.previewSend({
        networkId: 'solana',
        account,
        assetId: 'usdc',
        to: recipient.toBase58(),
        amountAtomic: '1',
        signingKey
      } as never)
    ).rejects.toMatchObject({ code: 'broadcast_rejected' })

    for (const invalidAccount of ['program', 'authority', 'mint'] as const) {
      const invalidTransport = new JsonRpcTransport(
        invalidAccount === 'mint'
          ? (method, params) => {
              const result = handler('initialized')(method, params, '')
              if (
                method === 'getAccountInfo' &&
                String(params[0]) === sourceAta.toBase58() &&
                typeof result === 'object' &&
                result !== null
              ) {
                const response = structuredClone(result) as {
                  value: {
                    data: { parsed: { info: { mint: string } } }
                  }
                }
                response.value.data.parsed.info.mint = recipient.toBase58()
                return response
              }
              return result
            }
          : handler('initialized', invalidAccount)
      )
      const invalidAdapter = createSolanaChainAdapter({
        transport: createChainTransport(invalidTransport),
        deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
        now: () => NOW
      })
      await expect(
        invalidAdapter.previewSend({
          networkId: 'solana',
          account,
          assetId: 'usdc',
          to: recipient.toBase58(),
          amountAtomic: '1',
          signingKey
        } as never)
      ).rejects.toMatchObject({ code: 'verification_failed' })
    }
  })

  it('keeps one lamport exact and maps malformed or insufficient sends stably', async () => {
    const signingKey = { id: 'test:solana', kind: 'vault-profile' as const }
    const account = walletChainAccount(profile, 'solana', signingKey)
    const balanceTransport = new JsonRpcTransport((method) => {
      if (method === 'getBalance') {
        return { context: { slot: 1 }, value: 1 }
      }
      throw new Error(`Unexpected Solana method ${method}`)
    })
    const balanceAdapter = createSolanaChainAdapter({
      transport: createChainTransport(balanceTransport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      balanceAdapter.refreshBalances({
        networkId: 'solana',
        account,
        assets: ['sol']
      })
    ).resolves.toMatchObject({
      balances: [{ assetId: 'sol', amountAtomic: '1' }]
    })

    const unsafeBalanceAdapter = createSolanaChainAdapter({
      transport: createChainTransport(
        new JsonRpcTransport((method) => {
          if (method === 'getBalance') {
            return {
              context: { slot: 1 },
              value: Number.MAX_SAFE_INTEGER + 1
            }
          }
          throw new Error(`Unexpected Solana method ${method}`)
        })
      ),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      unsafeBalanceAdapter.refreshBalances({
        networkId: 'solana',
        account,
        assets: ['sol']
      })
    ).rejects.toThrow(/unsafe lamport balance/u)

    await expect(
      balanceAdapter.previewSend({
        networkId: 'solana',
        account,
        assetId: 'sol',
        to: 'not-a-solana-address',
        amountAtomic: '1',
        signingKey
      } as never)
    ).rejects.toMatchObject({ code: 'invalid_address' })

    const insufficientTransport = new JsonRpcTransport((method) => {
      if (method === 'getBalance') {
        return { context: { slot: 1 }, value: 100 }
      }
      if (method === 'getRecentPrioritizationFees') return []
      if (method === 'getLatestBlockhash') {
        return {
          context: { slot: 1 },
          value: {
            blockhash: '11111111111111111111111111111111',
            lastValidBlockHeight: 100
          }
        }
      }
      if (method === 'getFeeForMessage') {
        return { context: { slot: 1 }, value: 5_000 }
      }
      throw new Error(`Unexpected Solana method ${method}`)
    })
    const insufficientAdapter = createSolanaChainAdapter({
      transport: createChainTransport(insufficientTransport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      insufficientAdapter.previewSend({
        networkId: 'solana',
        account,
        assetId: 'sol',
        to: '11111111111111111111111111111111',
        amountAtomic: '100',
        signingKey
      } as never)
    ).rejects.toMatchObject({ code: 'insufficient_balance' })
  })

  it('rejects an expired Solana blockhash before sendRawTransaction', async () => {
    const keys = new SessionSigningKeyStore()
    const signingKey = keys.addVault('solana', Buffer.from(seed), 0)
    const account = walletChainAccount(profile, 'solana', signingKey)
    const transport = new JsonRpcTransport((method) => {
      if (method === 'getBalance') return { context: { slot: 1 }, value: 10_000_000 }
      if (method === 'getRecentPrioritizationFees') return []
      if (method === 'getLatestBlockhash') {
        return {
          context: { slot: 1 },
          value: {
            blockhash: '11111111111111111111111111111111',
            lastValidBlockHeight: 100
          }
        }
      }
      if (method === 'getFeeForMessage') {
        return { context: { slot: 1 }, value: 5_000 }
      }
      if (method === 'getBlockHeight') return 101
      if (method === 'sendTransaction') {
        throw new Error('Expired transaction must never be sent')
      }
      throw new Error(`Unexpected Solana method ${method}`)
    })
    const adapter = createSolanaChainAdapter({
      transport: createChainTransport(transport),
      deriver: createChainAccountDeriver({
        derivePublicAccount: (request) => keys.derivePublicAccount(request)
      }),
      now: () => NOW
    })
    const prepared = await adapter.previewSend({
      networkId: 'solana',
      account,
      assetId: 'sol',
      to: '11111111111111111111111111111111',
      amountAtomic: '1000000',
      signingKey
    } as never)
    const signed = await keys.signPrepared(prepared)
    const verified = verifySignedPreparedTransaction(
      prepared,
      signed,
      NOW + 1
    )
    await expect(adapter.broadcastPrepared(verified)).rejects.toMatchObject({
      code: 'stale_state'
    })
    expect(
      transport.calls.some((call) => call.method === 'sendTransaction')
    ).toBe(false)
    signed.encoded.fill(0)
    prepared.signing.payload.fill(0)
    keys.disposeAll()
  })

  it('does not report a failed Solana signature status as accepted', async () => {
    const keys = new SessionSigningKeyStore()
    const signingKey = keys.addVault('solana', Buffer.from(seed), 0)
    const account = walletChainAccount(profile, 'solana', signingKey)
    const transport = new JsonRpcTransport((method) => {
      if (method === 'getBalance') {
        return { context: { slot: 1 }, value: 10_000_000 }
      }
      if (method === 'getRecentPrioritizationFees') return []
      if (method === 'getLatestBlockhash') {
        return {
          context: { slot: 1 },
          value: {
            blockhash: '11111111111111111111111111111111',
            lastValidBlockHeight: 100
          }
        }
      }
      if (method === 'getFeeForMessage') {
        return { context: { slot: 1 }, value: 5_000 }
      }
      if (method === 'getBlockHeight') return 99
      if (method === 'sendTransaction') {
        throw new Error('mock node rejected the signed transaction')
      }
      if (method === 'getSignatureStatuses') {
        return {
          context: { slot: 1 },
          value: [
            {
              slot: 1,
              confirmations: 1,
              err: 'BlockhashNotFound',
              confirmationStatus: 'confirmed',
              status: { Err: 'BlockhashNotFound' }
            }
          ]
        }
      }
      throw new Error(`Unexpected Solana method ${method}`)
    })
    const adapter = createSolanaChainAdapter({
      transport: createChainTransport(transport),
      deriver: createChainAccountDeriver({
        derivePublicAccount: (request) => keys.derivePublicAccount(request)
      }),
      now: () => NOW
    })
    const prepared = await adapter.previewSend({
      networkId: 'solana',
      account,
      assetId: 'sol',
      to: '11111111111111111111111111111111',
      amountAtomic: '1000000',
      signingKey
    } as never)
    const signed = await keys.signPrepared(prepared)
    const verified = verifySignedPreparedTransaction(
      prepared,
      signed,
      NOW + 1
    )
    await expect(adapter.broadcastPrepared(verified)).rejects.toMatchObject({
      code: 'broadcast_rejected'
    })
    expect(
      transport.calls.some((call) => call.method === 'getSignatureStatuses')
    ).toBe(true)
    signed.encoded.fill(0)
    prepared.signing.payload.fill(0)
    keys.disposeAll()
  })

  it('uses only Solana mainnet for native SOL preview, signing, and broadcast', async () => {
    const keys = new SessionSigningKeyStore()
    const signingKey = keys.addVault('solana', Buffer.from(seed), 0)
    const account = walletChainAccount(profile, 'solana', signingKey)
    const recipient = Keypair.generate().publicKey.toBase58()
    const transport = new JsonRpcTransport((method, params, url) => {
      if (url.replace(/\/$/u, '') !== SOLANA_RPC_URL) {
        throw new Error(`Unexpected Solana endpoint ${url}`)
      }
      if (method === 'getBalance') {
        return { context: { slot: 1 }, value: 20_000_000 }
      }
      if (method === 'getRecentPrioritizationFees') return []
      if (method === 'getLatestBlockhash') {
        return {
          context: { slot: 1 },
          value: {
            blockhash: '11111111111111111111111111111111',
            lastValidBlockHeight: 100
          }
        }
      }
      if (method === 'getFeeForMessage') {
        return { context: { slot: 1 }, value: 5_000 }
      }
      if (method === 'getBlockHeight') return 99
      if (method === 'sendTransaction') {
        const decoded = SolanaTransaction.from(
          Buffer.from(String(params[0]), 'base64')
        )
        if (!decoded.signature || !decoded.verifySignatures()) {
          throw new Error('Solana broadcast bytes are not signed')
        }
        return bs58.encode(decoded.signature)
      }
      throw new Error(`Unexpected Solana method ${method}`)
    })
    const adapter = createSolanaChainAdapter({
      transport: createChainTransport(transport),
      deriver: createChainAccountDeriver({
        derivePublicAccount: (request) => keys.derivePublicAccount(request)
      }),
      now: () => NOW
    })
    try {
      const prepared = await adapter.previewSend({
        networkId: 'solana',
        account,
        assetId: 'sol',
        to: recipient,
        amountAtomic: '1000000',
        signingKey
      } as never)
      expect(prepared).toMatchObject({
        chainId: 'solana',
        networkId: 'solana',
        intent: {
          from: profile.solanaAddress,
          to: recipient,
          amountAtomic: '1000000',
          fee: { amountAtomic: '5000' }
        }
      })
      const signed = await keys.signPrepared(prepared)
      const verified = verifySignedPreparedTransaction(prepared, signed, NOW + 1)
      await expect(adapter.broadcastPrepared(verified)).resolves.toMatchObject({
        transactionId: signed.transactionId,
        endpointClass: 'broadcast'
      })
      expect(
        transport.calls.every(
          (call) => call.url.replace(/\/$/u, '') === SOLANA_RPC_URL
        )
      ).toBe(true)
      expect(transport.calls.some((call) => call.method === 'sendTransaction')).toBe(
        true
      )
      signed.encoded.fill(0)
      prepared.signing.payload.fill(0)
    } finally {
      keys.disposeAll()
    }
  })

  it('restores confirmed and pending native SOL history from mainnet', async () => {
    const signingKey = { id: 'test:solana', kind: 'vault-profile' as const }
    const account = walletChainAccount(profile, 'solana', signingKey)
    const recipient = Keypair.generate().publicKey.toBase58()
    const confirmedSignature = bs58.encode(Buffer.alloc(64, 1))
    const pendingSignature = bs58.encode(Buffer.alloc(64, 2))
    const transport = new JsonRpcTransport((method, params, url) => {
      if (url.replace(/\/$/u, '') !== SOLANA_RPC_URL) {
        throw new Error(`Unexpected Solana endpoint ${url}`)
      }
      if (method === 'getSignaturesForAddress') {
        return [
          {
            blockTime: NOW / 1_000,
            confirmationStatus: 'confirmed',
            err: null,
            memo: null,
            signature: confirmedSignature,
            slot: 42
          },
          {
            blockTime: null,
            confirmationStatus: 'processed',
            err: null,
            memo: null,
            signature: pendingSignature,
            slot: 43
          }
        ]
      }
      if (method === 'getTransaction') {
        if (String(params[0]) === pendingSignature) return null
        return {
          blockTime: NOW / 1_000,
          meta: {
            err: null,
            fee: 5_000,
            innerInstructions: [],
            logMessages: [],
            postBalances: [8_995_000, 1_000_000, 1],
            postTokenBalances: [],
            preBalances: [10_000_000, 0, 1],
            preTokenBalances: [],
            rewards: [],
            status: { Ok: null }
          },
          slot: 42,
          transaction: {
            message: {
              accountKeys: [
                {
                  pubkey: profile.solanaAddress,
                  signer: true,
                  source: 'transaction',
                  writable: true
                },
                {
                  pubkey: recipient,
                  signer: false,
                  source: 'transaction',
                  writable: true
                },
                {
                  pubkey: '11111111111111111111111111111111',
                  signer: false,
                  source: 'transaction',
                  writable: false
                }
              ],
              instructions: [
                {
                  parsed: {
                    info: {
                      destination: recipient,
                      lamports: 1_000_000,
                      source: profile.solanaAddress
                    },
                    type: 'transfer'
                  },
                  program: 'system',
                  programId: '11111111111111111111111111111111'
                }
              ],
              recentBlockhash: '11111111111111111111111111111111'
            },
            signatures: [confirmedSignature]
          },
          version: 'legacy'
        }
      }
      throw new Error(`Unexpected Solana method ${method}`)
    })
    const adapter = createSolanaChainAdapter({
      transport: createChainTransport(transport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: () => NOW
    })
    await expect(
      adapter.refreshHistory({
        networkId: 'solana',
        account,
        assets: ['sol']
      })
    ).resolves.toMatchObject({
      networkId: 'solana',
      items: [
        {
          transactionId: confirmedSignature,
          status: 'confirmed',
          direction: 'sent',
          assetId: 'sol',
          amountAtomic: '1000000',
          counterparty: recipient
        },
        {
          transactionId: pendingSignature,
          status: 'pending',
          direction: 'self',
          assetId: 'sol',
          amountAtomic: '0'
        }
      ]
    })
    expect(
      transport.calls.every(
        (call) => call.url.replace(/\/$/u, '') === SOLANA_RPC_URL
      )
    ).toBe(true)
  })
})
