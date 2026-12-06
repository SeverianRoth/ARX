import { BN } from '@coral-xyz/anchor'
import {
  Percentage,
  ReadOnlyWallet,
  resolveOrCreateATAs,
  TransactionBuilder,
  ZERO
} from '@orca-so/common-sdk'
import {
  buildWhirlpoolClient,
  IGNORE_CACHE,
  ORCA_SUPPORTED_TICK_SPACINGS,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  ORCA_WHIRLPOOL_PROGRAM_ID_IMMUTABLE,
  ORCA_WHIRLPOOLS_CONFIG,
  ORCA_WHIRLPOOLS_CONFIG_IMMUTABLE,
  ParsableTickArray,
  ParsableWhirlpool,
  PDAUtil,
  PREFER_CACHE,
  PoolUtil,
  SwapDirection,
  SwapUtils,
  swapQuoteByInputToken,
  twoHopSwapQuoteFromSwapQuotes,
  WhirlpoolContext,
  WhirlpoolIx,
  type SwapQuote,
  type Whirlpool,
  type WhirlpoolData
} from '@orca-so/whirlpools-sdk'
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  unpackAccount
} from '@solana/spl-token'
import {
  PublicKey,
  Transaction,
  type AccountInfo,
  type Connection
} from '@solana/web3.js'

import type { SolanaSwapAsset } from './solanaSwapConfig'
import { SOLANA_SWAP_ASSETS } from './solanaSwapConfig'
import type {
  PrepareSolanaVenueSwapRequest,
  PreparedSolanaVenueSwap,
  SolanaSwapVenueAdapter,
  SolanaVenueQuote,
  SolanaVenueRoute
} from './solanaSwapTypes'
import {
  estimatePriceImpactBasisPoints,
  priceImpactReferenceAmount
} from './uniswapV3Math'
import { isRetryableSolanaRpcError } from '../wallet/solanaRpc'

const ORCA_DIRECT_COMPUTE_UNITS = 350_000
const ORCA_TWO_HOP_COMPUTE_UNITS = 650_000
const ORCA_MAX_POOLS_PER_PAIR = 3
const ORCA_CONTEXT_CACHE_TTL_MS = 5 * 60_000
const ORCA_CONTEXT_CACHE_MAX_ENTRIES = 16
const ORCA_POOL_QUOTE_CONCURRENCY = 3
const ORCA_TWO_HOP_CONCURRENCY = 2
const ORCA_DEPLOYMENT_ID =
  'orca-whirlpools-sdk-0.21.0-54f7fd53'

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const limit = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex
        nextIndex += 1
        results[index] = await worker(items[index])
      }
    })
  )
  return results
}

interface OrcaDeployment {
  readonly programId: PublicKey
  readonly config: PublicKey
}

interface OrcaPoolLeg {
  readonly deployment: OrcaDeployment
  readonly address: PublicKey
  readonly pool: Whirlpool
  readonly fetcher: WhirlpoolContext['fetcher']
  readonly fromAsset: SolanaSwapAsset
  readonly toAsset: SolanaSwapAsset
  readonly quote: SwapQuote
}

interface OrcaDirectCandidate {
  readonly kind: 'direct'
  readonly deployment: OrcaDeployment
  readonly legs: readonly [OrcaPoolLeg]
}

interface OrcaTwoHopCandidate {
  readonly kind: 'two-hop'
  readonly deployment: OrcaDeployment
  readonly intermediateAsset: SolanaSwapAsset
  readonly legs: readonly [OrcaPoolLeg, OrcaPoolLeg]
}

type OrcaRouteCandidate = OrcaDirectCandidate | OrcaTwoHopCandidate

const ORCA_DEPLOYMENTS: readonly OrcaDeployment[] = Object.freeze([
  Object.freeze({
    programId: ORCA_WHIRLPOOL_PROGRAM_ID,
    config: ORCA_WHIRLPOOLS_CONFIG
  }),
  Object.freeze({
    programId: ORCA_WHIRLPOOL_PROGRAM_ID_IMMUTABLE,
    config: ORCA_WHIRLPOOLS_CONFIG_IMMUTABLE
  })
])

function bn(value: bigint): BN {
  return new BN(value.toString())
}

function toBigInt(value: BN): bigint {
  return BigInt(value.toString(10))
}

function contextFor(
  connection: Connection,
  owner: PublicKey,
  programId: PublicKey
): WhirlpoolContext {
  return WhirlpoolContext.from(
    connection,
    new ReadOnlyWallet(owner),
    undefined,
    undefined,
    {
      userDefaultBuildOptions: {
        maxSupportedTransactionVersion: 'legacy',
        blockhashCommitment: 'confirmed',
        computeBudgetOption: { type: 'none' }
      },
      userDefaultConfirmCommitment: 'confirmed',
      accountResolverOptions: {
        createWrappedSolAccountMethod: 'keypair',
        allowPDAOwnerAddress: false
      }
    },
    programId
  )
}

function assertPoolData(
  address: PublicKey,
  account: AccountInfo<Buffer>,
  deployment: OrcaDeployment,
  fromAsset: SolanaSwapAsset,
  toAsset: SolanaSwapAsset
): WhirlpoolData {
  if (!account.owner.equals(deployment.programId)) {
    throw new Error('Orca pool is owned by an unexpected program')
  }
  const parsed = ParsableWhirlpool.parse(address, account)
  if (
    !parsed ||
    !parsed.whirlpoolsConfig.equals(deployment.config) ||
    !(
      (parsed.tokenMintA.equals(fromAsset.mint) &&
        parsed.tokenMintB.equals(toAsset.mint)) ||
      (parsed.tokenMintA.equals(toAsset.mint) &&
        parsed.tokenMintB.equals(fromAsset.mint))
    )
  ) {
    throw new Error('Orca pool state does not match the selected pair')
  }
  if (parsed.liquidity.isZero()) {
    throw new Error('Orca pool has no active liquidity')
  }
  return parsed
}

export function deriveOrcaWhirlpoolAddresses(
  deployment: {
    readonly programId: PublicKey
    readonly config: PublicKey
  },
  fromMint: PublicKey,
  toMint: PublicKey
): readonly PublicKey[] {
  const [orderedMintA, orderedMintB] = PoolUtil.orderMints(
    fromMint,
    toMint
  )
  const mintA = new PublicKey(orderedMintA)
  const mintB = new PublicKey(orderedMintB)
  return ORCA_SUPPORTED_TICK_SPACINGS.map((tickSpacing) =>
    PDAUtil.getWhirlpool(
      deployment.programId,
      deployment.config,
      mintA,
      mintB,
      tickSpacing
    ).publicKey
  )
}

export function limitOrcaPoolCandidates<
  T extends { readonly data: { readonly liquidity: BN } }
>(candidates: readonly T[]): T[] {
  return [...candidates]
    .sort((left, right) => right.data.liquidity.cmp(left.data.liquidity))
    .slice(0, ORCA_MAX_POOLS_PER_PAIR)
}

async function discoverPools(
  connection: Connection,
  deployment: OrcaDeployment,
  fromAsset: SolanaSwapAsset,
  toAsset: SolanaSwapAsset
): Promise<readonly {
  address: PublicKey
  account: AccountInfo<Buffer>
  data: WhirlpoolData
}[]> {
  const addresses = deriveOrcaWhirlpoolAddresses(
    deployment,
    fromAsset.mint,
    toAsset.mint
  )
  const accounts = await connection.getMultipleAccountsInfo(
    [...addresses],
    'confirmed'
  )
  const unique = new Map<
    string,
    {
      address: PublicKey
      account: AccountInfo<Buffer>
      data: WhirlpoolData
    }
  >()
  for (let index = 0; index < addresses.length; index += 1) {
    const account = accounts[index]
    if (!account) continue
    const address = addresses[index]
    try {
      const data = assertPoolData(
        address,
        account,
        deployment,
        fromAsset,
        toAsset
      )
      unique.set(address.toBase58(), {
        address,
        account,
        data
      })
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'Orca pool has no active liquidity'
      ) {
        continue
      }
      throw error
    }
  }
  return limitOrcaPoolCandidates([...unique.values()])
}

async function quotePool(
  candidate: Pick<OrcaPoolLeg, 'deployment' | 'pool' | 'fetcher'>,
  fromAsset: SolanaSwapAsset,
  amountIn: bigint,
  slippageBasisPoints: number,
  fetchOption = PREFER_CACHE
): Promise<SwapQuote> {
  return swapQuoteByInputToken(
    candidate.pool,
    fromAsset.mint,
    bn(amountIn),
    Percentage.fromFraction(slippageBasisPoints, 10_000),
    candidate.deployment.programId,
    candidate.fetcher,
    fetchOption
  )
}

async function quoteLegs(
  connection: Connection,
  context: WhirlpoolContext,
  client: ReturnType<typeof buildWhirlpoolClient>,
  deployment: OrcaDeployment,
  fromAsset: SolanaSwapAsset,
  toAsset: SolanaSwapAsset,
  amountIn: bigint,
  slippageBasisPoints = 0
): Promise<readonly OrcaPoolLeg[]> {
  const discovered = await discoverPools(
    connection,
    deployment,
    fromAsset,
    toAsset
  )
  if (discovered.length === 0) return []
  context.fetcher.populateCache(
    new Map(
      discovered.map(({ address, data }) => [address.toBase58(), data])
    ),
    ParsableWhirlpool,
    Date.now()
  )
  const pools = await client.getPools(
    discovered.map(({ address }) => address),
    PREFER_CACHE
  )
  await SwapUtils.getBatchTickArrays(
    deployment.programId,
    context.fetcher,
    pools.map((pool) => {
      const data = pool.getData()
      const direction = SwapUtils.getSwapDirection(
        data,
        fromAsset.mint,
        true
      )
      if (direction === undefined) {
        throw new Error('Orca pool direction does not match the selected pair')
      }
      return {
        whirlpoolAddress: pool.getAddress(),
        aToB: direction === SwapDirection.AtoB,
        tickCurrentIndex: data.tickCurrentIndex,
        tickSpacing: data.tickSpacing
      }
    }),
    IGNORE_CACHE
  )
  const settled = await mapWithConcurrency(
    pools,
    ORCA_POOL_QUOTE_CONCURRENCY,
    async (pool): Promise<OrcaPoolLeg | undefined> => {
      try {
        const address = pool.getAddress()
        const base = {
          deployment,
          address,
          pool,
          fetcher: context.fetcher,
          fromAsset,
          toAsset
        }
        const quote = await quotePool(
          base,
          fromAsset,
          amountIn,
          slippageBasisPoints,
          PREFER_CACHE
        )
        return { ...base, quote }
      } catch (error) {
        if (isRetryableSolanaRpcError(error)) throw error
        // A stale/unquotable pool must not suppress other canonical pools.
        return undefined
      }
    }
  )
  return settled.filter((leg): leg is OrcaPoolLeg => leg !== undefined)
}

function bestLeg(legs: readonly OrcaPoolLeg[]): OrcaPoolLeg | undefined {
  return legs.reduce<OrcaPoolLeg | undefined>(
    (best, leg) =>
      !best || leg.quote.estimatedAmountOut.gt(best.quote.estimatedAmountOut)
        ? leg
        : best,
    undefined
  )
}

function candidateAmountOut(candidate: OrcaRouteCandidate): bigint {
  return toBigInt(candidate.legs.at(-1)!.quote.estimatedAmountOut)
}

function quoteFeeBasisPoints(quote: SwapQuote): number {
  const basisPoints = Math.ceil(quote.estimatedFeeRateMax / 100)
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000) {
    throw new Error('Orca returned an invalid swap fee rate')
  }
  return basisPoints
}

function aggregateFeeBasisPoints(candidate: OrcaRouteCandidate): number {
  let retained = 10_000n
  for (const leg of candidate.legs) {
    retained =
      (retained * BigInt(10_000 - quoteFeeBasisPoints(leg.quote))) / 10_000n
  }
  return 10_000 - Number(retained)
}

function publicRoute(candidate: OrcaRouteCandidate) {
  return candidate.legs.map((leg) => ({
    poolAddress: leg.address.toBase58(),
    tokenInSymbol: leg.fromAsset.symbol,
    tokenOutSymbol: leg.toAsset.symbol,
    feeBasisPoints: quoteFeeBasisPoints(leg.quote)
  }))
}

function tickArrays(quote: SwapQuote): string[] {
  return [
    quote.tickArray0,
    quote.tickArray1,
    quote.tickArray2,
    ...(quote.supplementalTickArrays ?? [])
  ].map((address) => address.toBase58())
}

function twoHopMetadata(
  candidate: OrcaTwoHopCandidate
): Pick<
  SolanaVenueRoute,
  | 'aToBByHop'
  | 'intermediateMint'
  | 'tickArrayAddressesByHop'
  | 'oracleAddresses'
  | 'poolVaultAddresses'
  | 'sqrtPriceLimits'
> {
  const [first, second] = candidate.legs
  const firstData = first.pool.getData()
  const secondData = second.pool.getData()
  const firstInputVault = first.quote.aToB
    ? firstData.tokenVaultA
    : firstData.tokenVaultB
  const firstIntermediateVault = first.quote.aToB
    ? firstData.tokenVaultB
    : firstData.tokenVaultA
  const secondIntermediateVault = second.quote.aToB
    ? secondData.tokenVaultA
    : secondData.tokenVaultB
  const secondOutputVault = second.quote.aToB
    ? secondData.tokenVaultB
    : secondData.tokenVaultA
  return {
    aToBByHop: [first.quote.aToB, second.quote.aToB],
    intermediateMint: candidate.intermediateAsset.mint.toBase58(),
    tickArrayAddressesByHop: [
      tickArrays(first.quote),
      tickArrays(second.quote)
    ],
    oracleAddresses: [
      PDAUtil.getOracle(candidate.deployment.programId, first.address).publicKey.toBase58(),
      PDAUtil.getOracle(candidate.deployment.programId, second.address).publicKey.toBase58()
    ],
    poolVaultAddresses: [
      firstInputVault.toBase58(),
      firstIntermediateVault.toBase58(),
      secondIntermediateVault.toBase58(),
      secondOutputVault.toBase58()
    ],
    sqrtPriceLimits: [
      first.quote.sqrtPriceLimit.toString(10),
      second.quote.sqrtPriceLimit.toString(10)
    ]
  }
}

function routeForCandidate(
  candidate: OrcaRouteCandidate,
  toAsset: SolanaSwapAsset
): SolanaVenueRoute {
  const base = {
    kind: 'orca-whirlpool' as const,
    poolAddresses: candidate.legs.map((leg) => leg.address.toBase58()),
    programIds: candidate.legs.map(() =>
      candidate.deployment.programId.toBase58()
    ),
    associatedTokenAccountMints: toAsset.native
      ? []
      : [toAsset.mint.toBase58()],
    temporaryWrappedSol:
      candidate.legs[0].fromAsset.native || toAsset.native,
    publicRoute: publicRoute(candidate)
  }
  return candidate.kind === 'direct'
    ? { ...base, aToB: candidate.legs[0].quote.aToB }
    : { ...base, ...twoHopMetadata(candidate) }
}

async function quoteCandidateAmount(
  candidate: OrcaRouteCandidate,
  amountIn: bigint
): Promise<bigint> {
  if (candidate.kind === 'direct') {
    return toBigInt(
      (
        await quotePool(
          candidate.legs[0],
          candidate.legs[0].fromAsset,
          amountIn,
          0
        )
      ).estimatedAmountOut
    )
  }
  const first = await quotePool(
    candidate.legs[0],
    candidate.legs[0].fromAsset,
    amountIn,
    0
  )
  const second = await quotePool(
    candidate.legs[1],
    candidate.intermediateAsset,
    toBigInt(first.estimatedAmountOut),
    0
  )
  return toBigInt(second.estimatedAmountOut)
}

async function assertClassicMints(
  connection: Connection,
  mints: readonly PublicKey[]
): Promise<void> {
  const unique = [...new Map(mints.map((mint) => [mint.toBase58(), mint])).values()]
  const accounts = await connection.getMultipleAccountsInfo(unique, 'confirmed')
  accounts.forEach((account, index) => {
    if (
      !account ||
      !account.owner.equals(TOKEN_PROGRAM_ID) ||
      account.data.length !== MINT_SIZE
    ) {
      throw new Error(
        `Orca two-hop mint ${unique[index].toBase58()} is not a classic SPL mint`
      )
    }
  })
}

async function assertPoolVaults(
  connection: Connection,
  candidate: OrcaTwoHopCandidate,
  route: SolanaVenueRoute
): Promise<void> {
  const vaults = route.poolVaultAddresses
  if (!vaults || vaults.length !== 4) {
    throw new Error('Orca two-hop route omitted its exact pool vaults')
  }
  const expected = [
    {
      address: new PublicKey(vaults[0]),
      mint: candidate.legs[0].fromAsset.mint,
      owner: candidate.legs[0].address
    },
    {
      address: new PublicKey(vaults[1]),
      mint: candidate.intermediateAsset.mint,
      owner: candidate.legs[0].address
    },
    {
      address: new PublicKey(vaults[2]),
      mint: candidate.intermediateAsset.mint,
      owner: candidate.legs[1].address
    },
    {
      address: new PublicKey(vaults[3]),
      mint: candidate.legs[1].toAsset.mint,
      owner: candidate.legs[1].address
    }
  ]
  const accounts = await connection.getMultipleAccountsInfo(
    expected.map((item) => item.address),
    'confirmed'
  )
  accounts.forEach((account, index) => {
    if (!account || !account.owner.equals(TOKEN_PROGRAM_ID)) {
      throw new Error('Orca two-hop route has an invalid pool vault account')
    }
    const decoded = unpackAccount(
      expected[index].address,
      account,
      TOKEN_PROGRAM_ID
    )
    if (
      !decoded.mint.equals(expected[index].mint) ||
      !decoded.owner.equals(expected[index].owner)
    ) {
      throw new Error('Orca two-hop pool vault changed mint or owner')
    }
  })
}

async function assertTickArrays(
  connection: Connection,
  candidate: OrcaTwoHopCandidate,
  route: SolanaVenueRoute
): Promise<void> {
  const byHop = route.tickArrayAddressesByHop
  if (!byHop || byHop.length !== 2 || byHop.some((hop) => hop.length < 3)) {
    throw new Error('Orca two-hop route omitted its exact tick arrays')
  }
  for (const [index, addresses] of byHop.entries()) {
    const pool = candidate.legs[index].address
    const keys = addresses.map((address) => new PublicKey(address))
    const accounts = await connection.getMultipleAccountsInfo(keys, 'confirmed')
    accounts.forEach((account, accountIndex) => {
      if (!account || !account.owner.equals(candidate.deployment.programId)) {
        throw new Error('Orca two-hop tick array has an unexpected owner')
      }
      const parsed = ParsableTickArray.parse(keys[accountIndex], account)
      if (
        !parsed ||
        !parsed.whirlpool.equals(pool) ||
        !PDAUtil.getTickArray(
          candidate.deployment.programId,
          pool,
          parsed.startTickIndex
        ).publicKey.equals(keys[accountIndex])
      ) {
        throw new Error('Orca two-hop tick array is not canonical for its pool')
      }
    })
  }
}

async function assertTwoHopAccounts(
  connection: Connection,
  candidate: OrcaTwoHopCandidate,
  route: SolanaVenueRoute
): Promise<void> {
  const program = await connection.getAccountInfo(
    candidate.deployment.programId,
    'confirmed'
  )
  if (!program?.executable) {
    throw new Error('The configured Orca Whirlpool program is not executable')
  }
  await Promise.all([
    assertClassicMints(connection, [
      candidate.legs[0].fromAsset.mint,
      candidate.intermediateAsset.mint,
      candidate.legs[1].toAsset.mint
    ]),
    assertPoolVaults(connection, candidate, route),
    assertTickArrays(connection, candidate, route)
  ])
}

function assertPublicRouteFees(
  previous: SolanaVenueRoute,
  candidate: OrcaRouteCandidate
): void {
  const fresh = publicRoute(candidate)
  if (
    previous.publicRoute.length !== fresh.length ||
    fresh.some(
      (hop, index) =>
        previous.publicRoute[index]?.poolAddress !== hop.poolAddress ||
        previous.publicRoute[index]?.tokenInSymbol !== hop.tokenInSymbol ||
        previous.publicRoute[index]?.tokenOutSymbol !== hop.tokenOutSymbol ||
        previous.publicRoute[index]?.feeBasisPoints !== hop.feeBasisPoints
    )
  ) {
    throw new Error('The Orca pool fee changed; request a fresh quote')
  }
}

interface CachedOrcaClient {
  readonly context: WhirlpoolContext
  readonly client: ReturnType<typeof buildWhirlpoolClient>
  readonly setConnection: (next: Connection) => void
  readonly expiresAt: number
}

export class OrcaWhirlpoolAdapter implements SolanaSwapVenueAdapter {
  readonly id = 'orca' as const
  readonly #clientCache = new Map<string, CachedOrcaClient>()

  #clientFor(
    connection: Connection,
    owner: PublicKey,
    programId: PublicKey
  ): {
    readonly context: WhirlpoolContext
    readonly client: ReturnType<typeof buildWhirlpoolClient>
  } {
    const now = Date.now()
    for (const [key, entry] of this.#clientCache) {
      if (entry.expiresAt <= now) this.#clientCache.delete(key)
    }
    const cacheKey = `${owner.toBase58()}:${programId.toBase58()}:${connection.rpcEndpoint}`
    const cached = this.#clientCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      cached.setConnection(connection)
      return { context: cached.context, client: cached.client }
    }
    if (this.#clientCache.size >= ORCA_CONTEXT_CACHE_MAX_ENTRIES) {
      const oldest = this.#clientCache.keys().next().value
      if (oldest !== undefined) this.#clientCache.delete(oldest)
    }
    let activeConnection = connection
    const proxiedConnection = new Proxy(connection, {
      get(_target, property) {
        const value = Reflect.get(activeConnection, property, activeConnection)
        return typeof value === 'function'
          ? value.bind(activeConnection)
          : value
      }
    })
    const context = contextFor(proxiedConnection, owner, programId)
    const client = buildWhirlpoolClient(context)
    this.#clientCache.set(cacheKey, {
      context,
      client,
      setConnection: (next) => {
        activeConnection = next
      },
      expiresAt: now + ORCA_CONTEXT_CACHE_TTL_MS
    })
    return { context, client }
  }

  supports(fromAsset: SolanaSwapAsset, toAsset: SolanaSwapAsset): boolean {
    return fromAsset.optionId !== toAsset.optionId
  }

  async quoteExactInput(
    connection: Connection,
    ownerValue: string,
    fromAsset: SolanaSwapAsset,
    toAsset: SolanaSwapAsset,
    amountIn: bigint
  ): Promise<SolanaVenueQuote> {
    if (!this.supports(fromAsset, toAsset)) {
      throw new Error('Orca needs two different Solana assets')
    }
    if (amountIn <= 0n) throw new Error('The Orca amount must be positive')
    const owner = new PublicKey(ownerValue)
    const candidates: OrcaRouteCandidate[] = []
    // A valid direct Whirlpool is immediately usable. Searching every legacy
    // deployment and two-hop combination first only adds RPC load and can make
    // the visible quote expire behind unrelated fallback work.
    for (const deployment of ORCA_DEPLOYMENTS) {
      const { context, client } = this.#clientFor(
        connection,
        owner,
        deployment.programId
      )
      const directLegs = await quoteLegs(
        connection,
        context,
        client,
        deployment,
        fromAsset,
        toAsset,
        amountIn
      )
      candidates.push(
        ...directLegs.map(
          (leg): OrcaDirectCandidate => ({
            kind: 'direct',
            deployment,
            legs: [leg]
          })
        )
      )
      if (directLegs.length > 0) break
    }
    if (candidates.length === 0) {
      const intermediates = SOLANA_SWAP_ASSETS.filter(
        (intermediateAsset) =>
          intermediateAsset.optionId !== fromAsset.optionId &&
          intermediateAsset.optionId !== toAsset.optionId
      )
      for (const deployment of ORCA_DEPLOYMENTS) {
        const { context, client } = this.#clientFor(
          connection,
          owner,
          deployment.programId
        )
        const twoHopGroups = await mapWithConcurrency(
          intermediates,
          ORCA_TWO_HOP_CONCURRENCY,
          async (intermediateAsset): Promise<OrcaTwoHopCandidate[]> => {
            const first = bestLeg(
              await quoteLegs(
                connection,
                context,
                client,
                deployment,
                fromAsset,
                intermediateAsset,
                amountIn
              )
            )
            if (!first) return []
            const secondLegs = await quoteLegs(
              connection,
              context,
              client,
              deployment,
              intermediateAsset,
              toAsset,
              toBigInt(first.quote.estimatedAmountOut)
            )
            const matched: OrcaTwoHopCandidate[] = []
            for (const second of secondLegs) {
              if (first.address.equals(second.address)) continue
              matched.push({
                kind: 'two-hop',
                deployment,
                intermediateAsset,
                legs: [first, second]
              })
            }
            return matched
          }
        )
        for (const group of twoHopGroups) candidates.push(...group)
        if (candidates.length > 0) break
      }
    }
    if (candidates.length === 0) {
      throw new Error('Orca found no executable Whirlpool route for this pair')
    }
    const best = candidates.reduce((current, candidate) =>
      candidateAmountOut(candidate) > candidateAmountOut(current)
        ? candidate
        : current
    )
    const amountOut = candidateAmountOut(best)
    const referenceAmountIn = priceImpactReferenceAmount(
      amountIn,
      fromAsset.decimals
    )
    const referenceAmountOut =
      referenceAmountIn < amountIn
        ? await quoteCandidateAmount(best, referenceAmountIn)
        : amountOut
    const slot = await connection.getSlot('confirmed')
    return {
      providerId: this.id,
      deploymentId: `${ORCA_DEPLOYMENT_ID}:${best.deployment.programId.toBase58()}`,
      fromAsset,
      toAsset,
      amountIn,
      amountOut,
      route: routeForCandidate(best, toAsset),
      protocolFeeBasisPoints: aggregateFeeBasisPoints(best),
      priceImpactBasisPoints: estimatePriceImpactBasisPoints(
        amountIn,
        amountOut,
        referenceAmountIn,
        referenceAmountOut
      ),
      computeUnitEstimate:
        best.kind === 'direct'
          ? ORCA_DIRECT_COMPUTE_UNITS
          : ORCA_TWO_HOP_COMPUTE_UNITS,
      quoteSlot: slot
    }
  }

  async prepare(
    request: PrepareSolanaVenueSwapRequest
  ): Promise<PreparedSolanaVenueSwap> {
    const route = request.quote.route
    const direct =
      route.poolAddresses.length === 1 &&
      route.programIds.length === 1 &&
      route.aToB !== undefined &&
      route.aToBByHop === undefined &&
      route.intermediateMint === undefined
    const twoHop =
      route.poolAddresses.length === 2 &&
      route.programIds.length === 2 &&
      route.aToB === undefined &&
      route.aToBByHop?.length === 2 &&
      route.intermediateMint !== undefined
    if (
      request.quote.providerId !== this.id ||
      route.kind !== 'orca-whirlpool' ||
      (!direct && !twoHop)
    ) {
      throw new Error('The quote does not match a supported Orca Whirlpool route')
    }
    const owner = new PublicKey(request.owner)
    const programId = new PublicKey(route.programIds[0])
    if (route.programIds.some((value) => value !== programId.toBase58())) {
      throw new Error('An Orca two-hop route cannot cross Whirlpool programs')
    }
    const deployment = ORCA_DEPLOYMENTS.find((candidate) =>
      candidate.programId.equals(programId)
    )
    if (!deployment) throw new Error('The Orca program is unsupported')
    if (
      request.quote.deploymentId !==
      `${ORCA_DEPLOYMENT_ID}:${deployment.programId.toBase58()}`
    ) {
      throw new Error('The Orca deployment identity changed after quoting')
    }
    const poolAddresses = route.poolAddresses.map(
      (address) => new PublicKey(address)
    )
    const accounts = await Promise.all(
      poolAddresses.map((address) =>
        request.connection.getAccountInfo(address, 'confirmed')
      )
    )
    if (accounts.some((account) => !account)) {
      throw new Error('A quoted Orca pool no longer exists')
    }
    const { context, client } = this.#clientFor(
      request.connection,
      owner,
      programId
    )
    const pools = await Promise.all(
      poolAddresses.map((address) => client.getPool(address, IGNORE_CACHE))
    )

    if (direct) {
      assertPoolData(
        poolAddresses[0],
        accounts[0]!,
        deployment,
        request.quote.fromAsset,
        request.quote.toAsset
      )
      const legBase = {
        deployment,
        address: poolAddresses[0],
        pool: pools[0],
        fetcher: context.fetcher,
        fromAsset: request.quote.fromAsset,
        toAsset: request.quote.toAsset
      }
      const fresh = await quotePool(
        legBase,
        request.quote.fromAsset,
        request.quote.amountIn,
        request.slippageBasisPoints,
        IGNORE_CACHE
      )
      const candidate: OrcaDirectCandidate = {
        kind: 'direct',
        deployment,
        legs: [{ ...legBase, quote: fresh }]
      }
      assertPublicRouteFees(route, candidate)
      if (
        fresh.aToB !== route.aToB ||
        toBigInt(fresh.estimatedAmountOut) < request.amountOutMinimum
      ) {
        throw new Error('The Orca route moved beyond the selected slippage limit')
      }
      const exactThreshold: SwapQuote = {
        ...fresh,
        otherAmountThreshold: bn(request.amountOutMinimum)
      }
      const builder = await pools[0].swap(exactThreshold, owner)
      return this.#buildPrepared(
        request,
        owner,
        route,
        toBigInt(fresh.estimatedAmountOut),
        builder
      )
    }

    const intermediateAsset = SOLANA_SWAP_ASSETS.find(
      (asset) => asset.mint.toBase58() === route.intermediateMint
    )
    if (
      !intermediateAsset ||
      intermediateAsset.optionId === request.quote.fromAsset.optionId ||
      intermediateAsset.optionId === request.quote.toAsset.optionId
    ) {
      throw new Error('The Orca two-hop intermediate asset is invalid')
    }
    assertPoolData(
      poolAddresses[0],
      accounts[0]!,
      deployment,
      request.quote.fromAsset,
      intermediateAsset
    )
    assertPoolData(
      poolAddresses[1],
      accounts[1]!,
      deployment,
      intermediateAsset,
      request.quote.toAsset
    )
    const firstBase = {
      deployment,
      address: poolAddresses[0],
      pool: pools[0],
      fetcher: context.fetcher,
      fromAsset: request.quote.fromAsset,
      toAsset: intermediateAsset
    }
    const firstQuote = await quotePool(
      firstBase,
      request.quote.fromAsset,
      request.quote.amountIn,
      0,
      IGNORE_CACHE
    )
    const secondBase = {
      deployment,
      address: poolAddresses[1],
      pool: pools[1],
      fetcher: context.fetcher,
      fromAsset: intermediateAsset,
      toAsset: request.quote.toAsset
    }
    const secondQuote = await quotePool(
      secondBase,
      intermediateAsset,
      toBigInt(firstQuote.estimatedAmountOut),
      request.slippageBasisPoints,
      IGNORE_CACHE
    )
    const candidate: OrcaTwoHopCandidate = {
      kind: 'two-hop',
      deployment,
      intermediateAsset,
      legs: [
        { ...firstBase, quote: firstQuote },
        { ...secondBase, quote: secondQuote }
      ]
    }
    assertPublicRouteFees(route, candidate)
    if (
      route.aToBByHop![0] !== firstQuote.aToB ||
      route.aToBByHop![1] !== secondQuote.aToB ||
      toBigInt(secondQuote.estimatedAmountOut) < request.amountOutMinimum
    ) {
      throw new Error('The Orca two-hop route moved beyond the slippage limit')
    }
    const preparedRoute: SolanaVenueRoute = {
      ...route,
      ...twoHopMetadata(candidate)
    }
    await assertTwoHopAccounts(request.connection, candidate, preparedRoute)
    const combined = {
      ...twoHopSwapQuoteFromSwapQuotes(firstQuote, secondQuote),
      otherAmountThreshold: bn(request.amountOutMinimum)
    }
    const [inputResolution, outputResolution] = await resolveOrCreateATAs(
      request.connection,
      owner,
      [
        {
          tokenMint: request.quote.fromAsset.mint,
          wrappedSolAmountIn: request.quote.fromAsset.native
            ? bn(request.quote.amountIn)
            : ZERO
        },
        {
          tokenMint: request.quote.toAsset.mint,
          wrappedSolAmountIn: ZERO
        }
      ],
      () => context.fetcher.getAccountRentExempt(),
      undefined,
      true,
      false,
      'keypair'
    )
    if (
      !inputResolution.tokenProgram.equals(TOKEN_PROGRAM_ID) ||
      !outputResolution.tokenProgram.equals(TOKEN_PROGRAM_ID)
    ) {
      throw new Error('Orca two-hop resolved an unexpected token program')
    }
    const { address: inputAccount, ...inputInstruction } = inputResolution
    const { address: outputAccount, ...outputInstruction } = outputResolution
    const builder = new TransactionBuilder(
      request.connection,
      new ReadOnlyWallet(owner),
      context.txBuilderOpts
    )
    builder.addInstructions([inputInstruction, outputInstruction])
    const vaults = preparedRoute.poolVaultAddresses!
    const ticks = preparedRoute.tickArrayAddressesByHop!
    const oracles = preparedRoute.oracleAddresses!
    builder.addInstruction(
      WhirlpoolIx.twoHopSwapV2Ix(context.program, {
        ...combined,
        whirlpoolOne: poolAddresses[0],
        whirlpoolTwo: poolAddresses[1],
        tokenMintInput: request.quote.fromAsset.mint,
        tokenMintIntermediate: intermediateAsset.mint,
        tokenMintOutput: request.quote.toAsset.mint,
        tokenOwnerAccountInput: inputAccount,
        tokenOwnerAccountOutput: outputAccount,
        tokenVaultOneInput: new PublicKey(vaults[0]),
        tokenVaultOneIntermediate: new PublicKey(vaults[1]),
        tokenVaultTwoIntermediate: new PublicKey(vaults[2]),
        tokenVaultTwoOutput: new PublicKey(vaults[3]),
        tokenProgramInput: TOKEN_PROGRAM_ID,
        tokenProgramIntermediate: TOKEN_PROGRAM_ID,
        tokenProgramOutput: TOKEN_PROGRAM_ID,
        tokenAuthority: owner,
        tickArrayOne0: new PublicKey(ticks[0][0]),
        tickArrayOne1: new PublicKey(ticks[0][1]),
        tickArrayOne2: new PublicKey(ticks[0][2]),
        tickArrayTwo0: new PublicKey(ticks[1][0]),
        tickArrayTwo1: new PublicKey(ticks[1][1]),
        tickArrayTwo2: new PublicKey(ticks[1][2]),
        supplementalTickArraysOne: ticks[0]
          .slice(3)
          .map((address) => new PublicKey(address)),
        supplementalTickArraysTwo: ticks[1]
          .slice(3)
          .map((address) => new PublicKey(address)),
        oracleOne: new PublicKey(oracles[0]),
        oracleTwo: new PublicKey(oracles[1])
      })
    )
    return this.#buildPrepared(
      request,
      owner,
      preparedRoute,
      toBigInt(secondQuote.estimatedAmountOut),
      builder
    )
  }

  async #buildPrepared(
    request: PrepareSolanaVenueSwapRequest,
    owner: PublicKey,
    route: SolanaVenueRoute,
    amountOutQuoted: bigint,
    builder: TransactionBuilder
  ): Promise<PreparedSolanaVenueSwap> {
    const latestBlockhash = await request.connection.getLatestBlockhash(
      'confirmed'
    )
    const built = await builder.build({
      maxSupportedTransactionVersion: 'legacy',
      blockhashCommitment: 'confirmed',
      latestBlockhash,
      computeBudgetOption: {
        type: 'fixed',
        priorityFeeLamports: request.priorityFeeLamports,
        computeBudgetLimit: request.quote.computeUnitEstimate
      }
    })
    if (!(built.transaction instanceof Transaction)) {
      throw new Error('Orca built an unsupported versioned transaction')
    }
    return {
      providerId: this.id,
      deploymentId: request.quote.deploymentId,
      owner: owner.toBase58(),
      fromAsset: request.quote.fromAsset,
      toAsset: request.quote.toAsset,
      amountIn: request.quote.amountIn,
      amountOutQuoted,
      amountOutMinimum: request.amountOutMinimum,
      route,
      computeUnitEstimate: request.quote.computeUnitEstimate,
      transaction: built.transaction,
      auxiliarySigners: built.signers,
      blockhash: built.recentBlockhash.blockhash,
      lastValidBlockHeight: built.recentBlockhash.lastValidBlockHeight
    }
  }
}
