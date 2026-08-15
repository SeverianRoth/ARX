import { ChainAdapterError } from '../foundation/errors'

const INTEGER_KEYS = new Set([
  'Permission_id',
  'amount',
  'call_token_value',
  'call_value',
  'expiration',
  'fee_limit',
  'num',
  'permission_id',
  'ref_block_num',
  'timestamp',
  'token_id'
])

const INTEGER_TOKEN = /^-?(?:0|[1-9][0-9]*)$/u

/**
 * JavaScript's JSON parser rounds integers above 2^53. java-tron exposes
 * int64 values as JSON numbers, so node responses are parsed with every
 * integer token preserved as a decimal string. Chain code converts those
 * strings to bigint before arithmetic.
 */
export function parseTronJson(text: string): unknown {
  let transformed = ''
  let index = 0
  let inString = false
  let escaped = false

  while (index < text.length) {
    const character = text[index]
    if (inString) {
      transformed += character
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        inString = false
      }
      index += 1
      continue
    }
    if (character === '"') {
      inString = true
      transformed += character
      index += 1
      continue
    }
    if (character === '-' || (character >= '0' && character <= '9')) {
      let end = index + 1
      while (end < text.length && /[0-9.eE+-]/u.test(text[end])) end += 1
      const token = text.slice(index, end)
      transformed += INTEGER_TOKEN.test(token) ? JSON.stringify(token) : token
      index = end
      continue
    }
    transformed += character
    index += 1
  }

  try {
    return JSON.parse(transformed) as unknown
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TRON node returned malformed JSON',
      { cause: error }
    )
  }
}

function serialize(value: unknown, parentKey?: string): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new ChainAdapterError(
        'invalid_request',
        'TRON JSON numbers must be safe integers or exact decimal strings'
      )
    }
    return String(value)
  }
  if (typeof value === 'string') {
    if (parentKey && INTEGER_KEYS.has(parentKey) && INTEGER_TOKEN.test(value)) {
      return value
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serialize(item)).join(',')}]`
  }
  if (typeof value !== 'object') {
    throw new ChainAdapterError(
      'invalid_request',
      'TRON JSON contains an unsupported value'
    )
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ChainAdapterError(
      'invalid_request',
      'TRON JSON must contain plain objects'
    )
  }
  const object = value as Readonly<Record<string, unknown>>
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${serialize(object[key], key)}`)
    .join(',')}}`
}

/** Serializes known java-tron int64 fields as exact JSON number tokens. */
export function stringifyTronJson(value: unknown): string {
  return serialize(value)
}
