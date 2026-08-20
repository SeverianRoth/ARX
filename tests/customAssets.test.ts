import { describe, expect, it, vi } from 'vitest'

import {
  applyCurrentAssetBranding,
  createCustomEvmNativeAsset,
  CustomAssetInspector,
  ensureCustomEvmNativeAssets,
  GRAM_ETHEREUM_WRAPPED_CONTRACT,
  loadTrustWalletAssetLogo,
  trustWalletAssetLogoUrl
} from '../src/main/wallet/customAssets'
import {
  customAssetFeePresentation,
  customAssetNativeBalanceId
} from '../src/main/wallet/customAssetOperations'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import type { NetworkTransport } from '../src/main/network/transport'
import { XRP_NETWORKS } from '../src/main/chains/xrp/types'
import type {
  CustomAssetDefinition,
  CustomEvmNetworkDefinition
} from '../src/shared/assets'
import type { EvmWalletNetworkId } from '../src/shared/wallet'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

function ethereumAsset(
  networkId: EvmWalletNetworkId = 'ethereum'
): CustomAssetDefinition {
  return {
    id: 'custom-aaaaaaaaaaaaaaaaaaaaaaaa',
    protocol: 'evm-erc20',
    networkId,
    networkName: networkId === 'ethereum' ? 'Ethereum' : networkId,
    environment: 'mainnet',
    adapterAssetId: 'evm:erc20:0x0000000000000000000000000000000000000001',
    name: 'Example',
    symbol: 'EX',
    decimals: 18,
    accent: '#006efe',
    createdAt: '2026-08-02T00:00:00.000Z',
    metadata: {
      contractAddress: '0x0000000000000000000000000000000000000001'
    }
  }
}

function logoTransport(
  response: Response,
  fetchSpy = vi.fn(async () => response)
): { transport: NetworkTransport; fetchSpy: typeof fetchSpy } {
  return {
    transport: {
      fetch: fetchSpy,
      getEthersUrl: async () => {
        throw new Error('Unexpected ethers request')
      },
      connectTls: async () => {
        throw new Error('Unexpected TLS request')
      }
    },
    fetchSpy
  }
}

describe('custom asset inspection', () => {
  const inspector = new CustomAssetInspector(BLOCKED_NETWORK_TRANSPORT)

  it('applies current Gram branding only to the exact Ethereum bridge contract', () => {
    const legacy: CustomAssetDefinition = {
      ...ethereumAsset(),
      adapterAssetId: `evm:erc20:${GRAM_ETHEREUM_WRAPPED_CONTRACT.toLowerCase()}`,
      name: 'Wrapped TON Coin',
      symbol: 'TONCOIN',
      metadata: { contractAddress: GRAM_ETHEREUM_WRAPPED_CONTRACT }
    }
    const branded = applyCurrentAssetBranding(legacy)

    expect(branded).toMatchObject({
      name: 'Gram',
      symbol: 'GRAM',
      accent: '#30A1F5',
      metadata: {
        contractAddress: GRAM_ETHEREUM_WRAPPED_CONTRACT,
        displayBrand: 'gram',
        onChainName: 'Wrapped TON Coin',
        onChainSymbol: 'TONCOIN'
      }
    })
    expect(applyCurrentAssetBranding(branded)).toBe(branded)

    const lookalike: CustomAssetDefinition = {
      ...legacy,
      metadata: {
        contractAddress: '0x0000000000000000000000000000000000000001'
      }
    }
    expect(applyCurrentAssetBranding(lookalike)).toBe(lookalike)
  })

  it('builds a deterministic Stellar identity from code plus issuer', async () => {
    const issuer =
      'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
    const first = await inspector.inspect({
      protocol: 'stellar-issued',
      networkId: 'stellar-mainnet',
      assetCode: 'ARX',
      issuer
    })
    const second = await inspector.inspect({
      protocol: 'stellar-issued',
      networkId: 'stellar-mainnet',
      assetCode: 'ARX',
      issuer
    })

    expect(first.asset.id).toBe(second.asset.id)
    expect(first.asset).toMatchObject({
      protocol: 'stellar-issued',
      adapterAssetId: `stellar:ARX:${issuer}`,
      symbol: 'ARX',
      decimals: 7
    })
  })

  it('canonicalizes XRP issued-currency identity without a network request', async () => {
    const issuer = XRP_NETWORKS['xrp-mainnet'].rlusdIssuer
    const inspected = await inspector.inspect({
      protocol: 'xrp-issued',
      networkId: 'xrp-mainnet',
      currencyCode: 'USD',
      issuer
    })

    expect(inspected.asset).toMatchObject({
      protocol: 'xrp-issued',
      adapterAssetId: `xrp:issued:USD:${issuer}`,
      symbol: 'USD',
      decimals: 81
    })
  })

  it('canonicalizes a TON Jetton master and keeps user metadata visibly custom', async () => {
    const inspected = await inspector.inspect({
      protocol: 'ton-jetton',
      networkId: 'ton-mainnet',
      masterAddress:
        '0:0000000000000000000000000000000000000000000000000000000000000000',
      name: 'Custom Jetton',
      symbol: 'CJT',
      decimals: 9
    })

    expect(inspected.asset).toMatchObject({
      protocol: 'ton-jetton',
      adapterAssetId:
        'ton:jetton:0:0000000000000000000000000000000000000000000000000000000000000000',
      name: 'Custom Jetton',
      symbol: 'CJT',
      decimals: 9
    })
  })

  it('rejects credential-bearing or non-HTTPS custom EVM RPC configuration before networking', async () => {
    await expect(
      inspector.inspect({
        protocol: 'evm-erc20',
        network: {
          kind: 'custom',
          definition: {
            name: 'Unsafe chain',
            rpcUrl: 'http://127.0.0.1:8545',
            chainId: 1337,
            nativeSymbol: 'ETH',
            explorerUrl: 'https://example.com'
          }
        },
        contractAddress: '0x0000000000000000000000000000000000000001'
      })
    ).rejects.toThrow('credential-free HTTPS origin')
  })

  it('rejects path-based custom EVM API keys before networking', async () => {
    await expect(
      inspector.inspect({
        protocol: 'evm-erc20',
        network: {
          kind: 'custom',
          definition: {
            name: 'Path-key chain',
            rpcUrl: 'https://example.com/v1/private-api-key',
            chainId: 1_337,
            nativeSymbol: 'ETH',
            explorerUrl: 'https://explorer.example.com'
          }
        },
        contractAddress: '0x0000000000000000000000000000000000000001'
      })
    ).rejects.toThrow('credential-free HTTPS origin')
  })

  it('rejects custom EVM networks that reuse any reviewed built-in chain ID', async () => {
    await expect(
      inspector.inspect({
        protocol: 'evm-erc20',
        network: {
          kind: 'custom',
          definition: {
            name: 'Fake Ethereum',
            rpcUrl: 'https://example.com/rpc',
            chainId: 1,
            nativeSymbol: 'ETH',
            explorerUrl: 'https://example.com/explorer'
          }
        },
        contractAddress: '0x0000000000000000000000000000000000000001'
      })
    ).rejects.toThrow(/belongs to Ethereum/iu)
  })

  it('loads a bounded PNG logo through the injected proxy transport', async () => {
    const response = new Response(ONE_PIXEL_PNG, {
      status: 200,
      headers: { 'content-type': 'image/png' }
    })
    const { transport, fetchSpy } = logoTransport(response)
    const asset = ethereumAsset()

    await expect(loadTrustWalletAssetLogo(transport, asset)).resolves.toBe(
      `data:image/png;base64,${ONE_PIXEL_PNG.toString('base64')}`
    )
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://raw.githubusercontent.com/trustwallet/assets/1ff4fcdb33e835bb537db56d9e6f0821918df52f/blockchains/ethereum/assets/0x0000000000000000000000000000000000000001/logo.png',
      expect.objectContaining({ redirect: 'error' })
    )
  })

  it('skips unsupported Trust Wallet namespaces and rejects non-PNG data', async () => {
    expect(trustWalletAssetLogoUrl(ethereumAsset('hyperevm'))).toBeUndefined()

    const response = new Response('<svg></svg>', {
      status: 200,
      headers: { 'content-type': 'image/svg+xml' }
    })
    const { transport } = logoTransport(response)
    await expect(
      loadTrustWalletAssetLogo(transport, ethereumAsset())
    ).resolves.toBeUndefined()
  })

  it('maps every new built-in EVM token to its native gas asset and reviewed logo namespace', () => {
    const cases = [
      ['arbitrum', 'eth', 'ETH', 'arbitrum'],
      ['polygon', 'pol', 'POL', 'polygon'],
      ['avalanche', 'avax', 'AVAX', 'avalanchec'],
      ['optimism', 'eth', 'ETH', 'optimism'],
      ['hyperevm', 'hype', 'HYPE', undefined],
      ['plasma', 'xpl', 'XPL', 'plasma'],
      ['monad', 'mon', 'MON', 'monad']
    ] as const

    for (const [networkId, nativeAssetId, nativeSymbol, logoNamespace] of cases) {
      const asset = ethereumAsset(networkId)
      expect(customAssetNativeBalanceId(asset)).toBe(nativeAssetId)
      expect(customAssetFeePresentation(asset)).toEqual({
        feeDecimals: 18,
        feeSymbol: nativeSymbol
      })
      const logoUrl = trustWalletAssetLogoUrl(asset)
      if (logoNamespace) {
        expect(logoUrl).toContain(`/blockchains/${logoNamespace}/assets/`)
      } else {
        expect(logoUrl).toBeUndefined()
      }
    }
  })

  it('materializes a saved custom EVM network as a deterministic native coin', () => {
    const network: CustomEvmNetworkDefinition = {
      id: 'custom-evm-111111111111111111111111',
      name: 'Gnosis',
      rpcUrl: 'https://rpc.gnosischain.com',
      chainId: 100,
      nativeSymbol: 'xDAI',
      explorerUrl: 'https://gnosisscan.io',
      supportsEip1559: true,
      createdAt: '2030-01-01T00:00:00.000Z'
    }
    const native = createCustomEvmNativeAsset(network)
    expect(native).toMatchObject({
      protocol: 'evm-native',
      networkId: network.id,
      adapterAssetId: 'evm:native:100',
      name: 'xDAI',
      symbol: 'xDAI',
      decimals: 18,
      createdAt: network.createdAt,
      metadata: { chainId: '100' }
    })
    const repaired = ensureCustomEvmNativeAssets({
      version: 1,
      hiddenAssetIds: [],
      customAssets: [],
      customEvmNetworks: [network]
    })
    expect(repaired.customAssets).toEqual([native])
    expect(ensureCustomEvmNativeAssets(repaired)).toBe(repaired)
    expect(customAssetNativeBalanceId(native, network)).toBeUndefined()
    expect(customAssetFeePresentation(native, network)).toEqual({
      feeDecimals: 18,
      feeSymbol: 'xDAI'
    })
    expect(trustWalletAssetLogoUrl(native)).toBe(
      'https://raw.githubusercontent.com/trustwallet/assets/1ff4fcdb33e835bb537db56d9e6f0821918df52f/blockchains/xdai/info/logo.png'
    )
  })

  it('loads the pinned Gnosis native logo and rejects unreviewed custom chain logos', async () => {
    const gnosisNetwork: CustomEvmNetworkDefinition = {
      id: 'custom-evm-111111111111111111111111',
      name: 'Gnosis',
      rpcUrl: 'https://rpc.gnosischain.com',
      chainId: 100,
      nativeSymbol: 'xDAI',
      explorerUrl: 'https://gnosisscan.io',
      supportsEip1559: true,
      createdAt: '2030-01-01T00:00:00.000Z'
    }
    const response = new Response(ONE_PIXEL_PNG, {
      status: 200,
      headers: { 'content-type': 'image/png' }
    })
    const { transport, fetchSpy } = logoTransport(response)
    await expect(
      loadTrustWalletAssetLogo(
        transport,
        createCustomEvmNativeAsset(gnosisNetwork)
      )
    ).resolves.toBe(
      `data:image/png;base64,${ONE_PIXEL_PNG.toString('base64')}`
    )
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://raw.githubusercontent.com/trustwallet/assets/1ff4fcdb33e835bb537db56d9e6f0821918df52f/blockchains/xdai/info/logo.png',
      expect.objectContaining({ redirect: 'error' })
    )

    expect(
      trustWalletAssetLogoUrl(
        createCustomEvmNativeAsset({
          ...gnosisNetwork,
          id: 'custom-evm-222222222222222222222222',
          chainId: 12_345,
          nativeSymbol: 'TEST'
        })
      )
    ).toBeUndefined()
  })
})
