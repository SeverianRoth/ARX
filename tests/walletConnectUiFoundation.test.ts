import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

describe('WalletConnect Settings-only UI boundary', () => {
  it('places the only navigation entry under Settings and nowhere in wallet surfaces', async () => {
    const topNavigation = await readFile(
      join(ROOT, 'src/renderer/src/components/TopNavigation.tsx'),
      'utf8'
    )
    expect(topNavigation).toContain('<SettingsSection>Connections</SettingsSection>')
    expect(topNavigation).toContain('<span>WalletConnect</span>')
    expect(topNavigation.match(/<span>WalletConnect<\/span>/gu)).toHaveLength(1)

    const forbiddenSurfaces = await Promise.all(
      [
        'AssetSidebar.tsx',
        'WalletDetail.tsx',
        'PrivateTransferPage.tsx',
        'SwapPage.tsx'
      ].map((file) =>
        readFile(join(ROOT, 'src/renderer/src/components', file), 'utf8')
      )
    )
    for (const source of forbiddenSurfaces) expect(source).not.toContain('WalletConnect')
  })

  it('uses only the styled ARX modal approval surface', async () => {
    const source = await readFile(
      join(ROOT, 'src/renderer/src/components/WalletConnectSettings.tsx'),
      'utf8'
    )
    expect(source).toContain('role="dialog"')
    expect(source).toContain('Connect these public accounts')
    expect(source).toContain('Reviewed')
    expect(source).not.toContain('showMessageBox')
    expect(source).not.toContain('window.confirm')
    expect(source).not.toContain('<img')
  })
})
