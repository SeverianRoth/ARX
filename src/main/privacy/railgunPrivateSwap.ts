import { getAddress, Interface, ZeroAddress } from 'ethers'

import type { NetworkTransport } from '../network/transport'
import { withEvmProvider } from '../wallet/evmRpc'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import {
  ETHEREUM_SWAP_DEPLOYMENT,
  getEthereumSwapAsset
} from '../swap/ethereumSwapConfig'
import { EthereumUniswapAdapter } from '../swap/ethereumUniswapAdapter'
import type {
  EthereumVenueQuote,
  EthereumVenueRoute
} from '../swap/ethereumSwapTypes'
import { applySlippage } from '../swap/uniswapV3Math'
import {
  buildUniversalRouterTransaction,
  UNIVERSAL_ROUTER_INTERFACE
} from '../swap/universalRouter'
import {
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunCrossContractCall,
  type RailgunPrivateSwapAmounts,
  type RailgunPrivateSwapOutputMode
} from './railgunProtocol'

/**
 * UI-HIDDEN PRIVATE CONVERSION BACKEND -- RETAIN FOR RECOVERY AND RE-ENABLEMENT.
 *
 * This is the former Anonymous `Swap` action for 0zk USDT <-> 0zk ETH. It
 * unshields the selected private ERC-20 into RAILGUN Relay Adapt, executes an
 * independently reviewed direct Uniswap route, and reshields the output into
 * the same permanent 0zk account. That means it crosses both RAILGUN
 * boundaries, pays both protocol deductions, and may create a fresh
 * POI-standby output even though the user experiences it as one conversion.
 *
 * The ordinary 0zk UI intentionally stopped exposing this action. Do not
 * delete this planner, coordinator, journal, recovery, IPC, or test coverage:
 * existing operations still need to recover safely. To restore it later as an
 * advanced feature, add the `chooseAction('swap')` button back to
 * PrivateTransferPage.tsx; the retained review/authorization branches already
 * call this exact backend.
 *
 * The visible 0zk USDT Shield-out flow also reuses this reviewed conversion
 * core in `public-native` mode. That mode does not reshield: after the direct
 * Uniswap USDT -> WETH call it uses the exact zero-amount "all output" unwrap
 * and base-token transfer calls from the pinned official RAILGUN Cookbook
 * 2.12.4 RelayAdaptContract, fixed to the active profile's public address.
 */

const ERC20_APPROVE_INTERFACE = new Interface([
  'function approve(address spender,uint256 amount) returns (bool)'
])
const PERMIT2_APPROVE_INTERFACE = new Interface([
  'function approve(address token,address spender,uint160 amount,uint48 expiration)'
])
const RELAY_ADAPT_OUTPUT_INTERFACE = new Interface([
  'function unwrapBase(uint256 amount)',
  'function transfer(((uint8 tokenType,address tokenAddress,uint256 tokenSubID) token,address to,uint256 value)[] transfers)'
])

const PRIVATE_SWAP_SLIPPAGE_BASIS_POINTS = 100

export interface RailgunPrivateSwapRoutePlan {
  readonly version: 1
  readonly operationId: string
  readonly provider: 'uniswap'
  readonly direction?: 'usdt-to-weth' | 'weth-to-usdt'
  readonly outputMode?: RailgunPrivateSwapOutputMode
  readonly recipientAddress?: string
  readonly grossInputAtomic?: string
  readonly dexInputAtomic?: string
  readonly unshieldFeeInputAtomic?: string
  readonly quotedOutputAtomic?: string
  readonly minimumOutputBeforeShieldAtomic?: string
  readonly grossUsdtAmountAtomic: string
  readonly dexInputUsdtAtomic: string
  readonly unshieldFeeUsdtAtomic: string
  readonly quotedWethAtomic: string
  readonly minimumWethBeforeShieldAtomic: string
  readonly slippageBasisPoints: number
  readonly quoteBlock: number
  readonly deadline: number
  readonly expiresAt: string
  readonly gasPrice: string
  readonly route: EthereumVenueRoute
  readonly publicRoute: EthereumVenueQuote['publicRoute']
  readonly crossContractCalls: readonly RailgunCrossContractCall[]
}

function planDirection(
  value: { readonly direction?: 'usdt-to-weth' | 'weth-to-usdt' }
): 'usdt-to-weth' | 'weth-to-usdt' {
  return value.direction ?? 'usdt-to-weth'
}

function planOutputMode(
  value: { readonly outputMode?: RailgunPrivateSwapOutputMode }
): RailgunPrivateSwapOutputMode {
  return value.outputMode ?? 'private'
}

function inputTokenAddress(
  direction: 'usdt-to-weth' | 'weth-to-usdt'
): string {
  return direction === 'weth-to-usdt'
    ? RAILGUN_ETHEREUM_WETH_ADDRESS
    : RAILGUN_ETHEREUM_USDT_ADDRESS
}

function expectedUniversalRouterCommand(route: EthereumVenueRoute): string {
  if (route.kind === 'uniswap-v2') return '0x08'
  if (route.kind === 'uniswap-v3') return '0x00'
  if (route.kind === 'uniswap-v4') return '0x10'
  throw new Error('RAILGUN private swaps reject non-Uniswap routes')
}

function decodeApprove(call: RailgunCrossContractCall): {
  readonly spender: string
  readonly amount: bigint
} {
  const decoded = ERC20_APPROVE_INTERFACE.decodeFunctionData(
    'approve',
    call.data
  )
  return { spender: getAddress(decoded[0] as string), amount: decoded[1] as bigint }
}

export function assertRailgunPrivateSwapCalls(
  plan: Pick<
    RailgunPrivateSwapRoutePlan,
    | 'dexInputUsdtAtomic'
    | 'minimumWethBeforeShieldAtomic'
    | 'deadline'
    | 'route'
    | 'crossContractCalls'
    | 'direction'
    | 'outputMode'
    | 'recipientAddress'
    | 'dexInputAtomic'
    | 'minimumOutputBeforeShieldAtomic'
  >
): void {
  const outputMode = planOutputMode(plan)
  const expectedCallCount = outputMode === 'public-native' ? 6 : 4
  if (plan.crossContractCalls.length !== expectedCallCount) {
    throw new Error(
      `Private Uniswap route must contain ${expectedCallCount} exact calls`
    )
  }
  const [reset, approve, permit2Approve, swap] = plan.crossContractCalls
  const direction = planDirection(plan)
  const inputToken = inputTokenAddress(direction)
  const amountIn = BigInt(plan.dexInputAtomic ?? plan.dexInputUsdtAtomic)
  const amountOutMinimum = BigInt(
    plan.minimumOutputBeforeShieldAtomic ??
      plan.minimumWethBeforeShieldAtomic
  )
  const permit2 = ETHEREUM_SWAP_DEPLOYMENT.permit2.address
  const router = ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address

  if (
    reset.to.toLowerCase() !== inputToken.toLowerCase() ||
    approve.to.toLowerCase() !== inputToken.toLowerCase() ||
    permit2Approve.to.toLowerCase() !== permit2.toLowerCase() ||
    swap.to.toLowerCase() !== router.toLowerCase() ||
    plan.crossContractCalls.some((call) => BigInt(call.value) !== 0n)
  ) {
    throw new Error('Private Uniswap call targets or values are invalid')
  }

  const decodedReset = decodeApprove(reset)
  const decodedApprove = decodeApprove(approve)
  if (
    decodedReset.spender !== getAddress(permit2) ||
    decodedReset.amount !== 0n ||
    decodedApprove.spender !== getAddress(permit2) ||
    decodedApprove.amount !== amountIn
  ) {
    throw new Error('Private input-token approval is not reset then exact')
  }

  const decodedPermit2 = PERMIT2_APPROVE_INTERFACE.decodeFunctionData(
    'approve',
    permit2Approve.data
  )
  if (
    getAddress(decodedPermit2[0] as string) !==
      getAddress(inputToken) ||
    getAddress(decodedPermit2[1] as string) !== getAddress(router) ||
    (decodedPermit2[2] as bigint) !== amountIn ||
    Number(decodedPermit2[3] as bigint) !== plan.deadline
  ) {
    throw new Error('Private Permit2 allowance is not exact or route-bound')
  }

  const decodedSwap = UNIVERSAL_ROUTER_INTERFACE.decodeFunctionData(
    'execute',
    swap.data
  )
  if (
    decodedSwap[0] !== expectedUniversalRouterCommand(plan.route) ||
    (decodedSwap[1] as readonly string[]).length !== 1 ||
    Number(decodedSwap[2] as bigint) !== plan.deadline
  ) {
    throw new Error('Private Universal Router command set is invalid')
  }
  const rebuilt = buildUniversalRouterTransaction({
    route: plan.route,
    owner: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
    amountIn,
    amountOutMinimum,
    deadline: plan.deadline,
    inputIsNative: false,
    outputIsNative: false,
    preauthorizedInput: true
  })
  if (
    getAddress(rebuilt.to) !== getAddress(swap.to) ||
    rebuilt.data.toLowerCase() !== swap.data.toLowerCase() ||
    rebuilt.value !== BigInt(swap.value)
  ) {
    throw new Error('Private Universal Router calldata differs from review')
  }

  if (outputMode === 'private') {
    if (plan.recipientAddress !== undefined) {
      throw new Error('Private reshield route cannot contain a public recipient')
    }
    return
  }
  if (direction !== 'usdt-to-weth' || !plan.recipientAddress) {
    throw new Error('Public native exit must convert 0zk USDT to ETH')
  }
  const recipientAddress = getAddress(plan.recipientAddress)
  const unwrap = plan.crossContractCalls[4]
  const transfer = plan.crossContractCalls[5]
  if (
    getAddress(unwrap.to) !== getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS) ||
    getAddress(transfer.to) !== getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS) ||
    BigInt(unwrap.value) !== 0n ||
    BigInt(transfer.value) !== 0n
  ) {
    throw new Error('Public native exit calls do not target Relay Adapt')
  }
  const decodedUnwrap = RELAY_ADAPT_OUTPUT_INTERFACE.decodeFunctionData(
    'unwrapBase',
    unwrap.data
  )
  const decodedTransfer = RELAY_ADAPT_OUTPUT_INTERFACE.decodeFunctionData(
    'transfer',
    transfer.data
  )
  const transfers = decodedTransfer[0] as readonly (readonly unknown[])[]
  const transferValue = transfers[0]
  const token = transferValue?.[0] as readonly unknown[] | undefined
  if (
    (decodedUnwrap[0] as bigint) !== 0n ||
    transfers.length !== 1 ||
    !transferValue ||
    !token ||
    BigInt(token[0] as bigint) !== 0n ||
    getAddress(String(token[1])) !== getAddress(ZeroAddress) ||
    BigInt(token[2] as bigint) !== 0n ||
    getAddress(String(transferValue[1])) !== recipientAddress ||
    BigInt(transferValue[2] as bigint) !== 0n
  ) {
    throw new Error('Public native exit recipient or all-output calls changed')
  }
}

export function buildRailgunPrivateSwapCalls(options: {
  readonly route: EthereumVenueRoute
  readonly dexInputUsdtAtomic: bigint
  readonly minimumWethBeforeShieldAtomic: bigint
  readonly direction?: 'usdt-to-weth' | 'weth-to-usdt'
  readonly publicRecipientAddress?: string
  readonly deadline: number
}): readonly RailgunCrossContractCall[] {
  if (
    options.dexInputUsdtAtomic <= 0n ||
    options.dexInputUsdtAtomic > (1n << 160n) - 1n ||
    options.minimumWethBeforeShieldAtomic <= 0n ||
    !Number.isSafeInteger(options.deadline) ||
    options.deadline <= Math.floor(Date.now() / 1000)
  ) {
    throw new Error('Private Uniswap route amounts or deadline are invalid')
  }
  const permit2 = ETHEREUM_SWAP_DEPLOYMENT.permit2.address
  const router = ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address
  const direction = options.direction ?? 'usdt-to-weth'
  const inputToken = inputTokenAddress(direction)
  const expiration = options.deadline
  const transaction = buildUniversalRouterTransaction({
    route: options.route,
    owner: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
    amountIn: options.dexInputUsdtAtomic,
    amountOutMinimum: options.minimumWethBeforeShieldAtomic,
    deadline: options.deadline,
    inputIsNative: false,
    outputIsNative: false,
    preauthorizedInput: true
  })
  const calls: readonly RailgunCrossContractCall[] = Object.freeze([
    Object.freeze({
      to: inputToken,
      data: ERC20_APPROVE_INTERFACE.encodeFunctionData('approve', [permit2, 0n]),
      value: '0'
    }),
    Object.freeze({
      to: inputToken,
      data: ERC20_APPROVE_INTERFACE.encodeFunctionData('approve', [
        permit2,
        options.dexInputUsdtAtomic
      ]),
      value: '0'
    }),
    Object.freeze({
      to: permit2,
      data: PERMIT2_APPROVE_INTERFACE.encodeFunctionData('approve', [
        inputToken,
        router,
        options.dexInputUsdtAtomic,
        expiration
      ]),
      value: '0'
    }),
    Object.freeze({
      to: transaction.to,
      data: transaction.data,
      value: transaction.value.toString()
    }),
    ...(options.publicRecipientAddress
      ? [
          Object.freeze({
            to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
            data: RELAY_ADAPT_OUTPUT_INTERFACE.encodeFunctionData(
              'unwrapBase',
              [0n]
            ),
            value: '0'
          }),
          Object.freeze({
            to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
            data: RELAY_ADAPT_OUTPUT_INTERFACE.encodeFunctionData('transfer', [
              [[
                [0, ZeroAddress, 0n],
                getAddress(options.publicRecipientAddress),
                0n
              ]]
            ]),
            value: '0'
          })
        ]
      : [])
  ])
  assertRailgunPrivateSwapCalls({
    direction,
    outputMode: options.publicRecipientAddress ? 'public-native' : 'private',
    recipientAddress: options.publicRecipientAddress,
    dexInputUsdtAtomic: options.dexInputUsdtAtomic.toString(),
    minimumWethBeforeShieldAtomic:
      options.minimumWethBeforeShieldAtomic.toString(),
    deadline: options.deadline,
    route: options.route,
    crossContractCalls: calls
  })
  return calls
}

export class RailgunPrivateSwapRoutePlanner {
  readonly #transport: NetworkTransport
  readonly #adapter: EthereumUniswapAdapter

  constructor(transport: NetworkTransport) {
    this.#transport = transport
    this.#adapter = new EthereumUniswapAdapter()
  }

  async currentGasPrice(): Promise<string> {
    return withEvmProvider(
      EVM_NETWORKS.ethereum,
      this.#transport,
      async (provider) => {
        const gasPrice = (await provider.getFeeData()).gasPrice
        if (!gasPrice || gasPrice <= 0n) {
          throw new Error('Ethereum RPC did not return a legacy gas price')
        }
        return ((gasPrice * 115n + 99n) / 100n).toString()
      }
    )
  }

  async quote(options: {
    readonly operationId: string
    readonly amounts: RailgunPrivateSwapAmounts
    readonly outputMode?: RailgunPrivateSwapOutputMode
    readonly recipientAddress?: string
    readonly slippageBasisPoints?: number
  }): Promise<RailgunPrivateSwapRoutePlan> {
    if (!/^[a-zA-Z0-9:_-]{8,160}$/u.test(options.operationId)) {
      throw new Error('Private swap operation identity is invalid')
    }
    const direction = options.amounts.direction ?? 'usdt-to-weth'
    const outputMode = options.outputMode ?? 'private'
    if (
      (outputMode === 'public-native' &&
        (direction !== 'usdt-to-weth' || !options.recipientAddress)) ||
      (outputMode === 'private' && options.recipientAddress !== undefined)
    ) {
      throw new Error('Private swap output mode or recipient is invalid')
    }
    const recipientAddress = options.recipientAddress
      ? getAddress(options.recipientAddress)
      : undefined
    const gross = BigInt(
      options.amounts.grossInputAmountAtomic ??
        options.amounts.grossUsdtAmountAtomic
    )
    const dexInput = BigInt(
      options.amounts.dexInputAmountAtomic ??
        options.amounts.dexInputUsdtAtomic
    )
    const unshieldFee = BigInt(
      options.amounts.unshieldFeeInputAtomic ??
        options.amounts.unshieldFeeUsdtAtomic
    )
    if (gross <= 0n || dexInput <= 0n || unshieldFee <= 0n || dexInput + unshieldFee !== gross) {
      throw new Error('Private swap protocol amounts are invalid')
    }
    const slippageBasisPoints =
      options.slippageBasisPoints ?? PRIVATE_SWAP_SLIPPAGE_BASIS_POINTS
    return withEvmProvider(
      EVM_NETWORKS.ethereum,
      this.#transport,
      async (provider) => {
        const usdt = getEthereumSwapAsset('usdt-ethereum')!
        const wrappedNative = getEthereumSwapAsset('eth-ethereum')!
        const privateWeth = direction === 'weth-to-usdt'
          ? { ...wrappedNative, symbol: 'WETH', native: false as const }
          : wrappedNative
        const fromAsset = direction === 'weth-to-usdt' ? privateWeth : usdt
        const toAsset = direction === 'weth-to-usdt' ? usdt : wrappedNative
        const [quote, feeData] = await Promise.all([
          this.#adapter.quoteExactInput(provider, fromAsset, toAsset, dexInput),
          provider.getFeeData()
        ])
        if (
          quote.providerId !== 'uniswap' ||
          quote.amountIn !== dexInput ||
          quote.amountOut <= 0n
        ) {
          throw new Error('Direct Uniswap returned an invalid private route')
        }
        const minimumWeth = applySlippage(
          quote.amountOut,
          slippageBasisPoints
        )
        if (minimumWeth <= 0n) {
          throw new Error('Private Uniswap minimum output is zero')
        }
        const nowSeconds = Math.floor(Date.now() / 1000)
        const deadline =
          nowSeconds + ETHEREUM_SWAP_DEPLOYMENT.transactionDeadlineSeconds
        const gasPrice = feeData.gasPrice
        if (!gasPrice || gasPrice <= 0n) {
          throw new Error('Ethereum RPC did not return a legacy gas price')
        }
        const bufferedGasPrice = (gasPrice * 115n + 99n) / 100n
        const crossContractCalls = buildRailgunPrivateSwapCalls({
          route: quote.route,
          dexInputUsdtAtomic: dexInput,
          minimumWethBeforeShieldAtomic: minimumWeth,
          direction,
          publicRecipientAddress: recipientAddress,
          deadline
        })
        const plan: RailgunPrivateSwapRoutePlan = {
          version: 1,
          operationId: options.operationId,
          provider: 'uniswap',
          direction,
          outputMode,
          recipientAddress,
          grossInputAtomic: gross.toString(),
          dexInputAtomic: dexInput.toString(),
          unshieldFeeInputAtomic: unshieldFee.toString(),
          quotedOutputAtomic: quote.amountOut.toString(),
          minimumOutputBeforeShieldAtomic: minimumWeth.toString(),
          grossUsdtAmountAtomic: gross.toString(),
          dexInputUsdtAtomic: dexInput.toString(),
          unshieldFeeUsdtAtomic: unshieldFee.toString(),
          quotedWethAtomic: quote.amountOut.toString(),
          minimumWethBeforeShieldAtomic: minimumWeth.toString(),
          slippageBasisPoints,
          quoteBlock: quote.quoteBlock,
          deadline,
          expiresAt: new Date(deadline * 1_000).toISOString(),
          gasPrice: bufferedGasPrice.toString(),
          route: structuredClone(quote.route),
          publicRoute: structuredClone(quote.publicRoute),
          crossContractCalls
        }
        assertRailgunPrivateSwapCalls(plan)
        return plan
      }
    )
  }
}
