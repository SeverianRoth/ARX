import type {
  AnonymousRailgunHistoryAmount,
  AnonymousRailgunHistoryCategory,
  AnonymousRailgunHistoryItem
} from '../../shared/privacy'
import {
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS
} from './railgunProtocol'

const CATEGORY: Readonly<Record<string, AnonymousRailgunHistoryCategory>> = {
  ShieldERC20s: 'shield',
  TransferReceiveERC20s: 'receive',
  TransferSendERC20s: 'send',
  UnshieldERC20s: 'unshield',
  Unknown: 'unknown'
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Official RAILGUN ${label} is malformed`)
  }
  return value as Record<string, unknown>
}

function list(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Official RAILGUN ${label} is malformed`)
  }
  return value
}

function optionalAddress(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (
    typeof value !== 'string' ||
    value.length > 180 ||
    (!/^0x[a-fA-F0-9]{40}$/u.test(value) && !/^0zk[0-9a-z]+$/u.test(value))
  ) {
    throw new Error('Official RAILGUN history counterparty is malformed')
  }
  return value
}

function asset(tokenAddress: unknown): '0zk-usdt' | '0zk-weth' | undefined {
  if (typeof tokenAddress !== 'string') {
    throw new Error('Official RAILGUN history token address is malformed')
  }
  const normalized = tokenAddress.toLowerCase()
  if (normalized === RAILGUN_ETHEREUM_USDT_ADDRESS.toLowerCase()) {
    return '0zk-usdt'
  }
  if (normalized === RAILGUN_ETHEREUM_WETH_ADDRESS.toLowerCase()) {
    return '0zk-weth'
  }
  if (!/^0x[a-fA-F0-9]{40}$/u.test(tokenAddress)) {
    throw new Error('Official RAILGUN history token address is malformed')
  }
  return undefined
}

function atomic(value: unknown, label: string): string {
  let amount: bigint
  try {
    amount = BigInt(value as bigint)
  } catch {
    throw new Error(`Official RAILGUN ${label} is malformed`)
  }
  if (amount < 0n || amount >= 1n << 120n) {
    throw new Error(`Official RAILGUN ${label} is malformed`)
  }
  return amount.toString()
}

function amounts(
  value: unknown,
  options: {
    readonly label: string
    readonly counterpartyKey?: 'senderAddress' | 'recipientAddress'
    readonly includeBucket?: boolean
  }
): readonly AnonymousRailgunHistoryAmount[] {
  return list(value, options.label).flatMap((candidate) => {
    const entry = object(candidate, `${options.label} entry`)
    const historyAsset = asset(entry.tokenAddress)
    if (!historyAsset) return []
    const amountAtomic = atomic(entry.amount, `${options.label} amount`)
    if (amountAtomic === '0') return []
    if (typeof entry.hasValidPOIForActiveLists !== 'boolean') {
      throw new Error(`Official RAILGUN ${options.label} POI state is malformed`)
    }
    const counterpartyAddress = options.counterpartyKey
      ? optionalAddress(entry[options.counterpartyKey])
      : undefined
    const balanceBucket = options.includeBucket
      ? String(entry.balanceBucket ?? '')
      : undefined
    if (options.includeBucket && !/^[a-zA-Z][a-zA-Z0-9_-]{1,80}$/u.test(balanceBucket!)) {
      throw new Error('Official RAILGUN history balance bucket is malformed')
    }
    return [{
      asset: historyAsset,
      amountAtomic,
      ...(counterpartyAddress ? { counterpartyAddress } : {}),
      ...(balanceBucket ? { balanceBucket } : {}),
      hasValidPoi: entry.hasValidPOIForActiveLists
    }]
  })
}

function optionalBlock(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  const block = Number(value)
  if (!Number.isSafeInteger(block) || block < 0) {
    throw new Error('Official RAILGUN history block is malformed')
  }
  return block
}

function optionalTimestamp(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error('Official RAILGUN history timestamp is malformed')
  }
  const timestamp = new Date(seconds * 1_000)
  if (Number.isNaN(timestamp.getTime())) {
    throw new Error('Official RAILGUN history timestamp is malformed')
  }
  return timestamp.toISOString()
}

export function normalizeRailgunHistory(
  value: unknown
): readonly AnonymousRailgunHistoryItem[] {
  return list(value, 'history')
    .map((candidate): AnonymousRailgunHistoryItem => {
      const entry = object(candidate, 'history entry')
      const txid = String(entry.txid)
      if (!/^0x[a-fA-F0-9]{64}$/u.test(txid)) {
        throw new Error('Official RAILGUN history txid is malformed')
      }
      const category = CATEGORY[String(entry.category)]
      if (!category) {
        throw new Error('Official RAILGUN history category is malformed')
      }
      const received = amounts(entry.receiveERC20Amounts, {
        label: 'history received amounts',
        counterpartyKey: 'senderAddress',
        includeBucket: true
      })
      const sent = amounts(entry.transferERC20Amounts, {
        label: 'history sent amounts',
        counterpartyKey: 'recipientAddress'
      })
      const unshielded = amounts(entry.unshieldERC20Amounts, {
        label: 'history unshielded amounts',
        counterpartyKey: 'recipientAddress'
      })
      const change = amounts(entry.changeERC20Amounts, {
        label: 'history change amounts'
      })
      const normalizedCategory =
        category === 'unknown' &&
        sent.length === 0 &&
        received.some((output) =>
          unshielded.some((input) => input.asset !== output.asset)
        )
          ? 'swap'
          : category
      const fee = entry.broadcasterFeeERC20Amount
      let broadcasterFeeUsdtAtomic: string | undefined
      if (fee !== undefined && fee !== null) {
        const feeEntry = object(fee, 'history broadcaster fee')
        const feeAsset = asset(feeEntry.tokenAddress)
        if (feeAsset === '0zk-usdt') {
          broadcasterFeeUsdtAtomic = atomic(
            feeEntry.amount,
            'history broadcaster fee'
          )
        }
      }
      return {
        id: txid.toLowerCase(),
        txid: txid.toLowerCase(),
        category: normalizedCategory,
        ...(optionalTimestamp(entry.timestamp)
          ? { timestamp: optionalTimestamp(entry.timestamp) }
          : {}),
        ...(optionalBlock(entry.blockNumber) === undefined
          ? {}
          : { blockNumber: optionalBlock(entry.blockNumber) }),
        received,
        sent,
        unshielded,
        change,
        ...(broadcasterFeeUsdtAtomic === undefined
          ? {}
          : { broadcasterFeeUsdtAtomic })
      }
    })
    .filter((entry) =>
      entry.received.length > 0 ||
      entry.sent.length > 0 ||
      entry.unshielded.length > 0 ||
      entry.change.length > 0 ||
      entry.broadcasterFeeUsdtAtomic !== undefined
    )
    .sort((first, second) =>
      (second.blockNumber ?? -1) - (first.blockNumber ?? -1) ||
      Date.parse(second.timestamp ?? new Date(0).toISOString()) -
        Date.parse(first.timestamp ?? new Date(0).toISOString())
    )
}
