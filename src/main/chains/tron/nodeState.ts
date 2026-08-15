import { ChainAdapterError } from '../foundation/errors'
import { decodeTronAddress } from './address'
import {
  asArray,
  asObject,
  asString,
  decodeAbiString,
  decodeAbiUint256,
  parseInteger,
  type TronJsonObject
} from './codec'

export interface TronAccountState {
  readonly activated: boolean
  readonly balance: bigint
}

export interface TronResourceState {
  readonly freeBandwidthAvailable: bigint
  readonly stakedBandwidthAvailable: bigint
  readonly bandwidthAvailable: bigint
  readonly energyAvailable: bigint
}

export interface TronChainParameters {
  readonly transactionFee: bigint
  readonly energyFee: bigint
  readonly maxFeeLimit: bigint
  readonly createAccountFee: bigint
  readonly createNewAccountFee: bigint
}

export interface TronBlockReference {
  readonly id: string
  readonly number: bigint
  readonly timestampMs: bigint
}

export function parseTronAccountState(
  value: unknown,
  expectedAddress: string
): TronAccountState {
  const account = asObject(value, 'TRON account response')
  if (account.address === undefined) {
    return Object.freeze({ activated: false, balance: 0n })
  }
  const actual = decodeTronAddress(asString(account.address, 'TRON account address'))
  const expected = decodeTronAddress(expectedAddress)
  if (actual.hex !== expected.hex) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON node returned the wrong account'
    )
  }
  return Object.freeze({
    activated: true,
    balance:
      account.balance === undefined
        ? 0n
        : parseInteger(account.balance, 'TRON account balance')
  })
}

function remaining(limit: unknown, used: unknown, label: string): bigint {
  const parsedLimit = limit === undefined ? 0n : parseInteger(limit, `${label} limit`)
  const parsedUsed = used === undefined ? 0n : parseInteger(used, `${label} used`)
  return parsedLimit > parsedUsed ? parsedLimit - parsedUsed : 0n
}

export function parseTronResourceState(value: unknown): TronResourceState {
  const resource = asObject(value, 'TRON account-resource response')
  const freeBandwidthAvailable = remaining(
    resource.freeNetLimit,
    resource.freeNetUsed,
    'TRON free bandwidth'
  )
  const stakedBandwidthAvailable = remaining(
    resource.NetLimit,
    resource.NetUsed,
    'TRON staked bandwidth'
  )
  return Object.freeze({
    freeBandwidthAvailable,
    stakedBandwidthAvailable,
    bandwidthAvailable: freeBandwidthAvailable + stakedBandwidthAvailable,
    energyAvailable: remaining(
      resource.EnergyLimit,
      resource.EnergyUsed,
      'TRON energy'
    )
  })
}

export function assertTronGenesisBlock(
  value: unknown,
  expectedParentHash: string
): void {
  const block = asObject(value, 'TRON genesis block response')
  const blockId = asString(block.blockID, 'TRON genesis block ID').toLowerCase()
  const header = asObject(block.block_header, 'TRON genesis block header')
  const raw = asObject(header.raw_data, 'TRON genesis block raw data')
  // java-tron's protobuf JSON omits scalar fields at their default value. For
  // block zero, an absent number is therefore the canonical encoding of 0.
  const number =
    raw.number === undefined
      ? 0n
      : parseInteger(raw.number, 'TRON genesis block number')
  const parentHash = asString(
    raw.parentHash ?? raw.parent_hash,
    'TRON genesis parent hash'
  )
    .replace(/^0x/u, '')
    .toLowerCase()
  if (
    !/^[0-9a-f]{64}$/u.test(blockId) ||
    number !== 0n ||
    !/^[0-9a-f]{64}$/u.test(parentHash) ||
    parentHash !== expectedParentHash.toLowerCase()
  ) {
    throw new ChainAdapterError(
      'network_blocked',
      'The TRON node does not match the pinned network genesis'
    )
  }
}

export function parseTronChainParameters(value: unknown): TronChainParameters {
  const response = asObject(value, 'TRON chain-parameter response')
  const entries = asArray(
    response.chainParameter,
    'TRON chain-parameter entries'
  )
  const requiredKeys = new Set([
    'getTransactionFee',
    'getEnergyFee',
    'getMaxFeeLimit',
    'getCreateAccountFee',
    'getCreateNewAccountFeeInSystemContract'
  ])
  const parameters = new Map<string, bigint>()
  for (const entryValue of entries) {
    const entry = asObject(entryValue, 'TRON chain parameter')
    const key = asString(entry.key, 'TRON chain-parameter key')
    // java-tron's governance list is extensible and may contain non-numeric
    // values for parameters ARX does not use. Only parse the five exact fee
    // inputs that are committed into the transaction preview.
    if (!requiredKeys.has(key)) continue
    parameters.set(key, parseInteger(entry.value, `${key} value`))
  }
  const requireParameter = (key: string): bigint => {
    const parameter = parameters.get(key)
    if (parameter === undefined || parameter < 0n) {
      throw new ChainAdapterError(
        'fee_unavailable',
        `The TRON node did not provide ${key}`
      )
    }
    return parameter
  }
  return Object.freeze({
    transactionFee: requireParameter('getTransactionFee'),
    energyFee: requireParameter('getEnergyFee'),
    maxFeeLimit: requireParameter('getMaxFeeLimit'),
    createAccountFee: requireParameter('getCreateAccountFee'),
    createNewAccountFee: requireParameter(
      'getCreateNewAccountFeeInSystemContract'
    )
  })
}

export function parseTronBlockReference(value: unknown): TronBlockReference {
  const block = asObject(value, 'TRON block response')
  const id = asString(block.blockID, 'TRON block ID').toLowerCase()
  if (!/^[0-9a-f]{64}$/u.test(id)) {
    throw new ChainAdapterError('verification_failed', 'The TRON block ID is malformed')
  }
  const header = asObject(block.block_header, 'TRON block header')
  const raw = asObject(header.raw_data, 'TRON block-header raw data')
  return Object.freeze({
    id,
    number: parseInteger(raw.number, 'TRON block number'),
    timestampMs: parseInteger(raw.timestamp, 'TRON block timestamp')
  })
}

function nodeMessage(response: TronJsonObject): string | undefined {
  if (typeof response.message !== 'string') return undefined
  try {
    return Buffer.from(response.message, 'base64').toString('utf8').slice(0, 512)
  } catch {
    return response.message.slice(0, 512)
  }
}

export function parseConstantResult(
  value: unknown,
  label: string
): { readonly data: string; readonly energyUsed: bigint } {
  const response = asObject(value, `${label} response`)
  const result = asObject(response.result, `${label} result`)
  if (result.result !== true) {
    throw new ChainAdapterError('broadcast_rejected', `${label} was rejected`, {
      diagnostic: nodeMessage(result) ?? nodeMessage(response)
    })
  }
  const results = asArray(response.constant_result, `${label} constant result`)
  if (results.length !== 1) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} returned an unexpected result count`
    )
  }
  return Object.freeze({
    data: asString(results[0], `${label} return data`),
    energyUsed:
      response.energy_used === undefined
        ? 0n
        : parseInteger(response.energy_used, `${label} energy used`)
  })
}

export function parseEnergyEstimate(value: unknown): bigint {
  const response = asObject(value, 'TRON Energy estimate')
  if (response.result !== undefined) {
    const result = asObject(response.result, 'TRON Energy-estimate result')
    if (result.result !== true) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'The TRON node rejected Energy estimation',
        { diagnostic: nodeMessage(result) ?? nodeMessage(response) }
      )
    }
  }
  const energy = response.energy_required ?? response.energy_used
  if (energy === undefined) {
    throw new ChainAdapterError(
      'fee_unavailable',
      'The TRON node did not return an Energy estimate'
    )
  }
  const parsed = parseInteger(energy, 'TRON Energy estimate')
  if (parsed <= 0n) {
    throw new ChainAdapterError(
      'fee_unavailable',
      'The TRON node returned an empty Energy estimate'
    )
  }
  return parsed
}

export function parseTokenMetadataResult(options: {
  readonly name: unknown
  readonly symbol: unknown
  readonly decimals: unknown
}): { readonly name: string; readonly symbol: string; readonly decimals: number } {
  const name = decodeAbiString(
    parseConstantResult(options.name, 'TRC-20 name').data,
    'TRC-20 name'
  )
  const symbol = decodeAbiString(
    parseConstantResult(options.symbol, 'TRC-20 symbol').data,
    'TRC-20 symbol'
  )
  const decimalsValue = decodeAbiUint256(
    parseConstantResult(options.decimals, 'TRC-20 decimals').data,
    'TRC-20 decimals'
  )
  if (decimalsValue > 255n) {
    throw new ChainAdapterError(
      'verification_failed',
      'TRC-20 decimals exceeds uint8'
    )
  }
  return Object.freeze({ name, symbol, decimals: Number(decimalsValue) })
}
