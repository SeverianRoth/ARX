import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import {
  anonymousRailgunMnemonic,
  assertAnonymousRailgunDirectory,
  parseAnonymousRailgunWalletState,
  RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK,
  type AnonymousRailgunWalletState
} from '../src/main/privacy/railgunIdentity'
import { validateRailgunRuntimeDirectory } from '../src/main/privacy/railgunRuntime'
import {
  createPersistentRailgunArtifactStore,
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON,
  type RailgunArtifactStoreConstructor
} from '../src/main/privacy/railgunStorage'

const temporaryDirectories: string[] = []

afterAll(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('Anonymous 0zk identity recovery', () => {
  it('creates, reloads, and reconstructs the same official wallet offline', async () => {
    const runtime = await validateRailgunRuntimeDirectory(
      resolve('resources', 'railgun-runtime')
    )
    const forbiddenFetch = vi.fn(async () => {
      throw new Error('Offline identity test forbids every network request')
    })
    const previousFetch = globalThis.fetch
    const whatwg = runtime.require('@whatwg-node/fetch') as {
      fetch: typeof fetch
    }
    const previousWhatwgFetch = whatwg.fetch
    const axios = runtime.require('axios') as {
      defaults: { adapter?: unknown }
    }
    const previousAxiosAdapter = axios.defaults.adapter
    globalThis.fetch = forbiddenFetch
    whatwg.fetch = forbiddenFetch
    axios.defaults.adapter = 'fetch'
    runtime.require('ethers').FetchRequest.registerGetUrl(async () => {
      throw new Error('Offline identity test forbids every Ethers request')
    })

    const sdk = runtime.require('@railgun-community/wallet') as {
      ArtifactStore: RailgunArtifactStoreConstructor
      startRailgunEngine(
        source: string,
        database: unknown,
        debug: boolean,
        artifactStore: unknown,
        useNativeArtifacts: boolean,
        skipScans: boolean,
        poiURLs?: readonly string[]
      ): Promise<void>
      stopRailgunEngine(): Promise<void>
      getProver(): { setSnarkJSGroth16(value: unknown): void }
      createRailgunWallet(
        key: string,
        mnemonic: string,
        creationBlocks: Readonly<Record<string, number>>,
        index: number
      ): Promise<{ id: string; railgunAddress: string }>
      loadWalletByID(
        key: string,
        id: string,
        viewOnly: false
      ): Promise<{ id: string; railgunAddress: string }>
    }
    const leveldown = runtime.require('leveldown') as (path: string) => unknown
    const snarkjs = runtime.require('snarkjs') as { groth16: unknown }
    const shared = runtime.require('@railgun-community/shared-models') as {
      NetworkName: { Ethereum: string }
    }
    const root = await mkdtemp(join(tmpdir(), 'arx-railgun-identity-'))
    temporaryDirectories.push(root)
    const anonymousRoot = join(root, 'anonymous')
    const primaryDirectory = assertAnonymousRailgunDirectory(
      join(anonymousRoot, 'railgun'),
      false
    )
    const recoveryDirectory = assertAnonymousRailgunDirectory(
      join(anonymousRoot, 'railgun-recovery-01234567'),
      true
    )
    const entropy = Uint8Array.from({ length: 32 }, (_, index) => index + 11)
    const profileId = 'anonymous-profile-recovery-test'
    const keys = deriveRailgunKeys(entropy, profileId)
    const mnemonic = anonymousRailgunMnemonic(entropy)

    const start = async (directory: string): Promise<void> => {
      const artifacts = createPersistentRailgunArtifactStore(
        sdk.ArtifactStore,
        join(directory, 'artifacts')
      )
      await sdk.startRailgunEngine(
        'arx anonymous',
        leveldown(join(directory, 'engine-db')),
        false,
        artifacts,
        false,
        false,
        undefined
      )
      sdk.getProver().setSnarkJSGroth16(snarkjs.groth16)
    }

    try {
      await start(primaryDirectory)
      const created = await sdk.createRailgunWallet(
        keys.databaseEncryptionKey,
        mnemonic,
        { [shared.NetworkName.Ethereum]: RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK },
        0
      )
      const state: AnonymousRailgunWalletState = {
        version: 1,
        profileId,
        walletId: created.id,
        railgunAddress: created.railgunAddress,
        createdAt: new Date().toISOString(),
        creationBlockNumbers: {
          Ethereum: RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK
        }
      }
      expect(parseAnonymousRailgunWalletState(state, profileId)).toEqual(state)
      await writeEncryptedRailgunJSON(
        join(primaryDirectory, 'state.json.enc'),
        keys.stateKey,
        'wallet-state',
        state
      )
      await sdk.stopRailgunEngine()

      await start(primaryDirectory)
      const restoredState = parseAnonymousRailgunWalletState(
        await readEncryptedRailgunJSON(
          join(primaryDirectory, 'state.json.enc'),
          keys.stateKey,
          'wallet-state'
        ),
        profileId
      )
      const loaded = await sdk.loadWalletByID(
        keys.databaseEncryptionKey,
        restoredState.walletId,
        false
      )
      expect(loaded).toEqual(created)
      await sdk.stopRailgunEngine()

      await writeEncryptedRailgunJSON(
        join(recoveryDirectory, 'state.json.enc'),
        keys.stateKey,
        'wallet-state',
        state
      )
      await start(recoveryDirectory)
      const reconstructed = await sdk.createRailgunWallet(
        keys.databaseEncryptionKey,
        anonymousRailgunMnemonic(entropy),
        state.creationBlockNumbers,
        0
      )
      expect(reconstructed).toEqual(created)
      await sdk.stopRailgunEngine()
      expect(forbiddenFetch).not.toHaveBeenCalled()
    } finally {
      await sdk.stopRailgunEngine().catch(() => undefined)
      keys.wipe()
      globalThis.fetch = previousFetch
      whatwg.fetch = previousWhatwgFetch
      axios.defaults.adapter = previousAxiosAdapter
    }
  }, 30_000)
})
