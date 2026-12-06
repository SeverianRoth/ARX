import { Worker, type WorkerOptions } from 'node:worker_threads'

import type { NetworkTransport } from '../network/transport'
import {
  performRailgunNetworkRequest,
  RailgunNetworkPolicy
} from './railgunNetworkPolicy'
import type {
  AnonymousRailgunStatus,
  RailgunBroadcastPrivateTransactionRequest,
  RailgunBroadcastPrivateTransactionResult,
  RailgunPreparePrivateSwapRequest,
  RailgunPreparePrivateTransferRequest,
  RailgunPrepareShieldRequest,
  RailgunPrepareUnshieldRequest,
  RailgunPreparedPrivateTransaction,
  RailgunPreparedShield,
  RailgunPrivateHistoryResult,
  RailgunPrivateSwapAmounts,
  RailgunPrivateSwapAmountsRequest,
  RailgunPrivateSwapEstimate,
  RailgunPrivateSwapEstimateRequest,
  RailgunPrivateTransferEstimate,
  RailgunPrivateTransferEstimateRequest,
  RailgunRelayAdaptReceiptRequest,
  RailgunRelayAdaptReceiptResult,
  RailgunUnshieldAmounts,
  RailgunUnshieldAmountsRequest,
  RailgunUnshieldCostEstimate,
  RailgunUnshieldCostEstimateRequest,
  RailgunUnshieldEstimate,
  RailgunUnshieldEstimateRequest,
  RailgunWorkerCommand,
  RailgunWorkerEvent,
  RailgunWorkerInitializeRequest,
  RailgunWorkerNetworkRequest
} from './railgunProtocol'

export const RAILGUN_INITIALIZE_TIMEOUT_MS = 30 * 60_000
const COMMAND_TIMEOUT_MS = 2 * 60_000
const PROOF_TIMEOUT_MS = 45 * 60_000
const BROADCAST_TIMEOUT_MS = 4 * 60_000
const DISPOSE_RESET_GRACE_MS = 3_000

type RailgunWorkerCommandMethod = Extract<
  RailgunWorkerCommand,
  { type: 'command' }
>['method']

const READ_ONLY_COMMAND_METHODS: ReadonlySet<string> = new Set([
  'get-status',
  'refresh-balances',
  'get-history',
  'get-withdrawal-activity'
])

interface QueuedCommand {
  readonly id: number
  readonly method: RailgunWorkerCommandMethod
  readonly command: RailgunWorkerCommand
  readonly timeoutMs: number
  readonly transferList: readonly ArrayBuffer[]
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  queueTimer?: ReturnType<typeof setTimeout>
}

interface ActiveCommand {
  readonly id: number
  readonly method: RailgunWorkerCommandMethod
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type InitializeInput = Omit<RailgunWorkerInitializeRequest, 'entropy'> & {
  readonly entropy: Uint8Array
}

export function railgunWorkerBootstrapOptions(): WorkerOptions {
  // RAILGUN's pinned `web-worker` dependency checks `isMainThread` and then
  // destructures `workerData` before it can fall back to its nested-worker
  // implementation. ARX deliberately runs the whole SDK in an outer worker,
  // so provide a non-secret empty object for that compatibility check.
  return { workerData: {} }
}

function safeWorkerError(error: unknown): Error {
  const value = error instanceof Error ? error.message : String(error)
  return new Error(
    value
      .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
      .replaceAll(/\s+/gu, ' ')
      .trim()
      .slice(0, 240) || 'Anonymous RAILGUN worker failed'
  )
}

export function copyEntropyForRailgunWorker(entropy: Uint8Array): {
  readonly bytes: Uint8Array
  readonly buffer: ArrayBuffer
  wipe(): void
} {
  if (![16, 20, 24, 28, 32].includes(entropy.byteLength)) {
    throw new Error('Anonymous recovery entropy has an invalid BIP39 length')
  }
  const bytes = Uint8Array.from(entropy)
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer
  bytes.fill(0)
  const transferable = new Uint8Array(buffer)
  return {
    bytes: transferable,
    buffer,
    wipe(): void {
      if (transferable.byteLength > 0) transferable.fill(0)
    }
  }
}

export class RailgunWorkerClient {
  readonly #worker: Worker
  readonly #transport: NetworkTransport
  readonly #policy: RailgunNetworkPolicy
  readonly #commandQueue: QueuedCommand[] = []
  readonly #inFlightNetwork = new Map<number, AbortController>()
  readonly #onStatus: (status: AnonymousRailgunStatus) => void
  readonly #commandTimeoutMs: number
  readonly #disposeGraceMs: number
  #activeCommand: ActiveCommand | null = null
  #disposeStopCommand: ActiveCommand | null = null
  #disposePromise: Promise<void> | undefined
  #nextCommandId = 0
  #disposing = false
  #disposed = false
  #failed = false

  constructor(options: {
    readonly transport: NetworkTransport
    readonly rpcUrls: readonly string[]
    readonly workerEntryPath: string
    readonly onStatus: (status: AnonymousRailgunStatus) => void
    readonly commandTimeoutMs?: number
    readonly disposeGraceMs?: number
  }) {
    this.#transport = options.transport
    this.#policy = new RailgunNetworkPolicy(options.rpcUrls)
    this.#onStatus = options.onStatus
    this.#commandTimeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS
    this.#disposeGraceMs = options.disposeGraceMs ?? DISPOSE_RESET_GRACE_MS
    this.#worker = new Worker(
      options.workerEntryPath,
      railgunWorkerBootstrapOptions()
    )
    this.#worker.on('message', (message: RailgunWorkerEvent) => {
      this.#handleMessage(message)
    })
    this.#worker.once('error', (error) => {
      this.#fail(safeWorkerError(error), false)
    })
    this.#worker.once('exit', (code) => {
      if (!this.#disposed) {
        this.#failed = true
        this.#abortAllNetworkRequests()
        this.#rejectAll(
          new Error(`Anonymous RAILGUN worker exited with code ${code}`)
        )
      }
    })
  }

  initialize(input: InitializeInput): Promise<AnonymousRailgunStatus> {
    const transfer = copyEntropyForRailgunWorker(input.entropy)
    const payload: RailgunWorkerInitializeRequest = {
      ...input,
      entropy: transfer.buffer
    }
    return this.#command<AnonymousRailgunStatus>(
      'initialize',
      payload,
      RAILGUN_INITIALIZE_TIMEOUT_MS,
      [transfer.buffer]
    ).catch((error: unknown) => {
      transfer.wipe()
      throw error
    })
  }

  getStatus(): Promise<AnonymousRailgunStatus> {
    return this.#command('get-status', undefined, this.#commandTimeoutMs)
  }

  getShieldSignatureMessage(): Promise<string> {
    return this.#command(
      'get-shield-signature-message',
      undefined,
      this.#commandTimeoutMs
    )
  }

  refreshBalances(): Promise<AnonymousRailgunStatus> {
    return this.#command('refresh-balances', undefined, this.#commandTimeoutMs)
  }

  getPrivateHistory(): Promise<RailgunPrivateHistoryResult> {
    return this.#command('get-history', undefined, this.#commandTimeoutMs)
  }

  prepareShield(
    request: RailgunPrepareShieldRequest
  ): Promise<RailgunPreparedShield> {
    return this.#command('prepare-shield', request, this.#commandTimeoutMs)
  }

  getPrivateSwapAmounts(
    request: RailgunPrivateSwapAmountsRequest
  ): Promise<RailgunPrivateSwapAmounts> {
    return this.#command(
      'get-private-swap-amounts',
      request,
      this.#commandTimeoutMs
    )
  }

  estimatePrivateSwap(
    request: RailgunPrivateSwapEstimateRequest
  ): Promise<RailgunPrivateSwapEstimate> {
    return this.#command('estimate-private-swap', request, PROOF_TIMEOUT_MS)
  }

  preparePrivateSwap(
    request: RailgunPreparePrivateSwapRequest
  ): Promise<RailgunPreparedPrivateTransaction> {
    return this.#command('prepare-private-swap', request, PROOF_TIMEOUT_MS)
  }

  estimatePrivateTransfer(
    request: RailgunPrivateTransferEstimateRequest
  ): Promise<RailgunPrivateTransferEstimate> {
    return this.#command(
      'estimate-private-transfer',
      request,
      PROOF_TIMEOUT_MS
    )
  }

  preparePrivateTransfer(
    request: RailgunPreparePrivateTransferRequest
  ): Promise<RailgunPreparedPrivateTransaction> {
    return this.#command(
      'prepare-private-transfer',
      request,
      PROOF_TIMEOUT_MS
    )
  }

  estimateUnshield(
    request: RailgunUnshieldEstimateRequest
  ): Promise<RailgunUnshieldEstimate> {
    return this.#command('estimate-unshield', request, PROOF_TIMEOUT_MS)
  }

  getUnshieldAmounts(
    request: RailgunUnshieldAmountsRequest
  ): Promise<RailgunUnshieldAmounts> {
    return this.#command('get-unshield-amounts', request, this.#commandTimeoutMs)
  }

  estimateUnshieldCost(
    request: RailgunUnshieldCostEstimateRequest
  ): Promise<RailgunUnshieldCostEstimate> {
    return this.#command('estimate-unshield-cost', request, PROOF_TIMEOUT_MS)
  }

  prepareUnshield(
    request: RailgunPrepareUnshieldRequest
  ): Promise<RailgunPreparedPrivateTransaction> {
    return this.#command('prepare-unshield', request, PROOF_TIMEOUT_MS)
  }

  broadcastPrivateTransaction(
    request: RailgunBroadcastPrivateTransactionRequest
  ): Promise<RailgunBroadcastPrivateTransactionResult> {
    return this.#command(
      'broadcast-private-transaction',
      request,
      BROADCAST_TIMEOUT_MS
    )
  }

  validateRelayAdaptReceipt(
    request: RailgunRelayAdaptReceiptRequest
  ): Promise<RailgunRelayAdaptReceiptResult> {
    return this.#command(
      'validate-relay-adapt-receipt',
      request,
      this.#commandTimeoutMs
    )
  }

  get isUsable(): boolean {
    return !this.#disposing && !this.#disposed && !this.#failed
  }

  reset(): Promise<void> {
    return this.#command('stop', undefined, 30_000)
  }

  dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise
    if (this.#disposed) return Promise.resolve()
    this.#disposing = true
    this.#disposePromise = (async () => {
      this.#abortAllNetworkRequests()
      if (!this.#failed) {
        try {
          await this.#sendGracefulStop(this.#disposeGraceMs)
        } catch {
          // Termination below is the fail-closed fallback.
        }
      }
      this.#disposed = true
      this.#abortAllNetworkRequests()
      this.#rejectAll(new Error('Anonymous RAILGUN worker was disposed'))
      await this.#worker.terminate()
    })()
    return this.#disposePromise
  }

  #sendGracefulStop(graceMs: number): Promise<void> {
    const id = ++this.#nextCommandId
    const command: RailgunWorkerCommand = {
      type: 'command',
      id,
      method: 'stop'
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#disposeStopCommand?.id === id) {
          this.#disposeStopCommand = null
        }
        reject(new Error('Anonymous RAILGUN stop timed out during dispose'))
      }, graceMs)
      this.#disposeStopCommand = {
        id,
        method: 'stop',
        resolve: () => resolve(),
        reject,
        timer
      }
      try {
        this.#worker.postMessage(command)
      } catch (error) {
        clearTimeout(timer)
        this.#disposeStopCommand = null
        reject(safeWorkerError(error))
      }
    })
  }

  #command<T>(
    method: RailgunWorkerCommandMethod,
    payload: unknown,
    timeoutMs: number,
    transferList: readonly ArrayBuffer[] = []
  ): Promise<T> {
    if (this.#disposed || this.#disposing) {
      return Promise.reject(new Error('Anonymous RAILGUN worker is disposed'))
    }
    if (this.#failed) {
      return Promise.reject(new Error('Anonymous RAILGUN worker is unavailable'))
    }
    const id = ++this.#nextCommandId
    const command = {
      type: 'command',
      id,
      method,
      ...(payload === undefined ? {} : { payload })
    } as RailgunWorkerCommand
    return new Promise<T>((resolve, reject) => {
      const queued: QueuedCommand = {
        id,
        method,
        command,
        timeoutMs,
        transferList,
        resolve: (value) => resolve(value as T),
        reject
      }
      if (!this.#activeCommand) {
        this.#dispatch(queued)
        return
      }
      if (READ_ONLY_COMMAND_METHODS.has(method)) {
        queued.queueTimer = setTimeout(() => {
          const index = this.#commandQueue.indexOf(queued)
          if (index >= 0) this.#commandQueue.splice(index, 1)
          // Reject only this queued read-only poll without terminating the
          // active proof or broadcast running in the worker thread.
          reject(new Error(`Anonymous RAILGUN ${method} timed out`))
        }, timeoutMs)
      }
      this.#commandQueue.push(queued)
    })
  }

  #dispatch(entry: QueuedCommand): void {
    if (entry.queueTimer !== undefined) {
      clearTimeout(entry.queueTimer)
      entry.queueTimer = undefined
    }
    const timer = setTimeout(() => {
      this.#fail(new Error(`Anonymous RAILGUN ${entry.method} timed out`), true)
    }, entry.timeoutMs)
    this.#activeCommand = {
      id: entry.id,
      method: entry.method,
      resolve: entry.resolve,
      reject: entry.reject,
      timer
    }
    try {
      this.#worker.postMessage(entry.command, entry.transferList)
    } catch (error) {
      clearTimeout(timer)
      this.#activeCommand = null
      const failure = safeWorkerError(error)
      entry.reject(failure)
      this.#fail(failure, true)
    }
  }

  #dispatchNext(): void {
    if (this.#activeCommand || this.#disposed || this.#disposing || this.#failed) {
      return
    }
    const next = this.#commandQueue.shift()
    if (!next) return
    this.#dispatch(next)
  }

  #handleMessage(message: RailgunWorkerEvent): void {
    if (message.type === 'event') {
      this.#onStatus(structuredClone(message.status))
      return
    }
    if (message.type === 'network-request') {
      void this.#handleNetworkRequest(message)
      return
    }
    if (message.type === 'network-abort') {
      const controller = this.#inFlightNetwork.get(message.id)
      if (controller) {
        this.#inFlightNetwork.delete(message.id)
        controller.abort(new Error('RAILGUN request was canceled'))
      }
      return
    }
    if (this.#disposeStopCommand?.id === message.id) {
      const pendingStop = this.#disposeStopCommand
      this.#disposeStopCommand = null
      clearTimeout(pendingStop.timer)
      if (message.error) {
        pendingStop.reject(new Error(message.error))
      } else {
        pendingStop.resolve(message.result)
      }
      return
    }
    const active = this.#activeCommand
    if (!active || active.id !== message.id) return
    this.#activeCommand = null
    clearTimeout(active.timer)
    if (message.error) {
      active.reject(new Error(message.error))
    } else {
      active.resolve(message.result)
    }
    this.#dispatchNext()
  }

  async #handleNetworkRequest(
    request: RailgunWorkerNetworkRequest
  ): Promise<void> {
    if (this.#disposed || this.#disposing || this.#failed) return
    const controller = new AbortController()
    this.#inFlightNetwork.set(request.id, controller)
    try {
      const response = await performRailgunNetworkRequest(
        this.#transport,
        this.#policy,
        request,
        controller.signal
      )
      if (
        this.#disposed ||
        this.#disposing ||
        this.#failed ||
        controller.signal.aborted
      ) {
        return
      }
      const transferList = response.body ? [response.body] : []
      this.#worker.postMessage(response, transferList)
    } finally {
      if (this.#inFlightNetwork.get(request.id) === controller) {
        this.#inFlightNetwork.delete(request.id)
      }
    }
  }

  #abortAllNetworkRequests(): void {
    for (const controller of this.#inFlightNetwork.values()) {
      controller.abort(new Error('Anonymous RAILGUN worker stopped'))
    }
    this.#inFlightNetwork.clear()
  }

  #rejectAll(error: Error): void {
    if (this.#disposeStopCommand) {
      clearTimeout(this.#disposeStopCommand.timer)
      this.#disposeStopCommand.reject(error)
      this.#disposeStopCommand = null
    }
    if (this.#activeCommand) {
      clearTimeout(this.#activeCommand.timer)
      this.#activeCommand.reject(error)
      this.#activeCommand = null
    }
    for (const queued of this.#commandQueue.splice(0)) {
      if (queued.queueTimer !== undefined) {
        clearTimeout(queued.queueTimer)
        queued.queueTimer = undefined
      }
      queued.reject(error)
    }
  }

  #fail(error: Error, terminate: boolean): void {
    if (this.#failed) return
    this.#failed = true
    this.#abortAllNetworkRequests()
    this.#rejectAll(error)
    if (terminate) void this.#worker.terminate()
  }
}
