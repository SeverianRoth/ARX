/**
 * Narrow import boundary for @wormhole-labs/cctp-executor-route@2.0.1.
 *
 * The package's public root eagerly imports Aptos and Sui and its published
 * ESM uses extensionless internal specifiers. ARX only supports EVM and Solana
 * for this route, so importing the pinned upstream modules directly keeps the
 * maintained route implementation while avoiding unused platform runtimes.
 * Vite bundles this boundary (see electron.vite.config.ts / vitest.config.ts),
 * which resolves the upstream package's internal ESM specifiers correctly.
 */
import {
  cctpV2FastExecutorRoute
} from '../../../node_modules/@wormhole-labs/cctp-executor-route/dist/esm/routes/cctpV2Fast.js'
import {
  cctpV2StandardExecutorRoute
} from '../../../node_modules/@wormhole-labs/cctp-executor-route/dist/esm/routes/cctpV2Standard.js'
import {
  register as registerEvmCctpExecutor
} from '../../../node_modules/@wormhole-labs/cctp-executor-route/dist/esm/evm/index.js'
import {
  register as registerSvmCctpExecutor
} from '../../../node_modules/@wormhole-labs/cctp-executor-route/dist/esm/svm/index.js'
import {
  CircleV2FinalityThreshold,
  circleV2Contracts,
  circleV2Domains,
  circleV2SvmLut,
  shimContractsV2,
  solanaExecutorId
} from '../../../node_modules/@wormhole-labs/cctp-executor-route/dist/esm/consts.js'

let registered = false

export function registerArxCctpExecutorPlatforms(): void {
  if (registered) return
  registerEvmCctpExecutor()
  registerSvmCctpExecutor()
  registered = true
}

export { cctpV2FastExecutorRoute, cctpV2StandardExecutorRoute }
export {
  CircleV2FinalityThreshold,
  circleV2Contracts,
  circleV2Domains,
  circleV2SvmLut,
  shimContractsV2,
  solanaExecutorId
}
