import type { ChainModule } from '../foundation/adapter'
import { EVM_CHAIN_DESCRIPTOR } from './descriptor'

export const chainModule: ChainModule = {
  descriptor: EVM_CHAIN_DESCRIPTOR,
  async create(context) {
    const { createEvmChainAdapter } = await import(
      '../../wallet/evmTransactions'
    )
    return createEvmChainAdapter(context)
  }
}
