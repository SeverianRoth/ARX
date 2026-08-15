import type { ChainModule } from '../foundation/adapter'
import { SOLANA_CHAIN_DESCRIPTOR } from './descriptor'

export const chainModule: ChainModule = {
  descriptor: SOLANA_CHAIN_DESCRIPTOR,
  async create(context) {
    const { createSolanaChainAdapter } = await import(
      '../../wallet/solanaTransactions'
    )
    return createSolanaChainAdapter(context)
  }
}
