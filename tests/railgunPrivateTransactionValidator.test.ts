import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  AbiCoder,
  Interface,
  keccak256,
  zeroPadValue,
  type InterfaceAbi
} from 'ethers'
import { describe, expect, it } from 'vitest'

import {
  buildRailgunPrivateSwapCalls,
  type RailgunPrivateSwapRoutePlan
} from '../src/main/privacy/railgunPrivateSwap'
import { RailgunPrivateTransactionValidator } from '../src/main/privacy/railgunPrivateTransactionValidator'
import {
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunBroadcasterQuote,
  type RailgunPreparedPrivateTransaction,
  type RailgunPrivateTransferEstimate,
  type RailgunUnshieldEstimate
} from '../src/main/privacy/railgunProtocol'
import { getEthereumSwapAsset } from '../src/main/swap/ethereumSwapConfig'
import { encodeV3Path } from '../src/main/swap/ethereumSwapUtils'

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const ZERO_32 = `0x${'00'.repeat(32)}`
const NULLIFIER = `0x${'11'.repeat(32)}`
const GAS_PRICE = 1_000_000_000n
const RECIPIENT = '0x00000000000000000000000000000000000000A1'
const SHIELD_NPK = `0x${'55'.repeat(32)}`

interface Fixtures {
  readonly relay: Interface
  readonly proxy: Interface
  readonly validator: RailgunPrivateTransactionValidator
}

async function fixtures(): Promise<Fixtures> {
  const root = join(
    process.cwd(),
    'resources',
    'railgun-runtime',
    'node_modules',
    '@railgun-community',
    'engine',
    'dist',
    'abi'
  )
  const [relayAbi, proxyAbi, validator] = await Promise.all([
    readFile(join(root, 'V2', 'RelayAdapt.json'), 'utf8'),
    readFile(join(root, 'V2.1', 'RailgunSmartWallet.json'), 'utf8'),
    RailgunPrivateTransactionValidator.create(
      join(process.cwd(), 'resources', 'railgun-runtime')
    )
  ])
  return {
    relay: new Interface(JSON.parse(relayAbi) as InterfaceAbi),
    proxy: new Interface(JSON.parse(proxyAbi) as InterfaceAbi),
    validator
  }
}

function broadcaster(
  useRelayAdapt: boolean,
  tokenAddress:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS = RAILGUN_ETHEREUM_USDT_ADDRESS
): RailgunBroadcasterQuote {
  return {
    railgunAddress: `0zk${'q'.repeat(100)}`,
    tokenAddress,
    feePerUnitGas: '1000000000000',
    expiration: Date.now() + 120_000,
    feesId: 'fixture-fee',
    relayAdapt: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
    reliability: 1,
    availableWallets: 2,
    useRelayAdapt
  }
}

function proofTransaction(input: {
  readonly tokenAddress: string
  readonly recipientAddress: string
  readonly amount: bigint
  readonly adaptAddress: string
  readonly adaptParams: string
}) {
  return {
    proof: {
      a: { x: 0n, y: 0n },
      b: { x: [0n, 0n], y: [0n, 0n] },
      c: { x: 0n, y: 0n }
    },
    merkleRoot: ZERO_32,
    nullifiers: [NULLIFIER],
    commitments: [],
    boundParams: {
      treeNumber: 0,
      minGasPrice: GAS_PRICE,
      unshield: 1,
      chainID: 1,
      adaptContract: input.adaptAddress,
      adaptParams: input.adaptParams,
      commitmentCiphertext: []
    },
    unshieldPreimage: {
      npk: zeroPadValue(input.recipientAddress, 32),
      token: {
        tokenType: 0,
        tokenAddress: input.tokenAddress,
        tokenSubID: 0
      },
      value: input.amount
    }
  }
}

function actionHash(calls: readonly {
  readonly to: string
  readonly data: string
  readonly value: string
}[], minGasLimit: bigint): string {
  const action = [
    `0x${'22'.repeat(31)}`,
    false,
    minGasLimit,
    calls.map((call) => [call.to, call.data, BigInt(call.value)])
  ]
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      [
        'bytes32[][] nullifiers',
        'uint256 transactionsLength',
        'tuple(bytes31 random, bool requireSuccess, uint256 minGasLimit, tuple(address to, bytes data, uint256 value)[] calls) actionData'
      ],
      [[[NULLIFIER]], 1, action]
    )
  )
}

function routePlan(relay: Interface): RailgunPrivateSwapRoutePlan {
  const usdt = getEthereumSwapAsset('usdt-ethereum')!
  const weth = getEthereumSwapAsset('eth-ethereum')!
  const deadline = Math.floor(Date.now() / 1000) + 180
  const route = {
    kind: 'uniswap-v3' as const,
    assets: [usdt, weth],
    pools: ['0x0000000000000000000000000000000000000010'],
    fees: [500],
    path: encodeV3Path([usdt.address, weth.address], [500])
  }
  const crossContractCalls = buildRailgunPrivateSwapCalls({
    route,
    dexInputUsdtAtomic: 2_493_750n,
    minimumWethBeforeShieldAtomic: 1_200_000_000_000_000n,
    deadline
  })
  return {
    version: 1,
    operationId: 'outer-private-swap-test',
    provider: 'uniswap',
    grossUsdtAmountAtomic: '2500000',
    dexInputUsdtAtomic: '2493750',
    unshieldFeeUsdtAtomic: '6250',
    quotedWethAtomic: '1250000000000000',
    minimumWethBeforeShieldAtomic: '1200000000000000',
    slippageBasisPoints: 100,
    quoteBlock: 22_000_000,
    deadline,
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
    gasPrice: GAS_PRICE.toString(),
    route,
    publicRoute: [{
      poolAddress: route.pools[0],
      tokenInSymbol: 'USDT',
      tokenOutSymbol: 'WETH',
      feeBasisPoints: 5
    }],
    crossContractCalls
  }
}

function publicNativeRoutePlan(): RailgunPrivateSwapRoutePlan {
  const usdt = getEthereumSwapAsset('usdt-ethereum')!
  const weth = getEthereumSwapAsset('eth-ethereum')!
  const deadline = Math.floor(Date.now() / 1000) + 180
  const route = {
    kind: 'uniswap-v3' as const,
    assets: [usdt, weth],
    pools: ['0x0000000000000000000000000000000000000010'],
    fees: [500],
    path: encodeV3Path([usdt.address, weth.address], [500])
  }
  return {
    version: 1,
    operationId: 'outer-public-native-test',
    provider: 'uniswap',
    outputMode: 'public-native',
    recipientAddress: RECIPIENT,
    grossUsdtAmountAtomic: '2500000',
    dexInputUsdtAtomic: '2493750',
    unshieldFeeUsdtAtomic: '6250',
    quotedWethAtomic: '1250000000000000',
    minimumWethBeforeShieldAtomic: '1200000000000000',
    slippageBasisPoints: 100,
    quoteBlock: 22_000_000,
    deadline,
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
    gasPrice: GAS_PRICE.toString(),
    route,
    publicRoute: [{
      poolAddress: route.pools[0],
      tokenInSymbol: 'USDT',
      tokenOutSymbol: 'WETH',
      feeBasisPoints: 5
    }],
    crossContractCalls: buildRailgunPrivateSwapCalls({
      route,
      dexInputUsdtAtomic: 2_493_750n,
      minimumWethBeforeShieldAtomic: 1_200_000_000_000_000n,
      publicRecipientAddress: RECIPIENT,
      deadline
    })
  }
}

function privateSwapPrepared(
  relay: Interface,
  plan: RailgunPrivateSwapRoutePlan,
  options: {
    readonly shieldNpk?: string
    readonly expectedShieldNpk?: string
    readonly boundAdaptParams?: string
    readonly preparedNullifier?: string
    readonly grossAmount?: bigint
  } = {}
): RailgunPreparedPrivateTransaction {
  const publicNative = plan.outputMode === 'public-native'
  const shieldNpk = options.shieldNpk ?? SHIELD_NPK
  const shieldData = relay.encodeFunctionData('shield', [[{
    preimage: {
      npk: shieldNpk,
      token: {
        tokenType: 0,
        tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
        tokenSubID: 0
      },
      value: 0
    },
    ciphertext: {
      encryptedBundle: [ZERO_32, ZERO_32, ZERO_32],
      shieldKey: ZERO_32
    }
  }]])
  const calls = publicNative
    ? [...plan.crossContractCalls]
    : [
        ...plan.crossContractCalls,
        {
          to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
          data: shieldData,
          value: '0'
        }
      ]
  const minGasLimit = 650_000n
  const binding = actionHash(calls, minGasLimit)
  const transaction = proofTransaction({
    tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
    recipientAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
    amount: options.grossAmount ?? 2_500_000n,
    adaptAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
    adaptParams: options.boundAdaptParams ?? binding
  })
  const actionData = {
    random: `0x${'22'.repeat(31)}`,
    requireSuccess: false,
    minGasLimit,
    calls: calls.map((call) => ({ ...call, value: BigInt(call.value) }))
  }
  return {
    version: 1,
    operationId: plan.operationId,
    operationKind: publicNative
      ? 'usdt-to-native-eth'
      : 'private-usdt-to-weth',
    useRelayAdapt: true,
    transaction: {
      to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      data: relay.encodeFunctionData('relay', [[transaction], actionData]),
      value: '0',
      chainId: 1
    },
    nullifiers: [options.preparedNullifier ?? NULLIFIER],
    preTransactionPois: { fixture: true },
    ...(publicNative
      ? {}
      : { expectedShieldNpk: options.expectedShieldNpk ?? SHIELD_NPK }),
    overallBatchMinGasPrice: GAS_PRICE.toString(),
    broadcaster: broadcaster(true),
    generatedAt: new Date().toISOString()
  }
}

function unshieldEstimate(kind: 'usdt' | 'weth-to-native-eth'): RailgunUnshieldEstimate {
  const native = kind === 'weth-to-native-eth'
  return {
    operationId: native ? 'outer-native-unshield-test' : 'outer-usdt-unshield-test',
    kind,
    tokenAddress: native
      ? RAILGUN_ETHEREUM_WETH_ADDRESS
      : RAILGUN_ETHEREUM_USDT_ADDRESS,
    recipientAddress: RECIPIENT,
    targetNetOutputAtomic: native ? '1000000000000000' : '1000000',
    grossPrivateDebitAtomic: native ? '1002506265664161' : '1002507',
    protocolFeeAtomic: native ? '2506265664161' : '2507',
    netPublicOutputAtomic: native ? '1000000000000000' : '1000000',
    gasEstimate: '600000',
    gasPrice: GAS_PRICE.toString(),
    broadcasterFeeUsdtAtomic: '10000',
    overallBatchMinGasPrice: GAS_PRICE.toString(),
    broadcaster: broadcaster(
      native,
      native
        ? RAILGUN_ETHEREUM_WETH_ADDRESS
        : RAILGUN_ETHEREUM_USDT_ADDRESS
    ),
    selectedNotes: [{ nullifier: NULLIFIER, eligibilityBlock: 21_999_000 }]
  }
}

function privateTransferPrepared(
  proxy: Interface,
  options: {
    readonly unshield?: bigint
    readonly preparedNullifier?: string
  } = {}
): {
  readonly prepared: RailgunPreparedPrivateTransaction
  readonly estimate: RailgunPrivateTransferEstimate
} {
  const operationId = 'outer-private-transfer-test'
  const transaction = proofTransaction({
    tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
    recipientAddress: ZERO_ADDRESS,
    amount: options.unshield ?? 0n,
    adaptAddress: ZERO_ADDRESS,
    adaptParams: ZERO_32
  })
  transaction.commitments = [`0x${'33'.repeat(32)}`]
  transaction.boundParams.unshield = options.unshield ? 1 : 0
  const estimate: RailgunPrivateTransferEstimate = {
    operationId,
    recipientRailgunAddress: `0zk${'q'.repeat(100)}`,
    amountUsdtAtomic: '2500000',
    gasEstimate: '500000',
    gasPrice: GAS_PRICE.toString(),
    broadcasterFeeUsdtAtomic: '10000',
    overallBatchMinGasPrice: GAS_PRICE.toString(),
    broadcaster: broadcaster(false),
    selectedNullifiers: [NULLIFIER]
  }
  return {
    estimate,
    prepared: {
      version: 1,
      operationId,
      operationKind: 'private-usdt-transfer',
      useRelayAdapt: false,
      transaction: {
        to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        data: proxy.encodeFunctionData('transact', [[transaction]]),
        value: '0',
        chainId: 1
      },
      nullifiers: [options.preparedNullifier ?? NULLIFIER],
      preTransactionPois: { fixture: true },
      overallBatchMinGasPrice: GAS_PRICE.toString(),
      broadcaster: broadcaster(false),
      generatedAt: new Date().toISOString()
    }
  }
}

describe('RAILGUN private outer-transaction decoder', () => {
  it('accepts a direct private transfer only when it has no public action', async () => {
    const { proxy, validator } = await fixtures()
    const exact = privateTransferPrepared(proxy)
    expect(() =>
      validator.validatePrivateTransfer(exact.prepared, exact.estimate)
    ).not.toThrow()

    const publicAction = privateTransferPrepared(proxy, { unshield: 1n })
    expect(() =>
      validator.validatePrivateTransfer(
        publicAction.prepared,
        publicAction.estimate
      )
    ).toThrow(/unreviewed public action/i)

    const changedNotes = privateTransferPrepared(proxy, {
      preparedNullifier: `0x${'44'.repeat(32)}`
    })
    expect(() =>
      validator.validatePrivateTransfer(
        changedNotes.prepared,
        changedNotes.estimate
      )
    ).toThrow(/selected different private notes/i)
  })

  it('accepts the exact private swap and rejects shield, proof, or binding mutations', async () => {
    const { relay, validator } = await fixtures()
    const plan = routePlan(relay)
    expect(() =>
      validator.validatePrivateSwap(privateSwapPrepared(relay, plan), plan)
    ).not.toThrow()
    expect(() =>
      validator.validatePrivateSwap(
        privateSwapPrepared(relay, plan, {
          shieldNpk: `0x${'66'.repeat(32)}`
        }),
        plan
      )
    ).toThrow(/recovered Anonymous note key/)
    expect(() =>
      validator.validatePrivateSwap(
        privateSwapPrepared(relay, plan, { grossAmount: 2_500_001n }),
        plan
      )
    ).toThrow(/unshield total differs/)
    expect(() =>
      validator.validatePrivateSwap(
        privateSwapPrepared(relay, plan, { boundAdaptParams: ZERO_32 }),
        plan
      )
    ).toThrow(/bound parameters differ/)
    expect(() =>
      validator.validatePrivateSwap(
        privateSwapPrepared(relay, plan, {
          preparedNullifier: `0x${'77'.repeat(32)}`
        }),
        plan
      )
    ).toThrow(/nullifiers differ/)
  })

  it('accepts public-native output only without a generated reshield call', async () => {
    const { relay, validator } = await fixtures()
    const plan = publicNativeRoutePlan()
    const prepared = privateSwapPrepared(relay, plan)
    expect(prepared.expectedShieldNpk).toBeUndefined()
    expect(() => validator.validatePrivateSwap(prepared, plan)).not.toThrow()
    expect(() =>
      validator.validatePrivateSwap(prepared, {
        ...plan,
        recipientAddress: '0x00000000000000000000000000000000000000B2'
      })
    ).toThrow(/recipient or all-output calls changed/i)
  })

  it('accepts only the exact direct USDT unshield proof and recipient', async () => {
    const { proxy, validator } = await fixtures()
    const estimate = unshieldEstimate('usdt')
    const transaction = proofTransaction({
      tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
      recipientAddress: RECIPIENT,
      amount: BigInt(estimate.grossPrivateDebitAtomic),
      adaptAddress: ZERO_ADDRESS,
      adaptParams: ZERO_32
    })
    const prepared: RailgunPreparedPrivateTransaction = {
      version: 1,
      operationId: estimate.operationId,
      operationKind: 'usdt',
      useRelayAdapt: false,
      transaction: {
        to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
        data: proxy.encodeFunctionData('transact', [[transaction]]),
        value: '0',
        chainId: 1
      },
      nullifiers: [NULLIFIER],
      preTransactionPois: { fixture: true },
      overallBatchMinGasPrice: GAS_PRICE.toString(),
      broadcaster: broadcaster(false),
      generatedAt: new Date().toISOString()
    }
    expect(() => validator.validateUnshield(prepared, estimate)).not.toThrow()
    expect(() =>
      validator.validateUnshield(prepared, {
        ...estimate,
        selectedNotes: [{
          nullifier: `0x${'88'.repeat(32)}`,
          eligibilityBlock: 21_999_000
        }]
      })
    ).toThrow(/selected different private notes/)
    expect(() =>
      validator.validateUnshield(prepared, {
        ...estimate,
        recipientAddress: '0x00000000000000000000000000000000000000B2'
      })
    ).toThrow(/unreviewed public unshield/)
  })

  it('accepts only the official WETH unwrap and exact native recipient calls', async () => {
    const { relay, validator } = await fixtures()
    const estimate = unshieldEstimate('weth-to-native-eth')
    const calls = [
      {
        to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
        data: relay.encodeFunctionData('unwrapBase', [0]),
        value: '0'
      },
      {
        to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
        data: relay.encodeFunctionData('transfer', [[{
          token: { tokenType: 0, tokenAddress: ZERO_ADDRESS, tokenSubID: 0 },
          to: RECIPIENT,
          value: 0
        }]]),
        value: '0'
      }
    ]
    const binding = actionHash(calls, 0n)
    const transaction = proofTransaction({
      tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
      recipientAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      amount: BigInt(estimate.grossPrivateDebitAtomic),
      adaptAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      adaptParams: binding
    })
    const prepared: RailgunPreparedPrivateTransaction = {
      version: 1,
      operationId: estimate.operationId,
      operationKind: 'weth-to-native-eth',
      useRelayAdapt: true,
      transaction: {
        to: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
        data: relay.encodeFunctionData('relay', [[transaction], {
          random: `0x${'22'.repeat(31)}`,
          requireSuccess: false,
          minGasLimit: 0,
          calls: calls.map((call) => ({ ...call, value: 0 }))
        }]),
        value: '0',
        chainId: 1
      },
      nullifiers: [NULLIFIER],
      preTransactionPois: { fixture: true },
      overallBatchMinGasPrice: GAS_PRICE.toString(),
      broadcaster: broadcaster(true, RAILGUN_ETHEREUM_WETH_ADDRESS),
      generatedAt: new Date().toISOString()
    }
    expect(() => validator.validateUnshield(prepared, estimate)).not.toThrow()
    expect(() =>
      validator.validateUnshield(prepared, {
        ...estimate,
        recipientAddress: '0x00000000000000000000000000000000000000B2'
      })
    ).toThrow(/recipient differs/)
  })
})
