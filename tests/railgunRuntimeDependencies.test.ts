import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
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

const capsuleDirectory = resolve('resources', 'railgun-runtime')
const capsule = createRequire(join(capsuleDirectory, 'package.json'))
const modulesDirectory = join(capsuleDirectory, 'node_modules')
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

  it('preserves empty GraphQL module exports in a form the Windows delta updater can encode', async () => {
    const directory = join(modulesDirectory, '@graphql-tools', 'utils')
    for (const name of ['executor.js', 'loaders.js']) {
      for (const format of ['cjs', 'esm']) {
        expect(await readFile(join(directory, format, name), 'utf8')).toBe('\n')
      }
      expect(Object.keys(capsule(join(directory, 'cjs', name)))).toEqual([])
      expect(Object.keys(await import(pathToFileURL(join(directory, 'esm', name)).href))).toEqual([])
    }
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

  it('preserves the RAILGUN hashing and signing results from 0.1.79', () => {
    const circuits = capsule('@railgun-community/circomlibjs')
    expect(circuits.poseidon([1n, 2n, 3n]).toString()).toBe(
      '6542985608222806190361240322586112750744169038454362455181422643027100751666'
    )
    expect(circuits.mimcsponge.multiHash([1n, 2n]).toString()).toBe(
      '19814528709687996974327303300007262407299502847885145507292406548098437687919'
    )
    const fixtureSignature = circuits.eddsa.signPoseidon(Buffer.alloc(32, 3), 42n)
    expect(createHash('sha256').update(circuits.eddsa.packSignature(fixtureSignature)).digest('hex')).toBe(
      '21a44885d9506517a1ab6105c7a7260aef36c1ffb9d364363ee9c1b3b7a0ea91'
    )
    const wallet = createRequire(capsule.resolve('@railgun-community/wallet'))
    expect(wallet('crypto-browserify')).toBe(wallet('node:crypto'))
  })

  it('executes the generated RAILGUN QuickSync query against its bundled Ethereum schema', async () => {
    const graphDirectory = join(modulesDirectory, '@railgun-community', 'wallet', 'dist', 'services', 'railgun', 'quick-sync', 'V2', 'graphql')
    const client = capsule(graphDirectory)
    const schema = capsule(join(graphDirectory, '.graphclient', 'sources', 'ethereum', 'introspectionSchema')).default
    const { graphql } = capsule('graphql')
    const options = await client.getMeshOptions()
    const sources = options.sources.filter((source: { name: string }) => source.name === 'ethereum')
    let nullifierQueries = 0
    const fetchFn = async (_url: string, init: { body: string }) => {
      const request = JSON.parse(init.body)
      const response = await graphql({
        schema,
        source: request.query,
        variableValues: request.variables,
        operationName: request.operationName,
        rootValue: { nullifiers: () => { nullifierQueries++; return [] } }
      })
      expect(response.errors).toBeUndefined()
      return Response.json(response)
    }
    const mesh = await capsule('@graphql-mesh/runtime').getMesh({ ...options, sources, fetchFn })
    try {
      const sdk = client.getSdk(mesh.sdkRequesterFactory())
      expect(await sdk.Nullifiers({ blockNumber: '1' })).toMatchObject({ nullifiers: [] })
      expect(nullifierQueries).toBe(1)
    } finally {
      await mesh.destroy()
    }
  }, 20_000)

  it('reopens a certified peer record through the offline Waku stack', async () => {
    const load = (path: string) => import(pathToFileURL(join(modulesDirectory, path)).href)
    const { createLightNode } = await load('@waku/sdk/dist/index.js')
    const { generateKeyPair } = await load('@libp2p/crypto/dist/src/keys/index.js')
    const { peerIdFromPrivateKey } = await load('@libp2p/peer-id/dist/src/index.js')
    const { RecordEnvelope, PeerRecord } = await load('@libp2p/peer-record/dist/src/index.js')
    const { multiaddr } = await load('@multiformats/multiaddr/dist/src/index.js')
    const { MemoryDatastore } = await load('datastore-core/dist/src/memory.js')
    const datastore = new MemoryDatastore()
    const options = {
      autoStart: false,
      defaultBootstrap: false,
      libp2p: { start: false, datastore, addresses: { listen: [] }, hideWebSocketInfo: true }
    }
    const fixtureKey = await generateKeyPair('Ed25519')
    const peerId = peerIdFromPrivateKey(fixtureKey)
    const address = multiaddr('/ip4/127.0.0.1/tcp/4100/ws')
    const record = new PeerRecord({ peerId, multiaddrs: [address], seqNumber: 1n })
    const bytes = (await RecordEnvelope.seal(record, fixtureKey)).marshal()
    const first = await createLightNode(options)
    expect(first.libp2p.status).toBe('stopped')
    expect(await first.libp2p.peerStore.consumePeerRecord(bytes, peerId)).toBe(true)
    const reopened = await createLightNode(options)
    const saved = await reopened.libp2p.peerStore.get(peerId)
    expect(saved.id.equals(peerId)).toBe(true)
    expect(saved.addresses.map((entry: { multiaddr: { toString(): string }; isCertified: boolean }) =>
      [entry.multiaddr.toString(), entry.isCertified]
    )).toEqual([[address.toString(), true]])
    expect(Buffer.from(saved.peerRecordEnvelope)).toEqual(Buffer.from(bytes))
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
