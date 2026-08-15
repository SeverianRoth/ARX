import { Address } from '@ton/core'

import { ChainAdapterError } from '../foundation/errors'

import { TON_MAINNET_ID } from './constants'
import type { TonAddressInfo, TonNetworkConfig, TonNetworkId } from './types'

function parseAddressSource(source: string): {
  address: Address
  bounceable: boolean | null
  testOnly: boolean | null
  networkTagged: boolean
} {
  const value = source.trim()
  if (!value || value.length > 128) {
    throw new ChainAdapterError('invalid_address', 'The TON address is invalid')
  }
  try {
    if (Address.isRaw(value)) {
      return {
        address: Address.parseRaw(value),
        bounceable: null,
        testOnly: null,
        networkTagged: false
      }
    }
    const parsed = Address.parseFriendly(value)
    return {
      address: parsed.address,
      bounceable: parsed.isBounceable,
      testOnly: parsed.isTestOnly,
      networkTagged: true
    }
  } catch (error) {
    throw new ChainAdapterError('invalid_address', 'The TON address is invalid', {
      cause: error
    })
  }
}

function assertSupportedWorkchain(address: Address): void {
  if (address.workChain !== 0 && address.workChain !== -1) {
    throw new ChainAdapterError(
      'invalid_address',
      'Only TON basechain and masterchain addresses are supported'
    )
  }
}

export function parseTonAddress(
  source: string,
  network: TonNetworkConfig
): TonAddressInfo {
  const parsed = parseAddressSource(source)
  assertSupportedWorkchain(parsed.address)
  if (parsed.testOnly !== null && parsed.testOnly !== network.testOnly) {
    throw new ChainAdapterError(
      'chain_mismatch',
      `The TON address is tagged for ${parsed.testOnly ? 'testnet' : 'mainnet'}`,
      { chainId: 'ton', networkId: network.id }
    )
  }
  return {
    raw: parsed.address.toRawString(),
    friendly: parsed.address.toString({
      bounceable: parsed.bounceable ?? false,
      testOnly: network.testOnly,
      urlSafe: true
    }),
    bounceableFriendly: parsed.address.toString({
      bounceable: true,
      testOnly: network.testOnly,
      urlSafe: true
    }),
    nonBounceableFriendly: parsed.address.toString({
      bounceable: false,
      testOnly: network.testOnly,
      urlSafe: true
    }),
    bounceable: parsed.bounceable,
    testOnly: parsed.testOnly,
    networkTagged: parsed.networkTagged
  }
}

export function addressFromRaw(raw: string): Address {
  try {
    const address = Address.parseRaw(raw)
    assertSupportedWorkchain(address)
    return address
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError('invalid_address', 'The TON raw address is invalid', {
      cause: error
    })
  }
}

export function tonNetworkIsSupported(value: string): value is TonNetworkId {
  return value === TON_MAINNET_ID
}
