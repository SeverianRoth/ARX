import type { ChainModule } from '../foundation/adapter'
import { ZcashAdapter, ZCASH_DESCRIPTOR } from './adapter'
import type { ZcashAdapterTypeMap } from './types'

export const chainModule: ChainModule<ZcashAdapterTypeMap> = {
  descriptor: ZCASH_DESCRIPTOR,
  create(context) {
    return new ZcashAdapter(context)
  }
}
