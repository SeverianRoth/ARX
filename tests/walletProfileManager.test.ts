import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  WalletAssetId,
  WalletReceiveAddress,
  WalletRuntimeStatus
} from '../src/shared/wallet'
import { WalletEngine } from '../src/main/wallet/engine'
import {
  PRIVACY_ADDITIONAL_VISIBLE_ASSET_IDS,
  PRIVACY_DEFAULT_VISIBLE_ASSET_IDS,
  SIMPLE_DEFAULT_VISIBLE_ASSET_IDS,
  WalletProfileManager
} from '../src/main/wallet/profileManager'
import { walletProfileDataDirectory } from '../src/main/wallet/runtimeFactory'

const temporaryDirectories: string[] = []

function status(id: string, hasProfile = true): WalletRuntimeStatus {
  return {
    hasProfile,
    unlocked: hasProfile,
    storageMode: hasProfile ? 'device' : 'none',
    passwordEnabled: false,
    requiresRecoveryMigration: false,
    ...(hasProfile
      ? {
          profile: {
            version: 1,
            id,
            accountIndex: 0,
            createdAt: '2026-08-09T00:00:00.000Z',
            evmAddress: `0x${id.padEnd(40, '0').slice(0, 40)}`,
            solanaAddress: id,
            bitcoin: {
              taproot: {
                addressType: 'taproot',
                accountPath: "m/86'/0'/0'",
                xpub: `${id}-taproot`,
                receiveIndex: 0
              },
              nativeSegwit: {
                addressType: 'nativeSegwit',
                accountPath: "m/84'/0'/0'",
                xpub: `${id}-native`,
                receiveIndex: 0
              },
              nestedSegwit: {
                addressType: 'nestedSegwit',
                accountPath: "m/49'/0'/0'",
                xpub: `${id}-nested`,
                receiveIndex: 0
              },
              legacy: {
                addressType: 'legacy',
                accountPath: "m/44'/0'/0'",
                xpub: `${id}-legacy`,
                receiveIndex: 0
              }
            }
          }
        }
      : {})
  }
}

function fakeEngine(
  initial: WalletRuntimeStatus,
  createdProfileId = `${initial.profile?.id ?? 'new'}created`
): WalletEngine & {
  created: number
  cancelled: number
  publicBackups: number
  privacyBackups: number
  publicRotations: number
  assetInitializations: WalletAssetId[][]
  assetVisibilityChanges: Array<{ assetId: string; visible: boolean }>
} {
  let current = structuredClone(initial)
  const fake = {
    created: 0,
    cancelled: 0,
    publicBackups: 0,
    privacyBackups: 0,
    publicRotations: 0,
    assetInitializations: [] as WalletAssetId[][],
    assetVisibilityChanges: [] as Array<{
      assetId: string
      visible: boolean
    }>,
    initialize: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => structuredClone(current)),
    createWallet: vi.fn(async () => {
      fake.created += 1
      current = status(createdProfileId)
      return { status: structuredClone(current) }
    }),
    initializeAssetVisibility: vi.fn(
      async (visible: readonly WalletAssetId[]) => {
        fake.assetInitializations.push([...visible])
        return {
          version: 1 as const,
          profileId: current.profile?.id,
          hiddenAssetIds: [],
          customAssets: [],
          customEvmNetworks: []
        }
      }
    ),
    setAssetVisibility: vi.fn(
      async (request: { assetId: string; visible: boolean }) => {
        fake.assetVisibilityChanges.push({ ...request })
        return {
          version: 1 as const,
          profileId: current.profile?.id,
          hiddenAssetIds: [],
          customAssets: [],
          customEvmNetworks: []
        }
      }
    ),
    cancelPendingAuthorizations: vi.fn(() => {
      fake.cancelled += 1
    }),
    backupSeed: vi.fn(async () => {
      fake.publicBackups += 1
      return { mnemonic: `${current.profile?.id}-public-seed` }
    }),
    backupPrivacySeed: vi.fn(async () => {
      fake.privacyBackups += 1
      return { mnemonic: `${current.profile?.id}-0zk-seed` }
    }),
    createNewPublicWalletPreservingPrivacy: vi.fn(async () => {
      fake.publicRotations += 1
      current = status(`${current.profile?.id}-rotated`)
      return { status: structuredClone(current) }
    }),
    getReceiveAddress: vi.fn(
      async (request): Promise<WalletReceiveAddress> => ({
        ...request,
        address: `${current.profile?.id}-${request.networkId}`
      })
    ),
    disposeAndWaitForPrivacyWallet: vi.fn(async () => undefined)
  }
  return fake as unknown as WalletEngine & {
    created: number
    cancelled: number
    publicBackups: number
    privacyBackups: number
    publicRotations: number
    assetInitializations: WalletAssetId[][]
    assetVisibilityChanges: Array<{ assetId: string; visible: boolean }>
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('WalletProfileManager', () => {
  it('assigns distinct persistence roots without moving Main', () => {
    const root = join('C:', 'Users', 'tester', 'AppData', 'Roaming', 'arx')
    expect(walletProfileDataDirectory(root, 'main')).toBe(root)
    expect(walletProfileDataDirectory(root, 'agent')).toBe(
      join(root, 'profiles', 'agent')
    )
    expect(walletProfileDataDirectory(root, 'anonymous')).toBe(
      join(root, 'profiles', 'anonymous')
    )
    expect(
      new Set(
        (['main', 'agent', 'anonymous'] as const).map((profile) =>
          walletProfileDataDirectory(root, profile)
        )
      ).size
    ).toBe(3)
  })

  it('preserves Main, waits for the experience choice, then creates Privacy wallets on request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-manager-'))
    temporaryDirectories.push(directory)
    const main = fakeEngine(status('mainprofile'))
    const agent = fakeEngine(
      status('agentprofile', false),
      'agentprofilecreated'
    )
    const anonymous = fakeEngine(
      status('anonymousprofile', false),
      'anonymousprofilecreated'
    )
    const selectionPath = join(directory, 'profile-selection.json')
    const manager = new WalletProfileManager({
      main,
      agent,
      anonymous,
      selectionPath
    })

    const initial = await manager.getProfileState()
    expect(initial.experienceMode).toBeNull()
    expect(initial.activeProfile).toBe('main')
    expect(main.created).toBe(0)
    expect(agent.created).toBe(0)
    expect(anonymous.created).toBe(0)
    expect(initial.profiles.agent).toMatchObject({
      available: false,
      visible: false,
      unavailableReason: 'Create Agent wallet in Settings'
    })
    expect(initial.profiles.anonymous).toMatchObject({
      available: false,
      visible: false,
      unavailableReason: 'Create Anonymous and 0zk wallets in Settings'
    })

    const privacy = await manager.configureExperience('privacy')
    expect(privacy.experienceMode).toBe('privacy')
    expect(anonymous.created).toBe(1)
    expect(privacy.profiles.anonymous.available).toBe(true)
    expect(privacy.profiles.anonymous.visible).toBe(true)
    expect(privacy.profiles.anonymous.status?.profile?.id).toBe(
      'anonymousprofilecreated'
    )
    expect(main.assetInitializations).toEqual([
      [...PRIVACY_DEFAULT_VISIBLE_ASSET_IDS]
    ])
    expect(anonymous.assetInitializations).toEqual([
      [...PRIVACY_DEFAULT_VISIBLE_ASSET_IDS]
    ])

    await expect(manager.switchProfile('agent')).rejects.toThrow(
      /has not been created/iu
    )
    const createdAgent = await manager.createAgentWallet()
    expect(agent.created).toBe(1)
    expect(agent.assetInitializations).toEqual([
      [...PRIVACY_DEFAULT_VISIBLE_ASSET_IDS]
    ])
    expect(createdAgent.profiles.agent).toMatchObject({
      available: true,
      visible: true
    })

    const selected = await manager.switchProfile('agent')
    expect(selected.activeProfile).toBe('agent')
    expect(main.cancelled).toBe(1)
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toMatchObject({
      version: 4,
      experienceMode: 'privacy',
      privacyUpgradePending: false,
      activeProfile: 'agent',
      visibleProfiles: { agent: true, anonymous: true }
    })

    const reloaded = new WalletProfileManager({
      main,
      agent,
      anonymous,
      selectionPath
    })
    expect((await reloaded.getProfileState()).activeProfile).toBe('agent')

    const selectedAnonymous = await reloaded.switchProfile('anonymous')
    expect(selectedAnonymous.activeProfile).toBe('anonymous')
    expect(agent.cancelled).toBe(1)
    expect(anonymous.cancelled).toBe(0)
    expect(selectedAnonymous.activeStatus.profile?.id).toBe(
      'anonymousprofilecreated'
    )
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toMatchObject({
      version: 4,
      activeProfile: 'anonymous'
    })
  })

  it('creates only Main for Simple and lets Settings create Anonymous plus 0zk later', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-simple-'))
    temporaryDirectories.push(directory)
    const main = fakeEngine(status('mainprofile', false), 'mainprofilecreated')
    const agent = fakeEngine(status('agentprofile', false), 'agentprofilecreated')
    const anonymous = fakeEngine(
      status('anonymousprofile', false),
      'anonymousprofilecreated'
    )
    const selectionPath = join(directory, 'profile-selection.json')
    const manager = new WalletProfileManager({
      main,
      agent,
      anonymous,
      selectionPath
    })

    const initial = await manager.getProfileState()
    expect(main.created).toBe(1)
    expect(anonymous.created).toBe(0)
    expect(initial.experienceMode).toBeNull()

    const simple = await manager.configureExperience('simple')
    expect(simple.experienceMode).toBe('simple')
    expect(simple.profiles.anonymous.available).toBe(false)
    expect(main.assetInitializations).toEqual([
      [...SIMPLE_DEFAULT_VISIBLE_ASSET_IDS]
    ])

    const withAgent = await manager.createAgentWallet()
    expect(withAgent.profiles.agent.available).toBe(true)
    expect(agent.assetInitializations).toEqual([
      [...SIMPLE_DEFAULT_VISIBLE_ASSET_IDS]
    ])

    const withAnonymous = await manager.createAnonymousWallet()
    expect(withAnonymous.experienceMode).toBe('privacy')
    expect(withAnonymous.privacyUpgradePending).toBe(true)
    expect(withAnonymous.profiles.anonymous).toMatchObject({
      available: true,
      visible: true
    })
    expect(anonymous.assetInitializations).toEqual([
      [...PRIVACY_DEFAULT_VISIBLE_ASSET_IDS]
    ])
    const revealedPrivacyAssets = PRIVACY_ADDITIONAL_VISIBLE_ASSET_IDS.map(
      (assetId) => ({ assetId, visible: true })
    )
    expect(main.assetVisibilityChanges).toEqual(revealedPrivacyAssets)
    expect(agent.assetVisibilityChanges).toEqual(revealedPrivacyAssets)
    expect(anonymous.assetVisibilityChanges).toEqual(revealedPrivacyAssets)
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toMatchObject({
      version: 4,
      experienceMode: 'privacy',
      privacyUpgradePending: true,
      visibleProfiles: { agent: true, anonymous: true }
    })
    expect((await manager.completePrivacyUpgrade()).privacyUpgradePending).toBe(
      false
    )
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toMatchObject({
      privacyUpgradePending: false
    })
  })

  it('persists hide/show state and falls back to Main when the active profile is hidden', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-visibility-'))
    temporaryDirectories.push(directory)
    const main = fakeEngine(status('mainprofile'))
    const agent = fakeEngine(status('agentprofile'))
    const anonymous = fakeEngine(status('anonymousprofile'))
    const selectionPath = join(directory, 'profile-selection.json')
    const manager = new WalletProfileManager({
      main,
      agent,
      anonymous,
      selectionPath
    })
    const visibilityChanged = vi.fn(async () => undefined)
    const unregisterVisibilityListener =
      manager.registerProfileVisibilityListener(visibilityChanged)

    await manager.switchProfile('agent')
    const agentHidden = await manager.setProfileVisibility('agent', false)
    expect(agentHidden.activeProfile).toBe('main')
    expect(agentHidden.profiles.agent.visible).toBe(false)
    expect(manager.isProfileVisible('agent')).toBe(false)
    expect(agent.cancelled).toBe(1)

    const bothHidden = await manager.setProfileVisibility('anonymous', false)
    expect(bothHidden.profiles.agent.visible).toBe(false)
    expect(bothHidden.profiles.anonymous.visible).toBe(false)
    expect(manager.isProfileVisible('anonymous')).toBe(false)
    expect(visibilityChanged).toHaveBeenNthCalledWith(1, 'agent', false)
    expect(visibilityChanged).toHaveBeenNthCalledWith(2, 'anonymous', false)
    unregisterVisibilityListener()
    await expect(manager.switchProfile('anonymous')).rejects.toThrow(/hidden/iu)

    const reloaded = new WalletProfileManager({
      main,
      agent,
      anonymous,
      selectionPath
    })
    const persisted = await reloaded.getProfileState()
    expect(persisted.activeProfile).toBe('main')
    expect(persisted.profiles.agent.visible).toBe(false)
    expect(persisted.profiles.anonymous.visible).toBe(false)

    const agentShown = await reloaded.setProfileVisibility('agent', true)
    expect(agentShown.profiles.agent.visible).toBe(true)
    expect(agent.created).toBe(0)
    await expect(reloaded.switchProfile('agent')).resolves.toMatchObject({
      activeProfile: 'agent'
    })
  })

  it('migrates version-1 profile selection without hiding existing wallets', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-migration-'))
    temporaryDirectories.push(directory)
    const selectionPath = join(directory, 'profile-selection.json')
    await writeFile(
      selectionPath,
      `${JSON.stringify({ version: 1, activeProfile: 'agent' })}\n`,
      'utf8'
    )
    const manager = new WalletProfileManager({
      main: fakeEngine(status('mainprofile')),
      agent: fakeEngine(status('agentprofile')),
      anonymous: fakeEngine(status('anonymousprofile')),
      selectionPath
    })

    const migrated = await manager.getProfileState()
    expect(migrated.activeProfile).toBe('agent')
    expect(migrated.profiles.agent.visible).toBe(true)
    expect(migrated.profiles.anonymous.visible).toBe(true)
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toEqual({
      version: 4,
      experienceMode: 'privacy',
      privacyUpgradePending: false,
      activeProfile: 'agent',
      visibleProfiles: { agent: true, anonymous: true }
    })
  })

  it('finishes an interrupted Privacy selection without creating a second wallet', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-recovery-'))
    temporaryDirectories.push(directory)
    const selectionPath = join(directory, 'profile-selection.json')
    await writeFile(
      selectionPath,
      `${JSON.stringify({
        version: 3,
        experienceMode: null,
        activeProfile: 'main',
        visibleProfiles: { agent: true, anonymous: true }
      })}\n`,
      'utf8'
    )
    const main = fakeEngine(status('mainprofile'))
    const anonymous = fakeEngine(status('anonymousprofile'))
    const manager = new WalletProfileManager({
      main,
      agent: fakeEngine(status('agentprofile', false)),
      anonymous,
      selectionPath
    })

    const recovered = await manager.getProfileState()
    expect(recovered.experienceMode).toBe('privacy')
    expect(recovered.privacyUpgradePending).toBe(false)
    expect(anonymous.created).toBe(0)
    expect(main.assetInitializations).toEqual([
      [...PRIVACY_DEFAULT_VISIBLE_ASSET_IDS]
    ])
    expect(anonymous.assetInitializations).toEqual([
      [...PRIVACY_DEFAULT_VISIBLE_ASSET_IDS]
    ])
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toMatchObject({
      version: 4,
      experienceMode: 'privacy'
    })
  })

  it('repairs a Simple selection that already created Anonymous', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-upgrade-'))
    temporaryDirectories.push(directory)
    const selectionPath = join(directory, 'profile-selection.json')
    await writeFile(
      selectionPath,
      `${JSON.stringify({
        version: 3,
        experienceMode: 'simple',
        activeProfile: 'main',
        visibleProfiles: { agent: true, anonymous: true }
      })}\n`,
      'utf8'
    )
    const main = fakeEngine(status('mainprofile'))
    const agent = fakeEngine(status('agentprofile'))
    const anonymous = fakeEngine(status('anonymousprofile'))
    const manager = new WalletProfileManager({
      main,
      agent,
      anonymous,
      selectionPath
    })

    const recovered = await manager.getProfileState()
    expect(recovered.experienceMode).toBe('privacy')
    expect(recovered.privacyUpgradePending).toBe(true)
    const revealedPrivacyAssets = PRIVACY_ADDITIONAL_VISIBLE_ASSET_IDS.map(
      (assetId) => ({ assetId, visible: true })
    )
    expect(main.assetVisibilityChanges).toEqual(revealedPrivacyAssets)
    expect(agent.assetVisibilityChanges).toEqual(revealedPrivacyAssets)
    expect(anonymous.assetVisibilityChanges).toEqual(revealedPrivacyAssets)
    expect(anonymous.assetInitializations).toEqual([
      [...PRIVACY_DEFAULT_VISIBLE_ASSET_IDS]
    ])
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toMatchObject({
      version: 4,
      experienceMode: 'privacy',
      privacyUpgradePending: true
    })
    await manager.completePrivacyUpgrade()
    expect(JSON.parse(await readFile(selectionPath, 'utf8'))).toMatchObject({
      privacyUpgradePending: false
    })
  })

  it('keeps linked-recipient lookup limited to Main and Agent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-link-'))
    temporaryDirectories.push(directory)
    const manager = new WalletProfileManager({
      main: fakeEngine(status('mainprofile')),
      agent: fakeEngine(status('agentprofile')),
      anonymous: fakeEngine(status('anonymousprofile')),
      selectionPath: join(directory, 'profile-selection.json')
    })

    await expect(
      manager.getLinkedProfileReceiveAddress({
        profile: 'main',
        assetId: 'eth',
        networkId: 'ethereum'
      })
    ).rejects.toThrow('Choose the other wallet profile')
    await expect(
      manager.getLinkedProfileReceiveAddress({
        profile: 'agent',
        assetId: 'eth',
        networkId: 'ethereum'
      })
    ).resolves.toMatchObject({
      profile: 'agent',
      label: 'Agent',
      address: 'agentprofile-ethereum'
    })
  })

  it('exposes public rotation and separate backups only while Anonymous is active', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-profile-identity-'))
    temporaryDirectories.push(directory)
    const main = fakeEngine(status('mainprofile'))
    const anonymous = fakeEngine(status('anonymousprofile'))
    const manager = new WalletProfileManager({
      main,
      agent: fakeEngine(status('agentprofile')),
      anonymous,
      selectionPath: join(directory, 'profile-selection.json')
    })

    await expect(manager.backupAnonymousSeed('0zk')).rejects.toThrow(
      /switch to Anonymous/iu
    )
    await expect(
      manager.createNewAnonymousPublicWallet()
    ).rejects.toThrow(/switch to Anonymous/iu)
    expect(main.publicBackups).toBe(0)
    expect(main.publicRotations).toBe(0)

    await manager.switchProfile('anonymous')
    expect(await manager.backupAnonymousSeed('public')).toEqual({
      mnemonic: 'anonymousprofile-public-seed'
    })
    expect(await manager.backupAnonymousSeed('0zk')).toEqual({
      mnemonic: 'anonymousprofile-0zk-seed'
    })
    expect(
      (await manager.createNewAnonymousPublicWallet()).status.profile?.id
    ).toBe('anonymousprofile-rotated')
    expect(anonymous.publicBackups).toBe(1)
    expect(anonymous.privacyBackups).toBe(1)
    expect(anonymous.publicRotations).toBe(1)
  })
})
