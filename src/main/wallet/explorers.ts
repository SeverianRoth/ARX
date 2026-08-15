import bs58 from 'bs58'

import type { WalletNetworkId } from '../../shared/wallet'
import { getEvmNetworkConfig } from './evmNetworks'

const HEX_TRANSACTION_ID = /^(?:0x)?[a-fA-F0-9]{64}$/u

function hexadecimalTransactionId(txid: string, prefix: boolean): string {
  const trimmed = txid.trim()
  if (!HEX_TRANSACTION_ID.test(trimmed)) {
    throw new Error('Transaction ID is not valid for this network')
  }
  const unprefixed = trimmed.replace(/^0x/iu, '').toLowerCase()
  return prefix ? `0x${unprefixed}` : unprefixed
}

function solanaSignature(txid: string): string {
  const trimmed = txid.trim()
  let decoded: Uint8Array
  try {
    decoded = bs58.decode(trimmed)
  } catch {
    throw new Error('Transaction signature is not valid for Solana')
  }
  if (decoded.byteLength !== 64 || bs58.encode(decoded) !== trimmed) {
    throw new Error('Transaction signature is not valid for Solana')
  }
  return trimmed
}

function base58Digest(txid: string, network: string): string {
  const trimmed = txid.trim()
  let decoded: Uint8Array
  try {
    decoded = bs58.decode(trimmed)
  } catch {
    throw new Error(`Transaction ID is not valid for ${network}`)
  }
  if (decoded.byteLength !== 32 || bs58.encode(decoded) !== trimmed) {
    throw new Error(`Transaction ID is not valid for ${network}`)
  }
  return trimmed
}

function tonTransactionHash(txid: string): string {
  const trimmed = txid.trim()
  if (/^[a-fA-F0-9]{64}$/u.test(trimmed)) return trimmed.toLowerCase()
  const unpadded = trimmed.replace(/=+$/u, '')
  if (!/^[A-Za-z0-9+/_-]{43}$/u.test(unpadded)) {
    throw new Error('Transaction ID is not valid for TON')
  }
  const standard = unpadded.replaceAll('-', '+').replaceAll('_', '/')
  const bytes = Buffer.from(`${standard}=`, 'base64')
  if (
    bytes.byteLength !== 32 ||
    bytes.toString('base64').replace(/=+$/u, '') !== standard
  ) {
    throw new Error('Transaction ID is not valid for TON')
  }
  return bytes.toString('base64url')
}

/**
 * The main process is the sole authority for external transaction links.
 * Renderer-provided URLs are never opened.
 */
export function getTransactionExplorerUrl(
  networkId: WalletNetworkId,
  txid: string
): string {
  if (
    networkId === 'bitcoin-taproot' ||
    networkId === 'bitcoin-native-segwit' ||
    networkId === 'bitcoin-nested-segwit' ||
    networkId === 'bitcoin-legacy'
  ) {
    return `https://mempool.space/tx/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'dogecoin-mainnet') {
    return `https://blockchair.com/dogecoin/transaction/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'litecoin-mainnet') {
    return `https://litecoinspace.org/tx/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'bitcoin-cash-mainnet') {
    return `https://blockexplorer.one/bitcoin-cash/mainnet/tx/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'monero-mainnet') {
    return `https://xmrchain.net/tx/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'zcash-mainnet') {
    return `https://mainnet.zcashexplorer.app/transactions/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'solana') {
    return `https://solscan.io/tx/${solanaSignature(txid)}`
  }

  if (networkId === 'tron-mainnet') {
    return `https://tronscan.org/#/transaction/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'ton-mainnet') {
    return `https://tonviewer.com/transaction/${encodeURIComponent(tonTransactionHash(txid))}`
  }

  if (networkId === 'xrp-mainnet') {
    return `https://livenet.xrpl.org/transactions/${hexadecimalTransactionId(txid, false).toUpperCase()}`
  }

  if (networkId === 'sui-mainnet') {
    return `https://suiscan.xyz/mainnet/tx/${base58Digest(txid, 'Sui')}`
  }

  if (networkId === 'stellar-mainnet') {
    return `https://stellar.expert/explorer/public/tx/${hexadecimalTransactionId(txid, false)}`
  }

  if (networkId === 'aptos-mainnet') {
    return `https://explorer.aptoslabs.com/txn/${hexadecimalTransactionId(txid, true)}?network=mainnet`
  }

  if (networkId === 'thorchain-mainnet') {
    return `https://runescan.io/tx/${hexadecimalTransactionId(txid, false).toUpperCase()}`
  }

  if (networkId === 'mayachain-mainnet') {
    return `https://www.explorer.mayachain.info/tx/${hexadecimalTransactionId(txid, false).toUpperCase()}`
  }

  const evmNetwork = getEvmNetworkConfig(networkId)
  if (evmNetwork) {
    return `${evmNetwork.explorerUrl}/tx/${hexadecimalTransactionId(txid, true)}`
  }

  throw new Error('No trusted transaction explorer is configured for this network')
}
