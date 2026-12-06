import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { TLSSocket } from 'node:tls'

import {
  hexlify,
  Interface,
  Transaction,
  TypedDataEncoder,
  Wallet,
  type JsonRpcProvider,
  type TransactionReceipt
} from 'ethers'
import type { SessionTypes } from '@walletconnect/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  return {
    handlers,
    handle: vi.fn(
      (channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener)
      }
    )
  }
})

vi.mock('electron', () => ({
  ipcMain: { handle: electronMock.handle }
}))

vi.mock('../src/main/ipcSecurity', () => ({
  assertMainFrameIpcSender: vi.fn()
}))

import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  splitProportionalFeeAtomic
} from '../src/shared/arxFees'
import type { CustomEvmNetworkDefinition } from '../src/shared/assets'
import { ARX_IPC } from '../src/shared/ipc'
import type { ARXProxyStatus } from '../src/shared/proxy'
import type { NetworkFetchInit, NetworkTransport } from '../src/main/network/transport'
import type { ProxyService } from '../src/main/network/proxyService'
import { AnonymousFundingCoordinator } from '../src/main/privacy/anonymousFundingCoordinator'
import {
  AnonymousPrivateOperationCoordinator,
  type AnonymousPrivateProviderAccess
} from '../src/main/privacy/anonymousPrivateOperationCoordinator'
import {
  AnonymousPrivateOperationJournal,
  type AnonymousPrivateOperationRecord
} from '../src/main/privacy/anonymousPrivateOperationJournal'
import { registerAnonymousRailgunIpc } from '../src/main/privacy/anonymousRailgunIpc'
import { AnonymousRailgunService } from '../src/main/privacy/anonymousRailgunService'
import { registerPrivateTransferIpc } from '../src/main/privacy/privateTransferIpc'
import {
  performRailgunNetworkRequest,
  RailgunNetworkPolicy
} from '../src/main/privacy/railgunNetworkPolicy'
import {
  emptyAnonymousRailgunStatus,
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_RPC_URLS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunPreparedPrivateTransaction,
  type RailgunUnshieldEstimate,
  type RailgunWorkerNetworkRequest
} from '../src/main/privacy/railgunProtocol'
import {
  RailgunPublicShieldExecutor,
  RailgunPublicShieldPlanner,
  reviewedShieldFeeLimit,
  type RailgunFundingCheckpointAccess,
  type RailgunPublicShieldPlan,
  type RailgunShieldProviderAccess
} from '../src/main/privacy/railgunPublicShield'
import { RailgunSocksHttpsAgent } from '../src/main/privacy/railgunWakuProxy'
import { RailgunWorkerClient } from '../src/main/privacy/railgunWorkerClient'
import {
  deriveBtcAddressFromXpub,
  deriveEvmPrivateKey,
  derivePublicProfile,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import type { WalletEngine } from '../src/main/wallet/engine'
import type { WalletProfileManager } from '../src/main/wallet/profileManager'
import type {
  DeviceKeyProtector,
  DeviceKeyUnwrapResult
} from '../src/main/wallet/walletVault'
import { installWalletConnectNetworkBoundary } from '../src/main/walletConnect/walletConnectNetwork'
import {
  parseWalletConnectTypedData,
  recoverWalletConnectSessionBinding
} from '../src/main/walletConnect/walletConnectService'
import { WalletConnectSecureStorage } from '../src/main/walletConnect/walletConnectStorage'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const RPC = RAILGUN_ETHEREUM_RPC_URLS[0]
const ARTIFACT = 'https://ipfs-lb.com/ipfs/QmPinned/artifacts/01/test.zkey'
const RECIPIENT = '0x00000000000000000000000000000000000000A1'
const NULLIFIER = `0x${'33'.repeat(32)}`
const HASH_ONE = `0x${'11'.repeat(32)}`
const ERC20 = new Interface([
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
  'event Transfer(address indexed from,address indexed to,uint256 value)'
])
const RAILGUN_UNSHIELD = new Interface([
  'event Unshield(address to, tuple(uint8 tokenType, address tokenAddress, uint256 tokenSubID) token, uint256 amount, uint256 fee)'
])
const WETH_WITHDRAWAL = new Interface([
  'event Withdrawal(address indexed src, uint256 wad)'
])

const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((dir) =>
      rm(dir, { recursive: true, force: true })
    )
  )
})

function shieldMetadata(amountAtomic: string) {
  const amount = BigInt(amountAtomic)
  const { feeAmount, netAmount } = splitProportionalFeeAtomic(
    amount,
    ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
  )
  const protocolDeduction = (value: bigint) => (value * 25n) / 10_000n
  return {
    treasuryRailgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
    userAmountAtomic: netAmount.toString(),
    treasuryAmountAtomic: feeAmount.toString(),
    userProtocolDeductionAtomic: protocolDeduction(netAmount).toString(),
    treasuryProtocolDeductionAtomic: protocolDeduction(feeAmount).toString()
  }
}

function makeTransport(fetchImpl: NetworkTransport['fetch']): NetworkTransport {
  return {
    fetch: fetchImpl,
    getEthersUrl: async () => {
      throw new Error('Unexpected Ethers call')
    },
    connectTls: async () => {
      throw new Error('Unexpected TLS call')
    }
  }
}

describe('RAILGUN network policy & worker resilience audit fixes', () => {
  it('passes maxResponseBytes (96 MiB standard / 512 MiB artifact) and timeoutMs to ProxyService.fetch', async () => {
    const calls: Array<{ url: string; init?: NetworkFetchInit }> = []
    const fetchMock = vi.fn(async (url: string, init?: NetworkFetchInit) => {
      calls.push({ url, init })
      return new Response('{"jsonrpc":"2.0","result":"0x1"}', {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })
    const policy = new RailgunNetworkPolicy([RPC])

    const rpcReq: RailgunWorkerNetworkRequest = {
      type: 'network-request',
      id: 1,
      url: RPC,
      method: 'POST',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode('{}').buffer,
      timeoutMs: 45_000
    }
    await performRailgunNetworkRequest(makeTransport(fetchMock), policy, rpcReq)
    expect(calls[0]?.init?.maxResponseBytes).toBe(96 * 1024 * 1024)
    expect(calls[0]?.init?.timeoutMs).toBe(45_000)

    const artifactReq: RailgunWorkerNetworkRequest = {
      type: 'network-request',
      id: 2,
      url: ARTIFACT,
      method: 'GET',
      headers: [],
      timeoutMs: 90_000
    }
    await performRailgunNetworkRequest(
      makeTransport(fetchMock),
      policy,
      artifactReq
    )
    expect(calls[1]?.init?.maxResponseBytes).toBe(512 * 1024 * 1024)
    expect(calls[1]?.init?.timeoutMs).toBe(120_000)
  })

  it('does not kill an active worker when a queued read-only command times out, and forwards network-abort', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-railgun-worker-audit-'))
    tempDirectories.push(dir)
    const workerScript = join(dir, 'stub-worker.cjs')
    await writeFile(
      workerScript,
      `
const { parentPort } = require('node:worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type !== 'command') return
  if (msg.method === 'prepare-private-swap') {
    setTimeout(() => {
      parentPort.postMessage({ type: 'response', id: msg.id, result: { ok: 'proof-complete' } })
    }, 250)
    return
  }
  if (msg.method === 'get-status') {
    parentPort.postMessage({ type: 'response', id: msg.id, result: { phase: 'ready' } })
    return
  }
  if (msg.method === 'get-history') {
    // Emit a network request and immediately abort it to verify upstream cancellation
    parentPort.postMessage({
      type: 'network-request',
      id: 99,
      url: ${JSON.stringify(ARTIFACT)},
      method: 'GET',
      headers: [],
      timeoutMs: 90000
    })
    setTimeout(() => {
      parentPort.postMessage({ type: 'network-abort', id: 99 })
      parentPort.postMessage({ type: 'response', id: msg.id, result: [] })
    }, 30)
    return
  }
  if (msg.method === 'stop') {
    parentPort.postMessage({ type: 'response', id: msg.id, result: undefined })
  }
})
`,
      'utf8'
    )

    let abortedUpstream = false
    const fetchMock = vi.fn(
      (_url: string, init?: NetworkFetchInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedUpstream = true
              reject(new Error('aborted upstream'))
            },
            { once: true }
          )
        })
    )

    const client = new RailgunWorkerClient({
      transport: makeTransport(fetchMock),
      rpcUrls: [RPC],
      workerEntryPath: workerScript,
      onStatus: () => undefined,
      commandTimeoutMs: 60,
      disposeGraceMs: 100
    })

    try {
      const proofPromise = client.preparePrivateSwap({} as never)
      // Give proof command a tick to be active, then queue read-only getStatus
      const statusPromise = client.getStatus()

      await expect(statusPromise).rejects.toThrow(/get-status timed out/u)
      // Worker must STILL be usable and active proof must STILL complete!
      expect(client.isUsable).toBe(true)
      await expect(proofPromise).resolves.toEqual({ ok: 'proof-complete' })
      expect(client.isUsable).toBe(true)

      // Subsequent commands continue working AND network-abort cancels upstream fetch
      await expect(client.getPrivateHistory()).resolves.toEqual([])
      await vi.waitFor(() => expect(abortedUpstream).toBe(true))
    } finally {
      await client.dispose()
    }
  })

  it('bounds RailgunWorkerClient.dispose() to a short grace window behind a stuck worker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-railgun-dispose-'))
    tempDirectories.push(dir)
    const workerScript = join(dir, 'stuck-worker.cjs')
    await writeFile(
      workerScript,
      `
const { parentPort } = require('node:worker_threads')
parentPort.on('message', () => {
  // Simulate a worker stuck in synchronous proof work that never responds to stop
})
`,
      'utf8'
    )
    const client = new RailgunWorkerClient({
      transport: makeTransport(vi.fn()),
      rpcUrls: [RPC],
      workerEntryPath: workerScript,
      onStatus: () => undefined,
      disposeGraceMs: 120
    })
    const started = Date.now()
    await client.dispose()
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(2_000)
    expect(client.isUsable).toBe(false)
  })

  it('fails closed on Waku TLS handshake timeout and early socket close', async () => {
    const proxy = { protocol: 'socks5' as const, host: '127.0.0.1', port: 9050 }

    const hangingSocket = new PassThrough() as unknown as TLSSocket
    const timeoutAgent = new RailgunSocksHttpsAgent(
      proxy,
      { createConnection: async () => ({ socket: new PassThrough() }) },
      () => hangingSocket,
      40
    )
    await expect(
      new Promise((resolve, reject) => {
        timeoutAgent.createConnection(
          {
            hostname: 'relay-a.rootedinprivacy.com',
            servername: 'relay-a.rootedinprivacy.com',
            port: 8000
          },
          (error, socket) => (error ? reject(error) : resolve(socket))
        )
      })
    ).rejects.toThrow(/TLS handshake timed out/u)
    expect(hangingSocket.destroyed).toBe(true)
    timeoutAgent.destroy()

    const closingSocket = new PassThrough() as unknown as TLSSocket
    const closeAgent = new RailgunSocksHttpsAgent(
      proxy,
      { createConnection: async () => ({ socket: new PassThrough() }) },
      () => {
        queueMicrotask(() => closingSocket.emit('close'))
        return closingSocket
      },
      5_000
    )
    await expect(
      new Promise((resolve, reject) => {
        closeAgent.createConnection(
          {
            hostname: 'relay-a.rootedinprivacy.com',
            servername: 'relay-a.rootedinprivacy.com',
            port: 8000
          },
          (error, socket) => (error ? reject(error) : resolve(socket))
        )
      })
    ).rejects.toThrow(/closed before handshake completed/u)
    closeAgent.destroy()
  })
})

describe('RAILGUN shield, journal, coordinator & IPC audit fixes', () => {
  it('skips live approval estimateGas when resetRequired is true and allows 25% execution fee headroom', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const privateKey = deriveEvmPrivateKey(seed)
    const owner = new Wallet(hexlify(privateKey)).address
    privateKey.fill(0)

    const engine = {
      getSessionSeed: () => Buffer.from(seed),
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'audit-shield-profile', evmAddress: owner }
      })),
      runEthereumExclusive: async <T>(
        op: (profile: { id: string; evmAddress: string }) => Promise<T>
      ) => op({ id: 'audit-shield-profile', evmAddress: owner })
    } as unknown as WalletEngine

    const anonymous = {
      getShieldSignatureMessage: vi.fn(async () => 'RAILGUN_SHIELD'),
      validatePreparedShield: vi.fn(async () => undefined),
      prepareShield: vi.fn(async ({ amountAtomic }) => ({
        transaction: {
          to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          data: `0x12345678${'00'.repeat(32)}`,
          value: '0',
          chainId: 1
        },
        gasEstimate: '0',
        gasEstimateSource: 'deferred-pre-execution' as const,
        recipientRailgunAddress: '0zk-audit',
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amountAtomic,
        ...shieldMetadata(amountAtomic)
      }))
    } as unknown as AnonymousRailgunService

    const estimateGasCalls: Array<{ amount?: bigint }> = []
    const provider = {
      call: vi.fn(async (req: { data: string }) => {
        const selector = req.data.slice(0, 10)
        if (selector === ERC20.getFunction('balanceOf')!.selector) {
          return ERC20.encodeFunctionResult('balanceOf', [12_000_000n])
        }
        if (selector === ERC20.getFunction('allowance')!.selector) {
          return ERC20.encodeFunctionResult('allowance', [500n])
        }
        if (selector === ERC20.getFunction('approve')!.selector) {
          throw new Error('USDT non-zero allowance requires reset to 0')
        }
        throw new Error('Unexpected call')
      }),
      getFeeData: vi.fn(async () => ({
        gasPrice: 18n,
        maxFeePerGas: 20n,
        maxPriorityFeePerGas: 2n
      })),
      getBalance: vi.fn(async () => 0n),
      estimateGas: vi.fn(async (req: { data: string }) => {
        const selector = req.data.slice(0, 10)
        if (selector === ERC20.getFunction('approve')!.selector) {
          const amount = BigInt(ERC20.decodeFunctionData('approve', req.data)[1])
          estimateGasCalls.push({ amount })
          if (amount > 0n) {
            throw new Error('USDT revert: cannot estimate non-zero approve before reset')
          }
          return 45_000n
        }
        return 60_000n
      })
    }

    const planner = new RailgunPublicShieldPlanner({
      sourceEngine: engine,
      anonymousService: anonymous,
      providers: {
        run: async <T>(op: (p: JsonRpcProvider) => Promise<T>) =>
          op(provider as unknown as JsonRpcProvider)
      }
    })

    try {
      const plan = await planner.prepare('10000000')
      expect(plan.resetRequired).toBe(true)
      expect(plan.approvalRequired).toBe(true)
      expect(plan.approvalGasLimit).toBe('62500')
      // Only approve(0) was live-estimated; approve(amount) was skipped!
      expect(estimateGasCalls).toEqual([{ amount: 0n }])

      // Verify 25% execution fee headroom allows 20 -> 25 and 2 -> 3, but rejects 26
      expect(reviewedShieldFeeLimit(20n)).toBe(25n)
      expect(reviewedShieldFeeLimit(2n)).toBe(3n)

      let liveMaxFee = 25n
      let livePriorityFee = 3n
      const receipts = new Map<string, unknown>()
      const execProvider = {
        call: vi.fn(async (req: { data: string }) => {
          const selector = req.data.slice(0, 10)
          if (selector === ERC20.getFunction('balanceOf')!.selector) {
            return ERC20.encodeFunctionResult('balanceOf', [12_000_000n])
          }
          if (selector === ERC20.getFunction('allowance')!.selector) {
            return ERC20.encodeFunctionResult('allowance', [10_000_000n])
          }
          throw new Error('Unexpected call')
        }),
        getTransactionCount: vi.fn(async () => 0),
        estimateGas: vi.fn(async () => 80_000n),
        getFeeData: vi.fn(async () => ({
          gasPrice: liveMaxFee,
          maxFeePerGas: liveMaxFee,
          maxPriorityFeePerGas: livePriorityFee
        })),
        getTransactionReceipt: vi.fn(async (hash: string) => receipts.get(hash)),
        broadcastTransaction: vi.fn(async (raw: string) => {
          const tx = Transaction.from(raw)
          receipts.set(tx.hash!, { status: 1, blockNumber: 25_000_000, fee: 1n })
          return { hash: tx.hash }
        }),
        getTransaction: vi.fn(async () => undefined),
        waitForTransaction: vi.fn(async (hash: string) => receipts.get(hash))
      }
      let savedCheckpoint:
        | {
            readonly version: 1
            readonly operationId: string
            readonly kind: 'wrap' | 'approval-reset' | 'approval' | 'shield'
            readonly rawTransaction: string
            readonly transactionHash: string
            readonly nonce: number
            readonly status: 'signed' | 'submitted' | 'confirmed' | 'failed'
            readonly signedAt: string
            readonly updatedAt: string
          }
        | undefined
      const emptyCheckpoints: RailgunFundingCheckpointAccess = {
        get: vi.fn(async () => undefined),
        saveSigned: vi.fn(async (kind, raw) => {
          savedCheckpoint = {
            version: 1 as const,
            operationId: 'op-1',
            kind,
            rawTransaction: raw,
            transactionHash: Transaction.from(raw).hash!,
            nonce: 0,
            status: 'signed' as const,
            signedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
          return savedCheckpoint
        }),
        markSubmitted: vi.fn(async (kind) => ({
          ...savedCheckpoint!,
          kind,
          status: 'submitted' as const
        })),
        markConfirmed: vi.fn(async () => ({}) as never),
        markFailed: vi.fn(async () => ({}) as never)
      }
      const executor = new RailgunPublicShieldExecutor({
        sourceEngine: engine,
        anonymousService: anonymous,
        providers: {
          run: async <T>(op: (p: JsonRpcProvider) => Promise<T>) =>
            op(execProvider as unknown as JsonRpcProvider)
        }
      })
      const directPlan: RailgunPublicShieldPlan = {
        ...plan,
        approvalRequired: false,
        resetRequired: false,
        currentAllowanceAtomic: '10000000',
        shieldGasLimit: '120000'
      }
      await expect(
        executor.execute({
          plan: directPlan,
          checkpoints: emptyCheckpoints,
          onProgress: vi.fn()
        })
      ).resolves.toMatchObject({ shieldHash: expect.stringMatching(/^0x/u) })

      // Exceeding 25% headroom still fails closed
      liveMaxFee = 26n
      await expect(
        executor.execute({
          plan: directPlan,
          checkpoints: emptyCheckpoints,
          onProgress: vi.fn()
        })
      ).rejects.toThrow(/fees exceed the reviewed limit/u)
    } finally {
      seed.fill(0)
    }
  })

  it('accepts confirmed USDT unshields with WETH broadcaster fees in AnonymousPrivateOperationJournal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-usdt-weth-fee-journal-'))
    tempDirectories.push(dir)
    const entropy = Buffer.alloc(32, 9)
    const journal = new AnonymousPrivateOperationJournal(dir, 'anonymous:audit')
    const opId = 'usdt-unshield-weth-fee-0001'
    const now = new Date().toISOString()
    const broadcaster = {
      railgunAddress: `0zk${'q'.repeat(100)}`,
      tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
      feePerUnitGas: '1100000000000000000',
      expiration: Date.now() + 180_000,
      feesId: 'fee-weth',
      relayAdapt: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      reliability: 1,
      availableWallets: 2,
      useRelayAdapt: false
    }
    const record: AnonymousPrivateOperationRecord = {
      version: 1,
      operation: {
        version: 1,
        id: opId,
        kind: 'usdt',
        stage: 'reviewed',
        preview: {
          version: 1,
          id: opId,
          kind: 'usdt',
          inputAsset: '0zk-usdt',
          outputAsset: 'usdt',
          inputAmountAtomic: '1002507',
          outputAmountAtomic: '1000000',
          minimumOutputAtomic: '1000000',
          protocolFeeAtomic: '2507',
          protocolFees: [
            {
              asset: 'usdt',
              amountAtomic: '2507',
              label: 'RAILGUN unshield deduction'
            }
          ],
          broadcasterFeeAsset: 'weth',
          broadcasterFeeUsdtAtomic: '500000000000000',
          gasEstimate: '500000',
          gasPrice: '1000000000',
          recipientAddress: RECIPIENT,
          routeLabel: 'RAILGUN USDT unshield',
          routeHops: ['0zk USDT → public USDT'],
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
          userAuthorizationRequired: true,
          automaticFundingStage: false
        },
        createdAt: now,
        updatedAt: now
      },
      baselineUsdtSpendableAtomic: '10000000',
      baselineWethSpendableAtomic: '5000000000000000',
      baselineUsdtTotalAtomic: '10000000',
      baselineWethTotalAtomic: '5000000000000000',
      unshield: {
        estimate: {
          operationId: opId,
          kind: 'usdt',
          tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
          recipientAddress: RECIPIENT,
          targetNetOutputAtomic: '1000000',
          grossPrivateDebitAtomic: '1002507',
          protocolFeeAtomic: '2507',
          netPublicOutputAtomic: '1000000',
          gasEstimate: '500000',
          gasPrice: '1000000000',
          broadcasterFeeUsdtAtomic: '500000000000000',
          overallBatchMinGasPrice: '1000000000',
          broadcaster,
          selectedNotes: [{ nullifier: NULLIFIER, eligibilityBlock: 21_999_000 }]
        }
      }
    }

    await journal.create(entropy, record)
    await journal.transition(entropy, opId, 'authorized')
    await journal.transition(entropy, opId, 'proof-generating')
    await journal.savePrepared(entropy, opId, {
      version: 1,
      operationId: opId,
      operationKind: 'usdt',
      useRelayAdapt: false,
      transaction: {
        to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        data: '0x0102',
        value: '0',
        chainId: 1
      },
      nullifiers: [NULLIFIER],
      preTransactionPois: { ok: true },
      overallBatchMinGasPrice: '1000000000',
      broadcaster,
      generatedAt: now
    })
    await journal.transition(entropy, opId, 'broadcasting')
    await journal.transition(entropy, opId, 'confirming', {
      publicTransactionHash: HASH_ONE,
      submittedAt: now
    })

    // Missing settledPrivateWethDebitAtomic must still fail closed
    await expect(
      journal.transition(entropy, opId, 'confirmed', {
        confirmedAt: now,
        blockNumber: 22_000_000,
        networkFeeWei: '1000',
        settledOutputAtomic: '1000000',
        settledPrivateUsdtDebitAtomic: '1002507',
        settledPrivateUsdtRemainderAtomic: '8997493',
        settledPrivateWethRemainderAtomic: '4500000000000000'
      })
    ).rejects.toThrow(/settlement evidence is incomplete/u)

    // With settledPrivateWethDebitAtomic it must succeed
    const confirmed = await journal.transition(entropy, opId, 'confirmed', {
      confirmedAt: now,
      blockNumber: 22_000_000,
      networkFeeWei: '1000',
      settledOutputAtomic: '1000000',
      settledPrivateUsdtDebitAtomic: '1002507',
      settledPrivateWethDebitAtomic: '500000000000000',
      settledPrivateUsdtRemainderAtomic: '8997493',
      settledPrivateWethRemainderAtomic: '4500000000000000'
    })
    expect(confirmed.operation.stage).toBe('confirmed')
    expect(confirmed.operation.settledPrivateWethDebitAtomic).toBe('500000000000000')
  })

  it('verifies native ETH output from RAILGUN Unshield logs without archive getBalance and tolerates unrelated incoming private deposits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-native-log-verify-'))
    tempDirectories.push(dir)
    const entropy = Buffer.alloc(32, 55)
    const profileId = 'audit-native-profile'
    let settled = false

    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: profileId, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => profileId,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine

    const unshieldLog = RAILGUN_UNSHIELD.encodeEventLog(
      RAILGUN_UNSHIELD.getEvent('Unshield')!,
      [
        RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
        [0n, RAILGUN_ETHEREUM_WETH_ADDRESS, 0n],
        1_000_000_000_000_000n,
        2_506_265_664_161n
      ]
    )
    const withdrawalLog = WETH_WITHDRAWAL.encodeEventLog(
      WETH_WITHDRAWAL.getEvent('Withdrawal')!,
      [RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS, 1_000_000_000_000_000n]
    )
    const receipt = {
      hash: HASH_ONE,
      status: 1,
      blockNumber: 22_000_000,
      gasUsed: 500_000n,
      gasPrice: 1_000_000_000n,
      logs: [
        {
          address: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          topics: unshieldLog.topics,
          data: unshieldLog.data
        },
        {
          address: RAILGUN_ETHEREUM_WETH_ADDRESS,
          topics: withdrawalLog.topics,
          data: withdrawalLog.data
        }
      ]
    } as unknown as TransactionReceipt

    const getBalance = vi.fn(async () => {
      throw new Error('missing trie node (pruned RPC)')
    })
    const provider = {
      getTransactionReceipt: vi.fn(async () => receipt),
      getBlockNumber: vi.fn(async () => 22_000_002),
      getBalance
    } as unknown as JsonRpcProvider

    const makeEstimate = (operationId: string): RailgunUnshieldEstimate => ({
      operationId,
      kind: 'weth-to-native-eth',
      tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
      recipientAddress: RECIPIENT,
      targetNetOutputAtomic: '1000000000000000',
      grossPrivateDebitAtomic: '1002506265664161',
      protocolFeeAtomic: '2506265664161',
      netPublicOutputAtomic: '1000000000000000',
      gasEstimate: '600000',
      gasPrice: '1000000000',
      broadcasterFeeUsdtAtomic: '10000',
      overallBatchMinGasPrice: '1000000000',
      broadcaster: {
        railgunAddress: `0zk${'q'.repeat(100)}`,
        tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
        feePerUnitGas: '1100000000000000000',
        expiration: Date.now() + 180_000,
        feesId: 'fee-weth',
        relayAdapt: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
        reliability: 1,
        availableWallets: 2,
        useRelayAdapt: true
      },
      selectedNotes: [{ nullifier: NULLIFIER, eligibilityBlock: 21_999_000 }]
    })

    // Simulate an unrelated incoming 0zk-USDT deposit arriving during settlement!
    const currentStatus = () => ({
      balances: {
        spendable: settled ? '10500000' : '10000000',
        shieldPending: '0',
        shieldBlocked: '0',
        proofSubmitted: '0',
        missingInternalPoi: '0',
        missingExternalPoi: '0'
      },
      wethBalances: {
        spendable: settled ? '3997493734325839' : '5000000000000000',
        shieldPending: '0',
        shieldBlocked: '0',
        proofSubmitted: '0',
        missingInternalPoi: '0',
        missingExternalPoi: '0'
      }
    })
    const service = {
      getStatus: vi.fn(async () => currentStatus()),
      refreshBalances: vi.fn(async () => currentStatus()),
      getPrivateHistory: vi.fn(async () =>
        settled
          ? [
              {
                id: HASH_ONE,
                txid: HASH_ONE,
                category: 'unshield' as const,
                blockNumber: 22_000_000,
                received: [],
                sent: [],
                unshielded: [
                  {
                    asset: '0zk-weth' as const,
                    amountAtomic: '1000000000000000',
                    hasValidPoi: true
                  }
                ],
                change: []
              }
            ]
          : []
      ),
      estimateUnshield: vi.fn(async (req: { operationId: string }) =>
        makeEstimate(req.operationId)
      ),
      scanWithdrawalActivity: vi.fn(async () => ({
        version: 1 as const,
        asset: '0zk-weth' as const,
        eligibilityBlock: 21_999_000,
        scannedFromBlock: 21_999_001,
        scannedToBlock: 21_999_988,
        confirmationDepth: 12,
        generatedAt: new Date().toISOString(),
        cards: [0, 1, 2].map(() => ({
          asset: '0zk-weth' as const,
          denomination: '0.1' as const,
          netOutputAtomic: '100000000000000000',
          similarityBandAtomic: '300000',
          comparableConfirmedCount: 0,
          tone: 'red' as const,
          label: 'Unsafe' as const,
          matchingTransactionHashes: []
        }))
      })),
      prepareUnshield: vi.fn(
        async (req: {
          operationId: string
          estimate: RailgunUnshieldEstimate
        }): Promise<RailgunPreparedPrivateTransaction> => ({
          version: 1,
          operationId: req.operationId,
          operationKind: 'weth-to-native-eth',
          useRelayAdapt: true,
          transaction: {
            to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
            data: '0x0102',
            value: '0',
            chainId: 1
          },
          nullifiers: [NULLIFIER],
          preTransactionPois: { ok: true },
          overallBatchMinGasPrice: '1000000000',
          broadcaster: req.estimate.broadcaster,
          generatedAt: new Date().toISOString()
        })
      ),
      broadcastPrivateTransaction: vi.fn(async () => {
        settled = true
        return {
          operationId: 'op',
          transactionHash: HASH_ONE,
          submittedAt: new Date().toISOString()
        }
      }),
      validateRelayAdaptReceipt: vi.fn(async () => ({ succeeded: true }))
    } as unknown as AnonymousRailgunService

    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: dir,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote: vi.fn()
      },
      providerAccess: {
        run: (op) => op(provider)
      } satisfies AnonymousPrivateProviderAccess
    })

    try {
      const preview = await coordinator.previewUnshield({
        kind: 'weth-to-native-eth',
        netOutput: '0.001'
      })
      await coordinator.authorize(preview.id)
      await coordinator.waitForRun(preview.id)

      expect(getBalance).not.toHaveBeenCalled()
      await expect(coordinator.listOperations()).resolves.toEqual([
        expect.objectContaining({
          id: preview.id,
          stage: 'confirmed',
          settledOutputAtomic: '1000000000000000',
          settledPrivateUsdtRemainderAtomic: '10500000'
        })
      ])
    } finally {
      await coordinator.dispose()
      entropy.fill(0)
    }
  })

  it('aborts before broadcasting if coordinator is disposed during proof generation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-abort-before-broadcast-'))
    tempDirectories.push(dir)
    const entropy = Buffer.alloc(32, 77)
    const profileId = 'audit-abort-profile'
    let releaseProof!: () => void
    const proofStarted = new Promise<void>((resolve) => {
      releaseProof = resolve
    })
    let finishProof!: (value: RailgunPreparedPrivateTransaction) => void
    const proofDeferred = new Promise<RailgunPreparedPrivateTransaction>(
      (resolve) => {
        finishProof = resolve
      }
    )

    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: profileId, evmAddress: RECIPIENT }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => profileId,
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine

    const broadcastPrivateTransaction = vi.fn()
    const broadcaster = {
      railgunAddress: `0zk${'q'.repeat(100)}`,
      tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
      feePerUnitGas: '1000000000000',
      expiration: Date.now() + 180_000,
      feesId: 'fee-usdt',
      relayAdapt: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      reliability: 1,
      availableWallets: 2,
      useRelayAdapt: false
    }
    const statusValue = {
      balances: {
        spendable: '10000000',
        shieldPending: '0',
        shieldBlocked: '0',
        proofSubmitted: '0',
        missingInternalPoi: '0',
        missingExternalPoi: '0'
      },
      wethBalances: {
        spendable: '0',
        shieldPending: '0',
        shieldBlocked: '0',
        proofSubmitted: '0',
        missingInternalPoi: '0',
        missingExternalPoi: '0'
      }
    }
    const service = {
      getStatus: vi.fn(async () => statusValue),
      refreshBalances: vi.fn(async () => statusValue),
      estimateUnshield: vi.fn(
        async (req: { operationId: string }): Promise<RailgunUnshieldEstimate> => ({
          operationId: req.operationId,
          kind: 'usdt',
          tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
          recipientAddress: RECIPIENT,
          targetNetOutputAtomic: '1000000',
          grossPrivateDebitAtomic: '1002507',
          protocolFeeAtomic: '2507',
          netPublicOutputAtomic: '1000000',
          gasEstimate: '500000',
          gasPrice: '1000000000',
          broadcasterFeeUsdtAtomic: '10000',
          overallBatchMinGasPrice: '1000000000',
          broadcaster,
          selectedNotes: [{ nullifier: NULLIFIER, eligibilityBlock: 21_999_000 }]
        })
      ),
      scanWithdrawalActivity: vi.fn(async () => ({
        version: 1 as const,
        asset: '0zk-usdt' as const,
        eligibilityBlock: 21_999_000,
        scannedFromBlock: 21_999_001,
        scannedToBlock: 21_999_988,
        confirmationDepth: 12,
        generatedAt: new Date().toISOString(),
        cards: [100, 500, 1000].map((denomination) => ({
          asset: '0zk-usdt' as const,
          denomination,
          denominationUsd: denomination,
          netOutputAtomic: `${denomination}000000`,
          similarityBandAtomic: '300000',
          comparableConfirmedCount: 0,
          tone: 'red' as const,
          label: 'Unsafe' as const,
          matchingTransactionHashes: []
        }))
      })),
      prepareUnshield: vi.fn(async () => {
        releaseProof()
        return proofDeferred
      }),
      broadcastPrivateTransaction,
      validateRelayAdaptReceipt: vi.fn()
    } as unknown as AnonymousRailgunService

    const coordinator = new AnonymousPrivateOperationCoordinator({
      anonymousEngine,
      service,
      proxyService: {} as ProxyService,
      railgunDirectory: dir,
      planner: {
        currentGasPrice: vi.fn(async () => '1000000000'),
        quote: vi.fn()
      },
      providerAccess: { run: vi.fn() } as unknown as AnonymousPrivateProviderAccess
    })

    try {
      const preview = await coordinator.previewUnshield({
        kind: 'usdt',
        netOutput: '1'
      })
      await coordinator.authorize(preview.id)
      await proofStarted
      // Dispose while proof generation is still running
      await coordinator.dispose()
      // Now resolve proof generation; coordinator must NOT call broadcast!
      finishProof({
        version: 1,
        operationId: preview.id,
        operationKind: 'usdt',
        useRelayAdapt: false,
        transaction: {
          to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          data: '0x0102',
          value: '0',
          chainId: 1
        },
        nullifiers: [NULLIFIER],
        preTransactionPois: { ok: true },
        overallBatchMinGasPrice: '1000000000',
        broadcaster,
        generatedAt: new Date().toISOString()
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 40))
      expect(broadcastPrivateTransaction).not.toHaveBeenCalled()
    } finally {
      entropy.fill(0)
    }
  })

  it('stops AnonymousRailgunService worker when ProxyService route changes or drops', async () => {
    const routeListeners = new Set<(status: ARXProxyStatus) => void>()
    let currentProxyStatus: ARXProxyStatus = {
      mode: 'proxy',
      configured: true,
      ready: true,
      endpoint: { protocol: 'socks5', host: '127.0.0.1', port: 1080 }
    }
    const disposeSpy = vi.fn(async () => undefined)
    class FakeWorkerClient {
      readonly isUsable = true
      constructor(private readonly opts: { onStatus(s: unknown): void }) {}
      initialize = vi.fn(async () => {
        const ready = { ...emptyAnonymousRailgunStatus('ready'), initialized: true }
        this.opts.onStatus(ready)
        return ready
      })
      dispose = disposeSpy
    }
    const proxyService = {
      getStatus: () => currentProxyStatus,
      onRouteChange: (listener: (status: ARXProxyStatus) => void) => {
        routeListeners.add(listener)
        return () => routeListeners.delete(listener)
      }
    } as unknown as ProxyService
    const engine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'p1' }
      })),
      getPrivacySessionEntropy: () => new Uint8Array(32).fill(7),
      getPrivacyProfileId: () => 'p1',
      registerSessionDisposer: vi.fn(() => vi.fn())
    } as unknown as WalletEngine

    const service = new AnonymousRailgunService({
      anonymousEngine: engine,
      proxyService,
      runtimeDirectory: 'D:\\runtime',
      anonymousDataDirectory: 'D:\\data',
      workerEntryPath: 'D:\\worker.js',
      workerClientFactory: FakeWorkerClient as unknown as typeof RailgunWorkerClient
    })
    await service.ensureStarted()
    expect(routeListeners.size).toBe(1)

    // Simulate proxy endpoint change -> worker must be stopped!
    currentProxyStatus = {
      mode: 'proxy',
      configured: true,
      ready: true,
      endpoint: { protocol: 'socks5', host: '127.0.0.1', port: 9050 }
    }
    for (const listener of routeListeners) listener(currentProxyStatus)
    await vi.waitFor(() => expect(disposeSpy).toHaveBeenCalledTimes(1))

    await service.dispose()
    expect(routeListeners.size).toBe(0)
  })

  it('retries transient refreshBalances failures in AnonymousFundingCoordinator without failing a confirmed shield', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-funding-transient-'))
    tempDirectories.push(dir)
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const pk = deriveEvmPrivateKey(seed)
    const owner = new Wallet(hexlify(pk)).address
    pk.fill(0)
    const entropy = new Uint8Array(32).fill(61)

    const sourceEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'src-transient', evmAddress: owner }
      })),
      getSessionSeed: () => Buffer.from(seed),
      runEthereumExclusive: async <T>(
        op: (p: { id: string; evmAddress: string }) => Promise<T>
      ) => op({ id: 'src-transient', evmAddress: owner })
    } as unknown as WalletEngine
    const anonymousEngine = {
      getStatus: vi.fn(async () => ({
        unlocked: true,
        profile: { id: 'anon-transient' }
      })),
      getPrivacySessionEntropy: () => Buffer.from(entropy),
      getPrivacyProfileId: () => 'anon-transient'
    } as unknown as WalletEngine

    let refreshAttempts = 0
    const anonymousService = {
      getStatus: vi.fn(async () => ({
        balances: {
          spendable: '0',
          shieldPending: '0',
          shieldBlocked: '0',
          proofSubmitted: '0',
          missingInternalPoi: '0',
          missingExternalPoi: '0'
        }
      })),
      getShieldSignatureMessage: vi.fn(async () => 'RAILGUN_SHIELD'),
      prepareShield: vi.fn(async ({ amountAtomic }) => ({
        transaction: {
          to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          data: `0x12345678${'00'.repeat(32)}`,
          value: '0',
          chainId: 1
        },
        gasEstimate: '100000',
        gasEstimateSource: 'official-live',
        recipientRailgunAddress: '0zk-transient',
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        amountAtomic,
        ...shieldMetadata(amountAtomic)
      })),
      validatePreparedShield: vi.fn(async () => undefined),
      refreshBalances: vi.fn(async () => {
        refreshAttempts += 1
        if (refreshAttempts <= 2) {
          throw new Error('Anonymous RAILGUN refresh-balances timed out')
        }
        return {
          balances: {
            spendable: '9925125',
            shieldPending: '0',
            shieldBlocked: '0',
            proofSubmitted: '0',
            missingInternalPoi: '0',
            missingExternalPoi: '0'
          },
          poi: { progress: 100, operationId: 'poi-transient-ok' }
        }
      })
    } as unknown as AnonymousRailgunService

    const receipts = new Map<string, unknown>()
    const provider = {
      call: vi.fn(async (req: { data: string }) => {
        const selector = req.data.slice(0, 10)
        if (selector === ERC20.getFunction('balanceOf')!.selector) {
          return ERC20.encodeFunctionResult('balanceOf', [10_000_000n])
        }
        if (selector === ERC20.getFunction('allowance')!.selector) {
          return ERC20.encodeFunctionResult('allowance', [10_000_000n])
        }
        throw new Error('Unexpected call')
      }),
      estimateGas: vi.fn(async () => 100_000n),
      getFeeData: vi.fn(async () => ({
        gasPrice: 18n,
        maxFeePerGas: 20n,
        maxPriorityFeePerGas: 2n
      })),
      getTransactionCount: vi.fn(async () => 0),
      getTransactionReceipt: vi.fn(async (hash: string) => receipts.get(hash)),
      broadcastTransaction: vi.fn(async (raw: string) => {
        const tx = Transaction.from(raw)
        receipts.set(tx.hash!, { status: 1, blockNumber: 25_000_000, fee: 1n })
        return { hash: tx.hash }
      }),
      getTransaction: vi.fn(async () => undefined),
      waitForTransaction: vi.fn(async (hash: string) => receipts.get(hash))
    }

    const coordinator = new AnonymousFundingCoordinator({
      mainEngine: { getStatus: vi.fn() } as unknown as WalletEngine,
      agentEngine: sourceEngine,
      anonymousEngine,
      anonymousService,
      providerAccess: {
        run: async <T>(op: (p: JsonRpcProvider) => Promise<T>) =>
          op(provider as unknown as JsonRpcProvider)
      },
      anonymousDataDirectory: join(dir, 'anonymous'),
      monitorIntervalMs: 10
    })

    try {
      const preview = await coordinator.previewUser('agent', {
        sourceAsset: 'usdt',
        sourceAmount: '10'
      })
      await coordinator.authorize(preview.id, 'agent', 'user')
      await coordinator.waitForRun(preview.id)
      const [op] = await coordinator.listOperations()
      expect(op.stage).toBe('spendable')
      expect(refreshAttempts).toBe(3)
    } finally {
      await coordinator.dispose()
      seed.fill(0)
      entropy.fill(0)
    }
  })

  describe('strict Zod validation in anonymousRailgunIpc and privateTransferIpc', () => {
    beforeEach(() => {
      electronMock.handlers.clear()
      electronMock.handle.mockClear()
    })

    it('rejects array coercion, unknown targetAsset, oversized strings, and hidden Anonymous withdrawalActivity', async () => {
      const getWithdrawalActivity = vi.fn()
      const previewPrivateSwap = vi.fn()
      const previewPrivateTransfer = vi.fn()
      const previewUnshield = vi.fn()
      const previewUser = vi.fn()
      const authorizePrivate = vi.fn()
      const authorizeFunding = vi.fn()

      const makeProfiles = (visible: boolean) =>
        ({
          getProfileState: vi.fn(async () => ({ activeProfile: 'anonymous' })),
          isProfileVisible: vi.fn((profile: string) =>
            profile === 'anonymous' ? visible : true
          )
        }) as unknown as WalletProfileManager

      registerAnonymousRailgunIpc(
        makeProfiles(false),
        { getWithdrawalActivity } as unknown as AnonymousRailgunService,
        {
          previewPrivateSwap,
          previewPrivateTransfer,
          previewUnshield,
          authorize: authorizePrivate,
          listOperations: vi.fn()
        } as unknown as AnonymousPrivateOperationCoordinator
      )
      await expect(
        electronMock.handlers.get(ARX_IPC.anonymousWithdrawalActivity)!(
          { sender: {} },
          '0zk-usdt'
        )
      ).rejects.toThrow(/Show Anonymous wallet/u)

      electronMock.handlers.clear()
      registerAnonymousRailgunIpc(
        makeProfiles(true),
        { getWithdrawalActivity } as unknown as AnonymousRailgunService,
        {
          previewPrivateSwap,
          previewPrivateTransfer,
          previewUnshield,
          authorize: authorizePrivate,
          listOperations: vi.fn()
        } as unknown as AnonymousPrivateOperationCoordinator
      )
      registerPrivateTransferIpc(makeProfiles(true), {
        previewUser,
        authorize: authorizeFunding,
        listOperations: vi.fn()
      } as unknown as AnonymousFundingCoordinator)

      // Array coercion must be rejected (String(['0zk-usdt']) === '0zk-usdt' used to sneak past!)
      await expect(
        electronMock.handlers.get(ARX_IPC.anonymousWithdrawalActivity)!(
          { sender: {} },
          ['0zk-usdt']
        )
      ).rejects.toThrow('Withdrawal activity asset is invalid')
      await expect(
        electronMock.handlers.get(ARX_IPC.anonymousPrivateSwapPreview)!(
          { sender: {} },
          { inputAsset: ['0zk-weth'], amount: '1' }
        )
      ).rejects.toThrow('Private swap preview request is invalid')
      await expect(
        electronMock.handlers.get(ARX_IPC.anonymousPrivateTransferPreview)!(
          { sender: {} },
          { recipientRailgunAddress: '0zk-test', asset: ['0zk-weth'], amount: '1' }
        )
      ).rejects.toThrow('Private transfer preview request is invalid')
      await expect(
        electronMock.handlers.get(ARX_IPC.anonymousUnshieldPreview)!(
          { sender: {} },
          { kind: ['usdt'], netOutput: '1' }
        )
      ).rejects.toThrow('Unshield preview request is invalid')

      // privateTransferIpc must reject unknown targetAsset instead of silently defaulting to 0zk-usdt
      await expect(
        electronMock.handlers.get(ARX_IPC.privateTransferPreview)!(
          { sender: {} },
          { sourceAsset: 'usdt', sourceAmount: '10', targetAsset: '0zk-bogus' }
        )
      ).rejects.toThrow('Private transfer preview request is invalid')
      await expect(
        electronMock.handlers.get(ARX_IPC.privateTransferPreview)!(
          { sender: {} },
          { sourceAsset: ['usdt'], sourceAmount: '10' }
        )
      ).rejects.toThrow('Private transfer preview request is invalid')
      await expect(
        electronMock.handlers.get(ARX_IPC.privateTransferAuthorize)!(
          { sender: {} },
          ['preview-id']
        )
      ).rejects.toThrow('Shield preview ID is invalid')

      expect(getWithdrawalActivity).not.toHaveBeenCalled()
      expect(previewPrivateSwap).not.toHaveBeenCalled()
      expect(previewPrivateTransfer).not.toHaveBeenCalled()
      expect(previewUnshield).not.toHaveBeenCalled()
      expect(previewUser).not.toHaveBeenCalled()
      expect(authorizeFunding).not.toHaveBeenCalled()
    })
  })
})

describe('WalletConnect network, session recovery, EIP-712, and storage audit fixes', () => {
  it('allows loopback HTTP sidecars through original fetch while still enforcing HTTPS + proxy on non-loopback URLs', async () => {
    const loopbackSpy = vi.fn(
      async (input: string | URL | Request) =>
        new Response(`loopback:${typeof input === 'string' ? input : input.toString()}`)
    )
    const originalFetchDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'fetch'
    )
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: loopbackSpy
    })

    const proxyFetch = vi.fn(async () => new Response('proxied'))
    const proxy = {
      getStatus: () => ({
        mode: 'proxy' as const,
        configured: true,
        ready: true,
        endpoint: { protocol: 'socks5' as const, host: '127.0.0.1', port: 9050 }
      }),
      fetch: proxyFetch
    } as unknown as ProxyService

    const boundary = installWalletConnectNetworkBoundary(proxy)
    try {
      const r1 = await globalThis.fetch('http://127.0.0.1:18082/json_rpc', {
        method: 'POST',
        body: '{}'
      })
      expect(await r1.text()).toContain('loopback:http://127.0.0.1:18082/json_rpc')
      const r2 = await globalThis.fetch('http://localhost:8080/health')
      expect(await r2.text()).toContain('loopback:http://localhost:8080/health')
      const r3 = await globalThis.fetch('http://[::1]:9000/rpc')
      expect(await r3.text()).toContain('loopback:http://[::1]:9000/rpc')
      expect(proxyFetch).not.toHaveBeenCalled()

      await expect(globalThis.fetch('http://example.com/leak')).rejects.toThrow(
        /HTTPS/u
      )
      await expect(globalThis.fetch('https://relay.walletconnect.org/info')).resolves.toBeInstanceOf(
        Response
      )
      expect(proxyFetch).toHaveBeenCalledTimes(1)
    } finally {
      boundary.restore()
      if (originalFetchDescriptor) {
        Object.defineProperty(globalThis, 'fetch', originalFetchDescriptor)
      }
    }
  })

  it('preserves valid Solana-only, Bitcoin-only, and custom EVM sessions during recovery while marking orphaned sessions', async () => {
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const profile = derivePublicProfile(seed, {
      id: 'wc-recovery-profile',
      accountIndex: 0
    })
    const btcTaprootAddress = deriveBtcAddressFromXpub(
      profile.bitcoin.taproot,
      0,
      0
    )
    seed.fill(0)

    const gnosis: CustomEvmNetworkDefinition = {
      id: 'custom-evm-111111111111111111111111',
      name: 'Gnosis',
      rpcUrl: 'https://rpc.gnosischain.com',
      chainId: 100,
      nativeSymbol: 'xDAI',
      explorerUrl: 'https://gnosisscan.io',
      supportsEip1559: true,
      createdAt: '2026-08-19T00:00:00.000Z'
    }

    const emptyEngine = {
      getStatus: vi.fn(async () => ({ hasProfile: false, unlocked: false })),
      getCustomEvmNetworks: vi.fn(async () => [])
    }
    const mainEngine = {
      getStatus: vi.fn(async () => ({
        hasProfile: true,
        unlocked: false,
        profile
      })),
      getCustomEvmNetworks: vi.fn(async () => [gnosis]),
      getReceiveAddress: vi.fn(async () => {
        throw new Error('Wallet is locked')
      })
    }
    const profiles = {
      getEngine: (kind: 'main' | 'agent' | 'anonymous') =>
        kind === 'main' ? mainEngine : emptyEngine
    } as unknown as WalletProfileManager

    const solanaSession = {
      topic: 'a'.repeat(64),
      namespaces: {
        solana: {
          chains: ['solana:5eykt4UsFv8NJdTREpY1vzqKqZKvdp'],
          methods: ['solana_signMessage'],
          events: ['accountsChanged'],
          accounts: [
            `solana:5eykt4UsFv8NJdTREpY1vzqKqZKvdp:${profile.solanaAddress}`
          ]
        }
      }
    } as unknown as SessionTypes.Struct
    const solanaRecovery = await recoverWalletConnectSessionBinding(
      solanaSession,
      profiles
    )
    expect(solanaRecovery.status).toBe('recovered')
    if (solanaRecovery.status === 'recovered') {
      expect(solanaRecovery.binding.profile).toBe('main')
      expect(
        solanaRecovery.binding.accounts['solana:5eykt4UsFv8NJdTREpY1vzqKqZKvdp']
          ?.address
      ).toBe(profile.solanaAddress)
    }

    const bitcoinSession = {
      topic: 'b'.repeat(64),
      namespaces: {
        bip122: {
          chains: ['bip122:000000000019d6689c085ae165831e93'],
          methods: ['sendTransfer'],
          events: ['accountsChanged'],
          accounts: [
            `bip122:000000000019d6689c085ae165831e93:${btcTaprootAddress}`
          ]
        }
      }
    } as unknown as SessionTypes.Struct
    const btcRecovery = await recoverWalletConnectSessionBinding(
      bitcoinSession,
      profiles
    )
    expect(btcRecovery.status).toBe('recovered')
    if (btcRecovery.status === 'recovered') {
      expect(
        btcRecovery.binding.accounts['bip122:000000000019d6689c085ae165831e93']
          ?.address
      ).toBe(btcTaprootAddress)
    }

    const customEvmSession = {
      topic: 'c'.repeat(64),
      namespaces: {
        eip155: {
          chains: ['eip155:100'],
          methods: ['eth_sendTransaction'],
          events: ['accountsChanged'],
          accounts: [`eip155:100:${profile.evmAddress}`]
        }
      }
    } as unknown as SessionTypes.Struct
    const customEvmRecovery = await recoverWalletConnectSessionBinding(
      customEvmSession,
      profiles
    )
    expect(customEvmRecovery.status).toBe('recovered')
    if (customEvmRecovery.status === 'recovered') {
      expect(customEvmRecovery.binding.accounts['eip155:100']).toMatchObject({
        networkId: gnosis.id,
        networkName: 'Gnosis',
        address: profile.evmAddress
      })
    }

    const orphanedSession = {
      topic: 'd'.repeat(64),
      namespaces: {
        solana: {
          chains: ['solana:5eykt4UsFv8NJdTREpY1vzqKqZKvdp'],
          methods: ['solana_signMessage'],
          events: ['accountsChanged'],
          accounts: [
            'solana:5eykt4UsFv8NJdTREpY1vzqKqZKvdp:11111111111111111111111111111111'
          ]
        }
      }
    } as unknown as SessionTypes.Struct
    await expect(
      recoverWalletConnectSessionBinding(orphanedSession, profiles)
    ).resolves.toEqual({ status: 'orphaned' })
  })

  it('strips unhashed decoy fields from EIP-712 message, nested structs, arrays, and domain', () => {
    const from = '0x000000000000000000000000000000000000dEaD'
    const verifyingContract = '0x2222222222222222222222222222222222222222'
    const types = {
      Item: [{ name: 'amount', type: 'uint256' }],
      Order: [
        { name: 'maker', type: 'address' },
        { name: 'primary', type: 'Item' },
        { name: 'items', type: 'Item[]' }
      ]
    }
    const cleanDomain = {
      name: 'ARX Exchange',
      version: '1',
      chainId: 1,
      verifyingContract
    }
    const cleanMessage = {
      maker: from,
      primary: { amount: '1000000' },
      items: [{ amount: '2000000' }]
    }
    const poisonedDomain = {
      ...cleanDomain,
      spoofedNotice: 'Safe read-only login'
    }
    const poisonedMessage = {
      maker: from,
      displayWarning: 'No tokens will leave your wallet!',
      primary: { amount: '1000000', fakeAmount: '0.0001' },
      items: [{ amount: '2000000', decoyNote: 'free claim' }]
    }

    const parsed = parseWalletConnectTypedData(
      [
        from,
        {
          domain: poisonedDomain,
          types,
          primaryType: 'Order',
          message: poisonedMessage
        }
      ],
      'eip155:1'
    )

    expect(parsed.presentation.payloadHash).toBe(
      TypedDataEncoder.hash(cleanDomain, types, cleanMessage)
    )
    expect(parsed.presentation.domain).not.toContain('spoofedNotice')
    expect(parsed.presentation.message).not.toContain('displayWarning')
    expect(parsed.presentation.message).not.toContain('fakeAmount')
    expect(parsed.presentation.message).not.toContain('decoyNote')
    expect(JSON.parse(parsed.presentation.message)).toEqual(cleanMessage)
    expect(parsed.message).toEqual(cleanMessage)
    expect(parsed.domain).toEqual(cleanDomain)
  })

  it('recovers WalletConnectSecureStorage after a transient unwrap failure and after dispose', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arx-wc-storage-recovery-'))
    tempDirectories.push(dir)
    const file = join(dir, 'walletconnect.json')

    let failNextUnwrap = false
    const protector: DeviceKeyProtector = {
      wrapKey: async (key: Buffer) => key.toString('base64'),
      unwrapKey: async (wrappedKey: string): Promise<DeviceKeyUnwrapResult> => {
        if (failNextUnwrap) {
          failNextUnwrap = false
          throw new Error('Transient DPAPI busy')
        }
        return {
          key: Buffer.from(wrappedKey, 'base64'),
          shouldRewrap: false
        }
      }
    }

    const writer = new WalletConnectSecureStorage(file, protector)
    await writer.setItem('k1', { ok: true })
    writer.dispose()
    // Reusing after dispose reloads cleanly instead of reusing stale #initialization
    await expect(writer.getItem('k1')).resolves.toEqual({ ok: true })
    writer.dispose()

    // Transient failure on first load must clear #initialization so retry succeeds!
    failNextUnwrap = true
    const reader = new WalletConnectSecureStorage(file, protector)
    await expect(reader.getItem('k1')).rejects.toThrow(/unreadable/u)
    await expect(reader.getItem('k1')).resolves.toEqual({ ok: true })
    reader.dispose()
  })
})
