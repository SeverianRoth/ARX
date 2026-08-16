import {
  getAddress,
  getBytes,
  keccak256,
  toUtf8Bytes,
  Transaction,
  type TransactionRequest
} from 'ethers'
import { describe, expect, it } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import { BLOCKED_CHAIN_ACCOUNT_DERIVER } from '../src/main/chains/foundation/adapter'
import type { VerifiedPreparedTransaction } from '../src/main/chains/foundation/preparedTransaction'
import { createChainTransport } from '../src/main/chains/foundation/transport'
import { selectEvmFees } from '../src/main/wallet/evmFees'
import {
  assertEvmBroadcastEnabled,
  EVM_NETWORK_IDS,
  EVM_NETWORKS,
  getEvmNetworkConfig,
  isEvmBroadcastEnabled
} from '../src/main/wallet/evmNetworks'
import { signEvmTransaction } from '../src/main/wallet/evmSigning'
import { createEvmChainAdapter } from '../src/main/wallet/evmTransactions'
import { walletNetworksForAsset } from '../src/main/wallet/portfolio'

const EXPECTED_CHAIN_IDS = {
  ethereum: 1,
  bsc: 56,
  base: 8_453,
  arbitrum: 42_161,
  polygon: 137,
  avalanche: 43_114,
  optimism: 10,
  hyperevm: 999,
  plasma: 9_745,
  monad: 143
} as const

describe('typed EVM network matrix', () => {
  it('derives wallet token networks from the canonical EVM registry', () => {
    expect(walletNetworksForAsset('usdt')).toEqual([
      'ethereum',
      'bsc',
      'base',
      'arbitrum',
      'polygon',
      'avalanche',
      'optimism',
      'plasma',
      'tron-mainnet',
      'solana'
    ])
    expect(walletNetworksForAsset('pol')).toEqual(['polygon'])
  })

  it('contains every ledger-approved network with unique exact chain IDs', () => {
    expect(EVM_NETWORK_IDS).toEqual(Object.keys(EXPECTED_CHAIN_IDS))
    expect(
      Object.fromEntries(
        EVM_NETWORK_IDS.map((networkId) => [
          networkId,
          EVM_NETWORKS[networkId].chainId
        ])
      )
    ).toEqual(EXPECTED_CHAIN_IDS)
    expect(
      new Set(EVM_NETWORK_IDS.map((id) => EVM_NETWORKS[id].chainId)).size
    ).toBe(EVM_NETWORK_IDS.length)
  })

  it('enables every configured EVM mainnet', () => {
    for (const networkId of EVM_NETWORK_IDS) {
      const network = EVM_NETWORKS[networkId]
      expect(network.environment).toBe('mainnet')
      expect(isEvmBroadcastEnabled(network)).toBe(true)
      expect(network.broadcastPolicy).toBe('enabled-mainnet')
      expect(() => assertEvmBroadcastEnabled(network)).not.toThrow()
    }
  })

  it('keeps malformed prepared mainnet transactions behind verification before any network request', async () => {
    let networkCalls = 0
    const forbiddenTransport: NetworkTransport = {
      fetch: async () => {
        networkCalls += 1
        throw new Error('Mainnet guard was bypassed')
      },
      getEthersUrl: async () => {
        networkCalls += 1
        throw new Error('Mainnet guard was bypassed')
      },
      connectTls: async () => {
        networkCalls += 1
        throw new Error('Mainnet guard was bypassed')
      }
    }
    const adapter = createEvmChainAdapter({
      transport: createChainTransport(forbiddenTransport),
      deriver: BLOCKED_CHAIN_ACCOUNT_DERIVER,
      now: Date.now
    })
    for (const networkId of EVM_NETWORK_IDS.filter(
      (id) => EVM_NETWORKS[id].environment === 'mainnet'
    )) {
      await expect(
        adapter.broadcastPrepared({
          prepared: { networkId },
          signed: {}
        } as VerifiedPreparedTransaction)
      ).rejects.toThrow()
    }
    expect(networkCalls).toBe(0)
  })

  it('registers every reviewed EVM network in the wallet runtime', () => {
    expect(
      EVM_NETWORK_IDS.filter(
        (networkId) =>
          EVM_NETWORKS[networkId].walletIntegration === 'active'
      )
    ).toEqual(EVM_NETWORK_IDS)
    expect(getEvmNetworkConfig('arbitrum')?.walletIntegration).toBe('active')
    expect(getEvmNetworkConfig('solana')).toBeUndefined()
    expect(getEvmNetworkConfig('toString')).toBeUndefined()
  })

  it('keeps security policy and endpoint metadata immutable at runtime', () => {
    expect(Object.isFrozen(EVM_NETWORKS)).toBe(true)
    expect(Object.isFrozen(EVM_NETWORKS.ethereum)).toBe(true)
    expect(Object.isFrozen(EVM_NETWORKS.ethereum.rpcEndpoints)).toBe(true)
    expect(Object.isFrozen(EVM_NETWORKS.ethereum.fees)).toBe(true)
    expect(Object.isFrozen(EVM_NETWORKS.ethereum.tokens)).toBe(true)
  })

  it('contains only credential-free HTTPS RPCs and valid token contracts', () => {
    for (const networkId of EVM_NETWORK_IDS) {
      const network = EVM_NETWORKS[networkId]
      expect(network.rpcEndpoints.length).toBeGreaterThan(0)
      expect(network.rpcUrls).toEqual(
        network.rpcEndpoints.map((endpoint) => endpoint.url)
      )

      for (const endpoint of network.rpcEndpoints) {
        const url = new URL(endpoint.url)
        expect(url.protocol).toBe('https:')
        expect(url.username).toBe('')
        expect(url.password).toBe('')
        expect(url.search).toBe('')
        expect(endpoint.authentication).toBe('none')
      }

      for (const indexer of network.historyIndexers) {
        const url = new URL(indexer.url)
        expect(url.protocol).toBe('https:')
        expect(url.username).toBe('')
        expect(url.password).toBe('')
        expect(url.search).toBe('')
        expect(url.pathname).toBe('/')
        expect(indexer).toMatchObject({
          kind: 'blockscout-v2',
          authentication: 'none'
        })
      }

      for (const configuredToken of Object.values(network.tokens)) {
        if (!configuredToken) continue
        expect(getAddress(configuredToken.address)).toBe(configuredToken.address)
        expect(configuredToken.decimals).toBeGreaterThanOrEqual(0)
      }
    }
    expect(EVM_NETWORKS.bsc.rpcUrls).toContain(
      'https://bsc-rpc.publicnode.com'
    )
    expect(EVM_NETWORKS.ethereum.rpcUrls).toEqual([
      'https://ethereum-rpc.publicnode.com',
      'https://public.1rpc.io/eth',
      'https://eth-mainnet.g.alchemy.com/public'
    ])
    expect(EVM_NETWORKS.ethereum.rpcUrls).not.toContain(
      'https://cloudflare-eth.com'
    )
  })

  it('records reviewed keyless history coverage without inventing BSC support', () => {
    expect(
      Object.fromEntries(
        EVM_NETWORK_IDS.map((networkId) => [
          networkId,
          EVM_NETWORKS[networkId as keyof typeof EVM_NETWORKS].historyIndexers.map(
            (indexer) => indexer.url
          )
        ])
      )
    ).toEqual({
      ethereum: ['https://eth.blockscout.com'],
      bsc: [],
      base: ['https://base.blockscout.com'],
      arbitrum: ['https://arbitrum.blockscout.com'],
      polygon: ['https://polygon.blockscout.com'],
      avalanche: [],
      optimism: ['https://optimism.blockscout.com'],
      hyperevm: [],
      plasma: [],
      monad: []
    })
  })

  it('records chain-specific fee accounting and swap enablement', () => {
    expect(EVM_NETWORKS.bsc.fees.preferredEnvelope).toBe('legacy')
    expect(EVM_NETWORKS.base.fees.accounting).toBe('op-stack-l1-data')
    expect(EVM_NETWORKS.optimism.fees.previewCoverage).toBe(
      'maximum-execution-only'
    )
    expect(EVM_NETWORKS.arbitrum.fees.accounting).toBe(
      'arbitrum-provider-composite'
    )
    expect(EVM_NETWORKS.monad.fees.accounting).toBe(
      'monad-gas-limit-charged'
    )
    expect(
      EVM_NETWORK_IDS.filter(
        (id) => EVM_NETWORKS[id].swapExecution !== 'disabled-unverified'
      )
    ).toEqual([
      'ethereum',
      'bsc',
      'base',
      'arbitrum',
      'polygon',
      'avalanche',
      'optimism',
      'hyperevm',
      'plasma',
      'monad'
    ])
    expect(EVM_NETWORKS.bsc.tokens.usdt?.canonicality).toBe(
      'third-party-bridge'
    )
    expect(EVM_NETWORKS.plasma.tokens.usdt?.canonicality).toBe(
      'canonical-bridge'
    )
  })
})

describe('EVM fee policy and deterministic serialization', () => {
  const baseRequest: TransactionRequest = {
    chainId: EVM_NETWORKS.ethereum.chainId,
    nonce: 7,
    to: '0x1111111111111111111111111111111111111111',
    value: 123_456_789n
  }

  it('selects and caps EIP-1559 fees from typed network policy', () => {
    const selected = selectEvmFees(
      EVM_NETWORKS.ethereum.fees,
      baseRequest,
      21_000n,
      {
        gasPrice: 25_000_000_000n,
        maxFeePerGas: 30_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n
      }
    )

    expect(selected).toMatchObject({
      envelope: 'eip1559',
      maximumFee: 630_000_000_000_000n,
      transaction: {
        type: 2,
        gasLimit: 21_000n,
        maxFeePerGas: 30_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n
      }
    })
  })

  it('uses legacy gasPrice on BSC even if type-2 fields are also returned', () => {
    const selected = selectEvmFees(
      EVM_NETWORKS.bsc.fees,
      { ...baseRequest, chainId: EVM_NETWORKS.bsc.chainId },
      21_000n,
      {
        gasPrice: 3_000_000_000n,
        maxFeePerGas: 30_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n
      }
    )

    expect(selected).toMatchObject({
      envelope: 'legacy',
      maximumFee: 63_000_000_000_000n,
      transaction: {
        type: 0,
        gasLimit: 21_000n,
        gasPrice: 3_000_000_000n
      }
    })
  })

  it('removes incompatible caller fee fields before selecting an envelope', () => {
    const selected = selectEvmFees(
      EVM_NETWORKS.ethereum.fees,
      {
        ...baseRequest,
        type: 0,
        gasLimit: 1n,
        gasPrice: 1n
      },
      21_000n,
      {
        gasPrice: 25_000_000_000n,
        maxFeePerGas: 30_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n
      }
    )

    expect(selected.transaction).not.toHaveProperty('gasPrice')
    expect(selected.transaction).toMatchObject({
      type: 2,
      gasLimit: 21_000n,
      maxFeePerGas: 30_000_000_000n,
      maxPriorityFeePerGas: 2_000_000_000n
    })
  })

  it('rejects contradictory or unsupported fee data', () => {
    expect(() =>
      selectEvmFees(EVM_NETWORKS.ethereum.fees, baseRequest, 21_000n, {
        gasPrice: null,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 2n
      })
    ).toThrow(/invalid EIP-1559/u)
    expect(() =>
      selectEvmFees(EVM_NETWORKS.bsc.fees, baseRequest, 21_000n, {
        gasPrice: null,
        maxFeePerGas: 10n,
        maxPriorityFeePerGas: 1n
      })
    ).toThrow(/supported gas price/u)
  })

  it('matches fixed Ethereum type-2 and BSC legacy signed bytes', async () => {
    const privateKey = getBytes(
      keccak256(
        toUtf8Bytes('ARX deterministic EVM signing vector - never fund')
      )
    )
    try {
      const ethereumSigned = await signEvmTransaction(
        EVM_NETWORKS.ethereum,
        {
          ...baseRequest,
          type: 2,
          gasLimit: 21_000n,
          maxFeePerGas: 30_000_000_000n,
          maxPriorityFeePerGas: 2_000_000_000n
        },
        privateKey
      )
      expect(ethereumSigned).toBe(
        '0x02f86f010784773594008506fc23ac0082520894111111111111111111111111111111111111111184075bcd1580c001a05aa8011dca26f2e832f9ee480528281e0b614a85aed77b3f96f25826904b1ab2a03681f564f6970f8657df0fbdcc84e418747ace17c5884081b3372283637d483b'
      )
      expect(Transaction.from(ethereumSigned).chainId).toBe(1n)

      const bscSigned = await signEvmTransaction(
        EVM_NETWORKS.bsc,
        {
          type: 0,
          chainId: EVM_NETWORKS.bsc.chainId,
          nonce: 9,
          to: '0x2222222222222222222222222222222222222222',
          value: 987_654_321n,
          gasLimit: 21_000n,
          gasPrice: 3_000_000_000n
        },
        privateKey
      )
      expect(bscSigned).toBe(
        '0xf8680984b2d05e00825208942222222222222222222222222222222222222222843ade68b1808194a0bdb024a9472d3570b763f0930e776c8c201d27c2a4f943d74a4bf1ab05274c9ca070ced09c8cbdb445cae18386e1ac702b97c88a5494c5a0ef7062e7ec05ebe126'
      )
      expect(Transaction.from(bscSigned).chainId).toBe(56n)
    } finally {
      privateKey.fill(0)
    }
  })

  it('rejects signing when transaction and selected network disagree', async () => {
    const privateKey = getBytes(
      keccak256(toUtf8Bytes('ARX wrong-chain rejection vector - never fund'))
    )
    try {
      await expect(
        signEvmTransaction(
          EVM_NETWORKS.ethereum,
          { ...baseRequest, chainId: EVM_NETWORKS.bsc.chainId },
          privateKey
        )
      ).rejects.toThrow(/does not match Ethereum/u)
    } finally {
      privateKey.fill(0)
    }
  })
})
