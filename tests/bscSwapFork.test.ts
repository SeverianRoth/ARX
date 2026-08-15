import {
  Contract,
  getAddress,
  JsonRpcProvider,
  NonceManager,
  Wallet,
  parseEther,
  parseUnits,
  solidityPacked
} from 'ethers'
import { describe, expect, it } from 'vitest'

import { BscPancakeAdapter } from '../src/main/swap/bscPancakeAdapter'
import { getBscSwapAsset } from '../src/main/swap/bscSwapConfig'
import {
  reviewedQuotedSwapGasLimit,
  reviewedSwapGasLimit
} from '../src/main/swap/ethereumSwapService'
import { getEvmSwapAssetsForNetwork, resolveEvmSwapAsset } from '../src/main/swap/evmSwapConfig'
import { EthereumUniswapAdapter } from '../src/main/swap/ethereumUniswapAdapter'
import type {
  EthereumSwapVenueAdapter,
  EthereumVenueQuote
} from '../src/main/swap/ethereumSwapTypes'
import { calculatePinnedContractSetCommitment } from '../src/main/swap/ethereumSwapUtils'
import { getPancakeSdkDeployment } from '../src/main/swap/pancakeSdkConfig'
import { getUniswapSdkDeployment } from '../src/main/swap/uniswapSdkConfig'
import { buildUniversalRouterTransaction } from '../src/main/swap/universalRouter'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../src/shared/arxFees'

const RUN_FORK = process.env.ARX_BSC_SWAP_FORK === '1'
const FORK_RPC =
  process.env.ARX_BSC_SWAP_FORK_RPC ?? 'http://127.0.0.1:18546'
const ANVIL_OWNER_PRIVATE_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const BSC_USDT_WHALE = '0x8894E0a0c962CB723c1976a4421c95949bE2D4E3'
const ERC20 = [
  'function approve(address spender,uint256 amount) returns(bool)',
  'function transfer(address recipient,uint256 amount) returns(bool)'
]
const PERMIT2 = [
  'function approve(address token,address spender,uint160 amount,uint48 expiration)'
]

async function assertLocalAnvil(provider: JsonRpcProvider): Promise<void> {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/u.test(FORK_RPC)) {
    throw new Error('The fork test refuses every non-loopback transaction RPC')
  }
  await provider.send('anvil_nodeInfo', [])
  expect(await provider.send('eth_chainId', [])).toBe('0x38')
}

describe.skipIf(!RUN_FORK)('direct swaps on a local BSC fork', () => {
  it(
    'constructs only a V3 native-to-token route',
    async () => {
      const provider = new JsonRpcProvider(FORK_RPC, 56, {
        staticNetwork: true
      })
      try {
        await assertLocalAnvil(provider)
        const quote = await new BscPancakeAdapter().quoteExactInput(
          provider,
          getBscSwapAsset('bnb-bsc')!,
          getBscSwapAsset('usdt-bsc')!,
          parseEther('0.01')
        )
        expect(quote.protocolVersion).toBe('v3')
        expect(quote.route.kind).toBe('pancake-v3')
        expect(quote.amountOut).toBeGreaterThan(0n)
      } finally {
        provider.destroy()
      }
    },
    120_000
  )

  it(
    'measures the exact prepared ERC-20-input transaction for the reported BUSD route',
    async () => {
      const provider = new JsonRpcProvider(FORK_RPC, 56, {
        staticNetwork: true
      })
      try {
        await assertLocalAnvil(provider)
        const owner = new Wallet(ANVIL_OWNER_PRIVATE_KEY, provider)
        const transactionSigner = new NonceManager(owner)
        const usdt = getBscSwapAsset('usdt-bsc')!
        const busdId = 'custom-e38a310c7b927c64b0cc13a2' as const
        const busd = resolveEvmSwapAsset(busdId, {
          version: 1,
          profileId: '111111111111111111111111',
          hiddenAssetIds: [],
          customEvmNetworks: [],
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
        })!
        const amountIn = parseUnits('1.1', usdt.decimals)
        await provider.send('anvil_setBalance', [
          BSC_USDT_WHALE,
          `0x${parseEther('10').toString(16)}`
        ])
        await provider.send('anvil_impersonateAccount', [BSC_USDT_WHALE])
        const whale = await provider.getSigner(BSC_USDT_WHALE)
        const whaleUsdt = new Contract(usdt.address, ERC20, whale)
        await (
          await whaleUsdt.transfer(owner.address, parseUnits('10', usdt.decimals))
        ).wait()
        await provider.send('anvil_stopImpersonatingAccount', [BSC_USDT_WHALE])

        const quoteBlock = await provider.getBlockNumber()
        const path = solidityPacked(
          ['address', 'uint24', 'address'],
          [usdt.address, 100, busd.address]
        )
        const uniswapDeployment = getUniswapSdkDeployment('bsc')!
        const pancakeDeployment = getPancakeSdkDeployment('bsc')!
        const cases: Array<{
          adapter: EthereumSwapVenueAdapter
          quote: EthereumVenueQuote
        }> = [
          {
            adapter: new EthereumUniswapAdapter(
              uniswapDeployment,
              getEvmSwapAssetsForNetwork('bsc')
            ),
            quote: {
              providerId: 'uniswap',
              deploymentId: uniswapDeployment.id,
              protocolVersion: 'v3',
              fromAsset: usdt,
              toAsset: busd,
              amountIn,
              amountOut: parseUnits('1', busd.decimals),
              route: {
                kind: 'uniswap-v3',
                assets: [usdt, busd],
                pools: [getAddress('0xC98f01bf2141E1140EF8F8caD99D4b021d10718f')],
                fees: [100],
                path
              },
              publicRoute: [
                {
                  poolAddress: '0xC98f01bf2141E1140EF8F8caD99D4b021d10718f',
                  tokenInSymbol: 'USDT',
                  tokenOutSymbol: 'BUSD',
                  feeBasisPoints: 1
                }
              ],
              protocolFeeBasisPoints: 1,
              priceImpactBasisPoints: 0,
              swapGasEstimate: 152_950n,
              approvalSpender: uniswapDeployment.permit2.address,
              quoteBlock,
              codeAttestation: {
                blockNumber: quoteBlock,
                commitment: calculatePinnedContractSetCommitment(
                  [
                    uniswapDeployment.universalRouter,
                    uniswapDeployment.permit2,
                    uniswapDeployment.v2Factory,
                    uniswapDeployment.v3Factory,
                    uniswapDeployment.v3QuoterV2,
                    uniswapDeployment.v4Quoter
                  ],
                  quoteBlock
                )
              }
            }
          },
          {
            adapter: new BscPancakeAdapter(),
            quote: {
              providerId: 'pancakeswap',
              deploymentId: pancakeDeployment.id,
              protocolVersion: 'v3',
              fromAsset: usdt,
              toAsset: busd,
              amountIn,
              amountOut: parseUnits('1', busd.decimals),
              route: {
                kind: 'pancake-v3',
                assets: [usdt, busd],
                pools: [getAddress('0x4f3126d5DE26413AbDCF6948943FB9D0847d9818')],
                fees: [100],
                path
              },
              publicRoute: [
                {
                  poolAddress: '0x4f3126d5DE26413AbDCF6948943FB9D0847d9818',
                  tokenInSymbol: 'USDT',
                  tokenOutSymbol: 'BUSD',
                  feeBasisPoints: 1
                }
              ],
              protocolFeeBasisPoints: 1,
              priceImpactBasisPoints: 0,
              swapGasEstimate: 197_736n,
              approvalSpender: pancakeDeployment.v3Router.address,
              quoteBlock
            }
          }
        ]
        for (const { adapter, quote } of cases) {
          const spender = quote.approvalSpender!
          const token = new Contract(usdt.address, ERC20, transactionSigner)
          await (await token.approve(spender, amountIn)).wait()
          const deadline = Math.floor(Date.now() / 1_000) + 600
          const amountOutMinimum = (quote.amountOut * 9_950n) / 10_000n
          let preparedGas: bigint
          if (adapter.id === 'uniswap') {
            const permit2 = new Contract(
              uniswapDeployment.permit2.address,
              PERMIT2,
              transactionSigner
            )
            const permitReceipt = await (
              await permit2.approve(
                usdt.address,
                uniswapDeployment.universalRouter.address,
                amountIn,
                deadline
              )
            ).wait()
            const transaction = buildUniversalRouterTransaction({
              route: quote.route,
              owner: owner.address,
              amountIn,
              amountOutMinimum,
              deadline,
              inputIsNative: false,
              outputIsNative: false,
              outputFee: {
                basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
                recipient: ARX_PUBLIC_TREASURY_ADDRESSES.evm
              },
              preauthorizedInput: true,
              deployment: uniswapDeployment
            })
            const preauthorizedGas = await provider.estimateGas({
              from: owner.address,
              ...transaction
            })
            preparedGas = preauthorizedGas + permitReceipt!.gasUsed
          } else {
            const prepared = await adapter.prepare({
              provider,
              signer: owner,
              owner: owner.address,
              quote,
              amountOutMinimum,
              deadline,
              expiresAt: new Date(deadline * 1_000).toISOString()
            })
            preparedGas = await provider.estimateGas({
              from: owner.address,
              ...prepared.transaction
            })
          }
          console.info(
            JSON.stringify({
              providerId: adapter.id,
              routeGas: quote.swapGasEstimate.toString(),
              preparedGas: preparedGas.toString(),
              quoteGasLimit: reviewedQuotedSwapGasLimit(
                quote.swapGasEstimate,
                false,
                adapter.id
              ).toString()
            })
          )
          expect(preparedGas).toBeGreaterThan(quote.swapGasEstimate)
          expect(
            reviewedQuotedSwapGasLimit(
              quote.swapGasEstimate,
              false,
              adapter.id
            )
          ).toBeGreaterThanOrEqual(reviewedSwapGasLimit(preparedGas, 1n))
          await (await token.approve(spender, 0n)).wait()
        }
      } finally {
        provider.destroy()
      }
    },
    180_000
  )
})
