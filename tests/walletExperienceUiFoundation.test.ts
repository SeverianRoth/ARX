import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const source = (path: string): string =>
  readFileSync(join(process.cwd(), path), 'utf8')

describe('first-run wallet experience', () => {
  it('offers Simple first with an explicit optional-wallet explanation', () => {
    const setup = source(
      'src/renderer/src/components/WalletExperienceSetup.tsx'
    )

    expect(setup.indexOf('<strong>Simple</strong>')).toBeLessThan(
      setup.indexOf('<strong>Privacy focused</strong>')
    )
    expect(setup).toContain('What does Simple include?')
    expect(setup).toContain('Anonymous and 0zk')
    expect(setup).toContain('later in Settings')
    expect(setup).toContain('Bitcoin, Ethereum,')
    expect(setup).toContain('Tether, USD Coin, Solana, and BNB')
  })

  it('describes the complete Privacy focused asset and identity additions', () => {
    const setup = source(
      'src/renderer/src/components/WalletExperienceSetup.tsx'
    )

    expect(setup).toContain('0zk USDT, 0zk ETH, DAI, Monero')
    expect(setup).toContain('shielded and unshielded Zcash')
    expect(setup).toContain('Connection')
    expect(setup).toContain('privacy setup comes next')
    expect(setup).toContain('without replacing its 0zk identity')
  })

  it('skips proxy onboarding for Simple and gates it behind the experience choice', () => {
    const app = source('src/renderer/src/App.tsx')

    expect(app).toContain("} else if (!proxyStatus?.ready)")
    expect(app).toContain("useSystemNetwork('direct')")
    expect(app).toContain("mode === 'privacy'")
    expect(app).toContain('window.arxProxy.requireSelection()')
    expect(app).toContain("profileState?.experienceMode !== 'simple'")
    expect(app).toContain('!profileSwitching &&')
    expect(app.indexOf('dispatch(applyAssetCatalog(catalog))')).toBeLessThan(
      app.indexOf('setProfileState(next)', app.indexOf('configureWalletExperience'))
    )
    expect(app).toContain("profileState?.experienceMode === null")
    expect(app).toContain("profileState.experienceMode !== null")
    expect(app).toContain(
      "profileState.experienceMode === 'privacy' && !proxyStatus.ready"
    )
    expect(app.indexOf('<WalletExperienceSetup')).toBeLessThan(
      app.indexOf('<ProxySetup')
    )
  })

  it('exposes optional Anonymous plus 0zk creation in Settings', () => {
    const app = source('src/renderer/src/App.tsx')
    const main = source('src/main/index.ts')
    const navigation = source(
      'src/renderer/src/components/TopNavigation.tsx'
    )

    expect(navigation).toContain('Create Anonymous and 0zk wallets')
    expect(navigation).toContain('onCreateAnonymousWallet')
    expect(navigation).toContain("'anonymous',")
    expect(navigation).toContain("'Hide' : 'Show'} Anonymous wallet")
    expect(app).toContain('window.arxProxy.requireSelection()')
    expect(app).toContain('window.arxWallet.completePrivacyUpgrade()')
    expect(app.indexOf('window.arxProxy.requireSelection()')).toBeLessThan(
      app.indexOf(
        'window.arxWallet.createAnonymousWallet()',
        app.indexOf('const createAnonymousWallet')
      )
    )
    expect(app).toContain("current.experienceMode === 'privacy'")
    expect(app).toContain('profiles.privacyUpgradePending')
    expect(app).toContain("profiles.experienceMode === 'simple' && !proxy.ready")
    expect(main).toContain(
      '(await profiles.getProfileState()).privacyUpgradePending'
    )
    expect(
      main.indexOf('await localProxyService.requireSelection()')
    ).toBeLessThan(main.indexOf('await localWalletConnectService.initialize()'))
  })

  it('keeps hidden packaged capture probes for both experience paths', () => {
    const main = source('src/main/index.ts')

    expect(main).toContain("captureTab === 'experience-simple'")
    expect(main).toContain("captureTab === 'experience-privacy'")
    expect(main).toContain("captureTab === 'experience-simple-info'")
    expect(main).toContain("captureTab === 'experience-privacy-info'")
    expect(main).toContain("document.querySelector('[role=\"dialog\"] h1')")
  })
})
