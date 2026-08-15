import { isDeepStrictEqual } from 'node:util'

import { ChainAdapterError } from '../errors'

export interface WalletCoreDifferentialCase<TOutput> {
  name: string
  expected: TOutput
  runWalletCore: () => Promise<TOutput> | TOutput
  runArx: () => Promise<TOutput> | TOutput
}

export interface WalletCoreDifferentialResult {
  name: string
  walletCoreDeterministic: true
  arxDeterministic: true
  outputsMatch: true
  matchedExpected: true
}

/**
 * Compares a pinned Wallet Core host with ARX-owned behavior and an independent
 * expected vector. Values are never included in thrown messages or results.
 */
export async function verifyWalletCoreDifferentialCases<TOutput>(options: {
  cases: readonly WalletCoreDifferentialCase<TOutput>[]
  equals?: (left: TOutput, right: TOutput) => boolean
}): Promise<readonly WalletCoreDifferentialResult[]> {
  const equals = options.equals ?? isDeepStrictEqual
  const names = new Set<string>()
  const results: WalletCoreDifferentialResult[] = []

  for (const item of options.cases) {
    if (!item.name.trim() || names.has(item.name)) {
      throw new ChainAdapterError(
        'invalid_request',
        'Wallet Core differential case names must be non-empty and unique'
      )
    }
    names.add(item.name)
    const walletCoreFirst = await item.runWalletCore()
    const walletCoreSecond = await item.runWalletCore()
    const arxFirst = await item.runArx()
    const arxSecond = await item.runArx()
    if (!equals(walletCoreFirst, walletCoreSecond)) {
      throw new ChainAdapterError(
        'verification_failed',
        `Wallet Core differential case ${item.name} is non-deterministic`
      )
    }
    if (!equals(arxFirst, arxSecond)) {
      throw new ChainAdapterError(
        'verification_failed',
        `ARX differential case ${item.name} is non-deterministic`
      )
    }
    if (!equals(walletCoreFirst, arxFirst)) {
      throw new ChainAdapterError(
        'verification_failed',
        `Wallet Core and ARX differ for case ${item.name}`
      )
    }
    if (!equals(walletCoreFirst, item.expected)) {
      throw new ChainAdapterError(
        'verification_failed',
        `Differential case ${item.name} does not match its expected vector`
      )
    }
    results.push({
      name: item.name,
      walletCoreDeterministic: true,
      arxDeterministic: true,
      outputsMatch: true,
      matchedExpected: true
    })
  }
  return results
}
