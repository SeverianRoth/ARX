import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { SwapQuote, WalletRuntimeStatus } from '../src/shared/wallet'
import { UnlockWalletModal } from '../src/renderer/src/components/UnlockWalletModal'
import { stripIpcErrorPrefix } from '../src/renderer/src/features/ipcError'
import {
  maximumSwapInputAmount,
  roundedSwapFractionAmount,
  swapErrorMessage
} from '../src/renderer/src/features/swap/swapPresentation'
import {
  formatCurrency,
  formatPlainDecimal,
  formatTokenAmount,
  formatTransactionDate
} from '../src/renderer/src/features/wallet/format'
import {
  selectAssetVisibilityKeys,
  selectPortfolioFiatBalance,
  selectSelectedAsset,
  selectSelectedNetwork,
  selectUsdtPrice,
  type WalletSelectorState
} from '../src/renderer/src/features/wallet/selectors'
import walletReducer, {
  applyPortfolioSnapshot,
  normalizeTransactionId,
  setOnlyWithBalance,
  setPortfolioRefreshing,
  setSearch,
  setSort,
  upsertLocalPendingTransaction
} from '../src/renderer/src/features/wallet/walletSlice'

const ROOT = process.cwd()
const source = (relativePath: string): string =>
  readFileSync(join(ROOT, relativePath), 'utf8')

describe('stripIpcErrorPrefix', () => {
  it('strips Electron IPC wrappers for Error and all Error subclasses', () => {
    expect(
      stripIpcErrorPrefix(
        new Error("Error invoking remote method 'wallet:send': Error: Insufficient balance"),
        'Fallback'
      )
    ).toBe('Insufficient balance')
    expect(
      stripIpcErrorPrefix(
        new TypeError("Error invoking remote method 'wallet:preview': TypeError: Invalid address"),
        'Fallback'
      )
    ).toBe('Invalid address')
    expect(
      stripIpcErrorPrefix(
        new RangeError("Error invoking remote method 'wallet:amount': RangeError: Amount out of range"),
        'Fallback'
      )
    ).toBe('Amount out of range')
    expect(
      stripIpcErrorPrefix(
        new Error("Error invoking remote method 'wallet:export': CustomVaultError: Wrong password"),
        'Fallback'
      )
    ).toBe('Wrong password')
    expect(
      stripIpcErrorPrefix(
        new Error("Error invoking remote method 'wallet:swap:execute': Quote expired"),
        'Fallback'
      )
    ).toBe('Quote expired')
  })

  it('handles error-like objects, raw strings, and empty/unknown values safely', () => {
    expect(
      stripIpcErrorPrefix(
        { message: "Error invoking remote method 'x:y': Error: Denied" },
        'Fallback'
      )
    ).toBe('Denied')
    expect(
      stripIpcErrorPrefix(
        "Error invoking remote method 'x:y': Error: String error",
        'Fallback'
      )
    ).toBe('String error')
    expect(stripIpcErrorPrefix(new Error('   '), 'Fallback')).toBe('Fallback')
    expect(stripIpcErrorPrefix(null, 'Fallback')).toBe('Fallback')
    expect(stripIpcErrorPrefix(42, 'Fallback')).toBe('Fallback')
  })
})

describe('walletSlice case-sensitive txid handling', () => {
  const solanaSignature =
    '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW'
  const solanaSignatureDifferentCase =
    '5verv8nmvzbjmekv8xnrlkeawrtsZ9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW'
  const evmTxHashUpper =
    '0xABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890'
  const btcTxidUpper =
    'ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890'

  it('normalizes only hex txids to lowercase and preserves Base58 case verbatim', () => {
    expect(normalizeTransactionId(solanaSignature)).toBe(solanaSignature)
    expect(normalizeTransactionId(evmTxHashUpper)).toBe(
      evmTxHashUpper.toLowerCase()
    )
    expect(normalizeTransactionId(btcTxidUpper)).toBe(btcTxidUpper.toLowerCase())
  })

  it('preserves Base58 Solana signature case in upsertLocalPendingTransaction and snapshot merge', () => {
    let state = walletReducer(undefined, { type: '@@INIT' })
    state = walletReducer(
      state,
      upsertLocalPendingTransaction({
        assetId: 'sol',
        networkId: 'solana',
        txid: solanaSignature,
        amount: 1.25,
        counterparty: '11111111111111111111111111111111',
        timestamp: '2026-12-01T10:00:00.000Z'
      })
    )

    const solNetwork = state.assets
      .find((asset) => asset.id === 'sol')
      ?.networks.find((network) => network.id === 'solana')
    expect(solNetwork?.transactions).toHaveLength(1)
    expect(solNetwork?.transactions[0].txid).toBe(solanaSignature)
    expect(solNetwork?.transactions[0].id).toBe(solanaSignature)

    // Distinct Base58 signature differing only in case must not collide
    state = walletReducer(
      state,
      upsertLocalPendingTransaction({
        assetId: 'sol',
        networkId: 'solana',
        txid: solanaSignatureDifferentCase,
        amount: 0.5,
        counterparty: '11111111111111111111111111111111',
        timestamp: '2026-12-01T10:01:00.000Z'
      })
    )
    const afterSecond = state.assets
      .find((asset) => asset.id === 'sol')
      ?.networks.find((network) => network.id === 'solana')
    expect(afterSecond?.transactions).toHaveLength(2)

    // Confirmed snapshot with exact Base58 signature deduplicates only the matching entry
    state = walletReducer(
      state,
      applyPortfolioSnapshot({
        updatedAt: '2026-12-01T10:02:00.000Z',
        market: [],
        networks: [
          {
            assetId: 'sol',
            networkId: 'solana',
            balance: '5',
            activityComplete: false,
            updatedAt: '2026-12-01T10:02:00.000Z',
            activity: [
              {
                id: solanaSignature,
                txid: solanaSignature,
                direction: 'sent',
                amount: '1.25',
                counterparty: '11111111111111111111111111111111',
                timestamp: '2026-12-01T10:00:00.000Z',
                status: 'confirmed'
              }
            ]
          }
        ]
      })
    )
    const afterSnapshot = state.assets
      .find((asset) => asset.id === 'sol')
      ?.networks.find((network) => network.id === 'solana')
    expect(afterSnapshot?.transactions).toHaveLength(2)
    expect(
      afterSnapshot?.transactions.find((tx) => tx.txid === solanaSignature)?.status
    ).toBe('confirmed')
    expect(
      afterSnapshot?.transactions.find(
        (tx) => tx.txid === solanaSignatureDifferentCase
      )?.status
    ).toBe('pending')
  })

  it('lowercases and deduplicates EVM hex and 64-hex UTXO txids case-insensitively', () => {
    let state = walletReducer(undefined, { type: '@@INIT' })
    state = walletReducer(
      state,
      upsertLocalPendingTransaction({
        assetId: 'eth',
        networkId: 'ethereum',
        txid: evmTxHashUpper,
        amount: 0.1,
        counterparty: '0x000000000000000000000000000000000000dEaD',
        timestamp: '2026-12-01T10:00:00.000Z'
      })
    )
    state = walletReducer(
      state,
      upsertLocalPendingTransaction({
        assetId: 'eth',
        networkId: 'ethereum',
        txid: evmTxHashUpper.toLowerCase(),
        amount: 0.1,
        counterparty: '0x000000000000000000000000000000000000dEaD',
        timestamp: '2026-12-01T10:01:00.000Z'
      })
    )
    const ethNetwork = state.assets
      .find((asset) => asset.id === 'eth')
      ?.networks.find((network) => network.id === 'ethereum')
    expect(ethNetwork?.transactions).toHaveLength(1)
    expect(ethNetwork?.transactions[0].txid).toBe(evmTxHashUpper.toLowerCase())
  })
})

describe('swapPresentation precision and Max floor invariants', () => {
  it('preserves >8 decimal digits for ERC-20 tokens in maximumSwapInputAmount', () => {
    const daiQuote = {
      fromAssetOptionId: 'dai-ethereum',
      gas: { nativeSymbol: 'ETH', totalFeeNative: '0.003' }
    } as SwapQuote
    expect(
      maximumSwapInputAmount({
        balance: 100.123456789,
        assetDecimals: 18,
        assetId: 'dai',
        optionId: 'dai-ethereum',
        quote: daiQuote
      })
    ).toBe('100.123456789')
  })

  it('never rounds Max or fraction shortcuts UP above actual balance', () => {
    const edgeBalances = [
      0.9999999999999999,
      0.12345678999999999,
      0.0000005,
      1e-9,
      100.123456789,
      0.00419826468088245
    ]
    for (const balance of edgeBalances) {
      for (const fraction of [0.25, 0.5, 1]) {
        const result = roundedSwapFractionAmount({
          balance,
          fraction,
          assetDecimals: 18
        })
        expect(Number(result)).toBeLessThanOrEqual(balance * fraction)
        expect(Number(result)).toBeLessThanOrEqual(balance)
        expect(result).not.toMatch(/[eE]/u)
      }
      const maxResult = maximumSwapInputAmount({
        balance,
        assetDecimals: 18,
        assetId: 'dai',
        optionId: 'dai-ethereum',
        quote: null
      })
      expect(Number(maxResult)).toBeLessThanOrEqual(balance)
      expect(maxResult).not.toMatch(/[eE]/u)
    }
  })

  it('handles zero-decimal assets and non-positive balances without malformed output', () => {
    expect(
      maximumSwapInputAmount({
        balance: 12.9,
        assetDecimals: 0,
        assetId: 'custom-token',
        optionId: 'custom-aaaaaaaaaaaaaaaaaaaaaaaa',
        quote: null
      })
    ).toBe('12')
    expect(
      maximumSwapInputAmount({
        balance: 0,
        assetDecimals: 18,
        assetId: 'dai',
        optionId: 'dai-ethereum',
        quote: null
      })
    ).toBe('0')
    expect(
      swapErrorMessage(
        new TypeError("Error invoking remote method 'wallet:quote': TypeError: Bad amount"),
        'Fallback'
      )
    ).toBe('Bad amount')
  })
})

describe('format helpers', () => {
  it('guards formatTransactionDate against invalid timestamps without throwing', () => {
    expect(() => formatTransactionDate('')).not.toThrow()
    expect(formatTransactionDate('')).toBe('—')
    expect(formatTransactionDate('not-a-date')).toBe('—')
    expect(formatTransactionDate('2026-99-99T99:99:99Z')).toBe('—')
    expect(formatTransactionDate('2026-08-06T14:30:00.000Z')).not.toBe('—')
  })

  it('formats scientific-notation tiny numbers into plain decimals and floors cleanly', () => {
    expect(formatPlainDecimal(5e-7)).toBe('0.0000005')
    expect(formatPlainDecimal(1.25e-7, 8)).toBe('0.00000012')
    expect(formatPlainDecimal(0.9999999999999999, 8)).toBe('0.99999999')
    expect(formatPlainDecimal(0)).toBe('0')
    expect(formatPlainDecimal(Number.NaN)).toBe('0')
  })

  it('reuses cached Intl formatters accurately', () => {
    expect(formatCurrency(1234.5)).toBe('$1,234.50')
    expect(formatCurrency(1234.5, 0)).toBe('$1,235')
    expect(formatTokenAmount(0.00001234, 'BTC')).toBe('0.0000123')
    expect(formatTokenAmount(0.00000123, 'BTC')).toBe('0.00000123')
    expect(formatTokenAmount(0.000000123, 'SOL')).toBe('0.000000123')
    expect(formatTokenAmount(0.000000000123, 'XMR')).toBe('0.000000000123')
    expect(formatTokenAmount(1.2345, 'SOL')).toBe('1.235')
  })
})

describe('granular Redux selectors', () => {
  it('keeps derived selector references stable across search, sort, filter, and refresh updates', () => {
    const initialWallet = walletReducer(undefined, { type: '@@INIT' })
    const initialRoot: WalletSelectorState = { wallet: initialWallet }

    const keysBefore = selectAssetVisibilityKeys(initialRoot)
    const assetBefore = selectSelectedAsset(initialRoot)
    const networkBefore = selectSelectedNetwork(initialRoot)
    const totalBefore = selectPortfolioFiatBalance(initialRoot)
    const usdtBefore = selectUsdtPrice(initialRoot)

    let nextWallet = walletReducer(initialWallet, setSearch('bit'))
    nextWallet = walletReducer(nextWallet, setSort('balance'))
    nextWallet = walletReducer(nextWallet, setOnlyWithBalance(true))
    nextWallet = walletReducer(nextWallet, setPortfolioRefreshing(true))
    const nextRoot: WalletSelectorState = { wallet: nextWallet }

    expect(selectAssetVisibilityKeys(nextRoot)).toBe(keysBefore)
    expect(selectSelectedAsset(nextRoot)).toBe(assetBefore)
    expect(selectSelectedNetwork(nextRoot)).toBe(networkBefore)
    expect(selectPortfolioFiatBalance(nextRoot)).toBe(totalBefore)
    expect(selectUsdtPrice(nextRoot)).toBe(usdtBefore)
  })

  it('reads live USDT market price in selectUsdtPrice', () => {
    let wallet = walletReducer(undefined, { type: '@@INIT' })
    wallet = walletReducer(
      wallet,
      applyPortfolioSnapshot({
        updatedAt: '2026-12-01T10:00:00.000Z',
        networks: [],
        market: [{ assetId: 'usdt', priceUsd: 0.9985, dayChangePercent: -0.05 }]
      })
    )
    expect(selectUsdtPrice({ wallet })).toBe(0.9985)
  })
})

describe('renderer security and structural regressions', () => {
  it('renders a real password input (never textarea) in UnlockWalletModal for password mode', () => {
    const status: WalletRuntimeStatus = {
      hasProfile: true,
      unlocked: false,
      storageMode: 'password',
      passwordEnabled: true,
      requiresRecoveryMigration: false
    }
    const html = renderToStaticMarkup(
      createElement(UnlockWalletModal, {
        status,
        onUnlocked: () => undefined,
        onClose: () => undefined
      })
    )
    expect(html).toContain('type="password"')
    expect(html).not.toContain('<textarea')
  })

  it('eliminates duplicate IPC error stripping, whole-slice subscriptions, and silent auto-re-execution', () => {
    const swap = source('src/renderer/src/components/SwapPage.tsx')
    const detail = source('src/renderer/src/components/WalletDetail.tsx')
    const priv = source('src/renderer/src/components/PrivateTransferPage.tsx')
    const app = source('src/renderer/src/App.tsx')
    const sidebar = source('src/renderer/src/components/AssetSidebar.tsx')
    const css = source('src/renderer/src/styles/global.css')
    const chart = source('src/renderer/src/components/PriceChart.tsx')

    for (const content of [swap, detail, priv, app, sidebar]) {
      expect(content).not.toContain('(state) => state.wallet)')
      expect(content).not.toContain('Error invoking remote method')
    }

    expect(swap).toContain('executingSwapRef')
    expect(swap).toContain('Quote refreshed — review and confirm.')
    expect(swap).toContain('<UnlockWalletModal')
    expect(swap).not.toContain('InlineCopyButton')
    expect(swap).not.toContain('new RegExp(')

    expect(detail).toContain('<UnlockWalletModal')
    expect(detail).toContain('PRIVATE_KEY_CLIPBOARD_CLEAR_MS')
    expect(detail).toContain("item === 'Delete coin' || item === 'Delete chain'")
    expect(detail).toContain('Math.min(index, 8) * 45')

    expect(priv).toContain('PoiAvailabilityLine')
    expect(priv).toContain('loadInFlight.current.get(')

    expect(css).toContain('.spin')
    expect(chart).toContain('Math.max(asset.price * 0.02, 0.0001)')
  })
})
