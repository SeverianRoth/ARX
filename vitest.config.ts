import { defineConfig } from 'vitest/config'
import { rewriteBundledProviderAnchor } from './electron.vite.config'

export default defineConfig({
  plugins: [
    {
      name: 'arx-vitest-preserve-bundled-provider-anchor-version',
      enforce: 'pre',
      transform(code, id) {
        const rewritten = rewriteBundledProviderAnchor(code, id)
        return rewritten ? { code: rewritten, map: null } : null
      }
    }
  ],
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
    include: ['tests/**/*.test.ts', 'src/**/__tests__/**/*.test.ts']
  }
})
