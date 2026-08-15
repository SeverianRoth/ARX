'use strict'

const packageMetadata = require('../package.json')

const LOOPBACK_DEVELOPMENT_HOSTS = new Set([
  '127.0.0.1',
  '::1',
  'localhost'
])

function requireUpdateFeedUrl(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      'ARX_UPDATE_FEED_URL is required, for example https://updates.example.com/windows or http://127.0.0.1:3000'
    )
  }

  let parsed
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new Error('ARX_UPDATE_FEED_URL must be an absolute URL')
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
  const isHttps = parsed.protocol === 'https:'
  const isLoopbackDevelopmentHttp =
    parsed.protocol === 'http:' && LOOPBACK_DEVELOPMENT_HOSTS.has(hostname)
  if (!isHttps && !isLoopbackDevelopmentHttp) {
    throw new Error(
      'ARX_UPDATE_FEED_URL must use HTTPS, except HTTP is allowed for localhost, 127.0.0.1, or ::1 development feeds'
    )
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      'ARX_UPDATE_FEED_URL cannot contain credentials, a query, or a fragment'
    )
  }

  return parsed.toString().replace(/\/$/u, '')
}

const DEFAULT_UPDATE_FEED_URL = requireUpdateFeedUrl(
  packageMetadata.arx?.updateFeedUrl
)

function resolveUpdateFeedUrl(value) {
  return requireUpdateFeedUrl(
    typeof value === 'string' && value.trim().length > 0
      ? value
      : DEFAULT_UPDATE_FEED_URL
  )
}

module.exports = {
  DEFAULT_UPDATE_FEED_URL,
  requireUpdateFeedUrl,
  resolveUpdateFeedUrl
}
