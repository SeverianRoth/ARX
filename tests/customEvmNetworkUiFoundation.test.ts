import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

async function source(path: string): Promise<string> {
  return readFile(`${ROOT}/${path}`, 'utf8')
}

describe('custom EVM network UI foundation', () => {
  it('makes network details the final add-chain step and exposes saved chains for later tokens', async () => {
    const modal = await source(
      'src/renderer/src/components/AddCoinModal.tsx'
    )
    expect(modal).toContain(
      'window.arxWallet.addCustomEvmNetwork(customNetwork)'
    )
    expect(modal).toContain('...customEvmNetworks.map')
    expect(modal).toContain("kind: 'custom'")
    expect(modal).toContain(
      'adds its native coin, and makes this network available here for adding ERC-20 tokens later'
    )
    expect(modal).not.toContain(
      "setStep('asset')\n  }\n\n  const goBack"
    )
  })

  it('routes the selected custom network asset through custom refresh, send, and deletion', async () => {
    const detail = await source(
      'src/renderer/src/components/WalletDetail.tsx'
    )
    expect(detail).toContain(
      'const customAsset = resolveSelectedCustomAsset(asset, network.id)'
    )
    expect(detail).toContain('previewCustomAssetSend')
    expect(detail).toContain('removeCustomEvmNetwork')
    expect(detail).toContain("customAsset.protocol === 'evm-native'")
  })

  it('renders built-in and saved custom chains with the native asset icon system', async () => {
    const modal = await source(
      'src/renderer/src/components/AddCoinModal.tsx'
    )
    const sidebar = await source(
      'src/renderer/src/components/AssetSidebar.tsx'
    )

    expect(modal).toContain('nativeAssetId')
    expect(modal).toContain('<AssetIcon')
    expect(modal).toContain('nativeAsset?.logoDataUrl')
    expect(modal).not.toContain('<ChainMark')
    expect(sidebar).toContain('assets={assets}')
  })
})
