import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  RailgunScanRecovery,
  RAILGUN_SCAN_RETRY_DELAYS_MS
} from '../src/main/privacy/railgunScanRecovery'

afterEach(() => {
  vi.useRealTimers()
})

describe('RAILGUN incomplete-scan recovery', () => {
  it('retries the official scan with bounded backoff and then stops', async () => {
    vi.useFakeTimers()
    const retry = vi.fn(async () => 'incomplete' as const)
    const recovery = new RailgunScanRecovery(retry)

    recovery.noteIncomplete()
    for (const [index, delay] of RAILGUN_SCAN_RETRY_DELAYS_MS.entries()) {
      await vi.advanceTimersByTimeAsync(delay)
      expect(retry).toHaveBeenCalledTimes(index + 1)
    }
    await vi.runAllTimersAsync()
    expect(retry).toHaveBeenCalledTimes(RAILGUN_SCAN_RETRY_DELAYS_MS.length)
  })

  it('resets its budget after a successful scan', async () => {
    vi.useFakeTimers()
    const retry = vi
      .fn<() => Promise<'complete' | 'incomplete'>>()
      .mockResolvedValueOnce('complete')
      .mockResolvedValueOnce('incomplete')
    const recovery = new RailgunScanRecovery(retry, [100, 200])

    recovery.noteIncomplete()
    await vi.advanceTimersByTimeAsync(100)
    expect(recovery.attempt).toBe(0)

    recovery.noteIncomplete()
    await vi.advanceTimersByTimeAsync(100)
    expect(retry).toHaveBeenCalledTimes(2)
    expect(recovery.attempt).toBe(2)
  })

  it('cancels pending and stale retries when the worker stops', async () => {
    vi.useFakeTimers()
    let finish: ((value: 'incomplete') => void) | undefined
    const retry = vi.fn(
      () => new Promise<'incomplete'>((resolve) => { finish = resolve })
    )
    const recovery = new RailgunScanRecovery(retry, [100, 200])

    recovery.noteIncomplete()
    await vi.advanceTimersByTimeAsync(100)
    expect(retry).toHaveBeenCalledTimes(1)
    recovery.stop()
    finish?.('incomplete')
    await Promise.resolve()
    await vi.runAllTimersAsync()
    expect(retry).toHaveBeenCalledTimes(1)
  })
})
