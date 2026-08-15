import { ACCOUNT_SIZE } from '@solana/spl-token'
import { Keypair } from '@solana/web3.js'
import { describe, expect, it } from 'vitest'

import { OrcaWhirlpoolAdapter } from '../src/main/swap/orcaWhirlpoolAdapter'
import { getSolanaSwapAsset } from '../src/main/swap/solanaSwapConfig'
import {
  attachSolanaArxFee,
  createSolanaArxFeePlan,
  validatePreparedTransaction
} from '../src/main/swap/solanaSwapService'
import { createSolanaConnection } from '../src/main/wallet/solanaRpc'
import { createLiveProxyTransport } from './helpers/liveProxyTransport'

describe.skipIf(process.env.ARX_ORCA_LIVE !== '1')(
  'Orca mainnet read-only conformance',
  () => {
    it('quotes and builds an exact unsigned SOL to USDT route through the injected transport', async () => {
      const connection = createSolanaConnection(
        createLiveProxyTransport(),
        'solana'
      )
      const owner = Keypair.generate().publicKey.toBase58()
      const fromAsset = getSolanaSwapAsset('sol-solana')!
      const toAsset = getSolanaSwapAsset('usdt-solana')!
      const adapter = new OrcaWhirlpoolAdapter()
      const grossAmountIn = 100_000_000n
      const arxFee = await createSolanaArxFeePlan(
        connection,
        fromAsset,
        grossAmountIn
      )
      const quote = await adapter.quoteExactInput(
        connection,
        owner,
        fromAsset,
        toAsset,
        grossAmountIn - arxFee.feeAmount
      )
      const amountOutMinimum = (quote.amountOut * 9_950n) / 10_000n
      const priorityFeeLamports = 1_000
      const prepared = attachSolanaArxFee(
        await adapter.prepare({
          connection,
          owner,
          quote,
          amountOutMinimum,
          slippageBasisPoints: 50,
          priorityFeeLamports
        }),
        arxFee
      )
      const temporaryAccountRentLamports = BigInt(
        await connection.getMinimumBalanceForRentExemption(
          ACCOUNT_SIZE,
          'confirmed'
        )
      )

      expect(prepared.route.poolAddresses.length).toBeGreaterThanOrEqual(1)
      expect(prepared.route.poolAddresses.length).toBeLessThanOrEqual(2)
      expect(prepared.amountOutQuoted).toBeGreaterThanOrEqual(amountOutMinimum)
      if (process.env.ARX_ORCA_REQUIRE_TWO_HOP === '1') {
        expect(prepared.route.poolAddresses).toHaveLength(2)
      }
      expect(() =>
        validatePreparedTransaction(prepared, {
          temporaryAccountRentLamports,
          priorityFeeLamports
        })
      ).not.toThrow()

      if (prepared.route.poolAddresses.length === 2) {
        expect(prepared.route.aToBByHop).toHaveLength(2)
        expect(prepared.route.intermediateMint).toBeTruthy()
        expect(prepared.route.tickArrayAddressesByHop).toHaveLength(2)
        expect(prepared.route.oracleAddresses).toHaveLength(2)
        expect(prepared.route.poolVaultAddresses).toHaveLength(4)
        expect(prepared.route.sqrtPriceLimits).toHaveLength(2)
      }
    }, 120_000)
  }
)
