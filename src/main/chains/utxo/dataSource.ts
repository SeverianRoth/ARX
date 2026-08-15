import { crypto, Transaction } from 'bitcoinjs-lib'

import type { ChainHistoryItem, JsonObject } from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import { parseCashTokenPrefix } from './cashTokens'
import { parseLitecoinTransaction } from './litecoinTransaction'
import {
  electrumFeeRateToAtomicPerVbyte,
  ElectrumRpcError,
  type ElectrumHistoryEntry,
  type ElectrumUnspent,
  type UtxoRpcClient
} from './electrum'
import { scriptHashForElectrum } from './address'
import type {
  HydratedUtxo,
  UtxoAddressType,
  UtxoChainDefinition,
  UtxoNetworkDefinition,
  UtxoTokenStatus
} from './types'

export async function verifyElectrumNetwork(options: {
  client: UtxoRpcClient
  network: UtxoNetworkDefinition
}): Promise<void> {
  const features = await options.client.request<unknown>('server.features', [])
  if (
    typeof features !== 'object' ||
    features === null ||
    !('genesis_hash' in features) ||
    typeof features.genesis_hash !== 'string' ||
    features.genesis_hash.toLowerCase() !== options.network.genesisHash
  ) {
    throw new ChainAdapterError(
      'chain_mismatch',
      'Electrum server does not match the configured chain genesis'
    )
  }
  const checkpoints = options.network.checkpoints ?? []
  if (checkpoints.length === 0) return
  const headers = await options.client.requestBatch<unknown>(
    checkpoints.map((checkpoint) => ({
      method: 'blockchain.block.header',
      params: [checkpoint.height]
    }))
  )
  headers.forEach((value, index) => {
    if (
      typeof value !== 'string' ||
      value.length !== 160 ||
      !/^[0-9a-f]+$/u.test(value)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum checkpoint header is malformed'
      )
    }
    const hash = Buffer.from(crypto.hash256(Buffer.from(value, 'hex')))
      .reverse()
      .toString('hex')
    if (hash !== checkpoints[index].hash) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'Electrum server failed the chain-specific checkpoint verification'
      )
    }
  })
}

export interface UtxoScanTarget {
  scriptPubKey: Uint8Array
  addressType: UtxoAddressType
  derivationPath: string
  /** Known branch-discovery result; omitted when the caller has not checked history. */
  historyUsed?: boolean
}

interface RawTransactionEntry {
  txid: string
  transaction: Transaction
}

interface HistoryRecord {
  txid: string
  height: number
}

const MAX_SCAN_RECORDS = 12_000
const MAX_HISTORY_RECORDS = 10_000
const MAX_HISTORY_PREVOUTS = 20_000
const MAX_RAW_TRANSACTION_COUNT = 20_000
const MAX_RAW_TRANSACTION_BYTES = 64 * 1024 * 1024
const RAW_TRANSACTION_BATCH = 50

function exactInteger(
  value: number | string,
  label: string,
  allowNegative = false
): bigint {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      `Electrum returned an unsafe numeric ${label}`
    )
  }
  const text = String(value)
  const pattern = allowNegative ? /^-?(0|[1-9][0-9]*)$/u : /^(0|[1-9][0-9]*)$/u
  if (!pattern.test(text)) {
    throw new ChainAdapterError(
      'verification_failed',
      `Electrum returned an invalid ${label}`
    )
  }
  return BigInt(text)
}

function assertTxid(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Electrum returned an invalid transaction ID'
    )
  }
}

function parseRawTransaction(
  definition: UtxoChainDefinition,
  txid: string,
  hex: unknown
): RawTransactionEntry {
  assertTxid(txid)
  if (
    typeof hex !== 'string' ||
    hex.length === 0 ||
    hex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/u.test(hex)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Electrum returned malformed transaction bytes'
    )
  }
  const encoded = Buffer.from(hex, 'hex')
  let transaction: Transaction
  let computedTxid: string
  if (definition.chainId === 'litecoin') {
    const parsed = parseLitecoinTransaction(encoded)
    transaction = parsed.transaction
    computedTxid = parsed.txid
  } else {
    try {
      transaction = Transaction.fromBuffer(encoded)
    } catch (error) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum transaction bytes cannot be decoded',
        { cause: error }
      )
    }
    if (!Buffer.from(transaction.toBuffer()).equals(encoded)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum transaction bytes use a non-canonical serialization'
      )
    }
    computedTxid = transaction.getId()
  }
  if (transaction.ins.length === 0 || transaction.outs.length === 0) {
    throw new ChainAdapterError(
      'verification_failed',
      'Electrum transaction has no inputs or outputs'
    )
  }
  if (computedTxid !== txid) {
    throw new ChainAdapterError(
      'verification_failed',
      'Electrum transaction bytes do not match the requested txid'
    )
  }
  return { txid, transaction }
}

async function fetchRawTransactions(
  client: UtxoRpcClient,
  definition: UtxoChainDefinition,
  txids: readonly string[]
): Promise<Map<string, RawTransactionEntry>> {
  const unique = [...new Set(txids)]
  if (unique.length > MAX_RAW_TRANSACTION_COUNT) {
    throw new ChainAdapterError(
      'verification_failed',
      'Electrum raw-transaction request exceeds the safety limit'
    )
  }
  unique.forEach(assertTxid)
  const transactions = new Map<string, RawTransactionEntry>()
  let aggregateBytes = 0
  for (let start = 0; start < unique.length; start += RAW_TRANSACTION_BATCH) {
    const chunk = unique.slice(start, start + RAW_TRANSACTION_BATCH)
    const hexes = await client.requestBatch<unknown>(
      chunk.map((txid) => ({
        method: 'blockchain.transaction.get',
        params: [txid, false]
      }))
    )
    chunk.forEach((txid, index) => {
      const hex = hexes[index]
      if (typeof hex === 'string') {
        aggregateBytes += Math.ceil(hex.length / 2)
        if (aggregateBytes > MAX_RAW_TRANSACTION_BYTES) {
          throw new ChainAdapterError(
            'verification_failed',
            'Electrum raw transactions exceed the aggregate byte limit'
          )
        }
      }
      transactions.set(txid, parseRawTransaction(definition, txid, hex))
    })
  }
  return transactions
}

function tokenStatusFor(
  definition: UtxoChainDefinition,
  scriptPubKey: Uint8Array,
  tokenData: unknown
): {
  status: UtxoTokenStatus
  lockingBytecode: Uint8Array
} {
  if (!definition.cashTokens) {
    return { status: 'none', lockingBytecode: Uint8Array.from(scriptPubKey) }
  }
  const parsed = parseCashTokenPrefix(scriptPubKey)
  if (parsed.status === 'malformed') {
    return { status: 'malformed', lockingBytecode: parsed.lockingBytecode }
  }
  if (parsed.status === 'present' || tokenData !== undefined) {
    return { status: 'present', lockingBytecode: parsed.lockingBytecode }
  }
  return { status: 'none', lockingBytecode: parsed.lockingBytecode }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right))
}

export async function loadHydratedUtxos(options: {
  client: UtxoRpcClient
  definition: UtxoChainDefinition
  targets: readonly UtxoScanTarget[]
}): Promise<readonly HydratedUtxo[]> {
  if (options.targets.length === 0) return []

  const unknownTargets = options.targets.filter(
    (target) => target.historyUsed === undefined
  )
  const unknownHistories = unknownTargets.length
    ? await options.client.requestBatch<unknown>(
        unknownTargets.map((target) => ({
          method: 'blockchain.scripthash.get_history',
          params: [scriptHashForElectrum(target.scriptPubKey)]
        }))
      )
    : []
  const historyUsedByScript = new Map<string, boolean>()
  unknownHistories.forEach((value, index) => {
    if (!Array.isArray(value)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum history response is malformed'
      )
    }
    historyUsedByScript.set(
      Buffer.from(unknownTargets[index].scriptPubKey).toString('hex'),
      value.length > 0
    )
  })
  const usedTargets = options.targets.filter((target) => {
    if (target.historyUsed !== undefined) return target.historyUsed
    return (
      historyUsedByScript.get(Buffer.from(target.scriptPubKey).toString('hex')) ??
      false
    )
  })
  if (usedTargets.length === 0) return []

  const results = await options.client.requestBatch<unknown>(
    usedTargets.map((target) => ({
      method: 'blockchain.scripthash.listunspent',
      params: [scriptHashForElectrum(target.scriptPubKey)]
    }))
  )
  const rows: Array<{
    target: UtxoScanTarget
    unspent: ElectrumUnspent
  }> = []
  results.forEach((value, index) => {
    if (!Array.isArray(value)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum listunspent response is malformed'
      )
    }
    for (const item of value) {
      if (
        typeof item !== 'object' ||
        item === null ||
        !('tx_hash' in item) ||
        !('tx_pos' in item) ||
        !('value' in item) ||
        !('height' in item)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Electrum returned a malformed UTXO'
        )
      }
      const unspent = item as unknown as ElectrumUnspent
      assertTxid(unspent.tx_hash)
      if (
        !Number.isSafeInteger(unspent.tx_pos) ||
        unspent.tx_pos < 0 ||
        unspent.tx_pos > 0xffff_ffff ||
        !Number.isSafeInteger(unspent.height)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Electrum returned an invalid UTXO position or height'
        )
      }
      exactInteger(unspent.value, 'UTXO value')
      rows.push({ target: usedTargets[index], unspent })
      if (rows.length > MAX_SCAN_RECORDS) {
        throw new ChainAdapterError(
          'verification_failed',
          'Electrum UTXO response exceeds the scan safety limit'
        )
      }
    }
  })

  const transactions = await fetchRawTransactions(
    options.client,
    options.definition,
    rows.map((row) => row.unspent.tx_hash)
  )
  const byOutpoint = new Map<string, HydratedUtxo>()
  for (const row of rows) {
    const transaction = transactions.get(row.unspent.tx_hash)?.transaction
    const output = transaction?.outs[row.unspent.tx_pos]
    if (!output) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum UTXO references a missing transaction output'
      )
    }
    const reportedValue = exactInteger(row.unspent.value, 'UTXO value')
    if (output.value !== reportedValue) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum UTXO value does not match its transaction output'
      )
    }
    const token = tokenStatusFor(
      options.definition,
      output.script,
      row.unspent.token_data
    )
    if (!bytesEqual(token.lockingBytecode, row.target.scriptPubKey)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum returned a UTXO for a different locking script'
      )
    }
    const hydrated: HydratedUtxo = {
      txid: row.unspent.tx_hash,
      vout: row.unspent.tx_pos,
      value: output.value,
      scriptPubKey: Uint8Array.from(output.script),
      height: row.unspent.height,
      addressType: row.target.addressType,
      derivationPath: row.target.derivationPath,
      tokenStatus: token.status
    }
    const outpoint = `${hydrated.txid}:${hydrated.vout}`
    const existing = byOutpoint.get(outpoint)
    if (
      existing &&
      (existing.value !== hydrated.value ||
        !bytesEqual(existing.scriptPubKey, hydrated.scriptPubKey) ||
        existing.height !== hydrated.height ||
        existing.addressType !== hydrated.addressType ||
        existing.derivationPath !== hydrated.derivationPath ||
        existing.tokenStatus !== hydrated.tokenStatus)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum returned conflicting copies of the same UTXO'
      )
    }
    byOutpoint.set(outpoint, hydrated)
  }
  return [...byOutpoint.values()].sort(
    (left, right) => left.txid.localeCompare(right.txid) || left.vout - right.vout
  )
}

function ownedOutput(
  definition: UtxoChainDefinition,
  outputScript: Uint8Array,
  targetScripts: readonly Uint8Array[]
): { owned: boolean; tokenStatus: UtxoTokenStatus } {
  const token = tokenStatusFor(definition, outputScript, undefined)
  return {
    owned: targetScripts.some((script) => bytesEqual(script, token.lockingBytecode)),
    tokenStatus: token.status
  }
}

export async function loadHistoryItems(options: {
  client: UtxoRpcClient
  definition: UtxoChainDefinition
  targets: readonly UtxoScanTarget[]
  assetId: string
  cursor?: string
  limit?: number
}): Promise<{
  items: readonly ChainHistoryItem[]
  nextCursor?: string
  complete: boolean
}> {
  const offset = options.cursor === undefined ? 0 : Number(options.cursor)
  const limit = options.limit ?? 50
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw new ChainAdapterError('invalid_request', 'History cursor or limit is invalid')
  }
  const histories = await options.client.requestBatch<unknown>(
    options.targets.map((target) => ({
      method: 'blockchain.scripthash.get_history',
      params: [scriptHashForElectrum(target.scriptPubKey)]
    }))
  )
  const records = new Map<string, HistoryRecord>()
  for (const value of histories) {
    if (!Array.isArray(value)) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum history response is malformed'
      )
    }
    for (const item of value) {
      if (
        typeof item !== 'object' ||
        item === null ||
        !('tx_hash' in item) ||
        !('height' in item)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Electrum returned a malformed history item'
        )
      }
      const entry = item as ElectrumHistoryEntry
      assertTxid(entry.tx_hash)
      if (!Number.isSafeInteger(entry.height)) {
        throw new ChainAdapterError(
          'verification_failed',
          'Electrum returned an invalid history height'
        )
      }
      const existing = records.get(entry.tx_hash)
      records.set(entry.tx_hash, {
        txid: entry.tx_hash,
        height: Math.max(existing?.height ?? Number.MIN_SAFE_INTEGER, entry.height)
      })
      if (records.size > MAX_HISTORY_RECORDS) {
        throw new ChainAdapterError(
          'verification_failed',
          'Electrum history exceeds the scan safety limit'
        )
      }
    }
  }
  const sorted = [...records.values()].sort(
    (left, right) =>
      (right.height <= 0 ? Number.MAX_SAFE_INTEGER : right.height) -
        (left.height <= 0 ? Number.MAX_SAFE_INTEGER : left.height) ||
      left.txid.localeCompare(right.txid)
  )
  const page = sorted.slice(offset, offset + limit)
  const transactions = await fetchRawTransactions(
    options.client,
    options.definition,
    page.map((record) => record.txid)
  )
  const previousTxids = new Set<string>()
  for (const record of page) {
    const transaction = transactions.get(record.txid)?.transaction
    if (!transaction) continue
    for (const input of transaction.ins) {
      const txid = Buffer.from(input.hash).reverse().toString('hex')
      if (!/^0{64}$/u.test(txid)) previousTxids.add(txid)
      if (previousTxids.size > MAX_HISTORY_PREVOUTS) {
        throw new ChainAdapterError(
          'verification_failed',
          'Electrum history prevouts exceed the scan safety limit'
        )
      }
    }
  }
  const previous = await fetchRawTransactions(
    options.client,
    options.definition,
    [...previousTxids]
  )
  const targetScripts = options.targets.map((target) => target.scriptPubKey)
  const items: ChainHistoryItem[] = page.map((record) => {
    const transaction = transactions.get(record.txid)?.transaction
    if (!transaction) {
      throw new ChainAdapterError('verification_failed', 'History transaction is missing')
    }
    let received = 0n
    let spent = 0n
    let totalInputs = 0n
    let containsTokens = false
    let touchesAccount = false
    let hasCoinbaseInput = false
    let spendsOwnedInput = false
    let hasPositiveExternalOutput = false
    const inputOutpoints = new Set<string>()
    for (const output of transaction.outs) {
      if (output.value < 0n) {
        throw new ChainAdapterError(
          'verification_failed',
          'History transaction contains a negative output'
        )
      }
      const owned = ownedOutput(options.definition, output.script, targetScripts)
      if (owned.owned) {
        received += output.value
        touchesAccount = true
      } else if (output.value > 0n) {
        hasPositiveExternalOutput = true
      }
      if (owned.owned && owned.tokenStatus !== 'none') containsTokens = true
    }
    for (const input of transaction.ins) {
      const txid = Buffer.from(input.hash).reverse().toString('hex')
      const nullPrevout = /^0{64}$/u.test(txid)
      if (nullPrevout) {
        if (
          hasCoinbaseInput ||
          transaction.ins.length !== 1 ||
          input.index !== 0xffff_ffff ||
          input.script.byteLength < 2 ||
          input.script.byteLength > 100
        ) {
          throw new ChainAdapterError(
            'verification_failed',
            'History transaction has a malformed coinbase input'
          )
        }
        hasCoinbaseInput = true
        continue
      }
      const outpoint = `${txid}:${input.index}`
      if (inputOutpoints.has(outpoint)) {
        throw new ChainAdapterError(
          'verification_failed',
          'History transaction spends a duplicate outpoint'
        )
      }
      inputOutpoints.add(outpoint)
      const previousOutput = previous.get(txid)?.transaction.outs[input.index]
      if (!previousOutput) {
        throw new ChainAdapterError(
          'verification_failed',
          'History input references an unavailable previous output'
        )
      }
      totalInputs += previousOutput.value
      const owned = ownedOutput(options.definition, previousOutput.script, targetScripts)
      if (owned.owned) {
        spent += previousOutput.value
        touchesAccount = true
        spendsOwnedInput = true
      }
      if (owned.owned && owned.tokenStatus !== 'none') containsTokens = true
    }
    if (!touchesAccount) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum history transaction does not touch the scanned account'
      )
    }
    const totalOutputs = transaction.outs.reduce(
      (total, output) => total + output.value,
      0n
    )
    if (!hasCoinbaseInput && totalInputs < totalOutputs) {
      throw new ChainAdapterError(
        'verification_failed',
        'History transaction outputs exceed its referenced inputs'
      )
    }
    const net = received - spent
    const direction = spendsOwnedInput
      ? hasPositiveExternalOutput
        ? 'sent'
        : 'self'
      : 'received'
    const metadata: JsonObject = {
      receivedAtomic: received.toString(),
      spentAtomic: spent.toString(),
      feeAtomic: totalInputs >= totalOutputs
        ? (totalInputs - totalOutputs).toString()
        : '0',
      containsUnsupportedCashTokens: containsTokens
    }
    return {
      id: record.txid,
      transactionId: record.txid,
      status: record.height > 0 ? 'confirmed' : 'pending',
      direction,
      assetId: options.assetId,
      amountAtomic: (net < 0n ? -net : net).toString(),
      blockReference: record.height > 0 ? String(record.height) : undefined,
      metadata
    }
  })
  const nextOffset = offset + page.length
  return {
    items,
    nextCursor: nextOffset < sorted.length ? String(nextOffset) : undefined,
    complete: nextOffset >= sorted.length
  }
}

export async function loadFeeRate(options: {
  client: UtxoRpcClient
  definition: UtxoChainDefinition
  explicit?: string
}): Promise<bigint> {
  if (options.explicit !== undefined) {
    return exactInteger(options.explicit, 'fee rate')
  }
  let estimated: bigint | undefined
  let relay: bigint | undefined
  try {
    const [estimateValue, relayValue] = await options.client.requestBatch<
      number | string
    >([
      { method: 'blockchain.estimatefee', params: [6] },
      { method: 'blockchain.relayfee', params: [] }
    ])
    estimated = electrumFeeRateToAtomicPerVbyte(estimateValue)
    relay = electrumFeeRateToAtomicPerVbyte(relayValue)
  } catch (error) {
    if (!(error instanceof ElectrumRpcError)) throw error
  }
  let feeRate =
    estimated ?? relay ?? options.definition.defaultFeeRateAtomicPerVbyte
  if (relay !== undefined && relay > feeRate) feeRate = relay
  if (feeRate < options.definition.minimumFeeRateAtomicPerVbyte) {
    feeRate = options.definition.minimumFeeRateAtomicPerVbyte
  }
  if (feeRate > options.definition.maximumFeeRateAtomicPerVbyte) {
    throw new ChainAdapterError(
      'fee_unavailable',
      'Electrum fee estimate exceeds the configured safety maximum'
    )
  }
  return feeRate
}
