import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { Interface, type Log } from 'ethers'

import type {
  AnonymousPrivateAsset,
  EthWithdrawalActivityDenomination,
  WithdrawalActivityCard,
  WithdrawalActivityDenomination,
  WithdrawalActivityLabel,
  WithdrawalActivityReport,
  WithdrawalActivityTone
} from '../../shared/privacy'
import type { NetworkTransport } from '../network/transport'
import { withEvmProvider } from '../wallet/evmRpc'
import type { EvmRpcNetwork } from '../wallet/evmRpc'
import {
  RAILGUN_ETHEREUM_CHAIN_ID,
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_RPC_URLS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS
} from './railgunProtocol'
import { validateRailgunRuntimeDirectory } from './railgunRuntime'
import {
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON
} from './railgunStorage'

const USDT_ATOMIC_PER_DOLLAR = 1_000_000n
const ETH_ATOMIC = 10n ** 18n
const MINIMUM_USDT_SIMILARITY_BAND_ATOMIC = 10_000n
const MINIMUM_ETH_SIMILARITY_BAND_ATOMIC = 100_000_000_000_000n
const SIMILARITY_PARTS_PER_100_000 = 300n
const ACTIVITY_CONFIRMATION_DEPTH = 12
export const RAILGUN_WITHDRAWAL_LOG_BLOCK_CHUNK = 5_000
const USDT_DENOMINATIONS = Object.freeze([100, 500, 1000] as const)
const ETH_DENOMINATIONS = Object.freeze(['0.1', '0.5', '1'] as const)

export interface ConfirmedUnshieldObservation {
  readonly asset?: AnonymousPrivateAsset
  readonly transactionHash: string
  readonly logIndex: number
  readonly blockNumber: number
  readonly netOutputAtomic: string
  readonly feeAtomic: string
}

export type ConfirmedUsdtUnshieldObservation = ConfirmedUnshieldObservation

export interface SelectedRailgunNoteEligibility {
  readonly eligibilityBlock: number
}

export interface RailgunWithdrawalLogRange {
  readonly fromBlock: number
  readonly toBlock: number
}

/**
 * Withdrawal guidance is a separate parent-process log scan, not part of the
 * official Engine worker. Keep it on the same live-conformance-tested RPC set
 * instead of inheriting general wallet endpoints with smaller log limits.
 */
export function railgunWithdrawalRpcNetwork(
  network: EvmRpcNetwork
): EvmRpcNetwork {
  if (network.chainId !== RAILGUN_ETHEREUM_CHAIN_ID) {
    throw new Error('RAILGUN withdrawal activity requires Ethereum mainnet')
  }
  return Object.freeze({
    chainId: network.chainId,
    name: network.name,
    rpcUrls: RAILGUN_ETHEREUM_RPC_URLS
  })
}

export function* railgunWithdrawalLogRanges(
  fromBlock: number,
  toBlock: number
): Generator<RailgunWithdrawalLogRange> {
  if (
    !Number.isSafeInteger(fromBlock) ||
    !Number.isSafeInteger(toBlock) ||
    fromBlock < 0 ||
    toBlock < 0
  ) {
    throw new Error('RAILGUN withdrawal activity block range is invalid')
  }
  for (
    let start = fromBlock;
    start <= toBlock;
    start += RAILGUN_WITHDRAWAL_LOG_BLOCK_CHUNK
  ) {
    yield {
      fromBlock: start,
      toBlock: Math.min(
        toBlock,
        start + RAILGUN_WITHDRAWAL_LOG_BLOCK_CHUNK - 1
      )
    }
  }
}

function statusForCount(count: number): {
  readonly tone: WithdrawalActivityTone
  readonly label: WithdrawalActivityLabel
} {
  if (count === 0) return { tone: 'red', label: 'Unsafe' }
  if (count <= 2) return { tone: 'red', label: 'Weak activity' }
  if (count <= 4) return { tone: 'yellow', label: 'Okay' }
  return { tone: 'green', label: 'Good / Safe activity' }
}

function denominationAtomic(
  asset: AnonymousPrivateAsset,
  denomination:
    | WithdrawalActivityDenomination
    | EthWithdrawalActivityDenomination
): bigint {
  if (asset === '0zk-usdt') {
    return BigInt(denomination) * USDT_ATOMIC_PER_DOLLAR
  }
  const [whole, fraction = ''] = String(denomination).split('.')
  return (
    BigInt(whole) * ETH_ATOMIC +
    BigInt(fraction.padEnd(18, '0').slice(0, 18) || '0')
  )
}

export function withdrawalSimilarityBandAtomic(
  denomination:
    | WithdrawalActivityDenomination
    | EthWithdrawalActivityDenomination,
  asset: AnonymousPrivateAsset = '0zk-usdt'
): bigint {
  const proportional =
    (denominationAtomic(asset, denomination) * SIMILARITY_PARTS_PER_100_000) /
    100_000n
  const minimum = asset === '0zk-usdt'
    ? MINIMUM_USDT_SIMILARITY_BAND_ATOMIC
    : MINIMUM_ETH_SIMILARITY_BAND_ATOMIC
  return proportional > minimum
    ? proportional
    : minimum
}

export function buildWithdrawalActivityReport(input: {
  readonly asset?: AnonymousPrivateAsset
  readonly selectedNotes: readonly SelectedRailgunNoteEligibility[]
  readonly observations: readonly ConfirmedUnshieldObservation[]
  readonly scannedToBlock: number
  readonly confirmationDepth?: number
  readonly ownTransactionHashes?: readonly string[]
  readonly generatedAt?: string
}): WithdrawalActivityReport {
  const asset = input.asset ?? '0zk-usdt'
  if (input.selectedNotes.length === 0) {
    throw new Error('Select at least one private note for withdrawal guidance')
  }
  const eligibilityBlock = Math.max(
    ...input.selectedNotes.map((note) => note.eligibilityBlock)
  )
  if (!Number.isSafeInteger(eligibilityBlock) || eligibilityBlock < 0) {
    throw new Error('Private note eligibility block is invalid')
  }
  if (
    !Number.isSafeInteger(input.scannedToBlock) ||
    input.scannedToBlock < eligibilityBlock
  ) {
    throw new Error('Withdrawal activity scan range is invalid')
  }
  const ownTransactions = new Set(
    (input.ownTransactionHashes ?? []).map((value) => value.toLowerCase())
  )
  const eligible = input.observations.filter((observation) => {
    if (
      !Number.isSafeInteger(observation.blockNumber) ||
      observation.blockNumber <= eligibilityBlock ||
      observation.blockNumber > input.scannedToBlock
    ) {
      return false
    }
    return (
      (observation.asset ?? '0zk-usdt') === asset &&
      !ownTransactions.has(observation.transactionHash.toLowerCase())
    )
  })

  const denominations = asset === '0zk-usdt'
    ? USDT_DENOMINATIONS
    : ETH_DENOMINATIONS
  const cards = denominations.map((denomination): WithdrawalActivityCard => {
    const target = denominationAtomic(asset, denomination)
    const proportional =
      (target * SIMILARITY_PARTS_PER_100_000) / 100_000n
    const minimum = asset === '0zk-usdt'
      ? MINIMUM_USDT_SIMILARITY_BAND_ATOMIC
      : MINIMUM_ETH_SIMILARITY_BAND_ATOMIC
    const band = proportional > minimum ? proportional : minimum
    const matches = new Set<string>()
    for (const observation of eligible) {
      const output = BigInt(observation.netOutputAtomic)
      const difference = output > target ? output - target : target - output
      if (difference <= band) {
        matches.add(observation.transactionHash.toLowerCase())
      }
    }
    const matchingTransactionHashes = [...matches].sort()
    return {
      asset,
      denomination,
      ...(asset === '0zk-usdt'
        ? { denominationUsd: denomination as WithdrawalActivityDenomination }
        : {}),
      netOutputAtomic: target.toString(),
      similarityBandAtomic: band.toString(),
      comparableConfirmedCount: matchingTransactionHashes.length,
      ...statusForCount(matchingTransactionHashes.length),
      matchingTransactionHashes
    }
  }) as unknown as WithdrawalActivityReport['cards']

  return {
    version: 1,
    asset,
    eligibilityBlock,
    scannedFromBlock: eligibilityBlock + 1,
    scannedToBlock: input.scannedToBlock,
    confirmationDepth:
      input.confirmationDepth ?? ACTIVITY_CONFIRMATION_DEPTH,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    cards
  }
}

function parseStoredReport(
  value: unknown,
  expectedAsset: AnonymousPrivateAsset
): WithdrawalActivityReport {
  if (!value || typeof value !== 'object') {
    throw new Error('Encrypted withdrawal activity state is invalid')
  }
  const report = Reflect.get(value, 'report')
  if (
    Reflect.get(value, 'version') !== 1 ||
    !report ||
    typeof report !== 'object' ||
    Reflect.get(report, 'version') !== 1 ||
    !Array.isArray(Reflect.get(report, 'cards')) ||
    Reflect.get(report, 'cards').length !== 3
  ) {
    throw new Error('Encrypted withdrawal activity state is invalid')
  }
  const normalized = structuredClone(report) as WithdrawalActivityReport
  const asset = normalized.asset ?? '0zk-usdt'
  if (asset !== expectedAsset) {
    throw new Error('Encrypted withdrawal activity asset is invalid')
  }
  return {
    ...normalized,
    asset,
    cards: normalized.cards.map((card) => ({
      ...card,
      asset: card.asset ?? asset,
      denomination: card.denomination ?? card.denominationUsd!
    })) as unknown as WithdrawalActivityReport['cards']
  }
}

export class RailgunWithdrawalActivityStore {
  readonly #filePath: string
  readonly #profileId: string
  readonly #asset: AnonymousPrivateAsset

  constructor(
    railgunDirectory: string,
    profileId: string,
    asset: AnonymousPrivateAsset = '0zk-usdt'
  ) {
    this.#filePath = join(
      railgunDirectory,
      asset === '0zk-usdt'
        ? 'withdrawal-activity.json.enc'
        : 'withdrawal-activity-weth.json.enc'
    )
    this.#profileId = profileId
    this.#asset = asset
  }

  async load(entropy: Uint8Array): Promise<WithdrawalActivityReport | undefined> {
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      const stored = await readEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'withdrawal-activity'
      )
      return stored === undefined
        ? undefined
        : parseStoredReport(stored, this.#asset)
    } finally {
      keys.wipe()
    }
  }

  async save(
    entropy: Uint8Array,
    report: WithdrawalActivityReport
  ): Promise<void> {
    if (report.asset !== this.#asset) {
      throw new Error('Withdrawal activity report asset differs from its store')
    }
    const keys = deriveRailgunKeys(entropy, this.#profileId)
    try {
      await writeEncryptedRailgunJSON(
        this.#filePath,
        keys.journalKey,
        'withdrawal-activity',
        { version: 1, report }
      )
    } finally {
      keys.wipe()
    }
  }
}

export class RailgunWithdrawalActivityScanner {
  readonly #transport: NetworkTransport
  readonly #network: EvmRpcNetwork
  readonly #interface: Interface
  readonly #topic: string

  private constructor(options: {
    readonly transport: NetworkTransport
    readonly network: EvmRpcNetwork
    readonly contractInterface: Interface
  }) {
    this.#transport = options.transport
    this.#network = railgunWithdrawalRpcNetwork(options.network)
    this.#interface = options.contractInterface
    const event = this.#interface.getEvent('Unshield')
    if (!event) throw new Error('Official RAILGUN Unshield event is unavailable')
    this.#topic = event.topicHash
  }

  static async create(options: {
    readonly runtimeDirectory: string
    readonly transport: NetworkTransport
    readonly network: EvmRpcNetwork
  }): Promise<RailgunWithdrawalActivityScanner> {
    const runtime = await validateRailgunRuntimeDirectory(
      options.runtimeDirectory
    )
    const abiPath = join(
      runtime.directory,
      'node_modules',
      '@railgun-community',
      'engine',
      'dist',
      'abi',
      'V2.1',
      'RailgunSmartWallet.json'
    )
    const abi = JSON.parse(await readFile(abiPath, 'utf8')) as unknown
    if (!Array.isArray(abi)) throw new Error('Official RAILGUN V2 ABI is invalid')
    return new RailgunWithdrawalActivityScanner({
      transport: options.transport,
      network: options.network,
      contractInterface: new Interface(abi)
    })
  }

  async scan(input: {
    readonly asset?: AnonymousPrivateAsset
    readonly selectedNotes: readonly SelectedRailgunNoteEligibility[]
    readonly ownTransactionHashes?: readonly string[]
  }): Promise<WithdrawalActivityReport> {
    const asset = input.asset ?? '0zk-usdt'
    const eligibilityBlock = Math.max(
      ...input.selectedNotes.map((note) => note.eligibilityBlock)
    )
    return withEvmProvider(this.#network, this.#transport, async (provider) => {
      const latestBlock = await provider.getBlockNumber()
      const scannedToBlock = Math.max(
        eligibilityBlock,
        latestBlock - ACTIVITY_CONFIRMATION_DEPTH
      )
      const observations: ConfirmedUnshieldObservation[] = []
      for (const { fromBlock, toBlock } of railgunWithdrawalLogRanges(
        eligibilityBlock + 1,
        scannedToBlock
      )) {
        const logs = await provider.getLogs({
          address: RAILGUN_ETHEREUM_PROXY_ADDRESS,
          topics: [this.#topic],
          fromBlock,
          toBlock
        })
        for (const log of logs) {
          const observation = this.#observation(log, asset)
          if (observation) observations.push(observation)
        }
      }
      return buildWithdrawalActivityReport({
        asset,
        selectedNotes: input.selectedNotes,
        observations,
        scannedToBlock,
        confirmationDepth: ACTIVITY_CONFIRMATION_DEPTH,
        ownTransactionHashes: input.ownTransactionHashes
      })
    })
  }

  #observation(
    log: Log,
    asset: AnonymousPrivateAsset
  ): ConfirmedUnshieldObservation | undefined {
    if (Reflect.get(log, 'removed') === true) return undefined
    const parsed = this.#interface.parseLog(log)
    if (!parsed || parsed.name !== 'Unshield') return undefined
    const token = parsed.args[1] as {
      readonly tokenType: bigint
      readonly tokenAddress: string
      readonly tokenSubID: bigint
    }
    const expectedToken = asset === '0zk-usdt'
      ? RAILGUN_ETHEREUM_USDT_ADDRESS
      : RAILGUN_ETHEREUM_WETH_ADDRESS
    if (
      token.tokenType !== 0n ||
      token.tokenAddress.toLowerCase() !==
        expectedToken.toLowerCase() ||
      token.tokenSubID !== 0n
    ) {
      return undefined
    }
    return {
      asset,
      transactionHash: log.transactionHash,
      logIndex: log.index,
      blockNumber: log.blockNumber,
      netOutputAtomic: BigInt(parsed.args[2]).toString(),
      feeAtomic: BigInt(parsed.args[3]).toString()
    }
  }
}
