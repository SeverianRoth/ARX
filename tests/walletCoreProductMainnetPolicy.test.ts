import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  BLOCKED_CHAIN_ACCOUNT_DERIVER,
  type ChainAdapter
} from '../src/main/chains/foundation/adapter'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import { createWalletChainRegistry } from '../src/main/wallet/chainRuntimeRegistry'

describe('product-chain mainnet broadcast policy', () => {
  let registry: Awaited<ReturnType<typeof createWalletChainRegistry>>

  beforeAll(async () => {
    registry = await createWalletChainRegistry(
      BLOCKED_NETWORK_TRANSPORT,
      BLOCKED_CHAIN_ACCOUNT_DERIVER
    )
  }, 30_000)

  afterAll(() => {
    registry.dispose()
  })

  it.each([
    ['ton', 'ton-mainnet'],
    ['xrp', 'xrp-mainnet'],
    ['sui', 'sui-mainnet'],
    ['stellar', 'stellar-mainnet'],
    ['aptos', 'aptos-mainnet'],
    ['thorchain', 'thorchain-mainnet'],
    ['mayachain', 'mayachain-mainnet'],
    ['dogecoin', 'dogecoin-mainnet'],
    ['litecoin', 'litecoin-mainnet'],
    ['bitcoin-cash', 'bitcoin-cash-mainnet']
  ] as const)(
    'admits %s mainnet policy but rejects a malformed signed transaction before network access',
    async (chainId, networkId) => {
      const adapter = (await registry.getAdapter(chainId)) as ChainAdapter
      const fake = {
        prepared: { chainId, networkId },
        signed: { chainId, networkId }
      }
      let caught: unknown
      try {
        await adapter.broadcastPrepared(fake as never)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeDefined()
      expect(caught).not.toMatchObject({ code: 'network_policy_violation' })
    },
    30_000
  )
})
