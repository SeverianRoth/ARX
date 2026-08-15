import { createHash } from 'node:crypto'

import type { Chain } from '@chainlink/ccip-sdk/dist/chain.js'
import { EVMChain } from '@chainlink/ccip-sdk/dist/evm/index.js'
import { SolanaChain } from '@chainlink/ccip-sdk/dist/solana/index.js'
import { PublicKey } from '@solana/web3.js'
import {
  dataLength,
  dataSlice,
  getAddress,
  hexlify,
  Interface,
  isHexString,
  ZeroAddress,
  zeroPadValue,
  type JsonRpcProvider,
  type TransactionRequest
} from 'ethers'

import type { NetworkTransport } from '../network/transport'
import { CROSS_CHAIN_ERC20_INTERFACE } from './crossChainEvmTransactions'
import { circleV2Domains } from './cctpExecutorUpstream'
import {
  getChainlinkCcipNetwork,
  type ChainlinkCcipNetworkConfig
} from './chainlinkCcipConfig'
import type { WormholeAutomaticAsset } from './wormholeAutomaticConfig'

const CCIP_ROUTER_INTERFACE = new Interface([
  'function ccipSend(uint64 destinationChainSelector,(bytes receiver,bytes data,(address token,uint256 amount)[] tokenAmounts,address feeToken,bytes extraArgs) message) payable returns (bytes32)'
])
const ALLOWLIST_INTERFACE = new Interface([
  'function getAllowListEnabled() view returns (bool)'
])
const CIRCLE_BURN_FEES_URL = 'https://iris-api.circle.com'
const CIRCLE_STANDARD_THRESHOLD = 1_000
const MAX_TOKEN_FEE_BPS = 25
const REQUEST_TIMEOUT_MS = 12_000

export interface ChainlinkCcipTopology {
  readonly sourcePool: string
  readonly destinationPool: string
  readonly sourceOnRamp: string
  readonly destinationOffRamps: readonly string[]
  readonly sourcePoolType?: string
  readonly tokenTransferFeeBps?: number
}

function equalAddress(
  family: ChainlinkCcipNetworkConfig['family'],
  left: string,
  right: string
): boolean {
  try {
    if (family === 'solana') {
      const normalize = (value: string): string => {
        if (isHexString(value, 32)) {
          return new PublicKey(Buffer.from(value.slice(2), 'hex')).toBase58()
        }
        return new PublicKey(value).toBase58()
      }
      return normalize(left) === normalize(right)
    }
    const normalize = (value: string): string => {
      if (isHexString(value, 32)) value = dataSlice(value, 12)
      return getAddress(value)
    }
    return normalize(left) === normalize(right)
  } catch {
    return false
  }
}

function enabledAllowlist(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  for (const [key, nested] of Object.entries(value)) {
    if (/allow.*list.*enabled/i.test(key) && nested === true) return true
    if (enabledAllowlist(nested)) return true
  }
  return false
}

function exactZeroEvmAddress(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^0x[a-fA-F0-9]{40}$/u.test(value) &&
    getAddress(value) === ZeroAddress
  )
}

export function isUnrestrictedChainlinkOnRamp(
  family: ChainlinkCcipNetworkConfig['family'],
  config: unknown
): boolean {
  if (!config || typeof config !== 'object' || enabledAllowlist(config)) {
    return false
  }
  const typeAndVersion = Reflect.get(config, 'typeAndVersion')
  if (family === 'evm') {
    // The reviewed 1.5 EVM lane predates OnRamp-level allowlists and message
    // interceptors. Its official ABI exposes neither control. Newer 1.6 lanes
    // are accepted only while both controls remain explicitly disabled.
    if (typeAndVersion === 'EVM2EVMOnRamp 1.5.0') return true
    return (
      typeAndVersion === 'OnRamp 1.6.0' &&
      'allowlistAdmin' in config &&
      exactZeroEvmAddress(Reflect.get(config, 'allowlistAdmin')) &&
      'messageInterceptor' in config &&
      exactZeroEvmAddress(Reflect.get(config, 'messageInterceptor'))
    )
  }
  return (
    typeAndVersion === 'ccip-router 1.6.2' &&
    Reflect.get(config, 'allowListEnabled') === false &&
    Array.isArray(Reflect.get(config, 'allowedSenders')) &&
    (Reflect.get(config, 'allowedSenders') as unknown[]).length === 0
  )
}

function enough(
  limiter: { readonly tokens: bigint } | null,
  amount: bigint,
  label: string
): void {
  if (limiter && limiter.tokens < amount) {
    throw new Error(`CCIP ${label} rate-limit capacity is currently insufficient`)
  }
}

async function assertPoolPolicy(
  chain: Chain,
  pool: string,
  typeAndVersion?: string
): Promise<void> {
  if (
    typeAndVersion &&
    (!/(USDC|CCTP|BurnMint)/i.test(typeAndVersion) ||
      /(Compliance|AllowList|LockRelease)/i.test(typeAndVersion))
  ) {
    throw new Error(`CCIP token pool ${typeAndVersion} is outside ARX policy`)
  }
  if (chain instanceof EVMChain) {
    try {
      const result = await chain.provider.call({
        to: getAddress(pool),
        data: ALLOWLIST_INTERFACE.encodeFunctionData('getAllowListEnabled')
      })
      const [isEnabled] = ALLOWLIST_INTERFACE.decodeFunctionResult(
        'getAllowListEnabled',
        result
      )
      if (isEnabled === true) {
        throw new Error('CCIP token pool has a sender allowlist enabled')
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'CCIP token pool has a sender allowlist enabled'
      ) {
        throw error
      }
      // Most burn/mint pools do not expose the legacy allowlist getter. Their
      // reviewed type is still required above.
    }
    return
  }
  if (chain instanceof SolanaChain) {
    const account = await chain.connection.getAccountInfo(new PublicKey(pool))
    if (!account || account.data.length <= 331) {
      throw new Error('CCIP Solana token-pool state is truncated')
    }
    // Official BaseConfig layout: discriminator(8), version(1), fields, then
    // canAcceptLiquidity at 330 and listEnabled at 331.
    if (account.data[331] !== 0) {
      throw new Error('CCIP Solana token pool has a sender allowlist enabled')
    }
  }
}

export async function inspectChainlinkCcipTopology(input: {
  readonly source: Chain
  readonly destination: Chain
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly amountInAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
}): Promise<ChainlinkCcipTopology> {
  const sourceNetwork = getChainlinkCcipNetwork(input.sourceAsset.networkId)
  const destinationNetwork = getChainlinkCcipNetwork(
    input.destinationAsset.networkId
  )
  if (
    !sourceNetwork ||
    !destinationNetwork ||
    input.source.network.chainSelector !== sourceNetwork.chainSelector ||
    input.destination.network.chainSelector !==
      destinationNetwork.chainSelector ||
    input.sourceAsset.symbol !== 'USDC' ||
    input.destinationAsset.symbol !== 'USDC' ||
    input.sourceAsset.canonicality !== 'issuer-native' ||
    input.destinationAsset.canonicality !== 'issuer-native' ||
    input.sourceAsset.native ||
    input.destinationAsset.native
  ) {
    throw new Error('CCIP topology received a non-exact asset route')
  }

  const [sourceRegistry, destinationRegistry, sourceOnRamp] =
    await Promise.all([
      input.source.getTokenAdminRegistryFor(
        sourceNetwork.router,
        destinationNetwork.chainSelector
      ),
      input.destination.getTokenAdminRegistryFor(
        destinationNetwork.router,
        sourceNetwork.chainSelector
      ),
      input.source.getOnRampForRouter(
        sourceNetwork.router,
        destinationNetwork.chainSelector
      )
    ])
  if (
    !equalAddress(sourceNetwork.family, sourceRegistry, sourceNetwork.tokenAdminRegistry) ||
    !equalAddress(
      destinationNetwork.family,
      destinationRegistry,
      destinationNetwork.tokenAdminRegistry
    )
  ) {
    throw new Error('CCIP Router resolved an unpinned token registry')
  }

  const [sourceRegistration, destinationRegistration, onRampConfig] =
    await Promise.all([
      input.source.getRegistryTokenConfig(sourceRegistry, input.sourceAsset.token),
      input.destination.getRegistryTokenConfig(
        destinationRegistry,
        input.destinationAsset.token
      ),
      input.source.getOnRampConfig(
        sourceOnRamp,
        destinationNetwork.chainSelector
      )
    ])
  if (!sourceRegistration.tokenPool || !destinationRegistration.tokenPool) {
    throw new Error('CCIP token registration has no active pool')
  }
  if (
    !equalAddress(sourceNetwork.family, onRampConfig.router, sourceNetwork.router) ||
    !isUnrestrictedChainlinkOnRamp(sourceNetwork.family, onRampConfig)
  ) {
    throw new Error('CCIP lane has unapproved OnRamp controls')
  }

  const sourcePool = sourceRegistration.tokenPool
  const destinationPool = destinationRegistration.tokenPool
  const [sourcePoolConfig, destinationPoolConfig, sourceRemote, destinationRemote] =
    await Promise.all([
      input.source.getTokenPoolConfig(sourcePool, {
        destChainSelector: destinationNetwork.chainSelector,
        finality: 0,
        tokenArgs: '0x'
      }),
      input.destination.getTokenPoolConfig(destinationPool),
      input.source.getTokenPoolRemote(
        sourcePool,
        destinationNetwork.chainSelector
      ),
      input.destination.getTokenPoolRemote(
        destinationPool,
        sourceNetwork.chainSelector
      )
    ])
  if (
    !equalAddress(sourceNetwork.family, sourcePoolConfig.token, input.sourceAsset.token) ||
    !equalAddress(sourceNetwork.family, sourcePoolConfig.router, sourceNetwork.router) ||
    !equalAddress(
      destinationNetwork.family,
      destinationPoolConfig.token,
      input.destinationAsset.token
    ) ||
    !equalAddress(
      destinationNetwork.family,
      destinationPoolConfig.router,
      destinationNetwork.router
    ) ||
    !equalAddress(
      destinationNetwork.family,
      sourceRemote.remoteToken,
      input.destinationAsset.token
    ) ||
    !equalAddress(
      sourceNetwork.family,
      destinationRemote.remoteToken,
      input.sourceAsset.token
    ) ||
    !sourceRemote.remotePools.some((pool) =>
      equalAddress(destinationNetwork.family, pool, destinationPool)
    ) ||
    !destinationRemote.remotePools.some((pool) =>
      equalAddress(sourceNetwork.family, pool, sourcePool)
    )
  ) {
    throw new Error('CCIP reciprocal token-pool identity check failed')
  }
  enough(sourceRemote.outboundRateLimiterState, input.amountInAtomic, 'outbound')
  enough(
    destinationRemote.inboundRateLimiterState,
    input.amountOutMinimumAtomic,
    'inbound'
  )
  await Promise.all([
    assertPoolPolicy(input.source, sourcePool, sourcePoolConfig.typeAndVersion),
    assertPoolPolicy(
      input.destination,
      destinationPool,
      destinationPoolConfig.typeAndVersion
    )
  ])

  const destinationOffRamps = await input.destination.getOffRampsForRouter(
    destinationNetwork.router,
    sourceNetwork.chainSelector
  )
  if (destinationOffRamps.length === 0) {
    throw new Error('CCIP destination Router has no matching OffRamp')
  }
  const connected = await Promise.all(
    destinationOffRamps.map(async (offRamp) => ({
      offRamp,
      onRamps: await input.destination.getOnRampsForOffRamp(
        offRamp,
        sourceNetwork.chainSelector
      )
    }))
  )
  const acceptedOffRamps = connected
    .filter(({ onRamps }) =>
      onRamps.some((candidate) =>
        equalAddress(sourceNetwork.family, candidate, sourceOnRamp)
      )
    )
    .map(({ offRamp }) => offRamp)
  if (acceptedOffRamps.length === 0) {
    throw new Error('CCIP source OnRamp is not accepted by the destination')
  }

  const transferFee =
    'tokenTransferFeeConfig' in sourcePoolConfig
      ? sourcePoolConfig.tokenTransferFeeConfig
      : undefined
  return {
    sourcePool,
    destinationPool,
    sourceOnRamp,
    destinationOffRamps: Object.freeze(acceptedOffRamps),
    ...(sourcePoolConfig.typeAndVersion
      ? { sourcePoolType: sourcePoolConfig.typeAndVersion }
      : {}),
    ...(transferFee?.isEnabled
      ? { tokenTransferFeeBps: transferFee.finalityTransferFeeBps }
      : {})
  }
}

function circleDomain(asset: WormholeAutomaticAsset): number {
  const domain = (circleV2Domains.Mainnet as Partial<Record<string, number>>)[
    asset.chain
  ]
  if (domain === undefined) {
    throw new Error(`Circle has no mainnet domain for ${asset.chain}`)
  }
  return domain
}

export async function quoteChainlinkCcipTokenFee(input: {
  readonly transport: NetworkTransport
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly topology: ChainlinkCcipTopology
  readonly amountInAtomic: bigint
}): Promise<{ readonly feeAtomic: bigint; readonly feeBasisPoints: number }> {
  if (input.topology.tokenTransferFeeBps !== undefined) {
    const bps = input.topology.tokenTransferFeeBps
    if (!Number.isInteger(bps) || bps < 0 || bps > MAX_TOKEN_FEE_BPS) {
      throw new Error('CCIP token-pool fee exceeds ARX policy')
    }
    return {
      feeAtomic: (input.amountInAtomic * BigInt(bps)) / 10_000n,
      feeBasisPoints: bps
    }
  }
  if (!/(USDC|CCTP)/i.test(input.topology.sourcePoolType ?? '')) {
    return { feeAtomic: 0n, feeBasisPoints: 0 }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await input.transport.fetch(
      `${CIRCLE_BURN_FEES_URL}/v2/burn/USDC/fees/${circleDomain(
        input.sourceAsset
      )}/${circleDomain(input.destinationAsset)}`,
      { method: 'GET', signal: controller.signal }
    )
  } finally {
    clearTimeout(timeout)
  }
  if (!response.ok) throw new Error('Circle burn-fee service rejected the quote')
  const body: unknown = await response.json()
  if (!Array.isArray(body)) throw new Error('Circle returned invalid burn fees')
  const standard = body.find(
    (value): value is { finalityThreshold: number; minimumFee: number } =>
      !!value &&
      typeof value === 'object' &&
      typeof value.finalityThreshold === 'number' &&
      value.finalityThreshold > CIRCLE_STANDARD_THRESHOLD &&
      typeof value.minimumFee === 'number'
  )
  if (
    !standard ||
    !Number.isFinite(standard.minimumFee) ||
    standard.minimumFee < 0 ||
    standard.minimumFee > MAX_TOKEN_FEE_BPS
  ) {
    throw new Error('Circle standard burn fee is outside ARX policy')
  }
  const milliBps = Math.round(standard.minimumFee * 1_000)
  return {
    feeAtomic: (input.amountInAtomic * BigInt(milliBps)) / 10_000_000n,
    feeBasisPoints: Math.ceil(standard.minimumFee)
  }
}

function encodedDestination(
  destination: ChainlinkCcipNetworkConfig,
  address: string
): string {
  return destination.family === 'evm'
    ? zeroPadValue(getAddress(address), 32)
    : hexlify(new PublicKey(address).toBytes())
}

export function validateChainlinkCcipEvmTransactions(input: {
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly nativeFee: bigint
  readonly transactions: readonly TransactionRequest[]
}): TransactionRequest {
  const source = getChainlinkCcipNetwork(input.sourceAsset.networkId)
  const destination = getChainlinkCcipNetwork(input.destinationAsset.networkId)
  if (!source || source.family !== 'evm' || !destination) {
    throw new Error('CCIP EVM validator received an unsupported route')
  }
  if (input.transactions.length < 1 || input.transactions.length > 2) {
    throw new Error('CCIP SDK returned an unexpected EVM transaction count')
  }
  for (const approval of input.transactions.slice(0, -1)) {
    if (
      getAddress(String(approval.from)) !== getAddress(input.sourceAddress) ||
      getAddress(String(approval.to)) !== getAddress(input.sourceAsset.token) ||
      BigInt(approval.value ?? 0) !== 0n
    ) {
      throw new Error('CCIP SDK approval targets an unexpected contract')
    }
    const [spender, amount] = CROSS_CHAIN_ERC20_INTERFACE.decodeFunctionData(
      'approve',
      String(approval.data)
    )
    if (
      getAddress(String(spender)) !== getAddress(source.router) ||
      BigInt(amount) !== input.amountInAtomic
    ) {
      throw new Error('CCIP SDK approval is not exact')
    }
  }
  const transaction = input.transactions.at(-1)!
  if (
    getAddress(String(transaction.from)) !== getAddress(input.sourceAddress) ||
    getAddress(String(transaction.to)) !== getAddress(source.router) ||
    BigInt(transaction.value ?? 0) !== input.nativeFee
  ) {
    throw new Error('CCIP send envelope differs from the reviewed route')
  }
  const [selector, message] = CCIP_ROUTER_INTERFACE.decodeFunctionData(
    'ccipSend',
    String(transaction.data)
  )
  const tokens = message.tokenAmounts as readonly {
    token: string
    amount: bigint
  }[]
  if (
    BigInt(selector) !== destination.chainSelector ||
    String(message.receiver).toLowerCase() !==
      (destination.family === 'solana'
        ? `0x${'00'.repeat(32)}`
        : encodedDestination(destination, input.destinationAddress).toLowerCase()) ||
    dataLength(message.data) !== 0 ||
    tokens.length !== 1 ||
    getAddress(tokens[0].token) !== getAddress(input.sourceAsset.token) ||
    BigInt(tokens[0].amount) !== input.amountInAtomic ||
    getAddress(message.feeToken) !== ZeroAddress
  ) {
    throw new Error('CCIP ccipSend calldata differs from the reviewed intent')
  }
  const extra = EVMChain.decodeExtraArgs(message.extraArgs)
  if (!extra || !('allowOutOfOrderExecution' in extra)) {
    throw new Error('CCIP send uses unknown destination arguments')
  }
  if (destination.family === 'evm') {
    if (
      extra._tag !== 'EVMExtraArgsV2' ||
      BigInt(extra.gasLimit) !== 0n ||
      extra.allowOutOfOrderExecution !== true
    ) {
      throw new Error('CCIP EVM token-only arguments exceed ARX policy')
    }
  } else {
    if (
      extra._tag !== 'SVMExtraArgsV1' ||
      BigInt(extra.computeUnits) !== 0n ||
      extra.allowOutOfOrderExecution !== true ||
      extra.tokenReceiver !== input.destinationAddress ||
      extra.accounts.length !== 0 ||
      BigInt(extra.accountIsWritableBitmap) !== 0n
    ) {
      throw new Error('CCIP Solana token-only arguments exceed ARX policy')
    }
  }
  return {
    from: getAddress(input.sourceAddress),
    to: getAddress(source.router),
    data: String(transaction.data),
    value: input.nativeFee
  }
}

export function calculateChainlinkCcipCommitment(input: {
  readonly sourceAsset: WormholeAutomaticAsset
  readonly destinationAsset: WormholeAutomaticAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  readonly amountOutMinimumAtomic: bigint
  readonly nativeFee: bigint
  readonly transaction: TransactionRequest
  readonly quoteDeadline: string
}): string {
  return `0x${createHash('sha256')
    .update(
      JSON.stringify({
        provider: 'chainlink-ccip',
        source: input.sourceAsset.optionId,
        destination: input.destinationAsset.optionId,
        sourceAddress: input.sourceAddress.toLowerCase(),
        destinationAddress: input.destinationAddress,
        amountInAtomic: input.amountInAtomic.toString(),
        amountOutMinimumAtomic: input.amountOutMinimumAtomic.toString(),
        nativeFee: input.nativeFee.toString(),
        to: String(input.transaction.to).toLowerCase(),
        data: String(input.transaction.data).toLowerCase(),
        value: BigInt(input.transaction.value ?? 0).toString(),
        quoteDeadline: input.quoteDeadline
      })
    )
    .digest('hex')}`
}
