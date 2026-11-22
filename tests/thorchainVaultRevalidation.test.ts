import { afterEach, describe, expect, it, vi } from 'vitest'

import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import { getThorchainAsset, type ThorchainChain } from '../src/main/swap/thorchainConfig'
import { ThorchainMcpVerifier } from '../src/main/swap/thorchainMcpVerifier'
import { ThorchainRuntime, type ThorchainNodeClient } from '../src/main/swap/thorchainRuntime'

const VAULT = '0x2222222222222222222222222222222222222222'
const ROUTER = '0x3333333333333333333333333333333333333333'
const BCH_VAULT = 'qpk05r5kcd8uuzwqunn8rlx5xvuvzjqju5rch3tc0u'
const NOW = 1_794_744_000_000

function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  const inbounds = [
    { chain: 'BSC', address: VAULT, router: ROUTER },
    { chain: 'ETH', address: VAULT, router: ROUTER },
    { chain: 'BCH', address: `bitcoincash:${BCH_VAULT}` }
  ]
  const client = {
    getSwapQuote: vi.fn(async () => ({ fees: { affiliate: '1' } })),
    getInboundAddresses: vi.fn(async () => inbounds),
    getPools: vi.fn(async () => [
      'BSC.USDT-0X55D398326F99059FF775485246999027B3197955',
      'ETH.ETH', 'BCH.BCH', 'BTC.BTC'
    ].map(asset => ({ asset }))),
    getQueue: vi.fn(async () => ({})),
    getLastBlock: vi.fn(async () => []),
    getMimir: vi.fn(async () => ({})),
    getTxData: vi.fn(),
    getTxDetail: vi.fn()
  } as unknown as ThorchainNodeClient
  vi.spyOn(ThorchainMcpVerifier.prototype, 'verify').mockImplementation(async input => ({
    chain: input.sourceAsset.chain,
    inboundAddress: input.sourceAsset.chain === 'BCH' ? BCH_VAULT : VAULT,
    ...(input.sourceAsset.sourceKind === 'evm' ? { router: ROUTER } : {}),
    verifiedUntil: Date.now() + 60_000
  }))
  const runtime = new ThorchainRuntime(
    [{ endpoint: 'https://primary.example', client }],
    BLOCKED_NETWORK_TRANSPORT
  )
  async function quote(chain: ThorchainChain) {
    const optionId = chain === 'BCH' ? 'bch-bitcoin-cash' : chain === 'ETH' ? 'eth-ethereum' : 'usdt-bsc'
    return runtime.quote({
      sourceAsset: getThorchainAsset(optionId)!,
      destinationAsset: getThorchainAsset('btc-bitcoin')!,
      amountThorAtomic: 1_000_000_000n,
      destinationAddress: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
      liquidityToleranceBasisPoints: 50
    })
  }
  return { runtime, inbounds, quote }
}

afterEach(() => vi.restoreAllMocks())

describe('THORChain pre-send vault revalidation', () => {
  it('accepts the same BCH cashaddr with the registry prefix and quote shorthand', async () => {
    const { runtime, quote } = fixture()
    await quote('BCH')
    await expect(runtime.inboundAddresses('BCH')).resolves.toHaveLength(1)
  })

  it('revalidates BSC USDT after a BCH quote in the same runtime', async () => {
    const { runtime, quote } = fixture()
    await quote('BCH')
    await quote('BSC')
    await expect(runtime.inboundAddresses('BSC')).resolves.toHaveLength(1)
  })

  it('does not let an unrelated rotated ETH vault block a fresh BSC quote', async () => {
    const { runtime, quote, inbounds } = fixture()
    await quote('ETH')
    inbounds[1].address = '0x4444444444444444444444444444444444444444'
    await quote('BSC')
    await expect(runtime.inboundAddresses('BSC')).resolves.toHaveLength(1)
  })

  it.each(['address', 'router'] as const)('still rejects a changed BSC %s', async field => {
    const { runtime, quote, inbounds } = fixture()
    await quote('BSC')
    inbounds[0][field] = '0x4444444444444444444444444444444444444444'
    await expect(runtime.inboundAddresses('BSC')).rejects.toThrow('THORChain live vault changed after verification')
  })

  it('requires a fresh verification for BSC even when another chain is fresh', async () => {
    const { runtime, quote } = fixture()
    await quote('BSC')
    vi.mocked(Date.now).mockReturnValue(NOW + 60_001)
    await quote('ETH')
    await expect(runtime.inboundAddresses('BSC')).rejects.toThrow('THORChain requires a fresh independently verified quote')
  })
})
