import {
  AbiCoder,
  getAddress,
  Interface,
  keccak256,
  type JsonRpcProvider
} from 'ethers'

import {
  calculateUniswapRouteFeeBasisPoints,
  estimatePriceImpactBasisPoints,
  priceImpactReferenceAmount
} from './uniswapV3Math'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import { isRetryableEvmProviderError } from '../wallet/evmRpc'
import {
  ETHEREUM_SWAP_ASSETS,
  ETHEREUM_ZERO_ADDRESS,
  type EthereumSwapAsset
} from './ethereumSwapConfig'
import type {
  EthereumPinnedCodeAttestation,
  EthereumSwapVenueAdapter,
  EthereumVenueRouteSelector,
  EthereumVenueQuote,
  EthereumVenueRoute,
  EthereumSwapFeeTransaction,
  PrepareEthereumSwapFeeRequest,
  PrepareEthereumSwapRequest,
  PreparedEthereumSwap,
  UniswapV2Route,
  UniswapV3Route,
  UniswapV4PoolKey,
  UniswapV4Route
} from './ethereumSwapTypes'
import {
  assertPinnedContractSet,
  calculatePinnedContractSetCommitment,
  mapWithConcurrency
} from './ethereumSwapUtils'
import {
  encodeUniswapV3SdkRoute,
  quoteUniswapV2Hop,
  type ConcentratedPoolState
} from './sdkRouteFoundation'
import {
  UNISWAP_SDK_DEPLOYMENTS,
  type UniswapSdkDeployment
} from './uniswapSdkConfig'
import {
  buildUniversalRouterTransaction,
  createPermit2Authorization,
  createPermit2FeeEstimateAuthorization
} from './universalRouter'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../../shared/arxFees'

const coder = AbiCoder.defaultAbiCoder()
const V2_FACTORY_INTERFACE = new Interface([
  'function getPair(address tokenA,address tokenB) view returns (address pair)'
])
const V2_PAIR_INTERFACE = new Interface([
  'function getReserves() view returns (uint112 reserve0,uint112 reserve1,uint32 blockTimestampLast)'
])
const V3_FACTORY_INTERFACE = new Interface([
  'function getPool(address tokenA,address tokenB,uint24 fee) view returns (address pool)'
])
const V3_POOL_INTERFACE = new Interface([
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)'
])

function pinnedDeploymentContracts(deployment: UniswapSdkDeployment) {
  return [
    deployment.universalRouter,
    deployment.permit2,
    deployment.v2Factory,
    deployment.v3Factory,
    deployment.v3QuoterV2,
    deployment.v4Quoter
  ] as const
}

function assertUniswapCodeAttestation(
  deployment: UniswapSdkDeployment,
  quoteBlock: number,
  attestation: EthereumPinnedCodeAttestation | undefined
): asserts attestation is EthereumPinnedCodeAttestation {
  const expected = calculatePinnedContractSetCommitment(
    pinnedDeploymentContracts(deployment),
    quoteBlock
  )
  if (
    !attestation ||
    attestation.blockNumber !== quoteBlock ||
    attestation.commitment.toLowerCase() !== expected.toLowerCase()
  ) {
    throw new Error('Prepared Uniswap pinned-code attestation is invalid')
  }
}
const V3_QUOTER_INTERFACE = new Interface([
  'function quoteExactInput(bytes path,uint256 amountIn) returns (uint256 amountOut,uint160[] sqrtPriceX96AfterList,uint32[] initializedTicksCrossedList,uint256 gasEstimate)'
])
const V4_QUOTER_INTERFACE = new Interface([
  'function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)',
  'function quoteExactInput((address exactCurrency,(address intermediateCurrency,uint256 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount) params) returns (uint256 amountOut,uint256 gasEstimate)'
])

const V4_POOL_KEY_TYPE =
  'tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)'

interface QuotedUniswapRoute {
  readonly route: UniswapV2Route | UniswapV3Route | UniswapV4Route
  readonly amountOut: bigint
  readonly gasEstimate: bigint
}

const NATIVE_PRICE_REFERENCE = 10n ** 16n

export function chooseGasAdjustedRoute(
  candidates: readonly QuotedUniswapRoute[],
  gasPrice: bigint,
  outputPerNativeReference: bigint,
  outputIsNative: boolean
): QuotedUniswapRoute {
  const score = (candidate: QuotedUniswapRoute): bigint => {
    const nativeGasCost = candidate.gasEstimate * gasPrice
    const outputGasCost = outputIsNative
      ? nativeGasCost
      : (nativeGasCost * outputPerNativeReference) / NATIVE_PRICE_REFERENCE
    return candidate.amountOut - outputGasCost
  }
  return candidates.reduce((current, candidate) => {
    const currentScore = score(current)
    const candidateScore = score(candidate)
    if (candidateScore !== currentScore) {
      return candidateScore > currentScore ? candidate : current
    }
    if (candidate.amountOut !== current.amountOut) {
      return candidate.amountOut > current.amountOut ? candidate : current
    }
    return candidate.gasEstimate < current.gasEstimate ? candidate : current
  })
}

export function selectGasAdjustedUniswapRoute(
  candidates: readonly QuotedUniswapRoute[],
  gasPrice: bigint,
  outputPerNativeReference: bigint,
  outputIsNative: boolean,
  routeSelector?: EthereumVenueRouteSelector
): QuotedUniswapRoute {
  const admitted = routeSelector
    ? candidates.filter((candidate) => {
        const fees = routeFees(candidate.route)
        return routeSelector({
          providerId: 'uniswap',
          protocolVersion: protocolVersion(candidate.route),
          publicRoute: publicRoute(candidate.route),
          protocolFeeBasisPoints:
            calculateUniswapRouteFeeBasisPoints(fees)
        })
      })
    : candidates
  if (admitted.length === 0) {
    throw new Error('Uniswap found no route matching the reviewed commitment')
  }
  return chooseGasAdjustedRoute(
    admitted,
    gasPrice,
    outputPerNativeReference,
    outputIsNative
  )
}

function isNotNull<T>(value: T | null): value is T {
  return value !== null
}

function isUniswapRoute(
  route: EthereumVenueRoute
): route is UniswapV2Route | UniswapV3Route | UniswapV4Route {
  return (
    route.kind === 'uniswap-v2' ||
    route.kind === 'uniswap-v3' ||
    route.kind === 'uniswap-v4'
  )
}

function routePaths(
  fromAsset: EthereumSwapAsset,
  toAsset: EthereumSwapAsset,
  routeBases: readonly EthereumSwapAsset[]
): EthereumSwapAsset[][] {
  const paths: EthereumSwapAsset[][] = [[fromAsset, toAsset]]
  for (const intermediate of routeBases) {
    if (
      intermediate.optionId === fromAsset.optionId ||
      intermediate.optionId === toAsset.optionId
    ) {
      continue
    }
    paths.push([fromAsset, intermediate, toAsset])
  }
  return paths
}

function feeCombinations(hops: number, fees: readonly number[]): number[][] {
  let combinations: number[][] = [[]]
  for (let index = 0; index < hops; index += 1) {
    combinations = combinations.flatMap((prefix) =>
      fees.map((fee) => [...prefix, fee])
    )
  }
  return combinations
}

function v4Currency(asset: EthereumSwapAsset): string {
  return asset.native ? ETHEREUM_ZERO_ADDRESS : asset.address
}

function sortV4PoolKey(
  input: EthereumSwapAsset,
  output: EthereumSwapAsset,
  fee: number,
  tickSpacing: number
): UniswapV4PoolKey {
  const first = v4Currency(input)
  const second = v4Currency(output)
  const [currency0, currency1] =
    BigInt(first) < BigInt(second) ? [first, second] : [second, first]
  return {
    currency0: getAddress(currency0),
    currency1: getAddress(currency1),
    fee,
    tickSpacing,
    hooks: ETHEREUM_ZERO_ADDRESS
  }
}

function v4PoolId(poolKey: UniswapV4PoolKey): string {
  return keccak256(
    coder.encode(
      [V4_POOL_KEY_TYPE],
      [[
        poolKey.currency0,
        poolKey.currency1,
        poolKey.fee,
        poolKey.tickSpacing,
        poolKey.hooks
      ]]
    )
  )
}

function protocolVersion(
  route: UniswapV2Route | UniswapV3Route | UniswapV4Route
): EthereumVenueQuote['protocolVersion'] {
  if (route.kind === 'uniswap-v2') return 'v2'
  if (route.kind === 'uniswap-v3') return 'v3'
  return 'v4'
}

function routeFees(
  route: UniswapV2Route | UniswapV3Route | UniswapV4Route
): number[] {
  if (route.kind === 'uniswap-v2') {
    return route.pairs.map(() => 3_000)
  }
  if (route.kind === 'uniswap-v3') return [...route.fees]
  return route.poolKeys.map((pool) => pool.fee)
}

function publicRoute(
  route: UniswapV2Route | UniswapV3Route | UniswapV4Route
) {
  const pools =
    route.kind === 'uniswap-v2'
      ? route.pairs
      : route.kind === 'uniswap-v3'
        ? route.pools
        : route.poolKeys.map(v4PoolId)
  return routeFees(route).map((fee, index) => ({
    poolAddress: pools[index],
    tokenInSymbol: route.assets[index].symbol,
    tokenOutSymbol: route.assets[index + 1].symbol,
    feeBasisPoints: fee / 100
  }))
}

async function callDecoded(
  provider: JsonRpcProvider,
  to: string,
  iface: Interface,
  functionName: string,
  args: readonly unknown[],
  blockTag?: number
) {
  const response = await provider.call({
    to,
    data: iface.encodeFunctionData(functionName, args),
    ...(blockTag === undefined ? {} : { blockTag })
  })
  return iface.decodeFunctionResult(functionName, response)
}

export class EthereumUniswapAdapter implements EthereumSwapVenueAdapter {
  readonly id = 'uniswap' as const
  readonly #deployment: UniswapSdkDeployment
  readonly #assets: readonly EthereumSwapAsset[]

  constructor(
    deployment: UniswapSdkDeployment = UNISWAP_SDK_DEPLOYMENTS.ethereum,
    assets: readonly EthereumSwapAsset[] = ETHEREUM_SWAP_ASSETS
  ) {
    if (
      assets.length < 2 ||
      assets.some((asset) => asset.networkId !== deployment.networkId)
    ) {
      throw new Error('Uniswap SDK assets do not match the deployment network')
    }
    this.#deployment = deployment
    this.#assets = Object.freeze([...assets])
  }

  supports(fromAsset: EthereumSwapAsset, toAsset: EthereumSwapAsset): boolean {
    return (
      fromAsset.networkId === this.#deployment.networkId &&
      toAsset.networkId === this.#deployment.networkId &&
      fromAsset.optionId !== toAsset.optionId
    )
  }

  async quoteExactInput(
    provider: JsonRpcProvider,
    fromAsset: EthereumSwapAsset,
    toAsset: EthereumSwapAsset,
    amountIn: bigint,
    routeSelector?: EthereumVenueRouteSelector
  ): Promise<EthereumVenueQuote> {
    if (!this.supports(fromAsset, toAsset)) {
      throw new Error(
        `Uniswap needs two different ${EVM_NETWORKS[this.#deployment.networkId].name} assets`
      )
    }
    if (amountIn <= 0n || amountIn > (1n << 128n) - 1n) {
      throw new Error('The Uniswap exact-input amount is outside uint128')
    }
    const deployment = this.#deployment
    const quoteBlock = await provider.getBlockNumber()
    const pinnedContracts = pinnedDeploymentContracts(deployment)
    await assertPinnedContractSet(provider, pinnedContracts, quoteBlock)
    const codeAttestation: EthereumPinnedCodeAttestation = {
      blockNumber: quoteBlock,
      commitment: calculatePinnedContractSetCommitment(
        pinnedContracts,
        quoteBlock
      )
    }

    const paths = routePaths(fromAsset, toAsset, this.#assets)
    const [routeResults, feeData] = await Promise.all([
      Promise.allSettled([
        this.#quoteV2(provider, paths, amountIn, quoteBlock),
        this.#quoteV3(provider, paths, amountIn, quoteBlock),
        this.#quoteV4(provider, paths, amountIn, quoteBlock)
      ]),
      provider.getFeeData()
    ])
    const quoted = routeResults.flatMap((result) =>
      result.status === 'fulfilled' ? result.value : []
    )
    if (quoted.length === 0) {
      const retryableFailure = routeResults.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected' &&
          isRetryableEvmProviderError(result.reason)
      )
      if (retryableFailure) throw retryableFailure.reason
      throw new Error('Uniswap found no executable V2, V3, or hookless V4 route for this amount')
    }
    const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice
    if (gasPrice === null) {
      throw new Error(
        `${EVM_NETWORKS[this.#deployment.networkId].name} RPC did not return gas pricing for route comparison`
      )
    }
    let outputPerNativeReference = toAsset.native
      ? NATIVE_PRICE_REFERENCE
      : 0n
    if (!toAsset.native) {
      const nativeAsset = this.#assets.find((asset) => asset.native)
      if (!nativeAsset) {
        throw new Error(
          `${EVM_NETWORKS[this.#deployment.networkId].name} native route asset is missing`
        )
      }
      const conversionPaths = routePaths(nativeAsset, toAsset, this.#assets)
      const conversionResults = await Promise.allSettled([
        this.#quoteV2(
          provider,
          conversionPaths,
          NATIVE_PRICE_REFERENCE,
          quoteBlock
        ),
        this.#quoteV3(
          provider,
          conversionPaths,
          NATIVE_PRICE_REFERENCE,
          quoteBlock
        ),
        this.#quoteV4(
          provider,
          conversionPaths,
          NATIVE_PRICE_REFERENCE,
          quoteBlock
        )
      ])
      const conversions = conversionResults.flatMap((result) =>
        result.status === 'fulfilled' ? result.value : []
      )
      if (conversions.length > 0) {
        outputPerNativeReference = conversions.reduce(
          (best, candidate) =>
            candidate.amountOut > best ? candidate.amountOut : best,
          0n
        )
      }
    }
    const best = selectGasAdjustedUniswapRoute(
      quoted,
      gasPrice,
      outputPerNativeReference,
      toAsset.native,
      routeSelector
    )
    const referenceAmountIn = priceImpactReferenceAmount(
      amountIn,
      fromAsset.decimals
    )
    const referenceAmountOut =
      referenceAmountIn < amountIn
        ? (
            await this.#quoteSpecificRoute(
              provider,
              best.route,
              referenceAmountIn,
              quoteBlock
            )
          ).amountOut
        : best.amountOut
    const priceImpactBasisPoints = estimatePriceImpactBasisPoints(
      amountIn,
      best.amountOut,
      referenceAmountIn,
      referenceAmountOut
    )
    const fees = routeFees(best.route)
    return {
      providerId: this.id,
      deploymentId: deployment.id,
      protocolVersion: protocolVersion(best.route),
      fromAsset,
      toAsset,
      amountIn,
      amountOut: best.amountOut,
      route: best.route,
      publicRoute: publicRoute(best.route),
      protocolFeeBasisPoints: calculateUniswapRouteFeeBasisPoints(fees),
      priceImpactBasisPoints,
      swapGasEstimate: best.gasEstimate,
      ...(fromAsset.native
        ? {}
        : { approvalSpender: deployment.permit2.address }),
      quoteBlock,
      codeAttestation
    }
  }

  async prepare(
    request: PrepareEthereumSwapRequest
  ): Promise<PreparedEthereumSwap> {
    if (
      request.quote.providerId !== this.id ||
      !isUniswapRoute(request.quote.route)
    ) {
      throw new Error('The quote does not match a supported Uniswap route')
    }
    assertUniswapCodeAttestation(
      this.#deployment,
      request.quote.quoteBlock,
      request.quote.codeAttestation
    )
    const permit2 = request.quote.fromAsset.native
      ? undefined
      : await createPermit2Authorization(
          request.provider,
          request.signer,
          request.quote.fromAsset.address,
          request.quote.amountIn,
          request.deadline,
          this.#deployment
        )
    const transaction = buildUniversalRouterTransaction({
      route: request.quote.route,
      owner: request.owner,
      amountIn: request.quote.amountIn,
      amountOutMinimum: request.amountOutMinimum,
      deadline: request.deadline,
      inputIsNative: request.quote.fromAsset.native,
      outputIsNative: request.quote.toAsset.native,
      outputFee: {
        basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
        recipient: ARX_PUBLIC_TREASURY_ADDRESSES.evm
      },
      permit2,
      deployment: this.#deployment
    })
    return {
      providerId: this.id,
      deploymentId: request.quote.deploymentId,
      owner: getAddress(request.owner),
      fromAsset: request.quote.fromAsset,
      toAsset: request.quote.toAsset,
      amountIn: request.quote.amountIn,
      amountOutQuoted: request.quote.amountOut,
      amountOutMinimum: request.amountOutMinimum,
      route: request.quote.route,
      publicRoute: request.quote.publicRoute,
      protocolVersion: request.quote.protocolVersion,
      protocolFeeBasisPoints: request.quote.protocolFeeBasisPoints,
      approvalSpender: request.quote.approvalSpender,
      quoteBlock: request.quote.quoteBlock,
      codeAttestation: request.quote.codeAttestation,
      deadline: request.deadline,
      expiresAt: request.expiresAt,
      transaction
    }
  }

  async buildFeeEstimateTransaction(
    request: PrepareEthereumSwapFeeRequest
  ): Promise<EthereumSwapFeeTransaction> {
    if (
      request.quote.providerId !== this.id ||
      !isUniswapRoute(request.quote.route)
    ) {
      throw new Error('The quote does not match a supported Uniswap route')
    }
    const permit2 = request.quote.fromAsset.native
      ? undefined
      : await createPermit2FeeEstimateAuthorization(
          request.provider,
          request.owner,
          request.quote.fromAsset.address,
          request.quote.amountIn,
          request.deadline,
          this.#deployment
        )
    return buildUniversalRouterTransaction({
      route: request.quote.route,
      owner: request.owner,
      amountIn: request.quote.amountIn,
      amountOutMinimum: request.amountOutMinimum,
      deadline: request.deadline,
      inputIsNative: request.quote.fromAsset.native,
      outputIsNative: request.quote.toAsset.native,
      outputFee: {
        basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
        recipient: ARX_PUBLIC_TREASURY_ADDRESSES.evm
      },
      permit2,
      deployment: this.#deployment
    })
  }

  async validatePrepared(
    provider: JsonRpcProvider,
    prepared: PreparedEthereumSwap
  ): Promise<void> {
    if (
      prepared.providerId !== this.id ||
      prepared.deploymentId !== this.#deployment.id ||
      !isUniswapRoute(prepared.route)
    ) {
      throw new Error('Prepared Uniswap deployment identity is invalid')
    }
    if (
      prepared.route.kind === 'uniswap-v4' &&
      prepared.route.poolKeys.some(
        (pool) => BigInt(pool.hooks) !== 0n
      )
    ) {
      throw new Error('ARX rejects every Uniswap V4 pool with a hook')
    }
    assertUniswapCodeAttestation(
      this.#deployment,
      prepared.quoteBlock,
      prepared.codeAttestation
    )
    const fresh = await this.#quoteSpecificRoute(
      provider,
      prepared.route,
      prepared.amountIn
    )
    if (fresh.amountOut < prepared.amountOutMinimum) {
      throw new Error('The Uniswap route moved beyond the selected slippage limit')
    }
    await provider.call({
      from: getAddress(prepared.owner),
      to: prepared.transaction.to,
      data: prepared.transaction.data,
      value: prepared.transaction.value
    })
  }

  async #quoteV2(
    provider: JsonRpcProvider,
    paths: readonly EthereumSwapAsset[][],
    amountIn: bigint,
    blockTag?: number
  ): Promise<QuotedUniswapRoute[]> {
    const retryableErrors: unknown[] = []
    const candidates = await mapWithConcurrency(paths, 4, async (assets) => {
      try {
        const pairs: string[] = []
        let output = amountIn
        for (let index = 0; index < assets.length - 1; index += 1) {
          const input = assets[index]
          const destination = assets[index + 1]
          const pairResult = await callDecoded(
            provider,
            this.#deployment.v2Factory.address,
            V2_FACTORY_INTERFACE,
            'getPair',
            [input.address, destination.address],
            blockTag
          )
          const pair = getAddress(pairResult[0] as string)
          if (BigInt(pair) === 0n) return null
          const reserves = await callDecoded(
            provider,
            pair,
            V2_PAIR_INTERFACE,
            'getReserves',
            [],
            blockTag
          )
          const reserve0 = reserves[0] as bigint
          const reserve1 = reserves[1] as bigint
          output = quoteUniswapV2Hop({
            chainId: this.#deployment.chainId,
            factoryAddress: this.#deployment.v2Factory.address,
            input,
            output: destination,
            reserve0,
            reserve1,
            deployedPair: pair,
            amountIn: output
          })
          if (output <= 0n) return null
          pairs.push(pair)
        }
        return {
          route: {
            kind: 'uniswap-v2',
            assets,
            pairs
          } satisfies UniswapV2Route,
          amountOut: output,
          gasEstimate: 145_000n + BigInt(Math.max(0, pairs.length - 1)) * 55_000n
        } satisfies QuotedUniswapRoute
      } catch (error) {
        if (isRetryableEvmProviderError(error)) retryableErrors.push(error)
        return null
      }
    })
    const routes = candidates.filter(isNotNull)
    if (routes.length === 0 && retryableErrors.length > 0) {
      throw retryableErrors[0]
    }
    return routes
  }

  async #quoteV3(
    provider: JsonRpcProvider,
    paths: readonly EthereumSwapAsset[][],
    amountIn: bigint,
    blockTag?: number
  ): Promise<QuotedUniswapRoute[]> {
    const retryableErrors: unknown[] = []
    const specifications = paths.flatMap((assets) =>
      feeCombinations(
        assets.length - 1,
        this.#deployment.v3FeeTiers
      ).map((fees) => ({ assets, fees }))
    )
    const poolCache = new Map<
      string,
      Promise<{ address: string; state: ConcentratedPoolState } | null>
    >()
    const getPool = (
      input: EthereumSwapAsset,
      output: EthereumSwapAsset,
      fee: number
    ): Promise<{ address: string; state: ConcentratedPoolState } | null> => {
      const key = [input.address.toLowerCase(), output.address.toLowerCase()]
        .sort()
        .concat(String(fee))
        .join(':')
      const existing = poolCache.get(key)
      if (existing) return existing
      const pending = (async () => {
        const decoded = await callDecoded(
          provider,
          this.#deployment.v3Factory.address,
          V3_FACTORY_INTERFACE,
          'getPool',
          [input.address, output.address, fee],
          blockTag
        )
        const pool = getAddress(decoded[0] as string)
        if (BigInt(pool) === 0n) return null
        const [liquidity, slot0] = await Promise.all([
          callDecoded(
            provider,
            pool,
            V3_POOL_INTERFACE,
            'liquidity',
            [],
            blockTag
          ),
          callDecoded(
            provider,
            pool,
            V3_POOL_INTERFACE,
            'slot0',
            [],
            blockTag
          )
        ])
        const amount = liquidity[0] as bigint
        return amount > 0n
          ? {
              address: pool,
              state: {
                sqrtPriceX96: slot0[0] as bigint,
                tick: Number(slot0[1]),
                liquidity: amount
              }
            }
          : null
      })().catch((error: unknown) => {
        if (isRetryableEvmProviderError(error)) retryableErrors.push(error)
        return null
      })
      poolCache.set(key, pending)
      return pending
    }
    const candidates = await mapWithConcurrency(
      specifications,
      6,
      async ({ assets, fees }) => {
        try {
          const poolStates = await Promise.all(
            fees.map((fee, index) =>
              getPool(assets[index], assets[index + 1], fee)
            )
          )
          if (poolStates.some((pool) => pool === null)) return null
          const admitted = poolStates as {
            address: string
            state: ConcentratedPoolState
          }[]
          const pools = admitted.map((pool) => pool.address)
          const path = encodeUniswapV3SdkRoute({
            chainId: this.#deployment.chainId,
            factoryAddress: this.#deployment.v3Factory.address,
            assets,
            fees,
            pools,
            states: admitted.map((pool) => pool.state)
          })
          const decoded = await callDecoded(
            provider,
            this.#deployment.v3QuoterV2.address,
            V3_QUOTER_INTERFACE,
            'quoteExactInput',
            [path, amountIn],
            blockTag
          )
          const amountOut = decoded[0] as bigint
          if (amountOut <= 0n) return null
          return {
            route: {
              kind: 'uniswap-v3',
              assets,
              pools,
              fees,
              path
            } satisfies UniswapV3Route,
            amountOut,
            gasEstimate: ((decoded[3] as bigint) * 135n) / 100n + 45_000n
          } satisfies QuotedUniswapRoute
        } catch (error) {
          if (isRetryableEvmProviderError(error)) {
            retryableErrors.push(error)
          }
          return null
        }
      }
    )
    const routes = candidates.filter(isNotNull)
    if (routes.length === 0 && retryableErrors.length > 0) {
      throw retryableErrors[0]
    }
    return routes
  }

  async #quoteV4(
    provider: JsonRpcProvider,
    paths: readonly EthereumSwapAsset[][],
    amountIn: bigint,
    blockTag?: number
  ): Promise<QuotedUniswapRoute[]> {
    const retryableErrors: unknown[] = []
    const tiers = this.#deployment.v4HooklessFeeTiers
    const specifications = paths.flatMap((assets) =>
      feeCombinations(
        assets.length - 1,
        tiers.map((tier) => tier.fee)
      ).map((fees) => ({ assets, fees }))
    )
    const candidates = await mapWithConcurrency(
      specifications,
      6,
      async ({ assets, fees }) => {
        const poolKeys = fees.map((fee, index) => {
          const tier = tiers.find((candidate) => candidate.fee === fee)
          if (!tier) throw new Error('Uniswap V4 returned an unexpected fee tier')
          return sortV4PoolKey(
            assets[index],
            assets[index + 1],
            fee,
            tier.tickSpacing
          )
        })
        const route: UniswapV4Route = {
          kind: 'uniswap-v4',
          assets,
          poolKeys
        }
        try {
          const quoted = await this.#quoteSpecificRoute(
            provider,
            route,
            amountIn,
            blockTag
          )
          return quoted.amountOut > 0n ? quoted : null
        } catch (error) {
          if (isRetryableEvmProviderError(error)) {
            retryableErrors.push(error)
          }
          return null
        }
      }
    )
    const routes = candidates.filter(isNotNull)
    if (routes.length === 0 && retryableErrors.length > 0) {
      throw retryableErrors[0]
    }
    return routes
  }

  async #quoteSpecificRoute(
    provider: JsonRpcProvider,
    route: EthereumVenueRoute,
    amountIn: bigint,
    blockTag?: number
  ): Promise<QuotedUniswapRoute> {
    if (route.kind === 'uniswap-v2') {
      let output = amountIn
      for (let index = 0; index < route.pairs.length; index += 1) {
        const pairResult = await callDecoded(
          provider,
          this.#deployment.v2Factory.address,
          V2_FACTORY_INTERFACE,
          'getPair',
          [route.assets[index].address, route.assets[index + 1].address],
          blockTag
        )
        const pair = getAddress(pairResult[0] as string)
        if (pair !== getAddress(route.pairs[index])) {
          throw new Error('The Uniswap V2 route no longer matches its factory')
        }
        const reserves = await callDecoded(
          provider,
          pair,
          V2_PAIR_INTERFACE,
          'getReserves',
          [],
          blockTag
        )
        const input = route.assets[index]
        output = quoteUniswapV2Hop({
          chainId: this.#deployment.chainId,
          factoryAddress: this.#deployment.v2Factory.address,
          input,
          output: route.assets[index + 1],
          reserve0: reserves[0] as bigint,
          reserve1: reserves[1] as bigint,
          deployedPair: pair,
          amountIn: output
        })
      }
      return {
        route,
        amountOut: output,
        gasEstimate:
          145_000n + BigInt(Math.max(0, route.pairs.length - 1)) * 55_000n
      }
    }
    if (route.kind === 'uniswap-v3') {
      const states: ConcentratedPoolState[] = []
      for (let index = 0; index < route.fees.length; index += 1) {
        const factoryResult = await callDecoded(
          provider,
          this.#deployment.v3Factory.address,
          V3_FACTORY_INTERFACE,
          'getPool',
          [route.assets[index].address, route.assets[index + 1].address, route.fees[index]],
          blockTag
        )
        const pool = getAddress(factoryResult[0] as string)
        if (pool !== getAddress(route.pools[index])) {
          throw new Error('The Uniswap V3 route no longer matches its factory')
        }
        const [liquidity, slot0] = await Promise.all([
          callDecoded(provider, pool, V3_POOL_INTERFACE, 'liquidity', [], blockTag),
          callDecoded(provider, pool, V3_POOL_INTERFACE, 'slot0', [], blockTag)
        ])
        states.push({
          sqrtPriceX96: slot0[0] as bigint,
          tick: Number(slot0[1]),
          liquidity: liquidity[0] as bigint
        })
      }
      const sdkPath = encodeUniswapV3SdkRoute({
        chainId: this.#deployment.chainId,
        factoryAddress: this.#deployment.v3Factory.address,
        assets: route.assets,
        fees: route.fees,
        pools: route.pools,
        states
      })
      if (sdkPath.toLowerCase() !== route.path.toLowerCase()) {
        throw new Error('The Uniswap V3 path differs from the official SDK encoding')
      }
      const decoded = await callDecoded(
        provider,
        this.#deployment.v3QuoterV2.address,
        V3_QUOTER_INTERFACE,
        'quoteExactInput',
        [route.path, amountIn],
        blockTag
      )
      return {
        route,
        amountOut: decoded[0] as bigint,
        gasEstimate: ((decoded[3] as bigint) * 135n) / 100n + 45_000n
      }
    }
    if (route.kind !== 'uniswap-v4') {
      throw new Error('The route is not a Uniswap route')
    }

    let decoded
    if (route.poolKeys.length === 1) {
      const poolKey = route.poolKeys[0]
      const inputCurrency = v4Currency(route.assets[0])
      decoded = await callDecoded(
        provider,
        this.#deployment.v4Quoter.address,
        V4_QUOTER_INTERFACE,
        'quoteExactInputSingle',
        [[
          [
            poolKey.currency0,
            poolKey.currency1,
            poolKey.fee,
            poolKey.tickSpacing,
            poolKey.hooks
          ],
          getAddress(poolKey.currency0) === getAddress(inputCurrency),
          amountIn,
          '0x'
        ]],
        blockTag
      )
    } else {
      const path = route.poolKeys.map((poolKey, index) => [
        v4Currency(route.assets[index + 1]),
        poolKey.fee,
        poolKey.tickSpacing,
        poolKey.hooks,
        '0x'
      ])
      decoded = await callDecoded(
        provider,
        this.#deployment.v4Quoter.address,
        V4_QUOTER_INTERFACE,
        'quoteExactInput',
        [[v4Currency(route.assets[0]), path, amountIn]],
        blockTag
      )
    }
    return {
      route,
      amountOut: decoded[0] as bigint,
      gasEstimate: ((decoded[1] as bigint) * 135n) / 100n + 100_000n
    }
  }
}
