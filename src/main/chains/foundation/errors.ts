export const CHAIN_ERROR_CODES = [
  'unsupported',
  'invalid_request',
  'invalid_address',
  'invalid_amount',
  'insufficient_balance',
  'fee_unavailable',
  'stale_state',
  'preview_expired',
  'preview_already_used',
  'network_blocked',
  'network_unavailable',
  'network_policy_violation',
  'chain_mismatch',
  'signer_unavailable',
  'signing_failed',
  'verification_failed',
  'broadcast_rejected',
  'internal'
] as const

export type ChainErrorCode = (typeof CHAIN_ERROR_CODES)[number]

export const CHAIN_OPERATIONS = [
  'derivePublicAccount',
  'validateAddress',
  'refreshBalances',
  'refreshHistory',
  'getReceiveAddress',
  'previewSend',
  'previewSweep',
  'broadcastPrepared'
] as const

export type ChainOperation = (typeof CHAIN_OPERATIONS)[number]

const RETRYABLE_CODES = new Set<ChainErrorCode>([
  'fee_unavailable',
  'stale_state',
  'network_unavailable'
])

export interface ChainAdapterErrorOptions {
  chainId?: string
  networkId?: string
  operation?: ChainOperation
  retryable?: boolean
  diagnostic?: string
  cause?: unknown
}

export interface PublicChainError {
  code: ChainErrorCode
  message: string
  retryable: boolean
  chainId?: string
  networkId?: string
  operation?: ChainOperation
}

function diagnosticFromCause(cause: unknown): string | undefined {
  if (cause instanceof Error) return cause.stack ?? cause.message
  if (typeof cause === 'string') return cause
  return undefined
}

/**
 * Stable adapter error exposed across chain implementations. `diagnostic` and
 * `cause` are main-process-only details; `toPublicError` deliberately omits
 * both so raw endpoint or transaction data cannot cross IPC by accident.
 */
export class ChainAdapterError extends Error {
  readonly code: ChainErrorCode
  readonly retryable: boolean
  readonly chainId?: string
  readonly networkId?: string
  readonly operation?: ChainOperation
  readonly diagnostic?: string

  constructor(
    code: ChainErrorCode,
    message: string,
    options: ChainAdapterErrorOptions = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ChainAdapterError'
    this.code = code
    this.retryable = options.retryable ?? RETRYABLE_CODES.has(code)
    this.chainId = options.chainId
    this.networkId = options.networkId
    this.operation = options.operation
    this.diagnostic = options.diagnostic ?? diagnosticFromCause(options.cause)
  }

  toPublicError(): PublicChainError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      chainId: this.chainId,
      networkId: this.networkId,
      operation: this.operation
    }
  }
}

export function isChainAdapterError(error: unknown): error is ChainAdapterError {
  return error instanceof ChainAdapterError
}

export function normalizeChainError(
  error: unknown,
  fallback: Omit<ChainAdapterErrorOptions, 'cause' | 'diagnostic'> & {
    code?: ChainErrorCode
    message?: string
  } = {}
): ChainAdapterError {
  if (isChainAdapterError(error)) return error
  return new ChainAdapterError(
    fallback.code ?? 'internal',
    fallback.message ?? 'The chain operation failed',
    {
      chainId: fallback.chainId,
      networkId: fallback.networkId,
      operation: fallback.operation,
      retryable: fallback.retryable,
      cause: error
    }
  )
}
