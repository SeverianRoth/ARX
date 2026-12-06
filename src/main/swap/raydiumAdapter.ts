import {
  ALL_PROGRAM_ID,
  Raydium,
  Router,
  Token,
  TokenAmount,
  toApiV3Token,
  toFeeConfig,
  TxVersion,
  type BasicPoolInfo
} from '@raydium-io/raydium-sdk-v2'
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import {
  PublicKey,
  Transaction,
  type Connection
} from '@solana/web3.js'

import type { NetworkTransport } from '../network/transport'
import {
  SOLANA_SWAP_ASSETS,
  type SolanaSwapAsset
} from './solanaSwapConfig'
import type {
  PrepareSolanaVenueSwapRequest,
  PreparedSolanaVenueSwap,
  SolanaSwapVenueAdapter,
  SolanaVenueQuote
} from './solanaSwapTypes'
import {
  estimatePriceImpactBasisPoints,
  priceImpactReferenceAmount
} from './uniswapV3Math'

const RAYDIUM_DEPLOYMENT_ID =
  'raydium-sdk-v2-0.2.60-alpha-fb2d829a'
const POOL_CACHE_TTL_MS = 10 * 60_000
const RAYDIUM_CLIENT_CACHE_TTL_MS = 5 * 60_000
const RAYDIUM_CLIENT_CACHE_MAX_ENTRIES = 16
const RAYDIUM_FALLBACK_CONCURRENCY = 2
const RAYDIUM_POOL_API = 'https://api-v3.raydium.io/pools/info/list-v2'
const RAYDIUM_POOL_SEARCH_SIZE = 12
const RAYDIUM_POOL_API_TIMEOUT_MS = 8_000
const RAYDIUM_POOL_API_MAX_ATTEMPTS = 4
const RAYDIUM_POOL_API_RETRY_DELAY_MS = 250
const RAYDIUM_POOL_API_MAX_RETRY_AFTER_MS = 2_500
const WRAPPED_SOL_MINT = (() => {
  const mint = SOLANA_SWAP_ASSETS.find((asset) => asset.native)?.mint
  if (!mint) throw new Error('Wrapped SOL is not configured')
  return mint
})()

type RaydiumRoute = ReturnType<
  Raydium['tradeV2']['getAllRouteComputeAmountOut']
>[number]
type RaydiumRouteData = Awaited<
  ReturnType<Raydium['tradeV2']['fetchSwapRoutesData']>
>

interface ComputedRaydiumRoutes {
  readonly raydium: Raydium
  readonly data: RaydiumRouteData
  readonly routes: readonly RaydiumRoute[]
  readonly referenceAmountIn?: bigint
  readonly referenceRoutes?: readonly RaydiumRoute[]
  readonly quoteSlot: number
}

interface RaydiumProgramVersion {
  readonly programId: PublicKey
  readonly version: 4 | 6 | 7
}

const RAYDIUM_PROGRAM_VERSIONS: readonly RaydiumProgramVersion[] = Object.freeze([
  Object.freeze({
    programId: ALL_PROGRAM_ID.AMM_V4,
    version: 4 as const
  }),
  Object.freeze({
    programId: ALL_PROGRAM_ID.CLMM_PROGRAM_ID,
    version: 6 as const
  }),
  Object.freeze({
    programId: ALL_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM,
    version: 7 as const
  })
])

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function apiMintAddress(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  const candidate = record(value)
  return typeof candidate?.address === 'string'
    ? candidate.address
    : undefined
}

export function raydiumPoolSearchUrl(
  first: PublicKey,
  second: PublicKey
): string {
  const [mint1, mint2] = [first.toBase58(), second.toBase58()].sort()
  return `${RAYDIUM_POOL_API}?size=${RAYDIUM_POOL_SEARCH_SIZE}&mint1=${mint1}&mint2=${mint2}&sortField=liquidity&sortType=desc`
}

export function parseRaydiumPoolSearchResponse(
  body: unknown,
  first: PublicKey,
  second: PublicKey
): BasicPoolInfo[] {
  const envelope = record(body)
  const page = record(envelope?.data)
  if (envelope?.success !== true || !Array.isArray(page?.data)) {
    throw new Error('Raydium pool discovery returned an invalid response')
  }
  const expected = new Set([first.toBase58(), second.toBase58()])
  const pools = new Map<string, BasicPoolInfo>()
  for (const value of page.data) {
    const item = record(value)
    const id = item?.id
    const programId = item?.programId
    const mintAValue = apiMintAddress(item?.mintA ?? item?.mint1)
    const mintBValue = apiMintAddress(item?.mintB ?? item?.mint2)
    if (
      typeof id !== 'string' ||
      typeof programId !== 'string' ||
      !mintAValue ||
      !mintBValue ||
      mintAValue === mintBValue ||
      !expected.has(mintAValue) ||
      !expected.has(mintBValue)
    ) {
      continue
    }
    const program = RAYDIUM_PROGRAM_VERSIONS.find(
      (candidate) => candidate.programId.toBase58() === programId
    )
    if (!program) continue
    try {
      const address = new PublicKey(id)
      const mintA = new PublicKey(mintAValue)
      const mintB = new PublicKey(mintBValue)
      pools.set(address.toBase58(), {
        id: address,
        version: program.version,
        mintA,
        mintB
      })
    } catch {
      // Hosted metadata is only a discovery hint. Invalid keys are discarded.
    }
  }
  return [...pools.values()]
}

function raydiumRetryAfterMilliseconds(
  response: Response,
  attempt: number
): number {
  const value = response.headers.get('retry-after')?.trim()
  if (value && /^\d+(?:\.\d+)?$/u.test(value)) {
    return Math.min(
      RAYDIUM_POOL_API_MAX_RETRY_AFTER_MS,
      Math.max(0, Math.ceil(Number(value) * 1_000))
    )
  }
  if (value) {
    const deadline = Date.parse(value)
    if (Number.isFinite(deadline)) {
      return Math.min(
        RAYDIUM_POOL_API_MAX_RETRY_AFTER_MS,
        Math.max(0, deadline - Date.now())
      )
    }
  }
  return Math.min(
    RAYDIUM_POOL_API_MAX_RETRY_AFTER_MS,
    RAYDIUM_POOL_API_RETRY_DELAY_MS * 2 ** attempt
  )
}

async function fetchRaydiumPoolPair(
  transport: NetworkTransport,
  first: PublicKey,
  second: PublicKey
): Promise<BasicPoolInfo[]> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await transport.fetch(
      raydiumPoolSearchUrl(first, second),
      {
        method: 'GET',
        headers: { accept: 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(RAYDIUM_POOL_API_TIMEOUT_MS)
      }
    )
    if (
      response.status === 429 &&
      attempt < RAYDIUM_POOL_API_MAX_ATTEMPTS - 1
    ) {
      const delay = raydiumRetryAfterMilliseconds(response, attempt)
      await response.arrayBuffer().catch(() => new ArrayBuffer(0))
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      continue
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => new ArrayBuffer(0))
      throw new Error(
        `Raydium pool discovery returned HTTP ${response.status}`
      )
    }
    const body: unknown = await response.json()
    return parseRaydiumPoolSearchResponse(body, first, second)
  }
}

function groupRaydiumPools(pools: readonly BasicPoolInfo[]): {
  ammPools: BasicPoolInfo[]
  clmmPools: BasicPoolInfo[]
  cpmmPools: BasicPoolInfo[]
} {
  const byVersion = new Map<number, Map<string, BasicPoolInfo>>([
    [4, new Map()],
    [6, new Map()],
    [7, new Map()]
  ])
  for (const pool of pools) {
    byVersion.get(pool.version)?.set(pool.id.toBase58(), pool)
  }
  return {
    ammPools: [...(byVersion.get(4)?.values() ?? [])],
    clmmPools: [...(byVersion.get(6)?.values() ?? [])],
    cpmmPools: [...(byVersion.get(7)?.values() ?? [])]
  }
}

export async function discoverRaydiumPoolBasics(
  transport: NetworkTransport,
  first: PublicKey,
  second: PublicKey
): Promise<ReturnType<typeof groupRaydiumPools>> {
  const failures: unknown[] = []
  // Prefer the executable one-hop path. Intermediate discovery is an
  // availability fallback, not a reason to fan out API calls before the
  // common route has even been checked.
  try {
    const direct = await fetchRaydiumPoolPair(transport, first, second)
    if (direct.length > 0) return groupRaydiumPools(direct)
  } catch (error) {
    failures.push(error)
  }

  const fallbackPools: BasicPoolInfo[] = []
  const candidates = SOLANA_SWAP_ASSETS.filter(
    (middle) => !middle.mint.equals(first) && !middle.mint.equals(second)
  )
  let nextIndex = 0
  const workers = Array.from(
    { length: Math.min(RAYDIUM_FALLBACK_CONCURRENCY, candidates.length) },
    async () => {
      while (nextIndex < candidates.length) {
        const middle = candidates[nextIndex]
        nextIndex += 1
        try {
          const [firstLeg, secondLeg] = await Promise.all([
            fetchRaydiumPoolPair(transport, first, middle.mint),
            fetchRaydiumPoolPair(transport, middle.mint, second)
          ])
          if (firstLeg.length > 0 && secondLeg.length > 0) {
            fallbackPools.push(...firstLeg, ...secondLeg)
          }
        } catch (error) {
          failures.push(error)
        }
      }
    }
  )
  await Promise.all(workers)
  if (fallbackPools.length === 0 && failures.length > 0) throw failures[0]
  return groupRaydiumPools(fallbackPools)
}

function poolVersion(pool: RaydiumRoute['poolInfoList'][number]): number {
  const value = (pool as unknown as { version?: unknown }).version
  if (value !== 4 && value !== 6 && value !== 7) {
    throw new Error('Raydium returned an unsupported pool version')
  }
  return value
}

function poolProgramId(version: number): PublicKey {
  const program = RAYDIUM_PROGRAM_VERSIONS.find(
    (candidate) => candidate.version === version
  )
  if (program) return program.programId
  throw new Error('Raydium pool version is unsupported')
}

function numericFeeRate(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (
    typeof value === 'object' &&
    value !== null &&
    'toString' in value
  ) {
    const parsed = Number(String(value))
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function poolFeeBasisPoints(
  pool: RaydiumRoute['poolInfoList'][number]
): number {
  const version = poolVersion(pool)
  if (version === 4) return 25
  const record = pool as unknown as {
    ammConfig?: { tradeFeeRate?: unknown }
    configInfo?: { tradeFeeRate?: unknown }
  }
  const numerator = numericFeeRate(
    version === 6
      ? record.ammConfig?.tradeFeeRate
      : record.configInfo?.tradeFeeRate
  )
  if (numerator === undefined || numerator < 0 || numerator > 1_000_000) {
    throw new Error('Raydium pool fee is outside official SDK bounds')
  }
  return numerator / 100
}

function effectiveFeeBasisPoints(route: RaydiumRoute): number {
  let remaining = 1
  for (const pool of route.poolInfoList) {
    remaining *= 1 - poolFeeBasisPoints(pool) / 10_000
  }
  return (1 - remaining) * 10_000
}

function routePoolAddresses(route: RaydiumRoute): string[] {
  return route.poolInfoList.map((pool) => String(pool.id))
}

function sameRoute(route: RaydiumRoute, expected: readonly string[]): boolean {
  const actual = routePoolAddresses(route)
  return (
    actual.length === expected.length &&
    actual.every((address, index) => address === expected[index])
  )
}

function raydiumPublicRoute(
  route: RaydiumRoute,
  fromAsset: SolanaSwapAsset,
  toAsset: SolanaSwapAsset
) {
  const middleMint =
    route.routeType === 'route' ? route.middleToken.mint.toBase58() : undefined
  const middle = middleMint
    ? SOLANA_SWAP_ASSETS.find((asset) => asset.mint.toBase58() === middleMint)
    : undefined
  const symbols = middle
    ? [fromAsset.symbol, middle.symbol, toAsset.symbol]
    : [fromAsset.symbol, toAsset.symbol]
  return route.poolInfoList.map((pool, index) => ({
    poolAddress: String(pool.id),
    tokenInSymbol: symbols[index] ?? fromAsset.symbol,
    tokenOutSymbol: symbols[index + 1] ?? toAsset.symbol,
    feeBasisPoints: poolFeeBasisPoints(pool)
  }))
}

function amountOut(route: RaydiumRoute): bigint {
  return BigInt(route.amountOut.amount.raw.toString(10))
}

export class RaydiumSwapAdapter implements SolanaSwapVenueAdapter {
  readonly id = 'raydium' as const
  readonly #transport: NetworkTransport
  readonly #poolCache = new Map<string, {
    readonly expiresAt: number
    readonly value: ReturnType<typeof discoverRaydiumPoolBasics>
  }>()
  readonly #clientCache = new Map<string, {
    readonly expiresAt: number
    readonly value: Promise<Raydium>
  }>()

  constructor(transport: NetworkTransport) {
    this.#transport = transport
  }

  supports(fromAsset: SolanaSwapAsset, toAsset: SolanaSwapAsset): boolean {
    return fromAsset.optionId !== toAsset.optionId
  }

  async quoteExactInput(
    connection: Connection,
    owner: string,
    fromAsset: SolanaSwapAsset,
    toAsset: SolanaSwapAsset,
    inputAmount: bigint
  ): Promise<SolanaVenueQuote> {
    if (!this.supports(fromAsset, toAsset)) {
      throw new Error('Raydium needs two different Solana assets')
    }
    if (inputAmount <= 0n) throw new Error('The Raydium amount must be positive')
    const computed = await this.#computeRoutes(
      connection,
      owner,
      fromAsset,
      toAsset,
      inputAmount,
      0,
      true
    )
    const best = computed.routes[0]
    if (!best) throw new Error('Raydium found no executable route for this pair')
    const output = amountOut(best)
    if (output <= 0n) throw new Error('Raydium returned no swap output')
    const referenceAmountIn = computed.referenceAmountIn ?? inputAmount
    const referenceRoute =
      referenceAmountIn < inputAmount
        ? computed.referenceRoutes?.find((route) =>
            sameRoute(route, routePoolAddresses(best))
          )
        : best
    if (!referenceRoute) {
      throw new Error('Raydium could not verify price impact for the selected route')
    }
    const referenceAmountOut = amountOut(referenceRoute)
    const wrappedSolMint = WRAPPED_SOL_MINT.toBase58()
    const middleMint =
      best.routeType === 'route'
        ? best.middleToken.mint.toBase58()
        : undefined
    const associatedTokenAccountMints = [
      ...(middleMint && middleMint !== wrappedSolMint ? [middleMint] : []),
      ...(!toAsset.native ? [toAsset.mint.toBase58()] : [])
    ].filter((mint, index, values) => values.indexOf(mint) === index)
    return {
      providerId: this.id,
      deploymentId: RAYDIUM_DEPLOYMENT_ID,
      fromAsset,
      toAsset,
      amountIn: inputAmount,
      amountOut: output,
      route: {
        kind: 'raydium-route',
        poolAddresses: routePoolAddresses(best),
        programIds: best.poolInfoList.map((pool) =>
          poolProgramId(poolVersion(pool)).toBase58()
        ),
        associatedTokenAccountMints,
        temporaryWrappedSol:
          fromAsset.native ||
          toAsset.native ||
          middleMint === wrappedSolMint,
        publicRoute: raydiumPublicRoute(best, fromAsset, toAsset)
      },
      protocolFeeBasisPoints: effectiveFeeBasisPoints(best),
      priceImpactBasisPoints: estimatePriceImpactBasisPoints(
        inputAmount,
        output,
        referenceAmountIn,
        referenceAmountOut
      ),
      computeUnitEstimate: best.routeType === 'route' ? 650_000 : 450_000,
      quoteSlot: computed.quoteSlot
    }
  }

  async prepare(
    request: PrepareSolanaVenueSwapRequest
  ): Promise<PreparedSolanaVenueSwap> {
    if (
      request.quote.providerId !== this.id ||
      request.quote.deploymentId !== RAYDIUM_DEPLOYMENT_ID ||
      request.quote.route.kind !== 'raydium-route'
    ) {
      throw new Error('The quote does not match a supported Raydium route')
    }
    const computed = await this.#computeRoutes(
      request.connection,
      request.owner,
      request.quote.fromAsset,
      request.quote.toAsset,
      request.quote.amountIn,
      request.slippageBasisPoints / 10_000
    )
    const fresh = computed.routes.find((route) =>
      sameRoute(route, request.quote.route.poolAddresses)
    )
    if (!fresh || amountOut(fresh) < request.amountOutMinimum) {
      throw new Error('The Raydium route moved beyond the selected slippage limit')
    }
    if (fresh.minAmountOut.fee !== undefined) {
      throw new Error('Raydium transfer-fee output is unsupported in this version')
    }
    const exactMinimum: RaydiumRoute = {
      ...fresh,
      minAmountOut: {
        ...fresh.minAmountOut,
        amount: new TokenAmount(
          fresh.minAmountOut.amount.token,
          request.amountOutMinimum.toString()
        )
      }
    }
    const poolKeys = await computed.raydium.tradeV2.computePoolToPoolKeys({
      pools: exactMinimum.poolInfoList,
      ammRpcData: computed.data.ammPoolsRpcInfo,
      clmmRpcData: computed.data.clmmPoolsRpcInfo
    })
    const microLamports = Math.max(
      0,
      Math.ceil(
        (request.priorityFeeLamports * 1_000_000) /
          request.quote.computeUnitEstimate
      )
    )
    const built = await computed.raydium.tradeV2.swap({
      routeProgram: Router,
      txVersion: TxVersion.LEGACY,
      swapInfo: exactMinimum,
      swapPoolKeys: poolKeys,
      ownerInfo: {
        associatedOnly: true,
        checkCreateATAOwner: true
      },
      computeBudgetConfig: {
        units: request.quote.computeUnitEstimate,
        microLamports
      }
    })
    if (built.transactions.length !== 1 || built.signers.length !== 1) {
      throw new Error(
        'Raydium requires multiple transactions for this route; ARX V1 rejects non-atomic setup sequences'
      )
    }
    const transaction = built.transactions[0]
    if (!(transaction instanceof Transaction)) {
      throw new Error('Raydium built an unsupported versioned transaction')
    }
    const latestBlockhash = await request.connection.getLatestBlockhash(
      'confirmed'
    )
    transaction.feePayer = new PublicKey(request.owner)
    transaction.recentBlockhash = latestBlockhash.blockhash
    return {
      providerId: this.id,
      deploymentId: request.quote.deploymentId,
      owner: request.owner,
      fromAsset: request.quote.fromAsset,
      toAsset: request.quote.toAsset,
      amountIn: request.quote.amountIn,
      amountOutQuoted: amountOut(fresh),
      amountOutMinimum: request.amountOutMinimum,
      route: request.quote.route,
      computeUnitEstimate: request.quote.computeUnitEstimate,
      transaction,
      auxiliarySigners: built.signers[0],
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight
    }
  }

  async #pools(
    first: PublicKey,
    second: PublicKey
  ): Promise<Awaited<ReturnType<typeof discoverRaydiumPoolBasics>>> {
    const cacheKey = [first.toBase58(), second.toBase58()].sort().join(':')
    const cached = this.#poolCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return await cached.value
    }
    const value = discoverRaydiumPoolBasics(this.#transport, first, second)
    this.#poolCache.set(cacheKey, {
      expiresAt: Date.now() + POOL_CACHE_TTL_MS,
      value
    })
    try {
      return await value
    } catch (error) {
      if (this.#poolCache.get(cacheKey)?.value === value) {
        this.#poolCache.delete(cacheKey)
      }
      throw error
    }
  }

  async #client(connection: Connection, owner: PublicKey): Promise<Raydium> {
    const now = Date.now()
    for (const [key, entry] of this.#clientCache) {
      if (entry.expiresAt <= now) this.#clientCache.delete(key)
    }
    const cacheKey = `${owner.toBase58()}:${connection.rpcEndpoint}`
    const cached = this.#clientCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      const raydium = await cached.value
      raydium.setConnection(connection)
      return raydium
    }
    if (this.#clientCache.size >= RAYDIUM_CLIENT_CACHE_MAX_ENTRIES) {
      const oldest = this.#clientCache.keys().next().value
      if (oldest !== undefined) this.#clientCache.delete(oldest)
    }
    const value = Raydium.load({
      connection,
      owner,
      cluster: 'mainnet',
      disableFeatureCheck: true,
      disableLoadToken: true,
      blockhashCommitment: 'confirmed',
      loopMultiTxStatus: false
    })
    this.#clientCache.set(cacheKey, {
      expiresAt: now + RAYDIUM_CLIENT_CACHE_TTL_MS,
      value
    })
    try {
      const raydium = await value
      raydium.setConnection(connection)
      return raydium
    } catch (error) {
      if (this.#clientCache.get(cacheKey)?.value === value) {
        this.#clientCache.delete(cacheKey)
      }
      throw error
    }
  }

  async #computeRoutes(
    connection: Connection,
    ownerValue: string,
    fromAsset: SolanaSwapAsset,
    toAsset: SolanaSwapAsset,
    inputAmount: bigint,
    slippage: number,
    includeReference = false
  ): Promise<ComputedRaydiumRoutes> {
    const owner = new PublicKey(ownerValue)
    const [raydium, pools] = await Promise.all([
      this.#client(connection, owner),
      this.#pools(fromAsset.mint, toAsset.mint)
    ])
    const routeBasics = raydium.tradeV2.getAllRoute({
      inputMint: fromAsset.mint,
      outputMint: toAsset.mint,
      ...pools
    })
    const data = await raydium.tradeV2.fetchSwapRoutesData({
      routes: routeBasics,
      inputMint: fromAsset.mint,
      outputMint: toAsset.mint
    })
    const inputMint = fromAsset.mint.toBase58()
    const outputMint = toAsset.mint.toBase58()
    const inputMintInfo = data.mintInfos[inputMint]
    const outputMintInfo = data.mintInfos[outputMint]
    if (!inputMintInfo || !outputMintInfo) {
      throw new Error('Raydium could not verify the selected mint accounts')
    }
    const allowedTokenPrograms = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]
    if (
      !allowedTokenPrograms.some((program) =>
        program.equals(inputMintInfo.programId)
      ) ||
      !allowedTokenPrograms.some((program) =>
        program.equals(outputMintInfo.programId)
      )
    ) {
      throw new Error('Raydium mint uses an unsupported token program')
    }
    const quoteSlot = await connection.getSlot('confirmed')
    const [epochInfo, blockTimestampValue] = await Promise.all([
      connection.getEpochInfo('confirmed'),
      connection.getBlockTime(quoteSlot)
    ])
    const blockTimestamp = blockTimestampValue ?? Math.floor(Date.now() / 1_000)
    const directPath = routeBasics.directPath
      .map(
        (pool) =>
          data.ammSimulateCache[pool.id.toBase58()] ??
          data.computeClmmPoolInfo[pool.id.toBase58()] ??
          data.computeCpmmData[pool.id.toBase58()]
      )
      .filter((pool): pool is NonNullable<typeof pool> => pool !== undefined)
    const inputToken = new Token({
      mint: inputMint,
      decimals: inputMintInfo.decimals,
      isToken2022: inputMintInfo.programId.equals(TOKEN_2022_PROGRAM_ID)
    })
    const outputToken = toApiV3Token({
      ...outputMintInfo,
      programId: outputMintInfo.programId.toBase58(),
      address: outputMint,
      freezeAuthority: undefined,
      mintAuthority: undefined,
      extensions: {
        feeConfig: toFeeConfig(outputMintInfo.feeConfig)
      }
    })
    const compute = (amount: bigint): readonly RaydiumRoute[] =>
      raydium.tradeV2.getAllRouteComputeAmountOut({
        inputTokenAmount: new TokenAmount(inputToken, amount.toString()),
        directPath,
        routePathDict: data.routePathDict,
        simulateCache: data.ammSimulateCache,
        tickCache: data.computePoolTickData,
        mintInfos: data.mintInfos,
        outputToken,
        chainTime: blockTimestamp,
        slippage,
        epochInfo,
        blockTimestamp
      })
    const routes = compute(inputAmount)
    const referenceAmountIn = includeReference
      ? priceImpactReferenceAmount(inputAmount, fromAsset.decimals)
      : undefined
    const referenceRoutes =
      referenceAmountIn !== undefined && referenceAmountIn < inputAmount
        ? compute(referenceAmountIn)
        : undefined
    return {
      raydium,
      data,
      routes,
      ...(referenceAmountIn === undefined ? {} : { referenceAmountIn }),
      ...(referenceRoutes === undefined ? {} : { referenceRoutes }),
      quoteSlot
    }
  }
}
