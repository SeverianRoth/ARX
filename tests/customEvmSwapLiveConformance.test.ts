import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseUnits } from 'ethers'
import { describe, expect, it } from 'vitest'

import { EthereumUniswapAdapter } from '../src/main/swap/ethereumUniswapAdapter'
import { BscPancakeAdapter } from '../src/main/swap/bscPancakeAdapter'
import {
  getEvmSwapAsset,
  getEvmSwapAssetsForNetwork,
  resolveEvmSwapAsset
} from '../src/main/swap/evmSwapConfig'
import { getUniswapSdkDeployment } from '../src/main/swap/uniswapSdkConfig'
import { SwapService } from '../src/main/swap/swapService'
import { withEvmProvider } from '../src/main/wallet/evmRpc'
import { EVM_NETWORKS } from '../src/main/wallet/networkConfig'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import type { WalletPublicProfile } from '../src/shared/wallet'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

describe.skipIf(process.env.ARX_CUSTOM_EVM_SWAP_LIVE !== '1')(
  'custom ERC-20 direct-swap read-only conformance',
  () => {
    it('quotes the exact reported 10 BNB to USDT route on Uniswap and PancakeSwap', async () => {
      const transport = createLiveProxyTransport()
      const bnb = getEvmSwapAsset('bnb-bsc')!
      const usdt = getEvmSwapAsset('usdt-bsc')!
      const assets = getEvmSwapAssetsForNetwork('bsc')
      const amountIn = parseUnits('10', bnb.decimals)
      const uniswap = new EthereumUniswapAdapter(
        getUniswapSdkDeployment('bsc')!,
        assets
      )
      const pancake = new BscPancakeAdapter(undefined, assets)

      const uniswapQuote = await withEvmProvider(
        EVM_NETWORKS.bsc,
        transport,
        (provider) => uniswap.quoteExactInput(provider, bnb, usdt, amountIn)
      )
      const pancakeQuote = await withEvmProvider(
        EVM_NETWORKS.bsc,
        transport,
        (provider) => pancake.quoteExactInput(provider, bnb, usdt, amountIn)
      )

      expect(uniswapQuote.amountOut).toBeGreaterThan(0n)
      expect(uniswapQuote.publicRoute.length).toBeGreaterThan(0)
      expect(pancakeQuote.amountOut).toBeGreaterThan(0n)
      expect(pancakeQuote.publicRoute.length).toBeGreaterThan(0)
    }, 180_000)

    it('attests and quotes the exact BSC USDT to BNB route through the proxy', async () => {
      const transport = createLiveProxyTransport()
      const usdt = getEvmSwapAsset('usdt-bsc')!
      const bnb = getEvmSwapAsset('bnb-bsc')!
      const adapter = new EthereumUniswapAdapter(
        getUniswapSdkDeployment('bsc')!,
        getEvmSwapAssetsForNetwork('bsc')
      )

      const quote = await withEvmProvider(
        EVM_NETWORKS.bsc,
        transport,
        async (provider) =>
          await adapter.quoteExactInput(
            provider,
            usdt,
            bnb,
            parseUnits('0.1', usdt.decimals)
          )
      )

      expect(quote.amountOut).toBeGreaterThan(0n)
      expect(quote.fromAsset.optionId).toBe('usdt-bsc')
      expect(quote.toAsset.optionId).toBe('bnb-bsc')
      expect(quote.codeAttestation?.commitment).toMatch(/^0x[a-f0-9]{64}$/u)
      expect(quote.publicRoute.length).toBeGreaterThan(0)
    }, 90_000)

    it('finds official Uniswap USDe and USDT routes in both directions through the proxy', async () => {
      const transport = createLiveProxyTransport()
      const usdt = getEvmSwapAsset('usdt-ethereum')!
      const customId = 'custom-0123456789abcdef01234567' as const
      const usde = resolveEvmSwapAsset(customId, {
        version: 1,
        hiddenAssetIds: [],
        customEvmNetworks: [],
        customAssets: [{
          id: customId,
          protocol: 'evm-erc20',
          networkId: 'ethereum',
          networkName: 'Ethereum',
          environment: 'mainnet',
          adapterAssetId: 'evm:erc20:0x4c9edd5852cd905f086c759e8383e09bff1e68b3',
          name: 'Ethena USDe',
          symbol: 'USDe',
          decimals: 18,
          accent: '#c46cf0',
          createdAt: '2030-01-01T00:00:00.000Z',
          metadata: {
            contractAddress: '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3'
          }
        }]
      })!
      const adapter = new EthereumUniswapAdapter(
        getUniswapSdkDeployment('ethereum')!,
        getEvmSwapAssetsForNetwork('ethereum')
      )

      const [toUsde, toUsdt] = await withEvmProvider(
        EVM_NETWORKS.ethereum,
        transport,
        async (provider) =>
          await Promise.all([
            adapter.quoteExactInput(
              provider,
              usdt,
              usde,
              parseUnits('10', usdt.decimals)
            ),
            adapter.quoteExactInput(
              provider,
              usde,
              usdt,
              parseUnits('10', usde.decimals)
            )
          ])
      )

      expect(toUsde.amountOut).toBeGreaterThan(0n)
      expect(toUsde.fromAsset.optionId).toBe('usdt-ethereum')
      expect(toUsde.toAsset.optionId).toBe(customId)
      expect(toUsde.publicRoute.length).toBeGreaterThan(0)
      expect(toUsdt.amountOut).toBeGreaterThan(0n)
      expect(toUsdt.fromAsset.optionId).toBe(customId)
      expect(toUsdt.toAsset.optionId).toBe('usdt-ethereum')
      expect(toUsdt.publicRoute.length).toBeGreaterThan(0)
    }, 90_000)

    it('quotes the reported BSC USDT to custom BUSD route through the product service', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'arx-bsc-busd-live-'))
      const store = new PublicStateStore(join(directory, 'state.json'))
      const profile = {
        id: '111111111111111111111111',
        evmAddress:
          process.env.ARX_SWAP_AUDIT_EVM_ADDRESS ??
          '0x000000000000000000000000000000000000dEaD'
      } as WalletPublicProfile
      const busdId = 'custom-e38a310c7b927c64b0cc13a2' as const
      await store.mutateAssetCatalog(profile.id, (catalog) => ({
        ...catalog,
        customAssets: [
          {
            id: busdId,
            protocol: 'evm-erc20',
            networkId: 'bsc',
            networkName: 'BNB Smart Chain',
            environment: 'mainnet',
            adapterAssetId:
              'evm:erc20:0xe9e7cea3dedca5984780bafc599bd69add087d56',
            name: 'BUSD Token',
            symbol: 'BUSD',
            decimals: 18,
            accent: '#f0b90b',
            createdAt: '2026-08-15T00:00:00.000Z',
            metadata: {
              contractAddress: '0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56'
            }
          }
        ]
      }))
      const service = new SwapService(createLiveProxyTransport(), store)

      try {
        for (const providerId of ['uniswap', 'pancakeswap'] as const) {
          const quote = await service.quote(profile, {
            fromAssetOptionId: 'usdt-bsc',
            toAssetOptionId: busdId,
            amount: '1.1',
            providerId,
            slippage: { mode: 'auto', basisPoints: 50 }
          })
          expect(quote.amountOut).not.toBe('0')
          expect(quote.gas.swapGasLimit).toMatch(/^\d+$/u)
          console.info(
            JSON.stringify({
              providerId,
              route: quote.route,
              gas: quote.gas
            })
          )
        }
      } finally {
        service.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }, 180_000)
  }
)
