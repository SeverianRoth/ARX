import {
  cctpV2FastExecutorRoute,
  cctpV2StandardExecutorRoute,
  registerArxCctpExecutorPlatforms
} from '../src/main/swap/cctpExecutorUpstream'
import { describe, expect, it } from 'vitest'

describe('official CCTP Executor package boundary', () => {
  it('loads the maintained standard and fast automatic route factories', () => {
    registerArxCctpExecutorPlatforms()
    const standard = cctpV2StandardExecutorRoute()
    const fast = cctpV2FastExecutorRoute()
    expect(standard.meta.name).toBe('CCTPv2StandardExecutorRoute')
    expect(fast.meta.name).toBe('CCTPv2FastExecutorRoute')
    expect(standard.IS_AUTOMATIC).toBe(true)
    expect(fast.IS_AUTOMATIC).toBe(true)
  })
})
