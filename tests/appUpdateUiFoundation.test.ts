import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')

function source(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

describe('installed update header action', () => {
  it('is a permanent header hit target independent of hover-only window controls', () => {
    const action = source(
      'src/renderer/src/components/HeaderUpdateAction.tsx'
    )
    const navigation = source(
      'src/renderer/src/components/TopNavigation.tsx'
    )
    const windowControls = source(
      'src/renderer/src/components/WindowControls.tsx'
    )

    expect(navigation).toContain('<HeaderUpdateAction />')
    expect(navigation).toContain('top: 50%;')
    expect(navigation).toContain('transform: translateY(-50%);')
    expect(action).not.toContain('position: absolute;')
    expect(action).toContain('background: #006efe;')
    expect(action).toContain("'Update'")
    expect(action).toContain('-webkit-app-region: no-drag;')
    expect(action).not.toContain('lucide-react')
    expect(windowControls).not.toContain('arxUpdate')
  })

  it('shows the packaged application version in the Settings menu', () => {
    const navigation = source(
      'src/renderer/src/components/TopNavigation.tsx'
    )

    expect(navigation).toContain('window.arxUpdate')
    expect(navigation).toContain('.getState()')
    expect(navigation).toContain('state.currentVersion')
    expect(navigation).toContain('<SettingsVersion>')
    expect(navigation).toContain("`v${appVersion}`")
  })
})
