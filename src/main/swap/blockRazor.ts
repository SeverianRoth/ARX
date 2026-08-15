import {
  FetchRequest,
  getAddress,
  JsonRpcProvider,
  Transaction
} from 'ethers'

import type { NetworkTransport } from '../network/transport'
import { bindEthersTransport } from '../network/transport'
import { assertEvmRpcChainId } from '../wallet/evmRpc'

export const BLOCKRAZOR_FULL_PRIVACY_ENDPOINT =
  'https://bsc.blockrazor.xyz/fullprivacy'

const BLOCKRAZOR_NETWORK = Object.freeze({
  chainId: 56,
  name: 'BNB Smart Chain BlockRazor full-privacy relay',
  rpcUrls: [BLOCKRAZOR_FULL_PRIVACY_ENDPOINT]
})
const PRIVATE_RPC_TIMEOUT_MS = 20_000
const BSC_TRANSACTION_HASH = /^0x[a-fA-F0-9]{64}$/u

export type BlockRazorProcessStatus =
  | 'included'
  | 'expired'
  | 'pending'
  | 'failed'

export interface BlockRazorProcessResult {
  readonly status: BlockRazorProcessStatus
  readonly message: string
}

export function parseBlockRazorProcessResult(
  value: unknown
): BlockRazorProcessResult {
  let decoded: unknown = value
  if (typeof decoded === 'string') {
    try {
      decoded = JSON.parse(decoded)
    } catch {
      throw new Error('BlockRazor returned malformed transaction status JSON')
    }
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new Error('BlockRazor returned an invalid transaction status')
  }
  const record = decoded as Readonly<Record<string, unknown>>
  if (
    !['included', 'expired', 'pending', 'failed'].includes(
      String(record.status)
    ) ||
    typeof record.msg !== 'string' ||
    record.msg.length === 0 ||
    record.msg.length > 500
  ) {
    throw new Error('BlockRazor returned an invalid transaction status')
  }
  return {
    status: record.status as BlockRazorProcessStatus,
    message: record.msg
  }
}

export function createBlockRazorProvider(
  transport: NetworkTransport
): JsonRpcProvider {
  const request = new FetchRequest(BLOCKRAZOR_FULL_PRIVACY_ENDPOINT)
  request.timeout = PRIVATE_RPC_TIMEOUT_MS
  request.getUrlFunc = bindEthersTransport(transport)
  return new JsonRpcProvider(request, BLOCKRAZOR_NETWORK.chainId, {
    staticNetwork: true
  })
}

export async function withBlockRazorProvider<T>(
  transport: NetworkTransport,
  operation: (provider: JsonRpcProvider) => Promise<T>
): Promise<T> {
  const provider = createBlockRazorProvider(transport)
  try {
    const reportedChainId = await provider.send('eth_chainId', [])
    assertEvmRpcChainId(BLOCKRAZOR_NETWORK, reportedChainId)
    return await operation(provider)
  } finally {
    provider.destroy()
  }
}

export async function getBlockRazorPendingNonce(
  provider: JsonRpcProvider,
  owner: string
): Promise<number> {
  const result = await provider.send('eth_getTransactionCount', [
    getAddress(owner),
    'pending'
  ])
  const nonce = Number(BigInt(result as string))
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error('BlockRazor returned an invalid pending nonce')
  }
  return nonce
}

export async function getBlockRazorProcessStatus(
  provider: JsonRpcProvider,
  transactionHash: string
): Promise<BlockRazorProcessResult> {
  if (!BSC_TRANSACTION_HASH.test(transactionHash)) {
    throw new Error('BlockRazor transaction status requires a BSC transaction hash')
  }
  return parseBlockRazorProcessResult(
    await provider.send('scutum_queryTxProcessStatus', [
      transactionHash.toLowerCase()
    ])
  )
}

export async function isBlockRazorTransactionKnown(
  provider: JsonRpcProvider,
  signed: Transaction
): Promise<boolean> {
  if (!signed.hash || signed.chainId !== 56n || !signed.serialized) {
    throw new Error('BlockRazor recovery received an invalid signed transaction')
  }
  const result = await getBlockRazorProcessStatus(provider, signed.hash)
  return result.status === 'included' || result.status === 'pending'
}

export async function submitBlockRazorRawTransaction(
  provider: JsonRpcProvider,
  rawTransaction: string
): Promise<string> {
  const signed = Transaction.from(rawTransaction)
  if (!signed.hash || signed.chainId !== 56n) {
    throw new Error('Only a signed BNB Smart Chain transaction can use BlockRazor')
  }
  const expectedHash = signed.hash.toLowerCase()
  try {
    const returned = await provider.send('eth_sendRawTransaction', [
      rawTransaction
    ])
    if (
      typeof returned !== 'string' ||
      returned.toLowerCase() !== expectedHash
    ) {
      throw new Error('BlockRazor returned the wrong transaction hash')
    }
  } catch (error) {
    // A timeout can occur after the relay accepted the bytes. Reconcile only
    // with BlockRazor's raw-transaction status method; never leak the bytes to
    // an ordinary BSC RPC and never use an application-side public fallback.
    const status = await getBlockRazorProcessStatus(
      provider,
      expectedHash
    ).catch(() => undefined)
    if (status?.status !== 'included' && status?.status !== 'pending') {
      throw error
    }
  }
  return signed.hash
}

export const BLOCKRAZOR_PROTECTION_DISCLOSURE = Object.freeze({
  endpoint: BLOCKRAZOR_FULL_PRIVACY_ENDPOINT,
  relayCanObserveSignedTransaction: true,
  applicationPublicFallback: false,
  relayFallbackPolicyDocumented: false,
  revertProtection: true,
  refundProtection: false
})
