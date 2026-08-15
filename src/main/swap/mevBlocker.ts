import {
  FetchRequest,
  getAddress,
  JsonRpcProvider,
  Transaction
} from 'ethers'

import type { NetworkTransport } from '../network/transport'
import { bindEthersTransport } from '../network/transport'
import { assertEvmRpcChainId } from '../wallet/evmRpc'

export const MEV_BLOCKER_FULL_PRIVACY_ENDPOINT =
  'https://rpc.mevblocker.io/fullprivacy'

const ETHEREUM_NETWORK = Object.freeze({
  chainId: 1,
  name: 'Ethereum MEV Blocker full-privacy relay',
  rpcUrls: [MEV_BLOCKER_FULL_PRIVACY_ENDPOINT]
})
const PRIVATE_RPC_TIMEOUT_MS = 20_000

function rpcQuantity(value: unknown, field: string): bigint {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new Error(`MEV Blocker returned an invalid ${field}`)
  }
  try {
    return BigInt(value)
  } catch {
    throw new Error(`MEV Blocker returned an invalid ${field}`)
  }
}

/**
 * MEV Blocker's transaction lookup deliberately zeroes signature fields, so
 * recovery authenticates every intent field that remains independently
 * observable instead of treating any truthy lookup result as acceptance.
 */
export function assertProtectedTransactionLookupMatches(
  signed: Transaction,
  value: unknown
): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('MEV Blocker returned an invalid transaction lookup')
  }
  const transaction = value as Readonly<Record<string, unknown>>
  const hash = transaction.hash
  const from = transaction.from
  const to = transaction.to
  const input = transaction.input
  if (
    !signed.hash ||
    typeof hash !== 'string' ||
    hash.toLowerCase() !== signed.hash.toLowerCase() ||
    typeof from !== 'string' ||
    getAddress(from).toLowerCase() !== signed.from?.toLowerCase() ||
    rpcQuantity(transaction.chainId, 'transaction chain ID') !== signed.chainId ||
    rpcQuantity(transaction.nonce, 'transaction nonce') !== BigInt(signed.nonce) ||
    rpcQuantity(transaction.value, 'transaction value') !== signed.value ||
    typeof input !== 'string' ||
    input.toLowerCase() !== signed.data.toLowerCase() ||
    (signed.to === null
      ? to !== null
      : typeof to !== 'string' ||
        getAddress(to).toLowerCase() !== signed.to.toLowerCase())
  ) {
    throw new Error('MEV Blocker transaction lookup does not match the signed bytes')
  }
}

export async function getProtectedTransaction(
  provider: JsonRpcProvider,
  signed: Transaction
): Promise<boolean> {
  if (!signed.hash) throw new Error('Protected transaction hash is missing')
  const known = await provider.send('eth_getTransactionByHash', [signed.hash])
  if (known === null) return false
  assertProtectedTransactionLookupMatches(signed, known)
  return true
}

export async function cancelProtectedTransaction(
  provider: JsonRpcProvider,
  transactionHash: string
): Promise<void> {
  if (!/^0x[a-fA-F0-9]{64}$/u.test(transactionHash)) {
    throw new Error('Protected cancellation hash is invalid')
  }
  const cancelled = await provider.send('eth_cancelTransaction', [
    transactionHash
  ])
  if (cancelled !== true) {
    throw new Error('MEV Blocker did not acknowledge protected cancellation')
  }
}

export function createMevBlockerProvider(
  transport: NetworkTransport
): JsonRpcProvider {
  const request = new FetchRequest(MEV_BLOCKER_FULL_PRIVACY_ENDPOINT)
  request.timeout = PRIVATE_RPC_TIMEOUT_MS
  request.getUrlFunc = bindEthersTransport(transport)
  return new JsonRpcProvider(request, ETHEREUM_NETWORK.chainId, {
    staticNetwork: true
  })
}

export async function withMevBlockerProvider<T>(
  transport: NetworkTransport,
  operation: (provider: JsonRpcProvider) => Promise<T>
): Promise<T> {
  const provider = createMevBlockerProvider(transport)
  try {
    const reportedChainId = await provider.send('eth_chainId', [])
    assertEvmRpcChainId(ETHEREUM_NETWORK, reportedChainId)
    return await operation(provider)
  } finally {
    provider.destroy()
  }
}

export async function getProtectedPendingNonce(
  provider: JsonRpcProvider,
  owner: string
): Promise<number> {
  const result = await provider.send('eth_getTransactionCount', [
    getAddress(owner),
    'pending'
  ])
  const nonce = Number(BigInt(result as string))
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error('MEV Blocker returned an invalid pending nonce')
  }
  return nonce
}

export async function submitProtectedRawTransaction(
  provider: JsonRpcProvider,
  rawTransaction: string
): Promise<string> {
  const signed = Transaction.from(rawTransaction)
  if (!signed.hash || signed.chainId !== 1n) {
    throw new Error('Only a signed Ethereum transaction can use MEV Blocker')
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
      throw new Error('MEV Blocker returned the wrong transaction hash')
    }
  } catch (error) {
    // A transport can fail after the relay accepted the bytes. Reconcile only
    // against the same private endpoint; never leak the signed transaction to
    // a public RPC as an implicit fallback.
    const known = await getProtectedTransaction(provider, signed).catch(
      (lookupError) => {
        if (lookupError instanceof Error) throw lookupError
        return false
      }
    )
    if (!known) throw error
  }
  return signed.hash
}
