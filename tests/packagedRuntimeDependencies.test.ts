import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

const nodeRequire = createRequire(import.meta.url)

describe('packaged runtime dependency compatibility', () => {
  it('keeps the dated Monero CA bundle aligned with the runtime pin', () => {
    const manifest = JSON.parse(
      readFileSync(
        join(
          process.cwd(),
          'resources',
          'native',
          'monero',
          'manifest.json'
        ),
        'utf8'
      )
    ) as {
      readonly files: Readonly<Record<string, string>>
      readonly caBundle: { readonly url: string; readonly hashUrl: string }
    }
    const hostSource = readFileSync(
      join(
        process.cwd(),
        'src',
        'main',
        'chains',
        'monero',
        'walletRpcHost.ts'
      ),
      'utf8'
    )

    expect(manifest.caBundle).toEqual({
      url: 'https://curl.se/ca/cacert-2026-08-13.pem',
      hashUrl: 'https://curl.se/ca/cacert-2026-08-13.pem.sha256'
    })
    expect(hostSource).toContain(manifest.files['monero-wallet-rpc.exe'])
    expect(hostSource).toContain(manifest.files['cacert.pem'])
  })

  it('resolves the official installed-app updater runtime', () => {
    const updaterPackage = nodeRequire('velopack/package.json') as {
      readonly version: string
      readonly license: string
    }
    expect(updaterPackage).toMatchObject({ version: '1.2.0', license: 'MIT' })
    expect(nodeRequire.resolve('velopack')).toBeTruthy()
    expect(
      nodeRequire.resolve(
        'velopack/lib/native/velopack_nodeffi_win_x64_msvc.node'
      )
    ).toBeTruthy()
  })

  it('resolves both noble-hashes SHA3 subpaths emitted by the main bundle', () => {
    const extensionless = nodeRequire('@noble/hashes/sha3') as {
      readonly keccak_256?: unknown
    }
    const dotted = nodeRequire('@noble/hashes/sha3.js') as {
      readonly keccak_256?: unknown
    }

    expect(typeof extensionless.keccak_256).toBe('function')
    expect(dotted.keccak_256).toBe(extensionless.keccak_256)
  })

  it('resolves the official Solana provider SDK entrypoints', () => {
    expect(nodeRequire.resolve('@raydium-io/raydium-sdk-v2')).toBeTruthy()
    expect(nodeRequire.resolve('@orca-so/whirlpools-sdk')).toBeTruthy()
    expect(nodeRequire.resolve('@orca-so/common-sdk')).toBeTruthy()
    expect(nodeRequire.resolve('@solana/spl-token')).toBeTruthy()
    expect(nodeRequire.resolve('@solana/web3.js')).toBeTruthy()
  })

  it('uses the bounded pure-JavaScript bigint-buffer compatibility package', () => {
    const packageJson = nodeRequire('bigint-buffer/package.json') as {
      readonly version: string
      readonly license: string
    }
    const entrypoint = nodeRequire.resolve('bigint-buffer')
    const packageRoot = dirname(dirname(entrypoint))

    expect(packageJson).toMatchObject({
      version: '1.1.6',
      license: 'Apache-2.0'
    })
    expect(entrypoint.endsWith(join('dist', 'node.js'))).toBe(true)
    expect(existsSync(join(packageRoot, 'build'))).toBe(false)
  })

  it('loads only the admitted Wormhole EVM and Solana SDK modules', () => {
    const expectedModules = [
      '@wormhole-foundation/sdk-base',
      '@wormhole-foundation/sdk-connect',
      '@wormhole-foundation/sdk-evm',
      '@wormhole-foundation/sdk-evm-cctp',
      '@wormhole-foundation/sdk-evm-core',
      '@wormhole-foundation/sdk-evm-portico',
      '@wormhole-foundation/sdk-evm-tokenbridge',
      '@wormhole-foundation/sdk-solana',
      '@wormhole-foundation/sdk-solana-cctp',
      '@wormhole-foundation/sdk-solana-core',
      '@wormhole-foundation/sdk-solana-tokenbridge'
    ]
    for (const packageName of expectedModules) {
      expect(nodeRequire.resolve(packageName)).toBeTruthy()
    }

    expect(() => nodeRequire.resolve('@wormhole-foundation/sdk')).toThrow()
    expect(() =>
      nodeRequire.resolve('@wormhole-foundation/sdk-cosmwasm')
    ).toThrow()
    expect(() =>
      nodeRequire.resolve('@wormhole-foundation/sdk-route-ntt')
    ).toThrow()
  })

  it('resolves the official Stargate deployment registry', () => {
    const deployed = nodeRequire(
      '@stargatefinance/stg-evm-sdk-v2/deployed'
    ) as {
      readonly contracts?: Readonly<Record<string, unknown>>
    }
    expect(deployed.contracts?.StargatePoolUSDC).toBeTruthy()
    expect(nodeRequire.resolve('@layerzerolabs/lz-definitions')).toBeTruthy()
  })

  it('resolves the official Chainlink CCIP SDK entrypoints bundled by main', () => {
    expect(nodeRequire.resolve('@chainlink/ccip-sdk')).toBeTruthy()
    expect(
      nodeRequire.resolve('@chainlink/ccip-sdk/dist/evm/index.js')
    ).toBeTruthy()
    expect(
      nodeRequire.resolve('@chainlink/ccip-sdk/dist/solana/index.js')
    ).toBeTruthy()
  })

  it('retains Anchor 0.29 for bundled providers with legacy Solana IDLs', () => {
    const legacyPackage = nodeRequire('anchor-legacy/package.json') as {
      readonly version: string
    }
    const { BorshCoder } = nodeRequire('anchor-legacy') as {
      readonly BorshCoder: new (idl: unknown) => unknown
    }
    const legacyIdl = {
      version: '0.1.0',
      name: 'arx_legacy_anchor_probe',
      instructions: [
        {
          name: 'probe',
          accounts: [],
          args: [{ name: 'authority', type: 'publicKey' }]
        }
      ],
      accounts: [],
      types: [],
      events: [],
      errors: []
    }

    expect(legacyPackage.version).toBe('0.29.0')
    expect(() => new BorshCoder(legacyIdl)).not.toThrow()
  })
})
