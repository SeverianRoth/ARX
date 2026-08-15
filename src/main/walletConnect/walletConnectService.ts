import { createHash } from 'node:crypto'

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
  OperationalWalletProfileKind,
  WalletTransactionPreview
} from '../../shared/wallet'
import type {
  WalletConnectPeer,
  WalletConnectPendingRequest,
  WalletConnectProfileBinding,
  WalletConnectProposal,
  WalletConnectSession,
  WalletConnectState
} from '../../shared/walletConnect'
import type { JsonObject } from '../chains/foundation/adapter'
import type { ProxyService } from '../network/proxyService'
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

const WALLETCONNECT_PROJECT_ID = 'de9b0dbe49de16d02f336df6f31d8368'
const SERVICE_STORAGE_KEY = 'arx:walletconnect:service-state:v1'
const MAX_PAIRING_URI_BYTES = 4_096
const MAX_MESSAGE_BYTES = 64 * 1024
const MAX_TYPED_DATA_BYTES = 128 * 1024
const REQUEST_FALLBACK_TTL_SECONDS = 5 * 60
const MAX_REQUEST_TTL_SECONDS = 7 * 24 * 60 * 60
const COMPLETED_REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000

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

const bindingSchema = z
  .object({
    profile: z.enum(['main', 'agent', 'anonymous']),
    profileId: z.string().min(1).max(256),
    account: z.string().regex(/^0x[a-fA-F0-9]{40}$/u)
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

const completedRequestSchema = z
  .object({
    topic: z.string().regex(/^[a-fA-F0-9]{64}$/u),
    requestId: z.number().int().nonnegative().safe(),
    result: z.union([z.string(), z.null()]),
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

interface StoredBinding extends WalletConnectProfileBinding {
  profileId: string
}

interface StoredCompletion {
  topic: string
  requestId: number
  result: string | null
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
  networkId: WalletIntegratedEvmNetworkId
  networkName: string
  method: string
  receivedAt: string
  expiresAt: string
  peer: WalletConnectPeer
  binding: StoredBinding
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
    networkId: WalletIntegratedEvmNetworkId
    networkName: string
  }
}

type InternalRequest =
  | InternalTransactionRequest
  | InternalPersonalRequest
  | InternalTypedRequest
  | InternalSwitchRequest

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

function parseCaipEvmChainId(value: string): {
  chainId: number
  caipChainId: string
  networkId: WalletIntegratedEvmNetworkId
  networkName: string
} {
  const match = /^eip155:([1-9][0-9]*)$/u.exec(value)
  if (!match) throw new Error('Only EVM WalletConnect chains are supported')
  const chainId = Number(match[1])
  const network = getEvmNetworkConfigByChainId(chainId)
  if (!network || !isEvmBroadcastEnabled(network)) {
    throw new Error(`EVM chain ID ${match[1]} is not enabled in ARX`)
  }
  return {
    chainId,
    caipChainId: `eip155:${chainId}`,
    networkId: network.networkId,
    networkName: network.name
  }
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
  caipChainId: string
): ParsedWalletConnectTransaction {
  const chain = parseCaipEvmChainId(caipChainId)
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}

export function parseWalletConnectTypedData(
  params: unknown,
  caipChainId: string
): ParsedTypedData {
  const expectedChain = parseCaipEvmChainId(caipChainId)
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
  if (
    domain.chainId === undefined ||
    domain.chainId === null ||
    BigInt(domain.chainId as string | number | bigint) !==
      BigInt(expectedChain.chainId)
  ) {
    throw new Error(
      'WalletConnect typed-data domain must bind the authorized session chain'
    )
  }
  let digest: string
  try {
    digest = TypedDataEncoder.hash(
      domain as TypedDataDomain,
      encoderTypes,
      message
    )
  } catch (error) {
    throw new Error('WalletConnect typed-data values are invalid', {
      cause: error
    })
  }
  return {
    address,
    domain: domain as TypedDataDomain,
    types: parsedTypes,
    primaryType,
    message,
    presentation: {
      primaryType,
      domain: JSON.stringify(domain, null, 2),
      types: JSON.stringify(parsedTypes, null, 2),
      message: JSON.stringify(message, null, 2),
      payloadHash: digest
    }
  }
}

function parseSwitchChain(params: unknown): ReturnType<typeof parseCaipEvmChainId> {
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
  return parseCaipEvmChainId(`eip155:${numeric}`)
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

export function proposalRequirements(proposal: ProposalTypes.Struct): {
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
      const namespaceChains = namespace.chains ?? (key.includes(':') ? [key] : [])
      chains.push(...namespaceChains)
      methods.push(...namespace.methods)
      events.push(...namespace.events)
    }
  }
  for (const [key, namespace] of Object.entries(proposal.requiredNamespaces)) {
    if (key.split(':')[0] !== 'eip155') {
      unsupportedReason = `Required namespace ${key} is not supported`
      break
    }
    const requiredChains = namespace.chains ?? (key.includes(':') ? [key] : [])
    if (requiredChains.length === 0) {
      unsupportedReason = 'A required EVM namespace did not specify a chain'
      break
    }
    try {
      requiredChains.forEach(parseCaipEvmChainId)
    } catch (error) {
      unsupportedReason = cleanError(error)
      break
    }
    const unsupportedMethod = namespace.methods.find(
      (method) => !SUPPORTED_METHODS.includes(method)
    )
    if (unsupportedMethod) {
      unsupportedReason = `Required method ${unsupportedMethod} is not supported`
      break
    }
    const unsupportedEvent = namespace.events.find(
      (event) => !SUPPORTED_EVENTS.includes(event)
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

export class WalletConnectService {
  readonly #profiles: WalletProfileManager
  readonly #proxyService: ProxyService
  readonly #storage: WalletConnectSecureStorage
  readonly #proposalBindings = new Map<number, StoredBinding>()
  readonly #proposalPeers = new Map<number, WalletConnectPeer>()
  readonly #sessionBindings = new Map<string, StoredBinding>()
  readonly #completedRequests = new Map<string, StoredCompletion>()
  readonly #requests = new Map<number, InternalRequest>()
  readonly #proposalVerify = new Map<number, Verify.Context>()
  readonly #requestVerify = new Map<string, Verify.Context>()
  #walletKit: WalletKitClient | null = null
  #networkBoundary: InstalledWalletConnectNetworkBoundary | null = null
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
        this.#runtime = 'error'
        this.#error = cleanError(error)
        this.#walletKit = null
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
    const proposals = Object.values(
      this.#walletKit.getPendingSessionProposals()
    )
      .map((proposal) => this.#presentProposal(proposal))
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
    const requirements = proposalRequirements(proposal)
    if (requirements.unsupportedReason) throw new Error(requirements.unsupportedReason)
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

    const supportedChains = Object.values(EVM_NETWORKS)
      .filter(isEvmBroadcastEnabled)
      .map((network) => `eip155:${network.chainId}`)
    const accounts = supportedChains.map(
      (chain) => `${chain}:${getAddress(binding.account)}`
    )
    const { buildApprovedNamespaces } = await import('@walletconnect/utils')
    const namespaces = buildApprovedNamespaces({
      proposal,
      supportedNamespaces: {
        eip155: {
          chains: supportedChains,
          methods: [...SUPPORTED_METHODS],
          events: [...SUPPORTED_EVENTS],
          accounts
        }
      }
    })
    const session = await walletKit.approveSession({ id, namespaces })
    this.#sessionBindings.set(session.topic, binding)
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
    const walletKit = await this.#requireWalletKit()
    const request = this.#requests.get(id)
    if (!request) throw new Error('WalletConnect request is unavailable')
    if (request.peer.isScam || request.peer.validation === 'INVALID') {
      throw new Error('Reown Verify rejected this WalletConnect origin')
    }
    await this.#assertBindingReady(request.binding)
    if (Date.parse(request.expiresAt) <= Date.now()) {
      await this.#removeRequest(request)
      throw new Error('WalletConnect request expired')
    }
    const completionKey = requestKey(request.topic, request.id)
    const existing = this.#completedRequests.get(completionKey)
    let result: string | null
    if (existing) {
      result = existing.result
    } else if (request.kind === 'transaction') {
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
      result = (
        await engine.confirmTransaction(request.preview.id, 'walletconnect')
      ).txid
      request.preview = undefined
    } else if (request.kind === 'personal-sign') {
      result = await this.#profiles
        .getEngine(request.binding.profile)
        .signWalletConnectPersonalMessage({
          address: request.personal.address,
          payload: request.personal.payload
        })
    } else if (request.kind === 'typed-data') {
      const chain = parseCaipEvmChainId(request.chainId)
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
    if (request.kind === 'switch-chain') {
      await walletKit.emitSessionEvent({
        topic: request.topic,
        chainId: request.target.chainId,
        event: {
          name: 'chainChanged',
          data: `0x${parseCaipEvmChainId(request.target.chainId).chainId.toString(16)}`
        }
      })
    }
    await this.#removeRequest(request, false)
    return this.getState()
  }

  async rejectRequest(id: number): Promise<WalletConnectState> {
    const walletKit = await this.#requireWalletKit()
    const request = this.#requests.get(id)
    if (!request) throw new Error('WalletConnect request is unavailable')
    await walletKit.respondSessionRequest({
      topic: request.topic,
      response: responseError(request.id, 4001, 'User rejected the request')
    })
    await this.#removeRequest(request)
    return this.getState()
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
    for (const request of this.#requests.values()) {
      if (request.kind === 'transaction' && request.preview) {
        this.#profiles
          .getEngine(request.binding.profile)
          .cancelTransaction(request.preview.id, 'walletconnect')
      }
    }
    this.#requests.clear()
    try {
      await this.#walletKit?.core.relayer.transportClose()
    } catch {
      // Shutdown is best-effort after durable state has already been written.
    }
    this.#walletKit = null
    this.#networkBoundary?.restore()
    this.#networkBoundary = null
    this.#storage.dispose()
  }

  async #initialize(): Promise<void> {
    await this.#loadState()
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
    walletKit.on('session_proposal', (event) => {
      void this.#captureProposal(event).catch((error: unknown) => {
        this.#error = cleanError(error)
      })
    })
    walletKit.on('session_request', (event) => {
      void this.#captureRequest(event).catch((error: unknown) => {
        this.#error = cleanError(error)
      })
    })
    walletKit.on('session_delete', (event) => {
      void this.#removeSession(event.topic).catch(() => undefined)
    })
    walletKit.on('proposal_expire', (event) => {
      this.#proposalBindings.delete(event.id)
      this.#proposalPeers.delete(event.id)
      this.#proposalVerify.delete(event.id)
      void this.#persistState().catch(() => undefined)
    })
    walletKit.on('session_request_expire', (event) => {
      const request = this.#requests.get(event.id)
      if (request) void this.#removeRequest(request).catch(() => undefined)
    })
    walletKit.on('session_authenticate', (event) => {
      void (async () => {
        const { getSdkError } = await import('@walletconnect/utils')
        await walletKit.rejectSessionAuthenticate({
          id: event.id,
          reason: getSdkError('USER_REJECTED')
        })
      })().catch(() => undefined)
    })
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
    if (this.#requests.has(id)) {
      const existing = this.#requests.get(id)
      if (existing?.topic === topic) return
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, -32600, 'Duplicate WalletConnect request ID')
      })
      return
    }
    let chain: ReturnType<typeof parseCaipEvmChainId>
    try {
      chain = parseCaipEvmChainId(event.params.chainId)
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
    if (method === 'eth_accounts' || method === 'eth_requestAccounts') {
      await walletKit.respondSessionRequest({
        topic,
        response: {
          id,
          jsonrpc: '2.0',
          result: [getAddress(binding.account)]
        }
      })
      return
    }
    if (method === 'eth_chainId') {
      await walletKit.respondSessionRequest({
        topic,
        response: {
          id,
          jsonrpc: '2.0',
          result: `0x${chain.chainId.toString(16)}`
        }
      })
      return
    }
    if (!SUPPORTED_METHODS.includes(method)) {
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
      method,
      receivedAt: new Date().toISOString(),
      expiresAt: new Date(expiresAtSeconds * 1_000).toISOString(),
      peer: peerFromMetadata(session.peer.metadata, event.verifyContext),
      binding
    }
    try {
      let request: InternalRequest
      if (method === 'eth_sendTransaction') {
        const transaction = parseWalletConnectTransaction(
          event.params.request.params,
          chain.caipChainId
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
      } else if (method === 'personal_sign') {
        const personal = parsePersonalMessage(event.params.request.params)
        if (getAddress(personal.address) !== getAddress(binding.account)) {
          throw new Error('WalletConnect message signer does not match the bound account')
        }
        request = {
          ...base,
          kind: 'personal-sign',
          personal
        }
      } else if (method.startsWith('eth_signTypedData')) {
        const typed = parseWalletConnectTypedData(
          event.params.request.params,
          chain.caipChainId
        )
        if (getAddress(typed.address) !== getAddress(binding.account)) {
          throw new Error('WalletConnect typed-data signer does not match the bound account')
        }
        request = {
          ...base,
          kind: 'typed-data',
          typed
        }
      } else if (method === 'wallet_switchEthereumChain') {
        const target = parseSwitchChain(event.params.request.params)
        if (!this.#sessionHasChainAccount(session, target.caipChainId, binding)) {
          throw new Error('The requested target chain is not authorized by this session')
        }
        request = {
          ...base,
          kind: 'switch-chain',
          target: {
            chainId: target.caipChainId,
            networkId: target.networkId,
            networkName: target.networkName
          }
        }
      } else {
        throw new Error('WalletConnect method is not supported')
      }
      this.#requests.set(id, request)
      this.#requestVerify.set(requestKey(topic, id), event.verifyContext)
      await this.#refreshRequest(request)
    } catch (error) {
      await walletKit.respondSessionRequest({
        topic,
        response: responseError(id, -32602, cleanError(error))
      })
    }
  }

  async #refreshRequests(): Promise<void> {
    const pendingIds = new Set(
      this.#walletKit?.getPendingSessionRequests().map((request) => request.id) ?? []
    )
    for (const request of [...this.#requests.values()]) {
      if (!pendingIds.has(request.id) || Date.parse(request.expiresAt) <= Date.now()) {
        await this.#removeRequest(request)
        continue
      }
      await this.#refreshRequest(request)
    }
    await this.#retryCompletedResponses()
  }

  async #refreshRequest(request: InternalRequest): Promise<void> {
    if (request.kind !== 'transaction') return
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
      await this.#ensureTransactionPreview(request)
      request.previewError = undefined
    } catch (error) {
      request.previewError = cleanError(error)
    }
  }

  async #ensureTransactionPreview(request: InternalTransactionRequest): Promise<void> {
    if (request.preview && Date.parse(request.preview.expiresAt) > Date.now()) return
    request.preview = await this.#profiles
      .getEngine(request.binding.profile)
      .previewWalletConnectTransaction(request.transaction.request)
  }

  async #presentRequest(
    request: InternalRequest,
    activeProfile: OperationalWalletProfileKind
  ): Promise<WalletConnectPendingRequest> {
    const readiness = await this.#bindingReadiness(request.binding, activeProfile)
    const verifyBlocked =
      request.peer.isScam || request.peer.validation === 'INVALID'
    const previewBlocked =
      request.kind === 'transaction' && (!request.preview || request.previewError)
    const approvalEnabled = readiness.ready && !verifyBlocked && !previewBlocked
    const approvalBlockedReason = !readiness.ready
      ? readiness.reason
      : verifyBlocked
        ? 'Reown Verify rejected this origin'
        : request.kind === 'transaction' && request.previewError
          ? request.previewError
          : request.kind === 'transaction' && !request.preview
            ? 'A fresh ARX transaction preview is unavailable'
            : undefined
    const base = {
      id: request.id,
      topic: request.topic,
      peer: request.peer,
      profile: request.binding.profile,
      profileLabel: profileLabel(request.binding.profile),
      account: getAddress(request.binding.account),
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
    return {
      ...base,
      kind: 'switch-chain',
      target: request.target
    }
  }

  #presentProposal(proposal: ProposalTypes.Struct): WalletConnectProposal | undefined {
    const binding = this.#proposalBindings.get(proposal.id)
    if (!binding) return undefined
    const requirements = proposalRequirements(proposal)
    const peer =
      this.#proposalPeers.get(proposal.id) ??
      proposalPeer(proposal, this.#proposalVerify.get(proposal.id))
    const verificationUnavailable = !this.#proposalPeers.has(proposal.id)
    const unsupportedReason = verificationUnavailable
      ? 'Security verification context is unavailable after restart; reject and pair again'
      : peer.isScam || peer.validation === 'INVALID'
        ? 'Reown Verify rejected this origin'
        : requirements.unsupportedReason
    return {
      id: proposal.id,
      profile: binding.profile,
      profileLabel: profileLabel(binding.profile),
      account: getAddress(binding.account),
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
      account: getAddress(binding.account),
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
      account: getAddress(profile.evmAddress)
    }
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

  #sessionAuthorizes(
    session: SessionTypes.Struct,
    chainId: string,
    method: string
  ): boolean {
    return Object.entries(session.namespaces).some(([key, namespace]) => {
      const chains = namespace.chains ?? namespace.accounts.map(
        (account) => account.split(':').slice(0, 2).join(':')
      )
      return (
        (key === 'eip155' || key === chainId) &&
        chains.includes(chainId) &&
        namespace.methods.includes(method) &&
        namespace.accounts.includes(`${chainId}:${getAddress(this.#sessionBindings.get(session.topic)?.account ?? '0x0000000000000000000000000000000000000000')}`)
      )
    })
  }

  #sessionHasChainAccount(
    session: SessionTypes.Struct,
    chainId: string,
    binding: StoredBinding
  ): boolean {
    const account = `${chainId}:${getAddress(binding.account)}`
    return Object.entries(session.namespaces).some(([key, namespace]) => {
      const chains = namespace.chains ?? namespace.accounts.map(
        (candidate) => candidate.split(':').slice(0, 2).join(':')
      )
      return (
        (key === 'eip155' || key === chainId) &&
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
      const accounts = unique(
        Object.values(session.namespaces)
          .flatMap((namespace) => namespace.accounts)
          .map((account) => account.split(':')[2])
          .filter((account): account is string => Boolean(account && isAddress(account)))
          .map(getAddress)
      )
      let recovered: StoredBinding | undefined
      for (const profile of ['main', 'agent', 'anonymous'] as const) {
        const status = await this.#profiles.getEngine(profile).getStatus()
        if (
          status.profile &&
          accounts.includes(getAddress(status.profile.evmAddress))
        ) {
          recovered = {
            profile,
            profileLabel: profileLabel(profile),
            profileId: status.profile.id,
            account: getAddress(status.profile.evmAddress)
          }
          break
        }
      }
      if (recovered) {
        this.#sessionBindings.set(session.topic, recovered)
        changed = true
      } else {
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
    if (cancel && request.kind === 'transaction' && request.preview) {
      this.#profiles
        .getEngine(request.binding.profile)
        .cancelTransaction(request.preview.id, 'walletconnect')
    }
    this.#requests.delete(request.id)
    this.#requestVerify.delete(requestKey(request.topic, request.id))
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
        profileLabel: profileLabel(binding.profile)
      })
    }
    for (const [topic, binding] of Object.entries(state.sessionBindings)) {
      this.#sessionBindings.set(topic, {
        ...binding,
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
          account: binding.account
        }
      ])
    )
    const sessionBindings = Object.fromEntries(
      [...this.#sessionBindings.entries()].map(([topic, binding]) => [
        topic,
        {
          profile: binding.profile,
          profileId: binding.profileId,
          account: binding.account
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
