import { ChainAdapterError } from '../foundation/errors'
import { stellarDecimalToAtomic } from './amount'

export interface StellarReserveAccount {
  readonly subentry_count: number
  readonly num_sponsoring?: number
  readonly num_sponsored?: number
  readonly balances: readonly {
    readonly asset_type: string
    readonly balance: string
    readonly selling_liabilities?: string
  }[]
}

export interface StellarReserveSummary {
  readonly reserveUnits: bigint
  readonly minimumBalanceAtomic: bigint
  readonly nativeBalanceAtomic: bigint
  readonly nativeSellingLiabilitiesAtomic: bigint
  readonly spendableNativeAtomic: bigint
}

function safeCount(value: number | undefined, label: string): bigint {
  const normalized = value ?? 0
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new ChainAdapterError(
      'verification_failed',
      `Horizon returned an invalid ${label}`
    )
  }
  return BigInt(normalized)
}

export function calculateStellarReserve(
  account: StellarReserveAccount,
  baseReserveAtomic: bigint
): StellarReserveSummary {
  if (baseReserveAtomic <= 0n) {
    throw new ChainAdapterError(
      'verification_failed',
      'The ledger base reserve is invalid'
    )
  }
  const reserveUnits =
    2n +
    safeCount(account.subentry_count, 'subentry count') +
    safeCount(account.num_sponsoring, 'sponsoring count') -
    safeCount(account.num_sponsored, 'sponsored count')
  if (reserveUnits < 0n) {
    throw new ChainAdapterError(
      'verification_failed',
      'Horizon returned an impossible sponsored reserve state'
    )
  }
  const native = account.balances.find((balance) => balance.asset_type === 'native')
  if (!native) {
    throw new ChainAdapterError(
      'verification_failed',
      'An existing Stellar account has no native balance entry'
    )
  }
  const nativeBalanceAtomic = stellarDecimalToAtomic(native.balance, 'XLM balance')
  const nativeSellingLiabilitiesAtomic = stellarDecimalToAtomic(
    native.selling_liabilities ?? '0',
    'XLM selling liabilities'
  )
  const minimumBalanceAtomic =
    reserveUnits * baseReserveAtomic + nativeSellingLiabilitiesAtomic
  const spendableNativeAtomic =
    nativeBalanceAtomic > minimumBalanceAtomic
      ? nativeBalanceAtomic - minimumBalanceAtomic
      : 0n
  return {
    reserveUnits,
    minimumBalanceAtomic,
    nativeBalanceAtomic,
    nativeSellingLiabilitiesAtomic,
    spendableNativeAtomic
  }
}
