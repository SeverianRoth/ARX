import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Keypair } from '@solana/web3.js'
import bs58 from 'bs58'
import { ECPairFactory } from 'ecpair'
import { Wallet } from 'ethers'
import { networks } from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'
import { describe, expect, it, vi } from 'vitest'

import {
  derivePublicProfile,
  mnemonicToEntropyBytes,
  mnemonicToSeed
} from '../src/main/wallet/derivation'
import { getBitcoinAddressForPublicKey } from '../src/main/wallet/bitcoinTransactions'
import { CrossChainRouteCoordinator } from '../src/main/swap/crossChainRouteCoordinator'
import { SwapService } from '../src/main/swap/swapService'
import { deriveRailgunKeys, writeEncryptedRailgunJSON } from '../src/main/privacy/railgunStorage'
import { RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK } from '../src/main/privacy/railgunIdentity'
import type { SwapQuote, SwapQuoteRequest } from '../src/shared/wallet'
import { WalletEngine } from '../src/main/wallet/engine'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import {
  createCustomEvmNativeAsset,
  type CustomAssetInspector
} from '../src/main/wallet/customAssets'
import type { TransactionService } from '../src/main/wallet/transactions'
import type {
  CustomAssetDefinition,
  CustomEvmNetworkDefinition
} from '../src/shared/assets'
import { WALLET_ASSET_IDS } from '../src/shared/wallet'
import {
  type DeviceKeyProtector,
  WalletVaultStore
} from '../src/main/wallet/walletVault'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const OTHER_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
const TEST_PASSWORD = 'Correct-Horse-7!ARX'
const NEXT_PASSWORD = 'Changed-Wallet-8!ARX'
const ECPair = ECPairFactory(ecc)

class TestDeviceKeyProtector implements DeviceKeyProtector {
  async wrapKey(key: Buffer): Promise<string> {
    return key.toString('base64')
  }

  async unwrapKey(wrappedKey: string): Promise<{ key: Buffer }> {
    return { key: Buffer.from(wrappedKey, 'base64') }
  }
}

class RecoveryOnlyDeviceKeyProtector extends TestDeviceKeyProtector {
  override async unwrapKey(): Promise<{ key: Buffer }> {
    throw new Error('Device key is no longer available')
  }
}

class FailingReplacementStore extends PublicStateStore {
  override async replaceWalletProfile(): Promise<never> {
    throw new Error('Simulated public-state write failure')
  }
}

function createVault(
  directory: string,
  protector: DeviceKeyProtector = new TestDeviceKeyProtector()
): WalletVaultStore {
  return new WalletVaultStore(
    join(directory, 'wallet-vault.json'),
    protector,
    {
      memoryKiB: 8_192,
      passes: 1,
      parallelism: 1,
      tagLength: 32
    }
  )
}

async function createEngine(
  directory?: string,
  resolveBitcoinReceiveIndex: (
    account: ReturnType<typeof derivePublicProfile>['bitcoin']['taproot']
  ) => Promise<number> = async (account) => account.receiveIndex,
  preservePrivacyIdentity = false
): Promise<{
  directory: string
  engine: WalletEngine
}> {
  const engineDirectory =
    directory ?? (await mkdtemp(join(tmpdir(), 'arx-engine-')))
  const engine = new WalletEngine(
    new PublicStateStore(join(engineDirectory, 'state.json')),
    createVault(engineDirectory),
    undefined,
    undefined,
    resolveBitcoinReceiveIndex,
    undefined,
    undefined,
    undefined,
    undefined,
    { preservePrivacyIdentity }
  )
  return { directory: engineDirectory, engine }
}

describe('wallet engine encrypted persistence boundary', () => {
  it('isolates WalletConnect previews from the direct confirmation channel', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-wc-owner-'))
    const preview = {
      id: '11111111-1111-4111-8111-111111111111',
      operation: 'send' as const,
      assetId: 'eth' as const,
      networkId: 'ethereum' as const,
      from: '0x0000000000000000000000000000000000000001',
      to: '0x0000000000000000000000000000000000000002',
      amount: '0',
      feeAmount: '0.0001',
      feeSymbol: 'ETH',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      warnings: []
    }
    const confirm = vi.fn(async () => ({ txid: `0x${'1'.repeat(64)}` }))
    const transactions = {
      initialize: vi.fn(async () => undefined),
      reconcileEvmTransactions: vi.fn(async () => []),
      previewWalletConnectTransaction: vi.fn(
        async (_profile: unknown, seed: Buffer) => {
          seed.fill(0)
          return preview
        }
      ),
      confirm,
      cancel: vi.fn()
    } as unknown as TransactionService
    const engine = new WalletEngine(
      new PublicStateStore(join(directory, 'state.json')),
      createVault(directory),
      undefined,
      transactions
    )
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const profile = (await engine.getStatus()).profile!

    await engine.previewWalletConnectTransaction({
      networkId: 'ethereum',
      from: profile.evmAddress,
      transaction: {
        chainId: 1,
        to: preview.to,
        value: 0n,
        data: '0x'
      },
      metadata: {},
      warnings: []
    })

    expect(() => engine.getTransactionAuthorization(preview.id)).toThrow(
      /different approval channel/iu
    )
    await expect(engine.confirmTransaction(preview.id)).rejects.toThrow(
      /different approval channel/iu
    )
    expect(confirm).not.toHaveBeenCalled()
    engine.cancelTransaction(preview.id)
    expect(transactions.cancel).not.toHaveBeenCalled()
    expect(
      engine.getTransactionAuthorization(preview.id, 'walletconnect')
    ).toEqual(preview)
    await expect(
      engine.confirmTransaction(preview.id, 'walletconnect')
    ).resolves.toEqual({ txid: `0x${'1'.repeat(64)}` })
  })

  it('applies onboarding assets once and preserves later visibility choices', async () => {
    const { engine } = await createEngine()
    await engine.createWallet()

    const initialized = await engine.initializeAssetVisibility([
      'btc',
      'eth',
      'usdt'
    ])
    expect(initialized.hiddenAssetIds).toEqual(
      WALLET_ASSET_IDS.filter(
        (assetId) => !['btc', 'eth', 'usdt'].includes(assetId)
      )
    )

    const customized = await engine.setAssetVisibility({
      assetId: 'sol',
      visible: true
    })
    const preserved = await engine.initializeAssetVisibility(['btc'])
    expect(preserved.hiddenAssetIds).toEqual(customized.hiddenAssetIds)
    expect(preserved.hiddenAssetIds).not.toContain('sol')

    const recovered = await engine.initializeAssetVisibility(['btc'], true)
    expect(recovered.hiddenAssetIds).toEqual(
      WALLET_ASSET_IDS.filter((assetId) => assetId !== 'btc')
    )
  })

  it('persists a custom EVM chain independently of its tokens and owns deletion at the chain boundary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-custom-chain-'))
    const store = new PublicStateStore(join(directory, 'state.json'))
    const network: CustomEvmNetworkDefinition = {
      id: 'custom-evm-0123456789abcdef01234567',
      name: 'Example Rollup',
      rpcUrl: 'https://rpc.example.com',
      chainId: 12_345,
      nativeSymbol: 'ETH',
      explorerUrl: 'https://explorer.example.com',
      supportsEip1559: true,
      createdAt: '2026-08-19T00:00:00.000Z'
    }
    const nativeAsset = createCustomEvmNativeAsset(network)
    const inspector = {
      inspectEvmNetwork: vi.fn(async () => ({ network, nativeAsset })),
      enrichLogo: vi.fn(async (asset: CustomAssetDefinition) => asset)
    } as unknown as CustomAssetInspector
    const engine = new WalletEngine(
      store,
      createVault(directory),
      undefined,
      undefined,
      undefined,
      undefined,
      inspector
    )
    await engine.restoreWallet(STANDARD_MNEMONIC)
    await engine.initializeAssetVisibility(['btc'])

    const added = await engine.addCustomEvmNetwork({
      name: network.name,
      rpcUrl: network.rpcUrl,
      chainId: network.chainId,
      nativeSymbol: network.nativeSymbol,
      explorerUrl: network.explorerUrl
    })
    expect(added.customEvmNetworks).toEqual([network])
    expect(added.customAssets).toEqual([nativeAsset])
    expect(added.hiddenAssetIds).not.toContain('eth')
    await expect(
      engine.addCustomEvmNetwork({
        name: network.name,
        rpcUrl: network.rpcUrl,
        chainId: network.chainId,
        nativeSymbol: network.nativeSymbol,
        explorerUrl: network.explorerUrl
      })
    ).rejects.toThrow(/already added/iu)

    const token: CustomAssetDefinition = {
      id: 'custom-fedcba987654321001234567',
      protocol: 'evm-erc20',
      networkId: network.id,
      networkName: network.name,
      environment: 'custom',
      adapterAssetId:
        'evm:erc20:0x0000000000000000000000000000000000000001',
      name: 'Example USD',
      symbol: 'xUSD',
      decimals: 6,
      accent: '#006efe',
      createdAt: '2026-08-19T00:00:00.000Z',
      metadata: {
        contractAddress: '0x0000000000000000000000000000000000000001'
      }
    }
    const profileId = (await engine.getStatus()).profile!.id
    await store.mutateAssetCatalog(profileId, (catalog) => ({
      ...catalog,
      customAssets: [...catalog.customAssets, token]
    }))
    await expect(
      engine.removeCustomEvmNetwork({ networkId: network.id })
    ).rejects.toThrow(/before deleting the chain/iu)

    await engine.removeCustomAsset({ assetId: token.id })
    const removed = await engine.removeCustomEvmNetwork({
      networkId: network.id
    })
    expect(removed.customEvmNetworks).toEqual([])
    expect(removed.customAssets).toEqual([])
  })

  it('backfills the pinned Gnosis logo for an existing custom native asset', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-custom-chain-logo-'))
    const store = new PublicStateStore(join(directory, 'state.json'))
    const network: CustomEvmNetworkDefinition = {
      id: 'custom-evm-111111111111111111111111',
      name: 'Gnosis',
      rpcUrl: 'https://rpc.gnosischain.com',
      chainId: 100,
      nativeSymbol: 'xDAI',
      explorerUrl: 'https://gnosisscan.io',
      supportsEip1559: true,
      createdAt: '2030-01-01T00:00:00.000Z'
    }
    const nativeAsset = createCustomEvmNativeAsset(network)
    const logoDataUrl = 'data:image/png;base64,iVBORw0KGgo='
    const enrichLogo = vi.fn(async (asset: CustomAssetDefinition) => ({
      ...asset,
      logoDataUrl
    }))
    const inspector = {
      enrichLogo
    } as unknown as CustomAssetInspector
    const engine = new WalletEngine(
      store,
      createVault(directory),
      undefined,
      undefined,
      undefined,
      undefined,
      inspector
    )
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const profileId = (await engine.getStatus()).profile!.id
    await store.mutateAssetCatalog(profileId, (catalog) => ({
      ...catalog,
      customAssets: [nativeAsset],
      customEvmNetworks: [network]
    }))

    const enriched = await engine.getAssetCatalog()
    expect(enrichLogo).toHaveBeenCalledWith(nativeAsset)
    expect(enriched.customAssets[0].logoDataUrl).toBe(logoDataUrl)
    expect(
      (await store.getAssetCatalog(profileId)).customAssets[0].logoDataUrl
    ).toBe(logoDataUrl)
  })

  it('rotates only the Anonymous public identity and preserves the existing 0zk seed across restart', async () => {
    const first = await createEngine(undefined, undefined, true)
    await first.engine.restoreWallet(STANDARD_MNEMONIC)
    const originalProfileId = (await first.engine.getStatus()).profile?.id
    expect(first.engine.getPrivacyProfileId()).toBe(originalProfileId)
    const originalPrivacyEntropy = first.engine.getPrivacySessionEntropy()

    const replaced =
      await first.engine.createNewPublicWalletPreservingPrivacy()
    expect(replaced.status.profile?.id).not.toBe(originalProfileId)
    expect(first.engine.getPrivacyProfileId()).toBe(originalProfileId)
    expect(await first.engine.backupPrivacySeed()).toEqual({
      mnemonic: STANDARD_MNEMONIC
    })
    expect((await first.engine.backupSeed()).mnemonic).not.toBe(
      STANDARD_MNEMONIC
    )
    expect(first.engine.getPrivacySessionEntropy()).toEqual(
      originalPrivacyEntropy
    )
    originalPrivacyEntropy.fill(0)

    first.engine.dispose()
    const restarted = (
      await createEngine(first.directory, undefined, true)
    ).engine
    await restarted.initialize()
    expect((await restarted.getStatus()).profile?.id).toBe(
      replaced.status.profile?.id
    )
    expect(restarted.getPrivacyProfileId()).toBe(originalProfileId)
    expect(await restarted.backupPrivacySeed()).toEqual({
      mnemonic: STANDARD_MNEMONIC
    })
    expect((await restarted.backupSeed()).mnemonic).not.toBe(
      STANDARD_MNEMONIC
    )
  })

  it('preserves password mode while rotating an Anonymous public identity', async () => {
    const { engine } = await createEngine(undefined, undefined, true)
    await engine.restoreWallet(STANDARD_MNEMONIC)
    await engine.setUpPassword(TEST_PASSWORD)
    const originalProfileId = (await engine.getStatus()).profile?.id

    await expect(
      engine.createNewPublicWalletPreservingPrivacy('wrong-password')
    ).rejects.toThrow(/password/iu)
    expect((await engine.getStatus()).profile?.id).toBe(originalProfileId)

    const replaced = await engine.createNewPublicWalletPreservingPrivacy(
      TEST_PASSWORD
    )
    expect(replaced.status).toMatchObject({
      storageMode: 'password',
      passwordEnabled: true,
      unlocked: true
    })
    expect(replaced.status.profile?.id).not.toBe(originalProfileId)
    expect(
      await engine.backupPrivacySeed(TEST_PASSWORD)
    ).toEqual({ mnemonic: STANDARD_MNEMONIC })
  })

  it('recovers a rotated Anonymous password with both backups and keeps the original 0zk identity', async () => {
    const { engine, directory } = await createEngine(undefined, undefined, true)
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const privacyId = engine.getPrivacyProfileId()
    await engine.setUpPassword(TEST_PASSWORD)
    await engine.replacePublicWalletPreservingPrivacy(OTHER_MNEMONIC, TEST_PASSWORD)
    engine.dispose()
    const restarted = (await createEngine(directory, undefined, true)).engine
    const authorization = {
      method: 'recovery', recoveryPhrase: OTHER_MNEMONIC, privacyRecoveryPhrase: STANDARD_MNEMONIC
    } as const
    const vaultPath = join(directory, 'wallet-vault.json')
    const before = await readFile(vaultPath)
    try {
      await expect(restarted.changePassword({ authorization: {
        ...authorization, privacyRecoveryPhrase: OTHER_MNEMONIC
      }, newPassword: NEXT_PASSWORD })).rejects.toThrow(/backup phrases/)
      expect(await readFile(vaultPath)).toEqual(before)
      await expect(restarted.changePassword({ authorization, newPassword: NEXT_PASSWORD }))
        .resolves.toMatchObject({ unlocked: true, passwordEnabled: true })
      expect(restarted.getPrivacyProfileId()).toBe(privacyId)
      await restarted.lockWallet()
      await expect(restarted.unlockWallet({ method: 'password', password: TEST_PASSWORD })).rejects.toThrow()
      await restarted.unlockWallet({ method: 'password', password: NEXT_PASSWORD })
      await restarted.lockWallet()
      await expect(restarted.disablePassword({ authorization }))
        .resolves.toMatchObject({ unlocked: true, passwordEnabled: false })
      expect(restarted.getPrivacyProfileId()).toBe(privacyId)
      expect((await restarted.backupSeed()).mnemonic === OTHER_MNEMONIC).toBe(true)
      expect((await restarted.backupPrivacySeed()).mnemonic === STANDARD_MNEMONIC).toBe(true)
    } finally { restarted.dispose() }
  })

  it('authenticates an older locked Anonymous vault against its original encrypted RAILGUN state', async () => {
    const { engine, directory } = await createEngine(undefined, undefined, true)
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const id = engine.getPrivacyProfileId()
    const entropy = engine.getPrivacySessionEntropy()
    const keys = deriveRailgunKeys(entropy, id)
    entropy.fill(0)
    try {
      await writeEncryptedRailgunJSON(join(directory, 'railgun', 'state.json.enc'), keys.stateKey, 'wallet-state', {
        version: 1, profileId: id, walletId: 'a'.repeat(64), railgunAddress: '0zk1' + 'a'.repeat(110),
        createdAt: new Date().toISOString(), creationBlockNumbers: { Ethereum: RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK }
      })
    } finally { keys.wipe() }
    await engine.setUpPassword(TEST_PASSWORD)
    await engine.replacePublicWalletPreservingPrivacy(OTHER_MNEMONIC, TEST_PASSWORD)
    engine.dispose()
    const path = join(directory, 'wallet-vault.json')
    const legacy = JSON.parse(await readFile(path, 'utf8'))
    delete legacy.recoveryBox
    const original = JSON.stringify(legacy)
    await writeFile(path, original)
    const restarted = (await createEngine(directory, undefined, true)).engine
    try {
      const authorization = { method: 'recovery', recoveryPhrase: OTHER_MNEMONIC } as const
      await expect(restarted.disablePassword({ authorization: {
        ...authorization, privacyRecoveryPhrase: OTHER_MNEMONIC
      }})).rejects.toThrow()
      expect((await readFile(path, 'utf8')) === original).toBe(true)
      await restarted.disablePassword({ authorization: { ...authorization, privacyRecoveryPhrase: STANDARD_MNEMONIC } })
      expect(restarted.getPrivacyProfileId()).toBe(id)
    } finally { restarted.dispose() }
  })

  it('resumes durable cross-chain history polling after a wallet locks and unlocks', async () => {
    const { engine } = await createEngine()
    const poll = vi.spyOn(CrossChainRouteCoordinator.prototype, 'getHistory').mockResolvedValue([])
    try {
      await engine.restoreWallet(STANDARD_MNEMONIC)
      await engine.getSwapHistory()
      await vi.waitFor(() => expect(poll).toHaveBeenCalled())
      await engine.lockWallet()
      const before = poll.mock.calls.length
      await engine.getSwapHistory()
      expect(poll).toHaveBeenCalledTimes(before)
      await engine.unlockWallet({ method: 'device' })
      await engine.getSwapHistory()
      await vi.waitFor(() => expect(poll.mock.calls.length).toBeGreaterThan(before))
    } finally {
      engine.dispose()
      poll.mockRestore()
    }
  })

  it('consumes a reviewed swap once and revokes both issued and in-flight quotes on profile change', async () => {
    const { engine } = await createEngine()
    const request: SwapQuoteRequest = { fromAssetOptionId: 'eth-ethereum', toAssetOptionId: 'usdt-ethereum', amount: '1', slippage: { mode: 'auto', basisPoints: 50 } }
    const quote = { id: 'review-test', expiresAt: new Date(Date.now() + 60_000).toISOString() } as SwapQuote
    const review = vi.spyOn(SwapService.prototype, 'quote').mockResolvedValue(quote)
    const execute = vi.spyOn(SwapService.prototype, 'execute').mockResolvedValue({} as never)
    try {
      await engine.restoreWallet(STANDARD_MNEMONIC)
      await engine.getSwapQuote(request)
      engine.cancelPendingAuthorizations()
      await expect(engine.executeSwap(quote.id)).rejects.toThrow(/fresh quote/)
      let finish!: (value: SwapQuote) => void
      const pending = new Promise<SwapQuote>((resolve) => { finish = resolve })
      review.mockReturnValueOnce(pending)
      const started = engine.getSwapQuote(request)
      await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(2))
      engine.cancelPendingAuthorizations()
      finish(quote)
      await expect(started).rejects.toThrow(/fresh quote/)
      await expect(engine.executeSwap(quote.id)).rejects.toThrow(/fresh quote/)
      expect(execute).not.toHaveBeenCalled()
      await engine.getSwapQuote(request)
      const results = await Promise.allSettled([engine.executeSwap(quote.id), engine.executeSwap(quote.id)])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(execute).toHaveBeenCalledTimes(1)
    } finally {
      engine.dispose()
      review.mockRestore()
      execute.mockRestore()
    }
  })

  it('creates, persists, and automatically reopens a wallet without exposing its seed', async () => {
    const { directory, engine } = await createEngine()
    const created = await engine.createWallet()

    expect(created).not.toHaveProperty('mnemonic')
    expect(created.status).toMatchObject({
      hasProfile: true,
      unlocked: true,
      storageMode: 'device',
      passwordEnabled: false
    })

    engine.dispose()
    const restarted = (await createEngine(directory)).engine
    await restarted.initialize()
    expect(await restarted.getStatus()).toMatchObject({
      hasProfile: true,
      unlocked: true,
      storageMode: 'device'
    })
  })

  it('restores known accounts, serves receive addresses, and locks signing material', async () => {
    const { engine } = await createEngine()
    const restored = await engine.restoreWallet(STANDARD_MNEMONIC)

    expect(restored.status.unlocked).toBe(true)
    const expectedEntropy = mnemonicToEntropyBytes(STANDARD_MNEMONIC)
    const sessionEntropy = engine.getSessionEntropy()
    expect(sessionEntropy).toEqual(expectedEntropy)
    sessionEntropy.fill(0)
    expect(engine.getSessionEntropy()).toEqual(expectedEntropy)
    expectedEntropy.fill(0)
    const bitcoinReceive = await engine.getReceiveAddress({
      assetId: 'btc',
      networkId: 'bitcoin-taproot'
    })
    expect(bitcoinReceive).toMatchObject({
      address: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
      addressType: 'taproot'
    })
    expect(bitcoinReceive).not.toHaveProperty('derivationPath')
    expect(
      await engine.getReceiveAddress({
        assetId: 'usdc',
        networkId: 'base'
      })
    ).toMatchObject({
      address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
    })
    for (const networkId of ['polygon', 'arbitrum', 'optimism'] as const) {
      expect(
        await engine.getReceiveAddress({
          assetId: 'usdt',
          networkId
        })
      ).toMatchObject({
        address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
      })
    }

    await engine.lockWallet()
    expect(() => engine.getSessionEntropy()).toThrow(/locked/u)
    await expect(
      engine.exportPrivateKey({
        assetId: 'eth',
        networkId: 'ethereum'
      })
    ).rejects.toThrow(/locked/u)
    await expect(engine.backupSeed()).rejects.toThrow(/locked/u)

    const unlocked = await engine.unlockWallet({ method: 'device' })
    expect(unlocked.status.unlocked).toBe(true)
    const reopenedEntropy = engine.getSessionEntropy()
    const expectedReopenedEntropy = mnemonicToEntropyBytes(STANDARD_MNEMONIC)
    try {
      expect(reopenedEntropy).toEqual(expectedReopenedEntropy)
    } finally {
      reopenedEntropy.fill(0)
      expectedReopenedEntropy.fill(0)
    }
  })

  it('exports private keys that reproduce every displayed receive account', async () => {
    const { engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)

    for (const [networkId, addressType] of [
      ['bitcoin-taproot', 'taproot'],
      ['bitcoin-native-segwit', 'nativeSegwit'],
      ['bitcoin-nested-segwit', 'nestedSegwit'],
      ['bitcoin-legacy', 'legacy']
    ] as const) {
      const receive = await engine.getReceiveAddress({
        assetId: 'btc',
        networkId
      })
      const exported = await engine.exportPrivateKey({
        assetId: 'btc',
        networkId
      })
      const pair = ECPair.fromWIF(exported.value, networks.bitcoin)
      try {
        expect(exported.format).toBe('wif')
        expect(
          getBitcoinAddressForPublicKey(pair.publicKey, addressType)
        ).toBe(receive.address)
      } finally {
        pair.privateKey?.fill(0)
      }
    }

    const evmReceive = await engine.getReceiveAddress({
      assetId: 'eth',
      networkId: 'ethereum'
    })
    const evmSecret = await engine.exportPrivateKey({
      assetId: 'eth',
      networkId: 'ethereum'
    })
    expect(evmSecret.format).toBe('hex-private-key')
    expect(new Wallet(evmSecret.value).address).toBe(evmReceive.address)

    const solanaReceive = await engine.getReceiveAddress({
      assetId: 'sol',
      networkId: 'solana'
    })
    const solanaSecret = await engine.exportPrivateKey({
      assetId: 'sol',
      networkId: 'solana'
    })
    const secretBytes = Buffer.from(bs58.decode(solanaSecret.value))
    const solana = Keypair.fromSecretKey(secretBytes)
    try {
      expect(solanaSecret.format).toBe('base58-secret-key')
      expect(solana.publicKey.toBase58()).toBe(solanaReceive.address)
    } finally {
      solana.secretKey.fill(0)
      secretBytes.fill(0)
    }
  })

  it('preserves addresses and private keys across a complete process restart', async () => {
    const { directory, engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const before = {
      status: await engine.getStatus(),
      bitcoin: await engine.exportPrivateKey({
        assetId: 'btc',
        networkId: 'bitcoin-taproot'
      }),
      evm: await engine.exportPrivateKey({
        assetId: 'eth',
        networkId: 'ethereum'
      }),
      solana: await engine.exportPrivateKey({
        assetId: 'sol',
        networkId: 'solana'
      })
    }
    engine.dispose()

    const restarted = (await createEngine(directory)).engine
    await restarted.initialize()
    expect((await restarted.getStatus()).profile).toEqual(before.status.profile)
    expect(
      await restarted.exportPrivateKey({
        assetId: 'btc',
        networkId: 'bitcoin-taproot'
      })
    ).toEqual(before.bitcoin)
    expect(
      await restarted.exportPrivateKey({
        assetId: 'eth',
        networkId: 'ethereum'
      })
    ).toEqual(before.evm)
    expect(
      await restarted.exportPrivateKey({
        assetId: 'sol',
        networkId: 'solana'
      })
    ).toEqual(before.solana)
  })

  it('persists a discovered Bitcoin receive index without weakening vault identity', async () => {
    const first = await createEngine(undefined, async () => 7)
    await first.engine.restoreWallet(STANDARD_MNEMONIC)
    const receive = await first.engine.getReceiveAddress({
      assetId: 'btc',
      networkId: 'bitcoin-taproot'
    })
    expect(receive.address).toBe(
      'bc1pxsvy7ep2awd5x9lg90tgm4xre8wxcuj5cpgun8hmzwqnltqha8pqkkf3st'
    )
    expect((await first.engine.getStatus()).profile?.bitcoin.taproot.receiveIndex)
      .toBe(7)
    first.engine.dispose()

    const restarted = (await createEngine(first.directory)).engine
    await restarted.initialize()
    expect((await restarted.getStatus()).profile?.bitcoin.taproot.receiveIndex)
      .toBe(7)
    const persistedReceive = await restarted.getReceiveAddress({
      assetId: 'btc',
      networkId: 'bitcoin-taproot'
    })
    const persistedSecret = await restarted.exportPrivateKey({
      assetId: 'btc',
      networkId: 'bitcoin-taproot'
    })
    const pair = ECPair.fromWIF(persistedSecret.value, networks.bitcoin)
    try {
      expect(getBitcoinAddressForPublicKey(pair.publicKey, 'taproot')).toBe(
        persistedReceive.address
      )
    } finally {
      pair.privateKey?.fill(0)
    }
  })

  it('replaces the active wallet deliberately and returns to device unlock', async () => {
    const { directory, engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const originalProfileId = (await engine.getStatus()).profile?.id
    await engine.setUpPassword(TEST_PASSWORD)

    const replaced = await engine.replaceWallet(OTHER_MNEMONIC)
    expect(replaced.status).toMatchObject({
      hasProfile: true,
      unlocked: true,
      storageMode: 'device',
      passwordEnabled: false
    })
    expect(replaced.status.profile?.id).not.toBe(originalProfileId)
    expect(
      JSON.parse(
        await readFile(join(directory, 'wallet-vault.json'), 'utf8')
      ).mode
    ).toBe('device')

    await expect(engine.replaceWallet(OTHER_MNEMONIC)).rejects.toThrow(
      /already belongs to the active wallet/iu
    )
    await engine.lockWallet()
    const unlocked = await engine.unlockWallet({ method: 'device' })
    expect(unlocked.status.profile?.id).toBe(replaced.status.profile?.id)
  })

  it('restores the previous encrypted vault if profile replacement cannot commit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-replace-rollback-'))
    const store = new FailingReplacementStore(join(directory, 'state.json'))
    const engine = new WalletEngine(
      store,
      createVault(directory),
      undefined,
      undefined,
      async (account) => account.receiveIndex
    )
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const originalProfileId = (await engine.getStatus()).profile?.id

    await expect(engine.replaceWallet(OTHER_MNEMONIC)).rejects.toThrow(
      /simulated public-state write failure/iu
    )
    await engine.lockWallet()
    const unlocked = await engine.unlockWallet({ method: 'device' })
    expect(unlocked.status.profile?.id).toBe(originalProfileId)
  })

  it('recovers automatically from a crash between vault and public-state replacement', async () => {
    const { directory, engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const originalProfileId = (await engine.getStatus()).profile?.id
    engine.dispose()

    const seed = mnemonicToSeed(OTHER_MNEMONIC)
    const replacementProfile = derivePublicProfile(seed)
    seed.fill(0)
    await createVault(directory).recoverWithMnemonic(
      OTHER_MNEMONIC,
      replacementProfile
    )

    const restarted = (await createEngine(directory)).engine
    await restarted.initialize()
    expect(await restarted.getStatus()).toMatchObject({
      unlocked: true,
      storageMode: 'device',
      profile: { id: replacementProfile.id }
    })
    expect((await restarted.getStatus()).profile?.id).not.toBe(originalProfileId)
    const persisted = JSON.parse(
      await readFile(join(directory, 'state.json'), 'utf8')
    ) as { walletProfile: { id: string } }
    expect(persisted.walletProfile.id).toBe(replacementProfile.id)
  })

  it('migrates a legacy public profile only after the matching phrase is supplied', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-legacy-'))
    const publicStore = new PublicStateStore(join(directory, 'state.json'))
    const seed = mnemonicToSeed(STANDARD_MNEMONIC)
    const profile = derivePublicProfile(seed)
    seed.fill(0)
    await publicStore.setWalletProfile(profile)
    const engine = new WalletEngine(
      publicStore,
      createVault(directory),
      undefined,
      undefined,
      async (account) => account.receiveIndex
    )

    expect(await engine.getStatus()).toMatchObject({
      storageMode: 'legacy',
      unlocked: false,
      requiresRecoveryMigration: true
    })
    await expect(
      engine.unlockWallet({
        method: 'recovery',
        recoveryPhrase:
          'legal winner thank year wave sausage worth useful legal winner thank yellow'
      })
    ).rejects.toThrow(/does not match/u)

    const migrated = await engine.unlockWallet({
      method: 'recovery',
      recoveryPhrase: STANDARD_MNEMONIC
    })
    expect(migrated.status).toMatchObject({
      storageMode: 'device',
      unlocked: true,
      requiresRecoveryMigration: false
    })
  })

  it('enables, changes, and disables a password without changing wallet identity', async () => {
    const { directory, engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)
    const profileId = (await engine.getStatus()).profile?.id

    const protectedStatus = await engine.setUpPassword(TEST_PASSWORD)
    expect(protectedStatus).toMatchObject({
      storageMode: 'password',
      passwordEnabled: true,
      unlocked: true
    })
    expect(
      JSON.parse(
        await readFile(join(directory, 'wallet-vault.json'), 'utf8')
      ).mode
    ).toBe('password')
    await engine.lockWallet()
    await expect(
      engine.unlockWallet({ method: 'password', password: 'wrong' })
    ).rejects.toThrow(/incorrect password/iu)
    await engine.unlockWallet({ method: 'password', password: TEST_PASSWORD })
    expect(
      JSON.parse(
        await readFile(join(directory, 'wallet-vault.json'), 'utf8')
      ).mode
    ).toBe('password')

    await engine.changePassword({
      authorization: { method: 'password', password: TEST_PASSWORD },
      newPassword: NEXT_PASSWORD
    })
    await engine.lockWallet()
    await expect(
      engine.unlockWallet({ method: 'password', password: TEST_PASSWORD })
    ).rejects.toThrow(/incorrect password/iu)
    await engine.unlockWallet({ method: 'password', password: NEXT_PASSWORD })

    const disabled = await engine.disablePassword({
      authorization: { method: 'password', password: NEXT_PASSWORD }
    })
    expect(disabled).toMatchObject({
      storageMode: 'device',
      passwordEnabled: false,
      unlocked: true
    })
    expect(disabled.profile?.id).toBe(profileId)
  })

  it('allows recovery-phrase password reset only for the matching wallet', async () => {
    const { engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)
    await engine.setUpPassword(TEST_PASSWORD)
    await engine.lockWallet()

    await expect(
      engine.changePassword({
        authorization: {
          method: 'recovery',
          recoveryPhrase:
            'legal winner thank year wave sausage worth useful legal winner thank yellow'
        },
        newPassword: NEXT_PASSWORD
      })
    ).rejects.toThrow(/does not match/u)

    const changed = await engine.changePassword({
      authorization: {
        method: 'recovery',
        recoveryPhrase: STANDARD_MNEMONIC
      },
      newPassword: NEXT_PASSWORD
    })
    expect(changed.unlocked).toBe(true)
    expect(changed.passwordEnabled).toBe(true)
  })

  it('rejects a tampered public receive profile even when its profile id is unchanged', async () => {
    const { directory, engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)
    engine.dispose()

    const statePath = join(directory, 'state.json')
    const state = JSON.parse(await readFile(statePath, 'utf8')) as {
      walletProfile: { evmAddress: string }
    }
    state.walletProfile.evmAddress =
      '0x0000000000000000000000000000000000000001'
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')

    const restarted = (await createEngine(directory)).engine
    await restarted.initialize()
    expect(await restarted.getStatus()).toMatchObject({
      storageMode: 'device',
      unlocked: false
    })
    expect((await restarted.getStatus()).automaticUnlockError).toMatch(
      /does not match/iu
    )
    expect((await restarted.getStatus()).profile?.evmAddress).toBe(
      '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
    )

    const repaired = await restarted.unlockWallet({
      method: 'recovery',
      recoveryPhrase: STANDARD_MNEMONIC
    })
    expect(repaired.status).toMatchObject({
      unlocked: true,
      automaticUnlockError: undefined
    })
    const repairedState = JSON.parse(await readFile(statePath, 'utf8')) as {
      walletProfile: { evmAddress: string }
    }
    expect(repairedState.walletProfile.evmAddress).toBe(
      '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
    )
  })

  it('repairs a device vault with the seed when its OS-bound key is unavailable', async () => {
    const { directory, engine } = await createEngine()
    await engine.restoreWallet(STANDARD_MNEMONIC)
    engine.dispose()

    const recoveryEngine = new WalletEngine(
      new PublicStateStore(join(directory, 'state.json')),
      createVault(directory, new RecoveryOnlyDeviceKeyProtector()),
      undefined,
      undefined,
      async (account) => account.receiveIndex
    )
    await recoveryEngine.initialize()
    expect(await recoveryEngine.getStatus()).toMatchObject({
      storageMode: 'device',
      unlocked: false
    })

    const repaired = await recoveryEngine.unlockWallet({
      method: 'recovery',
      recoveryPhrase: STANDARD_MNEMONIC
    })
    expect(repaired.status).toMatchObject({
      storageMode: 'device',
      unlocked: true,
      automaticUnlockError: undefined
    })
  })
})
