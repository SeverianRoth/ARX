import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import wyw from '@wyw-in-js/vite'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'

const LEGACY_ANCHOR_PROVIDER_PATHS = [
  '/node_modules/@chainlink/ccip-sdk/',
  '/node_modules/@wormhole-labs/cctp-executor-route/'
] as const

export function rewriteBundledProviderAnchor(
  code: string,
  moduleId: string
): string | undefined {
  const normalizedId = moduleId.replaceAll('\\', '/')
  if (
    !LEGACY_ANCHOR_PROVIDER_PATHS.some((path) =>
      normalizedId.includes(path)
    )
  ) {
    return undefined
  }
  const rewritten = code.replace(
    /(['"])@coral-xyz\/anchor(?=\/|['"])/gu,
    '$1anchor-legacy'
  )
  return rewritten === code ? undefined : rewritten
}

function preserveBundledProviderAnchorVersion(): Plugin {
  return {
    name: 'arx-preserve-bundled-provider-anchor-version',
    enforce: 'pre',
    transform(code, id) {
      const rewritten = rewriteBundledProviderAnchor(code, id)
      return rewritten ? { code: rewritten, map: null } : null
    }
  }
}

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/bootstrap.ts'),
          'railgun-worker': resolve('src/main/privacy/railgunWorker.ts')
        }
      }
    },
    plugins: [
      preserveBundledProviderAnchorVersion(),
      externalizeDepsPlugin({
        // CCTP Executor 2.0.1 must be bundled: its published ESM contains
        // extensionless internal imports that Node cannot load when external.
        exclude: [
          '@stellar/stellar-sdk',
          '@wormhole-labs/cctp-executor-route',
          // CCIP SDK 1.10.3 has a published ESM cycle across its chain-family
          // entrypoints. Rollup resolves it when bundled; external Node import
          // can remain pending indefinitely.
          '@chainlink/ccip-sdk'
        ]
      })
    ]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [wyw(), react()]
  }
})
