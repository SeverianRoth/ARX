import type { StellarPublicAccount } from '../../src/main/chains/stellar/types'

/** Public, never-funded deterministic vectors from Wallet Core tests. */
export const STELLAR_VECTOR_SEED_HEX =
  '59a313f46ef1c23a9e4f71cea10fc0c56a2a6bb8a4b9ea3d5348823e5a478722'
export const STELLAR_VECTOR_SOURCE =
  'GAE2SZV4VLGBAPRYRFV2VY7YYLYGYIP5I7OU7BSP6DJT7GAZ35OKFDYI'
export const STELLAR_VECTOR_DESTINATION =
  'GDCYBNRRPIHLHG7X7TKPUPAZ7WVUXCN3VO7WCCK64RIFV5XM5V5K4A52'
export const STELLAR_VECTOR_ISSUER =
  'GA6HCMBLTZS5VYYBCATRBRZ3BZJMAFUDKYYF6AH6MVCMGWMRDNSWJPIH'

export const STELLAR_TEST_NOW_MS = Date.parse('2026-07-30T12:00:05.000Z')
export const STELLAR_TEST_LEDGER_CLOSE = '2026-07-30T12:00:00Z'

export function stellarTestPublicAccount(
  networkId = 'stellar-mainnet',
  address = STELLAR_VECTOR_SOURCE
): StellarPublicAccount {
  return {
    chainId: 'stellar',
    networkId,
    accountId: `stellar:${networkId}:${address}`,
    address,
    derivationPath: "m/44'/148'/0'",
    publicKey: '',
    signingKey: { id: 'test:stellar:0', kind: 'vault-profile' }
  }
}

export function horizonAccountFixture(input: {
  address?: string
  sequence?: string
  nativeBalance?: string
  subentries?: number
  numSponsoring?: number
  numSponsored?: number
  data?: Readonly<Record<string, string>>
  issuedBalances?: readonly Record<string, unknown>[]
} = {}): Record<string, unknown> {
  const address = input.address ?? STELLAR_VECTOR_SOURCE
  return {
    id: address,
    account_id: address,
    sequence: input.sequence ?? '100',
    sequence_ledger: 123455,
    sequence_time: '1785412795',
    subentry_count: input.subentries ?? 0,
    num_sponsoring: input.numSponsoring ?? 0,
    num_sponsored: input.numSponsored ?? 0,
    last_modified_ledger: 123455,
    data: input.data ?? {},
    balances: [
      {
        asset_type: 'native',
        balance: input.nativeBalance ?? '10.0000000',
        buying_liabilities: '0.0000000',
        selling_liabilities: '0.0000000'
      },
      ...(input.issuedBalances ?? [])
    ]
  }
}

export function horizonFeeStatsFixture(
  baseFee = '100'
): Record<string, unknown> {
  return {
    last_ledger: '123456',
    last_ledger_base_fee: baseFee,
    ledger_capacity_usage: '0.10',
    fee_charged: {
      min: baseFee,
      mode: baseFee,
      p50: baseFee,
      p90: baseFee,
      p95: baseFee,
      p99: baseFee
    },
    max_fee: {
      min: baseFee,
      mode: baseFee,
      p50: baseFee,
      p90: baseFee,
      p95: baseFee,
      p99: baseFee
    }
  }
}

export function horizonLedgerCollectionFixture(input: {
  sequence?: number
  baseFee?: string
  baseReserve?: string
  closedAt?: string
} = {}): Record<string, unknown> {
  return {
    _embedded: {
      records: [
        {
          id: 'ledger-id',
          hash: '1'.repeat(64),
          sequence: input.sequence ?? 123456,
          closed_at: input.closedAt ?? STELLAR_TEST_LEDGER_CLOSE,
          base_fee_in_stroops: input.baseFee ?? '100',
          base_reserve_in_stroops: input.baseReserve ?? '5000000',
          protocol_version: 23
        }
      ]
    }
  }
}

export function jsonBody(value: unknown): string {
  return JSON.stringify(value)
}
