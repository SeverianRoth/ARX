import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const source = (path: string): string =>
  readFileSync(join(process.cwd(), path), 'utf8')

describe('Wallet send-max presentation', () => {
  it('marks Max as adapter-resolved and explains maximum-fee reservation', () => {
    const wallet = source('src/renderer/src/components/WalletDetail.tsx')

    expect(wallet).toContain('data-wallet-send-max="true"')
    expect(wallet).toContain('aria-pressed={sendMax}')
    expect(wallet).toContain('...(sendMax ? { sendMax: true } : {})')
    expect(wallet).toContain(
      'Max uses the live balance and reserves the reviewed maximum gas fee.'
    )
    expect(wallet).toContain(
      'If the network charges less, that difference remains in this wallet.'
    )
    expect(wallet).toContain('setSendMax(false)')
  })

  it('immediately accounts for EVM gas and queues the native asset refresh', () => {
    const wallet = source('src/renderer/src/components/WalletDetail.tsx')

    expect(wallet).toContain('applyLocalEvmBroadcastSpend({')
    expect(wallet).toContain('feeAmount: current.feeAmount')
    expect(wallet).toContain('EVM_NATIVE_ASSET_BY_NETWORK[current.networkId]')
  })
})
