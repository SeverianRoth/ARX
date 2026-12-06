import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { WalletSecurity } from '../src/renderer/src/components/WalletSecurity'
import { WalletUnlock } from '../src/renderer/src/components/WalletUnlock'
import type { WalletRuntimeStatus } from '../src/shared/wallet'

const root = process.cwd()
const source = (path: string): string =>
  readFileSync(join(root, path), 'utf8')

describe('shared 0zk Wallet presentation', () => {
  it('renders password recovery from the lock screen and requests both backups only for Anonymous', () => {
    const status: WalletRuntimeStatus = {
      hasProfile: true, unlocked: false, storageMode: 'password',
      passwordEnabled: true, requiresRecoveryMigration: false
    }
    const onReady = () => undefined
    const unlock = renderToStaticMarkup(createElement(WalletUnlock, { status, onReady, onRecoverPassword: onReady }))
    expect(unlock).toContain('Forgot password?')
    const recovery = (anonymous: boolean) => renderToStaticMarkup(createElement(WalletSecurity, {
      action: 'change-password', anonymous, status, onStatus: onReady, onClose: onReady
    }))
    expect(recovery(true)).toContain('Anonymous public recovery phrase')
    expect(recovery(true)).toContain('0zk recovery phrase')
    expect(recovery(false)).not.toContain('0zk recovery phrase')
  })

  it('keeps privacy inside Wallet and removes the top-level Private Transfer tab', () => {
    const app = source('src/renderer/src/App.tsx')
    const navigation = source('src/renderer/src/components/TopNavigation.tsx')

    expect(navigation).toContain("export type PrimaryTab = 'wallet' | 'swap'")
    expect(navigation).not.toContain('Private Transfer')
    expect(app).toContain('<PrivateAssetView')
    expect(app).toContain("activeTab === 'wallet'")
    expect(app).toContain('setSelectedPrivateAsset(null)')
  })

  it('shows separate 0zk USDT and 0zk ETH assets while Anonymous is visible', () => {
    const sidebar = source('src/renderer/src/components/AssetSidebar.tsx')

    expect(sidebar).toContain('data-wallet-asset-id="0zk-usdt"')
    expect(sidebar).toContain('data-wallet-asset-id="0zk-weth"')
    expect(sidebar).toContain('<AssetName>0zk USDT</AssetName>')
    expect(sidebar).toContain('<AssetName>0zk ETH</AssetName>')
    expect(sidebar).not.toContain("activeProfile === 'anonymous'")
    expect(sidebar).toContain('anonymousBalanceChecksEnabled &&')
  })

  it('keeps asset-management mode open after either 0zk visibility toggle', () => {
    const sidebar = source('src/renderer/src/components/AssetSidebar.tsx')

    expect(sidebar).toContain("selectedPrivateAsset === '0zk-usdt'")
    expect(sidebar).toContain("selectedPrivateAsset === '0zk-weth'")
    expect(sidebar.match(/setManagingAssets\(false\)/gu)).toHaveLength(2)
  })

  it('separates Anonymous public-wallet rotation and backups from the permanent 0zk seed', () => {
    const navigation = source('src/renderer/src/components/TopNavigation.tsx')
    const security = source('src/renderer/src/components/WalletSecurity.tsx')

    expect(navigation).toContain('Create new Anonymous public wallet')
    expect(navigation).toContain('Back up Anonymous public seed')
    expect(navigation).toContain('Back up 0zk seed')
    expect(security).toContain("backupAnonymousSeed('public'")
    expect(security).toContain("backupAnonymousSeed('0zk'")
    expect(security).toContain('createNewAnonymousPublicWallet(')
    expect(security).toContain('0zk identity')
    expect(security).toContain('shielded balances stay unchanged')
    expect(security).toContain('ARX does not move funds')
  })

  it('keeps optional Agent and Anonymous profile visibility in Settings', () => {
    const app = source('src/renderer/src/App.tsx')
    const main = source('src/main/index.ts')
    const navigation = source('src/renderer/src/components/TopNavigation.tsx')
    const walletDetail = source('src/renderer/src/components/WalletDetail.tsx')

    expect(navigation).toContain('Create Agent wallet')
    expect(navigation).toContain('Create Anonymous and 0zk wallets')
    expect(navigation).toContain("'Hide' : 'Show'} Agent wallet")
    expect(navigation).toContain("'Hide' : 'Show'} Anonymous wallet")
    expect(navigation).toContain('profileSwitcherOptions.length > 0')
    expect(app).toContain('setSecondaryProfileVisibility')
    expect(app).toContain('anonymousBalanceChecksEnabled={anonymousBalanceChecksEnabled}')
    expect(main).toContain('profiles.registerProfileVisibilityListener')
    expect(main).toContain("profile === 'anonymous' && !visible")
    expect(main).toContain('railgunService.stop()')
    expect(walletDetail).toContain('agentProfileVisible')
  })

  it('keeps Route and progress plus Escape without a redundant Back button', () => {
    const privateView = source(
      'src/renderer/src/components/PrivateTransferPage.tsx'
    )

    expect(privateView).toContain('Route and progress')
    expect(privateView).not.toContain('aria-label="Back to wallet"')
    expect(privateView).not.toContain('const BackButton = styled.button')
    expect(privateView).toContain("event.key === 'Escape'")
    expect(privateView).toContain('Shield out unwraps to native ETH')
    expect(privateView).toContain('opened from {profileLabel(activeProfile)}')
    expect(privateView).not.toContain('Target wallet')
  })

  it('shows only Shield in, Shield out, and Private send in that order', () => {
    const privateView = source(
      'src/renderer/src/components/PrivateTransferPage.tsx'
    )
    const actionsStart = privateView.indexOf('<Actions aria-label=')
    const actionsEnd = privateView.indexOf('</Actions>', actionsStart)
    const actions = privateView.slice(actionsStart, actionsEnd)

    expect(actionsStart).toBeGreaterThan(-1)
    expect(actionsEnd).toBeGreaterThan(actionsStart)
    expect(actions).toContain('<ArrowDownToLine size={17} /> Shield in')
    expect(actions).toContain('<ArrowUpFromLine size={17} /> Shield out')
    expect(actions).toContain('<Send size={16} /> Private send')
    expect(actions.indexOf('Shield in')).toBeLessThan(actions.indexOf('Shield out'))
    expect(actions.indexOf('Shield out')).toBeLessThan(actions.indexOf('Private send'))
    expect(actions).not.toContain("chooseAction('swap')")
    expect(privateView).toContain(
      'grid-template-columns: repeat(3, minmax(0, 1fr));'
    )
    expect(privateView).toContain('aria-label="Shield out receive asset"')
    expect(privateView).toContain('Receive {receiveAsset.toUpperCase()}')
    expect(privateView).toContain("kind: 'usdt-to-native-eth'")
    expect(privateView).toContain('amount')
    expect(privateView).toContain('Total ${symbol} to spend')
    expect(privateView).toContain('active public wallet')
  })

  it('keeps near-max 0zk ETH shield-out fees inside the entered WETH total', () => {
    const privateView = source(
      'src/renderer/src/components/PrivateTransferPage.tsx'
    )
    const coordinator = source(
      'src/main/privacy/anonymousPrivateOperationCoordinator.ts'
    )
    const worker = source('src/main/privacy/railgunWorker.ts')
    const previewStart = coordinator.indexOf('  async previewUnshield(')
    const previewEnd = coordinator.indexOf('  async authorize(', previewStart)
    const previewUnshield = coordinator.slice(previewStart, previewEnd)

    expect(privateView).toContain(
      'both paid in 0zk ETH'
    )
    expect(privateView).toContain("privatePreview.broadcasterFeeAsset === 'weth'")
    expect(coordinator).toContain('feeAsset !== inputFeeAsset')
    expect(coordinator).toContain('fallback broadcaster fee')
    expect(previewStart).toBeGreaterThan(-1)
    expect(previewEnd).toBeGreaterThan(previewStart)
    expect(previewUnshield).not.toContain(
      'Anonymous spendable 0zk USDT cannot pay the broadcaster'
    )
    expect(worker).toContain('feeTokenAddress')
    expect(worker).toContain('fallbackFeeTokenAddress')
    expect(worker).toContain('supportedBroadcasterFeeTokenAddress')
    expect(worker).toContain(
      '? RAILGUN_ETHEREUM_WETH_ADDRESS'
    )
    expect(worker).toContain('broadcasterFeeTokenAddress')
    expect(worker).toContain('request.reviewedBroadcaster')
    expect(coordinator).toContain(
      'broadcasterFee <= broadcasterFeeReserve'
    )
  })

  it('retains and marks the private conversion backend for recovery', () => {
    const privateView = source(
      'src/renderer/src/components/PrivateTransferPage.tsx'
    )
    const privateSwap = source('src/main/privacy/railgunPrivateSwap.ts')

    expect(privateView).toContain("type AssetAction = 'shield' | 'send' | 'swap' | 'out'")
    expect(privateView).toContain('window.arxAnonymous.previewPrivateSwap')
    expect(privateSwap).toContain(
      'UI-HIDDEN PRIVATE CONVERSION BACKEND -- RETAIN FOR RECOVERY AND RE-ENABLEMENT.'
    )
    expect(privateSwap).toContain("add the `chooseAction('swap')` button back")
  })

  it('shows live public/private availability and a shield Max control', () => {
    const privateView = source(
      'src/renderer/src/components/PrivateTransferPage.tsx'
    )

    expect(privateView).toContain('data-private-public-balances="ethereum"')
    expect(privateView).toContain("item.id === 'usdt'")
    expect(privateView).toContain("item.id === 'eth'")
    expect(privateView).toContain(
      'Available ${formatAtomicAmount(privateSpendableAtomic'
    )
    expect(privateView).toContain('<MaxButton')
    expect(privateView).toContain('ETH_SHIELD_FEE_RESERVE')
    expect(privateView).toContain(
      "((action === 'swap' || action === 'out') &&"
    )
  })

  it('deduplicates Activity, keeps routes shielding-only, and never masks a failed balance as zero', () => {
    const privateView = source(
      'src/renderer/src/components/PrivateTransferPage.tsx'
    )
    const sidebar = source('src/renderer/src/components/AssetSidebar.tsx')

    expect(privateView).toContain('.sort(newestHistoryFirst)')
    expect(privateView).toContain('.sort(newestUpdatedFirst)')
    expect(privateView).toContain('<SectionTitle>Activity</SectionTitle>')
    expect(privateView).toContain('<SectionTitle>Shielding operations</SectionTitle>')
    expect(privateView).toContain('privateTransferPoiAvailabilityLabel')
    expect(privateView).toContain('settledPrivateHistoryTxids')
    expect(privateView).not.toContain('Recent private actions')
    expect(privateView).not.toContain('Newest {symbol} history')
    expect(privateView).not.toContain('Recent route results')
    expect(privateView).not.toContain('Active operations')
    expect(privateView).not.toContain("type: 'private' as const")
    expect(sidebar).toContain('(managingAssets || privateAssetVisible)')
    expect(sidebar).toContain('(managingAssets || privateWethVisible)')
    expect(sidebar).not.toContain('privateAssetVisible || privateHasBalance')
    expect(sidebar).not.toContain('privateWethVisible || privateWethHasBalance')
    expect(sidebar).toContain('Private balance unavailable')
    expect(sidebar).toContain('window.arxAnonymous.getStatus()')
    expect(sidebar).toContain('statusReadInFlight')
    expect(sidebar).toContain('if (!anonymousBalanceChecksEnabled)')
    expect(sidebar).not.toContain('window.arxAnonymous.refresh()')
    expect(sidebar).toContain('Scanning private balance…')
    expect(sidebar).toContain('privateStatus.networkReady')
    expect(sidebar).toContain('privateStatus.balancesLoaded')
    expect(sidebar).toContain('!privateBalanceResolved')
    expect(sidebar).not.toContain('setPrivateStatus(null)')
    expect(privateView).toContain('loadInFlight.current')
    expect(privateView).toContain('privateHistoryCanLoad(nextStatus)')
    expect(privateView).not.toContain(
      'nextStatus?.initialized && nextStatus.networkReady'
    )
    expect(privateView).toContain('void load().catch(() => undefined)')
    expect(privateView).not.toContain('void load(true).catch(() => undefined)')
    expect(privateView).not.toContain('window.arxAnonymous.refresh()')
    expect(privateView).toContain('const secondaryResults = Promise.allSettled([')
    expect(privateView.indexOf('setStatus(nextStatus)')).toBeLessThan(
      privateView.indexOf('const results = await secondaryResults')
    )
    expect(privateView).toContain("status.phase === 'ready'")
    expect(privateView).toContain('status.networkReady && status.balancesLoaded')
    expect(privateView).toContain('privateScanLabel(status)')
    expect(privateView).toContain("'Private balance is still scanning'")
  })

  it('warms Waku independently of balance sync and retains the send gate', () => {
    const worker = source('src/main/privacy/railgunWorker.ts')
    const networkReady = worker.indexOf('networkReady: true')
    const balanceRefresh = worker.indexOf('await refreshBalances()', networkReady)
    const broadcasterStart = worker.indexOf(
      'startBroadcaster(localContext)',
      networkReady
    )
    const broadcasterGate = worker.indexOf(
      "throw new Error('RAILGUN broadcaster is not connected')"
    )
    const operationWait = worker.indexOf(
      'await waitForRailgunBroadcasterStatus(',
      broadcasterStart
    )

    expect(networkReady).toBeGreaterThan(-1)
    expect(broadcasterStart).toBeGreaterThan(networkReady)
    expect(balanceRefresh).toBeGreaterThan(broadcasterStart)
    expect(operationWait).toBeGreaterThan(broadcasterStart)
    expect(broadcasterGate).toBeGreaterThan(broadcasterStart)
    expect(worker.slice(broadcasterStart, balanceRefresh)).not.toContain(
      'waitForRailgunBroadcasterStatus('
    )
    expect(worker).toContain('active.broadcasterLifecycle.recoverNow()')
    expect(worker).toContain("finalStatus === 'Unavailable'")
    expect(worker).toContain(
      "finalStatus === connectedStatus || finalStatus === 'AllUnavailable'"
    )
    expect(worker).toContain('waitForRailgunBroadcasterSelection(')
    expect(worker.match(/await currentBroadcaster\(/gu)).toHaveLength(2)
    expect(worker.match(/await resolveBroadcasterAndEstimate\(/gu)).toHaveLength(2)
  })

  it('retries an official incomplete RAILGUN scan without renderer intervention', () => {
    const worker = source('src/main/privacy/railgunWorker.ts')
    const recovery = source('src/main/privacy/railgunScanRecovery.ts')

    expect(worker).toContain('scanRecovery.noteIncomplete()')
    expect(worker).toContain("status.scan.utxoStatus === 'Incomplete'")
    expect(worker).toContain("status.scan.txidStatus === 'Incomplete'")
    expect(worker).toContain('await refreshBalances()')
    expect(recovery).toContain('RAILGUN_SCAN_RETRY_DELAYS_MS')
    expect(recovery).toContain('1_000')
    expect(recovery).toContain('60_000')
  })

  it('fails Windows packaging unless the exact RAILGUN capsule passes integrity', () => {
    const generator = source('scripts/generate-railgun-runtime-integrity.mjs')
    const verifier = source('scripts/verify-packaged-private-wallet.mjs')
    const setup = source('scripts/package-win-setup-hidden.ps1')
    const portable = source('scripts/package-win-portable-hidden.ps1')

    expect(generator).toContain('PACKAGING_STRIPPED_METADATA_BASENAMES')
    expect(generator).toContain("'.DS_Store'")
    expect(generator).toContain("'.gitkeep'")
    expect(verifier).toContain('verifyRuntimeIntegrity(mainBundle)')
    expect(verifier).toContain('Packaged RAILGUN runtime hash mismatch')
    expect(setup).toContain('setup-railgun-integrity')
    expect(setup).toContain('setup-verify-private-wallet')
    expect(portable).toContain('portable-railgun-integrity')
    expect(portable).toContain('portable-verify-private-wallet')
  })
})
