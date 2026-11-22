import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

describe('Windows portable packaging foundation', () => {
  it('avoids duplicate extraction and reuses one self-healing runtime directory', () => {
    const packageJson = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8')
    ) as {
      readonly scripts: Record<string, string>
      readonly build: {
        readonly portable: {
          readonly unpackDirName: string
          readonly useZip: boolean
        }
      }
    }
    expect(packageJson.build.portable).toEqual(
      expect.objectContaining({
        unpackDirName: 'ARXPortableRuntime',
        useZip: true
      })
    )
    expect(packageJson.scripts['package:win:portable']).toBe(
      'node scripts/package-win-portable.mjs'
    )
    const packagingSource = readFileSync(
      join(process.cwd(), 'scripts', 'package-win-portable-hidden.ps1'),
      'utf8'
    )
    const setupPackagingSource = readFileSync(
      join(process.cwd(), 'scripts', 'package-win-setup-hidden.ps1'),
      'utf8'
    )
    const cleanupSource = readFileSync(
      join(process.cwd(), 'scripts', 'clean-rebuildable-artifacts.mjs'),
      'utf8'
    )
    expect(packagingSource).toContain('Verified ARX is closed before portable build.')
    expect(packagingSource).toContain('catch [InvalidOperationException]')
    expect(packagingSource).toContain("'portable-prepare-proxy'")
    expect(packagingSource).toContain("'portable-typecheck'")
    expect(packagingSource).toContain("'portable-electron-builder'")
    expect(packagingSource).toContain("'ARX First Run Portable * Data'")
    expect(packagingSource).toContain("'.local\\portable-archive'")
    expect(packagingSource).toContain(
      'Preserved existing isolated first-run data'
    )
    expect(
      packagingSource.indexOf('Verified ARX is closed before portable build.')
    ).toBeLessThan(
      packagingSource.indexOf("'ARX First Run Portable * Data'")
    )
    expect(setupPackagingSource).toContain("'ARX First Run Portable * Data'")
    expect(setupPackagingSource).toContain("'.local\\portable-archive'")
    expect(setupPackagingSource).toContain(
      'Preserved existing isolated first-run data'
    )
    expect(
      setupPackagingSource.indexOf("'ARX First Run Portable * Data'")
    ).toBeLessThan(setupPackagingSource.indexOf("'setup-clean-dist'"))
    expect(cleanupSource).toContain(
      'Refusing to remove dist while isolated first-run data exists'
    )
  })

  it('sets the official portable launcher environment before Electron starts', () => {
    const template = readFileSync(
      join(
        process.cwd(),
        'node_modules',
        'app-builder-lib',
        'templates',
        'nsis',
        'portable.nsi'
      ),
      'utf8'
    )
    const mainSource = readFileSync(
      join(process.cwd(), 'src', 'main', 'index.ts'),
      'utf8'
    )
    expect(template).toContain('PORTABLE_EXECUTABLE_FILE')
    expect(mainSource.indexOf('resolveARXRuntimeDataPaths')).toBeLessThan(
      mainSource.indexOf('app.whenReady()')
    )
    expect(mainSource).toContain("app.setPath('userData', runtimeDataPaths.userData)")
  })

  it('patches bounded startup and shutdown cleanup into the pinned NSIS template', () => {
    const patchSource = readFileSync(
      join(process.cwd(), 'scripts', 'patch-electron-builder-no-powershell.mjs'),
      'utf8'
    )
    expect(patchSource).toContain('arxPrepareRuntime:')
    expect(patchSource).toContain('arxCleanupRuntime:')
    expect(patchSource).toContain('IntCmp $R1 60')
    expect(patchSource).toContain(
      'electron-builder portable template changed; refusing an unverified cleanup patch'
    )
  })

  it('copies the isolated RAILGUN runtime to a short Windows-safe resource path', () => {
    const packageJson = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8')
    ) as {
      readonly build: {
        readonly afterPack: string
        readonly extraResources: readonly unknown[]
      }
    }

    expect(packageJson.build.afterPack).toBe(
      'scripts/shorten-packaged-railgun-runtime.mjs'
    )
    expect(packageJson.build.extraResources).toContainEqual({
      from: 'resources',
      to: '.',
      filter: [
        'railgun-runtime/package.json',
        'railgun-runtime/package-lock.json',
        'railgun-runtime/.npmrc',
        'railgun-runtime/vendor/**/*',
        'railgun-runtime/integrity.json',
        'railgun-runtime/node_modules/**/*'
      ]
    })
    const relocation = readFileSync(
      join(process.cwd(), 'scripts', 'shorten-packaged-railgun-runtime.mjs'),
      'utf8'
    )
    expect(relocation).toContain("join(resourcesDirectory, 'r')")
    expect(relocation).toContain("'@railgun-community', 'cookbook'")
    expect(relocation).toContain("'@railgun-community', 'wallet'")
    expect(relocation).toContain("new Set(['EBUSY', 'EPERM'])")
    expect(relocation).toContain('WINDOWS_RENAME_ATTEMPTS = 24')
  })
})
