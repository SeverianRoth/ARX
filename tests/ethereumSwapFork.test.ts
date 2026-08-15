import {
  Contract,
  formatUnits,
  getAddress,
  Interface,
  JsonRpcProvider,
  keccak256,
  toUtf8Bytes,
  Wallet,
  type TransactionRequest
} from 'ethers'
import { describe, expect, it } from 'vitest'

import {
  ETHEREUM_SWAP_DEPLOYMENT,
  getEthereumSwapAsset
} from '../src/main/swap/ethereumSwapConfig'
import { EthereumUniswapAdapter } from '../src/main/swap/ethereumUniswapAdapter'
import type { EthereumVenueQuote } from '../src/main/swap/ethereumSwapTypes'
import { getV2ExactInputAmountOut } from '../src/main/swap/ethereumSwapUtils'
import { applySlippage } from '../src/main/swap/uniswapV3Math'

const RUN_FORK = process.env.ARX_ETHEREUM_SWAP_FORK === '1'
const FORK_RPC = process.env.ARX_ETHEREUM_SWAP_FORK_RPC ??
  'http://127.0.0.1:18545'
const TEST_PRIVATE_KEY = keccak256(
  toUtf8Bytes('ARX Ethereum fork signer 2026-08-02')
)
const USDT_WHALE = getAddress(
  '0xF977814e90dA44bFA03b6295A0616a897441aceC'
)
const ERC20_INTERFACE = new Interface([
  'function transfer(address recipient,uint256 amount) returns (bool)',
  'function approve(address spender,uint256 amount) returns (bool)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)'
])
const V2_FACTORY_INTERFACE = new Interface([
  'function getPair(address tokenA,address tokenB) view returns (address pair)'
])
const V2_PAIR_INTERFACE = new Interface([
  'function token0() view returns (address)',
  'function getReserves() view returns (uint112 reserve0,uint112 reserve1,uint32 blockTimestampLast)'
])
const V4_QUOTER_INTERFACE = new Interface([
  'function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)'
])

async function assertLocalAnvil(provider: JsonRpcProvider): Promise<void> {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/u.test(FORK_RPC)) {
    throw new Error('The fork test refuses every non-loopback transaction RPC')
  }
  await provider.send('anvil_nodeInfo', [])
  expect(await provider.send('eth_chainId', [])).toBe('0x1')
}

describe.skipIf(!RUN_FORK)('Ethereum swap adapters on a local mainnet fork', () => {
  it(
    'executes Uniswap routes with exact allowances that are consumed',
    async () => {
      const provider = new JsonRpcProvider(FORK_RPC, 1, {
        staticNetwork: true
      })
      await assertLocalAnvil(provider)
      const wallet = new Wallet(TEST_PRIVATE_KEY, provider)
      const sendWalletTransaction = async (
        transaction: TransactionRequest
      ) => {
        const pendingNonce = Number(
          BigInt(
            (await provider.send('eth_getTransactionCount', [
              wallet.address,
              'pending'
            ])) as string
          )
        )
        return wallet.sendTransaction({ ...transaction, nonce: pendingNonce })
      }
      await provider.send('anvil_setBalance', [
        wallet.address,
        '0x56bc75e2d63100000'
      ])
      await provider.send('anvil_setBalance', [
        USDT_WHALE,
        '0x56bc75e2d63100000'
      ])
      await provider.send('anvil_impersonateAccount', [USDT_WHALE])
      const whale = await provider.getSigner(USDT_WHALE)
      const usdt = getEthereumSwapAsset('usdt-ethereum')!
      const usdc = getEthereumSwapAsset('usdc-ethereum')!
      const whaleToken = new Contract(usdt.address, ERC20_INTERFACE, whale)
      await (await whaleToken.transfer(wallet.address, 10_000_000_000n)).wait()
      await provider.send('anvil_stopImpersonatingAccount', [USDT_WHALE])

      const token = new Contract(usdt.address, ERC20_INTERFACE, provider)
      const amountIn = 1_000_000_000n
      expect(await token.balanceOf(wallet.address)).toBeGreaterThanOrEqual(
        amountIn * 2n
      )

      const uniswap = new EthereumUniswapAdapter()
      const executeUniswapQuote = async (
        venueQuote: EthereumVenueQuote
      ): Promise<bigint> => {
        const minimum = applySlippage(venueQuote.amountOut, 50)
        const deadline = Math.floor(Date.now() / 1_000) + 600
        const prepared = await uniswap.prepare({
          provider,
          signer: wallet,
          owner: wallet.address,
          quote: venueQuote,
          amountOutMinimum: minimum,
          deadline,
          expiresAt: new Date(deadline * 1_000).toISOString()
        })
        await (
          await sendWalletTransaction({
            to: usdt.address,
            data: ERC20_INTERFACE.encodeFunctionData('approve', [
              ETHEREUM_SWAP_DEPLOYMENT.permit2.address,
              venueQuote.amountIn
            ])
          })
        ).wait()
        await uniswap.validatePrepared(provider, prepared)
        const outputToken = new Contract(
          venueQuote.toAsset.address,
          ERC20_INTERFACE,
          provider
        )
        const before = (await outputToken.balanceOf(wallet.address)) as bigint
        await (await sendWalletTransaction(prepared.transaction)).wait()
        const after = (await outputToken.balanceOf(wallet.address)) as bigint
        expect(after - before).toBeGreaterThanOrEqual(minimum)
        expect(
          await token.allowance(
            wallet.address,
            ETHEREUM_SWAP_DEPLOYMENT.permit2.address
          )
        ).toBe(0n)
        return after - before
      }

      const uniswapQuote = await uniswap.quoteExactInput(
        provider,
        usdt,
        usdc,
        amountIn
      )
      const bestUniswapOutput = await executeUniswapQuote(uniswapQuote)

      const pairResult = await provider.call({
        to: ETHEREUM_SWAP_DEPLOYMENT.v2Factory.address,
        data: V2_FACTORY_INTERFACE.encodeFunctionData('getPair', [
          usdt.address,
          usdc.address
        ])
      })
      const pair = getAddress(
        V2_FACTORY_INTERFACE.decodeFunctionResult('getPair', pairResult)[0] as string
      )
      expect(BigInt(pair)).not.toBe(0n)
      const [token0Result, reservesResult] = await Promise.all([
        provider.call({
          to: pair,
          data: V2_PAIR_INTERFACE.encodeFunctionData('token0')
        }),
        provider.call({
          to: pair,
          data: V2_PAIR_INTERFACE.encodeFunctionData('getReserves')
        })
      ])
      const token0 = getAddress(
        V2_PAIR_INTERFACE.decodeFunctionResult('token0', token0Result)[0] as string
      )
      const reserves = V2_PAIR_INTERFACE.decodeFunctionResult(
        'getReserves',
        reservesResult
      )
      const reserveIn = token0 === usdt.address ? reserves[0] : reserves[1]
      const reserveOut = token0 === usdt.address ? reserves[1] : reserves[0]
      const v2Output = getV2ExactInputAmountOut(
        amountIn,
        reserveIn as bigint,
        reserveOut as bigint
      )
      const quoteBlock = await provider.getBlockNumber()
      await executeUniswapQuote({
        providerId: 'uniswap',
        deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
        protocolVersion: 'v2',
        fromAsset: usdt,
        toAsset: usdc,
        amountIn,
        amountOut: v2Output,
        route: {
          kind: 'uniswap-v2',
          assets: [usdt, usdc],
          pairs: [pair]
        },
        publicRoute: [{
          poolAddress: pair,
          tokenInSymbol: usdt.symbol,
          tokenOutSymbol: usdc.symbol,
          feeBasisPoints: 30
        }],
        protocolFeeBasisPoints: 30,
        swapGasEstimate: 200_000n,
        approvalSpender: ETHEREUM_SWAP_DEPLOYMENT.permit2.address,
        quoteBlock
      })

      const [currency0, currency1] =
        BigInt(usdt.address) < BigInt(usdc.address)
          ? [usdt.address, usdc.address]
          : [usdc.address, usdt.address]
      const v4PoolKey = {
        currency0,
        currency1,
        fee: 100,
        tickSpacing: 1,
        hooks: '0x0000000000000000000000000000000000000000'
      }
      const v4QuoteResult = await provider.call({
        to: ETHEREUM_SWAP_DEPLOYMENT.v4Quoter.address,
        data: V4_QUOTER_INTERFACE.encodeFunctionData('quoteExactInputSingle', [[
          [
            v4PoolKey.currency0,
            v4PoolKey.currency1,
            v4PoolKey.fee,
            v4PoolKey.tickSpacing,
            v4PoolKey.hooks
          ],
          v4PoolKey.currency0 === usdt.address,
          amountIn,
          '0x'
        ]])
      })
      const v4Decoded = V4_QUOTER_INTERFACE.decodeFunctionResult(
        'quoteExactInputSingle',
        v4QuoteResult
      )
      await executeUniswapQuote({
        providerId: 'uniswap',
        deploymentId: ETHEREUM_SWAP_DEPLOYMENT.id,
        protocolVersion: 'v4',
        fromAsset: usdt,
        toAsset: usdc,
        amountIn,
        amountOut: v4Decoded[0] as bigint,
        route: {
          kind: 'uniswap-v4',
          assets: [usdt, usdc],
          poolKeys: [v4PoolKey]
        },
        publicRoute: [{
          poolAddress: '0x0000000000000000000000000000000000000000',
          tokenInSymbol: usdt.symbol,
          tokenOutSymbol: usdc.symbol,
          feeBasisPoints: 1
        }],
        protocolFeeBasisPoints: 1,
        swapGasEstimate: v4Decoded[1] as bigint,
        approvalSpender: ETHEREUM_SWAP_DEPLOYMENT.permit2.address,
        quoteBlock: await provider.getBlockNumber()
      })

      expect(formatUnits(bestUniswapOutput, usdc.decimals)).not.toBe('0.0')
      provider.destroy()
    },
    120_000
  )
})
