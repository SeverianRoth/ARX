import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ARX_PUBLIC_TREASURY_ADDRESSES } from '../src/shared/arxFees'
import { StargateV2EvmRouteAdapter } from '../src/main/swap/stargateV2EvmRouteAdapter'
import {
  STARGATE_V2_ASSETS,
  STARGATE_V2_PAIRS,
  getStargateV2Asset
} from '../src/main/swap/stargateV2Config'
import { EvmTransactionCoordinator } from '../src/main/wallet/evmTransactionCoordinator'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type {
  SwapAssetOptionId,
  WalletPublicProfile
} from '../src/shared/wallet'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

describe.skipIf(process.env.ARX_STARGATE_LIVE !== '1')(
  'Stargate V2 mainnet read-only conformance',
  () => {
    it('quotes BSC USDT to Ethereum USDT when post-fee shared-decimal dust exists', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-stargate-live-'))
      const adapter = new StargateV2EvmRouteAdapter(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json')),
        new EvmTransactionCoordinator()
      )
      try {
        const quote = await adapter.quote(
          {
            id: '111111111111111111111111',
            evmAddress: '0x000000000000000000000000000000000000dEaD'
          } as WalletPublicProfile,
          {
            fromAssetOptionId: 'usdt-bsc',
            toAssetOptionId: 'usdt-ethereum',
            amount: '10',
            providerId: 'stargate',
            slippage: { mode: 'auto', basisPoints: 50 }
          }
        )
        expect(quote.providerId).toBe('stargate')
        expect(quote.executionKind).toBe('cross-chain')
        expect(Number(quote.amountOut)).toBeGreaterThan(0)
        expect(Number(quote.amountOutMinimum)).toBeGreaterThan(0)
        expect(quote.arxFee).toEqual({
          basisPoints: 20,
          amount: '0.02',
          assetSymbol: 'USDT',
          chargedOn: 'input',
          settlementLabel: 'Paid atomically on the source chain',
          treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
        })
        expect(quote.includedProtocolFees).toEqual([
          {
            label: 'Stargate OFTWrapper fee',
            amount: '0.002',
            assetSymbol: 'USDT',
            networkName: 'BNB Smart Chain'
          }
        ])
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 90_000)

    it('quotes issuer-native USDC across every configured Stargate chain in both roles', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-stargate-matrix-live-'))
      const adapter = new StargateV2EvmRouteAdapter(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json')),
        new EvmTransactionCoordinator()
      )
      try {
        const usdcAssets = STARGATE_V2_ASSETS.filter(
          (asset) => asset.symbol === 'USDC'
        )
        const ethereum = usdcAssets.find(
          (asset) => asset.networkId === 'ethereum'
        )
        expect(ethereum).toBeTruthy()
        const otherNetworks = usdcAssets.filter(
          (asset) => asset.networkId !== 'ethereum'
        )
        expect(new Set(otherNetworks.map((asset) => asset.networkId))).toEqual(
          new Set([
            'bsc',
            'base',
            'arbitrum',
            'polygon',
            'avalanche',
            'optimism'
          ])
        )
        const profile = {
          id: '111111111111111111111111',
          evmAddress: '0x000000000000000000000000000000000000dEaD'
        } as WalletPublicProfile
        for (const remote of otherNetworks) {
          for (const [from, to] of [
            [remote, ethereum!],
            [ethereum!, remote]
          ] as const) {
            const quote = await adapter.quote(profile, {
              fromAssetOptionId: from.optionId,
              toAssetOptionId: to.optionId,
              amount: '100',
              providerId: 'stargate',
              slippage: { mode: 'auto', basisPoints: 50 }
            })
            expect(
              Number(quote.amountOut),
              `${from.optionId}->${to.optionId}`
            ).toBeGreaterThan(0)
            expect(Number(quote.gas.totalFeeNative)).toBeGreaterThan(0)
            expect(quote.arxFee?.amount).toBe('0.2')
            expect(quote.arxFee?.treasuryAddress).toBe(
              ARX_PUBLIC_TREASURY_ADDRESSES.evm
            )
            expect(quote.includedProtocolFees?.[0]?.amount).toBe('0.02')
          }
        }
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 300_000)

    it('quotes native ETH with an atomic ARX fee and no wrapper charge', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-stargate-native-live-'))
      const adapter = new StargateV2EvmRouteAdapter(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json')),
        new EvmTransactionCoordinator()
      )
      try {
        const quote = await adapter.quote(
          {
            id: '111111111111111111111111',
            evmAddress: '0x000000000000000000000000000000000000dEaD'
          } as WalletPublicProfile,
          {
            fromAssetOptionId: 'eth-ethereum',
            toAssetOptionId: 'eth-base',
            amount: '1',
            providerId: 'stargate',
            slippage: { mode: 'auto', basisPoints: 50 }
          }
        )
        expect(quote.arxFee?.amount).toBe('0.002')
        expect(quote.arxFee?.treasuryAddress).toBe(
          ARX_PUBLIC_TREASURY_ADDRESSES.evm
        )
        expect(quote.includedProtocolFees).toBeUndefined()
        expect(Number(quote.amountOut)).toBeGreaterThan(0)
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 90_000)

    it('quotes every exact Stargate V2 pair advertised to the app', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-stargate-all-live-'))
      const adapter = new StargateV2EvmRouteAdapter(
        createLiveProxyTransport(),
        new PublicStateStore(join(directory, 'state.json')),
        new EvmTransactionCoordinator()
      )
      const profile = {
        id: '111111111111111111111111',
        evmAddress:
          process.env.ARX_SWAP_AUDIT_EVM_ADDRESS ??
          '0x000000000000000000000000000000000000dEaD'
      } as WalletPublicProfile
      const failures: Array<{ readonly pair: string; readonly error: string }> = []
      let passed = 0
      try {
        for (const pair of [...STARGATE_V2_PAIRS].sort()) {
          const [fromOptionId, toOptionId] = pair.split('->')
          const source = getStargateV2Asset(
            fromOptionId as SwapAssetOptionId
          )
          const destination = getStargateV2Asset(
            toOptionId as SwapAssetOptionId
          )
          if (!source || !destination) {
            failures.push({ pair, error: 'Configured pair asset is missing' })
            continue
          }
          try {
            const quote = await adapter.quote(profile, {
              fromAssetOptionId: source.optionId,
              toAssetOptionId: destination.optionId,
              amount: source.native ? '1' : '100',
              providerId: 'stargate',
              slippage: { mode: 'auto', basisPoints: 50 }
            })
            expect(quote.providerId).toBe('stargate')
            expect(Number(quote.amountOut)).toBeGreaterThan(0)
            expect(Number(quote.amountOutMinimum)).toBeGreaterThan(0)
            expect(quote.arxFee?.basisPoints).toBe(20)
            passed += 1
          } catch (error) {
            failures.push({
              pair,
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
        console.info(
          JSON.stringify({
            providerId: 'stargate',
            attempted: STARGATE_V2_PAIRS.size,
            passed,
            failures
          })
        )
        expect(failures).toEqual([])
      } finally {
        adapter.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 1_800_000)
  }
)
