import {
  Transaction,
  Wallet,
  parseEther,
  parseUnits,
  type JsonRpcProvider
} from 'ethers'
import { describe, expect, it, vi } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'
import {
  CROSS_CHAIN_SWAP_PROVIDER_IDS,
  SWAP_ASSET_OPTION_IDS,
  type WalletPublicProfile
} from '../src/shared/wallet'
import {
  DIRECT_EVM_SWAP_NETWORK_IDS,
  createDirectEvmSwapServices
} from '../src/main/swap/directEvmSwapServices'
import {
  PUBLIC_DIRECT_EVM_SWAP_NETWORK_IDS,
  PUBLIC_DIRECT_EVM_SWAP_RUNTIMES
} from '../src/main/swap/directEvmSwapRuntimes'
import { BSC_DIRECT_SWAP_RUNTIME } from '../src/main/swap/bscSwapService'
import {
  EVM_SWAP_ASSETS,
  getEvmSwapAssetsForNetwork,
  resolveEvmSwapAsset
} from '../src/main/swap/evmSwapConfig'
import { EvmTransactionCoordinator } from '../src/main/wallet/evmTransactionCoordinator'
import {
  createEmptyAssetCatalog,
  type PublicStateStore
} from '../src/main/wallet/publicStateStore'
import { SwapService } from '../src/main/swap/swapService'
import {
  EthereumSwapService,
  reviewedSwapFeePerGas,
  reviewedSwapGasLimit,
  reviewedQuotedSwapGasLimit
} from '../src/main/swap/ethereumSwapService'
import type {
  EthereumSwapVenueAdapter,
  EthereumVenueRouteSelector
} from '../src/main/swap/ethereumSwapTypes'
import { calculateDirectEvmRouteCommitment } from '../src/main/swap/ethereumSwapUtils'
import { UNISWAP_SDK_DEPLOYMENTS } from '../src/main/swap/uniswapSdkConfig'
import {
  swapAssets,
  swapProviders
} from '../src/renderer/src/features/swap/swapData'

const PROVIDERS_BY_NETWORK = Object.freeze({
  ethereum: ['uniswap', 'pancakeswap'],
  bsc: ['uniswap', 'pancakeswap'],
  base: ['uniswap', 'pancakeswap'],
  arbitrum: ['uniswap', 'pancakeswap'],
  polygon: ['uniswap'],
  avalanche: ['uniswap'],
  optimism: ['uniswap'],
  monad: ['uniswap', 'pancakeswap']
} as const)

describe('direct EVM SDK service registration', () => {
  it('pins every admitted Uniswap runtime needed by quote attestations', () => {
    for (const deployment of Object.values(UNISWAP_SDK_DEPLOYMENTS)) {
      for (const contract of [
        deployment.universalRouter,
        deployment.permit2,
        deployment.v2Factory,
        deployment.v3Factory,
        deployment.v3QuoterV2,
        deployment.v4Quoter
      ]) {
        expect(contract.runtimeCodeHash).toMatch(/^0x[a-f0-9]{64}$/u)
      }
    }
    expect(
      UNISWAP_SDK_DEPLOYMENTS.bsc.universalRouter.runtimeCodeHash
    ).toBe(
      '0x4899c516cf2f0b82251ab88630a9b326d1a2668855c553f9f5a0ea2de993e63b'
    )
  })

  it('returns durable swap history without waiting for provider recovery', async () => {
    let releaseCrossChain!: (value: never[]) => void
    const blockedCrossChain = new Promise<never[]>((resolve) => {
      releaseCrossChain = resolve
    })
    const history = [
      {
        id: '019fc5a4-a08b-7fd1-86f4-e5db39fe7877',
        providerId: 'mayachain',
        networkId: 'ethereum',
        destinationNetworkId: 'zcash-mainnet',
        fromAssetOptionId: 'eth-ethereum',
        toAssetOptionId: 'zec-zcash',
        amountIn: '0.003',
        txHash: `0x${'1'.repeat(64)}`,
        status: 'pending',
        timestamp: '2026-08-08T14:01:06.670Z',
        explorerUrl: `https://etherscan.io/tx/0x${'1'.repeat(64)}`
      }
    ] as const
    const profile = {
      version: 1,
      id: 'a'.repeat(24),
      accountIndex: 0,
      createdAt: '2026-08-08T00:00:00.000Z',
      evmAddress: '0x000000000000000000000000000000000000dEaD',
      solanaAddress: '11111111111111111111111111111111',
      bitcoin: {}
    } as unknown as WalletPublicProfile
    const store = {
      getAssetCatalog: vi.fn(async () => createEmptyAssetCatalog(profile.id)),
      getSwapExecutions: vi.fn(async () => []),
      getCrossChainOperations: vi.fn(() => blockedCrossChain),
      getSwapHistory: vi.fn(async () => structuredClone(history))
    } as unknown as PublicStateStore
    const service = new SwapService(
      {} as NetworkTransport,
      store,
      new EvmTransactionCoordinator()
    )
    const seed = Buffer.alloc(64, 9)

    const result = await service.getHistory(profile, seed)

    expect(result).toEqual(history)
    expect(seed.equals(Buffer.alloc(64))).toBe(true)
    expect(store.getSwapHistory).toHaveBeenCalled()
    releaseCrossChain([])
    await vi.waitFor(() => {
      expect(store.getCrossChainOperations).toHaveBeenCalled()
    })
    service.dispose()
  })

  it('constructs every admitted network from its exact provider capability map', () => {
    const services = createDirectEvmSwapServices(
      {} as NetworkTransport,
      {} as PublicStateStore,
      new EvmTransactionCoordinator()
    )

    expect([...services.keys()]).toEqual(DIRECT_EVM_SWAP_NETWORK_IDS)
    expect(services.has('plasma')).toBe(false)
    expect(services.has('hyperevm')).toBe(false)
    for (const [networkId, expectedProviders] of Object.entries(
      PROVIDERS_BY_NETWORK
    )) {
      expect(
        services
          .get(networkId as keyof typeof PROVIDERS_BY_NETWORK)
          ?.getCapabilities()
      ).toMatchObject({
        supportedNetworkIds: [networkId],
        supportedProviderIds: expectedProviders,
        providersByNetwork: { [networkId]: expectedProviders }
      })
    }
  })

  it('keeps every configured EVM SDK asset visible in the renderer picker', () => {
    const rendererIds = new Set(swapAssets.map((asset) => asset.id))
    expect(EVM_SWAP_ASSETS.every((asset) => rendererIds.has(asset.optionId))).toBe(
      true
    )
    for (const networkId of DIRECT_EVM_SWAP_NETWORK_IDS) {
      expect(getEvmSwapAssetsForNetwork(networkId).length).toBeGreaterThanOrEqual(
        2
      )
    }
  })

  it('resolves a profile-owned custom ERC-20 for every direct venue adapter', () => {
    const optionId = 'custom-0123456789abcdef01234567' as const
    expect(
      resolveEvmSwapAsset(optionId, {
        version: 1,
        profileId: 'abcdef0123456789abcdef01',
        hiddenAssetIds: [],
        customEvmNetworks: [],
        customAssets: [{
          id: optionId,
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
      })
    ).toMatchObject({
      optionId,
      assetId: optionId,
      networkId: 'ethereum',
      symbol: 'USDe',
      decimals: 18,
      address: '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3',
      native: false
    })
  })

  it('quotes a profile-owned custom ERC-20 through the direct service lane', async () => {
    const customId = 'custom-0123456789abcdef01234567' as const
    const catalog = {
      version: 1 as const,
      profileId: 'abcdef0123456789abcdef01',
      hiddenAssetIds: [],
      customEvmNetworks: [],
      customAssets: [{
        id: customId,
        protocol: 'evm-erc20' as const,
        networkId: 'ethereum' as const,
        networkName: 'Ethereum',
        environment: 'mainnet' as const,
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
    }
    const publicRoute = [{
      poolAddress: '0x000000000000000000000000000000000000dEaD',
      tokenInSymbol: 'ETH',
      tokenOutSymbol: 'USDe',
      feeBasisPoints: 30
    }]
    const routeCommitment = calculateDirectEvmRouteCommitment({
      providerId: 'uniswap',
      chainId: 1,
      fromAssetOptionId: 'eth-ethereum',
      toAssetOptionId: customId,
      protocolVersion: 'v2',
      route: publicRoute,
      providerFeeBasisPoints: 30,
      arxFee: {
        basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
        chargedOn: 'output',
        treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
      },
      effectiveSlippageBasisPoints: 50,
      executionProtection: {
        mode: 'mev-blocker-fullprivacy',
        label: 'MEV Blocker full privacy',
        failClosed: true
      },
      freshnessProtection: {
        mode: 'onchain-deadline',
        label: 'Hard on-chain deadline',
        onchainDeadline: true
      }
    })
    const quoteExactInput = vi.fn(async (
      _provider: JsonRpcProvider,
      fromAsset: (typeof EVM_SWAP_ASSETS)[number],
      toAsset: (typeof EVM_SWAP_ASSETS)[number],
      amountIn: bigint,
      routeSelector?: EthereumVenueRouteSelector
    ) => {
      if (
        !routeSelector?.({
          providerId: 'uniswap',
          protocolVersion: 'v2',
          publicRoute,
          protocolFeeBasisPoints: 30
        })
      ) {
        throw new Error('Test route did not match the commitment selector')
      }
      return {
      providerId: 'uniswap' as const,
      deploymentId: 'custom-token-test',
      protocolVersion: 'v2' as const,
      fromAsset,
      toAsset,
      amountIn,
      amountOut: parseUnits('20', toAsset.decimals),
      route: {
        kind: 'uniswap-v2' as const,
        assets: [fromAsset, toAsset],
        pairs: ['0x000000000000000000000000000000000000dEaD']
      },
      publicRoute,
      protocolFeeBasisPoints: 30,
      priceImpactBasisPoints: 0,
      swapGasEstimate: 120_000n,
      quoteBlock: 1
      }
    })
    const buildFeeEstimateTransaction = vi.fn(async () => ({
      to: '0x3333333333333333333333333333333333333333',
      data: '0x1234',
      value: parseEther('0.01')
    }))
    const adapter = {
      id: 'uniswap',
      supports: () => true,
      quoteExactInput,
      buildFeeEstimateTransaction
    } as unknown as EthereumSwapVenueAdapter
    const estimateGas = vi.fn().mockResolvedValue(100_000n)
    const provider = {
      getFeeData: vi.fn().mockResolvedValue({
        gasPrice: 1n,
        maxFeePerGas: 4n,
        maxPriorityFeePerGas: 1n
      }),
      getBalance: vi.fn().mockResolvedValue(parseEther('100')),
      estimateGas,
      getBlockNumber: vi.fn().mockRejectedValue(new Error('use fallback timing'))
    } as unknown as JsonRpcProvider
    const service = new EthereumSwapService(
      {} as NetworkTransport,
      {
        getAssetCatalog: vi.fn().mockResolvedValue(catalog)
      } as unknown as PublicStateStore,
      [adapter],
      new EvmTransactionCoordinator(),
      {
        withPublic: (operation) => operation(provider),
        withPrivate: (operation) => operation(provider)
      }
    )
    const profile = {
      id: catalog.profileId,
      evmAddress: '0x2222222222222222222222222222222222222222'
    } as never

    const quote = await service.quote(profile, {
      fromAssetOptionId: 'eth-ethereum',
      toAssetOptionId: customId,
      amount: '0.01',
      providerId: 'uniswap',
      routeCommitment,
      slippage: { mode: 'auto', basisPoints: 50 }
    })

    expect(quote.toAssetOptionId).toBe(customId)
    expect(quote.amountOut).toBe('19.96')
    expect(quote.arxFee).toEqual({
      basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
      amount: '0.04',
      assetSymbol: 'USDe',
      chargedOn: 'output',
      treasuryAddress: ARX_PUBLIC_TREASURY_ADDRESSES.evm
    })
    expect(quote.gas.swapGasLimit).toBe('125000')
    expect(quote.gas.networkFeeNative).toBe('0.0000000000002')
    expect(quote.gas.totalFeeNative).toBe('0.000000000000625')
    expect(calculateDirectEvmRouteCommitment(quote)).toBe(routeCommitment)
    expect(estimateGas).toHaveBeenCalledWith({
      from: profile.evmAddress,
      to: '0x3333333333333333333333333333333333333333',
      data: '0x1234',
      value: parseEther('0.01')
    })
    expect(quoteExactInput).toHaveBeenCalledWith(
      provider,
      expect.objectContaining({ optionId: 'eth-ethereum' }),
      expect.objectContaining({
        optionId: customId,
        address: '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3'
      }),
      parseEther('0.01'),
      expect.any(Function)
    )

    estimateGas.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'insufficient funds for gas * price + value (transaction={"value":"0x8ac7230489e80000"})'
        ),
        { code: 'INSUFFICIENT_FUNDS' }
      )
    )
    const unfundedQuote = await service.quote(profile, {
      fromAssetOptionId: 'eth-ethereum',
      toAssetOptionId: customId,
      amount: '10',
      providerId: 'uniswap',
      routeCommitment,
      slippage: { mode: 'auto', basisPoints: 50 }
    })
    expect(unfundedQuote.amountIn).toBe('10.0')
    expect(unfundedQuote.gas.swapGasLimit).toBe('1062500')
    expect(unfundedQuote.gas.networkFeeNative).toBeUndefined()
    expect(unfundedQuote.gas.feeEstimateComplete).toBe(false)
    expect(unfundedQuote.gas.feeWarning).toContain(
      'will be re-estimated before signing'
    )

    provider.getBalance.mockResolvedValueOnce(parseEther('0.001'))
    estimateGas.mockRejectedValueOnce(
      Object.assign(new Error('missing revert data'), {
        code: 'CALL_EXCEPTION'
      })
    )
    const opaqueUnfundedQuote = await service.quote(profile, {
      fromAssetOptionId: 'eth-ethereum',
      toAssetOptionId: customId,
      amount: '10',
      providerId: 'uniswap',
      routeCommitment,
      slippage: { mode: 'auto', basisPoints: 50 }
    })
    expect(opaqueUnfundedQuote.gas.feeEstimateComplete).toBe(false)

    estimateGas.mockRejectedValueOnce(
      Object.assign(new Error('execution reverted: malformed router call'), {
        code: 'CALL_EXCEPTION'
      })
    )
    await expect(
      service.quote(profile, {
        fromAssetOptionId: 'eth-ethereum',
        toAssetOptionId: customId,
        amount: '10',
        providerId: 'uniswap',
        routeCommitment,
        slippage: { mode: 'auto', basisPoints: 50 }
      })
    ).rejects.toThrow('execution reverted: malformed router call')
  })

  it('quotes the same approval gas margin that execution enforces', async () => {
    const customId = 'custom-0123456789abcdef01234567' as const
    const catalog = {
      version: 1 as const,
      profileId: 'abcdef0123456789abcdef01',
      hiddenAssetIds: [],
      customEvmNetworks: [],
      customAssets: [{
        id: customId,
        protocol: 'evm-erc20' as const,
        networkId: 'bsc' as const,
        networkName: 'BNB Smart Chain',
        environment: 'mainnet' as const,
        adapterAssetId:
          'evm:erc20:0xe9e7cea3dedca5984780bafc599bd69add087d56',
        name: 'BUSD Token',
        symbol: 'BUSD',
        decimals: 18,
        accent: '#f0b90b',
        createdAt: '2030-01-01T00:00:00.000Z',
        metadata: {
          contractAddress: '0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56'
        }
      }]
    }
    const approvalSpender =
      '0x1b81d678ffb9c0263b24a97847620c99d213eb14'
    const publicRoute = [{
      poolAddress: '0x000000000000000000000000000000000000dEaD',
      tokenInSymbol: 'USDT',
      tokenOutSymbol: 'BUSD',
      feeBasisPoints: 5
    }]
    const adapter = {
      id: 'pancakeswap',
      supports: () => true,
      quoteExactInput: vi.fn(async (
        _provider: JsonRpcProvider,
        fromAsset: (typeof EVM_SWAP_ASSETS)[number],
        toAsset: (typeof EVM_SWAP_ASSETS)[number],
        amountIn: bigint
      ) => ({
        providerId: 'pancakeswap' as const,
        deploymentId: 'bsc-approval-margin-test',
        protocolVersion: 'v3' as const,
        fromAsset,
        toAsset,
        amountIn,
        amountOut: amountIn,
        route: { kind: 'test' },
        publicRoute,
        protocolFeeBasisPoints: 5,
        priceImpactBasisPoints: 0,
        swapGasEstimate: 120_000n,
        approvalSpender,
        quoteBlock: 1
      }))
    } as unknown as EthereumSwapVenueAdapter
    const approvalEstimate = 46_516n
    const gasPrice = 50_000_000n
    const provider = {
      call: vi.fn(async () => `0x${'0'.repeat(64)}`),
      estimateGas: vi.fn(async () => approvalEstimate),
      getFeeData: vi.fn(async () => ({
        gasPrice,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null
      })),
      getBlockNumber: vi.fn(async () => {
        throw new Error('use the runtime duration fallback')
      })
    } as unknown as JsonRpcProvider
    const service = new EthereumSwapService(
      {} as NetworkTransport,
      {
        getAssetCatalog: vi.fn(async () => catalog)
      } as unknown as PublicStateStore,
      [adapter],
      new EvmTransactionCoordinator(),
      {
        withPublic: (operation) => operation(provider),
        withPrivate: (operation) => operation(provider)
      },
      BSC_DIRECT_SWAP_RUNTIME
    )
    const profile = {
      id: catalog.profileId,
      evmAddress: '0x2222222222222222222222222222222222222222'
    } as never

    const quote = await service.quote(profile, {
      fromAssetOptionId: 'usdt-bsc',
      toAssetOptionId: customId,
      amount: '1.1',
      providerId: 'pancakeswap',
      slippage: { mode: 'auto', basisPoints: 50 }
    })

    expect(quote.gas.approvalRequired).toBe(true)
    expect(quote.gas.approvalGasLimit).toBe('58145')
    expect(quote.gas.approvalFeeNative).toBe('0.0000036340625')
    expect(quote.gas.swapGasLimit).toBe('243750')
    expect(quote.gas.swapFeeNative).toBe('0.000015234375')
    expect(quote.gas.networkFeeNative).toBe('0.0000120758')
    expect(
      reviewedSwapGasLimit(
        approvalEstimate,
        reviewedSwapFeePerGas(gasPrice),
        {
          gasLimit: BigInt(quote.gas.approvalGasLimit!),
          maximumFeeWei: parseUnits(quote.gas.approvalFeeNative!, 18)
        }
      )
    ).toBe(58_145n)
    expect(() =>
      reviewedSwapGasLimit(
        approvalEstimate,
        reviewedSwapFeePerGas(gasPrice) + 1n,
        {
          gasLimit: BigInt(quote.gas.approvalGasLimit!),
          maximumFeeWei: parseUnits(quote.gas.approvalFeeNative!, 18)
        }
      )
    ).toThrow('reviewed swap gas or fee limit')
    const reviewedSwapLimit = {
      gasLimit: BigInt(quote.gas.swapGasLimit),
      maximumFeeWei: parseUnits(quote.gas.swapFeeNative!, 18)
    }
    expect(
      reviewedSwapGasLimit(
        195_000n,
        reviewedSwapFeePerGas(gasPrice),
        reviewedSwapLimit
      )
    ).toBe(243_750n)
    expect(() =>
      reviewedSwapGasLimit(
        195_001n,
        reviewedSwapFeePerGas(gasPrice),
        reviewedSwapLimit
      )
    ).toThrow('reviewed swap gas or fee limit')
  })

  it('covers measured token-input router overhead before applying the review margin', () => {
    expect(
      reviewedQuotedSwapGasLimit(152_950n, false, 'uniswap')
    ).toBe(347_438n)
    expect(
      reviewedQuotedSwapGasLimit(197_736n, false, 'pancakeswap')
    ).toBe(340_920n)
    expect(
      reviewedQuotedSwapGasLimit(152_950n, true, 'uniswap')
    ).toBe(191_188n)
  })

  it('publishes the real provider set per network through the wallet service', () => {
    const service = new SwapService(
      {} as NetworkTransport,
      {} as PublicStateStore,
      new EvmTransactionCoordinator()
    )
    const capabilities = service.getCapabilities()
    expect(capabilities.providersByNetwork).toMatchObject({
      ethereum: PROVIDERS_BY_NETWORK.ethereum,
      bsc: PROVIDERS_BY_NETWORK.bsc,
      base: PROVIDERS_BY_NETWORK.base,
      arbitrum: PROVIDERS_BY_NETWORK.arbitrum,
      polygon: PROVIDERS_BY_NETWORK.polygon,
      avalanche: PROVIDERS_BY_NETWORK.avalanche,
      optimism: PROVIDERS_BY_NETWORK.optimism,
      monad: PROVIDERS_BY_NETWORK.monad
    })
    expect(capabilities.supportedProviderIds).not.toContain('wormhole-ntt')
    expect(capabilities.supportedProviderIds).not.toContain('wormhole-wtt')
    expect(capabilities.supportedProviderIds).not.toContain('wormhole')
    expect(capabilities.supportedProviderIds).not.toContain('layerzero-oft')
    expect(capabilities.supportedProviderIds).not.toContain('axelar-gmp')
    expect(capabilities.supportedProviderIds).not.toContain('axelar-its')
    expect(capabilities.supportedProviderIds).not.toContain('mayan-wormhole')
    expect(capabilities.supportedProviderIds).not.toContain(
      'wormhole-eth-bridge'
    )
    expect(capabilities.supportedProviderIds).not.toContain(
      'wormhole-usdt-bridge'
    )
    expect(capabilities.supportedProviderIds).toEqual(
      expect.arrayContaining([
        'mayan-swift',
        'mayan-mctp',
        'stargate',
        'thorchain',
        'mayachain'
      ])
    )
    expect(capabilities.supportedProviderIds).not.toContain('chainflip')
    expect(capabilities.supportedProviderIds).not.toContain('curve')
    expect(capabilities.supportedProviderIds).not.toContain('aerodrome')
    expect(
      Object.values(capabilities.crossChainProvidersByPair ?? {}).flat()
    ).not.toEqual(
      expect.arrayContaining([
        'wormhole-ntt',
        'layerzero-oft',
        'axelar-gmp',
        'axelar-its'
      ])
    )
    service.dispose()
  })

  it('advertises only exact, cross-network pairs with complete provider identities', () => {
    const service = new SwapService(
      {} as NetworkTransport,
      {} as PublicStateStore,
      new EvmTransactionCoordinator()
    )
    const capabilities = service.getCapabilities()
    const assetIds = new Set<string>(SWAP_ASSET_OPTION_IDS)
    const assetNetworkById = new Map(
      swapAssets.map((asset) => [asset.id, asset.networkId])
    )
    const crossChainProviderIds = new Set<string>(
      CROSS_CHAIN_SWAP_PROVIDER_IDS
    )
    const advertisedProviders = new Set<string>()

    for (const [pair, providers] of Object.entries(
      capabilities.crossChainProvidersByPair ?? {}
    )) {
      const parts = pair.split('->')
      expect(parts).toHaveLength(2)
      const [fromAssetId, toAssetId] = parts
      expect(assetIds.has(fromAssetId)).toBe(true)
      expect(assetIds.has(toAssetId)).toBe(true)
      expect(fromAssetId).not.toBe(toAssetId)
      expect(assetNetworkById.get(fromAssetId)).toBeTruthy()
      expect(assetNetworkById.get(toAssetId)).toBeTruthy()
      expect(assetNetworkById.get(fromAssetId)).not.toBe(
        assetNetworkById.get(toAssetId)
      )
      expect(providers.length).toBeGreaterThan(0)
      expect(new Set(providers).size).toBe(providers.length)
      for (const providerId of providers) {
        expect(crossChainProviderIds.has(providerId)).toBe(true)
        expect(providerId).not.toBe('wormhole')
        advertisedProviders.add(providerId)
      }
    }

    const registeredCrossChainProviders = capabilities.supportedProviderIds
      .filter((providerId) => crossChainProviderIds.has(providerId))
      .sort()
    expect([...advertisedProviders].sort()).toEqual(
      registeredCrossChainProviders
    )

    const providerCatalog = new Map(
      swapProviders.map((provider) => [provider.id, provider])
    )
    for (const providerId of capabilities.supportedProviderIds) {
      const provider = providerCatalog.get(providerId)
      expect(provider, `missing provider identity for ${providerId}`).toBeTruthy()
      expect(
        provider?.artwork,
        `missing local provider artwork for ${providerId}`
      ).toBeTruthy()
    }
    service.dispose()
  })
})

describe('public-mempool EVM swap runtime', () => {
  it('marks every non-Ethereum/BSC runtime as public and network-scoped', () => {
    for (const networkId of PUBLIC_DIRECT_EVM_SWAP_NETWORK_IDS) {
      const runtime = PUBLIC_DIRECT_EVM_SWAP_RUNTIMES[networkId]
      expect(runtime.networkId).toBe(networkId)
      expect(runtime.chainId).toBe(runtime.network.chainId)
      expect(runtime.executionProtection).toEqual({
        mode: 'public-mempool',
        label: 'Public mempool · no private relay',
        failClosed: false
      })
      expect(
        getEvmSwapAssetsForNetwork(networkId).every(
          (asset) => runtime.getAsset(asset.optionId)?.networkId === networkId
        )
      ).toBe(true)
    }
  })

  it('submits only exact signed bytes and rejects an RPC hash mismatch', async () => {
    const runtime = PUBLIC_DIRECT_EVM_SWAP_RUNTIMES.base
    const rawTransaction = await new Wallet(
      `0x${'11'.repeat(32)}`
    ).signTransaction({
      chainId: runtime.chainId,
      nonce: 0,
      to: '0x2222222222222222222222222222222222222222',
      value: 1n,
      gasLimit: 21_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      type: 2
    })
    const parsedHash = Transaction.from(rawTransaction).hash!
    const broadcastTransaction = vi.fn().mockResolvedValue({ hash: parsedHash })
    await expect(
      runtime.submitRawTransaction(
        { broadcastTransaction } as unknown as JsonRpcProvider,
        rawTransaction
      )
    ).resolves.toBe(parsedHash)
    expect(broadcastTransaction).toHaveBeenCalledWith(rawTransaction)

    await expect(
      runtime.submitRawTransaction(
        {
          broadcastTransaction: vi.fn().mockResolvedValue({
            hash: `0x${'11'.repeat(32)}`
          })
        } as unknown as JsonRpcProvider,
        rawTransaction
      )
    ).rejects.toThrow(/wrong swap transaction hash/iu)
  })

  it('accepts a duplicate broadcast error only when the exact signed hash is known', async () => {
    const runtime = PUBLIC_DIRECT_EVM_SWAP_RUNTIMES.polygon
    const rawTransaction = await new Wallet(
      `0x${'33'.repeat(32)}`
    ).signTransaction({
      chainId: runtime.chainId,
      nonce: 7,
      to: '0x4444444444444444444444444444444444444444',
      value: 1n,
      gasLimit: 21_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      type: 2
    })
    const parsedHash = Transaction.from(rawTransaction).hash!
    const duplicateError = new Error('already exists')
    const getTransactionReceipt = vi.fn().mockResolvedValue(null)
    const getTransaction = vi.fn().mockResolvedValue({ hash: parsedHash })

    await expect(
      runtime.submitRawTransaction(
        {
          broadcastTransaction: vi.fn().mockRejectedValue(duplicateError),
          getTransactionReceipt,
          getTransaction
        } as unknown as JsonRpcProvider,
        rawTransaction
      )
    ).resolves.toBe(parsedHash)
    expect(getTransactionReceipt).toHaveBeenCalledWith(parsedHash)
    expect(getTransaction).toHaveBeenCalledWith(parsedHash)

    await expect(
      runtime.submitRawTransaction(
        {
          broadcastTransaction: vi.fn().mockRejectedValue(duplicateError),
          getTransactionReceipt: vi.fn().mockResolvedValue(null),
          getTransaction: vi.fn().mockResolvedValue(null)
        } as unknown as JsonRpcProvider,
        rawTransaction
      )
    ).rejects.toBe(duplicateError)
  })
})
