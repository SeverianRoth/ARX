import { describe, expect, it } from 'vitest'

import { rewriteBundledProviderAnchor } from '../electron.vite.config'

describe('Electron main-process provider dependency isolation', () => {
  it('keeps legacy-IDL providers on their official Anchor 0.29 runtime', () => {
    expect(
      rewriteBundledProviderAnchor(
        [
          "import { BorshCoder } from '@coral-xyz/anchor'",
          "import { BorshTypesCoder } from '@coral-xyz/anchor/dist/cjs/coder/borsh/types.js'"
        ].join('\n'),
        'D:\\projects\\arx\\node_modules\\@chainlink\\ccip-sdk\\dist\\solana\\index.js'
      )
    ).toBe(
      [
        "import { BorshCoder } from 'anchor-legacy'",
        "import { BorshTypesCoder } from 'anchor-legacy/dist/cjs/coder/borsh/types.js'"
      ].join('\n')
    )
    expect(
      rewriteBundledProviderAnchor(
        'import { Program } from "@coral-xyz/anchor"',
        '/workspace/node_modules/@wormhole-labs/cctp-executor-route/dist/esm/svm/index.js'
      )
    ).toBe('import { Program } from "anchor-legacy"')
  })

  it('leaves modern Anchor consumers on the application runtime', () => {
    expect(
      rewriteBundledProviderAnchor(
        "import { Program } from '@coral-xyz/anchor'",
        'D:\\projects\\arx\\node_modules\\@orca-so\\whirlpools-sdk\\dist\\index.js'
      )
    ).toBeUndefined()
    expect(
      rewriteBundledProviderAnchor(
        "import { PublicKey } from '@solana/web3.js'",
        'D:\\projects\\arx\\node_modules\\@chainlink\\ccip-sdk\\dist\\solana\\index.js'
      )
    ).toBeUndefined()
  })
})
