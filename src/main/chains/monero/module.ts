import type { ChainModule } from '../foundation/adapter'
import { MoneroAdapter, MONERO_DESCRIPTOR } from './adapter'
import type { MoneroAdapterTypeMap } from './types'

export const chainModule: ChainModule<MoneroAdapterTypeMap> = {
  descriptor: MONERO_DESCRIPTOR,
  create(context) {
    return new MoneroAdapter(context)
  }
}
