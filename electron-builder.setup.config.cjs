'use strict'

const packageMetadata = require('./package.json')
const {
  requireUpdateFeedUrl
} = require('./scripts/update-feed-config.cjs')

const updateFeedUrl = requireUpdateFeedUrl(
  process.env.ARX_UPDATE_FEED_URL
)
const base = packageMetadata.build

module.exports = {
  ...base,
  win: {
    ...base.win,
    // electron-builder only stages the signed Electron directory. Velopack
    // owns the installed layout and every update package.
    target: ['dir']
  },
  publish: [
    {
      provider: 'generic',
      url: updateFeedUrl
    }
  ]
}
