import { createHash } from 'node:crypto'

import {
  AbiCoder,
  getAddress,
  Interface,
  keccak256,
  ZeroAddress,
  zeroPadValue,
  type JsonRpcProvider,
  type TransactionRequest
} from 'ethers'

import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS,
  proportionalFeeAtomic,
  splitProportionalFeeAtomic
} from '../../shared/arxFees'
import type { EthereumSwapAsset } from './ethereumSwapConfig'
import {
  getStargateV2Deployment,
  type StargateV2Deployment
} from './stargateV2Config'
import {
  resolveStargateV2DvnProviders,
  type StargateV2DvnProvider
} from './stargateV2DvnRegistry'

const STARGATE_NOT_ENTERED = 1n
const STARGATE_POOL_TYPE = 0n
const CONFIG_TYPE_EXECUTOR = 1
const CONFIG_TYPE_ULN = 2
const STARGATE_V2_WRAPPER_FEE_BASIS_POINTS = 2
const STARGATE_V2_PARTNER_ID = '0x0000'

/**
 * Canonical Multicall3 deployment pinned from mds1/multicall at
 * b667d67ecfa5361a81e8f110234ce242613b0012 (MIT). The runtime hash was
 * independently checked on every ARX native-ETH Stargate source chain.
 */
export const STARGATE_V2_MULTICALL3_ADDRESS =
  '0xcA11bde05977b3631167028862bE2a173976CA11' as const
export const STARGATE_V2_MULTICALL3_RUNTIME_CODE_HASH =
  '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891' as const

/** Official Stargate V2 OFTWrapper runtime shared by the pinned deployments. */
export const STARGATE_V2_OFT_WRAPPER_RUNTIME_CODE_HASH =
  '0xb3299ca39e009a2dc8894ec7f234c5d149bcd0e3d0c53d7667f6f521d0eee711' as const

const MULTICALL3 = new Interface([
  'function aggregate3Value(tuple(address target,bool allowFailure,uint256 value,bytes callData)[] calls) payable returns (tuple(bool success,bytes returnData)[] returnData)'
])

const ENDPOINT = new Interface([
  'function eid() view returns (uint32)',
  'function getSendLibrary(address sender,uint32 dstEid) view returns (address)',
  'function getReceiveLibrary(address receiver,uint32 srcEid) view returns (address lib,bool isDefault)',
  'function isRegisteredLibrary(address lib) view returns (bool)',
  'function isSupportedEid(uint32 eid) view returns (bool)',
  'function isValidReceiveLibrary(address receiver,uint32 srcEid,address lib) view returns (bool)',
  'function getConfig(address oapp,address lib,uint32 eid,uint32 configType) view returns (bytes)'
])

const ABI = AbiCoder.defaultAbiCoder()

export interface StargateV2UlnSecurity {
  readonly confirmations: bigint
  readonly requiredDvns: readonly string[]
  readonly optionalDvns: readonly string[]
  readonly optionalThreshold: number
}

export interface StargateV2Topology {
  readonly sourceEndpoint: string
  readonly destinationEndpoint: string
  readonly sendLibrary: string
  readonly receiveLibrary: string
  readonly executor: string
  readonly sendSecurity: StargateV2UlnSecurity
  readonly receiveSecurity: StargateV2UlnSecurity
  readonly requiredDvnProviders: readonly StargateV2DvnProvider[]
  readonly optionalDvnProviders: readonly StargateV2DvnProvider[]
  readonly sharedDecimals: number
  readonly availableCreditAtomic: bigint
}

export interface StargateV2SendIntent {
  readonly sourceAsset: EthereumSwapAsset
  readonly destinationAsset: EthereumSwapAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountInAtomic: bigint
  /** Minimum encoded by the source pool's send(), in source-local decimals. */
  readonly sourceAmountOutMinimumAtomic: bigint
  readonly nativeMessagingFee: bigint
  readonly transaction: TransactionRequest
}

export type StargateV2FeeExecutionMode =
  | 'legacy-direct'
  | 'official-oft-wrapper'
  | 'multicall3-native'

export interface StargateV2FeePlan {
  readonly mode: Exclude<StargateV2FeeExecutionMode, 'legacy-direct'>
  readonly arxFeeAtomic: bigint
  readonly officialWrapperFeeAtomic: bigint
  readonly bridgeAmountInAtomic: bigint
  readonly approvalSpender?: string
}

export interface DecodedStargateV2SourceTransaction {
  readonly mode: StargateV2FeeExecutionMode
  readonly grossAmountInAtomic: bigint
  /** Undefined for OFTWrapper calldata because its mutable fee is read on-chain. */
  readonly bridgeAmountInAtomic?: bigint
  readonly sourceAmountOutMinimumAtomic: bigint
  readonly nativeMessagingFee: bigint
  readonly arxFeeAtomic: bigint
  readonly expectedPoolCallerAddress: string
  readonly approvalSpender?: string
}

async function query(
  provider: JsonRpcProvider,
  target: string,
  iface: Interface,
  name: string,
  args: readonly unknown[] = [],
  from?: string
): Promise<ReturnType<Interface['decodeFunctionResult']>> {
  const data = iface.encodeFunctionData(name, args)
  const result = await provider.call({
    to: getAddress(target),
    data,
    ...(from ? { from: getAddress(from) } : {})
  })
  return iface.decodeFunctionResult(name, result)
}

function exactAddress(left: unknown, right: string): boolean {
  return getAddress(String(left)) === getAddress(right)
}

function addressBytes32(address: string): string {
  return zeroPadValue(getAddress(address), 32).toLowerCase()
}

function expectedToken(asset: EthereumSwapAsset): string {
  return asset.native ? ZeroAddress : getAddress(asset.address)
}

async function assertCode(
  provider: JsonRpcProvider,
  address: string,
  label: string
): Promise<void> {
  const code = await provider.getCode(getAddress(address))
  if (code === '0x') throw new Error(`${label} has no deployed bytecode`)
}

async function assertCodeHash(
  provider: JsonRpcProvider,
  address: string,
  expectedHash: string,
  label: string
): Promise<void> {
  const code = await provider.getCode(getAddress(address))
  if (code === '0x' || keccak256(code).toLowerCase() !== expectedHash) {
    throw new Error(`${label} runtime differs from the pinned deployment`)
  }
}

/**
 * Revalidates the exact fee executor and computes the source split. This is
 * called both while quoting and immediately before signing so a mutable
 * Stargate wrapper cannot silently change the reviewed fee schedule.
 */
export async function verifyStargateV2FeePlan(
  provider: JsonRpcProvider,
  sourceAsset: EthereumSwapAsset,
  grossAmountInAtomic: bigint
): Promise<StargateV2FeePlan> {
  const source = getStargateV2Deployment(sourceAsset)
  if (!source) throw new Error('Stargate V2 has no source fee deployment')
  const { feeAmount: arxFeeAtomic, netAmount: afterArxFeeAtomic } =
    splitProportionalFeeAtomic(
      grossAmountInAtomic,
      ARX_SWAP_FEE_BASIS_POINTS
    )

  if (sourceAsset.native) {
    await assertCodeHash(
      provider,
      STARGATE_V2_MULTICALL3_ADDRESS,
      STARGATE_V2_MULTICALL3_RUNTIME_CODE_HASH,
      'Multicall3'
    )
    return Object.freeze({
      mode: 'multicall3-native' as const,
      arxFeeAtomic,
      officialWrapperFeeAtomic: 0n,
      bridgeAmountInAtomic: afterArxFeeAtomic
    })
  }

  const tokenAddress = getAddress(sourceAsset.address)
  const [denominator, callerBpsCap, amountAndFees] = await Promise.all([
    query(provider, source.wrapperAddress, source.wrapperInterface, 'BPS_DENOMINATOR'),
    query(provider, source.wrapperAddress, source.wrapperInterface, 'callerBpsCap'),
    query(provider, source.wrapperAddress, source.wrapperInterface, 'getAmountAndFees', [
      tokenAddress,
      grossAmountInAtomic,
      ARX_SWAP_FEE_BASIS_POINTS
    ]),
    assertCodeHash(
      provider,
      source.wrapperAddress,
      STARGATE_V2_OFT_WRAPPER_RUNTIME_CODE_HASH,
      'Stargate OFTWrapper'
    )
  ])
  const bridgeAmountInAtomic = BigInt(String(amountAndFees[0]))
  const officialWrapperFeeAtomic = BigInt(String(amountAndFees[1]))
  const callerFeeAtomic = BigInt(String(amountAndFees[2]))
  const expectedWrapperFeeAtomic = proportionalFeeAtomic(
    grossAmountInAtomic,
    STARGATE_V2_WRAPPER_FEE_BASIS_POINTS
  )
  if (
    BigInt(String(denominator[0])) !== 10_000n ||
    BigInt(String(callerBpsCap[0])) < BigInt(ARX_SWAP_FEE_BASIS_POINTS) ||
    callerFeeAtomic !== arxFeeAtomic ||
    officialWrapperFeeAtomic !== expectedWrapperFeeAtomic ||
    bridgeAmountInAtomic !==
      grossAmountInAtomic - arxFeeAtomic - officialWrapperFeeAtomic ||
    bridgeAmountInAtomic <= 0n
  ) {
    throw new Error('Stargate OFTWrapper fee state differs from the reviewed policy')
  }
  return Object.freeze({
    mode: 'official-oft-wrapper' as const,
    arxFeeAtomic,
    officialWrapperFeeAtomic,
    bridgeAmountInAtomic,
    approvalSpender: source.wrapperAddress
  })
}

async function verifyPool(
  provider: JsonRpcProvider,
  asset: EthereumSwapAsset,
  remoteEndpointId: number
): Promise<{
  readonly deployment: StargateV2Deployment
  readonly endpoint: string
  readonly sharedDecimals: number
  readonly creditAtomic: bigint
}> {
  const deployment = getStargateV2Deployment(asset)
  if (!deployment) throw new Error('Stargate V2 has no exact pool for the asset')
  const iface = deployment.poolInterface
  const [token, sharedDecimalsResult, localEid, status, stargateType, config, path] =
    await Promise.all([
      query(provider, deployment.poolAddress, iface, 'token'),
      query(provider, deployment.poolAddress, iface, 'sharedDecimals'),
      query(provider, deployment.poolAddress, iface, 'localEid'),
      query(provider, deployment.poolAddress, iface, 'status'),
      query(provider, deployment.poolAddress, iface, 'stargateType'),
      query(provider, deployment.poolAddress, iface, 'getAddressConfig'),
      query(provider, deployment.poolAddress, iface, 'paths', [remoteEndpointId])
    ])
  const sharedDecimals = Number(sharedDecimalsResult[0])
  if (
    !exactAddress(token[0], expectedToken(asset)) ||
    Number(localEid[0]) !== deployment.endpointId ||
    BigInt(status[0]) !== STARGATE_NOT_ENTERED ||
    BigInt(stargateType[0]) !== STARGATE_POOL_TYPE ||
    !Number.isInteger(sharedDecimals) ||
    sharedDecimals < 0 ||
    sharedDecimals > asset.decimals
  ) {
    throw new Error('Stargate V2 pool identity or live state is invalid')
  }
  const addressConfig = config[0] as readonly unknown[]
  if (
    !exactAddress(addressConfig[0], deployment.feeLibAddress) ||
    !exactAddress(addressConfig[3], deployment.tokenMessagingAddress)
  ) {
    throw new Error('Stargate V2 pool roles differ from the official registry')
  }
  const endpointResult = await query(
    provider,
    deployment.poolAddress,
    iface,
    'endpoint'
  )
  const endpoint = getAddress(String(endpointResult[0]))
  const tokenMessaging = deployment.tokenMessagingInterface
  const [messagingEndpoint, assetId] = await Promise.all([
    query(
      provider,
      deployment.tokenMessagingAddress,
      tokenMessaging,
      'endpoint'
    ),
    query(
      provider,
      deployment.tokenMessagingAddress,
      tokenMessaging,
      'assetIds',
      [deployment.poolAddress]
    )
  ])
  if (!exactAddress(messagingEndpoint[0], endpoint) || BigInt(assetId[0]) <= 0n) {
    throw new Error('Stargate V2 pool is not registered with TokenMessaging')
  }
  const registeredPool = await query(
    provider,
    deployment.tokenMessagingAddress,
    tokenMessaging,
    'stargateImpls',
    [assetId[0]]
  )
  if (!exactAddress(registeredPool[0], deployment.poolAddress)) {
    throw new Error('Stargate V2 TokenMessaging resolves a different pool')
  }
  const endpointEid = await query(provider, endpoint, ENDPOINT, 'eid')
  if (Number(endpointEid[0]) !== deployment.endpointId) {
    throw new Error('Stargate V2 uses an unexpected LayerZero endpoint')
  }
  await Promise.all([
    assertCode(provider, deployment.poolAddress, 'Stargate V2 pool'),
    assertCode(provider, deployment.tokenMessagingAddress, 'Stargate TokenMessaging'),
    assertCode(provider, endpoint, 'LayerZero endpoint')
  ])
  const creditShared = BigInt(path[0])
  const creditAtomic = creditShared * 10n ** BigInt(asset.decimals - sharedDecimals)
  return { deployment, endpoint, sharedDecimals, creditAtomic }
}

function decodeUln(bytes: string): StargateV2UlnSecurity {
  const decoded = ABI.decode(
    [
      'tuple(uint64 confirmations,uint8 requiredDVNCount,uint8 optionalDVNCount,uint8 optionalDVNThreshold,address[] requiredDVNs,address[] optionalDVNs)'
    ],
    bytes
  )[0] as readonly unknown[]
  const confirmations = BigInt(String(decoded[0]))
  const requiredCount = Number(decoded[1])
  const optionalCount = Number(decoded[2])
  const optionalThreshold = Number(decoded[3])
  const requiredDvns = (decoded[4] as readonly string[]).map((address) =>
    getAddress(address)
  )
  const optionalDvns = (decoded[5] as readonly string[]).map((address) =>
    getAddress(address)
  )
  if (
    confirmations <= 0n ||
    requiredDvns.length !== requiredCount ||
    optionalDvns.length !== optionalCount ||
    optionalThreshold < 0 ||
    optionalThreshold > optionalCount ||
    (requiredCount === 0 && optionalThreshold === 0) ||
    [...requiredDvns, ...optionalDvns].some(
      (address) => address === ZeroAddress
    )
  ) {
    throw new Error('LayerZero route has an invalid or empty DVN policy')
  }
  return Object.freeze({
    confirmations,
    requiredDvns: Object.freeze(requiredDvns),
    optionalDvns: Object.freeze(optionalDvns),
    optionalThreshold
  })
}

function sameProviderSet(
  left: readonly StargateV2DvnProvider[],
  right: readonly StargateV2DvnProvider[]
): boolean {
  return [...left].sort().join('\n') === [...right].sort().join('\n')
}

export async function verifyStargateV2Topology(
  sourceProvider: JsonRpcProvider,
  destinationProvider: JsonRpcProvider,
  sourceAsset: EthereumSwapAsset,
  destinationAsset: EthereumSwapAsset
): Promise<StargateV2Topology> {
  const sourceDeployment = getStargateV2Deployment(sourceAsset)
  const destinationDeployment = getStargateV2Deployment(destinationAsset)
  if (!sourceDeployment || !destinationDeployment) {
    throw new Error('Stargate V2 has no exact deployment for this route')
  }
  const source = await verifyPool(
    sourceProvider,
    sourceAsset,
    destinationDeployment.endpointId
  )
  const destination = await verifyPool(
    destinationProvider,
    destinationAsset,
    source.deployment.endpointId
  )
  if (source.deployment.group !== destination.deployment.group) {
    throw new Error('Stargate V2 route crosses unrelated pool assets')
  }
  if (source.sharedDecimals !== destination.sharedDecimals) {
    throw new Error('Stargate V2 pools disagree on shared decimals')
  }
  const [sourcePeer, destinationPeer] = await Promise.all([
    query(
      sourceProvider,
      source.deployment.tokenMessagingAddress,
      source.deployment.tokenMessagingInterface,
      'peers',
      [destination.deployment.endpointId]
    ),
    query(
      destinationProvider,
      destination.deployment.tokenMessagingAddress,
      destination.deployment.tokenMessagingInterface,
      'peers',
      [source.deployment.endpointId]
    )
  ])
  if (
    String(sourcePeer[0]).toLowerCase() !==
      addressBytes32(destination.deployment.tokenMessagingAddress) ||
    String(destinationPeer[0]).toLowerCase() !==
      addressBytes32(source.deployment.tokenMessagingAddress)
  ) {
    throw new Error('Stargate V2 TokenMessaging peers are not reciprocal')
  }
  const sendLibraryResult = await query(
    sourceProvider,
    source.endpoint,
    ENDPOINT,
    'getSendLibrary',
    [source.deployment.tokenMessagingAddress, destination.deployment.endpointId]
  )
  const receiveLibraryResult = await query(
    destinationProvider,
    destination.endpoint,
    ENDPOINT,
    'getReceiveLibrary',
    [destination.deployment.tokenMessagingAddress, source.deployment.endpointId]
  )
  const sendLibrary = getAddress(String(sendLibraryResult[0]))
  const receiveLibrary = getAddress(String(receiveLibraryResult[0]))
  const [sendRegistered, destinationSupported, receiveRegistered, receiveValid] =
    await Promise.all([
      query(sourceProvider, source.endpoint, ENDPOINT, 'isRegisteredLibrary', [
        sendLibrary
      ]),
      query(sourceProvider, source.endpoint, ENDPOINT, 'isSupportedEid', [
        destination.deployment.endpointId
      ]),
      query(
        destinationProvider,
        destination.endpoint,
        ENDPOINT,
        'isRegisteredLibrary',
        [receiveLibrary]
      ),
      query(
        destinationProvider,
        destination.endpoint,
        ENDPOINT,
        'isValidReceiveLibrary',
        [
          destination.deployment.tokenMessagingAddress,
          source.deployment.endpointId,
          receiveLibrary
        ]
      )
    ])
  if (
    sendRegistered[0] !== true ||
    destinationSupported[0] !== true ||
    receiveRegistered[0] !== true ||
    receiveValid[0] !== true
  ) {
    throw new Error('Stargate V2 LayerZero libraries are unavailable')
  }
  const [executorBytes, sendUlnBytes, receiveUlnBytes] = await Promise.all([
    query(sourceProvider, source.endpoint, ENDPOINT, 'getConfig', [
      source.deployment.tokenMessagingAddress,
      sendLibrary,
      destination.deployment.endpointId,
      CONFIG_TYPE_EXECUTOR
    ]),
    query(sourceProvider, source.endpoint, ENDPOINT, 'getConfig', [
      source.deployment.tokenMessagingAddress,
      sendLibrary,
      destination.deployment.endpointId,
      CONFIG_TYPE_ULN
    ]),
    query(destinationProvider, destination.endpoint, ENDPOINT, 'getConfig', [
      destination.deployment.tokenMessagingAddress,
      receiveLibrary,
      source.deployment.endpointId,
      CONFIG_TYPE_ULN
    ])
  ])
  const executorConfig = ABI.decode(
    ['tuple(uint32 maxMessageSize,address executor)'],
    String(executorBytes[0])
  )[0] as readonly [bigint, string]
  const executor = getAddress(String(executorConfig[1]))
  if (BigInt(executorConfig[0]) <= 0n || executor === ZeroAddress) {
    throw new Error('Stargate V2 route has no active LayerZero Executor')
  }
  const sendSecurity = decodeUln(String(sendUlnBytes[0]))
  const receiveSecurity = decodeUln(String(receiveUlnBytes[0]))
  const sendRequiredProviders = resolveStargateV2DvnProviders(
    source.deployment.endpointId,
    sendSecurity.requiredDvns
  )
  const receiveRequiredProviders = resolveStargateV2DvnProviders(
    destination.deployment.endpointId,
    receiveSecurity.requiredDvns
  )
  const sendOptionalProviders = resolveStargateV2DvnProviders(
    source.deployment.endpointId,
    sendSecurity.optionalDvns
  )
  const receiveOptionalProviders = resolveStargateV2DvnProviders(
    destination.deployment.endpointId,
    receiveSecurity.optionalDvns
  )
  if (
    sendSecurity.confirmations !== receiveSecurity.confirmations ||
    sendSecurity.optionalThreshold !== receiveSecurity.optionalThreshold ||
    !sameProviderSet(sendRequiredProviders, receiveRequiredProviders) ||
    !sameProviderSet(sendOptionalProviders, receiveOptionalProviders)
  ) {
    throw new Error('Stargate V2 send and receive DVN policies do not match')
  }
  await Promise.all([
    assertCode(sourceProvider, sendLibrary, 'LayerZero send library'),
    assertCode(destinationProvider, receiveLibrary, 'LayerZero receive library'),
    assertCode(sourceProvider, executor, 'LayerZero Executor'),
    ...sendSecurity.requiredDvns.map((dvn) =>
      assertCode(sourceProvider, dvn, 'LayerZero required DVN')
    ),
    ...sendSecurity.optionalDvns.map((dvn) =>
      assertCode(sourceProvider, dvn, 'LayerZero optional DVN')
    ),
    ...receiveSecurity.requiredDvns.map((dvn) =>
      assertCode(destinationProvider, dvn, 'LayerZero required DVN')
    ),
    ...receiveSecurity.optionalDvns.map((dvn) =>
      assertCode(destinationProvider, dvn, 'LayerZero optional DVN')
    )
  ])
  return Object.freeze({
    sourceEndpoint: source.endpoint,
    destinationEndpoint: destination.endpoint,
    sendLibrary,
    receiveLibrary,
    executor,
    sendSecurity,
    receiveSecurity,
    requiredDvnProviders: Object.freeze([...sendRequiredProviders].sort()),
    optionalDvnProviders: Object.freeze([...sendOptionalProviders].sort()),
    sharedDecimals: source.sharedDecimals,
    availableCreditAtomic: source.creditAtomic
  })
}

function sendParamFor(input: {
  readonly destination: StargateV2Deployment
  readonly destinationAddress: string
  readonly amountAtomic: bigint
  readonly minimumAtomic: bigint
}) {
  return {
    dstEid: input.destination.endpointId,
    to: addressBytes32(input.destinationAddress),
    amountLD: input.amountAtomic,
    minAmountLD: input.minimumAtomic,
    extraOptions: '0x',
    composeMsg: '0x',
    oftCmd: '0x'
  }
}

function encodePoolSend(input: {
  readonly source: StargateV2Deployment
  readonly destination: StargateV2Deployment
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly amountAtomic: bigint
  readonly minimumAtomic: bigint
  readonly nativeMessagingFee: bigint
}): string {
  return input.source.poolInterface.encodeFunctionData('send', [
    sendParamFor({
      destination: input.destination,
      destinationAddress: input.destinationAddress,
      amountAtomic: input.amountAtomic,
      minimumAtomic: input.minimumAtomic
    }),
    { nativeFee: input.nativeMessagingFee, lzTokenFee: 0n },
    getAddress(input.sourceAddress)
  ])
}

function decodePoolSend(input: {
  readonly source: StargateV2Deployment
  readonly destination: StargateV2Deployment
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly data: string
}): {
  readonly amountAtomic: bigint
  readonly minimumAtomic: bigint
  readonly nativeMessagingFee: bigint
} {
  const parsed = input.source.poolInterface.parseTransaction({ data: input.data })
  if (!parsed || parsed.name !== 'send') {
    throw new Error('Stargate V2 source calldata is not send()')
  }
  const sendParam = parsed.args[0] as readonly unknown[]
  const fee = parsed.args[1] as readonly unknown[]
  if (
    Number(sendParam[0]) !== input.destination.endpointId ||
    String(sendParam[1]).toLowerCase() !==
      addressBytes32(input.destinationAddress) ||
    String(sendParam[4]).toLowerCase() !== '0x' ||
    String(sendParam[5]).toLowerCase() !== '0x' ||
    String(sendParam[6]).toLowerCase() !== '0x' ||
    BigInt(String(fee[1])) !== 0n ||
    !exactAddress(parsed.args[2], input.sourceAddress)
  ) {
    throw new Error('Stargate V2 pool send differs from the reviewed Taxi route')
  }
  return {
    amountAtomic: BigInt(String(sendParam[2])),
    minimumAtomic: BigInt(String(sendParam[3])),
    nativeMessagingFee: BigInt(String(fee[0]))
  }
}

export function buildStargateV2SendTransaction(input: Omit<
  StargateV2SendIntent,
  'transaction'
>): TransactionRequest {
  const source = getStargateV2Deployment(input.sourceAsset)
  const destination = getStargateV2Deployment(input.destinationAsset)
  if (!source || !destination || source.group !== destination.group) {
    throw new Error('Stargate V2 cannot build this asset route')
  }
  const sourceAddress = getAddress(input.sourceAddress)

  if (!input.sourceAsset.native) {
    const sendParam = sendParamFor({
      destination,
      destinationAddress: input.destinationAddress,
      amountAtomic: input.amountInAtomic,
      minimumAtomic: input.sourceAmountOutMinimumAtomic
    })
    return {
      from: sourceAddress,
      to: source.wrapperAddress,
      data: source.wrapperInterface.encodeFunctionData(
        'sendOFTAdapterEpv2',
        [
          source.poolAddress,
          sendParam,
          { nativeFee: input.nativeMessagingFee, lzTokenFee: 0n },
          sourceAddress,
          {
            callerBps: ARX_SWAP_FEE_BASIS_POINTS,
            caller: ARX_PUBLIC_TREASURY_ADDRESSES.evm,
            partnerId: STARGATE_V2_PARTNER_ID
          }
        ]
      ),
      value: input.nativeMessagingFee
    }
  }

  const { feeAmount: arxFeeAtomic, netAmount: bridgeAmountInAtomic } =
    splitProportionalFeeAtomic(
      input.amountInAtomic,
      ARX_SWAP_FEE_BASIS_POINTS
    )
  const poolData = encodePoolSend({
    source,
    destination,
    sourceAddress,
    destinationAddress: input.destinationAddress,
    amountAtomic: bridgeAmountInAtomic,
    minimumAtomic: input.sourceAmountOutMinimumAtomic,
    nativeMessagingFee: input.nativeMessagingFee
  })
  return {
    from: sourceAddress,
    to: STARGATE_V2_MULTICALL3_ADDRESS,
    data: MULTICALL3.encodeFunctionData('aggregate3Value', [
      [
        {
          target: ARX_PUBLIC_TREASURY_ADDRESSES.evm,
          allowFailure: false,
          value: arxFeeAtomic,
          callData: '0x'
        },
        {
          target: source.poolAddress,
          allowFailure: false,
          value: bridgeAmountInAtomic + input.nativeMessagingFee,
          callData: poolData
        }
      ]
    ]),
    value: input.amountInAtomic + input.nativeMessagingFee
  }
}

export function inspectStargateV2SourceTransaction(input: {
  readonly sourceAsset: EthereumSwapAsset
  readonly destinationAsset: EthereumSwapAsset
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly transaction: TransactionRequest
}): DecodedStargateV2SourceTransaction {
  const source = getStargateV2Deployment(input.sourceAsset)
  const destination = getStargateV2Deployment(input.destinationAsset)
  if (!source || !destination || source.group !== destination.group) {
    throw new Error('Stargate V2 validator received an unsupported route')
  }
  if (
    input.transaction.from &&
    !exactAddress(input.transaction.from, input.sourceAddress)
  ) {
    throw new Error('Stargate V2 source names the wrong sender')
  }
  if (!input.transaction.to) {
    throw new Error('Stargate V2 source has no transaction target')
  }
  const data = String(input.transaction.data ?? '0x')
  const value = BigInt(input.transaction.value ?? 0)

  if (exactAddress(input.transaction.to, source.wrapperAddress)) {
    if (input.sourceAsset.native) {
      throw new Error('Stargate native source cannot use the ERC-20 wrapper')
    }
    const parsed = source.wrapperInterface.parseTransaction({ data, value })
    if (!parsed || parsed.name !== 'sendOFTAdapterEpv2') {
      throw new Error('Stargate V2 source calldata is not the official wrapper send')
    }
    const sendParam = parsed.args[1] as readonly unknown[]
    const fee = parsed.args[2] as readonly unknown[]
    const feeObject = parsed.args[4] as readonly unknown[]
    const grossAmountInAtomic = BigInt(String(sendParam[2]))
    const { feeAmount: arxFeeAtomic } = splitProportionalFeeAtomic(
      grossAmountInAtomic,
      ARX_SWAP_FEE_BASIS_POINTS
    )
    if (
      !exactAddress(parsed.args[0], source.poolAddress) ||
      Number(sendParam[0]) !== destination.endpointId ||
      String(sendParam[1]).toLowerCase() !==
        addressBytes32(input.destinationAddress) ||
      String(sendParam[4]).toLowerCase() !== '0x' ||
      String(sendParam[5]).toLowerCase() !== '0x' ||
      String(sendParam[6]).toLowerCase() !== '0x' ||
      BigInt(String(fee[1])) !== 0n ||
      !exactAddress(parsed.args[3], input.sourceAddress) ||
      BigInt(String(feeObject[0])) !== BigInt(ARX_SWAP_FEE_BASIS_POINTS) ||
      !exactAddress(feeObject[1], ARX_PUBLIC_TREASURY_ADDRESSES.evm) ||
      String(feeObject[2]).toLowerCase() !== STARGATE_V2_PARTNER_ID ||
      value !== BigInt(String(fee[0]))
    ) {
      throw new Error('Stargate OFTWrapper intent differs from the reviewed fee route')
    }
    return {
      mode: 'official-oft-wrapper',
      grossAmountInAtomic,
      sourceAmountOutMinimumAtomic: BigInt(String(sendParam[3])),
      nativeMessagingFee: BigInt(String(fee[0])),
      arxFeeAtomic,
      expectedPoolCallerAddress: source.wrapperAddress,
      approvalSpender: source.wrapperAddress
    }
  }

  if (exactAddress(input.transaction.to, STARGATE_V2_MULTICALL3_ADDRESS)) {
    if (!input.sourceAsset.native) {
      throw new Error('Stargate ERC-20 source cannot use native Multicall3')
    }
    const parsed = MULTICALL3.parseTransaction({ data, value })
    if (!parsed || parsed.name !== 'aggregate3Value') {
      throw new Error('Stargate V2 source calldata is not aggregate3Value()')
    }
    const calls = parsed.args[0] as readonly (readonly unknown[])[]
    if (calls.length !== 2) {
      throw new Error('Stargate native fee route must contain exactly two calls')
    }
    const feeCall = calls[0]
    const poolCall = calls[1]
    const feeAmount = BigInt(String(feeCall[2]))
    const poolCallValue = BigInt(String(poolCall[2]))
    const poolSend = decodePoolSend({
      source,
      destination,
      sourceAddress: input.sourceAddress,
      destinationAddress: input.destinationAddress,
      data: String(poolCall[3])
    })
    const grossAmountInAtomic = feeAmount + poolSend.amountAtomic
    const expectedSplit = splitProportionalFeeAtomic(
      grossAmountInAtomic,
      ARX_SWAP_FEE_BASIS_POINTS
    )
    if (
      !exactAddress(feeCall[0], ARX_PUBLIC_TREASURY_ADDRESSES.evm) ||
      feeCall[1] !== false ||
      String(feeCall[3]).toLowerCase() !== '0x' ||
      !exactAddress(poolCall[0], source.poolAddress) ||
      poolCall[1] !== false ||
      feeAmount !== expectedSplit.feeAmount ||
      poolSend.amountAtomic !== expectedSplit.netAmount ||
      poolCallValue !==
        poolSend.amountAtomic + poolSend.nativeMessagingFee ||
      value !== grossAmountInAtomic + poolSend.nativeMessagingFee
    ) {
      throw new Error('Stargate native source differs from the reviewed fee route')
    }
    return {
      mode: 'multicall3-native',
      grossAmountInAtomic,
      bridgeAmountInAtomic: poolSend.amountAtomic,
      sourceAmountOutMinimumAtomic: poolSend.minimumAtomic,
      nativeMessagingFee: poolSend.nativeMessagingFee,
      arxFeeAtomic: feeAmount,
      expectedPoolCallerAddress: STARGATE_V2_MULTICALL3_ADDRESS
    }
  }

  if (exactAddress(input.transaction.to, source.poolAddress)) {
    const poolSend = decodePoolSend({
      source,
      destination,
      sourceAddress: input.sourceAddress,
      destinationAddress: input.destinationAddress,
      data
    })
    const expectedValue =
      poolSend.nativeMessagingFee +
      (input.sourceAsset.native ? poolSend.amountAtomic : 0n)
    if (value !== expectedValue) {
      throw new Error('Legacy Stargate source value differs from send()')
    }
    return {
      mode: 'legacy-direct',
      grossAmountInAtomic: poolSend.amountAtomic,
      bridgeAmountInAtomic: poolSend.amountAtomic,
      sourceAmountOutMinimumAtomic: poolSend.minimumAtomic,
      nativeMessagingFee: poolSend.nativeMessagingFee,
      arxFeeAtomic: 0n,
      expectedPoolCallerAddress: getAddress(input.sourceAddress),
      ...(input.sourceAsset.native
        ? {}
        : { approvalSpender: source.poolAddress })
    }
  }

  throw new Error('Stargate V2 source targets an unpinned fee executor')
}

export function validateStargateV2SendTransaction(
  input: StargateV2SendIntent,
  options: { readonly allowLegacyDirect?: boolean } = {}
): { readonly approvalSpender?: string } {
  const decoded = inspectStargateV2SourceTransaction(input)
  if (
    (decoded.mode === 'legacy-direct' && !options.allowLegacyDirect) ||
    decoded.grossAmountInAtomic !== input.amountInAtomic ||
    decoded.sourceAmountOutMinimumAtomic !==
      input.sourceAmountOutMinimumAtomic ||
    decoded.nativeMessagingFee !== input.nativeMessagingFee
  ) {
    throw new Error('Stargate V2 source intent differs from the reviewed Taxi route')
  }
  return decoded.approvalSpender
    ? { approvalSpender: decoded.approvalSpender }
    : {}
}

export function calculateStargateV2Commitment(
  input: StargateV2SendIntent & { readonly quoteDeadline: string }
): string {
  const canonical = JSON.stringify({
    provider: 'stargate',
    protocol: 'stargate-v2-taxi',
    sourceNetworkId: input.sourceAsset.networkId,
    destinationNetworkId: input.destinationAsset.networkId,
    sourceAddress: getAddress(input.sourceAddress).toLowerCase(),
    destinationAddress: getAddress(input.destinationAddress).toLowerCase(),
    fromAssetOptionId: input.sourceAsset.optionId,
    toAssetOptionId: input.destinationAsset.optionId,
    amountInAtomic: input.amountInAtomic.toString(),
    sourceAmountOutMinimumAtomic:
      input.sourceAmountOutMinimumAtomic.toString(),
    nativeMessagingFee: input.nativeMessagingFee.toString(),
    quoteDeadline: input.quoteDeadline,
    transaction: {
      to: getAddress(String(input.transaction.to)).toLowerCase(),
      data: String(input.transaction.data).toLowerCase(),
      value: BigInt(input.transaction.value ?? 0).toString()
    }
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

export async function quoteStargateV2(
  provider: JsonRpcProvider,
  sourceAsset: EthereumSwapAsset,
  destinationAsset: EthereumSwapAsset,
  sourceAddress: string,
  destinationAddress: string,
  amountInAtomic: bigint,
  slippageBasisPoints: number
): Promise<{
  readonly amountSentAtomic: bigint
  readonly bridgeAmountInAtomic: bigint
  readonly arxFeeAtomic: bigint
  readonly officialWrapperFeeAtomic: bigint
  readonly approvalSpender?: string
  /** Destination-chain local atomic units. */
  readonly amountOutAtomic: bigint
  /** Destination-chain local atomic units. */
  readonly amountOutMinimumAtomic: bigint
  /** Source-pool local atomic units used by quoteOFT/send(). */
  readonly sourceAmountOutAtomic: bigint
  /** Source-pool local atomic units encoded as minAmountLD. */
  readonly sourceAmountOutMinimumAtomic: bigint
  readonly nativeMessagingFee: bigint
  readonly transaction: TransactionRequest
}> {
  const source = getStargateV2Deployment(sourceAsset)
  const destination = getStargateV2Deployment(destinationAsset)
  if (!source || !destination || source.group !== destination.group) {
    throw new Error('Stargate V2 cannot quote this route')
  }
  const feePlan = await verifyStargateV2FeePlan(
    provider,
    sourceAsset,
    amountInAtomic
  )
  const poolCaller =
    feePlan.mode === 'multicall3-native'
      ? STARGATE_V2_MULTICALL3_ADDRESS
      : source.wrapperAddress
  const preliminary = {
    dstEid: destination.endpointId,
    to: addressBytes32(destinationAddress),
    amountLD: feePlan.bridgeAmountInAtomic,
    minAmountLD: 1n,
    extraOptions: '0x',
    composeMsg: '0x',
    oftCmd: '0x'
  }
  const quoteOftData = source.poolInterface.encodeFunctionData('quoteOFT', [
    preliminary
  ])
  const quoteOftRaw = await provider.call({
    from: poolCaller,
    to: source.poolAddress,
    data: quoteOftData
  })
  const quoteOft = source.poolInterface.decodeFunctionResult(
    'quoteOFT',
    quoteOftRaw
  )
  const receipt = quoteOft[2] as readonly unknown[]
  const amountSentAtomic = BigInt(String(receipt[0]))
  const sourceAmountOutAtomic = BigInt(String(receipt[1]))
  if (
    amountSentAtomic !== feePlan.bridgeAmountInAtomic ||
    sourceAmountOutAtomic <= 0n ||
    slippageBasisPoints < 0 ||
    slippageBasisPoints > 5_000
  ) {
    throw new Error('Stargate V2 returned an invalid or capped quote')
  }
  const sourceAmountOutMinimumAtomic =
    (sourceAmountOutAtomic * BigInt(10_000 - slippageBasisPoints)) / 10_000n
  if (sourceAmountOutMinimumAtomic <= 0n) {
    throw new Error('Stargate V2 minimum output rounds to zero')
  }
  const amountOutAtomic = convertStargateV2LocalAmount(
    sourceAmountOutAtomic,
    sourceAsset.decimals,
    destinationAsset.decimals
  )
  const amountOutMinimumAtomic = convertStargateV2LocalAmount(
    sourceAmountOutMinimumAtomic,
    sourceAsset.decimals,
    destinationAsset.decimals
  )
  const finalParam = {
    ...preliminary,
    minAmountLD: sourceAmountOutMinimumAtomic
  }
  const quoteSendRaw = await provider.call({
    from: poolCaller,
    to: source.poolAddress,
    data: source.poolInterface.encodeFunctionData('quoteSend', [
      finalParam,
      false
    ])
  })
  const quotedFee = source.poolInterface.decodeFunctionResult(
    'quoteSend',
    quoteSendRaw
  )[0] as readonly unknown[]
  const nativeMessagingFee = BigInt(String(quotedFee[0]))
  if (nativeMessagingFee <= 0n || BigInt(String(quotedFee[1])) !== 0n) {
    throw new Error('Stargate V2 returned an unsupported messaging fee')
  }
  const transaction = buildStargateV2SendTransaction({
    sourceAsset,
    destinationAsset,
    sourceAddress,
    destinationAddress,
    amountInAtomic,
    sourceAmountOutMinimumAtomic,
    nativeMessagingFee
  })
  validateStargateV2SendTransaction({
    sourceAsset,
    destinationAsset,
    sourceAddress,
    destinationAddress,
    amountInAtomic,
    sourceAmountOutMinimumAtomic,
    nativeMessagingFee,
    transaction
  })
  return {
    amountSentAtomic,
    bridgeAmountInAtomic: feePlan.bridgeAmountInAtomic,
    arxFeeAtomic: feePlan.arxFeeAtomic,
    officialWrapperFeeAtomic: feePlan.officialWrapperFeeAtomic,
    ...(feePlan.approvalSpender
      ? { approvalSpender: feePlan.approvalSpender }
      : {}),
    amountOutAtomic,
    amountOutMinimumAtomic,
    sourceAmountOutAtomic,
    sourceAmountOutMinimumAtomic,
    nativeMessagingFee,
    transaction
  }
}

export function convertStargateV2LocalAmount(
  amount: bigint,
  sourceDecimals: number,
  destinationDecimals: number
): bigint {
  if (
    amount < 0n ||
    !Number.isInteger(sourceDecimals) ||
    !Number.isInteger(destinationDecimals) ||
    sourceDecimals < 0 ||
    destinationDecimals < 0
  ) {
    throw new Error('Stargate V2 local amount conversion is invalid')
  }
  if (sourceDecimals === destinationDecimals) return amount
  if (sourceDecimals < destinationDecimals) {
    return amount * 10n ** BigInt(destinationDecimals - sourceDecimals)
  }
  const divisor = 10n ** BigInt(sourceDecimals - destinationDecimals)
  // LayerZero/Stargate normalizes through shared decimals and floors dust that
  // cannot exist on the destination token. The post-fee quote amount is not
  // guaranteed to be exactly divisible (notably 18-decimal BSC USDT ->
  // 6-decimal canonical USDT), so rejecting the dust incorrectly hid a valid
  // route. Flooring is conservative and never overstates destination output.
  return amount / divisor
}
