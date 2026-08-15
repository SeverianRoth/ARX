import type { ChainHistoryItem } from '../foundation/adapter'
import { ChainAdapterError } from '../foundation/errors'
import { decodeTronAddress } from './address'
import {
  asArray,
  asObject,
  asString,
  decodeAbiUint256,
  decodeHex,
  parseInteger,
  topicToTronAddress,
  type TronJsonObject
} from './codec'
import type { TronTokenDefinition } from './types'
import { TRON_ASSET_TRX } from './types'

export const TRC20_TRANSFER_TOPIC =
  'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

function transactionStatus(transaction: TronJsonObject): 'confirmed' | 'failed' {
  if (transaction.ret === undefined) return 'confirmed'
  const results = asArray(transaction.ret, 'TRON transaction result')
  if (results.length === 0) return 'confirmed'
  const result = asObject(results[0], 'TRON transaction result')
  return result.contractRet === 'SUCCESS' ? 'confirmed' : 'failed'
}

function direction(
  accountHex: string,
  fromHex: string,
  toHex: string
): 'received' | 'sent' | 'self' | undefined {
  if (fromHex === accountHex && toHex === accountHex) return 'self'
  if (fromHex === accountHex) return 'sent'
  if (toHex === accountHex) return 'received'
  return undefined
}

function timestamp(value: bigint): string {
  const number = Number(value)
  if (!Number.isSafeInteger(number)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON block timestamp is outside the supported range'
    )
  }
  return new Date(number).toISOString()
}

function blockDetails(block: TronJsonObject): {
  readonly number: bigint
  readonly timestamp: string
} {
  const header = asObject(block.block_header, 'TRON history block header')
  const raw = asObject(header.raw_data, 'TRON history block raw data')
  const number = parseInteger(raw.number, 'TRON history block number')
  return { number, timestamp: timestamp(parseInteger(raw.timestamp, 'TRON block time')) }
}

function receiptMap(value: unknown): Map<string, TronJsonObject> {
  const list = Array.isArray(value)
    ? value
    : (() => {
        const response = asObject(value, 'TRON block receipts')
        return response.transactionInfo ?? response.transaction_info ?? []
      })()
  const receipts = asArray(list, 'TRON block receipt list')
  const result = new Map<string, TronJsonObject>()
  for (const receiptValue of receipts) {
    const receipt = asObject(receiptValue, 'TRON transaction receipt')
    const id = asString(receipt.id, 'TRON receipt transaction ID').toLowerCase()
    if (/^[0-9a-f]{64}$/u.test(id)) result.set(id, receipt)
  }
  return result
}

function receiptStatus(
  receipt: TronJsonObject | undefined,
  fallback: 'confirmed' | 'failed'
): 'confirmed' | 'failed' {
  if (!receipt || receipt.result === undefined) return fallback
  return receipt.result === 'SUCCESS' ? 'confirmed' : 'failed'
}

function transactionContract(transaction: TronJsonObject): {
  readonly type: string
  readonly value: TronJsonObject
} | undefined {
  const raw = asObject(transaction.raw_data, 'TRON history raw_data')
  const contracts = asArray(raw.contract, 'TRON history contracts')
  if (contracts.length !== 1) return undefined
  const contract = asObject(contracts[0], 'TRON history contract')
  const parameter = asObject(contract.parameter, 'TRON history parameter')
  return {
    type: asString(contract.type, 'TRON history contract type'),
    value: asObject(parameter.value, 'TRON history contract value')
  }
}

function parseTrxItem(options: {
  readonly transaction: TronJsonObject
  readonly receipt: TronJsonObject | undefined
  readonly transactionId: string
  readonly accountHex: string
  readonly blockNumber: bigint
  readonly timestamp: string
}): ChainHistoryItem | undefined {
  const contract = transactionContract(options.transaction)
  if (!contract || contract.type !== 'TransferContract') return undefined
  const from = decodeTronAddress(
    asString(contract.value.owner_address, 'TRON history sender')
  )
  const to = decodeTronAddress(
    asString(contract.value.to_address, 'TRON history recipient')
  )
  const itemDirection = direction(options.accountHex, from.hex, to.hex)
  if (!itemDirection) return undefined
  const amount = parseInteger(contract.value.amount, 'TRON history amount')
  return {
    id: options.transactionId,
    transactionId: options.transactionId,
    status: receiptStatus(
      options.receipt,
      transactionStatus(options.transaction)
    ),
    direction: itemDirection,
    assetId: TRON_ASSET_TRX,
    amountAtomic: amount.toString(),
    counterparty:
      itemDirection === 'received'
        ? from.base58
        : itemDirection === 'sent'
          ? to.base58
          : undefined,
    blockReference: options.blockNumber.toString(),
    timestamp: options.timestamp
  }
}

function logContractHex(log: TronJsonObject): string {
  const value = asString(log.address, 'TRC-20 log contract').replace(/^0x/u, '')
  if (/^[0-9a-fA-F]{40}$/u.test(value)) return `41${value.toLowerCase()}`
  return decodeTronAddress(value).hex
}

function parseTrc20Logs(options: {
  readonly receipt: TronJsonObject | undefined
  readonly transactionId: string
  readonly transactionStatus: 'confirmed' | 'failed'
  readonly accountHex: string
  readonly blockNumber: bigint
  readonly timestamp: string
  readonly tokensByContract: ReadonlyMap<string, TronTokenDefinition>
}): ChainHistoryItem[] {
  if (!options.receipt || options.receipt.log === undefined) return []
  const logs = asArray(options.receipt.log, 'TRON receipt logs')
  const items: ChainHistoryItem[] = []
  logs.forEach((logValue, index) => {
    const log = asObject(logValue, 'TRC-20 transfer log')
    const token = options.tokensByContract.get(logContractHex(log))
    if (!token) return
    const topics = asArray(log.topics, 'TRC-20 transfer topics')
    if (
      topics.length < 3 ||
      asString(topics[0], 'TRC-20 event topic').replace(/^0x/u, '').toLowerCase() !==
        TRC20_TRANSFER_TOPIC
    ) {
      return
    }
    const from = decodeTronAddress(topicToTronAddress(asString(topics[1], 'TRC-20 from')))
    const to = decodeTronAddress(topicToTronAddress(asString(topics[2], 'TRC-20 to')))
    const itemDirection = direction(options.accountHex, from.hex, to.hex)
    if (!itemDirection) return
    const amount = decodeAbiUint256(
      asString(log.data, 'TRC-20 transfer value'),
      'TRC-20 transfer value'
    )
    items.push({
      id: `${options.transactionId}:${index}`,
      transactionId: options.transactionId,
      status: receiptStatus(options.receipt, options.transactionStatus),
      direction: itemDirection,
      assetId: token.assetId,
      amountAtomic: amount.toString(),
      counterparty:
        itemDirection === 'received'
          ? from.base58
          : itemDirection === 'sent'
            ? to.base58
            : undefined,
      blockReference: options.blockNumber.toString(),
      timestamp: options.timestamp,
      metadata: {
        contractAddress: token.contractAddress,
        logIndex: String(index)
      }
    })
  })
  return items
}

function parseFailedTrc20Call(options: {
  readonly transaction: TronJsonObject
  readonly transactionId: string
  readonly receipt: TronJsonObject | undefined
  readonly accountHex: string
  readonly blockNumber: bigint
  readonly timestamp: string
  readonly tokensByContract: ReadonlyMap<string, TronTokenDefinition>
}): ChainHistoryItem | undefined {
  const status = receiptStatus(options.receipt, transactionStatus(options.transaction))
  if (status !== 'failed') return undefined
  const contract = transactionContract(options.transaction)
  if (!contract || contract.type !== 'TriggerSmartContract') return undefined
  const token = options.tokensByContract.get(
    decodeTronAddress(
      asString(contract.value.contract_address, 'TRC-20 history contract')
    ).hex
  )
  if (!token) return undefined
  const owner = decodeTronAddress(
    asString(contract.value.owner_address, 'TRC-20 history owner')
  )
  const data = decodeHex(
    asString(contract.value.data, 'TRC-20 history call data'),
    'TRC-20 history call data'
  )
  if (
    data.byteLength !== 68 ||
    Buffer.from(data.subarray(0, 4)).toString('hex') !== 'a9059cbb'
  ) {
    return undefined
  }
  const recipientPayload = data.subarray(4, 36)
  const recipientHex = `41${Buffer.from(recipientPayload.subarray(12)).toString('hex')}`
  const recipient = decodeTronAddress(recipientHex)
  const itemDirection = direction(options.accountHex, owner.hex, recipient.hex)
  if (!itemDirection) return undefined
  const amount = BigInt(`0x${Buffer.from(data.subarray(36)).toString('hex')}`)
  return {
    id: `${options.transactionId}:failed-call`,
    transactionId: options.transactionId,
    status: 'failed',
    direction: itemDirection,
    assetId: token.assetId,
    amountAtomic: amount.toString(),
    counterparty:
      itemDirection === 'received'
        ? owner.base58
        : itemDirection === 'sent'
          ? recipient.base58
          : undefined,
    blockReference: options.blockNumber.toString(),
    timestamp: options.timestamp,
    metadata: { contractAddress: token.contractAddress }
  }
}

export function parseTronHistoryBlock(options: {
  readonly block: unknown
  readonly receipts: unknown
  readonly expectedBlockNumber?: bigint
  readonly accountAddress: string
  readonly includeTrx: boolean
  readonly tokens: readonly TronTokenDefinition[]
}): readonly ChainHistoryItem[] {
  const block = asObject(options.block, 'TRON history block')
  const details = blockDetails(block)
  if (
    options.expectedBlockNumber !== undefined &&
    details.number !== options.expectedBlockNumber
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON Solidity node returned the wrong history block'
    )
  }
  const transactions = asArray(block.transactions ?? [], 'TRON block transactions')
  const receipts = receiptMap(options.receipts)
  const accountHex = decodeTronAddress(options.accountAddress).hex
  const tokensByContract = new Map(
    options.tokens.map((token) => [decodeTronAddress(token.contractAddress).hex, token])
  )
  const items: ChainHistoryItem[] = []

  for (const transactionValue of transactions) {
    const transaction = asObject(transactionValue, 'TRON block transaction')
    const transactionId = asString(transaction.txID, 'TRON history transaction ID').toLowerCase()
    if (!/^[0-9a-f]{64}$/u.test(transactionId)) {
      throw new ChainAdapterError(
        'verification_failed',
        'TRON history contains a malformed transaction ID'
      )
    }
    if (options.includeTrx) {
      const receipt = receipts.get(transactionId)
      const trx = parseTrxItem({
        transaction,
        receipt,
        transactionId,
        accountHex,
        blockNumber: details.number,
        timestamp: details.timestamp
      })
      if (trx) items.push(trx)
    }
    if (tokensByContract.size > 0) {
      const receipt = receipts.get(transactionId)
      const logged = parseTrc20Logs({
        receipt,
        transactionId,
        transactionStatus: transactionStatus(transaction),
        accountHex,
        blockNumber: details.number,
        timestamp: details.timestamp,
        tokensByContract
      })
      items.push(...logged)
      if (logged.length === 0) {
        const failed = parseFailedTrc20Call({
          transaction,
          transactionId,
          receipt,
          accountHex,
          blockNumber: details.number,
          timestamp: details.timestamp,
          tokensByContract
        })
        if (failed) items.push(failed)
      }
    }
  }
  return items
}
