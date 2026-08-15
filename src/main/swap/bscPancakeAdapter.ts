import { getAddress, Interface, type JsonRpcProvider } from 'ethers'

import { EVM_NETWORKS } from '../wallet/networkConfig'
import { isRetryableEvmProviderError } from '../wallet/evmRpc'
import {
  calculateUniswapRouteFeeBasisPoints,
  estimatePriceImpactBasisPoints,
  priceImpactReferenceAmount
} from './uniswapV3Math'
import { BSC_SWAP_ASSETS } from './bscSwapConfig'
import type { EthereumSwapAsset } from './ethereumSwapConfig'
import type {
  EthereumSwapFeeTransaction,
  EthereumSwapVenueAdapter,
  EthereumVenueQuote,
  PancakeV3Route,
  PrepareEthereumSwapFeeRequest,
  PrepareEthereumSwapRequest,
  PreparedEthereumSwap
} from './ethereumSwapTypes'
import {
  assertPinnedContractSet,
  mapWithConcurrency
} from './ethereumSwapUtils'
import {
  PANCAKE_SDK_DEPLOYMENTS,
  type PancakeSdkDeployment
} from './pancakeSdkConfig'
import {
  encodePancakeV3SdkRoute,
  type ConcentratedPoolState
} from './sdkRouteFoundation'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../../shared/arxFees'

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const NATIVE_PRICE_REFERENCE = 10n ** 16n

const V3_FACTORY_INTERFACE = new Interface([
  'function getPool(address tokenA,address tokenB,uint24 fee) view returns (address pool)'
])
const V3_POOL_INTERFACE = new Interface([
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint32 feeProtocol,bool unlocked)'
])
const V3_QUOTER_INTERFACE = new Interface([
  'function quoteExactInput(bytes path,uint256 amountIn) returns (uint256 amountOut,uint160[] sqrtPriceX96AfterList,uint32[] initializedTicksCrossedList,uint256 gasEstimate)'
])
const V3_ROUTER_INTERFACE = new Interface([
  'function exactInput((bytes path,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum,address recipient) payable',
  'function unwrapWETH9WithFee(uint256 amountMinimum,address recipient,uint256 feeBips,address feeRecipient) payable',
  'function sweepTokenWithFee(address token,uint256 amountMinimum,address recipient,uint256 feeBips,address feeRecipient) payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)'
])

type PancakeRoute = PancakeV3Route

interface QuotedPancakeRoute {
  readonly route: PancakeRoute
  readonly amountOut: bigint
  readonly gasEstimate: bigint
}

function buildPancakeTransaction(
  deployment: PancakeSdkDeployment,
  request: PrepareEthereumSwapFeeRequest
): EthereumSwapFeeTransaction {
  if (
    request.quote.providerId !== 'pancakeswap' ||
    request.quote.route.kind !== 'pancake-v3'
  ) {
    throw new Error('The quote does not match a PancakeSwap V3 route')
  }
  const route = request.quote.route
  const exactInput = V3_ROUTER_INTERFACE.encodeFunctionData('exactInput', [[
    route.path,
    ZERO_ADDRESS,
    request.deadline,
    request.quote.amountIn,
    request.amountOutMinimum
  ]])
  const payout = request.quote.toAsset.native
    ? V3_ROUTER_INTERFACE.encodeFunctionData('unwrapWETH9WithFee', [
        request.amountOutMinimum,
        request.owner,
        ARX_SWAP_FEE_BASIS_POINTS,
        ARX_PUBLIC_TREASURY_ADDRESSES.evm
      ])
    : V3_ROUTER_INTERFACE.encodeFunctionData('sweepTokenWithFee', [
        request.quote.toAsset.address,
        request.amountOutMinimum,
        request.owner,
        ARX_SWAP_FEE_BASIS_POINTS,
        ARX_PUBLIC_TREASURY_ADDRESSES.evm
      ])
  const data = V3_ROUTER_INTERFACE.encodeFunctionData('multicall', [[
    exactInput,
    payout
  ]])
  return {
    to: deployment.v3Router.address,
    data,
    value: request.quote.fromAsset.native ? request.quote.amountIn : 0n
  }
}

function notNull<T>(value: T | null): value is T {
  return value !== null
}

function routePaths(
  fromAsset: EthereumSwapAsset,
  toAsset: EthereumSwapAsset,
  routeBases: readonly EthereumSwapAsset[]
): EthereumSwapAsset[][] {
  const paths: EthereumSwapAsset[][] = [[fromAsset, toAsset]]
  for (const intermediate of routeBases) {
    if (
      intermediate.optionId !== fromAsset.optionId &&
      intermediate.optionId !== toAsset.optionId
    ) {
      paths.push([fromAsset, intermediate, toAsset])
    }
  }
  return paths
}

function feeCombinations(
  hops: number,
  feeTiers: readonly number[]
): number[][] {
  let combinations: number[][] = [[]]
  for (let index = 0; index < hops; index += 1) {
    combinations = combinations.flatMap((prefix) =>
      feeTiers.map((fee) => [...prefix, fee])
    )
  }
  return combinations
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

function routeFees(
  route: PancakeRoute
): number[] {
  return [...route.fees]
}

function publicRoute(route: PancakeRoute) {
  return routeFees(route).map((fee, index) => ({
    poolAddress: route.pools[index],
    tokenInSymbol: route.assets[index].symbol,
    tokenOutSymbol: route.assets[index + 1].symbol,
    feeBasisPoints: fee / 100
  }))
}

function scoreRoute(
  candidate: QuotedPancakeRoute,
  gasPrice: bigint,
  outputPerNativeReference: bigint,
  outputIsNative: boolean
): bigint {
  const nativeGasCost = candidate.gasEstimate * gasPrice
  const outputGasCost = outputIsNative
    ? nativeGasCost
    : (nativeGasCost * outputPerNativeReference) / NATIVE_PRICE_REFERENCE
  return candidate.amountOut - outputGasCost
}

export class BscPancakeAdapter implements EthereumSwapVenueAdapter {
  readonly id = 'pancakeswap' as const
  readonly #deployment: PancakeSdkDeployment
  readonly #assets: readonly EthereumSwapAsset[]

  constructor(
    deployment: PancakeSdkDeployment = PANCAKE_SDK_DEPLOYMENTS.bsc,
    assets: readonly EthereumSwapAsset[] = BSC_SWAP_ASSETS
  ) {
    if (
      assets.length < 2 ||
      assets.some((asset) => asset.networkId !== deployment.networkId)
    ) {
      throw new Error('PancakeSwap SDK assets do not match the deployment network')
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
    amountIn: bigint
  ): Promise<EthereumVenueQuote> {
    if (!this.supports(fromAsset, toAsset)) {
      throw new Error(
        `PancakeSwap needs two different ${EVM_NETWORKS[this.#deployment.networkId].name} assets`
      )
    }
    if (amountIn <= 0n) throw new Error('The PancakeSwap amount must be positive')

    const deployment = this.#deployment
    await assertPinnedContractSet(provider, [
      deployment.v3Factory,
      deployment.v3Deployer,
      deployment.v3Router,
      deployment.v3QuoterV2
    ])
    const quoteBlock = await provider.getBlockNumber()
    const paths = routePaths(fromAsset, toAsset, this.#assets)
    const [routes, feeData] = await Promise.all([
      this.#quoteV3(provider, paths, amountIn, quoteBlock),
      provider.getFeeData()
    ])
    if (routes.length === 0) {
      throw new Error('PancakeSwap found no executable V3 route for this amount')
    }
    const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas
    if (gasPrice === null) {
      throw new Error(
        `${EVM_NETWORKS[this.#deployment.networkId].name} RPC did not return gas pricing`
      )
    }

    let outputPerNativeReference = toAsset.native
      ? NATIVE_PRICE_REFERENCE
      : 0n
    if (!toAsset.native) {
      const nativeAsset = this.#assets.find((asset) => asset.native)
      if (!nativeAsset) {
        throw new Error(
          `${EVM_NETWORKS[this.#deployment.networkId].name} native routing asset is missing`
        )
      }
      const conversionPaths = routePaths(nativeAsset, toAsset, this.#assets)
      const conversions = await this.#quoteV3(
        provider,
        conversionPaths,
        NATIVE_PRICE_REFERENCE,
        quoteBlock
      ).catch((error: unknown) => {
        if (!isRetryableEvmProviderError(error)) throw error
        return []
      })
      if (conversions.length > 0) {
        outputPerNativeReference = conversions.reduce(
          (best, candidate) =>
            candidate.amountOut > best ? candidate.amountOut : best,
          0n
        )
      }
    }

    const best = routes.reduce((current, candidate) => {
      const currentScore = scoreRoute(
        current,
        gasPrice,
        outputPerNativeReference,
        toAsset.native
      )
      const candidateScore = scoreRoute(
        candidate,
        gasPrice,
        outputPerNativeReference,
        toAsset.native
      )
      if (candidateScore !== currentScore) {
        return candidateScore > currentScore ? candidate : current
      }
      return candidate.amountOut > current.amountOut ? candidate : current
    })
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
    const fees = routeFees(best.route)
    const approvalSpender = deployment.v3Router.address
    return {
      providerId: this.id,
      deploymentId: deployment.id,
      protocolVersion: 'v3',
      fromAsset,
      toAsset,
      amountIn,
      amountOut: best.amountOut,
      route: best.route,
      publicRoute: publicRoute(best.route),
      protocolFeeBasisPoints: calculateUniswapRouteFeeBasisPoints(fees),
      priceImpactBasisPoints: estimatePriceImpactBasisPoints(
        amountIn,
        best.amountOut,
        referenceAmountIn,
        referenceAmountOut
      ),
      swapGasEstimate: best.gasEstimate,
      ...(fromAsset.native ? {} : { approvalSpender }),
      quoteBlock
    }
  }

  async prepare(
    request: PrepareEthereumSwapRequest
  ): Promise<PreparedEthereumSwap> {
    if (
      request.quote.providerId !== this.id ||
      request.quote.route.kind !== 'pancake-v3'
    ) {
      throw new Error('The quote does not match a PancakeSwap V3 route')
    }
    const route = request.quote.route
    const transaction = buildPancakeTransaction(this.#deployment, request)

    return {
      providerId: this.id,
      deploymentId: request.quote.deploymentId,
      owner: getAddress(request.owner),
      fromAsset: request.quote.fromAsset,
      toAsset: request.quote.toAsset,
      amountIn: request.quote.amountIn,
      amountOutQuoted: request.quote.amountOut,
      amountOutMinimum: request.amountOutMinimum,
      route,
      publicRoute: request.quote.publicRoute,
      protocolVersion: request.quote.protocolVersion,
      protocolFeeBasisPoints: request.quote.protocolFeeBasisPoints,
      approvalSpender: request.quote.approvalSpender,
      quoteBlock: request.quote.quoteBlock,
      deadline: request.deadline,
      expiresAt: request.expiresAt,
      transaction
    }
  }

  async buildFeeEstimateTransaction(
    request: PrepareEthereumSwapFeeRequest
  ): Promise<EthereumSwapFeeTransaction> {
    return buildPancakeTransaction(this.#deployment, request)
  }

  async validatePrepared(
    provider: JsonRpcProvider,
    prepared: PreparedEthereumSwap
  ): Promise<void> {
    if (
      prepared.providerId !== this.id ||
      prepared.deploymentId !== this.#deployment.id ||
      prepared.route.kind !== 'pancake-v3'
    ) {
      throw new Error('Prepared PancakeSwap deployment identity is invalid')
    }
    await assertPinnedContractSet(provider, [this.#deployment.v3Router])
    let fresh: QuotedPancakeRoute
    try {
      fresh = await this.#quoteSpecificRoute(
        provider,
        prepared.route,
        prepared.amountIn
      )
    } catch (error) {
      throw new Error(
        `${EVM_NETWORKS[this.#deployment.networkId].name} RPC could not refresh the PancakeSwap route. No swap transaction was submitted; request a fresh quote and try again.`,
        { cause: error }
      )
    }
    if (fresh.amountOut < prepared.amountOutMinimum) {
      throw new Error('The PancakeSwap route moved beyond the selected slippage limit')
    }
    try {
      await provider.call({
        from: prepared.owner,
        to: prepared.transaction.to,
        data: prepared.transaction.data,
        value: prepared.transaction.value
      })
    } catch (error) {
      throw new Error(
        'PancakeSwap rejected the final preflight simulation. No swap transaction was submitted; refresh the quote and try again.',
        { cause: error }
      )
    }
  }

  async #quoteV3(
    provider: JsonRpcProvider,
    paths: readonly EthereumSwapAsset[][],
    amountIn: bigint,
    blockTag?: number
  ): Promise<QuotedPancakeRoute[]> {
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
      const cached = poolCache.get(key)
      if (cached) return cached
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
          callDecoded(provider, pool, V3_POOL_INTERFACE, 'liquidity', [], blockTag),
          callDecoded(provider, pool, V3_POOL_INTERFACE, 'slot0', [], blockTag)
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
          const path = encodePancakeV3SdkRoute({
            chainId: this.#deployment.chainId,
            deployerAddress: this.#deployment.v3Deployer.address,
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
              kind: 'pancake-v3',
              assets,
              pools,
              fees,
              path
            },
            amountOut,
            gasEstimate: ((decoded[3] as bigint) * 135n) / 100n + 45_000n
          } satisfies QuotedPancakeRoute
        } catch (error) {
          if (isRetryableEvmProviderError(error)) {
            retryableErrors.push(error)
          }
          return null
        }
      }
    )
    const routes = candidates.filter(notNull)
    if (routes.length === 0 && retryableErrors.length > 0) {
      throw retryableErrors[0]
    }
    return routes
  }

  async #quoteSpecificRoute(
    provider: JsonRpcProvider,
    route: PancakeRoute,
    amountIn: bigint,
    blockTag?: number
  ): Promise<QuotedPancakeRoute> {
    const states: ConcentratedPoolState[] = []
    for (let index = 0; index < route.fees.length; index += 1) {
      const factoryResult = await callDecoded(
        provider,
        this.#deployment.v3Factory.address,
        V3_FACTORY_INTERFACE,
        'getPool',
        [
          route.assets[index].address,
          route.assets[index + 1].address,
          route.fees[index]
        ],
        blockTag
      )
      const pool = getAddress(factoryResult[0] as string)
      if (pool !== getAddress(route.pools[index])) {
        throw new Error('The PancakeSwap V3 route no longer matches its factory')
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
    const sdkPath = encodePancakeV3SdkRoute({
      chainId: this.#deployment.chainId,
      deployerAddress: this.#deployment.v3Deployer.address,
      assets: route.assets,
      fees: route.fees,
      pools: route.pools,
      states
    })
    if (sdkPath.toLowerCase() !== route.path.toLowerCase()) {
      throw new Error('The PancakeSwap V3 path differs from the official SDK encoding')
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
}
