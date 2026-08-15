import type { BtcPublicAccount } from '../../shared/wallet'
import { deriveBtcAddressFromXpub } from './derivation'
import { addressToElectrumScriptHash, ElectrumClient } from './electrum'

const ADDRESS_BATCH_SIZE = 20
const MAX_DERIVATION_INDEX = 1_000

interface ElectrumHistoryItem {
  tx_hash: string
  height: number
}

interface ElectrumHistoryClient {
  requestBatch<T>(
    calls: Array<{ method: string; params: unknown[] }>
  ): Promise<T[]>
}

export async function discoverNextBitcoinReceiveIndex(
  account: BtcPublicAccount,
  client: ElectrumHistoryClient = new ElectrumClient()
): Promise<number> {
  if (account.receiveIndex >= MAX_DERIVATION_INDEX) {
    throw new Error('Bitcoin receive-address discovery limit reached')
  }

  for (
    let start = account.receiveIndex;
    start < MAX_DERIVATION_INDEX;
    start += ADDRESS_BATCH_SIZE
  ) {
    const pageLength = Math.min(
      ADDRESS_BATCH_SIZE,
      MAX_DERIVATION_INDEX - start
    )
    const addresses = Array.from({ length: pageLength }, (_, offset) =>
      deriveBtcAddressFromXpub(account, 0, start + offset)
    )
    const histories = await client.requestBatch<ElectrumHistoryItem[]>(
      addresses.map((bitcoinAddress) => ({
        method: 'blockchain.scripthash.get_history',
        params: [addressToElectrumScriptHash(bitcoinAddress)]
      }))
    )

    let lastUsedOffset = -1
    histories.forEach((history, offset) => {
      if (Array.isArray(history) && history.length > 0) {
        lastUsedOffset = offset
      }
    })

    if (lastUsedOffset < 0) return start

    const candidate = start + lastUsedOffset + 1
    if (candidate < start + pageLength) return candidate
  }

  throw new Error('No unused Bitcoin receive address found within the scan limit')
}
