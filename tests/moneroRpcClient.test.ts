import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import {
  MONERO_RPC_MAX_TIMEOUT_MS,
  MoneroRpcError,
  MoneroWalletRpcClient,
  moneroRpcInteger
} from '../src/main/chains/monero/rpcClient'

const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => server.close(() => resolve()))
    )
  )
})

function md5(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex')
}

function digestFields(header: string): Map<string, string> {
  if (!header.startsWith('Digest ')) throw new Error('Missing Digest header')
  const fields = new Map<string, string>()
  const pattern = /([a-zA-Z0-9_-]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/gu
  for (const match of header.slice(7).matchAll(pattern)) {
    fields.set(match[1].toLowerCase(), match[2] ?? match[3] ?? '')
  }
  return fields
}

function verifyDigest(input: {
  header: string
  username: string
  password: string
  realm: string
  nonce: string
  algorithm: 'MD5' | 'MD5-sess'
  expectedNonceCount: string
}): void {
  const fields = digestFields(input.header)
  expect(fields.get('username')).toBe(input.username)
  expect(fields.get('realm')).toBe(input.realm)
  expect(fields.get('nonce')).toBe(input.nonce)
  expect(fields.get('uri')).toBe('/json_rpc')
  expect(fields.get('qop')).toBe('auth')
  expect(fields.get('nc')).toBe(input.expectedNonceCount)
  expect(fields.get('algorithm')?.toLowerCase()).toBe(
    input.algorithm.toLowerCase()
  )
  const cnonce = fields.get('cnonce') ?? ''
  expect(cnonce).toMatch(/^[a-f0-9]{32}$/u)
  const baseHa1 = md5(`${input.username}:${input.realm}:${input.password}`)
  const ha1 =
    input.algorithm === 'MD5-sess'
      ? md5(`${baseHa1}:${input.nonce}:${cnonce}`)
      : baseHa1
  const ha2 = md5('POST:/json_rpc')
  expect(fields.get('response')).toBe(
    md5(
      `${ha1}:${input.nonce}:${input.expectedNonceCount}:${cnonce}:auth:${ha2}`
    )
  )
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const combined = Buffer.concat(chunks)
  try {
    return combined.toString('utf8')
  } finally {
    combined.fill(0)
    for (const chunk of chunks) chunk.fill(0)
  }
}

async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
): Promise<number> {
  const server = createServer((request, response) => {
    void handler(request, response).catch((error) => {
      response.destroy(error instanceof Error ? error : new Error(String(error)))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  return address.port
}

function json(response: ServerResponse, value: string): void {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(value)
}

describe('Monero loopback RPC client', () => {
  it('admits a bounded long-running wallet refresh timeout', async () => {
    const port = await listen(async (request, response) => {
      await body(request)
      json(response, '{"jsonrpc":"2.0","id":"arx-1","result":{"blocks_fetched":1}}')
    })
    const client = new MoneroWalletRpcClient(port, 'arx-test', 'local-secret')

    await expect(
      client.call<{ blocks_fetched: string }>(
        'refresh',
        {},
        20 * 60_000
      )
    ).resolves.toEqual({ blocks_fetched: '1' })
    await expect(
      client.call('refresh', {}, MONERO_RPC_MAX_TIMEOUT_MS + 1)
    ).rejects.toThrow('Monero wallet RPC timeout is invalid')
  })

  it('authenticates with RFC 7616 and preserves uint64 response integers', async () => {
    const realm = 'monero-rpc'
    const nonce = 'fixed-nonce'
    const username = 'arx-test'
    const password = 'local-secret'
    let requests = 0
    const port = await listen(async (request, response) => {
      requests += 1
      const requestBody = await body(request)
      expect(request.url).toBe('/json_rpc')
      expect(request.method).toBe('POST')
      expect(requestBody).not.toContain(password)
      if (!request.headers.authorization) {
        response.writeHead(401, {
          'www-authenticate':
            `Digest realm="${realm}", nonce="${nonce}", ` +
            'opaque="opaque-value", algorithm=MD5, qop="auth,auth-int"'
        })
        response.end()
        return
      }
      verifyDigest({
        header: request.headers.authorization,
        username,
        password,
        realm,
        nonce,
        algorithm: 'MD5',
        expectedNonceCount: requests === 2 ? '00000001' : '00000002'
      })
      expect(request.headers.authorization).not.toContain(password)
      const id = requests === 2 ? 'arx-1' : 'arx-2'
      if (requests === 2) {
        expect(requestBody).toContain('"height":18446744073709551615')
        json(
          response,
          `{"jsonrpc":"2.0","id":"${id}","result":` +
            '{"height":18446744073709551615,"delta":-42,"text":"123"}}'
        )
      } else {
        json(response, `{"jsonrpc":"2.0","id":"${id}","result":{"ok":true}}`)
      }
    })
    const client = new MoneroWalletRpcClient(port, username, password)

    await expect(
      client.call<{ height: string; delta: string; text: string }>('get_height', {
        height: moneroRpcInteger('18446744073709551615')
      })
    ).resolves.toEqual({
      height: '18446744073709551615',
      delta: '-42',
      text: '123'
    })
    await expect(client.call<{ ok: boolean }>('store')).resolves.toEqual({
      ok: true
    })
    expect(requests).toBe(3)
  })

  it('supports MD5-sess and rejects unsupported digest policy', async () => {
    const username = 'arx-session'
    const password = 'session-secret'
    let authenticated = false
    const port = await listen(async (request, response) => {
      await body(request)
      if (!request.headers.authorization) {
        response.writeHead(401, {
          'www-authenticate':
            'Digest realm="wallet", nonce="nonce-2", algorithm=MD5-sess, qop="auth"'
        })
        response.end()
        return
      }
      verifyDigest({
        header: request.headers.authorization,
        username,
        password,
        realm: 'wallet',
        nonce: 'nonce-2',
        algorithm: 'MD5-sess',
        expectedNonceCount: '00000001'
      })
      authenticated = true
      json(response, '{"jsonrpc":"2.0","id":"arx-1","result":{"ok":true}}')
    })
    const client = new MoneroWalletRpcClient(port, username, password)
    await expect(client.call<{ ok: boolean }>('store')).resolves.toEqual({
      ok: true
    })
    expect(authenticated).toBe(true)

    const rejectedPort = await listen(async (request, response) => {
      await body(request)
      response.writeHead(401, {
        'www-authenticate':
          'Digest realm="wallet", nonce="nonce-3", algorithm=SHA-256, qop="auth-int"'
      })
      response.end()
    })
    await expect(
      new MoneroWalletRpcClient(rejectedPort, 'user', 'pass').call('store')
    ).rejects.toThrow(/unsupported Digest challenge/u)
  })

  it('enforces exact integer, response, and sanitized RPC error boundaries', async () => {
    expect(moneroRpcInteger('18446744073709551615').value).toBe(
      '18446744073709551615'
    )
    for (const invalid of [
      '18446744073709551616',
      '99999999999999999999',
      '-1',
      '01',
      '1.5'
    ]) {
      expect(() => moneroRpcInteger(invalid)).toThrow(/uint64/u)
    }

    const errorPort = await listen(async (request, response) => {
      await body(request)
      json(
        response,
        '{"jsonrpc":"2.0","id":"arx-1","error":' +
          `{"code":-37,"message":${JSON.stringify(`bad\r\n\t${'x'.repeat(300)}`)}}}`
      )
    })
    const errorClient = new MoneroWalletRpcClient(errorPort, 'user', 'pass')
    const error = await errorClient.call('store').catch((caught) => caught)
    expect(error).toBeInstanceOf(MoneroRpcError)
    expect(error).toMatchObject({ rpcCode: -37 })
    expect((error as Error).message).not.toMatch(/[\r\n\t]/u)
    expect((error as Error).message).toHaveLength(240)

    const mismatchPort = await listen(async (request, response) => {
      await body(request)
      json(response, '{"jsonrpc":"2.0","id":"wrong","result":{}}')
    })
    await expect(
      new MoneroWalletRpcClient(mismatchPort, 'user', 'pass').call('store')
    ).rejects.toThrow(/mismatched response/u)

    const unusedPort = await listen(async (_request, response) => {
      response.end()
    })
    await expect(
      new MoneroWalletRpcClient(unusedPort, 'user', 'pass').call('store', {
        unsafe: Number.MAX_SAFE_INTEGER + 1
      })
    ).rejects.toThrow(/safe integers/u)
  })
})
