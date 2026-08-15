import { Keypair } from '@solana/web3.js'
import { describe, expect, it } from 'vitest'

import { RaydiumSwapAdapter } from '../src/main/swap/raydiumAdapter'
import { getSolanaSwapAsset } from '../src/main/swap/solanaSwapConfig'
import { createSolanaConnection } from '../src/main/wallet/solanaRpc'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

describe.skipIf(process.env.ARX_RAYDIUM_LIVE !== '1')(
  'Raydium mainnet read-only conformance',
  () => {
    it('quotes the exact USDT to SOL route through the injected transport', async () => {
      const transport = createLiveProxyTransport()
      const connection = createSolanaConnection(
        transport,
        'solana'
      )
      const owner = Keypair.generate().publicKey.toBase58()
      const fromAsset = getSolanaSwapAsset('usdt-solana')!
      const toAsset = getSolanaSwapAsset('sol-solana')!
      const adapter = new RaydiumSwapAdapter(transport)
      const quote = await adapter.quoteExactInput(
        connection,
        owner,
        fromAsset,
        toAsset,
        10_000_000n
      )
      expect(quote.amountOut).toBeGreaterThan(0n)
      expect(quote.route.poolAddresses.length).toBeGreaterThanOrEqual(1)
      expect(quote.route.poolAddresses.length).toBeLessThanOrEqual(2)
      expect(quote.protocolFeeBasisPoints).toBeGreaterThan(0)
    }, 180_000)
  }
)
