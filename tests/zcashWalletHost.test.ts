import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { ARXProxyStatus } from '../src/shared/proxy'
import type { PrivacyWalletOpenRequest } from '../src/main/chains/foundation/privacyWallet'
import { ChainAdapterError } from '../src/main/chains/foundation/errors'
import { ZcashSidecarRemoteError } from '../src/main/chains/zcash/sidecarClient'
import {
  deriveZcashStateSecret,
  ZcashStateStore,
  type ZcashStateContext
} from '../src/main/chains/zcash/stateStore'
import {
  ZcashWalletHost,
  type ZcashNativeClient
} from '../src/main/chains/zcash/walletHost'

const ENGINE_COMMIT = 'aa7e8e861de76c388f23fcf4acb96a6fc8a5ce5a'
const ADDRESS = `u1${'q'.repeat(90)}`
const SECOND_ADDRESS = `u1${'p'.repeat(90)}`
const SAPLING_ADDRESS =
  'zs1mrhc9y7jdh5r9ece8u5khgvj9kg0zgkxzdduyv0whkg7lkcrkx5xqem3e48avjq9wn2rukydkwn'
const TRANSPARENT_ADDRESS = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs'
const TRANSPARENT_RECIPIENT = 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh'
const TXID = 'ab'.repeat(32)
const TOKEN = Buffer.alloc(32, 0x5a)
const INITIAL_STATE = Buffer.from('initial spend-capable state', 'utf8')
const SYNCED_STATE = Buffer.from('synced spend-capable state', 'utf8')
const RECEIVE_STATE = Buffer.from('receive-address state', 'utf8')
const BROADCAST_STATE = Buffer.from('broadcast state', 'utf8')

function digest(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

class FakeZcashNativeClient implements ZcashNativeClient {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = []
  disposed = false
  pendingState: Buffer | undefined
  prepared = false
  prepareError?: Error
  finalized = false
  handshakeOverride: unknown
  syncOverride: Record<string, unknown> | undefined
  replaceStateOnOpen: boolean
  failSavedStateOnOpen: boolean
  openBarrier: Promise<void> | undefined

  constructor(
    handshakeOverride?: unknown,
    syncOverride?: Record<string, unknown>,
    replaceStateOnOpen = false,
    failSavedStateOnOpen = false,
    openBarrier?: Promise<void>
  ) {
    this.handshakeOverride = handshakeOverride
    this.syncOverride = syncOverride
    this.replaceStateOnOpen = replaceStateOnOpen
    this.failSavedStateOnOpen = failSavedStateOnOpen
    this.openBarrier = openBarrier
  }

  async call(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<unknown> {
    this.calls.push({ method, params: structuredClone(params) })
    if (this.disposed) throw new Error('fake sidecar is disposed')
    if (
      this.pendingState &&
      method !== 'commit' &&
      method !== 'discard' &&
      method !== 'close'
    ) {
      throw new Error('state was not committed')
    }
    switch (method) {
      case 'handshake':
        return this.handshakeOverride ?? {
          protocolVersion: 1,
          chainId: 'zcash',
          engine: 'zingolib',
          engineVersion: '5.0.0',
          engineCommit: ENGINE_COMMIT,
          hostMode: 'sidecar',
          networkAccess: 'proxy-only',
          supportedNetworks: ['zcash-mainnet']
        }
      case 'open':
      {
        await this.openBarrier
        if (
          this.failSavedStateOnOpen &&
          params.wallet_state_base64 !== null
        ) {
          throw new Error('simulated legacy native state failure')
        }
        const replace =
          this.replaceStateOnOpen &&
          params.wallet_state_base64 !== null &&
          params.allow_birthday_migration === true
        return {
          networkId: params.network_id,
          address: ADDRESS,
          transparentAddress: TRANSPARENT_ADDRESS,
          accountIndex: params.account_index,
          walletStateBase64:
            params.wallet_state_base64 === null || replace
              ? INITIAL_STATE.toString('base64')
              : null,
          stateReplaced: replace,
          recoveryScheme: 'bip39-seed-zip32-unified-v1',
          defaultReceiver: 'ironwood'
        }
      }
      case 'derive_address':
        return {
          networkId: params.network_id,
          address:
            params.receiver_policy === 'sapling' ? SAPLING_ADDRESS : ADDRESS,
          accountIndex: params.account_index,
          addressIndex: params.address_index,
          receiver:
            params.receiver_policy === 'sapling' ? 'sapling' : 'ironwood'
        }
      case 'validate':
        return (params.receiver_policy === 'transparent'
          ? params.address === TRANSPARENT_ADDRESS
          : params.address === ADDRESS)
          ? {
              valid: true,
              normalizedAddress: params.address,
              networkId: params.network_id
            }
          : {
              valid: false,
              reason: 'Invalid Zcash address',
              networkId: params.network_id
            }
      case 'sync':
        return this.#changedState(
          SYNCED_STATE,
          this.syncOverride ?? { synced: true }
        )
      case 'commit': {
        if (
          !this.pendingState ||
          params.expected_state_sha256 !== digest(this.pendingState)
        ) {
          throw new Error('wrong state digest')
        }
        this.pendingState.fill(0)
        this.pendingState = undefined
        return { committed: true }
      }
      case 'discard':
        this.pendingState?.fill(0)
        this.pendingState = undefined
        this.prepared = false
        this.finalized = false
        return { discarded: true }
      case 'balance':
        return {
          amountAtomic: '123456789',
          unlockedAtomic: '120000000',
          shieldedAtomic: '120000000',
          shieldedUnlockedAtomic: '116543211',
          transparentAtomic: '3456789',
          transparentUnlockedAtomic: '3456789',
          blockReference: '3000000'
        }
      case 'history':
        return {
          items: [
            {
              transactionId: TXID,
              status: 'confirmed',
              direction: 'received',
              amountAtomic: '42000000',
              counterparty: null,
              blockReference: '2999999',
              timestampUnix: '1785540000',
              feeAtomic: '10000',
              poolsSentFrom: [],
              poolsReceived: ['Orchard']
            }
          ],
          complete: true,
          nextCursor: null
        }
      case 'receive':
        return this.#changedState(RECEIVE_STATE, {
          address:
            params.receiver_policy === 'sapling'
              ? SAPLING_ADDRESS
              : SECOND_ADDRESS,
          addressIndex: params.address_index,
          receiver:
            params.receiver_policy === 'sapling' ? 'sapling' : 'ironwood'
        })
      case 'prepare':
        if (this.prepareError) throw this.prepareError
        this.prepared = true
        return {
          tokenBase64: TOKEN.toString('base64'),
          transactionId: TXID,
          amountAtomic: params.amount_atomic,
          feeAtomic: '10000',
          warnings: ['Shielded Zcash test warning.']
        }
      case 'prepare_shield':
        this.prepared = true
        return {
          tokenBase64: TOKEN.toString('base64'),
          transactionId: TXID,
          amountAtomic: '99990000',
          feeAtomic: '15000',
          warnings: ['Automatic Ironwood shielding test warning.']
        }
      case 'prepare_transparent':
        this.prepared = true
        return {
          tokenBase64: TOKEN.toString('base64'),
          transactionId: TXID,
          amountAtomic: params.amount_atomic,
          feeAtomic: '15000',
          warnings: ['Transparent-source Zcash test warning.']
        }
      case 'prepare_unshield':
        this.prepared = true
        return {
          tokenBase64: TOKEN.toString('base64'),
          transactionId: TXID,
          amountAtomic: '119985000',
          feeAtomic: '15000',
          warnings: ['Unshield Zcash test warning.']
        }
      case 'estimate_send':
        return { feeAtomic: '25000', maximumAmountAtomic: '1037433' }
      case 'finalize':
        if (!this.prepared || params.token_base64 !== TOKEN.toString('base64')) {
          throw new Error('wrong preview token')
        }
        this.finalized = true
        return {
          tokenBase64: params.token_base64,
          transactionId: params.expected_transaction_id
        }
      case 'broadcast':
        if (!this.finalized) throw new Error('transaction is not finalized')
        this.prepared = false
        this.finalized = false
        return this.#changedState(BROADCAST_STATE, {
          transactionId: params.expected_transaction_id,
          acceptedAtUnixMs: '1785540000000'
        })
      case 'close':
        return { closed: true }
      default:
        throw new Error(`unexpected fake method ${method}`)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.pendingState?.fill(0)
    this.pendingState = undefined
  }

  #changedState(
    state: Buffer,
    result: Record<string, unknown>
  ): Record<string, unknown> {
    this.pendingState = Buffer.from(state)
    return {
      ...result,
      walletStateBase64: state.toString('base64'),
      stateSha256: digest(state)
    }
  }
}

class FailAfterInitialStateStore extends ZcashStateStore {
  writes = 0

  override async write(
    context: ZcashStateContext,
    secret: Uint8Array,
    state: Uint8Array
  ): Promise<void> {
    this.writes += 1
    if (this.writes > 1) throw new Error('simulated encrypted-state write failure')
    await super.write(context, secret, state)
  }
}

interface Harness {
  host: ZcashWalletHost
  clients: FakeZcashNativeClient[]
  stateStore: ZcashStateStore
  stateDirectory: string
  seed: Buffer
  status: ARXProxyStatus
  setNow(value: number): void
}

async function harness(input: {
  stateStore?: (directory: string) => ZcashStateStore
  handshakeOverride?: unknown
  syncOverride?: Record<string, unknown>
  replaceStateOnOpen?: boolean
  failSavedStateOnOpen?: boolean
  openBarrier?: Promise<void>
} = {}): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'arx-zcash-host-'))
  const runtimeDirectory = join(directory, 'runtime')
  const stateDirectory = join(directory, 'state')
  const executable = join(runtimeDirectory, 'arx-zcash-sidecar.exe')
  const manifestPath = join(directory, 'manifest.json')
  await import('node:fs/promises').then(({ mkdir }) =>
    mkdir(runtimeDirectory, { recursive: true })
  )
  const executableBytes = Buffer.from('deterministic fake sidecar', 'utf8')
  await writeFile(executable, executableBytes)
  await writeFile(
    manifestPath,
    JSON.stringify({
      schemaVersion: 2,
      name: 'arx-zcash-sidecar',
      version: '0.1.0',
      protocolVersion: 1,
      upstream: {
        name: 'zingolib',
        version: '5.0.0',
        commit: ENGINE_COMMIT
      },
      patchSha256: 'cd'.repeat(32),
      sourceSha256: 'ef'.repeat(32),
      files: {
        'arx-zcash-sidecar.exe': digest(executableBytes)
      }
    })
  )
  executableBytes.fill(0)

  const clients: FakeZcashNativeClient[] = []
  let now = 1_785_540_000_000
  const status: ARXProxyStatus = {
    mode: 'proxy',
    configured: true,
    ready: true,
    endpoint: { protocol: 'socks5', host: '127.0.0.1', port: 1080 },
    verifiedAt: new Date(now).toISOString()
  }
  const stateStore =
    input.stateStore?.(stateDirectory) ?? new ZcashStateStore(stateDirectory)
  const host = new ZcashWalletHost({
    manifestPath,
    runtimeDirectory,
    stateDirectory,
    stateStore,
    getProxyStatus: () => status,
    now: () => now,
    startSidecar: () => {
      const client = new FakeZcashNativeClient(
        clients.length === 0 ? input.handshakeOverride : undefined,
        clients.length === 0 ? undefined : input.syncOverride,
        clients.length === 0 ? false : input.replaceStateOnOpen,
        clients.length === 1 ? input.failSavedStateOnOpen : false,
        clients.length === 1 ? input.openBarrier : undefined
      )
      clients.push(client)
      return client
    }
  })
  return {
    host,
    clients,
    stateStore,
    stateDirectory,
    seed: Buffer.alloc(64, 0x2a),
    status,
    setNow(value: number) {
      now = value
    }
  }
}

function openRequest(
  seed: Buffer,
  networkId: 'zcash-mainnet' = 'zcash-mainnet'
): PrivacyWalletOpenRequest {
  return {
    leaseId: 'vault:zcash:test',
    chainId: 'zcash',
    networkId,
    profileId: '0123456789abcdef01234567',
    accountIndex: 0,
    seed
  }
}

async function decryptedState(h: Harness, networkId = 'zcash-mainnet') {
  const context: ZcashStateContext = {
    profileId: '0123456789abcdef01234567',
    networkId: networkId as 'zcash-mainnet',
    accountIndex: 0
  }
  const secret = deriveZcashStateSecret(context, h.seed)
  try {
    return await h.stateStore.read(context, secret)
  } finally {
    secret.fill(0)
  }
}

describe('Zcash privacy wallet host', () => {
  it('verifies the manifest/handshake and encrypts initial native state', async () => {
    const h = await harness()
    const handshake = await h.host.handshake()
    const session = await h.host.openSession(openRequest(h.seed))
    const restored = await decryptedState(h)
    try {
      expect(handshake.networkAccess).toBe('proxy-only')
      expect(session.address).toBe(ADDRESS)
      expect(h.clients).toHaveLength(2)
      expect(h.clients[1].calls.map((call) => call.method)).toEqual([
        'handshake',
        'open'
      ])
      expect(restored).toEqual(INITIAL_STATE)
      expect(h.clients[1].calls[1]).toMatchObject({
        method: 'open',
        params: {
          birthday_height: null,
          scan_transaction_id: null,
          allow_birthday_migration: false
        }
      })
      const encrypted = await readFile(h.stateStore.filePath({
        profileId: '0123456789abcdef01234567',
        networkId: 'zcash-mainnet',
        accountIndex: 0
      }))
      expect(encrypted.includes(INITIAL_STATE)).toBe(false)
      expect(encrypted.includes(h.seed)).toBe(false)
      encrypted.fill(0)
    } finally {
      restored?.fill(0)
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('uses the pinned generated birthday and authorizes one state migration', async () => {
    const h = await harness({ replaceStateOnOpen: true })
    const context: ZcashStateContext = {
      profileId: '0123456789abcdef01234567',
      networkId: 'zcash-mainnet',
      accountIndex: 0
    }
    const secret = deriveZcashStateSecret(context, h.seed)
    try {
      await h.stateStore.write(context, secret, Buffer.from('legacy state'))
      await h.host.openSession({
        ...openRequest(h.seed),
        scanPolicy: {
          kind: 'generated',
          birthday: '2026-08-02T22:16:06.814Z'
        }
      })
      expect(h.clients[1].calls[1]).toMatchObject({
        method: 'open',
        params: {
          birthday_height: 3_411_499,
          scan_transaction_id: null,
          allow_birthday_migration: true
        }
      })
      expect(await h.stateStore.read(context, secret)).toEqual(INITIAL_STATE)
    } finally {
      secret.fill(0)
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('derives a Sapling swap receiver without opening or reading wallet state', async () => {
    const h = await harness()
    try {
      await h.host.handshake()
      const result = await h.host.deriveReceiveAddress({
        chainId: 'zcash',
        networkId: 'zcash-mainnet',
        accountIndex: 0,
        addressIndex: 0,
        receiverPolicy: 'sapling',
        seed: Buffer.from(h.seed)
      })
      expect(result).toEqual({
        address: SAPLING_ADDRESS,
        metadata: {
          addressIndex: 0,
          receiver: 'sapling',
          derivation: 'stateless-offline'
        }
      })
      expect(h.clients).toHaveLength(2)
      expect(h.clients[1].calls.map((call) => call.method)).toEqual([
        'handshake',
        'derive_address'
      ])
      await expect(readdir(h.stateDirectory)).rejects.toMatchObject({
        code: 'ENOENT'
      })
    } finally {
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('retains unreadable native state and installs a same-seed recovery state', async () => {
    const h = await harness({ failSavedStateOnOpen: true })
    const context: ZcashStateContext = {
      profileId: '0123456789abcdef01234567',
      networkId: 'zcash-mainnet',
      accountIndex: 0
    }
    const secret = deriveZcashStateSecret(context, h.seed)
    const legacyState = Buffer.from('legacy native wallet state', 'utf8')
    try {
      await h.stateStore.write(context, secret, legacyState)
      const encryptedBefore = await readFile(h.stateStore.filePath(context))
      const session = await h.host.openSession(openRequest(Buffer.from(h.seed)))
      const active = await h.stateStore.read(context, secret)
      const files = await readdir(h.stateDirectory)
      const recoveryFile = files.find((file) => file.includes('.recovery-'))
      expect(session.metadata?.stateRecoveredFromSeed).toBe(true)
      expect(active).toEqual(INITIAL_STATE)
      expect(recoveryFile).toBeDefined()
      expect(
        await readFile(join(h.stateDirectory, recoveryFile!))
      ).toEqual(encryptedBefore)
      expect(h.clients).toHaveLength(3)
      expect(h.clients[1].calls.map((call) => call.method)).toEqual([
        'handshake',
        'open'
      ])
      expect(h.clients[2].calls.map((call) => call.method)).toEqual([
        'handshake',
        'open'
      ])
      active?.fill(0)
      encryptedBefore.fill(0)
    } finally {
      legacyState.fill(0)
      secret.fill(0)
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('retains an unauthenticated envelope and rebuilds from the verified seed', async () => {
    const h = await harness()
    const context: ZcashStateContext = {
      profileId: '0123456789abcdef01234567',
      networkId: 'zcash-mainnet',
      accountIndex: 0
    }
    const secret = deriveZcashStateSecret(context, h.seed)
    try {
      await h.stateStore.write(context, secret, Buffer.from('state to corrupt'))
      const corrupted = await readFile(h.stateStore.filePath(context))
      corrupted[corrupted.byteLength - 1] ^= 0xff
      await writeFile(h.stateStore.filePath(context), corrupted)
      const session = await h.host.openSession(openRequest(Buffer.from(h.seed)))
      const active = await h.stateStore.read(context, secret)
      const files = await readdir(h.stateDirectory)
      const recoveryFile = files.find((file) => file.includes('.recovery-'))
      expect(session.metadata?.stateRecoveredFromSeed).toBe(true)
      expect(active).toEqual(INITIAL_STATE)
      expect(recoveryFile).toBeDefined()
      expect(
        await readFile(join(h.stateDirectory, recoveryFile!))
      ).toEqual(corrupted)
      expect(h.clients[1].calls.map((call) => call.method)).toEqual([
        'handshake'
      ])
      expect(h.clients[2].calls.map((call) => call.method)).toEqual([
        'handshake',
        'open'
      ])
      active?.fill(0)
      corrupted.fill(0)
    } finally {
      secret.fill(0)
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('single-flights concurrent opens for one profile and state context', async () => {
    let releaseOpen!: () => void
    const openBarrier = new Promise<void>((resolve) => {
      releaseOpen = resolve
    })
    const h = await harness({ openBarrier })
    try {
      await h.host.handshake()
      const first = h.host.openSession(openRequest(Buffer.from(h.seed)))
      const second = h.host.openSession(openRequest(Buffer.from(h.seed)))
      await Promise.resolve()
      expect(h.clients).toHaveLength(2)
      releaseOpen()
      const [firstSession, secondSession] = await Promise.all([first, second])
      expect(firstSession.sessionId).not.toBe(secondSession.sessionId)
      expect(firstSession.address).toBe(ADDRESS)
      expect(secondSession.address).toBe(ADDRESS)
      expect(h.clients).toHaveLength(2)
      expect(
        h.clients[1].calls.filter((call) => call.method === 'open')
      ).toHaveLength(1)
      await Promise.all([
        h.host.closeSession(firstSession.sessionId),
        h.host.closeSession(secondSession.sessionId)
      ])
    } finally {
      releaseOpen()
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('opens a confirmed payout in isolated transaction-scoped state', async () => {
    const h = await harness()
    const transactionId = 'ef'.repeat(32)
    try {
      await h.host.openSession({
        ...openRequest(h.seed),
        scanPolicy: { kind: 'transaction', transactionId }
      })
      expect(h.clients[1].calls[1]).toMatchObject({
        method: 'open',
        params: {
          birthday_height: null,
          scan_transaction_id: transactionId,
          allow_birthday_migration: false
        }
      })
      expect(
        h.stateStore.filePath({
          profileId: '0123456789abcdef01234567',
          networkId: 'zcash-mainnet',
          accountIndex: 0,
          scanTransactionId: transactionId
        })
      ).not.toBe(
        h.stateStore.filePath({
          profileId: '0123456789abcdef01234567',
          networkId: 'zcash-mainnet',
          accountIndex: 0
        })
      )
    } finally {
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('persists and commits sync before exposing balance or history', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    const [balance, history] = await Promise.all([
      h.host.refreshBalance(session.sessionId),
      h.host.refreshHistory(session.sessionId, {})
    ])
    const restored = await decryptedState(h)
    try {
      expect(balance.amountAtomic).toBe('123456789')
      expect(history.items[0]).toMatchObject({
        transactionId: TXID,
        amountAtomic: '42000000',
        timestamp: '2026-07-31T23:20:00.000Z'
      })
      expect(restored).toEqual(SYNCED_STATE)
      const methods = h.clients[1].calls.map((call) => call.method)
      expect(methods.slice(0, 4)).toEqual([
        'handshake',
        'open',
        'sync',
        'commit'
      ])
      expect(methods.slice(4).sort()).toEqual(['balance', 'history'])
      expect(methods.filter((method) => method === 'sync')).toHaveLength(1)

      await h.host.refreshBalance(session.sessionId)
      expect(
        h.clients[1].calls.filter((call) => call.method === 'sync')
      ).toHaveLength(2)
    } finally {
      restored?.fill(0)
      h.seed.fill(0)
      await h.host.dispose()
    }
  })

  it('discards native mutation when encrypted persistence fails', async () => {
    const h = await harness({
      stateStore: (directory) => new FailAfterInitialStateStore(directory)
    })
    const session = await h.host.openSession(openRequest(h.seed))
    await expect(h.host.refreshBalance(session.sessionId)).rejects.toThrow(
      /sync|persist|state/iu
    )
    expect(h.clients[1].calls.map((call) => call.method)).toEqual([
      'handshake',
      'open',
      'sync',
      'discard'
    ])
    const restored = await decryptedState(h)
    expect(restored).toEqual(INITIAL_STATE)
    restored?.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('validates changed-state results before persisting or committing them', async () => {
    const h = await harness({ syncOverride: { synced: false } })
    const session = await h.host.openSession(openRequest(h.seed))
    await expect(h.host.refreshBalance(session.sessionId)).rejects.toMatchObject({
      code: 'verification_failed'
    })
    expect(h.clients[1].calls.map((call) => call.method)).toEqual([
      'handshake',
      'open',
      'sync',
      'discard'
    ])
    const restored = await decryptedState(h)
    expect(restored).toEqual(INITIAL_STATE)
    restored?.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('blocks open and later network work when the verified proxy is unavailable or changed', async () => {
    const h = await harness()
    h.status.ready = false
    await expect(h.host.openSession(openRequest(h.seed))).rejects.toMatchObject({
      code: 'network_blocked'
    })
    h.status.ready = true
    const session = await h.host.openSession(openRequest(h.seed))
    h.status.endpoint = { protocol: 'socks5', host: '127.0.0.1', port: 1081 }
    await expect(h.host.refreshBalance(session.sessionId)).rejects.toMatchObject({
      code: 'network_blocked'
    })
    expect(h.clients[1].calls.map((call) => call.method)).toEqual([
      'handshake',
      'open'
    ])
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('persists generated Ironwood addresses before returning them', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    const receive = await h.host.getReceiveAddress(session.sessionId, 2)
    const restored = await decryptedState(h)
    expect(receive).toMatchObject({
      address: SECOND_ADDRESS,
      metadata: { addressIndex: 2, receiver: 'ironwood' }
    })
    expect(restored).toEqual(RECEIVE_STATE)
    expect(h.clients[1].calls.map((call) => call.method).slice(-2)).toEqual([
      'receive',
      'commit'
    ])
    restored?.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('persists and returns the wallet-owned native Sapling swap receiver', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    const receive = await h.host.getReceiveAddress(session.sessionId, 0, 'sapling')
    const restored = await decryptedState(h)
    expect(receive).toEqual({
      address: SAPLING_ADDRESS,
      metadata: { addressIndex: 0, receiver: 'sapling' }
    })
    expect(h.clients[1].calls.at(-2)).toEqual({
      method: 'receive',
      params: { address_index: 0, receiver_policy: 'sapling' }
    })
    expect(h.clients[1].calls.at(-1)).toEqual({
      method: 'commit',
      params: { expected_state_sha256: digest(RECEIVE_STATE) }
    })
    expect(restored).toEqual(RECEIVE_STATE)
    restored?.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('reports insufficient native funding without exposing upstream wallet details', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    h.clients[1].prepareError = new ZcashSidecarRemoteError({
      code: 'insufficient_balance',
      message: 'private native wallet details'
    })
    await expect(h.host.prepareSend(session.sessionId, {
      to: ADDRESS, amountAtomic: '123456789'
    })).rejects.toMatchObject({
      code: 'insufficient_balance',
      message: 'Not enough spendable ZEC to cover the amount and Zcash network fee. Use Max or enter a smaller amount.'
    })
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('quotes native fees and a funded maximum without creating a prepared transaction', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    const estimate = await h.host.estimateSend(session.sessionId, {
      to: TRANSPARENT_RECIPIENT,
      amountAtomic: '1062433',
      memo: '=:b:destination:100/1/0',
      memoRecipient: SAPLING_ADDRESS
    })
    expect(estimate).toEqual({ feeAtomic: '25000', maximumAmountAtomic: '1037433' })
    expect(h.clients[1].calls.at(-1)?.method).toBe('estimate_send')
    expect(h.clients[1].prepared).toBe(false)
    expect(h.clients[1].finalized).toBe(false)
    expect(h.clients[1].calls.some((call) => ['prepare', 'finalize', 'broadcast'].includes(call.method))).toBe(false)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('binds MayaChain value and shielded memo outputs in one native preview', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    const memo = `=:b:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh/${ADDRESS}:100000/1/0`
    const preview = await h.host.prepareSend(session.sessionId, {
      to: 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh',
      amountAtomic: '100000000',
      memo,
      memoRecipient: SECOND_ADDRESS
    })
    expect(h.clients[1].calls.at(-1)).toEqual({
      method: 'prepare',
      params: {
        to: 't1RBkNhHAwZcrhN3YmJ9wS8eCcAVWFQg7oh',
        amount_atomic: '100000000',
        memo,
        memo_to: SECOND_ADDRESS
      }
    })
    preview.payload.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('prepares transparent funds for automatic Ironwood shielding', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    const preview = await h.host.prepareShield(session.sessionId)
    expect(h.clients[1].calls.at(-1)).toEqual({
      method: 'prepare_shield',
      params: {}
    })
    expect(preview).toMatchObject({
      transactionId: TXID,
      amountAtomic: '99990000',
      feeAtomic: '15000',
      metadata: { receiverPolicy: 'ironwood-auto-shield' }
    })
    preview.payload.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('prepares transparent-only sends and all-funds unshielding', async () => {
    const transparentHarness = await harness()
    const transparentSession = await transparentHarness.host.openSession(
      openRequest(transparentHarness.seed)
    )
    try {
      expect(
        await transparentHarness.host.getTransparentAddress(
          transparentSession.sessionId
        )
      ).toMatchObject({
        address: TRANSPARENT_ADDRESS,
        metadata: { receiver: 'transparent', addressIndex: 0 }
      })
      const preview = await transparentHarness.host.prepareTransparentSend(
        transparentSession.sessionId,
        { to: TRANSPARENT_RECIPIENT, amountAtomic: '123000', memo: '=:b:1BoatSLRHtKNngkdXEeobR76b53LETtpyT:100/1/0' }
      )
      expect(transparentHarness.clients[1].calls.at(-1)).toEqual({
        method: 'prepare_transparent',
        params: {
          to: TRANSPARENT_RECIPIENT,
          amount_atomic: '123000',
          memo: '=:b:1BoatSLRHtKNngkdXEeobR76b53LETtpyT:100/1/0'
        }
      })
      expect(preview).toMatchObject({
        amountAtomic: '123000',
        feeAtomic: '15000',
        metadata: {
          receiverPolicy: 'transparent',
          sourceAddress: TRANSPARENT_ADDRESS,
          sourcePool: 'transparent'
        }
      })
      preview.payload.fill(0)
    } finally {
      transparentHarness.seed.fill(0)
      await transparentHarness.host.dispose()
    }

    const unshieldHarness = await harness()
    const unshieldSession = await unshieldHarness.host.openSession(
      openRequest(unshieldHarness.seed)
    )
    try {
      const preview = await unshieldHarness.host.prepareUnshield(
        unshieldSession.sessionId
      )
      expect(unshieldHarness.clients[1].calls.at(-1)).toEqual({
        method: 'prepare_unshield',
        params: {}
      })
      expect(preview).toMatchObject({
        amountAtomic: '119985000',
        feeAtomic: '15000',
        metadata: {
          receiverPolicy: 'transparent',
          sourceAddress: ADDRESS,
          destinationAddress: TRANSPARENT_ADDRESS,
          sourcePool: 'shielded',
          destinationPool: 'transparent'
        }
      })
      preview.payload.fill(0)
    } finally {
      unshieldHarness.seed.fill(0)
      await unshieldHarness.host.dispose()
    }
  })

  it('broadcasts the exact finalized mainnet transaction and persists its state', async () => {
    const h = await harness()
    const session = await h.host.openSession(
      openRequest(h.seed, 'zcash-mainnet')
    )
    const preview = await h.host.prepareSend(session.sessionId, {
      to: ADDRESS,
      amountAtomic: '1'
    })
    const finalized = await h.host.finalizePrepared(session.sessionId, {
      payload: preview.payload,
      payloadFormat: preview.payloadFormat,
      signedFormat: preview.signedFormat,
      expectedTransactionId: preview.transactionId
    })
    await expect(
      h.host.broadcast(session.sessionId, {
        encoded: finalized.encoded,
        format: finalized.format,
        expectedTransactionId: finalized.transactionId
      })
    ).resolves.toMatchObject({
      transactionId: TXID,
      acceptedAt: '2026-07-31T23:20:00.000Z'
    })
    expect(h.clients[1].calls.some((call) => call.method === 'broadcast')).toBe(
      true
    )
    expect(await decryptedState(h)).toEqual(BROADCAST_STATE)
    preview.payload.fill(0)
    finalized.encoded.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('expires previews and discards native prepared state', async () => {
    const h = await harness()
    const session = await h.host.openSession(openRequest(h.seed))
    const preview = await h.host.prepareSend(session.sessionId, {
      to: ADDRESS,
      amountAtomic: '1'
    })
    h.setNow(preview.expiresAtMs)
    await expect(
      h.host.finalizePrepared(session.sessionId, {
        payload: preview.payload,
        payloadFormat: preview.payloadFormat,
        signedFormat: preview.signedFormat,
        expectedTransactionId: preview.transactionId
      })
    ).rejects.toMatchObject({ code: 'preview_expired' })
    expect(h.clients[1].calls.at(-1)?.method).toBe('discard')
    preview.payload.fill(0)
    h.seed.fill(0)
    await h.host.dispose()
  })

  it('validates addresses offline and rejects a mismatched native handshake', async () => {
    const h = await harness()
    await expect(h.host.validateAddress('zcash-mainnet', ADDRESS)).resolves.toMatchObject({
      valid: true,
      normalizedAddress: ADDRESS
    })
    await expect(
      h.host.validateAddress('zcash-mainnet', 'not-an-address')
    ).resolves.toMatchObject({ valid: false })
    await expect(
      h.host.validateAddress(
        'zcash-mainnet',
        TRANSPARENT_ADDRESS,
        'transparent'
      )
    ).resolves.toMatchObject({
      valid: true,
      normalizedAddress: TRANSPARENT_ADDRESS,
      metadata: { receiverPolicy: 'transparent' }
    })
    h.seed.fill(0)
    await h.host.dispose()

    const mismatched = await harness({
      handshakeOverride: {
        protocolVersion: 1,
        chainId: 'zcash',
        engine: 'untrusted-engine',
        engineVersion: '5.0.0',
        engineCommit: ENGINE_COMMIT,
        hostMode: 'sidecar',
        networkAccess: 'proxy-only',
        supportedNetworks: ['zcash-mainnet']
      }
    })
    await expect(mismatched.host.handshake()).rejects.toBeInstanceOf(
      ChainAdapterError
    )
    expect(mismatched.clients[0].disposed).toBe(true)
    mismatched.seed.fill(0)
  })
})
