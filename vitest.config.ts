import { defineConfig } from 'vitest/config'

export default defineConfig({
  ssr: {
    // @wormhole-labs/cctp-executor-route@2.0.1 publishes extensionless ESM
    // imports inside its dist tree. Let Vite resolve and bundle the maintained
    // upstream implementation instead of handing the broken package directly
    // to Node's strict ESM loader.
    noExternal: [
      '@wormhole-labs/cctp-executor-route',
      '@chainlink/ccip-sdk'
    ]
  },
  test: {
    include: ['tests/**/*.test.ts']
  }
})
