/**
 * Serializes transaction lifecycle work for one EVM account on one network.
 *
 * A wallet send and a protocol swap use different services, but they still
 * consume the same account nonce sequence. Keeping the lock in a small shared
 * main-process object prevents either service from allocating and signing the
 * same nonce concurrently.
 */
export class EvmTransactionCoordinator {
  readonly #tails = new Map<string, Promise<void>>()

  async runExclusive<T>(
    networkId: string,
    owner: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const key = `${networkId}:${owner.toLowerCase()}`
    const previous = this.#tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(
      () => gate,
      () => gate
    )
    this.#tails.set(key, tail)

    await previous.catch(() => undefined)
    try {
      return await operation()
    } finally {
      release()
      if (this.#tails.get(key) === tail) this.#tails.delete(key)
    }
  }
}
