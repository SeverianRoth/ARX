import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AgentWalletBridgeServer,
  type AgentWalletAnonymousAccess
} from '../src/main/wallet/agentBridge'
import { WalletEngine } from '../src/main/wallet/engine'

const temporaryDirectories: string[] = []
const FUNDING_ID = '019f7c61-a6ec-72ec-8ffc-018d7f89d2ef'
const PRIVATE_ID = '019f7c61-a6ec-72ec-8ffc-018d7f89d2f0'

function fundedPreview(overrides: Record<string, unknown> = {}) {
  return {
    id: FUNDING_ID,
    sourceProfile: 'agent',
    destinationProfile: 'anonymous',
    sourceAsset: 'eth',
    sourceAmount: '0.005',
    shieldUsdtAtomic: '10000000',
    expectedPrivateUsdtAtomic: '9975000',
    minimumPrivateUsdtAtomic: '9975000',
    protocolDeductionUsdtAtomic: '25000',
    maximumPublicNetworkFeeWei: '20000015000000',
    maximumApprovalShieldNetworkFeeWei: '15000000',
    approvalRequired: true,
    resetRequired: false,
    publicSwap: {
      quoteId: '019f7c61-a6ec-72ec-8ffc-018d7f89d2f1',
      provider: 'uniswap',
      expectedUsdt: '10.05',
      minimumUsdt: '10',
      protocolVersion: 'v4',
      route: [
        {
          poolAddress: '0x0000000000000000000000000000000000000001',
          tokenInSymbol: 'ETH',
          tokenOutSymbol: 'USDT',
          feeBasisPoints: 1
        }
      ],
      routeCommitment: `0x${'11'.repeat(32)}`,
      providerFeeBasisPoints: 1,
      effectiveSlippageBasisPoints: 50,
      blockNumber: 25_700_000,
      networkFeeWei: '20000000000000',
      gas: {
        approvalRequired: false,
        resetRequired: false,
        currentAllowance: '0',
        totalGasLimit: '157416',
        totalFeeNative: '0.00002',
        feeEstimateComplete: true,
        nativeSymbol: 'ETH'
      },
      executionProtection: {
        mode: 'mev-blocker-fullprivacy',
        label: 'MEV Blocker full privacy',
        failClosed: true
      },
      freshnessProtection: {
        mode: 'onchain-deadline',
        label: 'Hard on-chain deadline',
        onchainDeadline: true
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    },
    stages: [
      'Public conversion',
      'Exact USDT approval',
      'RAILGUN shield',
      'POI standby and proof',
      'Spendable 0zk USDT'
    ],
    successfulTerminalAsset: '0zk-usdt',
    automaticUnshield: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides
  } as never
}

function fundedOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: FUNDING_ID,
    authorizationScope: 'funded-test',
    sourceProfile: 'agent',
    destinationProfile: 'anonymous',
    sourceAsset: 'eth',
    stage: 'authorized',
    principalUsdtAtomic: '10000000',
    maximumPublicSwapNetworkFeeWei: '20000000000000',
    publicSwapRouteCommitment: `0x${'11'.repeat(32)}`,
    terminalAsset: '0zk-usdt',
    automaticUnshield: false,
    ...overrides
  } as never
}

async function call(
  discoveryPath: string,
  method: string,
  params: unknown = {},
  tokenOverride?: string,
  profile?: string
): Promise<Record<string, unknown>> {
  const discovery = JSON.parse(await readFile(discoveryPath, 'utf8')) as {
    pipeName: string
    token: string
  }
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const socket = connect(discovery.pipeName)
    let response = ''
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write(
        `${JSON.stringify({
          id,
          token: tokenOverride ?? discovery.token,
          ...(profile ? { profile } : {}),
          method,
          params
        })}\n`
      )
    })
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
    })
    socket.once('end', () => resolve(JSON.parse(response)))
  })
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('AgentWalletBridgeServer', () => {
  it('auto-confirms a semantic Agent send without exposing key methods', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-agent-bridge-'))
    temporaryDirectories.push(directory)
    const discoveryPath = join(directory, 'agent-bridge.json')
    const agent = {
      previewSend: vi.fn(async () => ({
        id: randomUUID(),
        from: '0xagent',
        to: '0xdestination',
        amount: '0.01',
        assetId: 'eth',
        networkId: 'ethereum',
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      })),
      getTransactionAuthorization: vi.fn(),
      confirmTransaction: vi.fn(async () => ({
        txid: '0xtest-only',
        status: 'submitted'
      }))
    } as unknown as WalletEngine
    const anonymous = {
      previewSend: vi.fn()
    } as unknown as WalletEngine
    const bridge = new AgentWalletBridgeServer(
      { agent, anonymous },
      discoveryPath
    )
    await bridge.start()
    try {
      const response = await call(discoveryPath, 'send', {
        assetId: 'eth',
        networkId: 'ethereum',
        to: '0xdestination',
        amount: '0.01'
      })
      expect(response.error).toBeUndefined()
      expect(agent.previewSend).toHaveBeenCalledOnce()
      expect(agent.getTransactionAuthorization).toHaveBeenCalledOnce()
      expect(agent.confirmTransaction).toHaveBeenCalledOnce()
      expect(anonymous.previewSend).not.toHaveBeenCalled()

      const forbidden = await call(discoveryPath, 'export-private-key')
      expect(JSON.parse(String(forbidden.error))).toMatchObject([{ path: ['method'] }])
    } finally {
      await bridge.close()
    }
  })

  it('routes explicit Anonymous requests without admitting Main', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-anonymous-bridge-'))
    temporaryDirectories.push(directory)
    const discoveryPath = join(directory, 'agent-bridge.json')
    const agent = {
      getStatus: vi.fn(async () => ({ profile: { id: 'agent' } }))
    } as unknown as WalletEngine
    const anonymous = {
      getStatus: vi.fn(async () => ({ profile: { id: 'anonymous' } }))
    } as unknown as WalletEngine
    const bridge = new AgentWalletBridgeServer(
      { agent, anonymous },
      discoveryPath
    )
    await bridge.start()
    try {
      const defaultResponse = await call(discoveryPath, 'status')
      expect(defaultResponse.result).toMatchObject({ profile: { id: 'agent' } })
      expect(agent.getStatus).toHaveBeenCalledOnce()
      expect(anonymous.getStatus).not.toHaveBeenCalled()

      const anonymousResponse = await call(
        discoveryPath,
        'status',
        {},
        undefined,
        'anonymous'
      )
      expect(anonymousResponse.result).toMatchObject({
        profile: { id: 'anonymous' }
      })
      expect(anonymous.getStatus).toHaveBeenCalledOnce()

      const forbiddenMain = await call(
        discoveryPath,
        'status',
        {},
        undefined,
        'main'
      )
      expect(JSON.parse(String(forbiddenMain.error))).toMatchObject([{ path: ['profile'] }])
      expect(agent.getStatus).toHaveBeenCalledOnce()
      expect(anonymous.getStatus).toHaveBeenCalledOnce()
    } finally {
      await bridge.close()
    }
  })

  it('passes only a validated read-only route commitment into Agent quoting', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-agent-route-'))
    temporaryDirectories.push(directory)
    const discoveryPath = join(directory, 'agent-bridge.json')
    const routeCommitment = `0x${'22'.repeat(32)}`
    const agent = {
      getSwapQuote: vi.fn(async () => ({ id: randomUUID() }))
    } as unknown as WalletEngine
    const anonymous = {} as WalletEngine
    const bridge = new AgentWalletBridgeServer(
      { agent, anonymous },
      discoveryPath
    )
    await bridge.start()
    try {
      const response = await call(discoveryPath, 'quote-swap', {
        fromAssetOptionId: 'eth-ethereum',
        toAssetOptionId: 'usdt-ethereum',
        amount: '0.00525',
        providerId: 'uniswap',
        routeCommitment,
        slippage: { mode: 'custom', basisPoints: 50 }
      })
      expect(response.error).toBeUndefined()
      expect(agent.getSwapQuote).toHaveBeenCalledWith(
        expect.objectContaining({ routeCommitment })
      )

      const malformed = await call(discoveryPath, 'quote-swap', {
        fromAssetOptionId: 'eth-ethereum',
        toAssetOptionId: 'usdt-ethereum',
        amount: '0.00525',
        routeCommitment: '0x1234'
      })
      expect(JSON.parse(String(malformed.error))).toMatchObject([{ path: ['routeCommitment'] }])
      expect(agent.getSwapQuote).toHaveBeenCalledTimes(1)
    } finally {
      await bridge.close()
    }
  })

  it('rejects callers without the per-run discovery token', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-agent-auth-'))
    temporaryDirectories.push(directory)
    const discoveryPath = join(directory, 'agent-bridge.json')
    const agent = {
      getStatus: vi.fn(async () => ({ hasProfile: true }))
    } as unknown as WalletEngine
    const anonymous = {
      getStatus: vi.fn(async () => ({ hasProfile: true }))
    } as unknown as WalletEngine
    const bridge = new AgentWalletBridgeServer(
      { agent, anonymous },
      discoveryPath
    )
    await bridge.start()
    try {
      const response = await call(
        discoveryPath,
        'status',
        {},
        '0'.repeat(64)
      )
      expect(response.error).toBe('Agent wallet bridge authentication failed')
      expect(agent.getStatus).not.toHaveBeenCalled()
      expect(anonymous.getStatus).not.toHaveBeenCalled()
    } finally {
      await bridge.close()
    }
  })

  it('exposes only fixed Agent funding and Anonymous private operations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-bridge-'))
    temporaryDirectories.push(directory)
    const discoveryPath = join(directory, 'agent-bridge.json')
    const previewFunding = vi.fn(async () => fundedPreview())
    const authorizeFunding = vi.fn(async () => fundedOperation())
    const getStatus = vi.fn(async () => ({ phase: 'ready' }))
    const previewPrivateSwap = vi.fn(async () => ({ id: PRIVATE_ID }))
    const authorizePrivate = vi.fn(async () => ({
      id: PRIVATE_ID,
      stage: 'authorized'
    }))
    const anonymousAccess = {
      getStatus,
      refreshBalances: vi.fn(async () => ({ phase: 'ready' })),
      getPrivateHistory: vi.fn(async () => []),
      getWithdrawalActivity: vi.fn(async () => undefined),
      previewFunding,
      authorizeFunding,
      listFundingOperations: vi.fn(async () => [fundedOperation()]),
      previewPrivateSwap,
      previewPrivateTransfer: vi.fn(),
      previewUnshield: vi.fn(),
      authorizePrivate,
      listPrivateOperations: vi.fn(async () => [
        { id: PRIVATE_ID, stage: 'authorized' }
      ])
    } as unknown as AgentWalletAnonymousAccess
    const bridge = new AgentWalletBridgeServer(
      {
        agent: {} as WalletEngine,
        anonymous: {} as WalletEngine
      },
      discoveryPath,
      anonymousAccess
    )
    await bridge.start()
    try {
      const preview = await call(
        discoveryPath,
        'anonymous-funding-preview',
        { sourceAsset: 'eth', sourceAmount: '0.005' },
        undefined,
        'agent'
      )
      expect(preview.result).toMatchObject({
        sourceProfile: 'agent',
        destinationProfile: 'anonymous',
        shieldUsdtAtomic: '10000000',
        successfulTerminalAsset: '0zk-usdt',
        automaticUnshield: false
      })
      expect(previewFunding).toHaveBeenCalledWith({
        sourceAsset: 'eth',
        sourceAmount: '0.005'
      })

      const authorized = await call(
        discoveryPath,
        'anonymous-funding-authorize',
        { operationId: FUNDING_ID },
        undefined,
        'agent'
      )
      expect(authorized.result).toMatchObject({
        authorizationScope: 'funded-test',
        sourceProfile: 'agent',
        terminalAsset: '0zk-usdt',
        automaticUnshield: false
      })
      expect(authorizeFunding).toHaveBeenCalledWith(FUNDING_ID)

      const status = await call(
        discoveryPath,
        'anonymous-privacy-status',
        {},
        undefined,
        'anonymous'
      )
      expect(status.result).toMatchObject({ phase: 'ready' })
      expect(getStatus).toHaveBeenCalledOnce()

      const privatePreview = await call(
        discoveryPath,
        'anonymous-private-preview',
        { kind: 'private-usdt-to-weth', amountUsdt: '2.5' },
        undefined,
        'anonymous'
      )
      expect(privatePreview.result).toMatchObject({ id: PRIVATE_ID })
      expect(previewPrivateSwap).toHaveBeenCalledWith({ amountUsdt: '2.5' })

      const privateAuthorized = await call(
        discoveryPath,
        'anonymous-private-authorize',
        { operationId: PRIVATE_ID },
        undefined,
        'anonymous'
      )
      expect(privateAuthorized.result).toMatchObject({
        id: PRIVATE_ID,
        stage: 'authorized'
      })
      expect(authorizePrivate).toHaveBeenCalledWith(PRIVATE_ID)

      const wrongFundingProfile = await call(
        discoveryPath,
        'anonymous-funding-preview',
        { sourceAsset: 'usdt', sourceAmount: '10' },
        undefined,
        'anonymous'
      )
      expect(String(wrongFundingProfile.error)).toContain(
        'restricted to the agent profile'
      )
      expect(previewFunding).toHaveBeenCalledOnce()

      const wrongPrivateProfile = await call(
        discoveryPath,
        'anonymous-private-preview',
        { kind: 'usdt', netOutput: '1' },
        undefined,
        'agent'
      )
      expect(String(wrongPrivateProfile.error)).toContain(
        'restricted to the anonymous profile'
      )

      const forbiddenMain = await call(
        discoveryPath,
        'anonymous-privacy-status',
        {},
        undefined,
        'main'
      )
      expect(JSON.parse(String(forbiddenMain.error))).toMatchObject([{ path: ['profile'] }])
    } finally {
      await bridge.close()
    }
  })

  it('fails closed if a funding facade crosses the 10-USDT or Main boundary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-private-boundary-'))
    temporaryDirectories.push(directory)
    const discoveryPath = join(directory, 'agent-bridge.json')
    const anonymousAccess = {
      previewFunding: vi.fn(async () =>
        fundedPreview({ shieldUsdtAtomic: '10000001' })
      ),
      listFundingOperations: vi.fn(async () => [
        fundedOperation({
          authorizationScope: 'user',
          sourceProfile: 'main'
        })
      ]),
      listPrivateOperations: vi.fn(async () => [])
    } as unknown as AgentWalletAnonymousAccess
    const bridge = new AgentWalletBridgeServer(
      {
        agent: {} as WalletEngine,
        anonymous: {} as WalletEngine
      },
      discoveryPath,
      anonymousAccess
    )
    await bridge.start()
    try {
      const preview = await call(
        discoveryPath,
        'anonymous-funding-preview',
        { sourceAsset: 'eth', sourceAmount: '0.005' },
        undefined,
        'agent'
      )
      expect(String(preview.error)).toContain('fixed boundary')

      const operations = await call(
        discoveryPath,
        'anonymous-operations',
        {},
        undefined,
        'anonymous'
      )
      expect(String(operations.error)).toContain('attempted to expose Main')
    } finally {
      await bridge.close()
    }
  })
})
