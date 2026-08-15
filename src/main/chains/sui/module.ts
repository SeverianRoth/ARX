import type { ChainModule } from '../foundation/adapter'
import { SUI_DESCRIPTOR } from './descriptor'
import type { SuiAdapterTypeMap } from './types'

export const chainModule: ChainModule<SuiAdapterTypeMap> = {
  descriptor: SUI_DESCRIPTOR,
  async create(context) {
    const { SuiAdapter } = await import('./adapter')
    return new SuiAdapter(context)
  }
}
