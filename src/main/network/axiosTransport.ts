import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig
} from 'axios'

import type { NetworkTransport } from './transport'

const MAX_UPSTREAM_BODY_BYTES = 8 * 1024 * 1024

function requestUrl(config: AxiosRequestConfig): string {
  const url = axios.getUri(config)
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') {
    throw new AxiosError(
      'Upstream SDK requests must use HTTPS',
      AxiosError.ERR_BAD_REQUEST,
      config as InternalAxiosRequestConfig
    )
  }
  if (parsed.username || parsed.password) {
    throw new AxiosError(
      'Upstream SDK URLs must not contain credentials',
      AxiosError.ERR_BAD_REQUEST,
      config as InternalAxiosRequestConfig
    )
  }
  return parsed.toString()
}

function requestBody(data: unknown): RequestInit['body'] {
  if (data === undefined || data === null) return undefined
  if (
    typeof data === 'string' ||
    data instanceof URLSearchParams ||
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data)
  ) {
    return data as RequestInit['body']
  }
  throw new AxiosError(
    'Upstream SDK produced an unsupported request body',
    AxiosError.ERR_BAD_REQUEST
  )
}

function composeAbortSignal(
  signal: AbortSignal | undefined,
  timeout: number | undefined
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abort = (): void => controller.abort(signal?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const timeoutId =
    timeout && timeout > 0
      ? setTimeout(
          () => controller.abort(new Error('Upstream SDK request timed out')),
          timeout
        )
      : undefined
  return {
    signal: controller.signal,
    dispose: () => {
      if (timeoutId) clearTimeout(timeoutId)
      signal?.removeEventListener('abort', abort)
    }
  }
}

async function responseData(
  response: Response,
  responseType: AxiosRequestConfig['responseType']
): Promise<unknown> {
  if (responseType === 'stream') {
    throw new AxiosError(
      'Streaming SDK responses are not admitted by ARX',
      AxiosError.ERR_NOT_SUPPORT
    )
  }
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength > MAX_UPSTREAM_BODY_BYTES) {
    throw new AxiosError(
      'Upstream SDK response exceeded the ARX size limit',
      AxiosError.ERR_BAD_RESPONSE
    )
  }
  if (responseType === 'arraybuffer') return bytes
  if (responseType === 'blob') return new Blob([bytes])
  return new TextDecoder().decode(bytes)
}

export function createAxiosTransportAdapter(
  transport: NetworkTransport
): AxiosAdapter {
  return async (config): Promise<AxiosResponse> => {
    if (config.auth) {
      throw new AxiosError(
        'Credential-bearing upstream SDK requests are not admitted by ARX',
        AxiosError.ERR_BAD_REQUEST,
        config
      )
    }
    const url = requestUrl(config)
    const headers = AxiosHeaders.from(config.headers).toJSON(true)
    const abort = composeAbortSignal(
      config.signal as AbortSignal | undefined,
      config.timeout
    )
    try {
      const response = await transport.fetch(url, {
        method: (config.method ?? 'get').toUpperCase(),
        headers: headers as RequestInit['headers'],
        body: requestBody(config.data),
        redirect: 'error',
        credentials: 'omit',
        signal: abort.signal
      })
      const result: AxiosResponse = {
        data: await responseData(response, config.responseType),
        status: response.status,
        statusText: response.statusText,
        headers: AxiosHeaders.from(Object.fromEntries(response.headers.entries())),
        config,
        request: { url }
      }
      if (
        config.validateStatus &&
        !config.validateStatus(response.status)
      ) {
        throw new AxiosError(
          `Request failed with status code ${response.status}`,
          response.status >= 500
            ? AxiosError.ERR_BAD_RESPONSE
            : AxiosError.ERR_BAD_REQUEST,
          config,
          result.request,
          result
        )
      }
      return result
    } catch (error) {
      if (error instanceof AxiosError) throw error
      if (abort.signal.aborted) {
        const wrapped = new AxiosError(
          'Upstream SDK request was canceled or timed out',
          AxiosError.ETIMEDOUT,
          config,
          undefined,
          undefined
        )
        wrapped.cause =
          error instanceof Error ? error : new Error(String(error))
        throw wrapped
      }
      throw AxiosError.from(
        error,
        AxiosError.ERR_NETWORK,
        config
      )
    } finally {
      abort.dispose()
    }
  }
}

/**
 * Several official route plugins import Axios' default singleton and do not
 * expose transport injection. Installing this adapter once keeps those exact
 * plugins while enforcing ARX's fail-closed SOCKS transport globally.
 */
export function installAxiosNetworkTransport(
  transport: NetworkTransport
): void {
  axios.defaults.adapter = createAxiosTransportAdapter(transport)
}
