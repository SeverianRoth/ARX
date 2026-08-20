import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import type { AnonymousRailgunStatus } from '../src/shared/privacy'
import {
  RAILGUN_ETHEREUM_RPC_URLS,
  RAILGUN_PRODUCTION_POI_URL
} from '../src/main/privacy/railgunProtocol'
import { RailgunWorkerClient } from '../src/main/privacy/railgunWorkerClient'
import {
  createLiveProxyTransport,
  liveProxyEndpoint
} from './helpers/liveProxyTransport'

const RUN_LIVE = process.env.ARX_RUN_RAILGUN_FRESH_SCAN_LIVE === '1'
const temporaryDirectories: string[] = []

afterAll(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe.skipIf(!RUN_LIVE)('fresh Anonymous RAILGUN profile', () => {
  it('advances beyond the official QuickSync 10% stage and becomes ready', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arx-railgun-fresh-scan-'))
    temporaryDirectories.push(root)
    const railgunDirectory = join(root, 'anonymous', 'railgun')
    await mkdir(join(root, 'anonymous'), { recursive: true })

    const observedProgress = new Set<number>()
    const observedUtxoProgress: number[] = []
    const observedTxidProgress: number[] = []
    const entropy = randomBytes(32)
    let resolveReady: ((status: AnonymousRailgunStatus) => void) | undefined
    const readyStatus = new Promise<AnonymousRailgunStatus>(
      (resolveReadyStatus) => {
        resolveReady = resolveReadyStatus
      }
    )
    const client = new RailgunWorkerClient({
      transport: createLiveProxyTransport(),
      rpcUrls: RAILGUN_ETHEREUM_RPC_URLS,
      workerEntryPath: resolve('out', 'main', 'railgun-worker.js'),
      onStatus: (status) => {
        if (status.phase === 'scanning') {
          observedProgress.add(status.scan.utxoProgress)
          observedProgress.add(status.scan.txidProgress)
          observedUtxoProgress.push(status.scan.utxoProgress)
          observedTxidProgress.push(status.scan.txidProgress)
        }
        if (status.phase === 'ready') resolveReady?.(status)
      }
    })

    try {
      const initial = await client.initialize({
        runtimeDirectory: resolve('resources', 'railgun-runtime'),
        railgunDirectory,
        profileId: 'fresh-scan-live-conformance',
        entropy,
        rpcUrls: RAILGUN_ETHEREUM_RPC_URLS,
        proxyEndpoint: { protocol: 'socks5', ...liveProxyEndpoint() },
        poiNodeUrl: RAILGUN_PRODUCTION_POI_URL,
        recoveryValidation: false
      })

      const ready = initial.phase === 'ready' ? initial : await readyStatus
      expect(observedProgress.has(0.1)).toBe(true)
      expect([...observedProgress].some((progress) => progress > 0.1)).toBe(
        true
      )
      expect(
        observedUtxoProgress.every(
          (progress, index) =>
            index === 0 || progress >= observedUtxoProgress[index - 1]
        )
      ).toBe(true)
      expect(
        observedTxidProgress.every(
          (progress, index) =>
            index === 0 || progress >= observedTxidProgress[index - 1]
        )
      ).toBe(true)
      expect(ready).toMatchObject({
        phase: 'ready',
        initialized: true,
        networkReady: true,
        balancesLoaded: true,
        scan: {
          utxoStatus: 'Complete',
          txidStatus: 'Complete'
        }
      })
    } finally {
      entropy.fill(0)
      await client.dispose()
    }
  }, 30 * 60_000)
})
