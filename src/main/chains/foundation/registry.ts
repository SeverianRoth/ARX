import type {
  ChainAdapter,
  ChainAdapterContext,
  ChainAdapterTypeMap,
  ChainDescriptor,
  ChainModule
} from './adapter'
import { assertChainAccountDeriver } from './adapter'
import { CHAIN_OPERATIONS, ChainAdapterError } from './errors'
import { assertChainTransport } from './transport'
import { assertWalletCoreAdapterBridge } from './walletCore'
import { assertPrivacyWalletAdapterBridge } from './privacyWallet'

type ErasedChainModule = ChainModule<ChainAdapterTypeMap>
type ErasedChainAdapter = ChainAdapter<ChainAdapterTypeMap>

export type ChainModuleLoader = () => Promise<unknown>
export type ChainModuleLoaders = Readonly<Record<string, ChainModuleLoader>>

function assertIdentifier(value: string, label: string): void {
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(value)) {
    throw new ChainAdapterError(
      'invalid_request',
      `${label} must be a lowercase hyphenated identifier`
    )
  }
}

function assertDescriptor(descriptor: ChainDescriptor): void {
  assertIdentifier(descriptor.chainId, 'Chain ID')
  if (!descriptor.displayName.trim()) {
    throw new ChainAdapterError('invalid_request', 'Chain display name is required')
  }
  if (descriptor.networkIds.length === 0) {
    throw new ChainAdapterError(
      'invalid_request',
      `${descriptor.chainId} must register at least one network`
    )
  }
  const networks = new Set<string>()
  for (const networkId of descriptor.networkIds) {
    assertIdentifier(networkId, 'Network ID')
    if (networks.has(networkId)) {
      throw new ChainAdapterError(
        'invalid_request',
        `${descriptor.chainId} registers ${networkId} more than once`
      )
    }
    networks.add(networkId)
  }
  for (const operation of CHAIN_OPERATIONS) {
    if (typeof descriptor.capabilities[operation] !== 'boolean') {
      throw new ChainAdapterError(
        'invalid_request',
        `${descriptor.chainId} has an incomplete capability manifest`
      )
    }
  }
  if (
    (descriptor.capabilities.previewSend ||
      descriptor.capabilities.previewSweep) &&
    !descriptor.capabilities.broadcastPrepared
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      `${descriptor.chainId} cannot preview transactions without broadcast verification`
    )
  }
}

function snapshotDescriptor(descriptor: ChainDescriptor): ChainDescriptor {
  return Object.freeze({
    chainId: descriptor.chainId,
    displayName: descriptor.displayName,
    networkIds: Object.freeze([...descriptor.networkIds]),
    capabilities: Object.freeze({ ...descriptor.capabilities })
  })
}

function freezeDescriptor(descriptor: ChainDescriptor): void {
  Object.freeze(descriptor.networkIds)
  Object.freeze(descriptor.capabilities)
  Object.freeze(descriptor)
}

function descriptorMatches(actual: ChainDescriptor, expected: ChainDescriptor): boolean {
  return (
    actual.chainId === expected.chainId &&
    actual.displayName === expected.displayName &&
    actual.networkIds.length === expected.networkIds.length &&
    actual.networkIds.every((network, index) => network === expected.networkIds[index]) &&
    CHAIN_OPERATIONS.every(
      (operation) => actual.capabilities[operation] === expected.capabilities[operation]
    )
  )
}

function readModuleExport(value: unknown, path: string): ErasedChainModule {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('chainModule' in value) ||
    typeof value.chainModule !== 'object' ||
    value.chainModule === null ||
    !('descriptor' in value.chainModule) ||
    !('create' in value.chainModule) ||
    typeof value.chainModule.create !== 'function'
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      `Discovered chain file ${path} does not export chainModule`
    )
  }
  return value.chainModule as ErasedChainModule
}

/**
 * Lazy registry for independently owned `chains/<chain>/module.ts` files.
 * Future lanes register by adding their module file; they do not edit this
 * registry or a central switch statement.
 */
export class ChainRegistry {
  readonly #context: ChainAdapterContext
  readonly #modules = new Map<string, ErasedChainModule>()
  readonly #networks = new Map<string, string>()
  readonly #instances = new Map<string, Promise<ErasedChainAdapter>>()

  constructor(context: ChainAdapterContext) {
    assertChainTransport(context.transport)
    assertChainAccountDeriver(context.deriver)
    if (context.walletCore) assertWalletCoreAdapterBridge(context.walletCore)
    if (context.privacyWallet) {
      assertPrivacyWalletAdapterBridge(context.privacyWallet)
    }
    this.#context = Object.freeze({ ...context })
  }

  register<TMap extends ChainAdapterTypeMap>(module: ChainModule<TMap>): void {
    assertDescriptor(module.descriptor)
    const descriptor = snapshotDescriptor(module.descriptor)
    const chainId = descriptor.chainId
    if (this.#modules.has(chainId)) {
      throw new ChainAdapterError(
        'invalid_request',
        `Chain module ${chainId} is already registered`
      )
    }
    for (const networkId of descriptor.networkIds) {
      const owner = this.#networks.get(networkId)
      if (owner) {
        throw new ChainAdapterError(
          'invalid_request',
          `Network ${networkId} is already owned by ${owner}`
        )
      }
    }
    const erased: ErasedChainModule = {
      descriptor,
      create: (context) => module.create(context) as ReturnType<ErasedChainModule['create']>
    }
    this.#modules.set(chainId, erased)
    for (const networkId of descriptor.networkIds) {
      this.#networks.set(networkId, chainId)
    }
  }

  get descriptors(): readonly ChainDescriptor[] {
    return [...this.#modules.values()]
      .map((module) => module.descriptor)
      .sort((left, right) => left.chainId.localeCompare(right.chainId))
  }

  chainIdForNetwork(networkId: string): string | undefined {
    return this.#networks.get(networkId)
  }

  async getAdapter<TMap extends ChainAdapterTypeMap = ChainAdapterTypeMap>(
    chainId: string
  ): Promise<ChainAdapter<TMap>> {
    const module = this.#modules.get(chainId)
    if (!module) {
      throw new ChainAdapterError('unsupported', `Chain ${chainId} is not registered`, {
        chainId
      })
    }
    let pending = this.#instances.get(chainId)
    if (!pending) {
      pending = Promise.resolve(module.create(this.#context)).then(
        async (adapter) => {
          if (!descriptorMatches(adapter.descriptor, module.descriptor)) {
            try {
              await adapter.dispose?.()
            } catch {
              // Descriptor verification is authoritative. An unverified
              // adapter cannot be trusted to report cleanup errors safely.
            }
            throw new ChainAdapterError(
              'verification_failed',
              `Chain adapter ${chainId} does not match its module descriptor`,
              { chainId }
            )
          }
          freezeDescriptor(adapter.descriptor)
          return adapter
        }
      )
      this.#instances.set(chainId, pending)
      pending.catch(() => this.#instances.delete(chainId))
    }
    return (await pending) as unknown as ChainAdapter<TMap>
  }

  async dispose(): Promise<void> {
    const instances = await Promise.allSettled(this.#instances.values())
    this.#instances.clear()
    for (const result of instances) {
      if (result.status === 'fulfilled') await result.value.dispose?.()
    }
  }
}

export async function registerDiscoveredChainModules(
  registry: ChainRegistry,
  loaders: ChainModuleLoaders
): Promise<void> {
  for (const path of Object.keys(loaders).sort()) {
    const module = readModuleExport(await loaders[path](), path)
    registry.register(module)
  }
}
