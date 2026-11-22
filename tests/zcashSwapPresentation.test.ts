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
      "asset.id === 'zec' ? 'zec-zcash'"
    )
    expect(app).toContain(
      'initialFromAssetOptionId={swapInitialFromAssetOptionId ?? undefined}'
    )
    expect(swap).toContain('asset.id === initialFromAssetOptionId')
    expect(swap).toContain(
      'useRef(initialFromAssetOptionId ? 1 : 0)'
    )
  })

  it('opens the transparent THORChain option from the unshielded Wallet pool', () => {
    const wallet = source('src/renderer/src/components/WalletDetail.tsx')
    expect(wallet.includes("asset.id === 'zec-unshielded' ? 'zec-unshielded-zcash'")).toBe(true)
    expect(wallet.includes('Shield this ZEC first, then swap it from Zcash Shielded.')).toBe(false)
  })
})
