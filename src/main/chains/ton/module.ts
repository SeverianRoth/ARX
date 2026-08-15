import type { ChainAdapterContext, ChainModule } from '../foundation/adapter'

import { TON_DESCRIPTOR } from './descriptor'
import type { TonTypeMap } from './types'

export const chainModule: ChainModule<TonTypeMap> = Object.freeze({
  descriptor: TON_DESCRIPTOR,
  async create(context: ChainAdapterContext) {
    const { createTonAdapter } = await import('./adapter')
    return createTonAdapter(context)
  }
})
