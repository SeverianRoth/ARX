import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessagePort } from 'node:worker_threads'

import type { RailgunWorkerNetworkResponse } from '../src/main/privacy/railgunProtocol'
import {
  installRailgunHTTPInterceptors,
  RailgunWorkerNetworkBridge
} from '../src/main/privacy/railgunWorkerNetwork'

class FakeWorkerPort {
  readonly messages: unknown[] = []
  readonly transfers: readonly ArrayBuffer[][] = []
  #listener?: (message: RailgunWorkerNetworkResponse) => void

  on(
    _event: 'message',
    listener: (message: RailgunWorkerNetworkResponse) => void
  ): this {
    this.#listener = listener
    return this
  }

  postMessage(value: unknown, transferList: readonly ArrayBuffer[] = []): void {
    this.messages.push(value)
    this.transfers.push(transferList)
  }

  respond(message: RailgunWorkerNetworkResponse): void {
    this.#listener?.(message)
  }
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('RAILGUN worker network interception', () => {
  it('serializes fetch through the parent bridge and transfers request bytes', async () => {
    const port = new FakeWorkerPort()
    const bridge = new RailgunWorkerNetworkBridge(port as unknown as MessagePort)
    const responsePromise = bridge.fetch('https://ppoi.fdi.network', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'stripped-by-parent'
      },
      body: '{"jsonrpc":"2.0"}'
    })
    await vi.waitFor(() => expect(port.messages).toHaveLength(1))
    const message = port.messages[0] as {
      id: number
      body: ArrayBuffer
      method: string
      url: string
    }
    expect(message).toMatchObject({
      method: 'POST',
      url: 'https://ppoi.fdi.network'
    })
    expect(new TextDecoder().decode(message.body)).toBe('{"jsonrpc":"2.0"}')
    expect(port.transfers[0]).toEqual([message.body])

    const responseBytes = new TextEncoder().encode('{"result":true}')
    port.respond({
      type: 'network-response',
      id: message.id,
      status: 200,
      statusText: 'OK',
      headers: [['content-type', 'application/json']],
      body: responseBytes.buffer.slice(
        responseBytes.byteOffset,
        responseBytes.byteOffset + responseBytes.byteLength
      )
    })
    const response = await responsePromise
    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe('{"result":true}')
  })

  it('propagates only sanitized parent errors and supports cancellation', async () => {
    const port = new FakeWorkerPort()
    const bridge = new RailgunWorkerNetworkBridge(port as unknown as MessagePort)
    const failed = bridge.fetch('https://ethereum-rpc.publicnode.com', {
      method: 'POST',
      body: '{}'
    })
    await vi.waitFor(() => expect(port.messages).toHaveLength(1))
    const failedMessage = port.messages[0] as { id: number }
    port.respond({
      type: 'network-response',
      id: failedMessage.id,
      error: 'RAILGUN proxied request failed'
    })
    await expect(failed).rejects.toThrow('RAILGUN proxied request failed')

    const controller = new AbortController()
    const canceled = bridge.fetch('https://ethereum-rpc.publicnode.com', {
      method: 'POST',
      body: '{}',
      signal: controller.signal
    })
    controller.abort(new Error('canceled'))
    await expect(canceled).rejects.toThrow('canceled')
  })

  it('patches global, GraphQL, Axios, and Ethers seams before SDK import', () => {
    const port = new FakeWorkerPort()
    const bridge = new RailgunWorkerNetworkBridge(port as unknown as MessagePort)
    const whatwg = { fetch: originalFetch }
    const axios = { defaults: { adapter: undefined as unknown } }
    const registerGetUrl = vi.fn()
    const modules: Record<string, unknown> = {
      '@whatwg-node/fetch': whatwg,
      axios,
      ethers: { FetchRequest: { registerGetUrl } }
    }
    const runtimeRequire = ((name: string) => modules[name]) as NodeRequire

    installRailgunHTTPInterceptors(runtimeRequire, bridge)

    expect(globalThis.fetch).toBe(bridge.fetch)
    expect(whatwg.fetch).toBe(bridge.fetch)
    expect(axios.defaults.adapter).toBe('fetch')
    expect(registerGetUrl).toHaveBeenCalledWith(bridge.getEthersUrl)
  })
})
