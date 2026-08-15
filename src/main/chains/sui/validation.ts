import {
  isValidStructTag,
  isValidSuiAddress,
  normalizeStructTag,
  normalizeSuiAddress
} from '@mysten/sui/utils'
import type { SuiClientTypes } from '@mysten/sui/client'

import { ChainAdapterError } from '../foundation/errors'
import {
  SUI_COIN_TYPE,
  SUI_DECIMALS,
  SUI_SYMBOL,
  isSuiNetworkId,
  type SuiNetworkId
} from './constants'

const U64_MAX = (1n << 64n) - 1n
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u
const MVR_NAME_SYNTAX = /(?:\/|@|\.sui)/u

export function requireSuiNetwork(networkId: string): SuiNetworkId {
  if (!isSuiNetworkId(networkId)) {
    throw new ChainAdapterError('chain_mismatch', 'Unsupported Sui network', {
      chainId: 'sui',
      networkId
    })
  }
  return networkId
}

export function normalizeAccountAddress(address: string): string {
  if (typeof address !== 'string' || !isValidSuiAddress(address)) {
    throw new ChainAdapterError('invalid_address', 'The Sui address is invalid', {
      chainId: 'sui'
    })
  }
  return normalizeSuiAddress(address)
}

export function tryNormalizeAccountAddress(address: string): string | undefined {
  try {
    return normalizeAccountAddress(address)
  } catch {
    return undefined
  }
}

export function normalizeCoinType(coinType: string): string {
  if (
    typeof coinType !== 'string' ||
    coinType.length === 0 ||
    coinType.length > 512 ||
    MVR_NAME_SYNTAX.test(coinType) ||
    !isValidStructTag(coinType)
  ) {
    throw new ChainAdapterError('invalid_request', 'The Sui coin type is invalid')
  }
  let normalized: string
  try {
    normalized = normalizeStructTag(coinType)
  } catch (error) {
    throw new ChainAdapterError('invalid_request', 'The Sui coin type is invalid', {
      cause: error
    })
  }
  if (normalized.split('::').length < 3) {
    throw new ChainAdapterError('invalid_request', 'The Sui coin type is invalid')
  }
  return normalized
}

export function isSuiCoinType(coinType: string): boolean {
  return normalizeCoinType(coinType) === SUI_COIN_TYPE
}

export function parseAtomicAmount(
  value: string,
  options: { allowZero?: boolean; label?: string } = {}
): bigint {
  const label = options.label ?? 'Amount'
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} must be a base-unit integer`
    )
  }
  const amount = BigInt(value)
  if ((!options.allowZero && amount === 0n) || amount > U64_MAX) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} is outside the Sui u64 range`
    )
  }
  return amount
}

export function assertSafeIndex(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0x7fff_ffff) {
    throw new ChainAdapterError(
      'invalid_request',
      `${label} must be an unhardened 31-bit index`
    )
  }
}

function assertDisplayText(value: string, label: string, maximum: number): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maximum ||
    value !== value.trim() ||
    CONTROL_OR_BIDI.test(value)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `The Sui node returned unsafe ${label} metadata`
    )
  }
}

export interface ValidatedSuiMetadata {
  symbol: string
  name: string
  decimals: number
  description: string
  iconUrl?: string
  metadataObjectId?: string
}

export function validateCoinMetadata(
  coinType: string,
  metadata: SuiClientTypes.CoinMetadata | null
): ValidatedSuiMetadata {
  const normalizedCoinType = normalizeCoinType(coinType)
  if (normalizedCoinType === SUI_COIN_TYPE) {
    if (
      metadata &&
      (metadata.decimals !== SUI_DECIMALS || metadata.symbol !== SUI_SYMBOL)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node returned conflicting native coin metadata'
      )
    }
    return {
      symbol: SUI_SYMBOL,
      name: 'Sui',
      decimals: SUI_DECIMALS,
      description: metadata?.description ?? 'Sui native coin',
      iconUrl: metadata?.iconUrl ?? undefined,
      metadataObjectId: metadata?.id ?? undefined
    }
  }
  if (!metadata) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node did not return metadata for this coin type'
    )
  }
  if (
    !Number.isInteger(metadata.decimals) ||
    metadata.decimals < 0 ||
    metadata.decimals > 255
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned invalid coin decimals'
    )
  }
  assertDisplayText(metadata.symbol, 'symbol', 32)
  assertDisplayText(metadata.name, 'name', 128)
  if (
    typeof metadata.description !== 'string' ||
    metadata.description.length > 1_024 ||
    CONTROL_OR_BIDI.test(metadata.description)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned unsafe description metadata'
    )
  }
  let iconUrl: string | undefined
  if (metadata.iconUrl) {
    let parsed: URL
    try {
      parsed = new URL(metadata.iconUrl)
    } catch (error) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node returned an invalid metadata icon URL',
        { cause: error }
      )
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node returned an unsafe metadata icon URL'
      )
    }
    iconUrl = parsed.toString()
  }
  const metadataObjectId = metadata.id
    ? normalizeAccountAddress(metadata.id)
    : undefined
  return {
    symbol: metadata.symbol,
    name: metadata.name,
    decimals: metadata.decimals,
    description: metadata.description,
    iconUrl,
    metadataObjectId
  }
}

export function requireAccountNetwork(
  networkId: SuiNetworkId,
  account: { chainId: string; networkId: string; address: string }
): string {
  if (account.chainId !== 'sui' || account.networkId !== networkId) {
    throw new ChainAdapterError(
      'chain_mismatch',
      'The account belongs to a different chain or network',
      { chainId: 'sui', networkId }
    )
  }
  return normalizeAccountAddress(account.address)
}
