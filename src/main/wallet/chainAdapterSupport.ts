import type { TLSSocket } from 'node:tls'

import { networks } from 'bitcoinjs-lib'

import type {
  ChainEndpointClass,
  ChainTransport
} from '../chains/foundation/transport'
import type {
  ChainPublicAccount,
  SigningKeyReference
} from '../chains/foundation/adapter'
import type {
  PreparedTransactionPreview
} from '../chains/foundation/preparedTransaction'
import type { NetworkTransport } from '../network/transport'
import {
  BTC_ADDRESS_TYPE_NETWORK_IDS,
  isUtxoProductNetworkId,
  isPrivacyWalletNetworkId,
  isSolanaWalletNetworkId,
  isWalletCoreProductNetworkId,
  isTronWalletNetworkId,
  type BtcAddressType,
  type BtcPublicAccount,
  type WalletNetworkId,
  type WalletPublicProfile,
  type WalletTransactionPreview
} from '../../shared/wallet'
import { deriveBtcAddressFromXpub } from './derivation'

export const EXISTING_CHAIN_IDS = ['bitcoin', 'evm', 'solana'] as const
export type ExistingChainId = (typeof EXISTING_CHAIN_IDS)[number]

export interface ExistingWalletChainAccount extends ChainPublicAccount {
  signingKey?: SigningKeyReference
}

export function existingChainIdForNetwork(
  networkId: WalletNetworkId
): ExistingChainId {
  if (
    isTronWalletNetworkId(networkId) ||
    isWalletCoreProductNetworkId(networkId)
  ) {
    throw new Error(`${networkId} uses the Wallet Core account and signing boundary`)
  }
  if (isUtxoProductNetworkId(networkId)) {
    throw new Error(`${networkId} uses an opaque UTXO account and signing boundary`)
  }
  if (isPrivacyWalletNetworkId(networkId)) {
    throw new Error(`${networkId} uses the native privacy-wallet boundary`)
  }
  if (networkId.startsWith('bitcoin-')) return 'bitcoin'
  if (isSolanaWalletNetworkId(networkId)) return 'solana'
  return 'evm'
}

function bitcoinTypeForNetwork(networkId: WalletNetworkId): BtcAddressType {
  const entry = (Object.entries(BTC_ADDRESS_TYPE_NETWORK_IDS) as Array<
    [BtcAddressType, WalletNetworkId]
  >).find(([, candidate]) => candidate === networkId)
  if (!entry) throw new Error(`${networkId} is not a Bitcoin address format`)
  return entry[0]
}

export function bitcoinChainAccount(
  profileId: string,
  accountIndex: number,
  networkId: WalletNetworkId,
  bitcoin: BtcPublicAccount,
  signingKey?: SigningKeyReference
): ExistingWalletChainAccount {
  const network = networks.bitcoin
  return {
    chainId: 'bitcoin',
    networkId,
    accountId: `${profileId}:${networkId}`,
    signingKey,
    address: deriveBtcAddressFromXpub(
      bitcoin,
      0,
      bitcoin.receiveIndex,
      network
    ),
    derivationPath: `${bitcoin.accountPath}/0/${bitcoin.receiveIndex}`,
    metadata: {
      accountIndex,
      addressType: bitcoin.addressType,
      accountPath: bitcoin.accountPath,
      xpub: bitcoin.xpub,
      receiveIndex: bitcoin.receiveIndex
    }
  }
}

export function walletChainAccount(
  profile: WalletPublicProfile,
  networkId: WalletNetworkId,
  signingKey?: SigningKeyReference
): ExistingWalletChainAccount {
  const chainId = existingChainIdForNetwork(networkId)
  const base = {
    chainId,
    networkId,
    accountId: `${profile.id}:${networkId}`,
    signingKey
  }

  if (chainId === 'bitcoin') {
    const addressType = bitcoinTypeForNetwork(networkId)
    const bitcoin = profile.bitcoin[addressType]
    return bitcoinChainAccount(
      profile.id,
      profile.accountIndex,
      networkId,
      bitcoin,
      signingKey
    )
  }

  if (chainId === 'solana') {
    return {
      ...base,
      address: profile.solanaAddress,
      derivationPath: `m/44'/501'/${profile.accountIndex}'/0'`,
      metadata: { accountIndex: profile.accountIndex }
    }
  }

  return {
    ...base,
    address: profile.evmAddress,
    derivationPath: "m/44'/60'/0'/0/0",
    metadata: { accountIndex: profile.accountIndex }
  }
}

/**
 * Existing chain code accepts the older transport shape. This adapter keeps it
 * behind the branded ChainTransport and never supplies a direct-network
 * fallback.
 */
export function legacyNetworkTransport(
  transport: ChainTransport,
  endpointClass: ChainEndpointClass
): NetworkTransport {
  return {
    fetch: (input, init) => transport.fetch(endpointClass, input, init),
    getEthersUrl: (request, signal) =>
      transport.getEthersUrl(request, signal),
    connectTls: async (host, port) =>
      (await transport.connectTls(endpointClass, host, port)) as TLSSocket
  }
}

export interface PreviewPresentation {
  assetDecimals: number
  feeDecimals: number
  feeSymbol: WalletTransactionPreview['feeSymbol']
}

function assertPreviewPresentation(
  presentation: PreviewPresentation
): void {
  if (
    !Number.isSafeInteger(presentation.assetDecimals) ||
    presentation.assetDecimals < 0 ||
    !Number.isSafeInteger(presentation.feeDecimals) ||
    presentation.feeDecimals < 0 ||
    typeof presentation.feeSymbol !== 'string' ||
    !/^[A-Za-z0-9]{1,24}$/u.test(presentation.feeSymbol)
  ) {
    throw new Error('Prepared transaction presentation metadata is invalid')
  }
}

export function toWalletTransactionPreview(
  preview: PreparedTransactionPreview,
  presentation: PreviewPresentation
): WalletTransactionPreview {
  assertPreviewPresentation(presentation)
  const format = (amount: string, decimals: number): string => {
    const value = amount.padStart(decimals + 1, '0')
    if (decimals === 0) return value
    const whole = value.slice(0, -decimals)
    const fraction = value.slice(-decimals).replace(/0+$/u, '')
    return fraction ? `${whole}.${fraction}` : whole
  }
  return {
    id: preview.id,
    operation: preview.operation,
    assetId: preview.intent.assetId as WalletTransactionPreview['assetId'],
    networkId: preview.networkId as WalletNetworkId,
    from: preview.intent.from,
    to: preview.intent.to,
    amount: format(preview.intent.amountAtomic, presentation.assetDecimals),
    feeAmount: format(
      preview.intent.fee?.amountAtomic ?? '0',
      presentation.feeDecimals
    ),
    feeSymbol: presentation.feeSymbol,
    expiresAt: preview.expiresAt,
    warnings: [...preview.intent.warnings],
    ...(preview.intent.memo !== undefined ? { memo: preview.intent.memo } : {})
  }
}
