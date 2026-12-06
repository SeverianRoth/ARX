import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

import {
  WALLET_EXPERIENCE_MODES,
  type AnonymousSeedKind,
  type LinkedWalletProfileKind,
  type LinkedWalletReceiveAddress,
  type OperationalWalletProfileKind,
  type SecondaryWalletProfileKind,
  type WalletAssetId,
  type WalletExperienceMode,
  type WalletProfileState,
  type WalletRuntimeStatus,
  type WalletNetworkId
} from '../../shared/wallet'
import type { WalletAssetKey, WalletNetworkKey } from '../../shared/assets'
import { WalletEngine } from './engine'

type ProfileVisibilityListener = (
  profile: SecondaryWalletProfileKind,
  visible: boolean
) => void | Promise<void>

const selectionV1Schema = z
  .object({
    version: z.literal(1),
    activeProfile: z.enum(['main', 'agent', 'anonymous'])
  })
  .strict()
const selectionV2Schema = z
  .object({
    version: z.literal(2),
    activeProfile: z.enum(['main', 'agent', 'anonymous']),
    visibleProfiles: z
      .object({
        agent: z.boolean(),
        anonymous: z.boolean()
      })
      .strict()
  })
  .strict()
const selectionV3Schema = z
  .object({
    version: z.literal(3),
    experienceMode: z.enum(WALLET_EXPERIENCE_MODES).nullable(),
    activeProfile: z.enum(['main', 'agent', 'anonymous']),
    visibleProfiles: z
      .object({
        agent: z.boolean(),
        anonymous: z.boolean()
      })
      .strict()
  })
  .strict()
const selectionV4Schema = z
  .object({
    version: z.literal(4),
    experienceMode: z.enum(WALLET_EXPERIENCE_MODES).nullable(),
    privacyUpgradePending: z.boolean(),
    activeProfile: z.enum(['main', 'agent', 'anonymous']),
    visibleProfiles: z
      .object({
        agent: z.boolean(),
        anonymous: z.boolean()
      })
      .strict()
  })
  .strict()
const selectionSchema = z
  .discriminatedUnion('version', [
    selectionV1Schema,
    selectionV2Schema,
    selectionV3Schema,
    selectionV4Schema
  ])
  .superRefine((selection, context) => {
    if (
      selection.version === 4 &&
      selection.privacyUpgradePending &&
      selection.experienceMode !== 'privacy'
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['privacyUpgradePending'],
        message: 'A pending privacy upgrade requires Privacy focused mode'
      })
    }
  })

export const SIMPLE_DEFAULT_VISIBLE_ASSET_IDS = [
  'btc',
  'eth',
  'usdt',
  'usdc',
  'sol',
  'bnb'
] as const satisfies readonly WalletAssetId[]

export const PRIVACY_DEFAULT_VISIBLE_ASSET_IDS = [
  ...SIMPLE_DEFAULT_VISIBLE_ASSET_IDS,
  'dai',
  'xmr',
  'zec',
  'zec-unshielded'
] as const satisfies readonly WalletAssetId[]

export const PRIVACY_ADDITIONAL_VISIBLE_ASSET_IDS = [
  'dai',
  'xmr',
  'zec',
  'zec-unshielded'
] as const satisfies readonly WalletAssetId[]

export class WalletProfileManager {
  readonly #engines: Record<OperationalWalletProfileKind, WalletEngine>
  readonly #selectionPath: string
  #experienceMode: WalletExperienceMode | null = null
  #privacyUpgradePending = false
  #activeProfile: OperationalWalletProfileKind = 'main'
  #visibleProfiles: Record<SecondaryWalletProfileKind, boolean> = {
    agent: true,
    anonymous: true
  }
  #availableProfiles: Record<OperationalWalletProfileKind, boolean> = {
    main: false,
    agent: false,
    anonymous: false
  }
  readonly #visibilityListeners = new Set<ProfileVisibilityListener>()
  #initialization: Promise<void> | null = null
  #operationQueue: Promise<void> = Promise.resolve()
  #writeQueue: Promise<void> = Promise.resolve()

  constructor(options: {
    main: WalletEngine
    agent: WalletEngine
    anonymous: WalletEngine
    selectionPath: string
  }) {
    this.#engines = {
      main: options.main,
      agent: options.agent,
      anonymous: options.anonymous
    }
    this.#selectionPath = options.selectionPath
  }

  initialize(): Promise<void> {
    if (!this.#initialization) this.#initialization = this.#initialize()
    return this.#initialization
  }

  getActiveEngine(): WalletEngine {
    return this.#engines[this.#activeProfile]
  }

  getActiveProfileKind(): OperationalWalletProfileKind {
    return this.#activeProfile
  }

  getEngine(profile: OperationalWalletProfileKind): WalletEngine {
    return this.#engines[profile]
  }

  isProfileVisible(profile: OperationalWalletProfileKind): boolean {
    return profile === 'main'
      ? this.#availableProfiles.main
      : this.#availableProfiles[profile] && this.#visibleProfiles[profile]
  }

  registerProfileVisibilityListener(
    listener: ProfileVisibilityListener
  ): () => void {
    this.#visibilityListeners.add(listener)
    return () => this.#visibilityListeners.delete(listener)
  }

  async getProfileState(): Promise<WalletProfileState> {
    await this.initialize()
    const [main, agent, anonymous] = await Promise.all([
      this.#engines.main.getStatus(),
      this.#engines.agent.getStatus(),
      this.#engines.anonymous.getStatus()
    ])
    const statuses: Record<OperationalWalletProfileKind, WalletRuntimeStatus> = {
      main,
      agent,
      anonymous
    }
    this.#availableProfiles = {
      main: main.hasProfile,
      agent: agent.hasProfile,
      anonymous: anonymous.hasProfile
    }
    const agentAvailable = agent.hasProfile
    const anonymousAvailable = anonymous.hasProfile
    return {
      experienceMode: this.#experienceMode,
      privacyUpgradePending: this.#privacyUpgradePending,
      activeProfile: this.#activeProfile,
      activeStatus: statuses[this.#activeProfile],
      profiles: {
        main: {
          kind: 'main',
          label: 'Main',
          available: main.hasProfile,
          visible: true,
          status: main
        },
        agent: {
          kind: 'agent',
          label: 'Agent',
          available: agentAvailable,
          visible: agentAvailable && this.#visibleProfiles.agent,
          status: agent,
          ...(!agentAvailable
            ? { unavailableReason: 'Create Agent wallet in Settings' }
            : {})
        },
        anonymous: {
          kind: 'anonymous',
          label: 'Anonymous',
          available: anonymousAvailable,
          visible: anonymousAvailable && this.#visibleProfiles.anonymous,
          status: anonymous,
          ...(!anonymousAvailable
            ? {
                unavailableReason:
                  'Create Anonymous and 0zk wallets in Settings'
              }
            : {})
        }
      }
    }
  }

  async configureExperience(
    mode: WalletExperienceMode
  ): Promise<WalletProfileState> {
    return this.#runExclusive(async () => {
      await this.initialize()
      if (!WALLET_EXPERIENCE_MODES.includes(mode)) {
        throw new Error('ARX wallet experience is invalid')
      }
      if (this.#experienceMode !== null) {
        if (this.#experienceMode !== mode) {
          throw new Error(
            'The first-run experience is already configured; manage wallets and assets in Settings'
          )
        }
        return this.getProfileState()
      }

      if (mode === 'privacy') {
        if (!(await this.#engines.anonymous.getStatus()).hasProfile) {
          await this.#engines.anonymous.createWallet()
        }
        this.#availableProfiles.anonymous = true
        this.#visibleProfiles.anonymous = true
        await Promise.all([
          this.#engines.main.initializeAssetVisibility(
            PRIVACY_DEFAULT_VISIBLE_ASSET_IDS,
            true
          ),
          this.#engines.anonymous.initializeAssetVisibility(
            PRIVACY_DEFAULT_VISIBLE_ASSET_IDS,
            true
          )
        ])
      } else {
        await this.#engines.main.initializeAssetVisibility(
          SIMPLE_DEFAULT_VISIBLE_ASSET_IDS,
          true
        )
      }

      if (this.#availableProfiles.agent) {
        await this.#engines.agent.initializeAssetVisibility(
          mode === 'privacy'
            ? PRIVACY_DEFAULT_VISIBLE_ASSET_IDS
            : SIMPLE_DEFAULT_VISIBLE_ASSET_IDS
        )
      }
      this.#experienceMode = mode
      await this.#persistSelection()
      return this.getProfileState()
    })
  }

  async switchProfile(
    profile: OperationalWalletProfileKind
  ): Promise<WalletProfileState> {
    return this.#runExclusive(async () => {
      await this.initialize()
      if (profile === this.#activeProfile) return this.getProfileState()
      const status = await this.#engines[profile].getStatus()
      if (!status.hasProfile) {
        throw new Error(`${this.#profileLabel(profile)} wallet has not been created`)
      }
      if (profile !== 'main' && !this.#visibleProfiles[profile]) {
        throw new Error(`${this.#profileLabel(profile)} wallet is hidden`)
      }
      this.getActiveEngine().cancelPendingAuthorizations()
      this.#activeProfile = profile
      await this.#persistSelection()
      return this.getProfileState()
    })
  }

  async createAgentWallet(): Promise<WalletProfileState> {
    return this.#runExclusive(async () => {
      await this.initialize()
      const existing = await this.#engines.agent.getStatus()
      if (!existing.hasProfile) {
        await this.#engines.agent.createWallet()
        await this.#engines.agent.initializeAssetVisibility(
          this.#experienceMode === 'privacy'
            ? PRIVACY_DEFAULT_VISIBLE_ASSET_IDS
            : SIMPLE_DEFAULT_VISIBLE_ASSET_IDS
        )
      }
      this.#availableProfiles.agent = true
      this.#visibleProfiles.agent = true
      await this.#persistSelection()
      return this.getProfileState()
    })
  }

  async createAnonymousWallet(): Promise<WalletProfileState> {
    return this.#runExclusive(async () => {
      await this.initialize()
      const existing = await this.#engines.anonymous.getStatus()
      if (!existing.hasProfile) {
        await this.#engines.anonymous.createWallet()
      }
      this.#availableProfiles.anonymous = true
      this.#visibleProfiles.anonymous = true

      if (this.#experienceMode !== 'privacy') {
        // Persist the transition before touching each catalog. If ARX is closed
        // between writes, initialization resumes the exact same expansion.
        this.#experienceMode = 'privacy'
        this.#privacyUpgradePending = true
        await this.#persistSelection()
        await this.#applyPrivacyExpansion()
      } else if (!existing.hasProfile) {
        await this.#engines.anonymous.initializeAssetVisibility(
          PRIVACY_DEFAULT_VISIBLE_ASSET_IDS
        )
      }
      await this.#persistSelection()
      return this.getProfileState()
    })
  }

  async completePrivacyUpgrade(): Promise<WalletProfileState> {
    return this.#runExclusive(async () => {
      await this.initialize()
      if (!this.#privacyUpgradePending) return this.getProfileState()
      if (
        this.#experienceMode !== 'privacy' ||
        !this.#availableProfiles.anonymous
      ) {
        throw new Error('The Privacy focused wallet upgrade is incomplete')
      }
      this.#privacyUpgradePending = false
      await this.#persistSelection()
      return this.getProfileState()
    })
  }

  async setProfileVisibility(
    profile: SecondaryWalletProfileKind,
    visible: boolean
  ): Promise<WalletProfileState> {
    return this.#runExclusive(async () => {
      await this.initialize()
      if (!(await this.#engines[profile].getStatus()).hasProfile) {
        throw new Error(`${this.#profileLabel(profile)} wallet has not been created`)
      }
      if (this.#visibleProfiles[profile] === visible) {
        return this.getProfileState()
      }
      if (!visible && this.#activeProfile === profile) {
        this.getActiveEngine().cancelPendingAuthorizations()
        this.#activeProfile = 'main'
      }
      this.#visibleProfiles[profile] = visible
      await this.#persistSelection()
      await Promise.all(
        [...this.#visibilityListeners].map((listener) =>
          listener(profile, visible)
        )
      )
      return this.getProfileState()
    })
  }

  async getLinkedProfileReceiveAddress(request: {
    profile: LinkedWalletProfileKind
    assetId: WalletAssetKey
    networkId: WalletNetworkKey
  }): Promise<LinkedWalletReceiveAddress> {
    await this.initialize()
    if (request.profile === this.#activeProfile) {
      throw new Error('Choose the other wallet profile')
    }
    const target = this.#engines[request.profile]
    const label = request.profile === 'main' ? 'Main' : 'Agent'
    if (
      request.profile === 'agent' &&
      (!(await target.getStatus()).hasProfile || !this.#visibleProfiles.agent)
    ) {
      throw new Error('Agent wallet is hidden or has not been created')
    }
    if (request.networkId.startsWith('custom-evm-')) {
      const status = await target.getStatus()
      const address = status.profile?.evmAddress
      if (!address) throw new Error(`${label} wallet address is unavailable`)
      const catalog = await target.getAssetCatalog()
      const hasNetwork = catalog.customEvmNetworks.some(
        (network) => network.id === request.networkId
      )
      if (!hasNetwork) {
        throw new Error(`Custom network is not configured on ${label} wallet`)
      }
      return { ...request, label, address }
    }
    if (request.assetId.startsWith('custom-')) {
      throw new Error('Custom assets require their matching custom network')
    }
    const receive = await target.getReceiveAddress({
      assetId: request.assetId as WalletAssetId,
      networkId: request.networkId as WalletNetworkId
    })
    return { ...receive, profile: request.profile, label }
  }

  async backupAnonymousSeed(
    kind: AnonymousSeedKind,
    password?: string
  ): Promise<{ mnemonic: string }> {
    await this.initialize()
    this.#assertAnonymousActive()
    return kind === '0zk'
      ? this.#engines.anonymous.backupPrivacySeed(password)
      : this.#engines.anonymous.backupSeed(password)
  }

  async createNewAnonymousPublicWallet(
    password?: string
  ): Promise<{ status: WalletRuntimeStatus }> {
    await this.initialize()
    this.#assertAnonymousActive()
    return this.#engines.anonymous.createNewPublicWalletPreservingPrivacy(
      password
    )
  }

  async disposeAndWaitForPrivacyWallet(): Promise<void> {
    await Promise.allSettled([
      this.#engines.main.disposeAndWaitForPrivacyWallet(),
      this.#engines.agent.disposeAndWaitForPrivacyWallet(),
      this.#engines.anonymous.disposeAndWaitForPrivacyWallet()
    ])
  }

  #assertAnonymousActive(): void {
    if (this.#activeProfile !== 'anonymous') {
      throw new Error(
        'Switch to Anonymous before managing its public or 0zk backup identity'
      )
    }
  }

  async #applyPrivacyExpansion(): Promise<void> {
    // A fresh Anonymous catalog starts empty and receives the normal Privacy
    // defaults. A catalog already customized by the user is left intact.
    await this.#engines.anonymous.initializeAssetVisibility(
      PRIVACY_DEFAULT_VISIBLE_ASSET_IDS
    )
    const engines = [this.#engines.main, this.#engines.anonymous]
    if (this.#availableProfiles.agent) engines.push(this.#engines.agent)
    for (const engine of engines) {
      for (const assetId of PRIVACY_ADDITIONAL_VISIBLE_ASSET_IDS) {
        await engine.setAssetVisibility({ assetId, visible: true })
      }
    }
  }

  async #initialize(): Promise<void> {
    await Promise.all([
      this.#engines.main.initialize(),
      this.#engines.agent.initialize(),
      this.#engines.anonymous.initialize()
    ])
    if (!(await this.#engines.main.getStatus()).hasProfile) {
      await this.#engines.main.createWallet()
    }
    this.#availableProfiles = {
      main: (await this.#engines.main.getStatus()).hasProfile,
      agent: (await this.#engines.agent.getStatus()).hasProfile,
      anonymous: (await this.#engines.anonymous.getStatus()).hasProfile
    }
    try {
      const stored = selectionSchema.parse(
        JSON.parse(await readFile(this.#selectionPath, 'utf8'))
      )
      this.#activeProfile = stored.activeProfile
      let persistMigratedSelection = stored.version !== 4
      if (stored.version === 1 || stored.version === 2) {
        // Every released v1/v2 profile manager created Anonymous by default.
        // Preserve that experience without altering any wallet or asset state.
        this.#experienceMode = 'privacy'
      } else {
        this.#experienceMode = stored.experienceMode
      }
      if (
        stored.version === 2 ||
        stored.version === 3 ||
        stored.version === 4
      ) {
        this.#visibleProfiles = { ...stored.visibleProfiles }
      }
      this.#privacyUpgradePending =
        stored.version === 4 ? stored.privacyUpgradePending : false
      if (
        this.#experienceMode === null &&
        this.#availableProfiles.anonymous
      ) {
        // Completes a privacy selection that created its wallet immediately
        // before an interrupted preference write.
        await Promise.all([
          this.#engines.main.initializeAssetVisibility(
            PRIVACY_DEFAULT_VISIBLE_ASSET_IDS,
            true
          ),
          this.#engines.anonymous.initializeAssetVisibility(
            PRIVACY_DEFAULT_VISIBLE_ASSET_IDS,
            true
          )
        ])
        this.#experienceMode = 'privacy'
        persistMigratedSelection = true
      }
      if (
        this.#experienceMode === 'simple' &&
        this.#availableProfiles.anonymous
      ) {
        // Repairs upgrades made by builds where Settings created Anonymous but
        // incorrectly left the product in Simple mode.
        this.#experienceMode = 'privacy'
        this.#privacyUpgradePending = true
        persistMigratedSelection = true
      }
      const selectedStatus = await this.#engines[
        this.#activeProfile
      ].getStatus()
      const selectedVisible =
        this.#activeProfile === 'main' ||
        this.#visibleProfiles[this.#activeProfile]
      if (!selectedStatus.hasProfile || !selectedVisible) {
        this.#activeProfile = 'main'
        persistMigratedSelection = true
      }
      if (persistMigratedSelection || this.#privacyUpgradePending) {
        await this.#persistSelection()
      }
      if (this.#privacyUpgradePending) {
        await this.#applyPrivacyExpansion()
      }
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        this.#experienceMode = this.#availableProfiles.anonymous
          ? 'privacy'
          : null
        this.#privacyUpgradePending = false
        await this.#persistSelection()
      } else {
        throw new Error('ARX wallet profile selection is invalid or unreadable', {
          cause: error
        })
      }
    }
  }

  async #persistSelection(): Promise<void> {
    const serialized = `${JSON.stringify(
      {
        version: 4,
        experienceMode: this.#experienceMode,
        privacyUpgradePending: this.#privacyUpgradePending,
        activeProfile: this.#activeProfile,
        visibleProfiles: this.#visibleProfiles
      },
      null,
      2
    )}\n`
    const operation = this.#writeQueue.then(async () => {
      await mkdir(dirname(this.#selectionPath), { recursive: true, mode: 0o700 })
      await writeFileAtomic(this.#selectionPath, serialized, {
        encoding: 'utf8',
        mode: 0o600
      })
    })
    this.#writeQueue = operation.then(
      () => undefined,
      () => undefined
    )
    await operation
  }

  #runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operationQueue.then(operation)
    this.#operationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  #profileLabel(profile: OperationalWalletProfileKind): string {
    return `${profile[0].toUpperCase()}${profile.slice(1)}`
  }
}
