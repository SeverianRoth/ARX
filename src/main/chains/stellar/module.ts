import type {
  ChainAdapter,
  ChainAdapterContext,
  ChainModule
} from '../foundation/adapter'
import { STELLAR_DESCRIPTOR } from './descriptor'
import type { StellarAdapterTypeMap } from './types'

function createLazyStellarAdapter(
  context: ChainAdapterContext
): ChainAdapter<StellarAdapterTypeMap> {
  let loaded: Promise<ChainAdapter<StellarAdapterTypeMap>> | undefined
  const load = (): Promise<ChainAdapter<StellarAdapterTypeMap>> => {
    loaded ??= import('./adapter').then(({ createStellarAdapter }) =>
      createStellarAdapter(context)
    )
    return loaded
  }

  return {
    descriptor: STELLAR_DESCRIPTOR,
    async derivePublicAccount(request) {
      return await (await load()).derivePublicAccount(request)
    },
    async validateAddress(request) {
      return await (await load()).validateAddress(request)
    },
    async refreshBalances(request) {
      return await (await load()).refreshBalances(request)
    },
    async refreshHistory(request) {
      return await (await load()).refreshHistory(request)
    },
    async getReceiveAddress(request) {
      return await (await load()).getReceiveAddress(request)
    },
    async previewSend(request) {
      return await (await load()).previewSend(request)
    },
    async previewSweep(request) {
      return await (await load()).previewSweep(request)
    },
    async broadcastPrepared(transaction) {
      return await (await load()).broadcastPrepared(transaction)
    },
    async dispose() {
      if (loaded) await (await loaded).dispose?.()
    }
  }
}

export const chainModule: ChainModule<StellarAdapterTypeMap> = {
  descriptor: STELLAR_DESCRIPTOR,
  create: createLazyStellarAdapter
}
