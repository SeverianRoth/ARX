import { Networks } from '@stellar/stellar-sdk/base'

import { ChainAdapterError } from '../foundation/errors'
import {
  STELLAR_CHAIN_ID,
  STELLAR_MAINNET_ID
} from './ids'

export {
  STELLAR_CHAIN_ID,
  STELLAR_MAINNET_ID
} from './ids'
export const STELLAR_NATIVE_ASSET_ID = 'stellar:native'
export const STELLAR_DECIMALS = 7
export const STELLAR_COIN_TYPE = 148

export interface StellarNetworkConfig {
  readonly id: typeof STELLAR_MAINNET_ID
  readonly displayName: string
  readonly networkPassphrase: string
  readonly horizonUrl: string
  /** Optional Stellar RPC endpoint. It is never used outside ChainTransport. */
  readonly rpcUrl?: string
  readonly trustedUsdcIssuer: string
}

/**
 * Circle/SDF-published classic-asset issuers. Asset codes are not identities on
 * Stellar, so callers must match both code and issuer before displaying USDC as
 * trusted.
 */
export const STELLAR_NETWORKS: Readonly<
  Record<StellarNetworkConfig['id'], StellarNetworkConfig>
> = Object.freeze({
  [STELLAR_MAINNET_ID]: Object.freeze({
    id: STELLAR_MAINNET_ID,
    displayName: 'Stellar Public Network',
    networkPassphrase: Networks.PUBLIC,
    horizonUrl: 'https://horizon.stellar.org',
    trustedUsdcIssuer:
      'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
  })
})

export function getStellarNetwork(networkId: string): StellarNetworkConfig {
  const network = (STELLAR_NETWORKS as Readonly<Record<string, StellarNetworkConfig>>)[
    networkId
  ]
  if (!network) {
    throw new ChainAdapterError('chain_mismatch', 'Unsupported Stellar network', {
      chainId: STELLAR_CHAIN_ID,
      networkId
    })
  }
  return network
}

export function stellarDerivationPath(accountIndex: number): string {
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > 0x7fff_ffff
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Stellar account index must be a non-negative hardened child index',
      { chainId: STELLAR_CHAIN_ID, operation: 'derivePublicAccount' }
    )
  }
  return `m/44'/148'/${accountIndex}'`
}
