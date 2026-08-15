import {
  classicAddressToXAddress,
  isValidClassicAddress,
  isValidXAddress,
  xAddressToClassicAddress
} from 'ripple-address-codec'

import { ChainAdapterError } from '../foundation/errors'
import type { JsonObject } from '../foundation/adapter'
import type { XrpNetworkConfig } from './types'

const UINT32_MAX = 0xffff_ffff

export interface DecodedXrpAddress {
  input: string
  format: 'classic' | 'x-address'
  classicAddress: string
  tag: number | undefined
  test: boolean | undefined
}

export function parseDestinationTag(
  value: unknown,
  label = 'Destination tag'
): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0 && value <= UINT32_MAX) {
      return value
    }
  } else if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed) && parsed <= UINT32_MAX) return parsed
  }
  throw new ChainAdapterError(
    'invalid_request',
    `${label} must be a decimal UInt32 value`
  )
}

export function decodeXrpAddress(
  address: string,
  network?: XrpNetworkConfig
): DecodedXrpAddress {
  const input = address.trim()
  if (input !== address || !input) {
    throw new ChainAdapterError(
      'invalid_address',
      'XRP Ledger addresses must not contain surrounding whitespace'
    )
  }
  if (isValidClassicAddress(input)) {
    return {
      input,
      format: 'classic',
      classicAddress: input,
      tag: undefined,
      test: undefined
    }
  }
  if (!isValidXAddress(input)) {
    throw new ChainAdapterError('invalid_address', 'The XRP Ledger address is invalid')
  }
  let decoded: ReturnType<typeof xAddressToClassicAddress>
  try {
    decoded = xAddressToClassicAddress(input)
  } catch (error) {
    throw new ChainAdapterError('invalid_address', 'The X-address is malformed', {
      cause: error
    })
  }
  if (network && decoded.test !== network.test) {
    throw new ChainAdapterError(
      'chain_mismatch',
      `The X-address belongs to ${decoded.test ? 'a test network' : 'Mainnet'}`
    )
  }
  return {
    input,
    format: 'x-address',
    classicAddress: decoded.classicAddress,
    tag: decoded.tag === false ? undefined : decoded.tag,
    test: decoded.test
  }
}

export function encodeXrpXAddress(
  classicAddress: string,
  tag: number | undefined,
  network: XrpNetworkConfig
): string {
  if (!isValidClassicAddress(classicAddress)) {
    throw new ChainAdapterError(
      'invalid_address',
      'An X-address can only be encoded from a valid classic address'
    )
  }
  return classicAddressToXAddress(classicAddress, tag ?? false, network.test)
}

function readOptionTag(options: JsonObject | undefined): number | undefined {
  return parseDestinationTag(options?.destinationTag)
}

export function resolvePaymentDestination(options: {
  address: string
  memo?: string
  requestOptions?: JsonObject
  network: XrpNetworkConfig
}): {
  classicAddress: string
  destinationTag?: number
  transactionMemo?: string
  format: string
} {
  const decoded = decodeXrpAddress(options.address, options.network)
  const memoTag =
    options.memo === undefined || /^(?:0|[1-9][0-9]*)$/u.test(options.memo)
      ? parseDestinationTag(options.memo)
      : undefined
  const transactionMemo = memoTag === undefined ? options.memo : undefined
  if (transactionMemo !== undefined) {
    const bytes = Buffer.byteLength(transactionMemo, 'utf8')
    if (bytes === 0 || bytes > 250) {
      throw new ChainAdapterError(
        'invalid_request',
        'XRP transaction memos must contain 1 to 250 UTF-8 bytes'
      )
    }
  }
  const optionTag = readOptionTag(options.requestOptions)
  if (memoTag !== undefined && optionTag !== undefined && memoTag !== optionTag) {
    throw new ChainAdapterError(
      'invalid_request',
      'The memo and destinationTag option specify different XRP destination tags'
    )
  }
  const explicitTag = memoTag ?? optionTag
  if (decoded.format === 'x-address') {
    if (decoded.tag === undefined && explicitTag !== undefined) {
      throw new ChainAdapterError(
        'invalid_request',
        'A tagless X-address cannot be combined with a separate destination tag'
      )
    }
    if (
      decoded.tag !== undefined &&
      explicitTag !== undefined &&
      decoded.tag !== explicitTag
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'The X-address destination tag conflicts with the separate tag'
      )
    }
  }
  return {
    classicAddress: decoded.classicAddress,
    destinationTag: decoded.tag ?? explicitTag,
    ...(transactionMemo ? { transactionMemo } : {}),
    format: decoded.format
  }
}
