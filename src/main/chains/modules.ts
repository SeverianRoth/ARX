/// <reference types="vite/client" />

import type { ChainAdapterContext } from './foundation/adapter'
import {
  ChainRegistry,
  registerDiscoveredChainModules
} from './foundation/registry'

/**
 * Vite expands this stable glob at build time. Adding a chain requires only a
 * new `src/main/chains/<chain>/module.ts`, not another shared-file edit.
 */
export async function createBundledChainRegistry(
  context: ChainAdapterContext
): Promise<ChainRegistry> {
  const registry = new ChainRegistry(context)
  const loaders = import.meta.glob('./*/module.ts')
  await registerDiscoveredChainModules(registry, loaders)
  return registry
}
