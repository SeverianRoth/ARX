import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, describe, expect, it } from 'vitest'

import {
  loadRailgunCookbookFeeUtilities,
  RAILGUN_RUNTIME_PACKAGE_VERSIONS,
  resolveRailgunRuntimeDirectory,
  validateRailgunRuntimeDirectory,
  validateRailgunRuntimeIntegrity
} from '../src/main/privacy/railgunRuntime'

const temporaryDirectories: string[] = []

afterAll(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('isolated official RAILGUN runtime', () => {
  it('rejects a runtime file changed after its pinned manifest was created', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-railgun-integrity-'))
    temporaryDirectories.push(directory)
    const payloadPath = join(directory, 'payload.js')
    const original = 'safe'
    await writeFile(payloadPath, original, 'utf8')
    const serialized = `${JSON.stringify({
      schemaVersion: 1,
      algorithm: 'sha256',
      files: [
        {
          path: 'payload.js',
          size: Buffer.byteLength(original),
          sha256: createHash('sha256').update(original).digest('hex')
        }
      ]
    })}\n`
    await writeFile(join(directory, 'integrity.json'), serialized, 'utf8')
    const manifestDigest = createHash('sha256')
      .update(serialized)
      .digest('hex')

    await expect(
      validateRailgunRuntimeIntegrity(directory, manifestDigest)
    ).resolves.toBeUndefined()

    await writeFile(payloadPath, 'evil', 'utf8')
    await expect(
      validateRailgunRuntimeIntegrity(directory, manifestDigest)
    ).rejects.toThrow(/file integrity/iu)

    await writeFile(payloadPath, original, 'utf8')
    await writeFile(join(directory, '.DS_Store'), 'packaging metadata', 'utf8')
    await expect(
      validateRailgunRuntimeIntegrity(directory, manifestDigest)
    ).rejects.toThrow(/file set/iu)
  })

  it('removes metadata files that Electron Builder omits from the package', () => {
    expect(
      existsSync(
        resolve(
          'resources',
          'railgun-runtime',
          'node_modules',
          'eth-lib',
          'node_modules',
          'ws',
          'lib',
          '.DS_Store'
        )
      )
    ).toBe(false)
    expect(
      existsSync(
        resolve(
          'resources',
          'railgun-runtime',
          'node_modules',
          'tr46',
          'lib',
          '.gitkeep'
        )
      )
    ).toBe(false)
  })

  it('resolves the development and packaged runtime locations explicitly', () => {
    expect(
      resolveRailgunRuntimeDirectory({
        packaged: false,
        applicationPath: 'D:\\projects\\arx',
        resourcesPath: 'D:\\portable\\resources'
      })
    ).toBe(resolve('D:\\projects\\arx', 'resources', 'railgun-runtime'))
    expect(
      resolveRailgunRuntimeDirectory({
        packaged: true,
        applicationPath: 'D:\\projects\\arx',
        resourcesPath: 'D:\\portable\\resources'
      })
    ).toBe(resolve('D:\\portable\\resources', 'r'))
  })

  it('validates every exact package inside the capsule', async () => {
    const runtime = await validateRailgunRuntimeDirectory(
      resolve('resources', 'railgun-runtime')
    )
    expect(runtime.versions).toEqual(RAILGUN_RUNTIME_PACKAGE_VERSIONS)
    expect(runtime.require('ethers').version).toBe('6.14.3')
    expect((await import('ethers')).version).toBe('6.17.0')
    expect(runtime.require('@railgun-community/shared-models')).toMatchObject({
      NetworkName: { Ethereum: 'Ethereum' },
      TXIDVersion: { V2_PoseidonMerkle: 'V2_PoseidonMerkle' }
    })
    expect(
      runtime.require.resolve('ethers')
    ).not.toBe(require.resolve('ethers'))
  }, 20_000)

  it('loads the pinned Cookbook fee utility that its root barrel omits', async () => {
    const runtime = await validateRailgunRuntimeDirectory(
      resolve('resources', 'railgun-runtime')
    )
    const root = runtime.require('@railgun-community/cookbook') as Record<
      string,
      unknown
    >
    expect(root.getUnshieldFee).toBeUndefined()

    const fee = loadRailgunCookbookFeeUtilities(runtime)
    const shared = runtime.require(
      '@railgun-community/shared-models'
    ) as { readonly NetworkName: { readonly Ethereum: string } }
    const network = shared.NetworkName.Ethereum
    fee.setRailgunFees(network, 25n, 25n)
    expect(fee.getUnshieldFee(network, 10_000_000n)).toBe(25_000n)
    expect(fee.getUnshieldedAmountAfterFee(network, 10_000_000n)).toBe(
      9_975_000n
    )
    expect(fee.getShieldFee(network, 10_000_000n)).toBe(25_000n)
    expect(fee.getShieldedAmountAfterFee(network, 10_000_000n)).toBe(
      9_975_000n
    )
  })

  it('loads the pinned trusted broadcaster-fee reference cache', async () => {
    const runtime = await validateRailgunRuntimeDirectory(
      resolve('resources', 'railgun-runtime')
    )
    const modulePath = join(
      runtime.directory,
      'node_modules',
      '@railgun-community',
      'waku-broadcaster-client-node',
      'dist',
      'fees',
      'broadcaster-fee-cache.js'
    )
    const loaded = await import(pathToFileURL(modulePath).href)

    expect(loaded.BroadcasterFeeCache?.getAuthorizedFee).toBeTypeOf('function')
  })

  it('keeps the exact Wallet QuickSync timeout compatible with proxy latency', async () => {
    const graphQuery = await readFile(
      resolve(
        'resources',
        'railgun-runtime',
        'node_modules',
        '@railgun-community',
        'wallet',
        'dist',
        'services',
        'railgun',
        'quick-sync',
        'graph-query.js'
      ),
      'utf8'
    )
    expect(graphQuery).toContain('(query(blockNumber), 75000,')
    expect(graphQuery).not.toContain('(query(blockNumber), 20000,')
  })

  it('loads the native database and proving implementation on Windows', async () => {
    const runtime = await validateRailgunRuntimeDirectory(
      resolve('resources', 'railgun-runtime')
    )
    const directory = await mkdtemp(join(tmpdir(), 'arx-railgun-leveldown-'))
    temporaryDirectories.push(directory)
    const leveldown = runtime.require('leveldown') as (
      location: string
    ) => {
      open(callback: (error?: Error) => void): void
      put(key: string, value: string, callback: (error?: Error) => void): void
      get(
        key: string,
        options: { asBuffer: false },
        callback: (error: Error | undefined, value?: string) => void
      ): void
      close(callback: (error?: Error) => void): void
    }
    const database = leveldown(join(directory, 'db'))
    await new Promise<void>((resolveOpen, rejectOpen) =>
      database.open((error) => (error ? rejectOpen(error) : resolveOpen()))
    )
    await new Promise<void>((resolvePut, rejectPut) =>
      database.put('railgun', 'persistent', (error) =>
        error ? rejectPut(error) : resolvePut()
      )
    )
    const stored = await new Promise<string>((resolveGet, rejectGet) =>
      database.get('railgun', { asBuffer: false }, (error, value) =>
        error || value === undefined
          ? rejectGet(error ?? new Error('LevelDOWN returned no value'))
          : resolveGet(value)
      )
    )
    expect(stored).toBe('persistent')
    await new Promise<void>((resolveClose, rejectClose) =>
      database.close((error) =>
        error ? rejectClose(error) : resolveClose()
      )
    )
    expect(runtime.require('snarkjs').groth16).toBeTypeOf('object')
  })
})
