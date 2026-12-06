import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'

import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

import type { CustomAssetId } from '../../shared/assets'
import type {
  AnonymousFundingOperation,
  AnonymousFundingPreview,
  AnonymousFundingSourceAsset,
  AnonymousPrivateOperation,
  AnonymousPrivateOperationPreview,
  AnonymousRailgunHistoryItem,
  AnonymousRailgunStatus,
  WithdrawalActivityReport
} from '../../shared/privacy'
import {
  isSwapAssetOptionId,
  SWAP_PROVIDER_IDS,
  WALLET_ASSET_IDS,
  WALLET_NETWORK_IDS,
  type SwapAssetOptionId,
  type SwapQuoteRequest,
  type WalletAssetId,
  type WalletNetworkId,
  type WalletPortfolioSnapshot
} from '../../shared/wallet'
import { assertAgentFundingOperation, assertAgentFundingPreview } from '../privacy/agentFundingPolicy'
import { WalletEngine } from './engine'

const MAX_REQUEST_BYTES = 1024 * 1024
const agentBridgeProfileSchema = z.enum(['agent', 'anonymous'])
type AgentBridgeProfile = z.infer<typeof agentBridgeProfileSchema>
const customAssetIdSchema = z.string().regex(/^custom-[a-f0-9]{24}$/u)
const assetIdSchema = z.union([z.enum(WALLET_ASSET_IDS), customAssetIdSchema])
const networkIdSchema = z.union([
  z.enum(WALLET_NETWORK_IDS),
  z.string().regex(/^custom-evm-[a-f0-9]{24}$/u)
])
const decimalSchema = z.string().trim().regex(/^\d+(?:\.\d+)?$/u).max(160)
const swapAssetOptionIdSchema = z.custom<SwapAssetOptionId>(
  isSwapAssetOptionId,
  'Invalid swap asset option identifier'
)
const slippageSchema = z
  .object({
    mode: z.enum(['auto', 'custom']),
    basisPoints: z.number().int().min(1).max(5_000)
  })
  .strict()
const quoteSchema = z
  .object({
    fromAssetOptionId: swapAssetOptionIdSchema,
    toAssetOptionId: swapAssetOptionIdSchema,
    amount: decimalSchema,
    slippage: slippageSchema.optional(),
    providerId: z.enum(SWAP_PROVIDER_IDS).optional(),
    routeCommitment: z.string().regex(/^0x[a-fA-F0-9]{64}$/u).optional()
  })
  .strict()
const bridgeRequestSchema = z
  .object({
    id: z.string().uuid(),
    token: z.string().regex(/^[a-f0-9]{64}$/u),
    profile: agentBridgeProfileSchema.optional().default('agent'),
    method: z.enum([
      'status',
      'assets',
      'portfolio',
      'receive',
      'send',
      'quote-swap',
      'execute-swap',
      'swap',
      'swap-history',
      'anonymous-privacy-status',
      'anonymous-private-history',
      'anonymous-withdrawal-activity',
      'anonymous-funding-preview',
      'anonymous-funding-authorize',
      'anonymous-operations',
      'anonymous-private-preview',
      'anonymous-private-authorize'
    ]),
    params: z.unknown().optional()
  })
  .strict()

const noParamsSchema = z.object({}).strict().default({})
const portfolioParamsSchema = z
  .object({
    refresh: z.boolean().optional().default(false),
    includeHistory: z.boolean().optional().default(false)
  })
  .strict()
  .prefault({})
const receiveParamsSchema = z
  .object({
    assetId: z.enum(WALLET_ASSET_IDS),
    networkId: z.enum(WALLET_NETWORK_IDS)
  })
  .strict()
const sendParamsSchema = z
  .object({
    assetId: assetIdSchema,
    networkId: networkIdSchema.optional(),
    to: z.string().trim().min(1).max(512),
    amount: decimalSchema
  })
  .strict()
const executeSwapSchema = z.object({ quoteId: z.string().uuid() }).strict()
const anonymousStatusParamsSchema = z
  .object({ refresh: z.boolean().optional().default(false) })
  .strict()
  .prefault({})
const anonymousFundingPreviewSchema = z
  .object({
    sourceAsset: z.enum(['eth', 'usdt']),
    sourceAmount: decimalSchema
  })
  .strict()
const operationIdSchema = z.object({ operationId: z.string().uuid() }).strict()
const anonymousPrivatePreviewSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('private-usdt-to-weth'),
      amountUsdt: decimalSchema
    })
    .strict(),
  z
    .object({
      kind: z.literal('private-usdt-transfer'),
      recipientRailgunAddress: z.string().trim().min(1).max(512),
      amountUsdt: decimalSchema
    })
    .strict(),
  z
    .object({
      kind: z.literal('usdt'),
      netOutput: decimalSchema
    })
    .strict(),
  z
    .object({
      kind: z.literal('weth-to-native-eth'),
      netOutput: decimalSchema
    })
    .strict()
])

export interface AgentWalletAnonymousAccess {
  getStatus(): Promise<AnonymousRailgunStatus>
  refreshBalances(): Promise<AnonymousRailgunStatus>
  getPrivateHistory(): Promise<readonly AnonymousRailgunHistoryItem[]>
  getWithdrawalActivity(): Promise<WithdrawalActivityReport | undefined>
  previewFunding(request: {
    readonly sourceAsset: AnonymousFundingSourceAsset
    readonly sourceAmount: string
  }): Promise<AnonymousFundingPreview>
  authorizeFunding(operationId: string): Promise<AnonymousFundingOperation>
  listFundingOperations(): Promise<readonly AnonymousFundingOperation[]>
  previewPrivateSwap(request: {
    readonly amountUsdt: string
  }): Promise<AnonymousPrivateOperationPreview>
  previewPrivateTransfer(request: {
    readonly recipientRailgunAddress: string
    readonly amountUsdt: string
  }): Promise<AnonymousPrivateOperationPreview>
  previewUnshield(request: {
    readonly kind: 'usdt' | 'weth-to-native-eth'
    readonly netOutput: string
  }): Promise<AnonymousPrivateOperationPreview>
  authorizePrivate(operationId: string): Promise<AnonymousPrivateOperation>
  listPrivateOperations(): Promise<readonly AnonymousPrivateOperation[]>
}

interface BridgeDiscovery {
  version: 1
  pipeName: string
  token: string
  pid: number
  startedAt: string
}

function textError(error: unknown): string {
  return error instanceof Error ? error.message : 'Agent wallet request failed'
}

function authenticatedTokenMatches(expected: string, candidate: string): boolean {
  const expectedBytes = Buffer.from(expected, 'hex')
  const candidateBytes = Buffer.from(candidate, 'hex')
  return (
    expectedBytes.length === candidateBytes.length &&
    timingSafeEqual(expectedBytes, candidateBytes)
  )
}

function mergeSnapshots(
  base: WalletPortfolioSnapshot,
  custom: WalletPortfolioSnapshot['networks']
): WalletPortfolioSnapshot {
  return {
    ...base,
    networks: [...base.networks, ...custom]
  }
}

function requireBridgeProfile(
  actual: AgentBridgeProfile,
  expected: AgentBridgeProfile,
  operation: string
): void {
  if (actual !== expected) {
    throw new Error(`${operation} is restricted to the ${expected} profile`)
  }
}

/**
 * Authenticated same-user named-pipe bridge. It exposes semantic operations
 * for the isolated Agent and temporary Anonymous test wallets only: no Main
 * vault, mnemonic, private-key, or arbitrary-signing surface crosses this
 * boundary.
 */
export class AgentWalletBridgeServer {
  readonly #wallets: Record<AgentBridgeProfile, WalletEngine>
  readonly #discoveryPath: string
  readonly #anonymousAccess: AgentWalletAnonymousAccess | undefined
  readonly #isProfileEnabled: ((profile: AgentBridgeProfile) => boolean) | undefined
  readonly #activeSockets = new Set<Socket>()
  #server: Server | null = null
  #discovery: BridgeDiscovery | null = null

  constructor(
    wallets: Record<AgentBridgeProfile, WalletEngine>,
    discoveryPath: string,
    anonymousAccess?: AgentWalletAnonymousAccess,
    options?: {
      readonly isProfileEnabled?: (profile: AgentBridgeProfile) => boolean
    }
  ) {
    this.#wallets = wallets
    this.#discoveryPath = discoveryPath
    this.#anonymousAccess = anonymousAccess
    this.#isProfileEnabled = options?.isProfileEnabled
  }

  async start(): Promise<void> {
    if (this.#server) return
    const token = randomBytes(32).toString('hex')
    const pipeName = `\\\\.\\pipe\\arx-agent-wallet-${randomUUID()}`
    const server = createServer((socket) => this.#handleSocket(socket, token))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(pipeName, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const discovery: BridgeDiscovery = {
      version: 1,
      pipeName,
      token,
      pid: process.pid,
      startedAt: new Date().toISOString()
    }
    try {
      await mkdir(dirname(this.#discoveryPath), { recursive: true, mode: 0o700 })
      await writeFileAtomic(
        this.#discoveryPath,
        `${JSON.stringify(discovery, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 }
      )
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw error
    }
    this.#server = server
    this.#discovery = discovery
  }

  async close(): Promise<void> {
    const server = this.#server
    const discovery = this.#discovery
    this.#server = null
    this.#discovery = null
    for (const socket of this.#activeSockets) {
      socket.destroy()
    }
    this.#activeSockets.clear()
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    if (!discovery) return
    try {
      const stored = JSON.parse(await readFile(this.#discoveryPath, 'utf8')) as {
        token?: unknown
      }
      if (stored.token === discovery.token) await unlink(this.#discoveryPath)
    } catch (error) {
      if (
        !(
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        )
      ) {
        throw error
      }
    }
  }

  #handleSocket(socket: Socket, token: string): void {
    this.#activeSockets.add(socket)
    let buffered = Buffer.alloc(0)
    let handled = false
    const safeEnd = (payload: string): void => {
      if (!socket.destroyed && socket.writable) {
        socket.end(payload)
      }
    }
    const cleanup = (): void => {
      buffered.fill(0)
      buffered = Buffer.alloc(0)
      this.#activeSockets.delete(socket)
    }
    socket.on('error', () => {
      cleanup()
      socket.destroy()
    })
    socket.once('close', cleanup)
    socket.setTimeout(30_000, () => {
      cleanup()
      socket.destroy()
    })
    socket.on('data', (chunk: Buffer) => {
      if (handled) return
      buffered = Buffer.concat([buffered, chunk])
      if (buffered.length > MAX_REQUEST_BYTES) {
        handled = true
        socket.pause()
        buffered.fill(0)
        buffered = Buffer.alloc(0)
        safeEnd(
          `${JSON.stringify({ id: null, error: 'Agent wallet request is too large' })}\n`
        )
        socket.destroy()
        return
      }
      const newline = buffered.indexOf(0x0a)
      if (newline < 0) return
      handled = true
      socket.pause()
      const serialized = buffered.subarray(0, newline).toString('utf8')
      buffered.fill(0)
      buffered = Buffer.alloc(0)
      void this.#handleSerializedRequest(serialized, token)
        .then((response) => safeEnd(`${JSON.stringify(response)}\n`))
        .catch((error: unknown) =>
          safeEnd(
            `${JSON.stringify({ id: null, error: textError(error) })}\n`
          )
        )
    })
  }

  async #handleSerializedRequest(
    serialized: string,
    expectedToken: string
  ): Promise<{ id: string; result?: unknown; error?: string }> {
    let request: z.infer<typeof bridgeRequestSchema>
    try {
      request = bridgeRequestSchema.parse(JSON.parse(serialized))
    } catch (error) {
      return { id: randomUUID(), error: textError(error) }
    }
    if (!authenticatedTokenMatches(expectedToken, request.token)) {
      return { id: request.id, error: 'Agent wallet bridge authentication failed' }
    }
    try {
      return {
        id: request.id,
        result: await this.#dispatch(
          request.profile,
          request.method,
          request.params
        )
      }
    } catch (error) {
      return { id: request.id, error: textError(error) }
    }
  }

  async #dispatch(
    profile: AgentBridgeProfile,
    method: z.infer<typeof bridgeRequestSchema>['method'],
    params: unknown
  ): Promise<unknown> {
    if (this.#isProfileEnabled && !this.#isProfileEnabled(profile)) {
      throw new Error(`The ${profile} profile is not enabled for bridge access`)
    }
    if (method === 'anonymous-privacy-status') {
      requireBridgeProfile(profile, 'anonymous', 'Anonymous privacy status')
      const parsed = anonymousStatusParamsSchema.parse(params ?? {})
      const access = this.#requireAnonymousAccess()
      return parsed.refresh ? access.refreshBalances() : access.getStatus()
    }
    if (method === 'anonymous-private-history') {
      requireBridgeProfile(profile, 'anonymous', 'Anonymous private history')
      noParamsSchema.parse(params ?? {})
      return this.#requireAnonymousAccess().getPrivateHistory()
    }
    if (method === 'anonymous-withdrawal-activity') {
      requireBridgeProfile(
        profile,
        'anonymous',
        'Anonymous withdrawal activity'
      )
      noParamsSchema.parse(params ?? {})
      return this.#requireAnonymousAccess().getWithdrawalActivity()
    }
    if (method === 'anonymous-funding-preview') {
      requireBridgeProfile(profile, 'agent', 'Anonymous funding preview')
      const parsed = anonymousFundingPreviewSchema.parse(params)
      return assertAgentFundingPreview(
        await this.#requireAnonymousAccess().previewFunding(parsed)
      )
    }
    if (method === 'anonymous-funding-authorize') {
      requireBridgeProfile(profile, 'agent', 'Anonymous funding authorization')
      const { operationId } = operationIdSchema.parse(params)
      return assertAgentFundingOperation(
        await this.#requireAnonymousAccess().authorizeFunding(operationId)
      )
    }
    if (method === 'anonymous-operations') {
      requireBridgeProfile(profile, 'anonymous', 'Anonymous operations')
      noParamsSchema.parse(params ?? {})
      const access = this.#requireAnonymousAccess()
      const [funding, privateOperations] = await Promise.all([
        access.listFundingOperations(),
        access.listPrivateOperations()
      ])
      if (funding.some((operation) => operation.sourceProfile !== 'agent')) {
        throw new Error('Anonymous operation listing attempted to expose Main')
      }
      return {
        funding: funding.map(assertAgentFundingOperation),
        private: privateOperations
      }
    }
    if (method === 'anonymous-private-preview') {
      requireBridgeProfile(profile, 'anonymous', 'Anonymous private preview')
      const parsed = anonymousPrivatePreviewSchema.parse(params)
      const access = this.#requireAnonymousAccess()
      if (parsed.kind === 'private-usdt-to-weth') {
        return access.previewPrivateSwap({ amountUsdt: parsed.amountUsdt })
      }
      if (parsed.kind === 'private-usdt-transfer') {
        return access.previewPrivateTransfer({
          recipientRailgunAddress: parsed.recipientRailgunAddress,
          amountUsdt: parsed.amountUsdt
        })
      }
      return access.previewUnshield({
        kind: parsed.kind,
        netOutput: parsed.netOutput
      })
    }
    if (method === 'anonymous-private-authorize') {
      requireBridgeProfile(
        profile,
        'anonymous',
        'Anonymous private authorization'
      )
      const { operationId } = operationIdSchema.parse(params)
      return this.#requireAnonymousAccess().authorizePrivate(operationId)
    }

    const wallet = this.#wallets[profile]
    if (method === 'status') {
      noParamsSchema.parse(params ?? {})
      return wallet.getStatus()
    }
    if (method === 'assets') {
      noParamsSchema.parse(params ?? {})
      return wallet.getAssetCatalog()
    }
    if (method === 'portfolio') {
      const parsed = portfolioParamsSchema.parse(params ?? {})
      if (!parsed.refresh) return wallet.getCachedPortfolio()
      const [base, catalog] = await Promise.all([
        wallet.refreshPortfolio({ includeHistory: parsed.includeHistory }),
        wallet.getAssetCatalog()
      ])
      const custom = await Promise.all(
        catalog.customAssets.map((asset) =>
          wallet.refreshCustomAsset({ assetId: asset.id })
        )
      )
      return mergeSnapshots(base, custom)
    }
    if (method === 'receive') {
      return wallet.getReceiveAddress(receiveParamsSchema.parse(params))
    }
    if (method === 'send') {
      const parsed = sendParamsSchema.parse(params)
      const preview = parsed.assetId.startsWith('custom-')
        ? await wallet.previewCustomAssetSend({
            assetId: parsed.assetId as CustomAssetId,
            to: parsed.to,
            amount: parsed.amount
          })
        : await wallet.previewSend({
            assetId: parsed.assetId as WalletAssetId,
            networkId: z.enum(WALLET_NETWORK_IDS).parse(parsed.networkId),
            to: parsed.to,
            amount: parsed.amount
          })
      wallet.getTransactionAuthorization(preview.id)
      const transaction = await wallet.confirmTransaction(preview.id)
      return { preview, transaction }
    }
    if (method === 'quote-swap' || method === 'swap') {
      const parsed = quoteSchema.parse(params)
      const request: SwapQuoteRequest = {
        ...parsed,
        slippage: parsed.slippage ?? { mode: 'auto', basisPoints: 50 }
      }
      const quote = await wallet.getSwapQuote(request)
      if (method === 'quote-swap') return quote
      wallet.getSwapAuthorization(quote.id)
      const transaction = await wallet.executeSwap(quote.id)
      return { quote, transaction }
    }
    if (method === 'execute-swap') {
      const { quoteId } = executeSwapSchema.parse(params)
      wallet.getSwapAuthorization(quoteId)
      return wallet.executeSwap(quoteId)
    }
    noParamsSchema.parse(params ?? {})
    return wallet.getSwapHistory()
  }

  #requireAnonymousAccess(): AgentWalletAnonymousAccess {
    if (!this.#anonymousAccess) {
      throw new Error('Anonymous private operations are unavailable')
    }
    return this.#anonymousAccess
  }
}
