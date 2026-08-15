import type { ChainAdapterContext, ChainModule } from '../foundation/adapter'
import { createTronAdapter, createTronDescriptor } from './adapter'
import type { TronAdapterTypeMap } from './types'

export const chainModule: ChainModule<TronAdapterTypeMap> = Object.freeze({
  descriptor: createTronDescriptor(),
  create: (context: ChainAdapterContext) => createTronAdapter(context)
})
