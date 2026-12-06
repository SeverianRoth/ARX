import type { ARXProxyEndpoint } from '../../shared/proxy'
import type {
  AnonymousPrivateAsset,
  AnonymousRailgunHistoryItem,
  AnonymousRailgunBucketBalances,
  AnonymousRailgunPhase,
  AnonymousRailgunStatus
} from '../../shared/privacy'

export type {
  AnonymousRailgunBroadcasterState,
  AnonymousRailgunBucketBalances,
  AnonymousRailgunPhase,
  AnonymousRailgunPoiState,
  AnonymousRailgunScanState,
  AnonymousRailgunStatus
} from '../../shared/privacy'

export const RAILGUN_ETHEREUM_CHAIN_ID = 1
export const RAILGUN_ETHEREUM_USDT_ADDRESS =
  '0xdAC17F958D2ee523a2206206994597C13D831ec7'
export const RAILGUN_ETHEREUM_WETH_ADDRESS =
  '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
export const RAILGUN_ETHEREUM_PROXY_ADDRESS =
  '0xfa7093cdd9ee6932b4eb2c9e1cde7ce00b1fa4b9'
export const RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS =
  '0xAc9f360Ae85469B27aEDdEaFC579Ef2d052aD405'
export const RAILGUN_PRODUCTION_POI_URL = 'https://ppoi.fdi.network'

/**
 * RAILGUN's official Engine scans Ethereum logs in 500-block inclusive
 * windows and also needs ordinary contract reads. Keep this list separate
 * from the Wallet's general-purpose Ethereum RPCs: every admitted endpoint is
 * live-conformance checked against both operations through ARX's SOCKS path.
 */
export const RAILGUN_ETHEREUM_RPC_URLS = Object.freeze([
  'https://rpc.mevblocker.io/fullprivacy',
  'https://0xrpc.io/eth',
  'https://mainnet.gateway.tenderly.co'
] as const)

/**
 * Public Ethereum RPC block-number heads can lead their indexed log heads by
 * several blocks. The official Engine scans to the supplied head, so expose a
 * conservative finalized margin at the isolated RAILGUN transport boundary.
 */
export const RAILGUN_SCAN_HEAD_LAG_BLOCKS = 12

export const RAILGUN_WAKU_DIRECT_PEERS = Object.freeze([
  '/dns4/relay-a.rootedinprivacy.com/tcp/8000/wss/p2p/16Uiu2HAmFbD2ZvAFi2j9jjDo6g4HFbQAhfjDfnTTrbyRGQRmtG7x',
  '/dns4/relay-b.rootedinprivacy.com/tcp/8000/wss/p2p/16Uiu2HAmPtEAoPPok7VLrpNNC6t92ZQFqLndHvkdx6Fk3CxA4MaG',
  '/dns4/client-edge.rootedinprivacy.com/tcp/8000/wss/p2p/16Uiu2HAmQdCGG5qREQCq96kucmpUVupmvLwrTRjMazPAaMTNP97A',
  '/dns4/waku1.privatepaymaster.com/tcp/443/wss/p2p/16Uiu2HAkypTi3rsec2pkht6vUGTQHr2fkMjsACwM5hpEqEnrcyvE',
  '/dns4/waku2.privatepaymaster.com/tcp/443/wss/p2p/16Uiu2HAmSbCr93dtYB3hAckmXKd3B5Qo7S9YoSri3exjLhGYBWfd'
] as const)

export const RAILGUN_TRUSTED_FEE_SIGNERS = Object.freeze([
  '0zk1qyjyhqjdkqd9qxusgj092ppxl92plvrk3s3cna9u73h5rwt0ghxvfrv7j6fe3z53l7lrzyqw5te7ku5v8fsrpeadzvpkudgawjv9dg08htj7z3mph5kd6dw50jc',
  '0zk1qyzgh9ctuxm6d06gmax39xutjgrawdsljtv80lqnjtqp3exxayuf0rv7j6fe3z53laetcl9u3cma0q9k4npgy8c8ga4h6mx83v09m8ewctsekw4a079dcl5sw4k',
  '0zk1qyqhtwaa9zj3ug9dmxhfedappvm509w7dr5lgadaehxz38w9u457mrv7j6fe3z53layes62mktxj5kd6reh2kxd39ds2gnpf6wphtw39y5g36lsvukeywfqa8y0',
  '0zk1qy88aamk4dp3rn2dvfdu5u8vvtfs89vg8h6zyajr4g5mq0ykm28e0rv7j6fe3z53l7zpahc5w52u8juzg54ypn24slqsyy3dy57s5k3669dyg3jxyp6czxszfs7'
] as const)

/**
 * The official Engine's QuickSync callbacks are coarse and its batched TXID
 * scan can report a lower percentage after a higher inner-batch percentage.
 * Preserve the official completion state while presenting one monotonic scan
 * within each fresh worker lifetime.
 */
export function normalizedRailgunScanProgress(
  currentProgress: number,
  scanStatus: unknown,
  reportedProgress: unknown
): number {
  if (String(scanStatus ?? '') === 'Complete') return 1
  const current = Number.isFinite(currentProgress)
    ? Math.min(1, Math.max(0, currentProgress))
    : 0
  const reported = Number(reportedProgress)
  if (!Number.isFinite(reported)) return current
  return Math.max(current, Math.min(1, Math.max(0, reported)))
}

export interface RailgunWorkerInitializeRequest {
  readonly runtimeDirectory: string
  readonly railgunDirectory: string
  readonly profileId: string
  readonly entropy: ArrayBuffer
  readonly rpcUrls: readonly string[]
  readonly proxyEndpoint: ARXProxyEndpoint
  readonly poiNodeUrl: typeof RAILGUN_PRODUCTION_POI_URL
  readonly recoveryValidation: boolean
}

export interface RailgunSerializedTransaction {
  readonly to: string
  readonly data: string
  readonly value: string
  readonly gasLimit?: string
  readonly gasPrice?: string
  readonly maxFeePerGas?: string
  readonly maxPriorityFeePerGas?: string
  readonly chainId: number
}

export interface RailgunPrepareShieldRequest {
  readonly from: string
  readonly amountAtomic: string
  readonly asset?: '0zk-usdt' | '0zk-weth'
  readonly shieldPrivateKey: string
  /**
   * The official SDK's shield gas estimator requires the public sender to
   * already hold the ERC-20 and have enough allowance. A reviewed preview may
   * precede its public swap or exact approval, so it may populate the official
   * transaction now and defer the live estimate until the transaction is
   * executable. Current balance is still checked independently by ARX.
   */
  readonly deferGasEstimateUntilExecutable?: boolean
  readonly gasDetails?: {
    readonly evmGasType: 0 | 1 | 2
    readonly gasEstimate: string
    readonly gasPrice?: string
    readonly maxFeePerGas?: string
    readonly maxPriorityFeePerGas?: string
  }
}

export interface RailgunPreparedShield {
  readonly transaction: RailgunSerializedTransaction
  readonly gasEstimate: string
  readonly gasEstimateSource?: 'official-live' | 'deferred-pre-execution'
  readonly recipientRailgunAddress: string
  readonly treasuryRailgunAddress: string
  readonly tokenAddress:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
  readonly amountAtomic: string
  readonly userAmountAtomic: string
  readonly treasuryAmountAtomic: string
  readonly userProtocolDeductionAtomic: string
  readonly treasuryProtocolDeductionAtomic: string
}

export interface RailgunCrossContractCall {
  readonly to: string
  readonly data: string
  readonly value: string
}

export interface RailgunBroadcasterQuote {
  readonly railgunAddress: string
  readonly tokenAddress:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
  readonly feePerUnitGas: string
  readonly expiration: number
  readonly feesId: string
  readonly relayAdapt: string
  readonly reliability: number
  readonly availableWallets: number
  readonly useRelayAdapt: boolean
}

export interface RailgunPrivateSwapAmountsRequest {
  readonly direction?: 'usdt-to-weth' | 'weth-to-usdt'
  readonly grossInputAmountAtomic?: string
  readonly grossUsdtAmountAtomic: string
}

export interface RailgunPrivateSwapAmounts {
  readonly direction?: 'usdt-to-weth' | 'weth-to-usdt'
  readonly grossInputAmountAtomic?: string
  readonly dexInputAmountAtomic?: string
  readonly unshieldFeeInputAtomic?: string
  readonly grossUsdtAmountAtomic: string
  readonly dexInputUsdtAtomic: string
  readonly unshieldFeeUsdtAtomic: string
}

export type RailgunPrivateSwapOutputMode = 'private' | 'public-native'

export interface RailgunPrivateSwapEstimateRequest {
  readonly operationId: string
  readonly direction?: 'usdt-to-weth' | 'weth-to-usdt'
  readonly outputMode?: RailgunPrivateSwapOutputMode
  readonly recipientAddress?: string
  readonly grossInputAmountAtomic?: string
  readonly grossUsdtAmountAtomic: string
  readonly minimumOutputBeforeShieldAtomic?: string
  readonly minimumWethBeforeShieldAtomic: string
  readonly crossContractCalls: readonly RailgunCrossContractCall[]
  readonly gasPrice: string
  readonly minGasLimit?: string
  /** Main-process-only quote pin for fee-inclusive total-spend convergence. */
  readonly reviewedBroadcaster?: RailgunBroadcasterQuote
}

export interface RailgunPrivateSwapEstimate {
  readonly operationId: string
  readonly direction?: 'usdt-to-weth' | 'weth-to-usdt'
  readonly outputMode?: RailgunPrivateSwapOutputMode
  readonly recipientAddress?: string
  readonly inputAsset?: AnonymousPrivateAsset
  readonly outputAsset?: AnonymousPrivateAsset | 'eth'
  readonly inputTokenAddress?:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
  readonly outputTokenAddress?:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
  readonly grossInputAmountAtomic?: string
  readonly dexInputAmountAtomic?: string
  readonly unshieldFeeInputAtomic?: string
  readonly minimumOutputBeforeShieldAtomic?: string
  readonly minimumPrivateOutputAtomic?: string
  readonly shieldFeeOutputAtomic?: string
  readonly grossUsdtAmountAtomic: string
  readonly dexInputUsdtAtomic: string
  readonly unshieldFeeUsdtAtomic: string
  readonly minimumWethBeforeShieldAtomic: string
  readonly minimumPrivateWethAtomic: string
  readonly shieldFeeWethAtomic: string
  readonly gasEstimate: string
  readonly gasPrice: string
  readonly broadcasterFeeUsdtAtomic: string
  readonly overallBatchMinGasPrice: string
  readonly broadcaster: RailgunBroadcasterQuote
}

export interface RailgunPrivateTransferEstimateRequest {
  readonly operationId: string
  readonly recipientRailgunAddress: string
  readonly asset?: AnonymousPrivateAsset
  readonly amountAtomic?: string
  /** Legacy persisted/request alias. */
  readonly amountUsdtAtomic?: string
  readonly gasPrice: string
}

export interface RailgunPrivateTransferEstimate {
  readonly operationId: string
  readonly recipientRailgunAddress: string
  readonly asset?: AnonymousPrivateAsset
  readonly tokenAddress?:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
  readonly amountAtomic?: string
  readonly amountUsdtAtomic: string
  readonly gasEstimate: string
  readonly gasPrice: string
  readonly broadcasterFeeUsdtAtomic: string
  readonly overallBatchMinGasPrice: string
  readonly broadcaster: RailgunBroadcasterQuote
  readonly selectedNullifiers: readonly string[]
}

export interface RailgunPreparePrivateTransferRequest
  extends RailgunPrivateTransferEstimateRequest {
  readonly estimate: RailgunPrivateTransferEstimate
}

export interface RailgunPreparePrivateSwapRequest
  extends RailgunPrivateSwapEstimateRequest {
  readonly estimate: RailgunPrivateSwapEstimate
}

export type RailgunUnshieldKind = 'usdt' | 'weth-to-native-eth'

export interface RailgunUnshieldAmountsRequest {
  readonly grossPrivateDebitAtomic: string
}

export interface RailgunUnshieldAmounts {
  readonly grossPrivateDebitAtomic: string
  readonly protocolFeeAtomic: string
  readonly netPublicOutputAtomic: string
}

export interface RailgunUnshieldCostEstimateRequest {
  readonly operationId: string
  readonly kind: RailgunUnshieldKind
  readonly grossPrivateDebitAtomic: string
  readonly recipientAddress: string
  readonly gasPrice: string
  /** Main-process-only quote pin for fee-inclusive total-spend convergence. */
  readonly reviewedBroadcaster?: RailgunBroadcasterQuote
}

export interface RailgunUnshieldCostEstimate
  extends RailgunUnshieldAmounts {
  readonly operationId: string
  readonly kind: RailgunUnshieldKind
  readonly tokenAddress:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
  readonly recipientAddress: string
  readonly gasEstimate: string
  readonly gasPrice: string
  /**
   * Atomic broadcaster fee in `broadcaster.tokenAddress`. The legacy property
   * name is retained so encrypted 0.1.x operation records remain recoverable.
   */
  readonly broadcasterFeeUsdtAtomic: string
  readonly overallBatchMinGasPrice: string
  readonly broadcaster: RailgunBroadcasterQuote
}

export interface RailgunUnshieldEstimateRequest {
  readonly operationId: string
  readonly kind: RailgunUnshieldKind
  /** The exact public amount requested after the protocol deduction. */
  readonly targetNetOutputAtomic: string
  readonly recipientAddress: string
  readonly gasPrice: string
  /** Main-process-only exact cost probe used before final note selection. */
  readonly reviewedCost?: RailgunUnshieldCostEstimate
}

export interface RailgunUnshieldEstimate {
  readonly operationId: string
  readonly kind: RailgunUnshieldKind
  readonly tokenAddress:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
  readonly recipientAddress: string
  readonly targetNetOutputAtomic: string
  readonly grossPrivateDebitAtomic: string
  readonly protocolFeeAtomic: string
  readonly netPublicOutputAtomic: string
  readonly gasEstimate: string
  readonly gasPrice: string
  /**
   * Atomic broadcaster fee in `broadcaster.tokenAddress`. The legacy property
   * name is retained so encrypted 0.1.x operation records remain recoverable.
   */
  readonly broadcasterFeeUsdtAtomic: string
  readonly overallBatchMinGasPrice: string
  readonly broadcaster: RailgunBroadcasterQuote
  /** Exact SDK-selected input notes. This remains in encrypted main-process state. */
  readonly selectedNotes: readonly {
    readonly nullifier: string
    /** First Ethereum block where ARX observed this note as POI-spendable. */
    readonly eligibilityBlock: number
  }[]
}

export interface RailgunPrepareUnshieldRequest
  extends RailgunUnshieldEstimateRequest {
  readonly estimate: RailgunUnshieldEstimate
}

export interface RailgunPreparedPrivateTransaction {
  readonly version: 1
  readonly operationId: string
  readonly operationKind:
    | 'private-usdt-to-weth'
    | 'private-weth-to-usdt'
    | 'usdt-to-native-eth'
    | 'private-usdt-transfer'
    | 'private-weth-transfer'
    | RailgunUnshieldKind
  readonly useRelayAdapt: boolean
  readonly transaction: RailgunSerializedTransaction
  readonly nullifiers: readonly string[]
  readonly preTransactionPois: Readonly<Record<string, unknown>>
  /** Public note key independently recovered from the private-swap shield ciphertext. */
  readonly expectedShieldNpk?: string
  readonly overallBatchMinGasPrice: string
  readonly broadcaster: RailgunBroadcasterQuote
  readonly generatedAt: string
}

export interface RailgunBroadcastPrivateTransactionRequest {
  readonly prepared: RailgunPreparedPrivateTransaction
}

export interface RailgunBroadcastPrivateTransactionResult {
  readonly operationId: string
  readonly transactionHash: string
  readonly submittedAt: string
}

export interface RailgunRelayAdaptReceiptRequest {
  readonly operationId: string
  readonly logs: readonly {
    readonly address: string
    readonly topics: readonly string[]
    readonly data: string
  }[]
}

export interface RailgunRelayAdaptReceiptResult {
  readonly operationId: string
  readonly succeeded: boolean
  readonly error?: string
}

export type RailgunPrivateHistoryResult = readonly AnonymousRailgunHistoryItem[]

export type RailgunWorkerCommand =
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'initialize'
      readonly payload: RailgunWorkerInitializeRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method:
        | 'get-status'
        | 'get-shield-signature-message'
        | 'get-history'
        | 'refresh-balances'
        | 'stop'
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'prepare-shield'
      readonly payload: RailgunPrepareShieldRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'get-private-swap-amounts'
      readonly payload: RailgunPrivateSwapAmountsRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'estimate-private-swap'
      readonly payload: RailgunPrivateSwapEstimateRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'prepare-private-swap'
      readonly payload: RailgunPreparePrivateSwapRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'estimate-private-transfer'
      readonly payload: RailgunPrivateTransferEstimateRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'prepare-private-transfer'
      readonly payload: RailgunPreparePrivateTransferRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'get-unshield-amounts'
      readonly payload: RailgunUnshieldAmountsRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'estimate-unshield-cost'
      readonly payload: RailgunUnshieldCostEstimateRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'estimate-unshield'
      readonly payload: RailgunUnshieldEstimateRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'prepare-unshield'
      readonly payload: RailgunPrepareUnshieldRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'broadcast-private-transaction'
      readonly payload: RailgunBroadcastPrivateTransactionRequest
    }
  | {
      readonly type: 'command'
      readonly id: number
      readonly method: 'validate-relay-adapt-receipt'
      readonly payload: RailgunRelayAdaptReceiptRequest
    }
  | RailgunWorkerNetworkResponse

export interface RailgunWorkerNetworkRequest {
  readonly type: 'network-request'
  readonly id: number
  readonly url: string
  readonly method: string
  readonly headers: readonly (readonly [string, string])[]
  readonly body?: ArrayBuffer
  readonly timeoutMs: number
}

export interface RailgunWorkerNetworkResponse {
  readonly type: 'network-response'
  readonly id: number
  readonly status?: number
  readonly statusText?: string
  readonly headers?: readonly (readonly [string, string])[]
  readonly body?: ArrayBuffer
  readonly error?: string
}

export interface RailgunWorkerNetworkAbort {
  readonly type: 'network-abort'
  readonly id: number
}

export type RailgunWorkerEvent =
  | {
      readonly type: 'event'
      readonly event: 'status'
      readonly status: AnonymousRailgunStatus
    }
  | {
      readonly type: 'response'
      readonly id: number
      readonly result?: unknown
      readonly error?: string
    }
  | RailgunWorkerNetworkRequest
  | RailgunWorkerNetworkAbort

export const EMPTY_RAILGUN_BALANCES: AnonymousRailgunBucketBalances =
  Object.freeze({
    spendable: '0',
    shieldPending: '0',
    shieldBlocked: '0',
    proofSubmitted: '0',
    missingInternalPoi: '0',
    missingExternalPoi: '0'
  })

export function emptyAnonymousRailgunStatus(
  phase: AnonymousRailgunPhase = 'stopped'
): AnonymousRailgunStatus {
  return {
    phase,
    initialized: false,
    networkReady: false,
    balancesLoaded: false,
    balances: { ...EMPTY_RAILGUN_BALANCES },
    wethBalances: { ...EMPTY_RAILGUN_BALANCES },
    scan: {
      utxoProgress: 0,
      txidProgress: 0
    },
    poi: {
      progress: 0
    },
    broadcaster: {
      started: false,
      meshPeers: 0,
      pubSubPeers: 0
    },
    lastUpdatedAt: new Date(0).toISOString()
  }
}
