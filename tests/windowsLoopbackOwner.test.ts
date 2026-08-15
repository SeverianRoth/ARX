import { describe, expect, it } from 'vitest'

import { parseWindowsLoopbackListenerPids } from '../src/main/network/windowsLoopbackOwner'

describe('Windows loopback listener ownership parser', () => {
  it('selects only the exact IPv4 loopback listener and deduplicates its PID', () => {
    const output = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:41337        0.0.0.0:0              LISTENING       2718',
      '  TCP    127.0.0.1:41337        127.0.0.1:50000        ESTABLISHED     2718',
      '  TCP    0.0.0.0:41337          0.0.0.0:0              LISTENING       99',
      '  TCP    [::1]:41337            [::]:0                 LISTENING       100',
      '  TCP    127.0.0.1:41338        0.0.0.0:0              LISTENING       101',
      '  TCP    127.0.0.1:41337        0.0.0.0:0              LISTENING       2718'
    ].join('\r\n')

    expect(parseWindowsLoopbackListenerPids(output, 41_337)).toEqual([2718])
  })

  it('returns every conflicting listener owner for fail-closed comparison', () => {
    const output = [
      'TCP 127.0.0.1:41337 0.0.0.0:0 LISTENING 20',
      'TCP 127.0.0.1:41337 0.0.0.0:0 LISTENING 10'
    ].join('\n')

    expect(parseWindowsLoopbackListenerPids(output, 41_337)).toEqual([10, 20])
  })
})
