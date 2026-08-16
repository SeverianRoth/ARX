export const RAILGUN_SCAN_RETRY_DELAYS_MS = Object.freeze([
  1_000,
  3_000,
  10_000,
  30_000,
  60_000
] as const)

export type RailgunScanRetryOutcome =
  | 'complete'
  | 'incomplete'
  | 'stopped'

/**
 * Bounded recovery around the official RAILGUN incremental scan. The SDK
 * intentionally reports transient provider failures as `Incomplete` instead
 * of rejecting `refreshBalances`, so the caller must explicitly retry that
 * maintained scan entry point.
 */
export class RailgunScanRecovery {
  readonly #retry: () => Promise<RailgunScanRetryOutcome>
  readonly #delays: readonly number[]
  #attempt = 0
  #generation = 0
  #active = true
  #running = false
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    retry: () => Promise<RailgunScanRetryOutcome>,
    delays: readonly number[] = RAILGUN_SCAN_RETRY_DELAYS_MS
  ) {
    if (
      delays.length === 0 ||
      delays.some(
        (delay) => !Number.isSafeInteger(delay) || delay < 0 || delay > 300_000
      )
    ) {
      throw new Error('RAILGUN scan retry delays are invalid')
    }
    this.#retry = retry
    this.#delays = [...delays]
  }

  get attempt(): number {
    return this.#attempt
  }

  reset(): void {
    this.#generation += 1
    this.#cancelTimer()
    this.#attempt = 0
    this.#running = false
    this.#active = true
  }

  stop(): void {
    this.#generation += 1
    this.#cancelTimer()
    this.#attempt = 0
    this.#running = false
    this.#active = false
  }

  noteComplete(): void {
    if (!this.#active) return
    this.#cancelTimer()
    this.#attempt = 0
  }

  noteIncomplete(): void {
    if (
      !this.#active ||
      this.#running ||
      this.#timer !== undefined ||
      this.#attempt >= this.#delays.length
    ) {
      return
    }
    const generation = this.#generation
    const delay = this.#delays[this.#attempt]!
    this.#attempt += 1
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      if (!this.#active || generation !== this.#generation) return
      this.#running = true
      void this.#retry().then(
        (outcome) => this.#finish(generation, outcome),
        () => this.#finish(generation, 'incomplete')
      )
    }, delay)
  }

  #finish(generation: number, outcome: RailgunScanRetryOutcome): void {
    if (!this.#active || generation !== this.#generation) return
    this.#running = false
    if (outcome === 'complete') {
      this.noteComplete()
      return
    }
    if (outcome === 'incomplete') {
      this.noteIncomplete()
      return
    }
    this.stop()
  }

  #cancelTimer(): void {
    if (this.#timer === undefined) return
    clearTimeout(this.#timer)
    this.#timer = undefined
  }
}
