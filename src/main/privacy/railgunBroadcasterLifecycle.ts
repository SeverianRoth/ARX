export const RAILGUN_BROADCASTER_RETRY_DELAYS_MS = Object.freeze([
  1_000,
  3_000,
  10_000,
  30_000,
  60_000
])

type RailgunBroadcasterRecoveryKind = 'start' | 'reconnect'

interface RailgunBroadcasterLifecycleOptions {
  readonly isActive: () => boolean
  readonly isStarted: () => boolean
  readonly start: () => Promise<void>
  readonly reconnect: () => Promise<void>
  readonly stop: () => Promise<void>
  readonly onFailure?: (
    error: unknown,
    kind: RailgunBroadcasterRecoveryKind
  ) => void
  readonly retryDelaysMs?: readonly number[]
}

/**
 * Supervises the official Waku broadcaster client without replacing its
 * routing, fee cache, peer selection, or transaction transport. The upstream
 * client retries an established session, but a failed initial start remains
 * stopped forever. This wrapper adds one single-flight start/reconnect lane and
 * bounded backoff while the owning RAILGUN worker context is alive.
 */
export class RailgunBroadcasterLifecycle {
  readonly #options: RailgunBroadcasterLifecycleOptions
  readonly #retryDelaysMs: readonly number[]
  #active = false
  #inFlight: Promise<void> | undefined
  #retryTimer: ReturnType<typeof setTimeout> | undefined
  #retryIndex = 0

  constructor(options: RailgunBroadcasterLifecycleOptions) {
    this.#options = options
    this.#retryDelaysMs =
      options.retryDelaysMs ?? RAILGUN_BROADCASTER_RETRY_DELAYS_MS
    if (
      this.#retryDelaysMs.length === 0 ||
      this.#retryDelaysMs.some(
        (delay) => !Number.isSafeInteger(delay) || delay < 0
      )
    ) {
      throw new Error('RAILGUN broadcaster retry schedule is invalid')
    }
  }

  activate(): void {
    if (this.#active) return
    this.#active = true
    void this.recoverNow().catch(() => undefined)
  }

  noteStatus(status: string | undefined): void {
    if (!this.#active || !this.#options.isActive()) return
    if (status === 'Connected' || status === 'AllUnavailable') {
      this.#retryIndex = 0
      this.#clearRetry()
      return
    }
    if (status === 'Connecting' || status === 'Searching') {
      // The official client has an active transport attempt. Do not tear it
      // down with an overlapping ARX retry while it is discovering fees.
      this.#clearRetry()
      return
    }
    if (
      status === 'Disconnected' ||
      status === 'Error' ||
      status === 'Unavailable'
    ) {
      this.scheduleRecovery()
    }
  }

  recoverNow(): Promise<void> {
    if (!this.#active || !this.#options.isActive()) {
      return Promise.reject(new Error('RAILGUN broadcaster lifecycle is stopped'))
    }
    if (this.#inFlight) return this.#inFlight
    this.#clearRetry()
    const kind: RailgunBroadcasterRecoveryKind = this.#options.isStarted()
      ? 'reconnect'
      : 'start'
    let failed = false
    let tracked: Promise<void>
    const attempt = (async () => {
      try {
        if (kind === 'start') await this.#options.start()
        else await this.#options.reconnect()
        if (
          this.#active &&
          this.#options.isActive() &&
          !this.#options.isStarted()
        ) {
          throw new Error('RAILGUN broadcaster did not start')
        }
      } catch (error) {
        failed = true
        this.#options.onFailure?.(error, kind)
        throw error
      }
    })()
    tracked = attempt.finally(() => {
      if (this.#inFlight === tracked) this.#inFlight = undefined
      if (failed) this.scheduleRecovery()
    })
    this.#inFlight = tracked
    return tracked
  }

  scheduleRecovery(): void {
    if (
      !this.#active ||
      !this.#options.isActive() ||
      this.#retryTimer ||
      this.#inFlight
    ) {
      return
    }
    const index = Math.min(this.#retryIndex, this.#retryDelaysMs.length - 1)
    const delay = this.#retryDelaysMs[index]!
    this.#retryIndex += 1
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      void this.recoverNow().catch(() => undefined)
    }, delay)
  }

  async deactivate(): Promise<void> {
    if (!this.#active && !this.#inFlight && !this.#retryTimer) {
      await this.#options.stop()
      return
    }
    this.#active = false
    this.#clearRetry()
    await this.#inFlight?.catch(() => undefined)
    await this.#options.stop()
  }

  #clearRetry(): void {
    if (!this.#retryTimer) return
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
  }
}
