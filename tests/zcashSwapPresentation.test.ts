import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const source = (path: string): string =>
  readFileSync(join(process.cwd(), path), 'utf8')

describe('Zcash pool-aware Swap navigation', () => {
  it('opens Swap with the shielded ZEC source explicitly selected', () => {
    const app = source('src/renderer/src/App.tsx')
    const wallet = source('src/renderer/src/components/WalletDetail.tsx')
    const swap = source('src/renderer/src/components/SwapPage.tsx')

    expect(wallet).toContain(
      "onOpenSwap(asset.id === 'zec' ? 'zec-zcash' : undefined)"
    )
    expect(app).toContain(
      'initialFromAssetOptionId={swapInitialFromAssetOptionId ?? undefined}'
    )
    expect(swap).toContain('asset.id === initialFromAssetOptionId')
    expect(swap).toContain(
      'useRef(initialFromAssetOptionId ? 1 : 0)'
    )
  })

  it('does not advertise the unshielded pool as an executable Maya source', () => {
    const wallet = source('src/renderer/src/components/WalletDetail.tsx')

    expect(wallet).toContain("asset.id === 'zec-unshielded'")
    expect(wallet).toContain(
      'Shield this ZEC first, then swap it from Zcash Shielded.'
    )
    expect(wallet).toContain(
      'Shield this ZEC before swapping it through MayaChain'
    )
  })
})
