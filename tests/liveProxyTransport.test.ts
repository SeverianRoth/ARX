import { describe, expect, it } from 'vitest'

import { normalizeLiveProxyRequestHeaders } from './helpers/liveProxyTransport'

describe('live SOCKS transport request normalization', () => {
  it('retains Fetch Headers before handing a request to node:https', () => {
    const headers = new Headers({
      accept: 'application/json',
      'content-type': 'application/json'
    })
    expect(normalizeLiveProxyRequestHeaders(headers)).toEqual({
      accept: 'application/json',
      'content-type': 'application/json'
    })
  })
})
