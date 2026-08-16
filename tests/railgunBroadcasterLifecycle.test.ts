import { afterEach, describe, expect, it, vi } from 'vitest'

import { RailgunBroadcasterLifecycle } from '../src/main/privacy/railgunBroadcasterLifecycle'

afterEach(() => {
  vi.useRealTimers()
})

describe('RAILGUN broadcaster lifecycle recovery', () => {
  it('recovers a rejected initial start without restarting the wallet worker', async () => {
    vi.useFakeTimers()
    let started = false
    const start = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('temporary peer failure'))
      .mockImplementationOnce(async () => {
        started = true
      })
    const lifecycle = new RailgunBroadcasterLifecycle({
      isActive: () => true,
      isStarted: () => started,
      start,
      reconnect: vi.fn(async () => undefined),
      stop: vi.fn(async () => {
        started = false
      }),
      retryDelaysMs: [10]
    })

    lifecycle.activate()
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(10)

    expect(start).toHaveBeenCalledTimes(2)
    expect(started).toBe(true)
  })

  it('shares one recovery attempt across concurrent operation requests', async () => {
    let started = false
    let finish: () => void = () => undefined
    const pending = new Promise<void>((resolve) => {
      finish = () => {
        started = true
        resolve()
      }
    })
    const start = vi.fn(() => pending)
    const lifecycle = new RailgunBroadcasterLifecycle({
      isActive: () => true,
      isStarted: () => started,
      start,
      reconnect: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    })

    lifecycle.activate()
    const first = lifecycle.recoverNow()
    const second = lifecycle.recoverNow()
    expect(first).toBe(second)
    expect(start).toHaveBeenCalledOnce()
    finish()
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined
    ])
  })

  it('uses the official reconnect path for an established failed session', async () => {
    let active = true
    let started = true
    const reconnect = vi.fn(async () => undefined)
    const stop = vi.fn(async () => {
      started = false
    })
    const lifecycle = new RailgunBroadcasterLifecycle({
      isActive: () => active,
      isStarted: () => started,
      start: vi.fn(async () => undefined),
      reconnect,
      stop
    })

    lifecycle.activate()
    await lifecycle.recoverNow()
    expect(reconnect).toHaveBeenCalledOnce()
    lifecycle.noteStatus('Error')
    await lifecycle.recoverNow()
    expect(reconnect).toHaveBeenCalledTimes(2)
    active = false
    await lifecycle.deactivate()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('cancels scheduled recovery and cleans partial state when stopped', async () => {
    vi.useFakeTimers()
    let active = true
    const start = vi.fn(async () => {
      throw new Error('temporary peer failure')
    })
    const stop = vi.fn(async () => undefined)
    const lifecycle = new RailgunBroadcasterLifecycle({
      isActive: () => active,
      isStarted: () => false,
      start,
      reconnect: vi.fn(async () => undefined),
      stop,
      retryDelaysMs: [10]
    })

    lifecycle.activate()
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    active = false
    await lifecycle.deactivate()
    await vi.advanceTimersByTimeAsync(100)

    expect(start).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('treats AllUnavailable as a healthy transport instead of reconnecting', async () => {
    vi.useFakeTimers()
    let started = false
    const start = vi.fn(async () => {
      started = true
    })
    const reconnect = vi.fn(async () => undefined)
    const lifecycle = new RailgunBroadcasterLifecycle({
      isActive: () => true,
      isStarted: () => started,
      start,
      reconnect,
      stop: vi.fn(async () => undefined),
      retryDelaysMs: [10]
    })

    lifecycle.activate()
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    lifecycle.noteStatus('AllUnavailable')
    await vi.advanceTimersByTimeAsync(100)

    expect(reconnect).not.toHaveBeenCalled()
  })
})
