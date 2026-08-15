import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import type {
  CrossChainSwapOperation,
  SwapExecutionCheckpoint,
  SwapHistoryItem
} from '../src/shared/wallet'
import { DEFAULT_ENABLED_SWAP_PROVIDER_IDS } from '../src/shared/wallet'

import { derivePublicProfile, mnemonicToSeed } from '../src/main/wallet/derivation'
import {
  PublicStateStore,
  getDefaultSwapSettings
} from '../src/main/wallet/publicStateStore'

const STANDARD_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('public state storage', () => {
  it('persists the profile-scoped asset catalog and clears it on wallet replacement', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC), {
      createdAt: '2026-01-01T00:00:00.000Z'
    })

    await store.setWalletProfile(profile)
    await store.mutateAssetCatalog(profile.id, (catalog) => ({
      ...catalog,
      hiddenAssetIds: ['btc'],
      customAssets: [
        {
          id: 'custom-0123456789abcdef01234567',
          protocol: 'stellar-issued',
          networkId: 'stellar-mainnet',
          networkName: 'Stellar',
          environment: 'mainnet',
          adapterAssetId:
            'stellar:ARX:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          name: 'ARX',
          symbol: 'ARX',
          decimals: 7,
          accent: '#006efe',
          logoDataUrl:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          createdAt: '2026-08-02T00:00:00.000Z',
          metadata: {
            assetCode: 'ARX',
            issuer:
              'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
          }
        }
      ]
    }))

    const reloaded = await new PublicStateStore(filePath).getAssetCatalog(
      profile.id
    )
    expect(reloaded.hiddenAssetIds).toEqual(['btc'])
    expect(reloaded.customAssets[0]).toMatchObject({
      symbol: 'ARX',
      networkId: 'stellar-mainnet',
      logoDataUrl: expect.stringMatching(/^data:image\/png;base64,/u)
    })

    await store.replaceWalletProfile({
      ...profile,
      id: 'b'.repeat(24),
      createdAt: '2026-08-02T00:00:00.000Z'
    })
    const replaced = await store.getAssetCatalog('b'.repeat(24))
    expect(replaced).toMatchObject({
      profileId: 'b'.repeat(24),
      hiddenAssetIds: [],
      customAssets: [],
      customEvmNetworks: []
    })
  })

  it('persists public profiles and local swap settings without mnemonic material', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC), {
      createdAt: '2026-01-01T00:00:00.000Z'
    })

    await store.setWalletProfile(profile)
    await store.updateSwapSettings({
      providerSort: 'duration',
      slippage: { mode: 'custom', basisPoints: 100 },
      providersExpanded: true
    })

    const serialized = await readFile(filePath, 'utf8')
    const reloaded = await new PublicStateStore(filePath).getState()

    expect(serialized).not.toContain(STANDARD_MNEMONIC)
    expect(serialized).not.toContain('privateKey')
    expect(reloaded.walletProfile?.id).toBe(profile.id)
    expect(reloaded.swapSettings.providerSort).toBe('duration')
    expect(reloaded.swapSettings.slippage).toEqual({
      mode: 'custom',
      basisPoints: 100
    })
    expect(reloaded.swapSettings.providersExpanded).toBe(true)
  })

  it('starts with the intended local-only swap defaults', () => {
    const settings = getDefaultSwapSettings()

    expect(settings.fromAssetOptionId).toBe('usdt-ethereum')
    expect(settings.toAssetOptionId).toBe('usdc-ethereum')
    expect(settings.selectedProviderId).toBe('uniswap')
    expect(settings.providersExpanded).toBe(false)
    expect(settings.version).toBe(9)
    expect(settings.enabledProviderIds).toEqual([
      ...DEFAULT_ENABLED_SWAP_PROVIDER_IDS
    ])
    expect(settings.slippage.mode).toBe('auto')
  })

  it('serializes simultaneous settings patches without losing either change', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)

    await Promise.all([
      store.updateSwapSettings({ providerSort: 'received' }),
      store.updateSwapSettings({ slippage: { mode: 'custom', basisPoints: 10 } }),
      store.updateSwapSettings({ providersExpanded: true })
    ])

    const state = await new PublicStateStore(filePath).getState()
    expect(state.swapSettings.providerSort).toBe('received')
    expect(state.swapSettings.slippage).toEqual({
      mode: 'custom',
      basisPoints: 10
    })
    expect(state.swapSettings.providersExpanded).toBe(true)
  })

  it('migrates the UI-only v1 swap state to the mainnet swap model', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        swapSettings: {
          version: 1,
          fromAssetOptionId: 'usdt-ethereum',
          toAssetOptionId: 'usdc-ethereum',
          selectedProviderId: 'liquidmesh',
          enabledProviderIds: ['liquidmesh', 'oneinch'],
          providerSort: 'gas',
          approvalMode: 'unlimited',
          slippage: { mode: 'custom', basisPoints: 100 },
          providersExpanded: true,
          quoteDetailsExpanded: true
        }
      })
    )

    const state = await new PublicStateStore(filePath).getState()
    expect(state.swapSettings).toMatchObject({
      version: 9,
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      selectedProviderId: 'uniswap',
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS],
      providerSort: 'gas',
      providersExpanded: false,
      quoteDetailsExpanded: false
    })
    expect(state.swapHistory).toEqual([])
    expect(state.tronTransactions).toEqual([])
    expect(state.xrpTransactions).toEqual([])
  })

  it('removes the legacy unlimited-approval preference from v2 state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        swapSettings: {
          version: 2,
          fromAssetOptionId: 'usdt-sepolia',
          toAssetOptionId: 'usdc-sepolia',
          selectedProviderId: 'uniswap-v3',
          enabledProviderIds: ['uniswap-v3'],
          providerSort: 'recommended',
          approvalMode: 'unlimited',
          slippage: { mode: 'auto', basisPoints: 50 },
          providersExpanded: false,
          quoteDetailsExpanded: false
        },
        swapHistory: []
      })
    )

    const state = await new PublicStateStore(filePath).getState()
    expect(state.swapSettings.version).toBe(9)
    expect(state.swapSettings).not.toHaveProperty('approvalMode')
  })

  it('enables the completed provider matrix once for every version 3 profile', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const brokenPath = join(directory, 'broken.json')
    const customPath = join(directory, 'custom.json')
    const settings = {
      version: 3,
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      selectedProviderId: 'uniswap',
      enabledProviderIds: ['uniswap'],
      providerSort: 'recommended',
      slippage: { mode: 'auto', basisPoints: 50 },
      providersExpanded: false,
      quoteDetailsExpanded: false
    }
    await writeFile(brokenPath, JSON.stringify({ version: 1, swapSettings: settings }))
    await writeFile(
      customPath,
      JSON.stringify({
        version: 1,
        swapSettings: {
          ...settings,
          selectedProviderId: 'curve',
          enabledProviderIds: ['uniswap', 'curve']
        }
      })
    )

    expect(
      (await new PublicStateStore(brokenPath).getState()).swapSettings
        .enabledProviderIds
    ).toEqual([...DEFAULT_ENABLED_SWAP_PROVIDER_IDS])
    expect(
      (await new PublicStateStore(customPath).getState()).swapSettings
    ).toMatchObject({
      version: 9,
      selectedProviderId: 'uniswap',
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    })
  })

  it('repairs version 4 provider defaults once and then preserves opt-outs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        swapSettings: {
          version: 4,
          fromAssetOptionId: 'usdt-ethereum',
          toAssetOptionId: 'usdc-ethereum',
          selectedProviderId: 'uniswap',
          enabledProviderIds: ['uniswap', 'curve'],
          providerSort: 'recommended',
          slippage: { mode: 'auto', basisPoints: 50 },
          providersExpanded: false,
          quoteDetailsExpanded: false
        }
      })
    )

    const migrated = new PublicStateStore(filePath)
    expect((await migrated.getState()).swapSettings).toMatchObject({
      version: 9,
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    })
    await migrated.updateSwapSettings({ enabledProviderIds: ['uniswap'] })
    expect(
      (await new PublicStateStore(filePath).getState()).swapSettings
        .enabledProviderIds
    ).toEqual(['uniswap'])
  })

  it('enables the complete active provider set when migrating version 5', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        swapSettings: {
          version: 5,
          fromAssetOptionId: 'usdc-base',
          toAssetOptionId: 'usdc-solana',
          selectedProviderId: 'mayan-wormhole',
          enabledProviderIds: ['uniswap', 'mayan-wormhole'],
          providerSort: 'recommended',
          slippage: { mode: 'auto', basisPoints: 50 },
          providersExpanded: false,
          quoteDetailsExpanded: false
        }
      })
    )

    const settings = (await new PublicStateStore(filePath).getState()).swapSettings
    expect(settings.version).toBe(9)
    expect(settings.selectedProviderId).toBe('uniswap')
    expect(settings.enabledProviderIds).toEqual([
      ...DEFAULT_ENABLED_SWAP_PROVIDER_IDS
    ])
  })

  it('repairs version 6 provider defaults once and then preserves version 9 opt-outs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        swapSettings: {
          version: 6,
          fromAssetOptionId: 'usdc-base',
          toAssetOptionId: 'usdc-solana',
          selectedProviderId: 'circle-cctp',
          enabledProviderIds: ['uniswap', 'circle-cctp'],
          providerSort: 'recommended',
          slippage: { mode: 'auto', basisPoints: 50 },
          providersExpanded: false,
          quoteDetailsExpanded: false
        }
      })
    )

    const migrated = new PublicStateStore(filePath)
    expect((await migrated.getState()).swapSettings).toMatchObject({
      version: 9,
      selectedProviderId: 'uniswap',
      enabledProviderIds: [...DEFAULT_ENABLED_SWAP_PROVIDER_IDS]
    })
    await migrated.updateSwapSettings({ enabledProviderIds: ['uniswap'] })
    expect(
      (await new PublicStateStore(filePath).getState()).swapSettings
        .enabledProviderIds
    ).toEqual(['uniswap'])
  })

  it('enables MayaChain once for version 7 and preserves version 9 opt-outs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const legacy = {
      version: 1,
      swapSettings: {
        version: 7,
        fromAssetOptionId: 'eth-ethereum',
        toAssetOptionId: 'btc-bitcoin',
        selectedProviderId: 'thorchain',
        enabledProviderIds: ['uniswap', 'thorchain'],
        providerSort: 'recommended',
        slippage: { mode: 'auto', basisPoints: 50 },
        providersExpanded: false,
        quoteDetailsExpanded: false
      }
    }
    await writeFile(filePath, JSON.stringify(legacy))

    const migrated = new PublicStateStore(filePath)
    expect((await migrated.getState()).swapSettings).toMatchObject({
      version: 9,
      selectedProviderId: 'thorchain',
      enabledProviderIds: ['uniswap', 'thorchain', 'mayachain']
    })

    await migrated.updateSwapSettings({ enabledProviderIds: ['uniswap'] })
    expect(
      (await new PublicStateStore(filePath).getState()).swapSettings
        .enabledProviderIds
    ).toEqual(['uniswap'])
  })

  it('removes retired providers when migrating version 8 settings', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        swapSettings: {
          version: 8,
          fromAssetOptionId: 'btc-bitcoin',
          toAssetOptionId: 'sol-solana',
          selectedProviderId: 'chainflip',
          enabledProviderIds: [
            'uniswap',
            'curve',
            'aerodrome',
            'chainflip'
          ],
          providerSort: 'recommended',
          slippage: { mode: 'auto', basisPoints: 50 },
          providersExpanded: true,
          quoteDetailsExpanded: false
        }
      })
    )

    const settings = (await new PublicStateStore(filePath).getState())
      .swapSettings
    expect(settings).toMatchObject({
      version: 9,
      selectedProviderId: 'uniswap',
      enabledProviderIds: ['uniswap']
    })
    expect(settings.enabledProviderIds).not.toEqual(
      expect.arrayContaining(['curve', 'aerodrome', 'chainflip'])
    )
  })

  it('removes only legacy test-network state and preserves wallet and mainnet data', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const vaultPath = join(directory, 'vault.json')
    const vaultContents = '{"encryptedWallet":"must-remain-byte-for-byte"}'
    const store = new PublicStateStore(filePath)
    const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC), {
      createdAt: '2026-08-05T00:00:00.000Z'
    })
    const mainnetHistory: SwapHistoryItem = {
      id: '019fb847-c5f8-7a71-9b9a-13ab13164154',
      providerId: 'uniswap',
      networkId: 'ethereum',
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      amountIn: '1',
      amountOut: '0.999',
      txHash: `0x${'ab'.repeat(32)}`,
      status: 'confirmed',
      timestamp: '2026-08-05T00:01:00.000Z',
      explorerUrl: `https://etherscan.io/tx/0x${'ab'.repeat(32)}`
    }

    await store.setWalletProfile(profile)
    await store.mutateAssetCatalog(profile.id, (catalog) => ({
      ...catalog,
      customAssets: [
        {
          id: 'custom-fedcba987654321001234567',
          protocol: 'evm-erc20',
          networkId: 'ethereum',
          networkName: 'Ethereum',
          environment: 'mainnet',
          adapterAssetId:
            'evm:1:erc20:0x000000000000000000000000000000000000dEaD',
          name: 'Mainnet Token',
          symbol: 'MAIN',
          decimals: 18,
          accent: '#3366ff',
          createdAt: '2026-08-05T00:00:30.000Z',
          metadata: {
            contractAddress: '0x000000000000000000000000000000000000dEaD'
          }
        }
      ]
    }))
    await store.appendSwapHistory(mainnetHistory)
    await writeFile(vaultPath, vaultContents)

    const legacy = JSON.parse(await readFile(filePath, 'utf8')) as Record<
      string,
      unknown
    >
    const catalog = legacy.assetCatalog as Record<string, unknown>
    catalog.customAssets = [
      ...(catalog.customAssets as unknown[]),
      { networkId: 'stellar-testnet', environment: 'testnet' }
    ]
    legacy.evmTransactions = [{ networkId: 'sepolia' }]
    legacy.tronTransactions = [{ networkId: 'tron-nile' }]
    legacy.xrpTransactions = [{ networkId: 'xrp-testnet' }]
    legacy.swapHistory = [
      ...(legacy.swapHistory as unknown[]),
      { networkId: 'solana-devnet' }
    ]
    legacy.swapExecutions = [{ networkId: 'sepolia' }]
    legacy.crossChainOperations = [
      { sourceNetworkId: 'solana-devnet', destinationNetworkId: 'bsc' }
    ]
    legacy.swapSettings = {
      version: 2,
      fromAssetOptionId: 'usdt-sepolia',
      toAssetOptionId: 'usdc-sepolia',
      selectedProviderId: 'uniswap-v3',
      enabledProviderIds: ['uniswap-v3'],
      providerSort: 'duration',
      approvalMode: 'exact',
      slippage: { mode: 'custom', basisPoints: 75 },
      providersExpanded: true,
      quoteDetailsExpanded: true
    }
    await writeFile(filePath, JSON.stringify(legacy))

    const migrated = await new PublicStateStore(filePath).getState()
    expect(migrated.walletProfile).toEqual(profile)
    expect(migrated.assetCatalog.customAssets).toHaveLength(1)
    expect(migrated.assetCatalog.customAssets[0]).toMatchObject({
      networkId: 'ethereum',
      symbol: 'MAIN'
    })
    expect(migrated.swapHistory).toEqual([mainnetHistory])
    expect(migrated.evmTransactions).toEqual([])
    expect(migrated.tronTransactions).toEqual([])
    expect(migrated.xrpTransactions).toEqual([])
    expect(migrated.swapExecutions).toEqual([])
    expect(migrated.crossChainOperations).toEqual([])
    expect(migrated.swapSettings).toMatchObject({
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      selectedProviderId: 'uniswap',
      providerSort: 'duration',
      slippage: { mode: 'custom', basisPoints: 75 }
    })
    expect(await readFile(vaultPath, 'utf8')).toBe(vaultContents)
    expect(await readFile(filePath, 'utf8')).not.toMatch(
      /sepolia|testnet|devnet|stagenet|signet|tron-nile/u
    )
  })

  it('checkpoints signed swaps before broadcast and completes history atomically', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const id = '019fb847-c5f8-7a71-9b9a-13ab1316414f'
    const txHash = `0x${'ab'.repeat(32)}`
    const timestamp = '2026-07-31T00:00:00.000Z'
    const checkpoint: SwapExecutionCheckpoint = {
      version: 2,
      id,
      providerId: 'uniswap',
      networkId: 'ethereum',
      owner: '0x000000000000000000000000000000000000dEaD',
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      amountIn: '1.0',
      amountOutQuoted: '0.95',
      amountOutMinimum: '0.94',
      createdAt: timestamp,
      updatedAt: timestamp,
      prepared: {
        commitment: `0x${'01'.repeat(32)}`,
        deploymentId: 'ethereum-mainnet-checkpoint-test',
        inputToken: '0x2222222222222222222222222222222222222222',
        outputToken: '0x3333333333333333333333333333333333333333',
        approvalSpender: '0x4444444444444444444444444444444444444444',
        transactionTo: '0x5555555555555555555555555555555555555555',
        transactionData: '0x1234',
        transactionValue: '0',
        quoteBlock: 1,
        codeAttestation: {
          blockNumber: 1,
          commitment: `0x${'02'.repeat(32)}`
        },
        deadline: 2_000_000_000,
        expiresAt: '2033-05-18T03:33:20.000Z',
        mevEndpointMode: 'fullprivacy'
      },
      transactions: {}
    }
    await store.upsertSwapExecution(checkpoint)
    await store.updateSwapExecutionTransaction(id, 'swap', {
      txHash,
      rawTransaction: '0x02',
      status: 'signed'
    })

    const reloaded = new PublicStateStore(filePath)
    expect(await reloaded.getSwapExecutions()).toMatchObject([
      {
        id,
        prepared: {
          codeAttestation: {
            blockNumber: 1,
            commitment: `0x${'02'.repeat(32)}`
          }
        },
        transactions: {
          swap: { txHash, rawTransaction: '0x02', status: 'signed' }
        }
      }
    ])

    await reloaded.updateSwapExecutionTransaction(id, 'swap', {
      txHash,
      rawTransaction: '0x02',
      status: 'confirmed',
      blockNumber: 123
    })

    const history: SwapHistoryItem = {
      id,
      providerId: 'uniswap',
      networkId: 'ethereum',
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      amountIn: '1.0',
      amountOut: '0.95',
      txHash,
      status: 'confirmed',
      timestamp,
      explorerUrl: `https://etherscan.io/tx/${txHash}`
    }
    await reloaded.completeSwapExecution(id, history)
    const completed = await new PublicStateStore(filePath).getState()
    expect(completed.swapExecutions).toEqual([])
    expect(completed.swapHistory).toEqual([history])
  })

  it('persists bare hexadecimal UTXO transaction IDs in cross-chain swap history', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const store = new PublicStateStore(join(directory, 'state.json'))
    const destinationTxHash = 'EE4D2ABCEC7CF5001FB40E4F664F38E6788C5A50AB0CDBA7866DE90042C7BAD2'
    const history: SwapHistoryItem = {
      id: '019fbd96-f620-7ca5-9b14-bb313f576234',
      providerId: 'mayachain',
      networkId: 'ethereum',
      destinationNetworkId: 'zcash-mainnet',
      fromAssetOptionId: 'eth-ethereum',
      toAssetOptionId: 'zec-zcash',
      amountIn: '0.003',
      amountOut: '0.01077433',
      txHash: `0x${'11'.repeat(32)}`,
      destinationTxHash,
      status: 'confirmed',
      timestamp: '2026-08-08T14:01:06.670Z',
      explorerUrl: `https://etherscan.io/tx/0x${'11'.repeat(32)}`,
      destinationExplorerUrl: `https://mainnet.zcashexplorer.app/transactions/${destinationTxHash.toLowerCase()}`
    }

    await store.appendSwapHistory(history)

    await expect(store.getSwapHistory()).resolves.toEqual([history])
  })

  it('persists an Ethereum prepared-swap commitment and exact revoke checkpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const id = '019fb847-c5f8-7a71-9b9a-13ab13164150'
    const timestamp = '2026-08-02T00:00:00.000Z'
    const checkpoint: SwapExecutionCheckpoint = {
      version: 2,
      id,
      providerId: 'uniswap',
      networkId: 'ethereum',
      owner: '0x000000000000000000000000000000000000dEaD',
      fromAssetOptionId: 'usdt-ethereum',
      toAssetOptionId: 'usdc-ethereum',
      amountIn: '1.0',
      amountOutQuoted: '0.999',
      amountOutMinimum: '0.99',
      createdAt: timestamp,
      updatedAt: timestamp,
      prepared: {
        commitment: `0x${'11'.repeat(32)}`,
        deploymentId: 'ethereum-mainnet-test',
        inputToken: '0x2222222222222222222222222222222222222222',
        outputToken: '0x3333333333333333333333333333333333333333',
        approvalSpender: '0x4444444444444444444444444444444444444444',
        transactionTo: '0x5555555555555555555555555555555555555555',
        transactionData: '0x1234',
        transactionValue: '0',
        quoteBlock: 1,
        deadline: 2_000_000_000,
        expiresAt: '2033-05-18T03:33:20.000Z',
        mevEndpointMode: 'fullprivacy'
      },
      transactions: {}
    }
    await store.upsertSwapExecution(checkpoint)
    await store.updateSwapExecutionTransaction(id, 'revoke', {
      txHash: `0x${'22'.repeat(32)}`,
      rawTransaction: '0x02',
      status: 'signed'
    })

    expect(await new PublicStateStore(filePath).getSwapExecutions()).toMatchObject([
      {
        version: 2,
        id,
        prepared: {
          commitment: `0x${'11'.repeat(32)}`,
          mevEndpointMode: 'fullprivacy'
        },
        transactions: {
          revoke: {
            txHash: `0x${'22'.repeat(32)}`,
            rawTransaction: '0x02',
            status: 'signed'
          }
        }
      }
    ])
  })

  it('persists a network-scoped BSC PancakeSwap execution checkpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const id = '019fb847-c5f8-7a71-9b9a-13ab13164151'
    const timestamp = '2026-08-03T00:00:00.000Z'
    const checkpoint: SwapExecutionCheckpoint = {
      version: 2,
      id,
      providerId: 'pancakeswap',
      networkId: 'bsc',
      owner: '0x000000000000000000000000000000000000dEaD',
      fromAssetOptionId: 'usdt-bsc',
      toAssetOptionId: 'bnb-bsc',
      amountIn: '1.0',
      amountOutQuoted: '0.001',
      amountOutMinimum: '0.00099',
      createdAt: timestamp,
      updatedAt: timestamp,
      prepared: {
        commitment: `0x${'33'.repeat(32)}`,
        deploymentId: 'bsc-mainnet-pancakeswap-test',
        inputToken: '0x2222222222222222222222222222222222222222',
        outputToken: '0x3333333333333333333333333333333333333333',
        approvalSpender: '0x4444444444444444444444444444444444444444',
        transactionTo: '0x5555555555555555555555555555555555555555',
        transactionData: '0x1234',
        transactionValue: '0',
        quoteBlock: 1,
        deadline: 2_000_000_000,
        expiresAt: '2033-05-18T03:33:20.000Z',
        mevEndpointMode: 'fullprivacy'
      },
      transactions: {}
    }
    await store.upsertSwapExecution(checkpoint)
    expect(await new PublicStateStore(filePath).getSwapExecutions()).toEqual([
      checkpoint
    ])
  })

  it('persists a public-mempool checkpoint for another EVM network', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const timestamp = '2026-08-04T00:00:00.000Z'
    const checkpoint: SwapExecutionCheckpoint = {
      version: 2,
      id: '019fb847-c5f8-7a71-9b9a-13ab13164153',
      providerId: 'uniswap',
      networkId: 'base',
      owner: '0x000000000000000000000000000000000000dEaD',
      fromAssetOptionId: 'eth-base',
      toAssetOptionId: 'usdc-base',
      amountIn: '0.001',
      amountOutQuoted: '1.0',
      amountOutMinimum: '0.99',
      createdAt: timestamp,
      updatedAt: timestamp,
      prepared: {
        commitment: `0x${'44'.repeat(32)}`,
        deploymentId: 'base-uniswap-sdk-test',
        inputToken: '0x2222222222222222222222222222222222222222',
        outputToken: '0x3333333333333333333333333333333333333333',
        transactionTo: '0x5555555555555555555555555555555555555555',
        transactionData: '0x1234',
        transactionValue: '1000000000000000',
        quoteBlock: 1,
        deadline: 2_000_000_000,
        expiresAt: '2033-05-18T03:33:20.000Z',
        mevEndpointMode: 'public-mempool'
      },
      transactions: {}
    }

    await store.upsertSwapExecution(checkpoint)
    expect(await new PublicStateStore(filePath).getSwapExecutions()).toEqual([
      checkpoint
    ])
  })

  it('round-trips the exact Orca two-hop route and signed transaction checkpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const timestamp = '2026-08-05T04:00:00.000Z'
    const checkpoint: SwapExecutionCheckpoint = {
      version: 3,
      id: '019fb847-c5f8-7a71-9b9a-13ab13164154',
      providerId: 'orca',
      networkId: 'solana',
      owner: '11111111111111111111111111111111',
      fromAssetOptionId: 'usdt-solana',
      toAssetOptionId: 'usdc-solana',
      amountIn: '10',
      amountOutQuoted: '9.99',
      amountOutMinimum: '9.94',
      createdAt: timestamp,
      updatedAt: timestamp,
      prepared: {
        commitment: `0x${'55'.repeat(32)}`,
        deploymentId: 'orca-whirlpools-sdk-0.21.0-two-hop-test',
        inputMint: 'Es9vMFrzaCERmJfrF4H2FYDqoV7kuYwg3ygR4S3tq6tr',
        outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        poolAddresses: ['4'.repeat(44), '5'.repeat(44)],
        programIds: [
          'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
          'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
        ],
        aToBByHop: [true, false],
        intermediateMint: 'So11111111111111111111111111111111111111112',
        tickArrayAddressesByHop: [
          ['6'.repeat(44), '7'.repeat(44), '8'.repeat(44), '9'.repeat(44)],
          ['A'.repeat(44), 'B'.repeat(44), 'C'.repeat(44)]
        ],
        oracleAddresses: ['D'.repeat(44), 'E'.repeat(44)],
        poolVaultAddresses: [
          'F'.repeat(44),
          'G'.repeat(44),
          'H'.repeat(44),
          'J'.repeat(44)
        ],
        sqrtPriceLimits: ['4295048016', '79226673515401279992447579055'],
        associatedTokenAccountMints: [
          'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
        ],
        swapAmountIn: '9950000',
        arxFeeAmount: '50000',
        arxFeeBasisPoints: 50,
        arxFeeTreasuryAddress: '3'.repeat(44),
        arxFeeTreasuryRentTopUpLamports: '890880',
        arxFeeTreasuryTokenAccount: '2'.repeat(44),
        arxFeeCreatesTreasuryTokenAccount: true,
        temporaryWrappedSol: false,
        quoteSlot: 350_000_000,
        computeUnitEstimate: 650_000,
        blockhash: 'K'.repeat(44),
        lastValidBlockHeight: 350_000_150,
        expiresAt: '2033-05-18T03:33:20.000Z'
      },
      transactions: {
        swap: {
          txHash: 'L'.repeat(88),
          rawTransaction: 'AQ==',
          status: 'signed'
        }
      }
    }

    await store.upsertSwapExecution(checkpoint)

    expect(await new PublicStateStore(filePath).getSwapExecutions()).toEqual([
      checkpoint
    ])
  })

  it('persists a signed Wormhole operation and pending history across restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC), {
      createdAt: '2026-08-03T00:00:00.000Z'
    })
    await store.setWalletProfile(profile)

    const id = '019fb847-c5f8-7a71-9b9a-13ab13164152'
    const sourceTxHash = '2'.repeat(88)
    const timestamp = '2026-08-03T00:01:00.000Z'
    const operation: CrossChainSwapOperation = {
      version: 1,
      id,
      profileId: profile.id,
      providerId: 'wormhole',
      protocol: 'mayan-swift-v2',
      status: 'source-signed',
      sourceNetworkId: 'solana',
      destinationNetworkId: 'bsc',
      sourceAddress: profile.solanaAddress,
      destinationAddress: profile.evmAddress,
      fromAssetOptionId: 'usdt-solana',
      toAssetOptionId: 'usdt-bsc',
      amountIn: '1',
      amountInAtomic: '1000000',
      amountOutQuoted: '0.99',
      amountOutMinimum: '0.98',
      amountOutMinimumAtomic: '980000000000000000',
      refundMinimumAtomic: '984244',
      quoteId: `0x${'11'.repeat(16)}`,
      orderHash: `0x${'22'.repeat(32)}`,
      quoteDeadline: '2033-05-18T03:33:20.000Z',
      preparedCommitment: `0x${'33'.repeat(32)}`,
      sourceBlockhash: '3'.repeat(44),
      sourceLastValidBlockHeight: 1_234_567,
      sourceTxHash,
      sourceRawTransaction: 'AQ==',
      createdAt: timestamp,
      updatedAt: timestamp
    }
    const history: SwapHistoryItem = {
      id,
      providerId: 'wormhole',
      networkId: 'solana',
      destinationNetworkId: 'bsc',
      fromAssetOptionId: 'usdt-solana',
      toAssetOptionId: 'usdt-bsc',
      amountIn: '1',
      txHash: sourceTxHash,
      status: 'pending',
      timestamp,
      explorerUrl: `https://solscan.io/tx/${sourceTxHash}`
    }

    await store.upsertCrossChainOperation(operation)
    await store.appendSwapHistory(history)

    const reloaded = new PublicStateStore(filePath)
    expect(await reloaded.getCrossChainOperations(profile.id)).toEqual([
      operation
    ])
    expect((await reloaded.getSwapHistory())[0]).toEqual(history)
  })

  it('persists the generic signed-before-broadcast cross-chain journal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-public-state-'))
    const filePath = join(directory, 'state.json')
    const store = new PublicStateStore(filePath)
    const profile = derivePublicProfile(mnemonicToSeed(STANDARD_MNEMONIC), {
      createdAt: '2026-08-04T00:00:00.000Z'
    })
    await store.setWalletProfile(profile)

    const operation: CrossChainSwapOperation = {
      version: 2,
      id: '019fbcfb-049c-7b4e-853d-1851dcde01cb',
      profileId: profile.id,
      providerId: 'circle-cctp',
      protocol: 'circle-cctp-v2-standard',
      status: 'source-signed',
      sourceNetworkId: 'ethereum',
      destinationNetworkId: 'base',
      sourceAddress: profile.evmAddress,
      destinationAddress: profile.evmAddress,
      refundAddress: profile.evmAddress,
      fromAssetOptionId: 'usdc-ethereum',
      toAssetOptionId: 'usdc-base',
      amountIn: '10',
      amountInAtomic: '10000000',
      amountOutQuoted: '9.99',
      amountOutMinimum: '9.99',
      amountOutMinimumAtomic: '9990000',
      providerQuoteId: 'circle-signed-quote-1',
      quoteDeadline: '2033-05-18T03:33:20.000Z',
      preparedCommitment: `0x${'44'.repeat(32)}`,
      authorizationTransactions: [],
      sourceTransaction: {
        format: 'evm-raw-hex',
        txHash: `0x${'55'.repeat(32)}`,
        rawTransaction: '0x1234',
        nonce: 7
      },
      recovery: {
        kind: 'circle-attestation',
        primaryId: `0x${'55'.repeat(32)}`
      },
      createdAt: '2026-08-04T00:01:00.000Z',
      updatedAt: '2026-08-04T00:01:00.000Z'
    }

    await store.upsertCrossChainOperation(operation)
    expect(
      await new PublicStateStore(filePath).getCrossChainOperations(profile.id)
    ).toEqual([operation])
  })
})
