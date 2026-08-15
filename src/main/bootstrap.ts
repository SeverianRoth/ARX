import { VelopackApp } from 'velopack'

// Velopack must run before Electron or any wallet subsystem starts. Automatic
// application stays disabled until ARX has an external publisher-signature
// verifier; feed-controlled package hashes are not an authenticity boundary.
VelopackApp.build()
  .setAutoApplyOnStartup(false)
  .setLogger((level, message) => {
    const line = `[velopack:${level}] ${message}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.info(line)
  })
  .run()

void import('./index').catch((error: unknown) => {
  console.error('[startup] ARX main module failed to load', error)
  process.exit(1)
})
