'use strict'

const MAX_CONVERSION_BYTES = 1024 * 1024

function checkedBuffer(value) {
  if (!Buffer.isBuffer(value)) {
    throw new TypeError('bigint-buffer expects a Buffer')
  }
  if (value.length > MAX_CONVERSION_BYTES) {
    throw new RangeError('bigint-buffer input exceeds the conversion limit')
  }
  return value
}

function checkedWidth(value) {
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_CONVERSION_BYTES
  ) {
    throw new RangeError('bigint-buffer width is outside the conversion limit')
  }
  return value
}

function checkedBigInt(value) {
  if (typeof value !== 'bigint') {
    throw new TypeError('bigint-buffer expects a bigint')
  }
  if (value < 0n) {
    throw new RangeError('bigint-buffer cannot encode a negative bigint')
  }
  return value
}

function toBigIntBE(value) {
  const buffer = checkedBuffer(value)
  if (buffer.length === 0) return 0n
  return BigInt(`0x${buffer.toString('hex')}`)
}

function toBigIntLE(value) {
  const buffer = checkedBuffer(value)
  if (buffer.length === 0) return 0n
  const reversed = Buffer.from(buffer)
  reversed.reverse()
  return BigInt(`0x${reversed.toString('hex')}`)
}

function toBufferBE(value, requestedWidth) {
  const number = checkedBigInt(value)
  const width = checkedWidth(requestedWidth)
  if (width === 0) {
    if (number === 0n) return Buffer.alloc(0)
    throw new RangeError('bigint-buffer value does not fit the requested width')
  }
  let hex = number.toString(16)
  if (hex.length > width * 2) {
    throw new RangeError('bigint-buffer value does not fit the requested width')
  }
  hex = hex.padStart(width * 2, '0')
  return Buffer.from(hex, 'hex')
}

function toBufferLE(value, width) {
  const buffer = toBufferBE(value, width)
  buffer.reverse()
  return buffer
}

module.exports = {
  toBigIntBE,
  toBigIntLE,
  toBufferBE,
  toBufferLE
}
