import { createHash } from 'node:crypto'

import bs58 from 'bs58'
import {
  getAddress,
  getBytes,
  Interface,
  isAddress,
  isHexString,
  toUtf8String,
  TypedDataEncoder,
  type TypedDataDomain,
  type TypedDataField,
  type TransactionRequest
} from 'ethers'
import type {
  ProposalTypes,
  SessionTypes,
  SignClientTypes,
  Verify
} from '@walletconnect/types'
import { z } from 'zod'

import type {
  WalletAssetId,
  WalletNetworkId,
  OperationalWalletProfileKind,
  WalletTransactionPreview
} from '../../shared/wallet'
import type {
  CustomEvmNetworkDefinition,
  CustomEvmNetworkId
} from '../../shared/assets'
import type {
  WalletConnectPeer,
  WalletConnectPendingRequest,
  WalletConnectProfileBinding,
  WalletConnectProposal,
  WalletConnectSession,
  WalletConnectState
} from '../../shared/walletConnect'
import type { ARXProxyStatus } from '../../shared/proxy'
import type { JsonObject } from '../chains/foundation/adapter'
import type { ProxyService } from '../network/proxyService'
import { deriveBtcAddressFromXpub } from '../wallet/derivation'
import {
  EVM_NETWORKS,
  getEvmNetworkConfigByChainId,
  isEvmBroadcastEnabled,
  type WalletIntegratedEvmNetworkId
} from '../wallet/evmNetworks'
import type { EvmWalletConnectTransactionRequest } from '../wallet/evmTransactions'
import type { WalletProfileManager } from '../wallet/profileManager'
import {
  installWalletConnectNetworkBoundary,
  type InstalledWalletConnectNetworkBoundary
} from './walletConnectNetwork'
import type { WalletConnectSecureStorage } from './walletConnectStorage'
import {
  getWalletConnectBuiltInChain,
  WALLETCONNECT_BUILT_IN_CHAINS,
  walletConnectChainsForNamespace,
  type WalletConnectBuiltInChain
} from './walletConnectChains'

const WALLETCONNECT_PROJECT_ID = 'de9b0dbe49de16d02f336df6f31d8368'
const SERVICE_STORAGE_KEY = 'arx:walletconnect:service-state:v1'
const MAX_PAIRING_URI_BYTES = 4_096
const MAX_MESSAGE_BYTES = 64 * 1024
const MAX_TYPED_DATA_BYTES = 128 * 1024
const MAX_PENDING_REQUESTS = 32
const MAX_TYPED_DATA_DEPTH = 32
const REQUEST_FALLBACK_TTL_SECONDS = 5 * 60
const MAX_REQUEST_TTL_SECONDS = 7 * 24 * 60 * 60
const COMPLETED_REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000
const EIP712_DOMAIN_FIELD_NAMES = Object.freeze([
  'name',
  'version',
  'chainId',
  'verifyingContract',
  'salt'
] as const)

const SUPPORTED_METHODS = Object.freeze([
  'eth_accounts',
  'eth_requestAccounts',
  'eth_chainId',
  'eth_sendTransaction',
  'personal_sign',
  'eth_signTypedData',
  'eth_signTypedData_v3',
  'eth_signTypedData_v4',
  'wallet_switchEthereumChain'
])
const SUPPORTED_EVENTS = Object.freeze(['accountsChanged', 'chainChanged'])

const boundAccountSchema = z
  .object({
    chainId: z.string().min(3).max(128),
    networkId: z.string().min(1).max(128),
    networkName: z.string().min(1).max(120),
    address: z.string().min(1).max(512)
  })
  .strict()

const bindingSchema = z
  .object({
    profile: z.enum(['main', 'agent', 'anonymous']),
    profileId: z.string().min(1).max(256),
    account: z.string().regex(/^0x[a-fA-F0-9]{40}$/u),
    accounts: z.record(z.string().min(3).max(128), boundAccountSchema).optional()
  })
  .strict()

const peerSchema = z
  .object({
    name: z.string().max(120),
    description: z.string().max(320),
    url: z.string().max(320),
    origin: z.string().max(320),
    originVerified: z.boolean(),
    validation: z.enum(['UNKNOWN', 'VALID', 'INVALID']),
    isScam: z.boolean()
  })
  .strict()

type WalletConnectJson =
  | null
  | string
  | number
  | boolean
  | WalletConnectJson[]
  | { [key: string]: WalletConnectJson }

const walletConnectJsonSchema: z.ZodType<WalletConnectJson> = z.lazy(() =>
  z.union([
    z.null(),
    z.string().max(2 * 1024 * 1024),
    z.number().finite(),
    z.boolean(),
    z.array(walletConnectJsonSchema).max(256),
    z.record(z.string().max(128), walletConnectJsonSchema)
  ])
)

const completedRequestSchema = z
  .object({
    topic: z.string().regex(/^[a-fA-F0-9]{64}$/u),
    requestId: z.number().int().nonnegative().safe(),
    result: walletConnectJsonSchema,
    completedAt: z.string().datetime()
  })
  .strict()

const serviceStateSchema = z
  .object({
    version: z.literal(1),
    proposalBindings: z.record(z.string(), bindingSchema),
    proposalPeers: z.record(z.string(), peerSchema).optional(),
    sessionBindings: z.record(z.string(), bindingSchema),
    completedRequests: z.record(z.string(), completedRequestSchema)
  })
  .strict()

type StoredBinding = Omit<WalletConnectProfileBinding, 'accounts'> & {
  profileId: string
  accounts: Record<
    string,
    {
      chainId: string
      networkId: string
      networkName: string
      address: string
    }
  >
}

interface StoredCompletion {
  topic: string
  requestId: number
  result: WalletConnectJson
  completedAt: string
}

interface ParsedWalletConnectTransaction {
  request: Omit<EvmWalletConnectTransactionRequest, 'signingKey'>
  call: {
    to: string
    value: string
    dataBytes: number
    dataHash: string
    selector?: string
    decodedAction: string
    decodedDetails: string[]
  }
}

interface ParsedPersonalMessage {
  address: string
  payload: string
  presentation: {
    encoding: 'text' | 'hex'
    display: string
    bytes: number
    payloadHash: string
  }
}

interface ParsedTypedData {
  address: string
  domain: TypedDataDomain
  types: Record<string, TypedDataField[]>
  primaryType: string
  message: Record<string, unknown>
  presentation: {
    primaryType: string
    domain: string
    types: string
    message: string
    payloadHash: string
  }
}

interface InternalRequestBase {
  id: number
  topic: string
  chainId: string
  networkId: WalletNetworkId | CustomEvmNetworkId
  networkName: string
  customNetwork?: CustomEvmNetworkDefinition
  method: string
  receivedAt: string
  expiresAt: string
  peer: WalletConnectPeer
  binding: StoredBinding
}

interface ParsedChainMessage {
  payload: Uint8Array
  presentation: {
    encoding: 'text' | 'hex' | 'base58' | 'base64'
    display: string
    bytes: number
    payloadHash: string
  }
}

type InternalChainTransactionAction =
  | {
      type: 'bip122-send-transfer'
      assetId: Extract<WalletAssetId, 'btc' | 'doge' | 'ltc' | 'bch'>
      networkId: Extract<
        WalletNetworkId,
        | 'bitcoin-taproot'
        | 'dogecoin-mainnet'
        | 'litecoin-mainnet'
        | 'bitcoin-cash-mainnet'
      >
      recipientAddress: string
      amountAtomic: string
      memo?: string
    }
  | {
      type: 'solana-transaction'
      serializedTransaction: Uint8Array
      expectedSigner: string
      broadcast: boolean
    }

interface InternalChainTransactionRequest extends InternalRequestBase {
  kind: 'chain-transaction'
  transaction: {
    summary: string
    details: string[]
    payloadHash: string
  }
  action: InternalChainTransactionAction
  preview?: WalletTransactionPreview
  previewError?: string
}

interface InternalChainMessageRequest extends InternalRequestBase {
  kind: 'chain-message'
  message: ParsedChainMessage
  signer: string
}

interface InternalTransactionRequest extends InternalRequestBase {
  kind: 'transaction'
  transaction: ParsedWalletConnectTransaction
  preview?: WalletTransactionPreview
  previewError?: string
}

interface InternalPersonalRequest extends InternalRequestBase {
  kind: 'personal-sign'
  personal: ParsedPersonalMessage
}

interface InternalTypedRequest extends InternalRequestBase {
  kind: 'typed-data'
  typed: ParsedTypedData
}

interface InternalSwitchRequest extends InternalRequestBase {
  kind: 'switch-chain'
  target: {
    chainId: string
    networkId: WalletIntegratedEvmNetworkId | CustomEvmNetworkId
    networkName: string
    customNetwork?: CustomEvmNetworkDefinition
  }
}

type InternalRequest =
  | InternalTransactionRequest
  | InternalPersonalRequest
  | InternalTypedRequest
  | InternalSwitchRequest
  | InternalChainTransactionRequest
  | InternalChainMessageRequest

type WalletKitModule = typeof import('@reown/walletkit')
type WalletKitClient = Awaited<
  ReturnType<WalletKitModule['WalletKit']['init']>
>

function profileLabel(
  profile: OperationalWalletProfileKind
): WalletConnectProfileBinding['profileLabel'] {
  if (profile === 'main') return 'Main'
  if (profile === 'agent') return 'Agent'
  return 'Anonymous'
}

function cleanError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'WalletConnect failed'
  return message
    .replaceAll(/wc:[^\s]+/gu, '[pairing-uri]')
    .replaceAll(/[?&]projectId=[^&\s]+/gu, '?projectId=[configured]')
    .replaceAll(/https?:\/\/[^\s]+/gu, '[endpoint]')
    .replaceAll(/wss?:\/\/[^\s]+/gu, '[relay]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 320)
}

function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function sameCustomEvmNetwork(
  left: CustomEvmNetworkDefinition,
  right: CustomEvmNetworkDefinition
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.rpcUrl === right.rpcUrl &&
    left.chainId === right.chainId &&
    left.nativeSymbol === right.nativeSymbol &&
    left.explorerUrl === right.explorerUrl &&
    left.supportsEip1559 === right.supportsEip1559 &&
    left.createdAt === right.createdAt
  )
}

export function findWalletConnectProposal(
  proposals:
    | Readonly<Record<number, ProposalTypes.Struct>>
    | readonly ProposalTypes.Struct[],
  id: number
): ProposalTypes.Struct | undefined {
  // WalletKit's declaration currently says Record, while WalletKit 1.5.6
  // forwards SignClient's proposal.getAll() array at runtime. The JSON-RPC
  // proposal ID identifies an element; it is never an array offset.
  return Object.values(proposals).find((proposal) => proposal.id === id)
}

interface WalletConnectEvmChain {
  chainId: number
  caipChainId: string
  networkId: WalletIntegratedEvmNetworkId | CustomEvmNetworkId
  networkName: string
  customNetwork?: CustomEvmNetworkDefinition
}

interface WalletConnectResolvedChain {
  namespace: string
  caipChainId: string
  networkId: WalletNetworkId | CustomEvmNetworkId
  networkName: string
  assetId: WalletAssetId
  methods: readonly string[]
  events: readonly string[]
  evm?: WalletConnectEvmChain
  builtIn?: WalletConnectBuiltInChain
}

export function parseCaipEvmChainId(
  value: string,
  customNetworks: readonly CustomEvmNetworkDefinition[] = []
): WalletConnectEvmChain {
  const match = /^eip155:([1-9][0-9]*)$/u.exec(value)
  if (!match) throw new Error('Only EVM WalletConnect chains are supported')
  const chainId = Number(match[1])
  if (!Number.isSafeInteger(chainId)) {
    throw new Error(`EVM chain ID ${match[1]} is outside ARX's safe range`)
  }
  const network = getEvmNetworkConfigByChainId(chainId)
  if (network && isEvmBroadcastEnabled(network)) {
    return {
      chainId,
      caipChainId: `eip155:${chainId}`,
      networkId: network.networkId,
      networkName: network.name
    }
  }
  const customNetwork = customNetworks.find(
    (candidate) => candidate.chainId === chainId
  )
  if (!customNetwork || network) {
    throw new Error(`EVM chain ID ${match[1]} is not enabled in ARX`)
  }
  return {
    chainId,
    caipChainId: `eip155:${chainId}`,
    networkId: customNetwork.id,
    networkName: customNetwork.name,
    customNetwork: structuredClone(customNetwork)
  }
}

function parseCaipWalletConnectChain(
  value: string,
  customNetworks: readonly CustomEvmNetworkDefinition[] = []
): WalletConnectResolvedChain {
  if (value.startsWith('eip155:')) {
    const evm = parseCaipEvmChainId(value, customNetworks)
    const network = getEvmNetworkConfigByChainId(evm.chainId)
    const customAssetId = evm.customNetwork
      ? (`evm-native:${evm.customNetwork.chainId}` as WalletAssetId)
      : undefined
    return {
      namespace: 'eip155',
      caipChainId: evm.caipChainId,
      networkId: evm.networkId,
      networkName: evm.networkName,
      assetId: customAssetId ?? network?.nativeAssetId ?? 'eth',
      methods: SUPPORTED_METHODS,
      events: SUPPORTED_EVENTS,
      evm
    }
  }
  const builtIn = getWalletConnectBuiltInChain(value)
  if (!builtIn) {
    throw new Error(`WalletConnect chain ${value} is not enabled in ARX`)
  }
  return {
    namespace: builtIn.namespace,
    caipChainId: builtIn.caipChainId,
    networkId: builtIn.networkId,
    networkName: builtIn.networkName,
    assetId: builtIn.assetId,
    methods: builtIn.methods,
    events: builtIn.events,
    builtIn
  }
}

function namespaceKeyNamespace(key: string): string {
  return key.split(':', 1)[0]
}

function namespaceChainsForProposalEntry(
  key: string,
  namespace: {
    readonly chains?: readonly string[]
    readonly methods: readonly string[]
    readonly events: readonly string[]
  },
  customNetworks: readonly CustomEvmNetworkDefinition[]
): string[] {
  if (namespace.chains?.length) return [...namespace.chains]
  if (key.includes(':')) return [key]
  if (key === 'eip155') {
    return [
      ...Object.values(EVM_NETWORKS)
        .filter(isEvmBroadcastEnabled)
        .map((network) => `eip155:${network.chainId}`),
      ...customNetworks.map((network) => `eip155:${network.chainId}`)
    ]
  }
  return walletConnectChainsForNamespace(key).map(
    (definition) => definition.caipChainId
  )
}

function parseInteger(value: unknown, label: string): bigint {
  if (value === undefined || value === null || value === '') return 0n
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'bigint'
  ) {
    throw new Error(`${label} must be an integer`)
  }
  try {
    const parsed = BigInt(value)
    if (parsed < 0n) throw new Error('negative')
    return parsed
  } catch {
    throw new Error(`${label} must be a nonnegative integer`)
  }
}

function parseAccessList(value: unknown): TransactionRequest['accessList'] {
  if (value === undefined) return undefined
  const schema = z.array(
    z
      .object({
        address: z.string().refine(isAddress),
        storageKeys: z.array(z.string().regex(/^0x[a-fA-F0-9]{64}$/u)).max(4_096)
      })
      .strict()
  ).max(1_024)
  return schema.parse(value).map((entry) => ({
    address: getAddress(entry.address),
    storageKeys: entry.storageKeys.map((key) => key.toLowerCase())
  }))
}

const ERC20_INTERFACE = new Interface([
  'function transfer(address to,uint256 amount)',
  'function approve(address spender,uint256 amount)',
  'function transferFrom(address from,address to,uint256 amount)'
])
const ERC721_INTERFACE = new Interface([
  'function setApprovalForAll(address operator,bool approved)',
  'function safeTransferFrom(address from,address to,uint256 tokenId)',
  'function safeTransferFrom(address from,address to,uint256 tokenId,bytes data)'
])

function decodeCall(data: string): {
  selector?: string
  action: string
  details: string[]
} {
  if (data === '0x') return { action: 'Native asset transfer', details: [] }
  const selector = data.slice(0, 10).toLowerCase()
  try {
    if (selector === '0xa9059cbb') {
      const decoded = ERC20_INTERFACE.decodeFunctionData('transfer', data)
      return {
        selector,
        action: 'Unverified transfer-like contract call',
        details: [
          'The selector resembles ERC-20 transfer, but the destination interface is unverified.',
          `Recipient: ${getAddress(String(decoded[0]))}`,
          `Raw amount: ${String(decoded[1])}`
        ]
      }
    }
    if (selector === '0x095ea7b3') {
      const decoded = ERC20_INTERFACE.decodeFunctionData('approve', data)
      return {
        selector,
        action: 'Unverified approval-like contract call',
        details: [
          'The selector resembles ERC-20 approve, but the destination interface is unverified.',
          `Spender: ${getAddress(String(decoded[0]))}`,
          `Raw allowance: ${String(decoded[1])}`
        ]
      }
    }
    if (selector === '0x23b872dd') {
      const decoded = ERC20_INTERFACE.decodeFunctionData('transferFrom', data)
      return {
        selector,
        action: 'Unverified transferFrom-like contract call',
        details: [
          'The selector is shared by multiple token standards and the destination interface is unverified.',
          `From: ${getAddress(String(decoded[0]))}`,
          `To: ${getAddress(String(decoded[1]))}`,
          `Raw amount or token ID: ${String(decoded[2])}`
        ]
      }
    }
    if (selector === '0xa22cb465') {
      const decoded = ERC721_INTERFACE.decodeFunctionData('setApprovalForAll', data)
      return {
        selector,
        action: 'Unverified operator-approval-like contract call',
        details: [
          'The selector resembles an NFT operator approval, but the destination interface is unverified.',
          `Operator: ${getAddress(String(decoded[0]))}`,
          `Approved: ${String(decoded[1])}`
        ]
      }
    }
    if (selector === '0x42842e0e' || selector === '0xb88d4fde') {
      const signature =
        selector === '0x42842e0e'
          ? 'safeTransferFrom(address,address,uint256)'
          : 'safeTransferFrom(address,address,uint256,bytes)'
      const decoded = ERC721_INTERFACE.decodeFunctionData(signature, data)
      return {
        selector,
        action: 'Unverified NFT-transfer-like contract call',
        details: [
          'The selector resembles an NFT safe transfer, but the destination interface is unverified.',
          `From: ${getAddress(String(decoded[0]))}`,
          `To: ${getAddress(String(decoded[1]))}`,
          `Token ID: ${String(decoded[2])}`
        ]
      }
    }
  } catch {
    return {
      selector,
      action: 'Malformed selector-matched contract call',
      details: ['ARX could not decode parameters for this unverified selector match.']
    }
  }
  return {
    selector,
    action: 'Unknown contract call',
    details: ['Verify the destination, selector, calldata hash, and dApp origin.']
  }
}

export function parseWalletConnectTransaction(
  params: unknown,
  caipChainId: string,
  customNetworks: readonly CustomEvmNetworkDefinition[] = []
): ParsedWalletConnectTransaction {
  const chain = parseCaipEvmChainId(caipChainId, customNetworks)
  if (!Array.isArray(params) || params.length !== 1) {
    throw new Error('eth_sendTransaction requires exactly one transaction object')
  }
  const raw = z
    .object({
      from: z.string(),
      to: z.string(),
      value: z.union([z.string(), z.number(), z.bigint()]).optional(),
      data: z.string().optional(),
      input: z.string().optional(),
      chainId: z.union([z.string(), z.number(), z.bigint()]).optional(),
      accessList: z.unknown().optional(),
      gas: z.unknown().optional(),
      gasLimit: z.unknown().optional(),
      gasPrice: z.unknown().optional(),
      maxFeePerGas: z.unknown().optional(),
      maxPriorityFeePerGas: z.unknown().optional(),
      nonce: z.unknown().optional(),
      type: z.unknown().optional()
    })
    .strict()
    .parse(params[0])
  if (!isAddress(raw.from) || !isAddress(raw.to)) {
    throw new Error('WalletConnect transaction addresses are invalid')
  }
  if (BigInt(getAddress(raw.to)) === 0n) {
    throw new Error('WalletConnect contract deployment and zero-address calls are disabled')
  }
  if (
    raw.chainId !== undefined &&
    parseInteger(raw.chainId, 'Transaction chain ID') !== BigInt(chain.chainId)
  ) {
    throw new Error('WalletConnect transaction chain ID does not match the session chain')
  }
  if (raw.data !== undefined && raw.input !== undefined && raw.data !== raw.input) {
    throw new Error('WalletConnect transaction data and input fields disagree')
  }
  const data = raw.data ?? raw.input ?? '0x'
  if (!isHexString(data) || data.length % 2 !== 0) {
    throw new Error('WalletConnect transaction calldata is invalid')
  }
  const dataBytes = getBytes(data)
  if (dataBytes.byteLength > MAX_TYPED_DATA_BYTES) {
    throw new Error('WalletConnect calldata exceeds the 128 KiB limit')
  }
  const value = parseInteger(raw.value, 'Transaction value')
  const decoded = decodeCall(data)
  const ignored = [
    raw.gas !== undefined || raw.gasLimit !== undefined ? 'gas limit' : undefined,
    raw.gasPrice !== undefined ||
    raw.maxFeePerGas !== undefined ||
    raw.maxPriorityFeePerGas !== undefined
      ? 'gas price or fee caps'
      : undefined,
    raw.nonce !== undefined ? 'nonce' : undefined,
    raw.type !== undefined ? 'transaction envelope' : undefined
  ].filter((entry): entry is string => Boolean(entry))
  const metadata: JsonObject = {
    source: 'walletconnect',
    method: 'eth_sendTransaction',
    caipChainId: chain.caipChainId,
    destination: getAddress(raw.to),
    value: value.toString(),
    calldataHash: sha256(dataBytes),
    calldataBytes: dataBytes.byteLength,
    decodedAction: decoded.action,
    ...(decoded.selector ? { selector: decoded.selector } : {}),
    ignoredDappFields: ignored
  }
  return {
    request: {
      networkId: chain.networkId,
      from: getAddress(raw.from),
      transaction: {
        chainId: chain.chainId,
        to: getAddress(raw.to),
        value,
        data: data.toLowerCase(),
        accessList: parseAccessList(raw.accessList)
      },
      metadata,
      warnings: [
        `Requested by a WalletConnect dApp on ${chain.networkName}.`,
        ...(ignored.length > 0
          ? [`Ignored dApp-supplied ${ignored.join(', ')}; ARX will derive fresh values.`]
          : [])
      ]
    },
    call: {
      to: getAddress(raw.to),
      value: value.toString(),
      dataBytes: dataBytes.byteLength,
      dataHash: sha256(dataBytes),
      ...(decoded.selector ? { selector: decoded.selector } : {}),
      decodedAction: decoded.action,
      decodedDetails: decoded.details
    }
  }
}

function parsePersonalMessage(params: unknown): ParsedPersonalMessage {
  if (!Array.isArray(params) || params.length !== 2) {
    throw new Error('personal_sign requires a message and an address')
  }
  const candidates = params.filter(
    (value): value is string => typeof value === 'string' && isAddress(value)
  )
  if (candidates.length !== 1) {
    throw new Error('personal_sign must contain exactly one unambiguous address')
  }
  const address = getAddress(candidates[0])
  const payload = params[0] === candidates[0] ? params[1] : params[0]
  if (typeof payload !== 'string') {
    throw new Error('personal_sign message must be text or hex bytes')
  }
  if (Buffer.byteLength(payload, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new Error('WalletConnect message exceeds the 64 KiB signing limit')
  }
  const hex = isHexString(payload) && payload.length % 2 === 0
  const bytes = hex ? getBytes(payload) : Buffer.from(payload, 'utf8')
  if (bytes.byteLength > MAX_MESSAGE_BYTES) {
    throw new Error('WalletConnect message exceeds the 64 KiB signing limit')
  }
  let display = payload
  if (hex) {
    try {
      const decoded = toUtf8String(bytes)
      display = /^[\t\n\r\x20-\x7e]*$/u.test(decoded) ? decoded : payload
    } catch {
      display = payload
    }
  }
  return {
    address,
    payload,
    presentation: {
      encoding: hex ? 'hex' : 'text',
      display,
      bytes: bytes.byteLength,
      payloadHash: sha256(bytes)
    }
  }
}

function parseSolanaMessage(
  params: unknown,
  boundAddress: string
): { signer: string; message: ParsedChainMessage } {
  const value = z
    .object({
      message: z.string().min(1).max(MAX_MESSAGE_BYTES * 2),
      pubkey: z.string().min(32).max(64)
    })
    .strict()
    .parse(params)
  if (value.pubkey !== boundAddress) {
    throw new Error('Solana message signer does not match the bound account')
  }
  let payload: Uint8Array
  try {
    payload = bs58.decode(value.message)
  } catch {
    throw new Error('Solana message is not valid base58')
  }
  if (payload.byteLength === 0 || payload.byteLength > MAX_MESSAGE_BYTES) {
    throw new Error('Solana message exceeds the 64 KiB signing limit')
  }
  let display = value.message
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(payload)
    if (/^[\t\n\r\x20-\x7e]*$/u.test(text)) display = text
  } catch {
    // Binary payloads remain visible as exact base58.
  }
  return {
    signer: value.pubkey,
    message: {
      payload,
      presentation: {
        encoding: 'base58',
        display,
        bytes: payload.byteLength,
        payloadHash: sha256(payload)
      }
    }
  }
}

export function parseSolanaTransaction(
  params: unknown,
  boundAddress: string,
  broadcast: boolean
): InternalChainTransactionAction & { type: 'solana-transaction' } {
  const value = z
    .object({
      transaction: z.string().min(4).max(2_000),
      pubkey: z.string().min(32).max(64),
      sendOptions: z
        .object({
          skipPreflight: z.boolean().optional(),
          preflightCommitment: z.string().max(32).optional(),
          maxRetries: z.number().int().nonnegative().max(100).optional(),
          minContextSlot: z.number().int().nonnegative().safe().optional()
        })
        .strict()
        .optional()
    })
    .strict()
    .parse(params)
  if (value.pubkey !== boundAddress) {
    throw new Error('Solana transaction signer does not match the bound account')
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value.transaction)) {
    throw new Error('Solana transaction is not valid base64')
  }
  const serializedTransaction = Buffer.from(value.transaction, 'base64')
  if (
    serializedTransaction.byteLength === 0 ||
    serializedTransaction.byteLength > 1_232 ||
    serializedTransaction.toString('base64') !== value.transaction
  ) {
    throw new Error('Solana transaction is not a canonical wire transaction')
  }
  return {
    type: 'solana-transaction',
    serializedTransaction: Uint8Array.from(serializedTransaction),
    expectedSigner: value.pubkey,
    broadcast
  }
}

function formatAtomicUnits(value: string, decimals: number): string {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) {
    throw new Error('WalletConnect transfer amount must be a base-unit integer')
  }
  const padded = value.padStart(decimals + 1, '0')
  const whole = padded.slice(0, -decimals)
  const fraction = padded.slice(-decimals).replace(/0+$/u, '')
  return fraction ? `${whole}.${fraction}` : whole
}

function parseBip122SendTransfer(
  params: unknown,
  chain: WalletConnectBuiltInChain,
  boundAddress: string
): InternalChainTransactionAction & { type: 'bip122-send-transfer' } {
  const value = z
    .object({
      account: z.string().min(1).max(512),
      recipientAddress: z.string().min(1).max(512),
      amount: z.string().regex(/^[1-9][0-9]*$/u).max(80),
      changeAddress: z.string().min(1).max(512).optional(),
      memo: z.string().max(512).optional()
    })
    .strict()
    .parse(params)
  if (value.account !== boundAddress) {
    throw new Error('Bitcoin-family transfer account does not match the bound account')
  }
  if (value.changeAddress && value.changeAddress !== boundAddress) {
    throw new Error('A dApp cannot redirect Bitcoin-family change to another address')
  }
  if (
    chain.assetId !== 'btc' &&
    chain.assetId !== 'doge' &&
    chain.assetId !== 'ltc' &&
    chain.assetId !== 'bch'
  ) {
    throw new Error('WalletConnect sendTransfer requires a Bitcoin-family chain')
  }
  if (
    chain.networkId !== 'bitcoin-taproot' &&
    chain.networkId !== 'dogecoin-mainnet' &&
    chain.networkId !== 'litecoin-mainnet' &&
    chain.networkId !== 'bitcoin-cash-mainnet'
  ) {
    throw new Error('WalletConnect sendTransfer network is invalid')
  }
  return {
    type: 'bip122-send-transfer',
    assetId: chain.assetId,
    networkId: chain.networkId,
    recipientAddress: value.recipientAddress,
    amountAtomic: value.amount,
    ...(value.memo ? { memo: value.memo } : {})
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}

function filterTypedDataValue(
  value: unknown,
  typeName: string,
  types: Readonly<Record<string, readonly TypedDataField[]>>,
  depth = 0
): unknown {
  if (depth > MAX_TYPED_DATA_DEPTH) {
    throw new Error('WalletConnect typed-data nesting exceeds safety limit')
  }
  if (/\[[0-9]*\]$/u.test(typeName)) {
    if (!Array.isArray(value)) return value
    const elementType = typeName.replace(/\[[0-9]*\]$/u, '')
    return value.map((item) =>
      filterTypedDataValue(item, elementType, types, depth + 1)
    )
  }
  if (Object.prototype.hasOwnProperty.call(types, typeName)) {
    if (!isPlainObject(value)) return value
    const filtered: Record<string, unknown> = {}
    for (const field of types[typeName]) {
      if (Object.prototype.hasOwnProperty.call(value, field.name)) {
        filtered[field.name] = filterTypedDataValue(
          value[field.name],
          field.type,
          types,
          depth + 1
        )
      }
    }
    return filtered
  }
  return value
}

function filterTypedDataDomain(
  domain: Record<string, unknown>
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {}
  for (const fieldName of EIP712_DOMAIN_FIELD_NAMES) {
    if (
      Object.prototype.hasOwnProperty.call(domain, fieldName) &&
      domain[fieldName] !== undefined
    ) {
      filtered[fieldName] = domain[fieldName]
    }
  }
  return filtered
}

export function parseWalletConnectTypedData(
  params: unknown,
  caipChainId: string,
  customNetworks: readonly CustomEvmNetworkDefinition[] = []
): ParsedTypedData {
  const expectedChain = parseCaipEvmChainId(caipChainId, customNetworks)
  if (!Array.isArray(params) || params.length !== 2) {
    throw new Error('Typed-data signing requires an address and typed data')
  }
  const addressIndex = params.findIndex(
    (value) => typeof value === 'string' && isAddress(value)
  )
  if (addressIndex < 0) {
    throw new Error('Typed-data signing address is invalid')
  }
  const address = getAddress(String(params[addressIndex]))
  const rawValue = params[addressIndex === 0 ? 1 : 0]
  const serialized =
    typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TYPED_DATA_BYTES) {
    throw new Error('WalletConnect typed data exceeds the 128 KiB signing limit')
  }
  let value: unknown
  try {
    value = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue
  } catch {
    throw new Error('WalletConnect typed data is not valid JSON')
  }
  if (!isPlainObject(value)) throw new Error('WalletConnect typed data must be an object')
  const { domain, types, primaryType, message } = value
  if (
    !isPlainObject(domain) ||
    !isPlainObject(types) ||
    typeof primaryType !== 'string' ||
    !isPlainObject(message)
  ) {
    throw new Error('WalletConnect typed-data structure is invalid')
  }
  const parsedTypes: Record<string, TypedDataField[]> = {}
  for (const [name, fields] of Object.entries(types)) {
    if (!Array.isArray(fields) || fields.length > 256) {
      throw new Error(`WalletConnect typed-data fields for ${name} are invalid`)
    }
    parsedTypes[name] = fields.map((field) => {
      if (
        !isPlainObject(field) ||
        typeof field.name !== 'string' ||
        typeof field.type !== 'string' ||
        field.name.length === 0 ||
        field.type.length === 0
      ) {
        throw new Error(`WalletConnect typed-data field for ${name} is invalid`)
      }
      return { name: field.name, type: field.type }
    })
  }
  const encoderTypes = Object.fromEntries(
    Object.entries(parsedTypes).filter(([name]) => name !== 'EIP712Domain')
  )
  const encoder = TypedDataEncoder.from(encoderTypes)
  if (encoder.primaryType !== primaryType) {
    throw new Error('WalletConnect typed-data primary type is inconsistent')
  }
  const filteredDomain = filterTypedDataDomain(domain)
  if (
    filteredDomain.chainId === undefined ||
    filteredDomain.chainId === null ||
    BigInt(filteredDomain.chainId as string | number | bigint) !==
      BigInt(expectedChain.chainId)
  ) {
    throw new Error(
      'WalletConnect typed-data domain must bind the authorized session chain'
    )
  }
  const filteredMessage = filterTypedDataValue(
    message,
    primaryType,
    encoderTypes
  ) as Record<string, unknown>
  let digest: string
  try {
    digest = TypedDataEncoder.hash(
      filteredDomain as TypedDataDomain,
      encoderTypes,
      filteredMessage
    )
  } catch (error) {
    throw new Error('WalletConnect typed-data values are invalid', {
      cause: error
    })
  }
  return {
    address,
    domain: filteredDomain as TypedDataDomain,
    types: parsedTypes,
    primaryType,
    message: filteredMessage,
    presentation: {
      primaryType,
      domain: JSON.stringify(filteredDomain, null, 2),
      types: JSON.stringify(parsedTypes, null, 2),
      message: JSON.stringify(filteredMessage, null, 2),
      payloadHash: digest
    }
  }
}

function parseSwitchChain(
  params: unknown,
  customNetworks: readonly CustomEvmNetworkDefinition[] = []
): WalletConnectEvmChain {
  if (!Array.isArray(params) || params.length !== 1 || !isPlainObject(params[0])) {
    throw new Error('wallet_switchEthereumChain requires one chain object')
  }
  const value = params[0].chainId
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/u.test(value)) {
    throw new Error('wallet_switchEthereumChain chain ID is invalid')
  }
  const numeric = Number(BigInt(value))
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new Error('wallet_switchEthereumChain chain ID is out of range')
  }
  return parseCaipEvmChainId(`eip155:${numeric}`, customNetworks)
}

function peerFromMetadata(
  metadata: SessionTypes.Struct['peer']['metadata'],
  verifyContext?: Verify.Context
): WalletConnectPeer {
  const verified = verifyContext?.verified
  const verifiedOrigin = verified?.origin
  let origin = verifiedOrigin ?? metadata.url
  try {
    origin = new URL(origin).origin
  } catch {
    origin = 'Unknown origin'
  }
  return {
    name: metadata.name.slice(0, 120),
    description: metadata.description.slice(0, 320),
    url: metadata.url.slice(0, 320),
    origin,
    originVerified:
      Boolean(verifiedOrigin) && verified?.validation === 'VALID',
    validation: verified?.validation ?? 'UNKNOWN',
    isScam: verified?.isScam === true
  }
}

function proposalPeer(
  proposal: ProposalTypes.Struct,
  verifyContext?: Verify.Context
): WalletConnectPeer {
  return peerFromMetadata(
    {
      ...proposal.proposer.metadata,
      name: proposal.proposer.metadata.name || 'Unknown dApp',
      description: proposal.proposer.metadata.description || '',
      url: proposal.proposer.metadata.url || ''
    },
    verifyContext
  )
}

export function proposalRequirements(
  proposal: ProposalTypes.Struct,
  customNetworks: readonly CustomEvmNetworkDefinition[] = []
): {
  chains: string[]
  methods: string[]
  events: string[]
  unsupportedReason?: string
} {
  const chains: string[] = []
  const methods: string[] = []
  const events: string[] = []
  let unsupportedReason: string | undefined
  if (proposal.requests?.authentication || proposal.requests?.walletPay) {
    unsupportedReason = 'WalletConnect authentication and Pay proposals are not enabled'
  }
  for (const namespaces of [
    proposal.requiredNamespaces,
    proposal.optionalNamespaces ?? {}
  ]) {
    for (const [key, namespace] of Object.entries(namespaces)) {
      const namespaceChains = namespaceChainsForProposalEntry(
        key,
        namespace,
        customNetworks
      )
      chains.push(...namespaceChains)
      methods.push(...namespace.methods)
      events.push(...namespace.events)
    }
  }
  for (const [key, namespace] of Object.entries(proposal.requiredNamespaces)) {
    const requestedNamespace = namespaceKeyNamespace(key)
    const requiredChains = namespaceChainsForProposalEntry(
      key,
      namespace,
      customNetworks
    )
    if (requiredChains.length === 0) {
      unsupportedReason = `Required namespace ${key} has no ARX chain`
      break
    }
    let resolved: WalletConnectResolvedChain[]
    try {
      resolved = requiredChains.map((chainId) => {
        const chain = parseCaipWalletConnectChain(chainId, customNetworks)
        if (chain.namespace !== requestedNamespace) {
          throw new Error(
            `WalletConnect chain ${chainId} does not belong to namespace ${requestedNamespace}`
          )
        }
        return chain
      })
    } catch (error) {
      unsupportedReason = cleanError(error)
      break
    }
    const unsupportedMethod = namespace.methods.find(
      (method) => resolved.some((chain) => !chain.methods.includes(method))
    )
    if (unsupportedMethod) {
      unsupportedReason = `Required method ${unsupportedMethod} is not supported`
      break
    }
    const unsupportedEvent = namespace.events.find(
      (event) => resolved.some((chain) => !chain.events.includes(event))
    )
    if (unsupportedEvent) {
      unsupportedReason = `Required event ${unsupportedEvent} is not supported`
      break
    }
  }
  return {
    chains: unique(chains),
    methods: unique(methods),
    events: unique(events),
    ...(unsupportedReason ? { unsupportedReason } : {})
  }
}

function sessionChains(session: SessionTypes.Struct): string[] {
  return unique(
    Object.entries(session.namespaces).flatMap(([key, namespace]) =>
      namespace.chains ??
      namespace.accounts.map((account) => account.split(':').slice(0, 2).join(':')) ??
      (key.includes(':') ? [key] : [])
    )
  )
}

function requestKey(topic: string, id: number): string {
  return `${topic}:${id}`
}

function responseError(id: number, code: number, message: string): {
  id: number
  jsonrpc: '2.0'
  error: { code: number; message: string }
} {
  return { id, jsonrpc: '2.0', error: { code, message } }
}

function proxyEndpointKey(status: ARXProxyStatus): string | undefined {
  if (!status.ready || !status.endpoint) return undefined
  return `${status.endpoint.protocol}:${status.endpoint.host}:${status.endpoint.port}`
}

export async function recoverWalletConnectSessionBinding(
  session: SessionTypes.Struct,
  profiles: WalletProfileManager
): Promise<
  | { readonly status: 'recovered'; readonly binding: StoredBinding }
  | { readonly status: 'unverifiable-locked' }
  | { readonly status: 'orphaned' }
> {
  const rawAccounts = Object.values(session.namespaces).flatMap(
    (namespace) => namespace.accounts
  )
  let hadLockedUnverifiableChain = false
  for (const profile of ['main', 'agent', 'anonymous'] as const) {
    const engine = profiles.getEngine(profile)
    const status = await engine.getStatus()
    if (!status.profile) continue
    let customNetworks: CustomEvmNetworkDefinition[] = []
    try {
      customNetworks = await engine.getCustomEvmNetworks()
    } catch {
      customNetworks = []
    }
    const recoveredAccounts: StoredBinding['accounts'] = {}
    let matchedCount = 0
    let mismatch = false
    for (const caipAccount of rawAccounts) {
      const parts = caipAccount.split(':')
      const chainId = parts.slice(0, 2).join(':')
      const address = parts.slice(2).join(':')
      if (!chainId || !address) continue
      let chain: WalletConnectResolvedChain
      try {
        chain = parseCaipWalletConnectChain(chainId, customNetworks)
      } catch {
        continue
      }
      if (chain.evm) {
        if (
          isAddress(address) &&
          getAddress(address) === getAddress(status.profile.evmAddress)
        ) {
          matchedCount += 1
          recoveredAccounts[chainId] = {
            chainId,
            networkId: chain.networkId,
            networkName: chain.networkName,
            address: getAddress(address)
          }
        } else {
          mismatch = true
          break
        }
        continue
      }
      if (chain.builtIn?.networkId === 'solana') {
        if (
          status.profile.solanaAddress &&
          address === status.profile.solanaAddress
        ) {
          matchedCount += 1
          recoveredAccounts[chainId] = {
            chainId,
            networkId: chain.networkId,
            networkName: chain.networkName,
            address
          }
        } else {
          mismatch = true
          break
        }
        continue
      }
      if (chain.builtIn?.networkId === 'bitcoin-taproot') {
        const taproot = status.profile.bitcoin?.taproot
        let btcMatched = false
        let btcVerified = false
        if (taproot?.xpub) {
          btcVerified = true
          const maxIndex = Math.min(
            Math.max(0, Number(taproot.receiveIndex) || 0),
            200
          )
          for (let index = 0; index <= maxIndex; index += 1) {
            try {
              if (deriveBtcAddressFromXpub(taproot, 0, index) === address) {
                btcMatched = true
                break
              }
            } catch {
              btcVerified = false
              break
            }
          }
        }
        if (!btcMatched) {
          try {
            const received = await engine.getReceiveAddress({
              assetId: chain.assetId,
              networkId: chain.networkId as WalletNetworkId
            })
            btcVerified = true
            btcMatched = received.address === address
          } catch {
            // Fall back to local xpub verification result when offline/locked.
          }
        }
        if (btcMatched) {
          matchedCount += 1
          recoveredAccounts[chainId] = {
            chainId,
            networkId: chain.networkId,
            networkName: chain.networkName,
            address
          }
        } else if (btcVerified) {
          mismatch = true
          break
        } else if (!status.unlocked) {
          hadLockedUnverifiableChain = true
        }
        continue
      }
      if (chain.builtIn) {
        try {
          const received = await engine.getReceiveAddress({
            assetId: chain.assetId,
            networkId: chain.networkId as WalletNetworkId
          })
          if (received.address === address) {
            matchedCount += 1
            recoveredAccounts[chainId] = {
              chainId,
              networkId: chain.networkId,
              networkName: chain.networkName,
              address
            }
          } else {
            mismatch = true
            break
          }
        } catch {
          if (!status.unlocked) hadLockedUnverifiableChain = true
        }
      }
    }
    if (matchedCount > 0 && !mismatch) {
      return {
        status: 'recovered',
        binding: {
          profile,
          profileLabel: profileLabel(profile),
          profileId: status.profile.id,
          account: getAddress(status.profile.evmAddress),
          accounts: recoveredAccounts
        }
      }
    }
  }
  return hadLockedUnverifiableChain
    ? { status: 'unverifiable-locked' }
    : { status: 'orphaned' }
}

export class WalletConnectService {
  readonly #profiles: WalletProfileManager
  readonly #proxyService: ProxyService
  readonly #storage: WalletConnectSecureStorage
  readonly #proposalBindings = new Map<number, StoredBinding>()
  readonly #proposalPeers = new Map<number, WalletConnectPeer>()
  readonly #sessionBindings = new Map<string, StoredBinding>()
  readonly #completedRequests = new Map<string, StoredCompletion>()
  readonly #requests = new Map<string, InternalRequest>()
  readonly #inFlightRequests = new Set<string>()
  readonly #proposalVerify = new Map<number, Verify.Context>()
  readonly #requestVerify = new Map<string, Verify.Context>()
  readonly #unregisterProxyRouteChange: () => void
  #walletKit: WalletKitClient | null = null
  #unregisterWalletKitEvents: (() => void) | null = null
  #networkBoundary: InstalledWalletConnectNetworkBoundary | null = null
  #proxyEndpointKey: string | undefined
  #runtime: WalletConnectState['runtime'] = 'blocked'
  #error: string | undefined
  #initialization: Promise<void> | null = null
  #disposed = false

  constructor(options: {
    profiles: WalletProfileManager
    proxyService: ProxyService
    storage: WalletConnectSecureStorage
  }) {
    this.#profiles = options.profiles
    this.#proxyService = options.proxyService
    this.#storage = options.storage
    this.#unregisterProxyRouteChange =
      this.#proxyService.onRouteChange?.((proxyStatus) => {
        void this.#handleProxyRouteChange(proxyStatus).catch(() => undefined)
      }) ?? (() => undefined)
  }

  async initialize(): Promise<void> {
    if (this.#disposed) throw new Error('WalletConnect service is disposed')
    if (this.#walletKit) return
    if (!this.#proxyService.getStatus().ready) {
      this.#runtime = 'blocked'
      this.#error =
        'WalletConnect is blocked until the SOCKS5 proxy is configured and verified'
      return
    }
    if (!this.#initialization) {
      this.#runtime = 'initializing'
      this.#error = undefined
      this.#initialization = this.#initialize().catch((error: unknown) => {
        this.#unregisterWalletKitEvents?.()
        this.#unregisterWalletKitEvents = null
        this.#runtime = 'error'
        this.#error = cleanError(error)
        this.#walletKit = null
        this.#proxyEndpointKey = undefined
        this.#networkBoundary?.restore()
        this.#networkBoundary = null
      })
    }
    await this.#initialization
    if (!this.#walletKit && this.#runtime !== 'initializing') {
      this.#initialization = null
    }
  }

  async getState(): Promise<WalletConnectState> {
    await this.initialize()
    const profileState = await this.#profiles.getProfileState()
    const activeStatus = profileState.activeStatus
    const base = {
      runtime: this.#runtime,
      projectConfigured: true as const,
      proxyRequired: true as const,
      activeProfile: profileState.activeProfile,
      activeProfileLabel: profileLabel(profileState.activeProfile),
      ...(activeStatus.profile?.evmAddress
        ? { activeAccount: getAddress(activeStatus.profile.evmAddress) }
        : {}),
      relayConnected: this.#walletKit?.core.relayer.connected === true,
      ...(this.#error ? { error: this.#error } : {})
    }
    if (!this.#walletKit) {
      return { ...base, proposals: [], requests: [], sessions: [] }
    }

    await this.#ensurePendingProposalBindings()
    await this.#refreshRequests()
    const proposals = (
      await Promise.all(
        Object.values(this.#walletKit.getPendingSessionProposals()).map(
          (proposal) => this.#presentProposal(proposal)
        )
      )
    )
      .filter((proposal): proposal is WalletConnectProposal => Boolean(proposal))
      .sort((left, right) => right.id - left.id)
    const requests = (
      await Promise.all(
        [...this.#requests.values()].map((request) =>
          this.#presentRequest(request, profileState.activeProfile)
        )
      )
    ).sort((left, right) => Date.parse(right.receivedAt) - Date.parse(left.receivedAt))
    const sessions = Object.values(this.#walletKit.getActiveSessions())
      .map((session) => this.#presentSession(session))
      .filter((session): session is WalletConnectSession => Boolean(session))
      .sort((left, right) => Date.parse(right.expiresAt) - Date.parse(left.expiresAt))
    return { ...base, proposals, requests, sessions }
  }

  async pair(uriValue: string): Promise<WalletConnectState> {
    const uri = uriValue.trim()
    if (
      Buffer.byteLength(uri, 'utf8') > MAX_PAIRING_URI_BYTES ||
      !/^wc:[a-fA-F0-9]{64}@2\?/u.test(uri) ||
      /\s/u.test(uri)
    ) {
      throw new Error('Enter a valid WalletConnect v2 pairing URI')
    }
    const walletKit = await this.#requireWalletKit()
    await walletKit.pair({ uri, activatePairing: true })
    return this.getState()
  }

  async approveProposal(id: number): Promise<WalletConnectState> {
    const walletKit = await this.#requireWalletKit()
    const proposal = findWalletConnectProposal(
      walletKit.getPendingSessionProposals(),
      id
    )
    const binding = this.#proposalBindings.get(id)
    if (!proposal || !binding) throw new Error('WalletConnect proposal is unavailable')
    const peer = this.#proposalPeers.get(id)
    if (!peer) {
      throw new Error(
        'WalletConnect proposal verification context is unavailable; reject and pair again'
      )
    }
    if (peer.isScam || peer.validation === 'INVALID') {
      throw new Error('Reown Verify rejected this WalletConnect origin')
    }
    await this.#assertBindingReady(binding)
    const customNetworks = await this.#customNetworksForBinding(binding)
    const requirements = proposalRequirements(proposal, customNetworks)
    if (requirements.unsupportedReason) throw new Error(requirements.unsupportedReason)
    const approvedBinding = await this.#bindingWithAccounts(
      binding,
      requirements.chains,
      customNetworks
    )
    const supportedNamespaces: Record<
      string,
      { chains: string[]; methods: string[]; events: string[]; accounts: string[] }
    > = {}
    for (const chainId of requirements.chains) {
      let chain: WalletConnectResolvedChain
      try {
        chain = parseCaipWalletConnectChain(chainId, customNetworks)
      } catch {
        // Optional unknown chains are intentionally omitted.
        continue
      }
      const bound = approvedBinding.accounts[chain.caipChainId]
      if (!bound) continue
      const current = supportedNamespaces[chain.namespace] ?? {
        chains: [],
        methods: [],
        events: [],
        accounts: []
      }
      current.chains.push(chain.caipChainId)
      current.methods.push(...chain.methods)
      current.events.push(...chain.events)
      current.accounts.push(`${chain.caipChainId}:${bound.address}`)
      supportedNamespaces[chain.namespace] = current
    }
    for (const namespace of Object.values(supportedNamespaces)) {
      namespace.chains = unique(namespace.chains)
      namespace.methods = unique(namespace.methods)
      namespace.events = unique(namespace.events)
      namespace.accounts = unique(namespace.accounts)
    }
    const { buildApprovedNamespaces } = await import('@walletconnect/utils')
    const namespaces = buildApprovedNamespaces({
      proposal,
      supportedNamespaces
    })
    const session = await walletKit.approveSession({ id, namespaces })
    this.#sessionBindings.set(session.topic, approvedBinding)
    this.#proposalBindings.delete(id)
    this.#proposalPeers.delete(id)
    this.#proposalVerify.delete(id)
    await this.#persistState()
    return this.getState()
  }

  async rejectProposal(id: number): Promise<WalletConnectState> {
    const walletKit = await this.#requireWalletKit()
    if (!findWalletConnectProposal(walletKit.getPendingSessionProposals(), id)) {
      throw new Error('WalletConnect proposal is unavailable')
    }
    const { getSdkError } = await import('@walletconnect/utils')
    await walletKit.rejectSession({ id, reason: getSdkError('USER_REJECTED') })
    this.#proposalBindings.delete(id)
    this.#proposalPeers.delete(id)
    this.#proposalVerify.delete(id)
    await this.#persistState()
    return this.getState()
  }

  async approveRequest(
    id: number,
    expectedPreviewId?: string
  ): Promise<WalletConnectState> {
    const walletKit = this.#walletKit ?? (await this.#requireWalletKit())
    const request = this.#findRequestById(id, expectedPreviewId)
    if (!request) throw new Error('WalletConnect request is unavailable')
    const completionKey = requestKey(request.topic, request.id)
    if (this.#inFlightRequests.has(completionKey)) {
      throw new Error('WalletConnect request approval is already in progress')
    }
    this.#inFlightRequests.add(completionKey)
    try {
      if (request.peer.isScam || request.peer.validation === 'INVALID') {
        throw new Error('Reown Verify rejected this WalletConnect origin')
      }
      await this.#assertBindingReady(request.binding)
      if (Date.parse(request.expiresAt) <= Date.now()) {
        await this.#removeRequest(request)
        throw new Error('WalletConnect request expired')
      }
      const existing = this.#completedRequests.get(completionKey)
      if (!existing) await this.#assertRequestNetworksCurrent(request)
      let result: WalletConnectJson
      if (existing) {
        result = existing.result
      } else if (
        request.kind === 'transaction' ||
        request.kind === 'chain-transaction'
      ) {
        const engine = this.#profiles.getEngine(request.binding.profile)
        if (
          !expectedPreviewId ||
          !request.preview ||
          request.preview.id !== expectedPreviewId
        ) {
          throw new Error(
            'WalletConnect transaction approval did not match the reviewed preview'
          )
        }
        if (Date.parse(request.preview.expiresAt) <= Date.now()) {
          engine.cancelTransaction(request.preview.id, 'walletconnect')
          request.preview = undefined
          await this.#refreshRequest(request)
          throw new Error(
            'WalletConnect transaction preview expired; review the refreshed preview'
          )
        }
        engine.getTransactionAuthorization(request.preview.id, 'walletconnect')
        if (
          request.kind === 'chain-transaction' &&
          request.action.type === 'solana-transaction' &&
          !request.action.broadcast
        ) {
          const signed = await engine.signWalletConnectTransaction(
            request.preview.id
          )
          result = { transaction: signed.signedTransactionBase64 }
        } else {
          const txid = (
            await engine.confirmTransaction(request.preview.id, 'walletconnect')
          ).txid
          result =
            request.kind === 'chain-transaction'
              ? request.action.type === 'solana-transaction'
                ? { signature: txid }
                : { txid }
              : txid
        }
        request.preview = undefined
      } else if (request.kind === 'personal-sign') {
        result = await this.#profiles
          .getEngine(request.binding.profile)
          .signWalletConnectPersonalMessage({
            address: request.personal.address,
            payload: request.personal.payload
          })
      } else if (request.kind === 'typed-data') {
        const chain = parseCaipEvmChainId(
          request.chainId,
          request.customNetwork ? [request.customNetwork] : []
        )
        result = await this.#profiles
          .getEngine(request.binding.profile)
          .signWalletConnectTypedData({
            address: request.typed.address,
            expectedChainId: chain.chainId,
            domain: request.typed.domain,
            types: request.typed.types,
            primaryType: request.typed.primaryType,
            message: request.typed.message
          })
      } else if (request.kind === 'chain-message') {
        if (request.method !== 'solana_signMessage') {
          throw new Error('WalletConnect chain-message method is unsupported')
        }
        result = {
          signature: await this.#profiles
            .getEngine(request.binding.profile)
            .signWalletConnectSolanaMessage({
              address: request.signer,
              payload: request.message.payload
            })
        }
      } else {
        result = null
      }

      if (!existing) {
        this.#completedRequests.set(completionKey, {
          topic: request.topic,
          requestId: request.id,
          result,
          completedAt: new Date().toISOString()
        })
        await this.#persistState()
      }
      await walletKit.respondSessionRequest({
        topic: request.topic,
        response: { id: request.id, jsonrpc: '2.0', result }
      })
      try {
        if (request.kind === 'switch-chain') {
          await walletKit.emitSessionEvent({
            topic: request.topic,
            chainId: request.target.chainId,
            event: {
              name: 'chainChanged',
              data: `0x${parseCaipEvmChainId(
                request.target.chainId,
                request.target.customNetwork
                  ? [request.target.customNetwork]
                  : []
              ).chainId.toString(16)}`
            }
          })
        }
      } finally {
        await this.#removeRequest(request, false)
      }
      return this.getState()
    } finally {
      this.#inFlightRequests.delete(completionKey)
    }
  }

  async rejectRequest(id: number): Promise<WalletConnectState> {
    const walletKit = this.#walletKit ?? (await this.#requireWalletKit())
    const request = this.#findRequestById(id)
    if (!request) throw new Error('WalletConnect request is unavailable')
    const completionKey = requestKey(request.topic, request.id)
    if (this.#inFlightRequests.has(completionKey)) {
      throw new Error('WalletConnect request approval is already in progress')
    }
    this.#inFlightRequests.add(completionKey)
    try {
      await walletKit.respondSessionRequest({
        topic: request.topic,
        response: responseError(request.id, 4001, 'User rejected the request')
      })
      await this.#removeRequest(request)
      return this.getState()
    } finally {
      this.#inFlightRequests.delete(completionKey)
    }
  }

  async disconnectSession(topic: string): Promise<WalletConnectState> {
    const walletKit = await this.#requireWalletKit()
    if (!/^[a-fA-F0-9]{64}$/u.test(topic)) {
      throw new Error('WalletConnect session topic is invalid')
    }
    if (!walletKit.getActiveSessions()[topic]) {
      throw new Error('WalletConnect session is unavailable')
    }
    const { getSdkError } = await import('@walletconnect/utils')
    await walletKit.disconnectSession({
      topic,
      reason: getSdkError('USER_DISCONNECTED')
    })
    await this.#removeSession(topic)
    return this.getState()
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#unregisterProxyRouteChange()
    await this.#teardownRuntime('blocked', undefined)
    this.#storage.dispose()
  }

  async #teardownRuntime(
    nextRuntime: WalletConnectState['runtime'],
    nextError: string | undefined
  ): Promise<void> {
    this.#unregisterWalletKitEvents?.()
    this.#unregisterWalletKitEvents = null
    for (const request of this.#requests.values()) {
      if (
        (request.kind === 'transaction' ||
          request.kind === 'chain-transaction') &&
        request.preview
      ) {
        this.#profiles
          .getEngine(request.binding.profile)
          .cancelTransaction(request.preview.id, 'walletconnect')
      }
    }
    this.#requests.clear()
    this.#inFlightRequests.clear()
    const walletKit = this.#walletKit
    this.#walletKit = null
    this.#initialization = null
    this.#proxyEndpointKey = undefined
    this.#runtime = nextRuntime
    this.#error = nextError
    try {
      await walletKit?.core.relayer.transportClose()
    } catch {
      // Shutdown is best-effort after durable state has already been written.
    }
    this.#networkBoundary?.restore()
    this.#networkBoundary = null
  }

  async #handleProxyRouteChange(proxyStatus: ARXProxyStatus): Promise<void> {
    if (this.#disposed) return
    const nextKey = proxyEndpointKey(proxyStatus)
    if (!nextKey) {
      await this.#teardownRuntime(
        'blocked',
        'WalletConnect is blocked until the SOCKS5 proxy is configured and verified'
      )
      return
    }
    if (this.#walletKit && this.#proxyEndpointKey && nextKey !== this.#proxyEndpointKey) {
      await this.#teardownRuntime('blocked', undefined)
    }
  }

  #findRequestById(
    id: number,
    expectedPreviewId?: string
  ): InternalRequest | undefined {
    const matches = [...this.#requests.values()].filter(
      (candidate) => candidate.id === id
    )
    if (matches.length <= 1) return matches[0]
    if (expectedPreviewId) {
      const matched = matches.find(
        (candidate) =>
          (candidate.kind === 'transaction' ||
            candidate.kind === 'chain-transaction') &&
          candidate.preview?.id === expectedPreviewId
      )
      if (matched) return matched
    }
    return undefined
  }

  async #initialize(): Promise<void> {
    await this.#loadState()
    this.#proxyEndpointKey = proxyEndpointKey(this.#proxyService.getStatus())
    this.#networkBoundary = installWalletConnectNetworkBoundary(this.#proxyService)
    const [{ Core }, { WalletKit }] = await Promise.all([
      import('@walletconnect/core'),
      import('@reown/walletkit')
    ])
    const core = new Core({
      projectId: WALLETCONNECT_PROJECT_ID,
      storage: this.#storage,
      customStoragePrefix: 'arx-walletconnect',
      telemetryEnabled: false,
      logger: 'error'
    })
    const walletKit = await WalletKit.init({
      core,
      metadata: {
        name: 'ARX',
        description: 'ARX self-custody wallet',
        url: 'https://arx.local',
        icons: []
      },
      signConfig: { disableRequestQueue: false }
    })
    this.#walletKit = walletKit
    this.#registerEvents(walletKit)
    await this.#recoverSessionBindings()
    await this.#ensurePendingProposalBindings()
    for (const pending of walletKit.getPendingSessionRequests()) {
      await this.#captureRequest({
        id: pending.id,
        topic: pending.topic,
        params: pending.params,
        verifyContext: pending.verifyContext
      })
    }
    await this.#retryCompletedResponses()
    this.#runtime = 'ready'
    this.#error = undefined
  }

  #registerEvents(walletKit: WalletKitClient): void {
    this.#unregisterWalletKitEvents?.()
    const onProposal = (
      event: SignClientTypes.EventArguments['session_proposal']
    ): void => {
      void this.#captureProposal(event).catch((error: unknown) => {
        this.#error = cleanError(error)
      })
    }
    const onRequest = (
      event: SignClientTypes.EventArguments['session_request']
    ): void => {
      void this.#captureRequest(event).catch((error: unknown) => {
        this.#error = cleanError(error)
      })
    }
    const onDelete = (
      event: SignClientTypes.EventArguments['session_delete']
    ): void => {
      void this.#removeSession(event.topic).catch(() => undefined)
    }
    const onProposalExpire = (
      event: SignClientTypes.EventArguments['proposal_expire']
    ): void => {
      this.#proposalBindings.delete(event.id)
      this.#proposalPeers.delete(event.id)
      this.#proposalVerify.delete(event.id)
      void this.#persistState().catch(() => undefined)
    }
    const onRequestExpire = (
      event: SignClientTypes.EventArguments['session_request_expire']
    ): void => {
      const pendingKeys = new Set(
        walletKit
          .getPendingSessionRequests()
          .map((pending) => requestKey(pending.topic, pending.id))
      )
      for (const request of [...this.#requests.values()]) {
        if (
          request.id === event.id &&
          !pendingKeys.has(requestKey(request.topic, request.id))
        ) {
          void this.#removeRequest(request).catch(() => undefined)
        }
      }
    }
    const onAuthenticate = (
      event: SignClientTypes.EventArguments['session_authenticate']
    ): void => {
      void (async () => {
        const { getSdkError } = await import('@walletconnect/utils')
        await walletKit.rejectSessionAuthenticate({
          id: event.id,
          reason: getSdkError('USER_REJECTED')
        })
      })().catch(() => undefined)
    }
    walletKit.on('session_proposal', onProposal)
    walletKit.on('session_request', onRequest)
    walletKit.on('session_delete', onDelete)
    walletKit.on('proposal_expire', onProposalExpire)
    walletKit.on('session_request_expire', onRequestExpire)
    walletKit.on('session_authenticate', onAuthenticate)
    this.#unregisterWalletKitEvents = () => {
      walletKit.off('session_proposal', onProposal)
      walletKit.off('session_request', onRequest)
      walletKit.off('session_delete', onDelete)
      walletKit.off('proposal_expire', onProposalExpire)
      walletKit.off('session_request_expire', onRequestExpire)
      walletKit.off('session_authenticate', onAuthenticate)
    }
  }

  async #captureProposal(
    event: SignClientTypes.EventArguments['session_proposal']
  ): Promise<void> {
    const binding = await this.#activeBinding()
    this.#proposalBindings.set(event.id, binding)
    this.#proposalVerify.set(event.id, event.verifyContext)
    this.#proposalPeers.set(
      event.id,
      peerFromMetadata(event.params.proposer.metadata, event.verifyContext)
    )
    await this.#persistState()
  }

  async #captureRequest(
    event: SignClientTypes.EventArguments['session_request']
  ): Promise<void> {
    const walletKit = this.#walletKit
    if (!walletKit) return
    const { id, topic } = event
    const completion = this.#completedRequests.get(requestKey(topic, id))
    if (completion) {
      try {
        await walletKit.respondSessionRequest({
          topic,
          response: { id, jsonrpc: '2.0', result: completion.result }
        })
      } catch {
        // The durable result is retried on the next initialization or state refresh.
      }
      return
    }
    const session = walletKit.getActiveSessions()[topic]
    const binding = this.#sessionBindings.get(topic)
    if (!session || !binding) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, 4100, 'Wallet session is not bound to an ARX profile')
      })
      return
    }
    const key = requestKey(topic, id)
    if (this.#requests.has(key)) return
    if (
      [...this.#requests.values()].some(
        (candidate) => candidate.id === id && candidate.topic !== topic
      )
    ) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, -32600, 'Duplicate WalletConnect request ID')
      })
      return
    }
    if (this.#requests.size >= MAX_PENDING_REQUESTS) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(
          id,
          -32005,
          'Too many pending WalletConnect requests'
        )
      })
      return
    }
    let customNetworks: CustomEvmNetworkDefinition[]
    try {
      customNetworks = await this.#customNetworksForBinding(binding)
    } catch (error) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, 4100, cleanError(error))
      })
      return
    }
    let chain: WalletConnectResolvedChain
    try {
      chain = parseCaipWalletConnectChain(event.params.chainId, customNetworks)
    } catch (error) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, -32602, cleanError(error))
      })
      return
    }
    const method = event.params.request.method
    if (!this.#sessionAuthorizes(session, chain.caipChainId, method)) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, 4100, 'Method or chain is not authorized by this session')
      })
      return
    }
    const boundAddress = binding.accounts[chain.caipChainId]?.address ??
      (chain.evm ? getAddress(binding.account) : undefined)
    if (!boundAddress) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, 4100, 'WalletConnect chain account is not bound')
      })
      return
    }
    if (
      method === 'eth_accounts' ||
      method === 'eth_requestAccounts' ||
      method === 'solana_requestAccounts' ||
      method === 'solana_getAccounts' ||
      method === 'getAccountAddresses'
    ) {
      await walletKit.respondSessionRequest({
        topic,
        response: {
          id,
          jsonrpc: '2.0',
          result: [boundAddress]
        }
      })
      return
    }
    if (method === 'eth_chainId') {
      if (!chain.evm) {
        await walletKit.respondSessionRequest({
          topic,
          response: responseError(id, -32601, 'eth_chainId requires an EVM chain')
        })
        return
      }
      await walletKit.respondSessionRequest({
        topic,
        response: {
          id,
          jsonrpc: '2.0',
          result: `0x${chain.evm.chainId.toString(16)}`
        }
      })
      return
    }
    if (!chain.methods.includes(method)) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, -32601, 'WalletConnect method is not supported')
      })
      return
    }
    const nowSeconds = Math.floor(Date.now() / 1_000)
    const expiresAtSeconds =
      event.params.request.expiryTimestamp ??
      nowSeconds + REQUEST_FALLBACK_TTL_SECONDS
    if (
      !Number.isSafeInteger(expiresAtSeconds) ||
      expiresAtSeconds <= nowSeconds ||
      expiresAtSeconds > nowSeconds + MAX_REQUEST_TTL_SECONDS
    ) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(
          id,
          -32602,
          'WalletConnect request expiry is outside the seven-day safety limit'
        )
      })
      return
    }
    const base: InternalRequestBase = {
      id,
      topic,
      chainId: chain.caipChainId,
      networkId: chain.networkId,
      networkName: chain.networkName,
      ...(chain.evm?.customNetwork
        ? { customNetwork: chain.evm.customNetwork }
        : {}),
      method,
      receivedAt: new Date().toISOString(),
      expiresAt: new Date(expiresAtSeconds * 1_000).toISOString(),
      peer: peerFromMetadata(session.peer.metadata, event.verifyContext),
      binding
    }
    try {
      let request: InternalRequest
      if (method === 'eth_sendTransaction' && chain.evm) {
        const transaction = parseWalletConnectTransaction(
          event.params.request.params,
          chain.evm.caipChainId,
          customNetworks
        )
        if (
          getAddress(transaction.request.from) !== getAddress(binding.account)
        ) {
          throw new Error('WalletConnect transaction sender does not match the bound account')
        }
        request = {
          ...base,
          kind: 'transaction',
          transaction
        }
      } else if (method === 'personal_sign' && chain.evm) {
        const personal = parsePersonalMessage(event.params.request.params)
        if (getAddress(personal.address) !== getAddress(binding.account)) {
          throw new Error('WalletConnect message signer does not match the bound account')
        }
        request = {
          ...base,
          kind: 'personal-sign',
          personal
        }
      } else if (method.startsWith('eth_signTypedData') && chain.evm) {
        const typed = parseWalletConnectTypedData(
          event.params.request.params,
          chain.caipChainId,
          customNetworks
        )
        if (getAddress(typed.address) !== getAddress(binding.account)) {
          throw new Error('WalletConnect typed-data signer does not match the bound account')
        }
        request = {
          ...base,
          kind: 'typed-data',
          typed
        }
      } else if (method === 'wallet_switchEthereumChain' && chain.evm) {
        const target = parseSwitchChain(
          event.params.request.params,
          customNetworks
        )
        if (!this.#sessionHasChainAccount(session, target.caipChainId, binding)) {
          throw new Error('The requested target chain is not authorized by this session')
        }
        request = {
          ...base,
          kind: 'switch-chain',
          target: {
            chainId: target.caipChainId,
            networkId: target.networkId,
            networkName: target.networkName,
            ...(target.customNetwork
              ? { customNetwork: target.customNetwork }
              : {})
          }
        }
      } else if (method === 'solana_signMessage' && chain.builtIn) {
        const parsed = parseSolanaMessage(
          event.params.request.params,
          boundAddress
        )
        request = {
          ...base,
          kind: 'chain-message',
          message: parsed.message,
          signer: parsed.signer
        }
      } else if (
        (method === 'solana_signTransaction' ||
          method === 'solana_signAndSendTransaction') &&
        chain.builtIn?.assetId === 'sol'
      ) {
        const action = parseSolanaTransaction(
          event.params.request.params,
          boundAddress,
          method === 'solana_signAndSendTransaction'
        )
        request = {
          ...base,
          kind: 'chain-transaction',
          action,
          transaction: {
            summary: action.broadcast
              ? 'Sign and submit Solana transaction'
              : 'Sign Solana transaction',
            details: [
              `Signer: ${action.expectedSigner}`,
              `Wire bytes: ${action.serializedTransaction.byteLength}`,
              action.broadcast
                ? 'ARX will submit the signed transaction.'
                : 'ARX will return signed bytes to the dApp without submitting.'
            ],
            payloadHash: sha256(action.serializedTransaction)
          }
        }
      } else if (method === 'sendTransfer' && chain.builtIn) {
        const action = parseBip122SendTransfer(
          event.params.request.params,
          chain.builtIn,
          boundAddress
        )
        request = {
          ...base,
          kind: 'chain-transaction',
          action,
          transaction: {
            summary: `Send ${action.assetId.toUpperCase()}`,
            details: [
              `Recipient: ${action.recipientAddress}`,
              `Amount (base units): ${action.amountAtomic}`,
              ...(action.memo ? [`Memo: ${action.memo}`] : [])
            ],
            payloadHash: sha256(
              JSON.stringify({
                chainId: chain.caipChainId,
                account: boundAddress,
                recipientAddress: action.recipientAddress,
                amount: action.amountAtomic,
                memo: action.memo ?? null
              })
            )
          }
        }
      } else {
        throw new Error('WalletConnect method is not supported')
      }
      this.#requests.set(key, request)
      this.#requestVerify.set(key, event.verifyContext)
      await this.#refreshRequest(request)
    } catch (error) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, -32602, cleanError(error))
      })
    }
  }

  async #refreshRequests(): Promise<void> {
    const pendingKeys = new Set(
      this.#walletKit
        ?.getPendingSessionRequests()
        .map((request) => requestKey(request.topic, request.id)) ?? []
    )
    for (const request of [...this.#requests.values()]) {
      if (
        !pendingKeys.has(requestKey(request.topic, request.id)) ||
        Date.parse(request.expiresAt) <= Date.now()
      ) {
        await this.#removeRequest(request)
        continue
      }
      await this.#refreshRequest(request)
    }
    await this.#retryCompletedResponses()
  }

  async #refreshRequest(request: InternalRequest): Promise<void> {
    if (
      request.kind !== 'transaction' &&
      request.kind !== 'chain-transaction'
    ) return
    try {
      await this.#assertRequestNetworksCurrent(request)
    } catch (error) {
      if (request.preview) {
        this.#profiles
          .getEngine(request.binding.profile)
          .cancelTransaction(request.preview.id, 'walletconnect')
        request.preview = undefined
      }
      request.previewError = cleanError(error)
      return
    }
    const readiness = await this.#bindingReadiness(request.binding)
    if (!readiness.ready) return
    if (request.preview && Date.parse(request.preview.expiresAt) > Date.now()) {
      try {
        this.#profiles
          .getEngine(request.binding.profile)
          .getTransactionAuthorization(request.preview.id, 'walletconnect')
        return
      } catch {
        request.preview = undefined
      }
    }
    if (request.preview) {
      this.#profiles
        .getEngine(request.binding.profile)
        .cancelTransaction(request.preview.id, 'walletconnect')
      request.preview = undefined
    }
    try {
      if (request.kind === 'transaction') {
        await this.#ensureTransactionPreview(request)
      } else {
        await this.#ensureChainTransactionPreview(request)
      }
      request.previewError = undefined
    } catch (error) {
      request.previewError = cleanError(error)
    }
  }

  async #ensureTransactionPreview(request: InternalTransactionRequest): Promise<void> {
    if (request.preview && Date.parse(request.preview.expiresAt) > Date.now()) return
    request.preview = await this.#profiles
      .getEngine(request.binding.profile)
      .previewWalletConnectTransaction(
        request.transaction.request,
        request.customNetwork
      )
  }

  async #ensureChainTransactionPreview(
    request: InternalChainTransactionRequest
  ): Promise<void> {
    if (request.preview && Date.parse(request.preview.expiresAt) > Date.now()) return
    if (request.action.type === 'bip122-send-transfer') {
      request.preview = await this.#profiles
        .getEngine(request.binding.profile)
        .previewWalletConnectSend({
          assetId: request.action.assetId,
          networkId: request.action.networkId,
          to: request.action.recipientAddress,
          amount: formatAtomicUnits(request.action.amountAtomic, 8),
          ...(request.action.memo ? { memo: request.action.memo } : {})
        })
      return
    }
    if (request.action.type === 'solana-transaction') {
      request.preview = await this.#profiles
        .getEngine(request.binding.profile)
        .previewWalletConnectSolanaTransaction({
          serializedTransaction: request.action.serializedTransaction,
          expectedSigner: request.action.expectedSigner,
          broadcast: request.action.broadcast
        })
      return
    }
    throw new Error('WalletConnect chain transaction is not implemented')
  }

  async #presentRequest(
    request: InternalRequest,
    activeProfile: OperationalWalletProfileKind
  ): Promise<WalletConnectPendingRequest> {
    const readiness = await this.#bindingReadiness(request.binding, activeProfile)
    let networkError: string | undefined
    try {
      await this.#assertRequestNetworksCurrent(request)
    } catch (error) {
      networkError = cleanError(error)
    }
    const verifyBlocked =
      request.peer.isScam || request.peer.validation === 'INVALID'
    const isTransaction =
      request.kind === 'transaction' || request.kind === 'chain-transaction'
    const previewBlocked =
      isTransaction && (!request.preview || request.previewError)
    const approvalEnabled =
      readiness.ready && !networkError && !verifyBlocked && !previewBlocked
    const approvalBlockedReason = !readiness.ready
      ? readiness.reason
      : networkError
        ? networkError
        : verifyBlocked
          ? 'Reown Verify rejected this origin'
          : isTransaction && request.previewError
            ? request.previewError
            : isTransaction && !request.preview
              ? 'A fresh ARX transaction preview is unavailable'
              : undefined
    const boundAccount = request.binding.accounts[request.chainId]?.address
    if (!boundAccount) {
      throw new Error('WalletConnect request chain has no bound profile account')
    }
    const base = {
      id: request.id,
      topic: request.topic,
      peer: request.peer,
      profile: request.binding.profile,
      profileLabel: profileLabel(request.binding.profile),
      account: boundAccount,
      accounts: this.#bindingAccounts(request.binding),
      chainId: request.chainId,
      networkId: request.networkId,
      networkName: request.networkName,
      method: request.method,
      receivedAt: request.receivedAt,
      expiresAt: request.expiresAt,
      approvalEnabled,
      ...(approvalBlockedReason ? { approvalBlockedReason } : {})
    }
    if (request.kind === 'transaction') {
      return {
        ...base,
        kind: 'transaction',
        ...(request.preview ? { preview: request.preview } : {}),
        call: request.transaction.call
      }
    }
    if (request.kind === 'personal-sign') {
      return {
        ...base,
        kind: 'personal-sign',
        message: request.personal.presentation
      }
    }
    if (request.kind === 'typed-data') {
      return {
        ...base,
        kind: 'typed-data',
        typedData: request.typed.presentation
      }
    }
    if (request.kind === 'chain-transaction') {
      return {
        ...base,
        kind: 'chain-transaction',
        ...(request.preview ? { preview: request.preview } : {}),
        transaction: request.transaction
      }
    }
    if (request.kind === 'chain-message') {
      return {
        ...base,
        kind: 'chain-message',
        message: request.message.presentation
      }
    }
    return {
      ...base,
      kind: 'switch-chain',
      target: request.target
    }
  }

  async #presentProposal(
    proposal: ProposalTypes.Struct
  ): Promise<WalletConnectProposal | undefined> {
    const binding = this.#proposalBindings.get(proposal.id)
    if (!binding) return undefined
    let customNetworks: CustomEvmNetworkDefinition[] = []
    let catalogError: string | undefined
    try {
      customNetworks = await this.#customNetworksForBinding(binding)
    } catch (error) {
      catalogError = cleanError(error)
    }
    const requirements = proposalRequirements(proposal, customNetworks)
    let presentedBinding = binding
    if (!catalogError) {
      try {
        presentedBinding = await this.#bindingWithAccounts(
          binding,
          requirements.chains,
          customNetworks
        )
        if (
          Object.keys(presentedBinding.accounts).length !==
          Object.keys(binding.accounts).length
        ) {
          this.#proposalBindings.set(proposal.id, presentedBinding)
          await this.#persistState()
        }
      } catch (error) {
        catalogError = cleanError(error)
      }
    }
    const peer =
      this.#proposalPeers.get(proposal.id) ??
      proposalPeer(proposal, this.#proposalVerify.get(proposal.id))
    const verificationUnavailable = !this.#proposalPeers.has(proposal.id)
    const unsupportedReason = verificationUnavailable
      ? 'Security verification context is unavailable after restart; reject and pair again'
      : peer.isScam || peer.validation === 'INVALID'
        ? 'Reown Verify rejected this origin'
        : catalogError ?? requirements.unsupportedReason
    return {
      id: proposal.id,
      profile: presentedBinding.profile,
      profileLabel: profileLabel(presentedBinding.profile),
      account:
        requirements.chains
          .map((chainId) => presentedBinding.accounts[chainId]?.address)
          .find(Boolean) ?? getAddress(presentedBinding.account),
      accounts: this.#bindingAccounts(presentedBinding),
      peer,
      chains: requirements.chains,
      methods: requirements.methods,
      events: requirements.events,
      expiresAt: new Date(proposal.expiryTimestamp * 1_000).toISOString(),
      supported: !unsupportedReason,
      ...(unsupportedReason ? { unsupportedReason } : {})
    }
  }

  #presentSession(session: SessionTypes.Struct): WalletConnectSession | undefined {
    const binding = this.#sessionBindings.get(session.topic)
    if (!binding) return undefined
    return {
      topic: session.topic,
      profile: binding.profile,
      profileLabel: profileLabel(binding.profile),
      account:
        sessionChains(session)
          .map((chainId) => binding.accounts[chainId]?.address)
          .find(Boolean) ?? getAddress(binding.account),
      accounts: this.#bindingAccounts(binding),
      peer: peerFromMetadata(session.peer.metadata),
      chains: sessionChains(session),
      methods: unique(
        Object.values(session.namespaces).flatMap((namespace) => namespace.methods)
      ),
      expiresAt: new Date(session.expiry * 1_000).toISOString()
    }
  }

  async #activeBinding(): Promise<StoredBinding> {
    const state = await this.#profiles.getProfileState()
    const profile = state.activeStatus.profile
    if (!profile) throw new Error('The active wallet profile is unavailable')
    return {
      profile: state.activeProfile,
      profileLabel: profileLabel(state.activeProfile),
      profileId: profile.id,
      account: getAddress(profile.evmAddress),
      accounts: {}
    }
  }

  async #bindingWithAccounts(
    binding: StoredBinding,
    chainIds: readonly string[],
    customNetworks: readonly CustomEvmNetworkDefinition[]
  ): Promise<StoredBinding> {
    const engine = this.#profiles.getEngine(binding.profile)
    const accounts = { ...binding.accounts }
    for (const chainId of unique(chainIds)) {
      let chain: WalletConnectResolvedChain
      try {
        chain = parseCaipWalletConnectChain(chainId, customNetworks)
      } catch {
        continue
      }
      if (accounts[chain.caipChainId]) continue
      const address = chain.evm
        ? getAddress(binding.account)
        : (
            await engine.getReceiveAddress({
              assetId: chain.assetId as WalletAssetId,
              networkId: chain.networkId as WalletNetworkId
            })
          ).address
      accounts[chain.caipChainId] = {
        chainId: chain.caipChainId,
        networkId: chain.networkId,
        networkName: chain.networkName,
        address
      }
    }
    return { ...binding, accounts }
  }

  #bindingAccounts(binding: StoredBinding) {
    return Object.values(binding.accounts).sort((left, right) =>
      left.networkName.localeCompare(right.networkName)
    )
  }

  async #bindingReadiness(
    binding: StoredBinding,
    activeProfileValue?: OperationalWalletProfileKind
  ): Promise<{ ready: boolean; reason?: string }> {
    const profileState = await this.#profiles.getProfileState()
    const activeProfile = activeProfileValue ?? profileState.activeProfile
    if (activeProfile !== binding.profile) {
      return {
        ready: false,
        reason: `Switch to ${profileLabel(binding.profile)} to approve this request`
      }
    }
    const status = profileState.profiles[binding.profile].status
    if (!status?.profile || status.profile.id !== binding.profileId) {
      return { ready: false, reason: 'The bound wallet identity was replaced' }
    }
    if (getAddress(status.profile.evmAddress) !== getAddress(binding.account)) {
      return { ready: false, reason: 'The bound wallet address no longer matches' }
    }
    if (!status.unlocked) {
      return { ready: false, reason: `${profileLabel(binding.profile)} is locked` }
    }
    return { ready: true }
  }

  async #assertBindingReady(binding: StoredBinding): Promise<void> {
    const readiness = await this.#bindingReadiness(binding)
    if (!readiness.ready) throw new Error(readiness.reason)
  }

  async #customNetworksForBinding(
    binding: StoredBinding
  ): Promise<CustomEvmNetworkDefinition[]> {
    const engine = this.#profiles.getEngine(binding.profile)
    const status = await engine.getStatus()
    if (!status.profile || status.profile.id !== binding.profileId) {
      throw new Error('The bound wallet identity was replaced')
    }
    if (getAddress(status.profile.evmAddress) !== getAddress(binding.account)) {
      throw new Error('The bound wallet address no longer matches')
    }
    return engine.getCustomEvmNetworks()
  }

  async #assertRequestNetworksCurrent(
    request: InternalRequest
  ): Promise<void> {
    const snapshots = [
      ...(request.customNetwork ? [request.customNetwork] : []),
      ...(request.kind === 'switch-chain' && request.target.customNetwork
        ? [request.target.customNetwork]
        : [])
    ]
    if (snapshots.length === 0) return
    const current = await this.#customNetworksForBinding(request.binding)
    for (const snapshot of snapshots) {
      const match = current.find((network) => network.id === snapshot.id)
      if (!match || !sameCustomEvmNetwork(match, snapshot)) {
        throw new Error(
          `${snapshot.name} changed or was removed after the WalletConnect request; reconnect and review again`
        )
      }
    }
  }

  #sessionAuthorizes(
    session: SessionTypes.Struct,
    chainId: string,
    method: string
  ): boolean {
    const binding = this.#sessionBindings.get(session.topic)
    const address = binding?.accounts[chainId]?.address ??
      (chainId.startsWith('eip155:') ? binding?.account : undefined)
    if (!address) return false
    const requestedNamespace = namespaceKeyNamespace(chainId)
    const methodSupported = chainId.startsWith('eip155:')
      ? SUPPORTED_METHODS.includes(method)
      : getWalletConnectBuiltInChain(chainId)?.methods.includes(method) === true
    if (!methodSupported) return false
    return Object.entries(session.namespaces).some(([key, namespace]) => {
      const chains = namespace.chains ?? namespace.accounts.map(
        (account) => account.split(':').slice(0, 2).join(':')
      )
      return (
        (key === requestedNamespace || key === chainId) &&
        chains.includes(chainId) &&
        namespace.methods.includes(method) &&
        namespace.accounts.includes(`${chainId}:${address}`)
      )
    })
  }

  #sessionHasChainAccount(
    session: SessionTypes.Struct,
    chainId: string,
    binding: StoredBinding
  ): boolean {
    const address = binding.accounts[chainId]?.address ??
      (chainId.startsWith('eip155:') ? getAddress(binding.account) : undefined)
    if (!address) return false
    const account = `${chainId}:${address}`
    const requestedNamespace = namespaceKeyNamespace(chainId)
    return Object.entries(session.namespaces).some(([key, namespace]) => {
      const chains = namespace.chains ?? namespace.accounts.map(
        (candidate) => candidate.split(':').slice(0, 2).join(':')
      )
      return (
        (key === requestedNamespace || key === chainId) &&
        chains.includes(chainId) &&
        namespace.accounts.includes(account)
      )
    })
  }

  async #ensurePendingProposalBindings(): Promise<void> {
    const proposals = Object.values(
      this.#walletKit?.getPendingSessionProposals() ?? {}
    )
    let changed = false
    for (const proposal of proposals) {
      if (!this.#proposalBindings.has(proposal.id)) {
        this.#proposalBindings.set(proposal.id, await this.#activeBinding())
        changed = true
      }
    }
    for (const id of [...this.#proposalBindings.keys()]) {
      if (!proposals.some((proposal) => proposal.id === id)) {
        this.#proposalBindings.delete(id)
        this.#proposalPeers.delete(id)
        this.#proposalVerify.delete(id)
        changed = true
      }
    }
    if (changed) await this.#persistState()
  }

  async #recoverSessionBindings(): Promise<void> {
    const sessions = Object.values(this.#walletKit?.getActiveSessions() ?? {})
    let changed = false
    for (const session of sessions) {
      if (this.#sessionBindings.has(session.topic)) continue
      const recovery = await recoverWalletConnectSessionBinding(
        session,
        this.#profiles
      )
      if (recovery.status === 'recovered') {
        this.#sessionBindings.set(session.topic, recovery.binding)
        changed = true
      } else if (recovery.status === 'orphaned') {
        const { getSdkError } = await import('@walletconnect/utils')
        await this.#walletKit?.disconnectSession({
          topic: session.topic,
          reason: getSdkError('USER_DISCONNECTED')
        })
      }
    }
    for (const topic of [...this.#sessionBindings.keys()]) {
      if (!sessions.some((session) => session.topic === topic)) {
        this.#sessionBindings.delete(topic)
        changed = true
      }
    }
    if (changed) await this.#persistState()
  }

  async #removeRequest(request: InternalRequest, cancel = true): Promise<void> {
    if (
      cancel &&
      (request.kind === 'transaction' ||
        request.kind === 'chain-transaction') &&
      request.preview
    ) {
      this.#profiles
        .getEngine(request.binding.profile)
        .cancelTransaction(request.preview.id, 'walletconnect')
    }
    const key = requestKey(request.topic, request.id)
    this.#requests.delete(key)
    this.#requestVerify.delete(key)
  }

  async #removeSession(topic: string): Promise<void> {
    this.#sessionBindings.delete(topic)
    for (const request of [...this.#requests.values()]) {
      if (request.topic === topic) await this.#removeRequest(request)
    }
    await this.#persistState()
  }

  async #retryCompletedResponses(): Promise<void> {
    const walletKit = this.#walletKit
    if (!walletKit) return
    const pending = walletKit.getPendingSessionRequests()
    for (const completion of this.#completedRequests.values()) {
      const request = pending.find(
        (candidate) =>
          candidate.id === completion.requestId &&
          candidate.topic === completion.topic
      )
      if (!request) continue
      try {
        await walletKit.respondSessionRequest({
          topic: completion.topic,
          response: {
            id: completion.requestId,
            jsonrpc: '2.0',
            result: completion.result
          }
        })
      } catch {
        // Keep the encrypted completion so the result is never regenerated.
      }
    }
  }

  async #loadState(): Promise<void> {
    const raw = await this.#storage.getItem<unknown>(SERVICE_STORAGE_KEY)
    if (raw === undefined) return
    const state = serviceStateSchema.parse(raw)
    for (const [id, binding] of Object.entries(state.proposalBindings)) {
      this.#proposalBindings.set(Number(id), {
        ...binding,
        accounts: binding.accounts ?? {},
        profileLabel: profileLabel(binding.profile)
      })
    }
    for (const [topic, binding] of Object.entries(state.sessionBindings)) {
      this.#sessionBindings.set(topic, {
        ...binding,
        accounts: binding.accounts ?? {},
        profileLabel: profileLabel(binding.profile)
      })
    }
    for (const [id, peer] of Object.entries(state.proposalPeers ?? {})) {
      this.#proposalPeers.set(Number(id), peer)
    }
    const cutoff = Date.now() - COMPLETED_REQUEST_RETENTION_MS
    for (const [key, completion] of Object.entries(state.completedRequests)) {
      if (Date.parse(completion.completedAt) >= cutoff) {
        this.#completedRequests.set(key, completion)
      }
    }
  }

  async #persistState(): Promise<void> {
    const proposalBindings = Object.fromEntries(
      [...this.#proposalBindings.entries()].map(([id, binding]) => [
        String(id),
        {
          profile: binding.profile,
          profileId: binding.profileId,
          account: binding.account,
          accounts: binding.accounts
        }
      ])
    )
    const sessionBindings = Object.fromEntries(
      [...this.#sessionBindings.entries()].map(([topic, binding]) => [
        topic,
        {
          profile: binding.profile,
          profileId: binding.profileId,
          account: binding.account,
          accounts: binding.accounts
        }
      ])
    )
    const proposalPeers = Object.fromEntries(
      [...this.#proposalPeers.entries()].map(([id, peer]) => [
        String(id),
        peerSchema.parse(peer)
      ])
    )
    const cutoff = Date.now() - COMPLETED_REQUEST_RETENTION_MS
    const completedRequests = Object.fromEntries(
      [...this.#completedRequests.entries()]
        .filter(([, completion]) => Date.parse(completion.completedAt) >= cutoff)
        .map(([key, completion]) => [key, completion])
    )
    await this.#storage.setItem(
      SERVICE_STORAGE_KEY,
      serviceStateSchema.parse({
        version: 1,
        proposalBindings,
        proposalPeers,
        sessionBindings,
        completedRequests
      })
    )
  }

  async #requireWalletKit(): Promise<WalletKitClient> {
    await this.initialize()
    if (!this.#walletKit) {
      throw new Error(this.#error ?? 'WalletConnect is unavailable')
    }
    return this.#walletKit
  }
}
