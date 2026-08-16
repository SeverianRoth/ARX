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

interface PendingCommand {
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
  readonly #pending = new Map<number, PendingCommand>()
  readonly #onStatus: (status: AnonymousRailgunStatus) => void
  #nextCommandId = 0
  #disposed = false
  #failed = false

  constructor(options: {
    readonly transport: NetworkTransport
    readonly rpcUrls: readonly string[]
    readonly workerEntryPath: string
    readonly onStatus: (status: AnonymousRailgunStatus) => void
  }) {
    this.#transport = options.transport
    this.#policy = new RailgunNetworkPolicy(options.rpcUrls)
    this.#onStatus = options.onStatus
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
    return this.#command('get-status', undefined, COMMAND_TIMEOUT_MS)
  }

  getShieldSignatureMessage(): Promise<string> {
    return this.#command(
      'get-shield-signature-message',
      undefined,
      COMMAND_TIMEOUT_MS
    )
  }

  refreshBalances(): Promise<AnonymousRailgunStatus> {
    return this.#command('refresh-balances', undefined, COMMAND_TIMEOUT_MS)
  }

  getPrivateHistory(): Promise<RailgunPrivateHistoryResult> {
    return this.#command('get-history', undefined, COMMAND_TIMEOUT_MS)
  }

  prepareShield(
    request: RailgunPrepareShieldRequest
  ): Promise<RailgunPreparedShield> {
    return this.#command('prepare-shield', request, COMMAND_TIMEOUT_MS)
  }

  getPrivateSwapAmounts(
    request: RailgunPrivateSwapAmountsRequest
  ): Promise<RailgunPrivateSwapAmounts> {
    return this.#command(
      'get-private-swap-amounts',
      request,
      COMMAND_TIMEOUT_MS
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
    return this.#command('get-unshield-amounts', request, COMMAND_TIMEOUT_MS)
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
      COMMAND_TIMEOUT_MS
    )
  }

  get isUsable(): boolean {
    return !this.#disposed && !this.#failed
  }

  reset(): Promise<void> {
    return this.#command('stop', undefined, 30_000)
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    try {
      await this.reset()
    } catch {
      // Termination below is the fail-closed fallback.
    }
    this.#disposed = true
    this.#rejectAll(new Error('Anonymous RAILGUN worker was disposed'))
    await this.#worker.terminate()
  }

  #command<T>(
    method: Extract<RailgunWorkerCommand, { type: 'command' }>['method'],
    payload: unknown,
    timeoutMs: number,
    transferList: readonly ArrayBuffer[] = []
  ): Promise<T> {
    if (this.#disposed) {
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
      const timer = setTimeout(() => {
        this.#fail(new Error(`Anonymous RAILGUN ${method} timed out`), true)
      }, timeoutMs)
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })
      try {
        this.#worker.postMessage(command, transferList)
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(id)
        const failure = safeWorkerError(error)
        reject(failure)
        this.#fail(failure, true)
      }
    })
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
    const pending = this.#pending.get(message.id)
    if (!pending) return
    this.#pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error) {
      pending.reject(new Error(message.error))
    } else {
      pending.resolve(message.result)
    }
  }

  async #handleNetworkRequest(
    request: RailgunWorkerNetworkRequest
  ): Promise<void> {
    const response = await performRailgunNetworkRequest(
      this.#transport,
      this.#policy,
      request
    )
    if (this.#disposed) return
    const transferList = response.body ? [response.body] : []
    this.#worker.postMessage(response, transferList)
  }

  #rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
  }

  #fail(error: Error, terminate: boolean): void {
    if (this.#failed) return
    this.#failed = true
    this.#rejectAll(error)
    if (terminate) void this.#worker.terminate()
  }
}
