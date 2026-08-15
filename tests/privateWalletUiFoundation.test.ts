import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const root = process.cwd()
const source = (path: string): string =>
  readFileSync(join(root, path), 'utf8')

describe('shared 0zk Wallet presentation', () => {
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

  it('keeps Route and progress, back and Escape inside each private asset view', () => {
    const privateView = source(
      'src/renderer/src/components/PrivateTransferPage.tsx'
    )

    expect(privateView).toContain('Route and progress')
    expect(privateView).toContain('aria-label="Back to wallet"')
    expect(privateView).toContain("event.key === 'Escape'")
    expect(privateView).toContain('ETH Out unwraps to native ETH')
    expect(privateView).toContain('opened from {profileLabel(activeProfile)}')
    expect(privateView).not.toContain('Target wallet')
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
    expect(privateView).toContain('nextStatus?.initialized && nextStatus.networkReady')
    expect(privateView).toContain('void load().catch(() => undefined)')
    expect(privateView).not.toContain('void load(true).catch(() => undefined)')
    expect(privateView).not.toContain('window.arxAnonymous.refresh()')
    expect(privateView).toContain('const secondaryResults = Promise.allSettled([')
    expect(privateView.indexOf('setStatus(nextStatus)')).toBeLessThan(
      privateView.indexOf('const results = await secondaryResults')
    )
    expect(privateView).toContain("status.phase === 'ready'")
    expect(privateView).toContain('status.networkReady && status.balancesLoaded')
    expect(privateView).toContain("privateScanIncomplete ? 'Sync incomplete'")
    expect(privateView).toContain("'Private balance is still scanning'")
  })

  it('makes balance readiness independent from Waku while retaining the send gate', () => {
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

    expect(networkReady).toBeGreaterThan(-1)
    expect(balanceRefresh).toBeGreaterThan(networkReady)
    expect(broadcasterStart).toBeGreaterThan(balanceRefresh)
    expect(broadcasterGate).toBeGreaterThan(broadcasterStart)
    expect(worker).not.toContain('waitForRailgunBroadcasterStatus(')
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
