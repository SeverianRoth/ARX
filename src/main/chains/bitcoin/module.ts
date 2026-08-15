import type { ChainModule } from '../foundation/adapter'
import { BITCOIN_CHAIN_DESCRIPTOR } from './descriptor'

export const chainModule: ChainModule = {
  descriptor: BITCOIN_CHAIN_DESCRIPTOR,
  async create(context) {
    const { createBitcoinChainAdapter } = await import(
      '../../wallet/bitcoinTransactions'
    )
    return createBitcoinChainAdapter(context)
  }
}
