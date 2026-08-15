import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { WINDOWS_APP_USER_MODEL_ID } from '../src/main/applicationIdentity'

const nodeRequire = createRequire(import.meta.url)
const {
  DEFAULT_UPDATE_FEED_URL,
  requireUpdateFeedUrl,
  resolveUpdateFeedUrl
} = nodeRequire(
  '../scripts/update-feed-config.cjs'
) as {
  readonly DEFAULT_UPDATE_FEED_URL: string
  readonly requireUpdateFeedUrl: (value: unknown) => string
  readonly resolveUpdateFeedUrl: (value: unknown) => string
}

describe('ARX update feed build configuration', () => {
  it('uses one Windows identity for Electron and every Velopack shortcut', () => {
    const packageDocument = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8')
    ) as { readonly build: { readonly appId: string } }
    const mainSource = readFileSync(
      join(process.cwd(), 'src', 'main', 'index.ts'),
      'utf8'
    )
    const packageScript = readFileSync(
      join(process.cwd(), 'scripts', 'package-win-setup-hidden.ps1'),
      'utf8'
    )
    const artifactVerifier = readFileSync(
      join(process.cwd(), 'scripts', 'verify-update-artifacts.mjs'),
      'utf8'
    )

    expect(WINDOWS_APP_USER_MODEL_ID).toBe('app.arx.wallet')
    expect(packageDocument.build.appId).toBe(WINDOWS_APP_USER_MODEL_ID)
    expect(mainSource).toContain(
      'app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)'
    )
    expect(packageScript).toContain(
      `$windowsAppUserModelId = '${WINDOWS_APP_USER_MODEL_ID}'`
    )
    expect(packageScript).toMatch(
      /'--packId',\s+\$windowsAppUserModelId,\s+'--aumid',\s+\$windowsAppUserModelId,/u
    )
    expect(artifactVerifier).toContain(
      `['shortcutAumid', '${WINDOWS_APP_USER_MODEL_ID}']`
    )
  })

  it('accepts and normalizes an HTTPS folder', () => {
    expect(
      requireUpdateFeedUrl(' https://updates.example.com/windows/ ')
    ).toBe('https://updates.example.com/windows')
  })

  it('defaults public setup packages to the GitHub Releases asset feed', () => {
    expect(DEFAULT_UPDATE_FEED_URL).toBe(
      'https://github.com/SeverianRoth/ARX/releases/latest/download'
    )
    expect(resolveUpdateFeedUrl(undefined)).toBe(DEFAULT_UPDATE_FEED_URL)
    expect(resolveUpdateFeedUrl('   ')).toBe(DEFAULT_UPDATE_FEED_URL)
  })

  it.each([
    ['http://127.0.0.1:3000/', 'http://127.0.0.1:3000'],
    ['http://localhost:3000/windows/', 'http://localhost:3000/windows'],
    ['http://[::1]:3000/', 'http://[::1]:3000']
  ])('accepts a loopback-only HTTP development feed: %s', (value, expected) => {
    expect(requireUpdateFeedUrl(value)).toBe(expected)
  })

  it.each([
    undefined,
    '',
    'http://updates.example.com/windows',
    'http://localhost.example.com:3000/windows',
    'ftp://127.0.0.1:3000/windows',
    'https://user:secret@updates.example.com/windows',
    'https://updates.example.com/windows?channel=latest',
    'https://updates.example.com/windows#latest'
  ])('rejects an unsafe or unstable feed value: %s', (value) => {
    expect(() => requireUpdateFeedUrl(value)).toThrow()
  })

  it('stages only an unpacked Electron directory for Velopack', () => {
    const previous = process.env.ARX_UPDATE_FEED_URL
    delete process.env.ARX_UPDATE_FEED_URL
    try {
      const config = nodeRequire('../electron-builder.setup.config.cjs') as {
        readonly win: { readonly target: readonly string[] }
        readonly publish: readonly Readonly<Record<string, unknown>>[]
        readonly extraResources: readonly Readonly<Record<string, unknown>>[]
      }
      expect(config.win.target).toEqual(['dir'])
      expect(config.publish).toEqual([
        {
          provider: 'generic',
          url: DEFAULT_UPDATE_FEED_URL
        }
      ])
      expect(config.extraResources).toContainEqual({
        from: 'resources/licenses/Velopack-MIT.txt',
        to: 'licenses/VELOPACK_MIT.txt'
      })
    } finally {
      if (previous === undefined) {
        delete process.env.ARX_UPDATE_FEED_URL
      } else {
        process.env.ARX_UPDATE_FEED_URL = previous
      }
    }
  })

  it('uses a directory-selecting initial bootstrap without owning updates', () => {
    const source = readFileSync(
      join(
        process.cwd(),
        'scripts/windows-installer/arx-velopack-bootstrap.nsi'
      ),
      'utf8'
    )

    expect(source).toContain('!insertmacro MUI_PAGE_DIRECTORY')
    expect(source).toContain('Choose a new or empty folder')
    expect(source).toContain('--silent --installto')
    expect(source).toContain('RequestExecutionLevel user')
    expect(source).not.toContain('WriteUninstaller')
    expect(source).not.toContain('RMDir')
    expect(source).not.toContain('Delete "$INSTDIR')
  })

  it('pins the official updater and packager and closes ARX before cleanup', () => {
    const packageScript = readFileSync(
      join(process.cwd(), 'scripts/package-win-setup-hidden.ps1'),
      'utf8'
    )
    const packageDocument = nodeRequire('../package.json') as {
      readonly dependencies: Readonly<Record<string, string>>
    }

    expect(packageDocument.dependencies.velopack).toBe('1.2.0')
    expect(packageScript).toContain("$velopackVersion = '1.2.0'")
    expect(packageScript).toContain(
      "$velopackPackageSha256 = '3e458a676be46d1122e522312db18411f36ea8c70e586f81a676695d43f89dbc'"
    )
    expect(packageScript).toContain("$releaseDirectory = Join-Path $projectDirectory 'dist-update\\win'")
    expect(packageScript.indexOf('$runningArx = Get-RunningArxProcesses')).toBeLessThan(
      packageScript.indexOf("-Name 'setup-clean-dist'")
    )
    expect(packageScript).not.toContain("'nsis',")
    expect(packageScript.indexOf("-Name 'setup-write-update-config'")).toBeLessThan(
      packageScript.indexOf("-Name 'setup-velopack-pack'")
    )
    expect(packageScript.indexOf("-Name 'setup-packaged-startup-smoke'")).toBeLessThan(
      packageScript.indexOf("-Name 'setup-velopack-pack'")
    )
    expect(packageScript).toContain('Unable to load preload script')
    expect(packageScript).toContain('ERR_FILE_NOT_FOUND')
    expect(packageScript).toContain('effectively black renderer')
  })

  it('runs Velopack before Electron but disables untrusted cold-launch apply', () => {
    const bootstrap = readFileSync(
      join(process.cwd(), 'src/main/bootstrap.ts'),
      'utf8'
    )
    const service = readFileSync(
      join(process.cwd(), 'src/main/update/appUpdateService.ts'),
      'utf8'
    )
    const updater = readFileSync(
      join(process.cwd(), 'src/main/update/velopackAppUpdater.ts'),
      'utf8'
    )

    expect(bootstrap.indexOf('VelopackApp.build()')).toBeLessThan(
      bootstrap.indexOf("import('./index')")
    )
    expect(bootstrap).toContain('.setAutoApplyOnStartup(false)')
    expect(bootstrap).not.toContain('.setAutoApplyOnStartup(true)')
    expect(updater).toContain('isOfficialUpdateFeedUrl(feedUrl)')
    expect(service).not.toContain('autoInstallOnAppQuit')
    expect(service).not.toContain('autoDownload')
  })
})
