import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  AbiCoder,
  getAddress,
  Interface,
  keccak256,
  type InterfaceAbi,
  type TransactionDescription
} from 'ethers'

import {
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunPreparedPrivateTransaction,
  type RailgunPrivateTransferEstimate,
  type RailgunUnshieldEstimate
} from './railgunProtocol'
import {
  assertRailgunPrivateSwapCalls,
  type RailgunPrivateSwapRoutePlan
} from './railgunPrivateSwap'
import { validateRailgunRuntimeDirectory } from './railgunRuntime'

type TupleLike = Readonly<Record<string, unknown>> & readonly unknown[]

function tuple(value: unknown, label: string): TupleLike {
  if (!value || typeof value !== 'object') {
    throw new Error(`${label} is not an ABI tuple`)
  }
  return value as TupleLike
}

function field(
  value: TupleLike,
  name: string,
  index: number
): unknown {
  return value[name] ?? value[index]
}

function array(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} is not an ABI array`)
  return value
}

function address(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} is not an address`)
  return getAddress(value)
}

function bytes32Address(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^0x[a-fA-F0-9]{64}$/u.test(value)) {
    throw new Error(`${label} is not a bytes32 address`)
  }
  return getAddress(`0x${value.slice(-40)}`)
}

function bigint(value: unknown, label: string): bigint {
  try {
    return BigInt(value as bigint)
  } catch {
    throw new Error(`${label} is not an integer`)
  }
}

function parse(
  iface: Interface,
  data: string,
  expectedName: string
): TransactionDescription {
  const parsed = iface.parseTransaction({ data })
  if (!parsed || parsed.name !== expectedName) {
    throw new Error(`RAILGUN transaction is not ${expectedName}`)
  }
  return parsed
}

function decodedRelayCalls(parsed: TransactionDescription): readonly TupleLike[] {
  const actionData = tuple(parsed.args[1], 'Relay Adapt action data')
  return array(field(actionData, 'calls', 3), 'Relay Adapt calls').map((value) =>
    tuple(value, 'Relay Adapt call')
  )
}

function assertPreparedNullifiers(
  transactions: readonly unknown[],
  prepared: RailgunPreparedPrivateTransaction
): void {
  const decoded = transactions.flatMap((value) =>
    array(
      field(tuple(value, 'RAILGUN transaction'), 'nullifiers', 2),
      'RAILGUN nullifiers'
    ).map((nullifier) => String(nullifier).toLowerCase())
  )
  const expected = prepared.nullifiers.map((value) => value.toLowerCase())
  if (
    decoded.length !== expected.length ||
    decoded.some((value, index) => value !== expected[index])
  ) {
    throw new Error('Prepared RAILGUN nullifiers differ from outer transaction')
  }
}

function relayAdaptParams(
  transactions: readonly unknown[],
  parsed: TransactionDescription
): {
  readonly hash: string
  readonly requireSuccess: boolean
  readonly minGasLimit: bigint
} {
  const actionData = tuple(parsed.args[1], 'Relay Adapt action data')
  const random = String(field(actionData, 'random', 0))
  const requireSuccess = field(actionData, 'requireSuccess', 1)
  if (typeof requireSuccess !== 'boolean') {
    throw new Error('Relay Adapt success policy is invalid')
  }
  const minGasLimit = bigint(
    field(actionData, 'minGasLimit', 2),
    'Relay Adapt minimum gas limit'
  )
  const calls = decodedRelayCalls(parsed).map((call) => [
    address(field(call, 'to', 0), 'Relay Adapt call target'),
    String(field(call, 'data', 1)),
    bigint(field(call, 'value', 2), 'Relay Adapt call value')
  ])
  const nullifiers = transactions.map((value) =>
    array(
      field(tuple(value, 'RAILGUN transaction'), 'nullifiers', 2),
      'RAILGUN nullifiers'
    ).map(String)
  )
  const encoded = AbiCoder.defaultAbiCoder().encode(
    [
      'bytes32[][] nullifiers',
      'uint256 transactionsLength',
      'tuple(bytes31 random, bool requireSuccess, uint256 minGasLimit, tuple(address to, bytes data, uint256 value)[] calls) actionData'
    ],
    [nullifiers, transactions.length, [random, requireSuccess, minGasLimit, calls]]
  )
  return { hash: keccak256(encoded), requireSuccess, minGasLimit }
}

function assertCallEquals(
  call: TupleLike,
  expected: { readonly to: string; readonly data: string; readonly value: string }
): void {
  if (
    address(field(call, 'to', 0), 'Relay Adapt call target') !==
      getAddress(expected.to) ||
    String(field(call, 'data', 1)).toLowerCase() !== expected.data.toLowerCase() ||
    bigint(field(call, 'value', 2), 'Relay Adapt call value') !==
      BigInt(expected.value)
  ) {
    throw new Error('Relay Adapt embedded call differs from review')
  }
}

function transactionUnshield(
  transactions: readonly unknown[],
  options: {
    readonly tokenAddress: string
    readonly grossAmount: bigint
    readonly recipientAddress: string
    readonly overallBatchMinGasPrice: bigint
    readonly adaptAddress: string
    readonly adaptParams: string
  }
): void {
  let total = 0n
  for (const value of transactions) {
    const transaction = tuple(value, 'RAILGUN transaction')
    const bound = tuple(field(transaction, 'boundParams', 4), 'RAILGUN bound params')
    if (
      bigint(field(bound, 'chainID', 3), 'RAILGUN chain ID') !== 1n ||
      bigint(field(bound, 'minGasPrice', 1), 'RAILGUN minimum gas price') !==
        options.overallBatchMinGasPrice ||
      address(field(bound, 'adaptContract', 4), 'RAILGUN adapt contract') !==
        getAddress(options.adaptAddress) ||
      String(field(bound, 'adaptParams', 5)).toLowerCase() !==
        options.adaptParams.toLowerCase()
    ) {
      throw new Error('RAILGUN proof bound parameters differ from review')
    }
    const preimage = tuple(
      field(transaction, 'unshieldPreimage', 5),
      'RAILGUN unshield preimage'
    )
    const token = tuple(field(preimage, 'token', 1), 'RAILGUN unshield token')
    const unshieldValue = bigint(
      field(preimage, 'value', 2),
      'RAILGUN unshield value'
    )
    const unshieldFlag = bigint(
      field(bound, 'unshield', 2),
      'RAILGUN unshield flag'
    )
    if (unshieldValue === 0n) {
      if (unshieldFlag !== 0n) {
        throw new Error('RAILGUN transaction has an empty flagged unshield')
      }
      continue
    }
    if (
      unshieldFlag !== 1n ||
      bigint(field(token, 'tokenType', 0), 'RAILGUN unshield token type') !== 0n ||
      bigint(field(token, 'tokenSubID', 2), 'RAILGUN unshield token sub-ID') !== 0n ||
      address(field(token, 'tokenAddress', 1), 'RAILGUN unshield token address') !==
        getAddress(options.tokenAddress) ||
      bytes32Address(field(preimage, 'npk', 0), 'RAILGUN unshield recipient') !==
        getAddress(options.recipientAddress)
    ) {
      throw new Error('RAILGUN proof contains an unreviewed public unshield')
    }
    total += unshieldValue
  }
  if (total !== options.grossAmount) {
    throw new Error('RAILGUN proof unshield total differs from review')
  }
}

function assertPrivateOnlyTransactions(
  transactions: readonly unknown[],
  overallBatchMinGasPrice: bigint
): void {
  let commitments = 0
  for (const value of transactions) {
    const transaction = tuple(value, 'RAILGUN transaction')
    const bound = tuple(field(transaction, 'boundParams', 4), 'RAILGUN bound params')
    const outputs = array(
      field(transaction, 'commitments', 3),
      'RAILGUN commitments'
    )
    if (
      bigint(field(bound, 'chainID', 3), 'RAILGUN chain ID') !== 1n ||
      bigint(field(bound, 'minGasPrice', 1), 'RAILGUN minimum gas price') !==
        overallBatchMinGasPrice ||
      bigint(field(bound, 'unshield', 2), 'RAILGUN unshield flag') !== 0n ||
      address(field(bound, 'adaptContract', 4), 'RAILGUN adapt contract') !==
        getAddress('0x0000000000000000000000000000000000000000') ||
      String(field(bound, 'adaptParams', 5)).toLowerCase() !==
        `0x${'00'.repeat(32)}` ||
      bigint(
        field(
          tuple(
            field(transaction, 'unshieldPreimage', 5),
            'RAILGUN unshield preimage'
          ),
          'value',
          2
        ),
        'RAILGUN unshield value'
      ) !== 0n ||
      outputs.some(
        (commitment) => !/^0x[a-fA-F0-9]{64}$/u.test(String(commitment))
      )
    ) {
      throw new Error('Private transfer proof contains an unreviewed public action')
    }
    commitments += outputs.length
  }
  if (commitments === 0) {
    throw new Error('Private transfer proof contains no private output commitment')
  }
}

export class RailgunPrivateTransactionValidator {
  readonly #relayAdapt: Interface
  readonly #railgunProxy: Interface

  private constructor(relayAdapt: Interface, railgunProxy: Interface) {
    this.#relayAdapt = relayAdapt
    this.#railgunProxy = railgunProxy
  }

  static async create(runtimeDirectory: string): Promise<RailgunPrivateTransactionValidator> {
    const runtime = await validateRailgunRuntimeDirectory(runtimeDirectory)
    const engineAbi = join(
      runtime.directory,
      'node_modules',
      '@railgun-community',
      'engine',
      'dist',
      'abi'
    )
    const [relaySerialized, proxySerialized] = await Promise.all([
      readFile(join(engineAbi, 'V2', 'RelayAdapt.json'), 'utf8'),
      readFile(join(engineAbi, 'V2.1', 'RailgunSmartWallet.json'), 'utf8')
    ])
    return new RailgunPrivateTransactionValidator(
      new Interface(JSON.parse(relaySerialized) as InterfaceAbi),
      new Interface(JSON.parse(proxySerialized) as InterfaceAbi)
    )
  }

  validatePrivateSwap(
    prepared: RailgunPreparedPrivateTransaction,
    plan: RailgunPrivateSwapRoutePlan
  ): void {
    const direction = plan.direction ?? 'usdt-to-weth'
    const publicNative = (plan.outputMode ?? 'private') === 'public-native'
    const expectedKind = publicNative
      ? 'usdt-to-native-eth'
      : direction === 'weth-to-usdt'
        ? 'private-weth-to-usdt'
        : 'private-usdt-to-weth'
    const inputToken = direction === 'weth-to-usdt'
      ? RAILGUN_ETHEREUM_WETH_ADDRESS
      : RAILGUN_ETHEREUM_USDT_ADDRESS
    const outputToken = direction === 'weth-to-usdt'
      ? RAILGUN_ETHEREUM_USDT_ADDRESS
      : RAILGUN_ETHEREUM_WETH_ADDRESS
    if (
      prepared.operationId !== plan.operationId ||
      prepared.operationKind !== expectedKind ||
      !prepared.useRelayAdapt ||
      prepared.transaction.chainId !== 1 ||
      getAddress(prepared.transaction.to) !==
        getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS) ||
      BigInt(prepared.transaction.value) !== 0n
    ) {
      throw new Error('Prepared private swap identity or outer target is invalid')
    }
    assertRailgunPrivateSwapCalls(plan)
    const parsed = parse(this.#relayAdapt, prepared.transaction.data, 'relay')
    const transactions = array(parsed.args[0], 'RAILGUN transactions')
    assertPreparedNullifiers(transactions, prepared)
    const binding = relayAdaptParams(transactions, parsed)
    if (binding.requireSuccess || binding.minGasLimit <= 0n) {
      throw new Error('Private swap Relay Adapt execution policy is invalid')
    }
    const calls = decodedRelayCalls(parsed)
    const generatedShieldCallCount = publicNative ? 0 : 1
    if (calls.length !== plan.crossContractCalls.length + generatedShieldCallCount) {
      throw new Error('Relay Adapt private swap call count changed')
    }
    plan.crossContractCalls.forEach((call, index) => {
      assertCallEquals(calls[index], call)
    })
    if (publicNative) {
      if (
        direction !== 'usdt-to-weth' ||
        !plan.recipientAddress ||
        prepared.expectedShieldNpk !== undefined
      ) {
        throw new Error('Public native exit identity or recipient is invalid')
      }
    } else {
      const shieldCall = calls.at(-1)!
      if (
        address(field(shieldCall, 'to', 0), 'Relay Adapt shield target') !==
          getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS) ||
        bigint(field(shieldCall, 'value', 2), 'Relay Adapt shield value') !== 0n
      ) {
        throw new Error('Relay Adapt private swap has an invalid shield call')
      }
      const shield = parse(
        this.#relayAdapt,
        String(field(shieldCall, 'data', 1)),
        'shield'
      )
      const requests = array(shield.args[0], 'Relay Adapt shield requests')
      if (requests.length !== 1) {
        throw new Error('Private swap must shield exactly one output asset')
      }
      const preimage = tuple(
        field(tuple(requests[0], 'Relay Adapt shield request'), 'preimage', 0),
        'Relay Adapt shield preimage'
      )
      const token = tuple(field(preimage, 'token', 1), 'Relay Adapt shield token')
      if (
        address(field(token, 'tokenAddress', 1), 'Relay Adapt shield token address') !==
          getAddress(outputToken) ||
        bigint(field(preimage, 'value', 2), 'Relay Adapt shield amount') !== 0n ||
        typeof prepared.expectedShieldNpk !== 'string' ||
        String(field(preimage, 'npk', 0)).toLowerCase() !==
          prepared.expectedShieldNpk.toLowerCase()
      ) {
        throw new Error(
          'Private swap does not reshield its complete output to the recovered Anonymous note key'
        )
      }
    }
    transactionUnshield(transactions, {
      tokenAddress: inputToken,
      grossAmount: BigInt(plan.grossInputAtomic ?? plan.grossUsdtAmountAtomic),
      recipientAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      overallBatchMinGasPrice: BigInt(prepared.overallBatchMinGasPrice),
      adaptAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      adaptParams: binding.hash
    })
  }

  validateUnshield(
    prepared: RailgunPreparedPrivateTransaction,
    estimate: RailgunUnshieldEstimate
  ): void {
    if (
      prepared.operationId !== estimate.operationId ||
      prepared.operationKind !== estimate.kind ||
      prepared.transaction.chainId !== 1 ||
      BigInt(prepared.transaction.value) !== 0n
    ) {
      throw new Error('Prepared unshield identity or outer value is invalid')
    }
    const reviewedNullifiers = estimate.selectedNotes.map((note) =>
      note.nullifier.toLowerCase()
    )
    if (
      reviewedNullifiers.length !== prepared.nullifiers.length ||
      prepared.nullifiers.some(
        (nullifier, index) =>
          nullifier.toLowerCase() !== reviewedNullifiers[index]
      )
    ) {
      throw new Error('Prepared unshield selected different private notes')
    }
    if (estimate.kind === 'usdt') {
      if (
        prepared.useRelayAdapt ||
        getAddress(prepared.transaction.to) !==
          getAddress(RAILGUN_ETHEREUM_PROXY_ADDRESS)
      ) {
        throw new Error('USDT unshield must directly target the RAILGUN proxy')
      }
      const parsed = parse(this.#railgunProxy, prepared.transaction.data, 'transact')
      const transactions = array(parsed.args[0], 'RAILGUN transactions')
      assertPreparedNullifiers(transactions, prepared)
      transactionUnshield(transactions, {
        tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
        grossAmount: BigInt(estimate.grossPrivateDebitAtomic),
        recipientAddress: estimate.recipientAddress,
        overallBatchMinGasPrice: BigInt(prepared.overallBatchMinGasPrice),
        adaptAddress: '0x0000000000000000000000000000000000000000',
        adaptParams: `0x${'00'.repeat(32)}`
      })
      return
    }

    if (
      !prepared.useRelayAdapt ||
      getAddress(prepared.transaction.to) !==
        getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS)
    ) {
      throw new Error('Native ETH unshield must target Relay Adapt')
    }
    const parsed = parse(this.#relayAdapt, prepared.transaction.data, 'relay')
    const transactions = array(parsed.args[0], 'RAILGUN transactions')
    assertPreparedNullifiers(transactions, prepared)
    const binding = relayAdaptParams(transactions, parsed)
    if (binding.requireSuccess || binding.minGasLimit !== 0n) {
      throw new Error('Native ETH Relay Adapt execution policy is invalid')
    }
    const calls = decodedRelayCalls(parsed)
    if (calls.length !== 2) {
      throw new Error('Native ETH unshield must contain unwrap and transfer only')
    }
    const unwrap = parse(
      this.#relayAdapt,
      String(field(calls[0], 'data', 1)),
      'unwrapBase'
    )
    const transfer = parse(
      this.#relayAdapt,
      String(field(calls[1], 'data', 1)),
      'transfer'
    )
    if (
      address(field(calls[0], 'to', 0), 'Base-token unwrap target') !==
        getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS) ||
      address(field(calls[1], 'to', 0), 'Base-token transfer target') !==
        getAddress(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS) ||
      bigint(field(calls[0], 'value', 2), 'Base-token unwrap call value') !== 0n ||
      bigint(field(calls[1], 'value', 2), 'Base-token transfer call value') !== 0n ||
      bigint(unwrap.args[0], 'Base-token unwrap amount') !== 0n
    ) {
      throw new Error('Native ETH unshield outer calls differ from official recipe')
    }
    const transfers = array(transfer.args[0], 'Base-token transfers')
    if (transfers.length !== 1) {
      throw new Error('Native ETH unshield must transfer to one recipient')
    }
    const transferValue = tuple(transfers[0], 'Base-token transfer')
    const transferToken = tuple(
      field(transferValue, 'token', 0),
      'Base-token transfer token'
    )
    if (
      address(field(transferToken, 'tokenAddress', 1), 'Base-token address') !==
        getAddress('0x0000000000000000000000000000000000000000') ||
      address(field(transferValue, 'to', 1), 'Base-token recipient') !==
        getAddress(estimate.recipientAddress) ||
      bigint(field(transferValue, 'value', 2), 'Base-token transfer amount') !== 0n
    ) {
      throw new Error('Native ETH unshield recipient differs from review')
    }
    transactionUnshield(transactions, {
      tokenAddress: RAILGUN_ETHEREUM_WETH_ADDRESS,
      grossAmount: BigInt(estimate.grossPrivateDebitAtomic),
      recipientAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      overallBatchMinGasPrice: BigInt(prepared.overallBatchMinGasPrice),
      adaptAddress: RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
      adaptParams: binding.hash
    })
  }

  validatePrivateTransfer(
    prepared: RailgunPreparedPrivateTransaction,
    estimate: RailgunPrivateTransferEstimate
  ): void {
    const expectedKind = (estimate.asset ?? '0zk-usdt') === '0zk-weth'
      ? 'private-weth-transfer'
      : 'private-usdt-transfer'
    if (
      prepared.operationId !== estimate.operationId ||
      prepared.operationKind !== expectedKind ||
      prepared.useRelayAdapt ||
      prepared.transaction.chainId !== 1 ||
      getAddress(prepared.transaction.to) !==
        getAddress(RAILGUN_ETHEREUM_PROXY_ADDRESS) ||
      BigInt(prepared.transaction.value) !== 0n
    ) {
      throw new Error('Prepared private transfer identity or target is invalid')
    }
    if (
      estimate.selectedNullifiers.length !== prepared.nullifiers.length ||
      prepared.nullifiers.some(
        (nullifier, index) =>
          nullifier.toLowerCase() !==
          estimate.selectedNullifiers[index]?.toLowerCase()
      )
    ) {
      throw new Error('Prepared private transfer selected different private notes')
    }
    const parsed = parse(this.#railgunProxy, prepared.transaction.data, 'transact')
    const transactions = array(parsed.args[0], 'RAILGUN transactions')
    assertPreparedNullifiers(transactions, prepared)
    assertPrivateOnlyTransactions(
      transactions,
      BigInt(estimate.overallBatchMinGasPrice)
    )
  }
}
