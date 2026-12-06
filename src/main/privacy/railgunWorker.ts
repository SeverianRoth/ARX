import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parentPort } from 'node:worker_threads'

import { getAddress, Interface, type InterfaceAbi } from 'ethers'

import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  splitProportionalFeeAtomic
} from '../../shared/arxFees'

import {
  anonymousRailgunMnemonic,
  assertAnonymousRailgunDirectory,
  parseAnonymousRailgunWalletState,
  railgunDatabaseExists,
  RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK,
  type AnonymousRailgunWalletState
} from './railgunIdentity'
import { normalizeRailgunHistory } from './railgunHistory'
import {
  emptyAnonymousRailgunStatus,
  normalizedRailgunScanProgress,
  RAILGUN_ETHEREUM_CHAIN_ID,
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  RAILGUN_TRUSTED_FEE_SIGNERS,
  RAILGUN_WAKU_DIRECT_PEERS,
  type AnonymousRailgunStatus,
  type RailgunBroadcastPrivateTransactionRequest,
  type RailgunBroadcastPrivateTransactionResult,
  type RailgunBroadcasterQuote,
  type RailgunCrossContractCall,
  type RailgunPreparePrivateSwapRequest,
  type RailgunPreparePrivateTransferRequest,
  type RailgunPrepareShieldRequest,
  type RailgunPrepareUnshieldRequest,
  type RailgunPreparedPrivateTransaction,
  type RailgunPreparedShield,
  type RailgunPrivateHistoryResult,
  type RailgunPrivateSwapAmounts,
  type RailgunPrivateSwapAmountsRequest,
  type RailgunPrivateSwapEstimate,
  type RailgunPrivateSwapEstimateRequest,
  type RailgunPrivateTransferEstimate,
  type RailgunPrivateTransferEstimateRequest,
  type RailgunRelayAdaptReceiptRequest,
  type RailgunRelayAdaptReceiptResult,
  type RailgunSerializedTransaction,
  type RailgunUnshieldAmounts,
  type RailgunUnshieldAmountsRequest,
  type RailgunUnshieldCostEstimate,
  type RailgunUnshieldCostEstimateRequest,
  type RailgunUnshieldEstimate,
  type RailgunUnshieldEstimateRequest,
  type RailgunUnshieldKind,
  type RailgunWorkerCommand,
  type RailgunWorkerEvent,
  type RailgunWorkerInitializeRequest
} from './railgunProtocol'
import {
  loadRailgunCookbookFeeUtilities,
  validateRailgunRuntimeDirectory,
  type RailgunCookbookFeeUtilities
} from './railgunRuntime'
import {
  deriveRailgunKeys,
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON,
  createPersistentRailgunArtifactStore,
  type RailgunArtifactStoreConstructor,
  type RailgunDerivedKeys
} from './railgunStorage'
import {
  configureRailgunWakuProxy,
  RAILGUN_BROADCASTER_SELECTION_MINIMUM_TTL_MS,
  RAILGUN_BROADCASTER_SEND_MINIMUM_TTL_MS,
  type RailgunWakuBroadcasterCandidate,
  selectCompatibleRailgunBroadcasterRefresh,
  selectRailgunBroadcasterForFeeToken,
  safeRailgunWakuDiagnostic,
  waitForRailgunBroadcasterSelection,
  waitForRailgunBroadcasterStatus
} from './railgunWakuProxy'
import { RailgunBroadcasterLifecycle } from './railgunBroadcasterLifecycle'
import {
  checkpointSpendableNoteEligibility,
  normalizedRailgunNullifier,
  resolveSelectedNoteEligibility
} from './railgunNoteEligibility'
import {
  installRailgunHTTPInterceptors,
  RailgunWorkerNetworkBridge
} from './railgunWorkerNetwork'
import { RailgunScanRecovery } from './railgunScanRecovery'
import { safeRailgunError as safeError } from './railgunError'

if (!parentPort) throw new Error('RAILGUN worker requires a parent port')

interface RailgunWalletInfoLike {
  readonly id: string
  readonly railgunAddress: string
}

interface RailgunWalletLike {
  getBalanceERC20(
    txidVersion: string,
    chain: { readonly type: number; readonly id: number },
    tokenAddress: string,
    buckets: readonly string[]
  ): Promise<bigint | undefined>
  isValidSpendableTransaction(
    txidVersion: string,
    chain: { readonly type: number; readonly id: number },
    contractAddress: string,
    transactionRequest: Record<string, unknown>,
    useRelayAdapt: boolean,
    pois: Readonly<Record<string, unknown>>
  ): Promise<{ readonly isValid: boolean; readonly error?: string }>
  getViewingKeyPair(): { readonly privateKey: Uint8Array }
  TXOs(
    txidVersion: string,
    chain: { readonly type: number; readonly id: number }
  ): Promise<readonly RailgunTXOLike[]>
}

interface RailgunTXOLike {
  readonly blockNumber: number
  readonly nullifier: string
  readonly spendtxid: string | false
  readonly poisPerList?: Readonly<Record<string, string>>
  readonly commitmentType: string
  readonly note: { readonly outputType?: string }
}

interface RailgunGasDetails {
  readonly evmGasType: 1
  readonly gasEstimate: bigint
  readonly gasPrice: bigint
}

interface RailgunFeeTokenDetails {
  readonly tokenAddress: string
  readonly feePerUnitGas: bigint
}

interface RailgunPopulateResponse {
  readonly transaction: Record<string, unknown>
  readonly nullifiers?: readonly string[]
  readonly preTransactionPOIsPerTxidLeafPerList: Readonly<
    Record<string, unknown>
  >
}

interface RailgunWalletSDK {
  readonly ArtifactStore: RailgunArtifactStoreConstructor
  startRailgunEngine(
    walletSource: string,
    database: unknown,
    shouldDebug: boolean,
    artifactStore: unknown,
    useNativeArtifacts: boolean,
    skipMerkletreeScans: boolean,
    poiNodeURLs: readonly string[],
    customPOILists?: unknown,
    verboseScanLogging?: boolean
  ): Promise<void>
  stopRailgunEngine(): Promise<void>
  getWalletTransactionHistory(
    chain: { readonly type: number; readonly id: number },
    railgunWalletId: string,
    startingBlock: number | undefined
  ): Promise<unknown>
  getProver(): {
    setSnarkJSGroth16(groth16: unknown): void
  }
  validateRailgunAddress(address: string): boolean
  setOnBalanceUpdateCallback(callback: (event: unknown) => void): void
  setOnWalletPOIProofProgressCallback(callback: (event: unknown) => void): void
  setOnUTXOMerkletreeScanCallback(callback: (event: unknown) => void): void
  setOnTXIDMerkletreeScanCallback(callback: (event: unknown) => void): void
  loadProvider(
    config: {
      readonly chainId: number
      readonly providers: readonly {
        readonly priority: number
        readonly weight: number
        readonly provider: string
        readonly stallTimeout: number
        readonly maxLogsPerBatch: number
      }[]
    },
    networkName: string,
    pollingInterval: number
  ): Promise<unknown>
  unloadProvider(networkName: string): Promise<void>
  createRailgunWallet(
    encryptionKey: string,
    mnemonic: string,
    creationBlockNumbers: Readonly<Record<string, number>>,
    derivationIndex: number
  ): Promise<RailgunWalletInfoLike>
  loadWalletByID(
    encryptionKey: string,
    walletId: string,
    isViewOnly: false
  ): Promise<RailgunWalletInfoLike>
  unloadWalletByID(walletId: string): void
  fullWalletForID(walletId: string): RailgunWalletLike
  refreshBalances(
    chain: { readonly type: number; readonly id: number },
    walletIds: readonly string[]
  ): Promise<void>
  validateEthAddress(address: string): boolean
  getShieldPrivateKeySignatureMessage(): string
  gasEstimateForShield(
    txidVersion: string,
    networkName: string,
    shieldPrivateKey: string,
    erc20Recipients: readonly {
      readonly tokenAddress: string
      readonly recipientAddress: string
      readonly amount: bigint
    }[],
    nftRecipients: readonly unknown[],
    from: string
  ): Promise<{ readonly gasEstimate: bigint }>
  populateShield(
    txidVersion: string,
    networkName: string,
    shieldPrivateKey: string,
    erc20Recipients: readonly {
      readonly tokenAddress: string
      readonly recipientAddress: string
      readonly amount: bigint
    }[],
    nftRecipients: readonly unknown[],
    gasDetails?: unknown
  ): Promise<{ readonly transaction: Record<string, unknown> }>
  calculateBroadcasterFeeERC20Amount(
    feeTokenDetails: RailgunFeeTokenDetails,
    gasDetails: RailgunGasDetails
  ): { readonly tokenAddress: string; readonly amount: bigint }
  gasEstimateForUnprovenCrossContractCalls(
    txidVersion: string,
    networkName: string,
    walletId: string,
    encryptionKey: string,
    unshieldERC20Amounts: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
    }[],
    unshieldNFTAmounts: readonly unknown[],
    shieldERC20Recipients: readonly {
      readonly tokenAddress: string
      readonly recipientAddress: string
    }[],
    shieldNFTRecipients: readonly unknown[],
    crossContractCalls: readonly Record<string, unknown>[],
    originalGasDetails: RailgunGasDetails,
    feeTokenDetails: RailgunFeeTokenDetails,
    sendWithPublicWallet: false,
    minGasLimit?: bigint
  ): Promise<{ readonly gasEstimate: bigint }>
  gasEstimateForUnprovenTransfer(
    txidVersion: string,
    networkName: string,
    walletId: string,
    encryptionKey: string,
    memoText: undefined,
    erc20AmountRecipients: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }[],
    nftAmountRecipients: readonly unknown[],
    originalGasDetails: RailgunGasDetails,
    feeTokenDetails: RailgunFeeTokenDetails,
    sendWithPublicWallet: false
  ): Promise<{ readonly gasEstimate: bigint }>
  generateTransferProof(
    txidVersion: string,
    networkName: string,
    walletId: string,
    encryptionKey: string,
    showSenderAddressToRecipient: false,
    memoText: undefined,
    erc20AmountRecipients: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }[],
    nftAmountRecipients: readonly unknown[],
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    progressCallback: (progress: number, status: string) => void
  ): Promise<void>
  populateProvedTransfer(
    txidVersion: string,
    networkName: string,
    walletId: string,
    showSenderAddressToRecipient: false,
    memoText: undefined,
    erc20AmountRecipients: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }[],
    nftAmountRecipients: readonly unknown[],
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    gasDetails: RailgunGasDetails
  ): Promise<RailgunPopulateResponse>
  generateCrossContractCallsProof(
    txidVersion: string,
    networkName: string,
    walletId: string,
    encryptionKey: string,
    unshieldERC20Amounts: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
    }[],
    unshieldNFTAmounts: readonly unknown[],
    shieldERC20Recipients: readonly {
      readonly tokenAddress: string
      readonly recipientAddress: string
    }[],
    shieldNFTRecipients: readonly unknown[],
    crossContractCalls: readonly Record<string, unknown>[],
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    minGasLimit: bigint | undefined,
    progressCallback: (progress: number, status: string) => void
  ): Promise<void>
  populateProvedCrossContractCalls(
    txidVersion: string,
    networkName: string,
    walletId: string,
    unshieldERC20Amounts: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
    }[],
    unshieldNFTAmounts: readonly unknown[],
    shieldERC20Recipients: readonly {
      readonly tokenAddress: string
      readonly recipientAddress: string
    }[],
    shieldNFTRecipients: readonly unknown[],
    crossContractCalls: readonly Record<string, unknown>[],
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    gasDetails: RailgunGasDetails
  ): Promise<RailgunPopulateResponse>
  gasEstimateForUnprovenUnshield(
    txidVersion: string,
    networkName: string,
    walletId: string,
    encryptionKey: string,
    erc20AmountRecipients: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }[],
    nftAmountRecipients: readonly unknown[],
    originalGasDetails: RailgunGasDetails,
    feeTokenDetails: RailgunFeeTokenDetails,
    sendWithPublicWallet: false
  ): Promise<{ readonly gasEstimate: bigint }>
  gasEstimateForUnprovenUnshieldBaseToken(
    txidVersion: string,
    networkName: string,
    publicAddress: string,
    walletId: string,
    encryptionKey: string,
    wrappedAmount: { readonly tokenAddress: string; readonly amount: bigint },
    originalGasDetails: RailgunGasDetails,
    feeTokenDetails: RailgunFeeTokenDetails,
    sendWithPublicWallet: false
  ): Promise<{ readonly gasEstimate: bigint }>
  generateUnshieldProof(
    txidVersion: string,
    networkName: string,
    walletId: string,
    encryptionKey: string,
    recipients: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }[],
    nftRecipients: readonly unknown[],
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    progressCallback: (progress: number, status: string) => void
  ): Promise<void>
  generateUnshieldBaseTokenProof(
    txidVersion: string,
    networkName: string,
    publicAddress: string,
    walletId: string,
    encryptionKey: string,
    wrappedAmount: { readonly tokenAddress: string; readonly amount: bigint },
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    progressCallback: (progress: number, status: string) => void
  ): Promise<void>
  populateProvedUnshield(
    txidVersion: string,
    networkName: string,
    walletId: string,
    recipients: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }[],
    nftRecipients: readonly unknown[],
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    gasDetails: RailgunGasDetails
  ): Promise<RailgunPopulateResponse>
  populateProvedUnshieldBaseToken(
    txidVersion: string,
    networkName: string,
    publicAddress: string,
    walletId: string,
    wrappedAmount: { readonly tokenAddress: string; readonly amount: bigint },
    broadcasterFeeRecipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint,
    gasDetails: RailgunGasDetails
  ): Promise<RailgunPopulateResponse>
  getRelayAdaptTransactionError(
    txidVersion: string,
    logs: readonly {
      readonly address: string
      readonly topics: readonly string[]
      readonly data: string
    }[]
  ): string | undefined
  getFallbackProviderForNetwork(networkName: string): {
    getBlockNumber(): Promise<number>
  }
}

interface RailgunSharedModels {
  readonly NetworkName: { readonly Ethereum: string }
  readonly TXIDVersion: { readonly V2_PoseidonMerkle: string }
  readonly ChainType: { readonly EVM: number }
  readonly POI_REQUIRED_LISTS: readonly { readonly key: string }[]
  readonly BroadcasterConnectionStatus: { readonly Connected: string }
  readonly ProofType: {
    readonly Transfer: string
    readonly Unshield: string
    readonly UnshieldBaseToken: string
  }
}

interface RailgunEngineModels {
  readonly WalletBalanceBucket: {
    readonly Spendable: string
    readonly ShieldBlocked: string
    readonly ShieldPending: string
    readonly ProofSubmitted: string
    readonly MissingInternalPOI: string
    readonly MissingExternalPOI: string
  }
  readonly ABIRelayAdapt: InterfaceAbi
  readonly ShieldNote: {
    getNotePublicKey(masterPublicKey: bigint, random: string): bigint
    decryptRandom(encryptedBundle: readonly string[], sharedKey: Uint8Array): string
  }
  readonly ByteUtils: {
    hexToBytes(value: string): Uint8Array
    nToHex(value: bigint, byteLength: number, prefix?: boolean): string
  }
  readonly POI: {
    getBalanceBucket(txo: RailgunTXOLike): string
  }
  readonly RailgunVersionedSmartContracts: {
    fees(
      txidVersion: string,
      chain: { readonly type: number; readonly id: number }
    ): Promise<{ readonly shield: bigint; readonly unshield: bigint }>
  }
}

interface RailgunBech32 {
  decodeAddress(address: string): { readonly masterPublicKey: bigint }
}

interface RailgunKeysUtils {
  getSharedSymmetricKey(
    privateKey: Uint8Array,
    publicKey: Uint8Array
  ): Promise<Uint8Array | undefined>
}

interface RailgunTxGenerator {
  generateDummyProofTransactions(
    proofType: string,
    networkName: string,
    railgunWalletId: string,
    txidVersion: string,
    encryptionKey: string,
    showSenderAddressToRecipient: false,
    memoText: undefined,
    erc20AmountRecipients: readonly {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }[],
    nftAmountRecipients: readonly unknown[],
    broadcasterFeeERC20Amount: {
      readonly tokenAddress: string
      readonly amount: bigint
    },
    sendWithPublicWallet: false,
    overallBatchMinGasPrice: bigint
  ): Promise<readonly { readonly nullifiers: readonly string[] }[]>
}

interface WakuBroadcasterClientLike {
  start(
    chain: { readonly type: number; readonly id: number },
    options: Record<string, unknown>,
    callback: (
      chain: { readonly type: number; readonly id: number },
      status: string
    ) => void,
    debuggerValue?: {
      readonly log: (message: string) => void
      readonly error: (error: Error) => void
    }
  ): Promise<void>
  stop(): Promise<void>
  tryReconnect(): Promise<void>
  isStarted(): boolean
  getMeshPeerCount(): number
  getPubSubPeerCount(): number
  findBroadcastersForToken(
    chain: { readonly type: number; readonly id: number },
    tokenAddress: string,
    useRelayAdapt: boolean
  ): readonly RailgunWakuBroadcasterCandidate[] | undefined
}

interface RailgunBroadcasterFeeCacheLike {
  getAuthorizedFee(tokenAddress: string):
    | {
        readonly feePerUnitGas: string
        readonly expiration: number
      }
    | undefined
}

interface BroadcasterTransactionLike {
  send(): Promise<string>
}

interface BroadcasterTransactionConstructor {
  create(
    txidVersion: string,
    to: string,
    data: string,
    broadcasterRailgunAddress: string,
    feesId: string,
    chain: { readonly type: number; readonly id: number },
    nullifiers: readonly string[],
    overallBatchMinGasPrice: bigint,
    useRelayAdapt: boolean,
    pois: Readonly<Record<string, unknown>>
  ): Promise<BroadcasterTransactionLike>
}

interface WorkerContext {
  readonly runtimeRequire: NodeRequire
  readonly sdk: RailgunWalletSDK
  readonly shared: RailgunSharedModels
  readonly engine: RailgunEngineModels
  readonly bech32: RailgunBech32
  readonly keysUtils: RailgunKeysUtils
  readonly txGenerator: RailgunTxGenerator
  readonly cookbook: RailgunCookbookFeeUtilities
  readonly keys: RailgunDerivedKeys
  readonly statePath: string
  readonly eligibilityPath: string
  readonly profileId: string
  readonly walletId: string
  readonly railgunAddress: string
  readonly chain: { readonly type: number; readonly id: number }
  readonly waku: WakuBroadcasterClientLike
  readonly broadcasterFeeCache: RailgunBroadcasterFeeCacheLike
  readonly BroadcasterTransaction: BroadcasterTransactionConstructor
  readonly wakuAgent: { destroy(): void }
  readonly broadcasterLifecycle: RailgunBroadcasterLifecycle
  providerLoaded: boolean
  engineStarted: boolean
  wakuStarted: boolean
  wakuStartAttempts: number
}

const networkBridge = new RailgunWorkerNetworkBridge(parentPort)
let context: WorkerContext | undefined
let status = emptyAnonymousRailgunStatus()
let commandQueue = Promise.resolve()
let balanceReadQueued = false

function scanIsComplete(): boolean {
  return (
    status.scan.utxoStatus === 'Complete' &&
    status.scan.txidStatus === 'Complete'
  )
}

const scanRecovery = new RailgunScanRecovery(async () => {
  const scheduledContext = context
  if (!scheduledContext || !status.networkReady) return 'stopped'
  const retry = commandQueue.then(async () => {
    if (context !== scheduledContext || !status.networkReady) return 'stopped'
    updateStatus({
      phase: 'scanning',
      scan: {
        ...status.scan,
        utxoStatus:
          status.scan.utxoStatus === 'Incomplete'
            ? 'Updated'
            : status.scan.utxoStatus,
        txidStatus:
          status.scan.txidStatus === 'Incomplete'
            ? 'Updated'
            : status.scan.txidStatus
      }
    })
    try {
      await refreshBalances()
    } catch {
      return context === scheduledContext ? 'incomplete' : 'stopped'
    }
    if (context !== scheduledContext) return 'stopped'
    return scanIsComplete()
      ? 'complete'
      : 'incomplete'
  })
  commandQueue = retry.then(
    () => undefined,
    () => undefined
  )
  return retry
})

function eventObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function emitStatus(next: AnonymousRailgunStatus): void {
  status = structuredClone(next)
  parentPort!.postMessage({
    type: 'event',
    event: 'status',
    status
  } satisfies RailgunWorkerEvent)
}

function updateStatus(
  patch: Partial<AnonymousRailgunStatus>
): AnonymousRailgunStatus {
  const next: AnonymousRailgunStatus = {
    ...status,
    ...patch,
    balances: patch.balances ?? status.balances,
    wethBalances: patch.wethBalances ?? status.wethBalances,
    scan: patch.scan ?? status.scan,
    poi: patch.poi ?? status.poi,
    broadcaster: patch.broadcaster ?? status.broadcaster,
    lastUpdatedAt: new Date().toISOString()
  }
  emitStatus(next)
  return next
}

function isEthereumEvent(event: Record<string, unknown>): boolean {
  const chain = event.chain
  return (
    chain !== null &&
    typeof chain === 'object' &&
    Reflect.get(chain, 'id') === RAILGUN_ETHEREUM_CHAIN_ID
  )
}

function updateReadyPhase(): void {
  if (status.initialized && status.networkReady && scanIsComplete()) {
    scanRecovery.noteComplete()
    updateStatus({ phase: 'ready' })
  }
}

function registerCallbacks(sdk: RailgunWalletSDK): void {
  sdk.setOnUTXOMerkletreeScanCallback((value) => {
    const event = eventObject(value)
    if (!isEthereumEvent(event)) return
    const scanStatus = String(event.scanStatus ?? '')
    updateStatus({
      scan: {
        ...status.scan,
        utxoStatus: scanStatus,
        utxoProgress: normalizedRailgunScanProgress(
          status.scan.utxoProgress,
          scanStatus,
          event.progress
        )
      }
    })
    if (scanStatus === 'Incomplete') {
      scanRecovery.noteIncomplete()
    }
    updateReadyPhase()
  })
  sdk.setOnTXIDMerkletreeScanCallback((value) => {
    const event = eventObject(value)
    if (!isEthereumEvent(event)) return
    const scanStatus = String(event.scanStatus ?? '')
    updateStatus({
      scan: {
        ...status.scan,
        txidStatus: scanStatus,
        txidProgress: normalizedRailgunScanProgress(
          status.scan.txidProgress,
          scanStatus,
          event.progress
        )
      }
    })
    if (scanStatus === 'Incomplete') {
      scanRecovery.noteIncomplete()
    }
    updateReadyPhase()
  })
  sdk.setOnWalletPOIProofProgressCallback((value) => {
    const event = eventObject(value)
    if (!isEthereumEvent(event) || event.railgunWalletID !== context?.walletId) {
      return
    }
    updateStatus({
      poi: {
        status: String(event.status ?? ''),
        progress: Number(event.progress ?? 0),
        listKey: typeof event.listKey === 'string' ? event.listKey : undefined,
        operationId:
          typeof event.railgunTxid === 'string'
            ? event.railgunTxid
            : undefined,
        error:
          typeof event.errMessage === 'string'
            ? safeError(event.errMessage)
            : undefined
      }
    })
  })
  sdk.setOnBalanceUpdateCallback((value) => {
    const event = eventObject(value)
    if (!isEthereumEvent(event) || event.railgunWalletID !== context?.walletId) {
      return
    }
    if (balanceReadQueued) return
    balanceReadQueued = true
    commandQueue = commandQueue.then(async () => {
      try {
        await readBalances()
      } catch {
        // Explicit refresh reports errors. A transient callback read must not
        // poison an otherwise usable scan or race another SDK command.
      } finally {
        balanceReadQueued = false
      }
    })
  })
}

async function startBroadcasterAttempt(active: WorkerContext): Promise<void> {
  let broadcasterDiagnostic: string | undefined
  const captureBroadcasterDiagnostic = (value: unknown): void => {
    const diagnostic = safeRailgunWakuDiagnostic(value)
    if (
      /(?:error|fail|cannot|timed?\s*out|unavailable|no\s+peer)/iu.test(
        diagnostic
      )
    ) {
      broadcasterDiagnostic = diagnostic
    }
  }
  updateStatus({
    broadcaster: {
      ...status.broadcaster,
      status: 'Connecting'
    }
  })
  if (active.wakuStartAttempts > 0 && !active.waku.isStarted()) {
    // A rejected official start can leave a partial Waku node behind even
    // though `isStarted()` is false. Clear it before the supervised retry.
    await active.waku.stop().catch(() => undefined)
  }
  active.wakuStartAttempts += 1
  try {
    await active.waku.start(
      active.chain,
      {
        trustedFeeSigner: [...RAILGUN_TRUSTED_FEE_SIGNERS],
        poiActiveListKeys: active.shared.POI_REQUIRED_LISTS.map(
          (list) => list.key
        ),
        additionalDirectPeers: [...RAILGUN_WAKU_DIRECT_PEERS],
        storePeers: [...RAILGUN_WAKU_DIRECT_PEERS],
        useDNSDiscovery: false,
        peerDiscoveryTimeout: 30_000,
        enableHealthcheckLogs: false
      },
      (_chain, nextStatus) => {
        if (context !== active) return
        active.wakuStarted = active.waku.isStarted()
        updateStatus({
          broadcaster: {
            started: active.wakuStarted,
            status: nextStatus,
            meshPeers: active.waku.getMeshPeerCount(),
            pubSubPeers: active.waku.getPubSubPeerCount()
          }
        })
        active.broadcasterLifecycle.noteStatus(nextStatus)
      },
      {
        log: captureBroadcasterDiagnostic,
        error: captureBroadcasterDiagnostic
      }
    )
  } catch (error) {
    throw new Error(
      broadcasterDiagnostic ?? safeRailgunWakuDiagnostic(error)
    )
  }
  if (context !== active) {
    await active.waku.stop().catch(() => undefined)
    return
  }
  active.wakuStarted = active.waku.isStarted()
  if (!active.wakuStarted) {
    throw new Error('RAILGUN broadcaster did not start')
  }
  updateStatus({
    broadcaster: {
      ...status.broadcaster,
      started: active.wakuStarted,
      meshPeers: active.waku.getMeshPeerCount(),
      pubSubPeers: active.waku.getPubSubPeerCount()
    }
  })
}

function startBroadcaster(active: WorkerContext): void {
  active.broadcasterLifecycle.activate()
}

async function loadWakuClient(
  runtimeDirectory: string
): Promise<{
  readonly WakuBroadcasterClient: WakuBroadcasterClientLike
  readonly BroadcasterFeeCache: RailgunBroadcasterFeeCacheLike
  readonly BroadcasterTransaction: BroadcasterTransactionConstructor
}> {
  const moduleURL = pathToFileURL(
    join(
      runtimeDirectory,
      'node_modules',
      '@railgun-community',
      'waku-broadcaster-client-node',
      'dist',
      'index.js'
    )
  ).href
  const feeCacheModuleURL = pathToFileURL(
    join(
      runtimeDirectory,
      'node_modules',
      '@railgun-community',
      'waku-broadcaster-client-node',
      'dist',
      'fees',
      'broadcaster-fee-cache.js'
    )
  ).href
  const [wakuModule, feeCacheModule] = await Promise.all([
    import(moduleURL),
    import(feeCacheModuleURL)
  ])
  const loaded = {
    ...wakuModule,
    BroadcasterFeeCache: Reflect.get(feeCacheModule, 'BroadcasterFeeCache')
  } as {
    WakuBroadcasterClient: WakuBroadcasterClientLike
    BroadcasterFeeCache: RailgunBroadcasterFeeCacheLike
    BroadcasterTransaction: BroadcasterTransactionConstructor
  }
  if (
    typeof loaded.WakuBroadcasterClient?.findBroadcastersForToken !==
      'function' ||
    typeof loaded.BroadcasterFeeCache?.getAuthorizedFee !== 'function' ||
    typeof loaded.BroadcasterTransaction?.create !== 'function'
  ) {
    throw new Error('The official RAILGUN broadcaster runtime is invalid')
  }
  return loaded
}

async function initialize(request: RailgunWorkerInitializeRequest): Promise<void> {
  if (context || status.phase === 'starting') {
    throw new Error('Anonymous RAILGUN is already initialized')
  }
  status = emptyAnonymousRailgunStatus('starting')
  scanRecovery.reset()
  updateStatus({ phase: 'starting' })
  const railgunDirectory = assertAnonymousRailgunDirectory(
    request.railgunDirectory,
    request.recoveryValidation
  )
  const runtime = await validateRailgunRuntimeDirectory(request.runtimeDirectory)
  installRailgunHTTPInterceptors(runtime.require, networkBridge)
  const wakuConfiguration = await configureRailgunWakuProxy(
    runtime.directory,
    runtime.require,
    request.proxyEndpoint
  )
  const sdk = runtime.require('@railgun-community/wallet') as RailgunWalletSDK
  const shared = runtime.require(
    '@railgun-community/shared-models'
  ) as RailgunSharedModels
  const engine = runtime.require('@railgun-community/engine') as RailgunEngineModels
  const bech32 = runtime.require(
    join(
      runtime.directory,
      'node_modules',
      '@railgun-community',
      'engine',
      'dist',
      'key-derivation',
      'bech32.js'
    )
  ) as RailgunBech32
  const keysUtils = runtime.require(
    join(
      runtime.directory,
      'node_modules',
      '@railgun-community',
      'engine',
      'dist',
      'utils',
      'keys-utils.js'
    )
  ) as RailgunKeysUtils
  const txGenerator = runtime.require(
    join(
      runtime.directory,
      'node_modules',
      '@railgun-community',
      'wallet',
      'dist',
      'services',
      'transactions',
      'tx-generator.js'
    )
  ) as RailgunTxGenerator
  const cookbook = loadRailgunCookbookFeeUtilities(runtime)
  const leveldown = runtime.require('leveldown') as (path: string) => unknown
  const snarkjs = runtime.require('snarkjs') as { readonly groth16: unknown }
  const wakuModule = await loadWakuClient(runtime.directory)
  const waku = wakuModule.WakuBroadcasterClient
  const entropy = Buffer.from(request.entropy)
  const keys = deriveRailgunKeys(entropy, request.profileId)
  let mnemonic: string | undefined
  let localContext: WorkerContext | undefined
  let engineStarted = false
  let loadedWalletId: string | undefined
  try {
    await mkdir(railgunDirectory, { recursive: true, mode: 0o700 })
    const databaseDirectory = join(railgunDirectory, 'engine-db')
    const artifactsDirectory = join(railgunDirectory, 'artifacts')
    const statePath = join(railgunDirectory, 'state.json.enc')
    const eligibilityPath = join(
      railgunDirectory,
      'note-eligibility.json.enc'
    )
    const databaseWasPresent = await railgunDatabaseExists(databaseDirectory)
    const storedState = await readEncryptedRailgunJSON<unknown>(
      statePath,
      keys.stateKey,
      'wallet-state'
    )
    if (!storedState && databaseWasPresent) {
      throw new Error('Anonymous RAILGUN database has no authenticated wallet state')
    }
    const parsedState = storedState
      ? parseAnonymousRailgunWalletState(storedState, request.profileId)
      : undefined
    if (!parsedState || !databaseWasPresent) {
      mnemonic = anonymousRailgunMnemonic(entropy)
    }
    entropy.fill(0)

    const database = leveldown(databaseDirectory)
    const artifactStore = createPersistentRailgunArtifactStore(
      sdk.ArtifactStore,
      artifactsDirectory
    )
    await sdk.startRailgunEngine(
      'arx anonymous',
      database,
      false,
      artifactStore,
      false,
      false,
      [request.poiNodeUrl],
      undefined,
      false
    )
    engineStarted = true
    sdk.getProver().setSnarkJSGroth16(snarkjs.groth16)

    let walletInfo: RailgunWalletInfoLike
    if (!parsedState) {
      walletInfo = await sdk.createRailgunWallet(
        keys.databaseEncryptionKey,
        mnemonic!,
        { [shared.NetworkName.Ethereum]: RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK },
        0
      )
      loadedWalletId = walletInfo.id
      const createdState: AnonymousRailgunWalletState = {
        version: 1,
        profileId: request.profileId,
        walletId: walletInfo.id,
        railgunAddress: walletInfo.railgunAddress,
        createdAt: new Date().toISOString(),
        creationBlockNumbers: {
          Ethereum: RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK
        }
      }
      parseAnonymousRailgunWalletState(createdState, request.profileId)
      await writeEncryptedRailgunJSON(
        statePath,
        keys.stateKey,
        'wallet-state',
        createdState
      )
    } else if (databaseWasPresent) {
      walletInfo = await sdk.loadWalletByID(
        keys.databaseEncryptionKey,
        parsedState.walletId,
        false
      )
      loadedWalletId = walletInfo.id
    } else {
      walletInfo = await sdk.createRailgunWallet(
        keys.databaseEncryptionKey,
        mnemonic!,
        parsedState.creationBlockNumbers,
        0
      )
      loadedWalletId = walletInfo.id
    }
    if (
      parsedState &&
      (walletInfo.id !== parsedState.walletId ||
        walletInfo.railgunAddress !== parsedState.railgunAddress)
    ) {
      throw new Error('Anonymous backup derives a different 0zk identity')
    }
    const chain = {
      type: shared.ChainType.EVM,
      id: RAILGUN_ETHEREUM_CHAIN_ID
    }
    const broadcasterLifecycle = new RailgunBroadcasterLifecycle({
      isActive: () => Boolean(localContext && context === localContext),
      isStarted: () => waku.isStarted(),
      start: async () => {
        const active = localContext
        if (!active) {
          throw new Error('RAILGUN broadcaster context is unavailable')
        }
        await startBroadcasterAttempt(active)
      },
      reconnect: async () => {
        const active = localContext
        if (!active || context !== active) return
        await waku.tryReconnect()
        if (context !== active) return
        active.wakuStarted = waku.isStarted()
        updateStatus({
          broadcaster: {
            ...status.broadcaster,
            started: active.wakuStarted,
            meshPeers: waku.getMeshPeerCount(),
            pubSubPeers: waku.getPubSubPeerCount()
          }
        })
      },
      stop: async () => {
        await waku.stop()
        if (localContext) localContext.wakuStarted = false
      },
      onFailure: () => {
        const active = localContext
        if (!active || context !== active) return
        active.wakuStarted = waku.isStarted()
        updateStatus({
          broadcaster: {
            started: active.wakuStarted,
            status: active.wakuStarted ? 'Disconnected' : 'Unavailable',
            meshPeers: waku.getMeshPeerCount(),
            pubSubPeers: waku.getPubSubPeerCount()
          }
        })
      }
    })
    localContext = {
      runtimeRequire: runtime.require,
      sdk,
      shared,
      engine,
      bech32,
      keysUtils,
      txGenerator,
      cookbook,
      keys,
      statePath,
      eligibilityPath,
      profileId: request.profileId,
      walletId: walletInfo.id,
      railgunAddress: walletInfo.railgunAddress,
      chain,
      waku,
      broadcasterFeeCache: wakuModule.BroadcasterFeeCache,
      BroadcasterTransaction: wakuModule.BroadcasterTransaction,
      wakuAgent: wakuConfiguration.agent,
      broadcasterLifecycle,
      providerLoaded: false,
      engineStarted: true,
      wakuStarted: false,
      wakuStartAttempts: 0
    }
    context = localContext
    registerCallbacks(sdk)
    updateStatus({
      phase: 'scanning',
      initialized: true,
      walletId: walletInfo.id,
      railgunAddress: walletInfo.railgunAddress
    })

    const providers = request.rpcUrls.map((provider, index, all) => ({
      priority: index + 1,
      weight: all.length === 1 ? 2 : 1,
      provider,
      stallTimeout: 2_000,
      maxLogsPerBatch: 2_000
    }))
    await sdk.loadProvider(
      { chainId: RAILGUN_ETHEREUM_CHAIN_ID, providers },
      shared.NetworkName.Ethereum,
      15_000
    )
    localContext.providerLoaded = true
    const protocolFees = await engine.RailgunVersionedSmartContracts.fees(
      shared.TXIDVersion.V2_PoseidonMerkle,
      chain
    )
    if (
      protocolFees.shield <= 0n ||
      protocolFees.shield >= 10_000n ||
      protocolFees.unshield <= 0n ||
      protocolFees.unshield >= 10_000n
    ) {
      throw new Error('Official RAILGUN protocol fees are invalid')
    }
    cookbook.setRailgunFees(
      shared.NetworkName.Ethereum,
      protocolFees.shield,
      protocolFees.unshield
    )

    updateStatus({
      networkReady: true
    })
    startBroadcaster(localContext)
    await refreshBalances()
    updateReadyPhase()
  } catch (error) {
    entropy.fill(0)
    if (context || localContext) {
      await stop().catch(() => undefined)
    } else {
      if (loadedWalletId) {
        try {
          sdk.unloadWalletByID(loadedWalletId)
        } catch {
          // Best-effort wallet unload before stopping the engine.
        }
      }
      if (engineStarted) {
        await sdk.stopRailgunEngine().catch(() => undefined)
      }
      try {
        wakuConfiguration.agent.destroy()
      } finally {
        keys.wipe()
      }
    }
    updateStatus({
      phase: 'error',
      initialized: false,
      networkReady: false,
      error: safeError(error)
    })
    throw error
  } finally {
    mnemonic = undefined
    entropy.fill(0)
  }
}

async function recordSpendableNoteEligibility(
  active: WorkerContext
): Promise<void> {
  const wallet = active.sdk.fullWalletForID(active.walletId)
  const [blockNumber, txos] = await Promise.all([
    active.sdk
      .getFallbackProviderForNetwork(active.shared.NetworkName.Ethereum)
      .getBlockNumber(),
    wallet.TXOs(active.shared.TXIDVersion.V2_PoseidonMerkle, active.chain)
  ])
  await checkpointSpendableNoteEligibility({
    filePath: active.eligibilityPath,
    profileId: active.profileId,
    journalKey: active.keys.journalKey,
    observedBlock: blockNumber,
    notes: txos
      .filter(
        (txo) =>
          txo.spendtxid === false &&
          active.engine.POI.getBalanceBucket(txo) ===
            active.engine.WalletBalanceBucket.Spendable
      )
      .map((txo) => ({
        nullifier: txo.nullifier,
        commitmentBlock: txo.blockNumber
      }))
  })
}

async function selectedNotesForUnshield(
  active: WorkerContext,
  input: {
    readonly kind: RailgunUnshieldKind
    readonly tokenAddress: string
    readonly grossAmount: bigint
    readonly recipientAddress: string
    readonly broadcasterFee: bigint
    readonly broadcasterFeeTokenAddress:
      | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
      | typeof RAILGUN_ETHEREUM_WETH_ADDRESS
    readonly overallBatchMinGasPrice: bigint
  }
): Promise<RailgunUnshieldEstimate['selectedNotes']> {
  const relayAdapt = input.kind === 'weth-to-native-eth'
  const transactions = await active.txGenerator.generateDummyProofTransactions(
    relayAdapt
      ? active.shared.ProofType.UnshieldBaseToken
      : active.shared.ProofType.Unshield,
    active.shared.NetworkName.Ethereum,
    active.walletId,
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    active.keys.databaseEncryptionKey,
    false,
    undefined,
    [{
      tokenAddress: input.tokenAddress,
      amount: input.grossAmount,
      recipientAddress: relayAdapt
        ? RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS
        : input.recipientAddress
    }],
    [],
    {
      tokenAddress: input.broadcasterFeeTokenAddress,
      amount: input.broadcasterFee
    },
    false,
    input.overallBatchMinGasPrice
  )
  const selected = transactions.flatMap((transaction) =>
    transaction.nullifiers.map(normalizedRailgunNullifier)
  )
  await recordSpendableNoteEligibility(active)
  return resolveSelectedNoteEligibility({
    filePath: active.eligibilityPath,
    profileId: active.profileId,
    journalKey: active.keys.journalKey,
    selectedNullifiers: selected
  })
}

async function refreshBalances(): Promise<AnonymousRailgunStatus> {
  const active = context
  if (!active) throw new Error('Anonymous RAILGUN is not initialized')
  await active.sdk.refreshBalances(active.chain, [active.walletId])
  await recordSpendableNoteEligibility(active).catch(() => {
    updateStatus({
      poi: {
        ...status.poi,
        error: 'Spendable-note eligibility checkpoint is temporarily unavailable'
      }
    })
  })
  return readBalances()
}

async function privateHistory(): Promise<RailgunPrivateHistoryResult> {
  const active = activePrivateContext()
  const history = await active.sdk.getWalletTransactionHistory(
    active.chain,
    active.walletId,
    undefined
  )
  return normalizeRailgunHistory(history)
}

async function readBalances(): Promise<AnonymousRailgunStatus> {
  const active = context
  if (!active) throw new Error('Anonymous RAILGUN is not initialized')
  const wallet = active.sdk.fullWalletForID(active.walletId)
  const txidVersion = active.shared.TXIDVersion.V2_PoseidonMerkle
  const bucket = active.engine.WalletBalanceBucket
  const get = async (tokenAddress: string, value: string): Promise<string> =>
    (
      (await wallet.getBalanceERC20(
        txidVersion,
        active.chain,
        tokenAddress,
        [value]
      )) ?? 0n
    ).toString()
  const readToken = async (tokenAddress: string) => {
    const [
      spendable,
      shieldPending,
      shieldBlocked,
      proofSubmitted,
      missingInternalPoi,
      missingExternalPoi
    ] = await Promise.all([
      get(tokenAddress, bucket.Spendable),
      get(tokenAddress, bucket.ShieldPending),
      get(tokenAddress, bucket.ShieldBlocked),
      get(tokenAddress, bucket.ProofSubmitted),
      get(tokenAddress, bucket.MissingInternalPOI),
      get(tokenAddress, bucket.MissingExternalPOI)
    ])
    return {
      spendable,
      shieldPending,
      shieldBlocked,
      proofSubmitted,
      missingInternalPoi,
      missingExternalPoi
    }
  }
  const [balances, wethBalances] = await Promise.all([
    readToken(RAILGUN_ETHEREUM_USDT_ADDRESS),
    readToken(RAILGUN_ETHEREUM_WETH_ADDRESS)
  ])
  return updateStatus({
    balancesLoaded: true,
    balances,
    wethBalances
  })
}

function transactionField(
  transaction: Record<string, unknown>,
  key: string
): string | undefined {
  const value = transaction[key]
  return value === undefined || value === null ? undefined : String(value)
}

function serializeTransaction(
  transaction: Record<string, unknown>
): RailgunSerializedTransaction {
  const to = transactionField(transaction, 'to')
  const data = transactionField(transaction, 'data')
  if (
    !to ||
    !/^0x[a-fA-F0-9]{40}$/u.test(to) ||
    !data ||
    !/^0x(?:[a-fA-F0-9]{2})*$/u.test(data)
  ) {
    throw new Error('RAILGUN prepared an invalid transaction')
  }
  return {
    to,
    data,
    value: transactionField(transaction, 'value') ?? '0',
    gasLimit: transactionField(transaction, 'gasLimit'),
    gasPrice: transactionField(transaction, 'gasPrice'),
    maxFeePerGas: transactionField(transaction, 'maxFeePerGas'),
    maxPriorityFeePerGas: transactionField(
      transaction,
      'maxPriorityFeePerGas'
    ),
    chainId: RAILGUN_ETHEREUM_CHAIN_ID
  }
}

function gasDetails(request: RailgunPrepareShieldRequest): unknown {
  const value = request.gasDetails
  if (!value) return undefined
  const common = {
    evmGasType: value.evmGasType,
    gasEstimate: BigInt(value.gasEstimate)
  }
  if (value.evmGasType === 0 || value.evmGasType === 1) {
    if (!value.gasPrice) throw new Error('RAILGUN shield gas price is missing')
    return { ...common, gasPrice: BigInt(value.gasPrice) }
  }
  if (!value.maxFeePerGas || !value.maxPriorityFeePerGas) {
    throw new Error('RAILGUN EIP-1559 shield fees are missing')
  }
  return {
    ...common,
    maxFeePerGas: BigInt(value.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(value.maxPriorityFeePerGas)
  }
}

async function prepareShield(
  request: RailgunPrepareShieldRequest
): Promise<RailgunPreparedShield> {
  const active = context
  if (!active || !status.networkReady) {
    throw new Error('Anonymous RAILGUN network is not ready')
  }
  if (!active.sdk.validateEthAddress(request.from)) {
    throw new Error('RAILGUN shield source address is invalid')
  }
  if (!/^0x[a-fA-F0-9]{64}$/u.test(request.shieldPrivateKey)) {
    throw new Error('RAILGUN shield private key is invalid')
  }
  const amount = BigInt(request.amountAtomic)
  if (amount <= 0n) throw new Error('RAILGUN shield amount must be positive')
  if (request.deferGasEstimateUntilExecutable && request.gasDetails) {
    throw new Error(
      'Deferred RAILGUN shield estimation cannot include gas details'
    )
  }
  const tokenAddress = request.asset === '0zk-weth'
    ? RAILGUN_ETHEREUM_WETH_ADDRESS
    : RAILGUN_ETHEREUM_USDT_ADDRESS
  const { feeAmount: treasuryAmount, netAmount: userAmount } =
    splitProportionalFeeAtomic(
      amount,
      ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
    )
  const recipients = [
    {
      tokenAddress,
      recipientAddress: active.railgunAddress,
      amount: userAmount
    },
    {
      tokenAddress,
      recipientAddress: ARX_RAILGUN_TREASURY_ADDRESS,
      amount: treasuryAmount
    }
  ]
  const network = active.shared.NetworkName.Ethereum
  const userProtocolDeduction = active.cookbook.getShieldFee(
    network,
    userAmount
  )
  const treasuryProtocolDeduction = active.cookbook.getShieldFee(
    network,
    treasuryAmount
  )
  const estimated = request.deferGasEstimateUntilExecutable
    ? undefined
    : await active.sdk.gasEstimateForShield(
        active.shared.TXIDVersion.V2_PoseidonMerkle,
        network,
        request.shieldPrivateKey,
        recipients,
        [],
        request.from
      )
  const populated = await active.sdk.populateShield(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    network,
    request.shieldPrivateKey,
    recipients,
    [],
    gasDetails(request)
  )
  return {
    transaction: serializeTransaction(populated.transaction),
    gasEstimate: estimated?.gasEstimate.toString() ?? '0',
    gasEstimateSource: request.deferGasEstimateUntilExecutable
      ? 'deferred-pre-execution'
      : 'official-live',
    recipientRailgunAddress: active.railgunAddress,
    treasuryRailgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
    tokenAddress,
    amountAtomic: amount.toString(),
    userAmountAtomic: userAmount.toString(),
    treasuryAmountAtomic: treasuryAmount.toString(),
    userProtocolDeductionAtomic: userProtocolDeduction.toString(),
    treasuryProtocolDeductionAtomic: treasuryProtocolDeduction.toString()
  }
}

function activePrivateContext(): WorkerContext {
  const active = context
  if (!active || !status.networkReady) {
    throw new Error('Anonymous RAILGUN network is not ready')
  }
  return active
}

function assertOperationId(operationId: string): void {
  if (!/^[a-zA-Z0-9:_-]{8,160}$/u.test(operationId)) {
    throw new Error('Private operation identity is invalid')
  }
}

function positiveAtomic(value: string, label: string): bigint {
  if (!/^[0-9]+$/u.test(value)) {
    throw new Error(`${label} is not an atomic amount`)
  }
  const amount = BigInt(value)
  if (amount <= 0n || amount >= 1n << 120n) {
    throw new Error(`${label} is outside the RAILGUN amount range`)
  }
  return amount
}

function positiveGasPrice(value: string): bigint {
  const gasPrice = positiveAtomic(value, 'Private transaction gas price')
  if (gasPrice >= 1n << 72n) {
    throw new Error('Private transaction gas price is outside uint72')
  }
  return gasPrice
}

function assertEthAddress(active: WorkerContext, value: string, label: string): void {
  if (!active.sdk.validateEthAddress(value)) {
    throw new Error(`${label} is invalid`)
  }
}

function normalizedCrossContractCalls(
  active: WorkerContext,
  calls: readonly RailgunCrossContractCall[]
): readonly Record<string, unknown>[] {
  if (calls.length < 2 || calls.length > 8) {
    throw new Error('Private swap call count is invalid')
  }
  return calls.map((call) => {
    assertEthAddress(active, call.to, 'Private swap contract')
    if (!/^0x(?:[a-fA-F0-9]{2})+$/u.test(call.data)) {
      throw new Error('Private swap calldata is invalid')
    }
    const value = BigInt(call.value)
    if (value !== 0n) {
      throw new Error('USDT to WETH private swap cannot attach native value')
    }
    return { to: call.to, data: call.data, value }
  })
}

function broadcasterMayBecomeReady(
  broadcasterStatus: string | undefined
): boolean {
  return (
    broadcasterStatus === undefined ||
    broadcasterStatus === 'Connecting' ||
    broadcasterStatus === 'Searching' ||
    broadcasterStatus === 'Disconnected' ||
    broadcasterStatus === 'Error' ||
    broadcasterStatus === 'Unavailable'
  )
}

type RailgunBroadcasterFeeTokenAddress =
  | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
  | typeof RAILGUN_ETHEREUM_WETH_ADDRESS

function supportedBroadcasterFeeTokenAddress(
  tokenAddress: string
): RailgunBroadcasterFeeTokenAddress {
  const normalized = tokenAddress.toLowerCase()
  if (normalized === RAILGUN_ETHEREUM_USDT_ADDRESS.toLowerCase()) {
    return RAILGUN_ETHEREUM_USDT_ADDRESS
  }
  if (normalized === RAILGUN_ETHEREUM_WETH_ADDRESS.toLowerCase()) {
    return RAILGUN_ETHEREUM_WETH_ADDRESS
  }
  throw new Error('RAILGUN broadcaster quoted an unsupported fee token')
}

function broadcasterFeeTokenSymbol(
  tokenAddress: RailgunBroadcasterFeeTokenAddress
): 'USDT' | 'WETH' {
  return tokenAddress === RAILGUN_ETHEREUM_WETH_ADDRESS ? 'WETH' : 'USDT'
}

function trustedAuthorizedFeePerUnitGas(
  active: WorkerContext,
  tokenAddress: RailgunBroadcasterFeeTokenAddress
): bigint | undefined {
  const trusted = active.broadcasterFeeCache.getAuthorizedFee(tokenAddress)
  if (!trusted) return undefined
  let feePerUnitGas: bigint
  try {
    feePerUnitGas = BigInt(trusted.feePerUnitGas)
  } catch {
    return undefined
  }
  if (
    feePerUnitGas <= 0n ||
    !Number.isFinite(trusted.expiration) ||
    trusted.expiration <
      Date.now() + RAILGUN_BROADCASTER_SELECTION_MINIMUM_TTL_MS
  ) {
    return undefined
  }
  return feePerUnitGas
}

function railgunBroadcasterQuote(
  selected: RailgunWakuBroadcasterCandidate,
  selectedFeeTokenAddress: RailgunBroadcasterFeeTokenAddress,
  useRelayAdapt: boolean
): RailgunBroadcasterQuote {
  return {
    railgunAddress: selected.railgunAddress,
    tokenAddress: selectedFeeTokenAddress,
    feePerUnitGas: selected.tokenFee.feePerUnitGas,
    expiration: selected.tokenFee.expiration,
    feesId: selected.tokenFee.feesID,
    relayAdapt: selected.tokenFee.relayAdapt,
    reliability: selected.tokenFee.reliability,
    availableWallets: selected.tokenFee.availableWallets,
    useRelayAdapt
  }
}

async function resolveBroadcasterAndEstimate<
  T extends { readonly broadcasterFee: { readonly amount: bigint } }
>(
  active: WorkerContext,
  options: {
    readonly isUnshield: boolean
    readonly allowsWethFeeFallback: boolean
    readonly estimate: (broadcaster: RailgunBroadcasterQuote) => Promise<T>
  }
): Promise<{
  readonly broadcaster: RailgunBroadcasterQuote
  readonly estimated: T
}> {
  const attempts: Array<
    readonly [
      RailgunBroadcasterFeeTokenAddress | undefined,
      RailgunBroadcasterFeeTokenAddress | undefined
    ]
  > = []
  let spendableUsdt = 0n
  if (options.allowsWethFeeFallback) {
    spendableUsdt = await spendablePrivateBalance(
      active,
      RAILGUN_ETHEREUM_USDT_ADDRESS
    )
    if (spendableUsdt > 0n) {
      attempts.push([
        RAILGUN_ETHEREUM_USDT_ADDRESS,
        RAILGUN_ETHEREUM_WETH_ADDRESS
      ])
      attempts.push([RAILGUN_ETHEREUM_WETH_ADDRESS, undefined])
    } else {
      attempts.push([RAILGUN_ETHEREUM_WETH_ADDRESS, undefined])
    }
  } else {
    attempts.push([undefined, undefined])
  }
  for (let index = 0; index < attempts.length; index += 1) {
    const [primary, fallback] = attempts[index]
    const broadcaster = await currentBroadcaster(
      active,
      options.isUnshield,
      primary,
      fallback
    )
    const canFallbackToWeth =
      index + 1 < attempts.length &&
      broadcaster.tokenAddress.toLowerCase() ===
        RAILGUN_ETHEREUM_USDT_ADDRESS.toLowerCase()
    if (!canFallbackToWeth) {
      return { broadcaster, estimated: await options.estimate(broadcaster) }
    }
    try {
      const estimated = await options.estimate(broadcaster)
      if (estimated.broadcasterFee.amount <= spendableUsdt) {
        return { broadcaster, estimated }
      }
    } catch {
      // Fall back to a WETH-denominated broadcaster fee quote on the next pass.
    }
  }
  throw new Error('No approved RAILGUN broadcaster quote is available')
}

async function currentBroadcaster(
  active: WorkerContext,
  useRelayAdapt: boolean,
  feeTokenAddress: RailgunBroadcasterFeeTokenAddress =
    RAILGUN_ETHEREUM_USDT_ADDRESS,
  fallbackFeeTokenAddress?: RailgunBroadcasterFeeTokenAddress
): Promise<RailgunBroadcasterQuote> {
  const connectedStatus =
    active.shared.BroadcasterConnectionStatus.Connected
  const readStatus = (): string | undefined =>
    context === active ? status.broadcaster.status : undefined
  const initialStatus = readStatus()
  if (
    !active.waku.isStarted() ||
    initialStatus === 'Disconnected' ||
    initialStatus === 'Error' ||
    initialStatus === 'Unavailable'
  ) {
    await active.broadcasterLifecycle.recoverNow().catch(() => undefined)
  }
  if (
    readStatus() !== connectedStatus &&
    broadcasterMayBecomeReady(readStatus())
  ) {
    await waitForRailgunBroadcasterStatus(readStatus, connectedStatus, {
      continueWhile: (nextStatus) =>
        context === active && broadcasterMayBecomeReady(nextStatus)
    })
  }
  active.wakuStarted = active.waku.isStarted()
  const finalStatus = readStatus()
  if (
    !active.wakuStarted ||
    finalStatus === 'Disconnected' ||
    finalStatus === 'Error' ||
    finalStatus === 'Unavailable'
  ) {
    throw new Error('RAILGUN broadcaster is not connected')
  }
  const findPreferredBroadcaster = () => {
    const primaryCandidates = active.waku.findBroadcastersForToken(
      active.chain,
      feeTokenAddress,
      useRelayAdapt
    )
    const primaryAuthorizedFee = trustedAuthorizedFeePerUnitGas(
      active,
      feeTokenAddress
    )
    const primary = primaryAuthorizedFee === undefined
      ? undefined
      : selectRailgunBroadcasterForFeeToken(
          primaryCandidates,
          feeTokenAddress,
          primaryAuthorizedFee
        )
    if (primary) {
      return { selected: primary, feeTokenAddress }
    }
    if (
      fallbackFeeTokenAddress &&
      fallbackFeeTokenAddress !== feeTokenAddress
    ) {
      const fallbackCandidates = active.waku.findBroadcastersForToken(
        active.chain,
        fallbackFeeTokenAddress,
        useRelayAdapt
      )
      const fallbackAuthorizedFee = trustedAuthorizedFeePerUnitGas(
        active,
        fallbackFeeTokenAddress
      )
      const fallback = fallbackAuthorizedFee === undefined
        ? undefined
        : selectRailgunBroadcasterForFeeToken(
            fallbackCandidates,
            fallbackFeeTokenAddress,
            fallbackAuthorizedFee
          )
      if (fallback) {
        return {
          selected: fallback,
          feeTokenAddress: fallbackFeeTokenAddress
        }
      }
    }
    return undefined
  }
  let selection = findPreferredBroadcaster()
  if (
    !selection &&
    (finalStatus === connectedStatus || finalStatus === 'AllUnavailable')
  ) {
    selection = await waitForRailgunBroadcasterSelection(
      findPreferredBroadcaster,
      {
        continueWhile: () =>
          context === active && active.waku.isStarted()
      }
    )
  }
  if (!selection) {
    const feeSymbols = fallbackFeeTokenAddress &&
        fallbackFeeTokenAddress !== feeTokenAddress
      ? `${broadcasterFeeTokenSymbol(feeTokenAddress)} or ${broadcasterFeeTokenSymbol(fallbackFeeTokenAddress)}`
      : broadcasterFeeTokenSymbol(feeTokenAddress)
    throw new Error(
      `No approved ${feeSymbols} RAILGUN broadcaster is available`
    )
  }
  const { selected, feeTokenAddress: selectedFeeTokenAddress } = selection
  if (
    selected.tokenAddress.toLowerCase() !==
      selectedFeeTokenAddress.toLowerCase() ||
    !/^0zk[0-9a-z]+$/u.test(selected.railgunAddress) ||
    !/^[a-zA-Z0-9:_-]{1,160}$/u.test(selected.tokenFee.feesID) ||
    BigInt(selected.tokenFee.feePerUnitGas) <= 0n ||
    !Number.isFinite(selected.tokenFee.expiration) ||
    selected.tokenFee.expiration < Date.now() + 40_000 ||
    selected.tokenFee.availableWallets <= 0 ||
    selected.tokenFee.reliability < 0
  ) {
    throw new Error('RAILGUN broadcaster returned an invalid fee-token quote')
  }
  if (useRelayAdapt && selected.tokenFee.relayAdapt.toLowerCase() !==
    RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS.toLowerCase()) {
    throw new Error('RAILGUN broadcaster quoted an unexpected Relay Adapt deployment')
  }
  return railgunBroadcasterQuote(
    selected,
    selectedFeeTokenAddress,
    useRelayAdapt
  )
}

function assertFreshBroadcaster(
  quote: RailgunBroadcasterQuote,
  useRelayAdapt: boolean,
  expectedFeeTokenAddress:
    | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
    | typeof RAILGUN_ETHEREUM_WETH_ADDRESS,
  minimumRemainingMs = RAILGUN_BROADCASTER_SELECTION_MINIMUM_TTL_MS
): void {
  if (
    quote.tokenAddress.toLowerCase() !==
      expectedFeeTokenAddress.toLowerCase() ||
    quote.useRelayAdapt !== useRelayAdapt ||
    !Number.isFinite(quote.expiration) ||
    quote.expiration < Date.now() + minimumRemainingMs ||
    BigInt(quote.feePerUnitGas) <= 0n ||
    (useRelayAdapt &&
      quote.relayAdapt.toLowerCase() !==
        RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS.toLowerCase())
  ) {
    throw new Error('Reviewed RAILGUN broadcaster quote expired or changed')
  }
}

async function spendablePrivateBalance(
  active: WorkerContext,
  tokenAddress: RailgunBroadcasterFeeTokenAddress
): Promise<bigint> {
  const wallet = active.sdk.fullWalletForID(active.walletId)
  const balance = await wallet.getBalanceERC20(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    active.chain,
    tokenAddress,
    [active.engine.WalletBalanceBucket.Spendable]
  )
  return balance ?? 0n
}

function refreshedBroadcasterForSend(
  active: WorkerContext,
  reviewed: RailgunBroadcasterQuote
): RailgunBroadcasterQuote {
  const feeTokenAddress = supportedBroadcasterFeeTokenAddress(
    reviewed.tokenAddress
  )
  const refreshed = selectCompatibleRailgunBroadcasterRefresh(
    active.waku.findBroadcastersForToken(
      active.chain,
      feeTokenAddress,
      reviewed.useRelayAdapt
    ),
    reviewed
  )
  if (refreshed) {
    return railgunBroadcasterQuote(
      refreshed,
      feeTokenAddress,
      reviewed.useRelayAdapt
    )
  }
  assertFreshBroadcaster(
    reviewed,
    reviewed.useRelayAdapt,
    feeTokenAddress,
    RAILGUN_BROADCASTER_SEND_MINIMUM_TTL_MS
  )
  return reviewed
}

function feeTokenDetails(
  broadcaster: RailgunBroadcasterQuote
): RailgunFeeTokenDetails {
  return {
    tokenAddress: broadcaster.tokenAddress,
    feePerUnitGas: BigInt(broadcaster.feePerUnitGas)
  }
}

function privateSwapAmounts(
  active: WorkerContext,
  request: RailgunPrivateSwapAmountsRequest
): RailgunPrivateSwapAmounts {
  const direction = request.direction ?? 'usdt-to-weth'
  const gross = positiveAtomic(
    request.grossInputAmountAtomic ?? request.grossUsdtAmountAtomic,
    'Private swap input amount'
  )
  const network = active.shared.NetworkName.Ethereum
  const fee = active.cookbook.getUnshieldFee(network, gross)
  const dexInput = active.cookbook.getUnshieldedAmountAfterFee(network, gross)
  if (fee <= 0n || dexInput <= 0n || dexInput + fee !== gross) {
    throw new Error('Official RAILGUN unshield fee calculation is inconsistent')
  }
  return {
    direction,
    grossInputAmountAtomic: gross.toString(),
    dexInputAmountAtomic: dexInput.toString(),
    unshieldFeeInputAtomic: fee.toString(),
    grossUsdtAmountAtomic: gross.toString(),
    dexInputUsdtAtomic: dexInput.toString(),
    unshieldFeeUsdtAtomic: fee.toString()
  }
}

function privateGasDetails(gasPrice: bigint, gasEstimate: bigint): RailgunGasDetails {
  if (gasEstimate < 0n) throw new Error('Private transaction gas estimate is invalid')
  return { evmGasType: 1, gasEstimate, gasPrice }
}

function proofProgress(operationId: string): (progress: number, value: string) => void {
  return (progress, value) => {
    updateStatus({
      poi: {
        ...status.poi,
        operationId,
        status: `Private proof: ${String(value).slice(0, 80)}`,
        progress: Math.max(0, Math.min(1, Number(progress)))
      }
    })
  }
}

async function estimatePrivateSwap(
  request: RailgunPrivateSwapEstimateRequest
): Promise<RailgunPrivateSwapEstimate> {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  const amounts = privateSwapAmounts(active, request)
  const direction = request.direction ?? amounts.direction ?? 'usdt-to-weth'
  const outputMode = request.outputMode ?? 'private'
  if (
    outputMode === 'public-native' &&
    (direction !== 'usdt-to-weth' || !request.recipientAddress)
  ) {
    throw new Error('Public native exit must convert 0zk USDT to ETH')
  }
  if (outputMode === 'private' && request.recipientAddress !== undefined) {
    throw new Error('Private reshield route cannot contain a public recipient')
  }
  if (outputMode === 'public-native') {
    assertEthAddress(active, request.recipientAddress!, 'Public native exit recipient')
  }
  const inputToken = direction === 'weth-to-usdt'
    ? RAILGUN_ETHEREUM_WETH_ADDRESS
    : RAILGUN_ETHEREUM_USDT_ADDRESS
  const outputToken = direction === 'weth-to-usdt'
    ? RAILGUN_ETHEREUM_USDT_ADDRESS
    : RAILGUN_ETHEREUM_WETH_ADDRESS
  const minimumWeth = positiveAtomic(
    request.minimumOutputBeforeShieldAtomic ??
      request.minimumWethBeforeShieldAtomic,
    'Private swap output minimum'
  )
  const gasPrice = positiveGasPrice(request.gasPrice)
  const calls = normalizedCrossContractCalls(active, request.crossContractCalls)
  const minGasLimit = request.minGasLimit
    ? positiveAtomic(request.minGasLimit, 'Private swap minimum gas limit')
    : undefined
  const allowsWethFeeFallback = direction === 'weth-to-usdt'
  const shieldRecipients = outputMode === 'public-native'
    ? []
    : [{
        tokenAddress: outputToken,
        recipientAddress: active.railgunAddress
      }]
  const unshieldInputs = [{
    tokenAddress: inputToken,
    amount: BigInt(amounts.grossInputAmountAtomic ?? amounts.grossUsdtAmountAtomic)
  }]
  const estimateForBroadcaster = async (
    candidate: RailgunBroadcasterQuote
  ): Promise<{
    readonly gasEstimate: bigint
    readonly broadcasterFee: { readonly tokenAddress: string; readonly amount: bigint }
  }> => {
    const estimated = await active.sdk.gasEstimateForUnprovenCrossContractCalls(
      active.shared.TXIDVersion.V2_PoseidonMerkle,
      active.shared.NetworkName.Ethereum,
      active.walletId,
      active.keys.databaseEncryptionKey,
      unshieldInputs,
      [],
      shieldRecipients,
      [],
      calls,
      privateGasDetails(gasPrice, 0n),
      feeTokenDetails(candidate),
      false,
      minGasLimit
    )
    if (estimated.gasEstimate <= 0n) {
      throw new Error('RAILGUN returned an invalid private swap gas estimate')
    }
    const broadcasterFee = active.sdk.calculateBroadcasterFeeERC20Amount(
      feeTokenDetails(candidate),
      privateGasDetails(gasPrice, estimated.gasEstimate)
    )
    return { gasEstimate: estimated.gasEstimate, broadcasterFee }
  }

  let broadcaster = request.reviewedBroadcaster
  let estimatedResult: {
    readonly gasEstimate: bigint
    readonly broadcasterFee: { readonly tokenAddress: string; readonly amount: bigint }
  }
  if (broadcaster) {
    assertFreshBroadcaster(
      broadcaster,
      true,
      allowsWethFeeFallback
        ? supportedBroadcasterFeeTokenAddress(broadcaster.tokenAddress)
        : RAILGUN_ETHEREUM_USDT_ADDRESS
    )
    estimatedResult = await estimateForBroadcaster(broadcaster)
  } else {
    const resolved = await resolveBroadcasterAndEstimate(active, {
      isUnshield: true,
      allowsWethFeeFallback,
      estimate: estimateForBroadcaster
    })
    broadcaster = resolved.broadcaster
    estimatedResult = resolved.estimated
  }
  const { gasEstimate, broadcasterFee } = estimatedResult
  const network = active.shared.NetworkName.Ethereum
  const shieldFee = outputMode === 'public-native'
    ? 0n
    : active.cookbook.getShieldFee(network, minimumWeth)
  const minimumPrivateWeth = outputMode === 'public-native'
    ? 0n
    : active.cookbook.getShieldedAmountAfterFee(network, minimumWeth)
  if (
    broadcasterFee.tokenAddress.toLowerCase() !==
      broadcaster.tokenAddress.toLowerCase() ||
    broadcasterFee.amount <= 0n ||
    (outputMode === 'private' && shieldFee <= 0n) ||
    (outputMode === 'private' && minimumPrivateWeth + shieldFee !== minimumWeth) ||
    (outputMode === 'public-native' &&
      (minimumPrivateWeth !== 0n || shieldFee !== 0n))
  ) {
    throw new Error('Official private swap fee calculation is inconsistent')
  }
  return {
    operationId: request.operationId,
    direction,
    outputMode,
    recipientAddress: request.recipientAddress,
    inputAsset: direction === 'weth-to-usdt' ? '0zk-weth' : '0zk-usdt',
    outputAsset: outputMode === 'public-native'
      ? 'eth'
      : direction === 'weth-to-usdt'
        ? '0zk-usdt'
        : '0zk-weth',
    inputTokenAddress: inputToken,
    outputTokenAddress: outputToken,
    grossInputAmountAtomic:
      amounts.grossInputAmountAtomic ?? amounts.grossUsdtAmountAtomic,
    dexInputAmountAtomic:
      amounts.dexInputAmountAtomic ?? amounts.dexInputUsdtAtomic,
    unshieldFeeInputAtomic:
      amounts.unshieldFeeInputAtomic ?? amounts.unshieldFeeUsdtAtomic,
    minimumOutputBeforeShieldAtomic: minimumWeth.toString(),
    minimumPrivateOutputAtomic: minimumPrivateWeth.toString(),
    shieldFeeOutputAtomic: shieldFee.toString(),
    ...amounts,
    minimumWethBeforeShieldAtomic: minimumWeth.toString(),
    minimumPrivateWethAtomic: minimumPrivateWeth.toString(),
    shieldFeeWethAtomic: shieldFee.toString(),
    gasEstimate: gasEstimate.toString(),
    gasPrice: gasPrice.toString(),
    broadcasterFeeUsdtAtomic: broadcasterFee.amount.toString(),
    overallBatchMinGasPrice: gasPrice.toString(),
    broadcaster
  }
}

function assertPrivateSwapEstimate(
  active: WorkerContext,
  request: RailgunPreparePrivateSwapRequest
): RailgunPrivateSwapEstimate {
  const amounts = privateSwapAmounts(active, request)
  const estimate = request.estimate
  const direction = request.direction ?? amounts.direction ?? 'usdt-to-weth'
  const outputMode = request.outputMode ?? 'private'
  const recipientAddress = request.recipientAddress
  if (outputMode === 'public-native') {
    if (direction !== 'usdt-to-weth' || !recipientAddress) {
      throw new Error('Public native exit must convert 0zk USDT to ETH')
    }
    assertEthAddress(active, recipientAddress, 'Public native exit recipient')
  } else if (recipientAddress !== undefined) {
    throw new Error('Private reshield route cannot contain a public recipient')
  }
  if (
    estimate.operationId !== request.operationId ||
    (estimate.direction ?? 'usdt-to-weth') !== direction ||
    (estimate.outputMode ?? 'private') !== outputMode ||
    (estimate.recipientAddress === undefined) !== (recipientAddress === undefined) ||
    (recipientAddress !== undefined &&
      getAddress(estimate.recipientAddress!) !== getAddress(recipientAddress)) ||
    (estimate.grossInputAmountAtomic ?? estimate.grossUsdtAmountAtomic) !==
      (amounts.grossInputAmountAtomic ?? amounts.grossUsdtAmountAtomic) ||
    (estimate.dexInputAmountAtomic ?? estimate.dexInputUsdtAtomic) !==
      (amounts.dexInputAmountAtomic ?? amounts.dexInputUsdtAtomic) ||
    (estimate.unshieldFeeInputAtomic ?? estimate.unshieldFeeUsdtAtomic) !==
      (amounts.unshieldFeeInputAtomic ?? amounts.unshieldFeeUsdtAtomic) ||
    (estimate.minimumOutputBeforeShieldAtomic ??
      estimate.minimumWethBeforeShieldAtomic) !==
      positiveAtomic(
        request.minimumOutputBeforeShieldAtomic ??
          request.minimumWethBeforeShieldAtomic,
        'Private swap output minimum'
      ).toString() ||
    estimate.gasPrice !== positiveGasPrice(request.gasPrice).toString() ||
    estimate.overallBatchMinGasPrice !== estimate.gasPrice
  ) {
    throw new Error('Private swap proof request differs from its reviewed estimate')
  }
  assertFreshBroadcaster(
    estimate.broadcaster,
    true,
    direction === 'weth-to-usdt'
      ? supportedBroadcasterFeeTokenAddress(estimate.broadcaster.tokenAddress)
      : RAILGUN_ETHEREUM_USDT_ADDRESS
  )
  const calculatedFee = active.sdk.calculateBroadcasterFeeERC20Amount(
    feeTokenDetails(estimate.broadcaster),
    privateGasDetails(
      BigInt(estimate.gasPrice),
      positiveAtomic(estimate.gasEstimate, 'Private swap gas estimate')
    )
  )
  if (
    calculatedFee.tokenAddress.toLowerCase() !==
      estimate.broadcaster.tokenAddress.toLowerCase() ||
    calculatedFee.amount.toString() !== estimate.broadcasterFeeUsdtAtomic
  ) {
    throw new Error('Private swap broadcaster fee differs from review')
  }
  return estimate
}

function preparedPrivateTransaction(
  active: WorkerContext,
  options: {
    readonly operationId: string
    readonly operationKind: RailgunPreparedPrivateTransaction['operationKind']
    readonly useRelayAdapt: boolean
    readonly populated: RailgunPopulateResponse
    readonly gasPrice: string
    readonly broadcaster: RailgunBroadcasterQuote
    readonly expectedShieldNpk?: string
  }
): RailgunPreparedPrivateTransaction {
  const transaction = serializeTransaction(options.populated.transaction)
  const expectedContract = options.useRelayAdapt
    ? RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS
    : RAILGUN_ETHEREUM_PROXY_ADDRESS
  if (transaction.to.toLowerCase() !== expectedContract.toLowerCase()) {
    throw new Error('RAILGUN proof targets an unexpected contract')
  }
  const nullifiers = options.populated.nullifiers
  if (
    !nullifiers ||
    nullifiers.length === 0 ||
    nullifiers.some((value) => !/^0x[a-fA-F0-9]{64}$/u.test(value))
  ) {
    throw new Error('RAILGUN proof returned invalid nullifiers')
  }
  const pois = options.populated.preTransactionPOIsPerTxidLeafPerList
  if (!pois || typeof pois !== 'object' || Array.isArray(pois)) {
    throw new Error('RAILGUN proof returned invalid pre-transaction POIs')
  }
  return {
    version: 1,
    operationId: options.operationId,
    operationKind: options.operationKind,
    useRelayAdapt: options.useRelayAdapt,
    transaction,
    nullifiers: [...nullifiers],
    preTransactionPois: structuredClone(pois),
    ...(options.expectedShieldNpk
      ? { expectedShieldNpk: options.expectedShieldNpk }
      : {}),
    overallBatchMinGasPrice: options.gasPrice,
    broadcaster: structuredClone(options.broadcaster),
    generatedAt: new Date().toISOString()
  }
}

function resultField(
  value: unknown,
  name: string,
  index: number
): unknown {
  if (!value || typeof value !== 'object') {
    throw new Error('Official RAILGUN shield result is malformed')
  }
  return Reflect.get(value, name) ?? Reflect.get(value, index)
}

function resultArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error('Official RAILGUN shield result is malformed')
  }
  return value
}

async function validatePrivateSwapShieldRecipient(
  active: WorkerContext,
  transaction: RailgunSerializedTransaction
): Promise<string> {
  const relay = new Interface(active.engine.ABIRelayAdapt)
  const outer = relay.parseTransaction({ data: transaction.data })
  if (!outer || outer.name !== 'relay') {
    throw new Error('Official private swap did not populate Relay Adapt')
  }
  const actionData = outer.args[1]
  const calls = resultArray(resultField(actionData, 'calls', 3))
  if (calls.length === 0) {
    throw new Error('Official private swap omitted its shield call')
  }
  const shieldCall = calls.at(-1)
  const shield = relay.parseTransaction({
    data: String(resultField(shieldCall, 'data', 1))
  })
  if (!shield || shield.name !== 'shield') {
    throw new Error('Official private swap omitted its WETH shield')
  }
  const requests = resultArray(shield.args[0])
  if (requests.length !== 1) {
    throw new Error('Official private swap produced an ambiguous shield')
  }
  const request = requests[0]
  const preimage = resultField(request, 'preimage', 0)
  const ciphertext = resultField(request, 'ciphertext', 1)
  const encryptedBundle = resultArray(
    resultField(ciphertext, 'encryptedBundle', 0)
  ).map(String)
  if (encryptedBundle.length !== 3) {
    throw new Error('Official private swap shield ciphertext is malformed')
  }
  const shieldKey = String(resultField(ciphertext, 'shieldKey', 1))
  const viewingPrivateKey = Uint8Array.from(
    active.sdk.fullWalletForID(active.walletId).getViewingKeyPair().privateKey
  )
  let sharedKey: Uint8Array | undefined
  try {
    sharedKey = await active.keysUtils.getSharedSymmetricKey(
      viewingPrivateKey,
      active.engine.ByteUtils.hexToBytes(shieldKey)
    )
    if (!sharedKey) {
      throw new Error('Private swap shield is not encrypted to Anonymous')
    }
    const random = active.engine.ShieldNote.decryptRandom(
      encryptedBundle,
      sharedKey
    )
    const masterPublicKey = active.bech32.decodeAddress(
      active.railgunAddress
    ).masterPublicKey
    const expected = active.engine.ByteUtils.nToHex(
      active.engine.ShieldNote.getNotePublicKey(masterPublicKey, random),
      32,
      true
    )
    if (
      String(resultField(preimage, 'npk', 0)).toLowerCase() !==
      expected.toLowerCase()
    ) {
      throw new Error('Private swap shield recipient is not Anonymous')
    }
    return expected
  } finally {
    viewingPrivateKey.fill(0)
    sharedKey?.fill(0)
  }
}

async function validatePreparedPrivateTransaction(
  active: WorkerContext,
  prepared: RailgunPreparedPrivateTransaction
): Promise<void> {
  const expectedContract = prepared.useRelayAdapt
    ? RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS
    : RAILGUN_ETHEREUM_PROXY_ADDRESS
  if (prepared.transaction.to.toLowerCase() !== expectedContract.toLowerCase()) {
    throw new Error('Prepared private transaction changed its contract target')
  }
  const validation = await active.sdk
    .fullWalletForID(active.walletId)
    .isValidSpendableTransaction(
      active.shared.TXIDVersion.V2_PoseidonMerkle,
      active.chain,
      expectedContract,
      {
        to: prepared.transaction.to,
        data: prepared.transaction.data,
        value: BigInt(prepared.transaction.value)
      },
      prepared.useRelayAdapt,
      prepared.preTransactionPois
    )
  if (!validation.isValid) {
    throw new Error('Official RAILGUN spendability validation rejected the proof')
  }
}

async function preparePrivateSwap(
  request: RailgunPreparePrivateSwapRequest
): Promise<RailgunPreparedPrivateTransaction> {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  const estimate = assertPrivateSwapEstimate(active, request)
  const direction = estimate.direction ?? 'usdt-to-weth'
  const outputMode = estimate.outputMode ?? 'private'
  const calls = normalizedCrossContractCalls(active, request.crossContractCalls)
  const minGasLimit = request.minGasLimit
    ? positiveAtomic(request.minGasLimit, 'Private swap minimum gas limit')
    : undefined
  const unshieldAmounts = [{
    tokenAddress: direction === 'weth-to-usdt'
      ? RAILGUN_ETHEREUM_WETH_ADDRESS
      : RAILGUN_ETHEREUM_USDT_ADDRESS,
    amount: BigInt(
      estimate.grossInputAmountAtomic ?? estimate.grossUsdtAmountAtomic
    )
  }]
  const shieldRecipients = outputMode === 'public-native'
    ? []
    : [{
        tokenAddress: direction === 'weth-to-usdt'
          ? RAILGUN_ETHEREUM_USDT_ADDRESS
          : RAILGUN_ETHEREUM_WETH_ADDRESS,
        recipientAddress: active.railgunAddress
      }]
  const broadcasterFeeRecipient = {
    tokenAddress: estimate.broadcaster.tokenAddress,
    amount: BigInt(estimate.broadcasterFeeUsdtAtomic),
    recipientAddress: estimate.broadcaster.railgunAddress
  }
  await active.sdk.generateCrossContractCallsProof(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    active.shared.NetworkName.Ethereum,
    active.walletId,
    active.keys.databaseEncryptionKey,
    unshieldAmounts,
    [],
    shieldRecipients,
    [],
    calls,
    broadcasterFeeRecipient,
    false,
    BigInt(estimate.overallBatchMinGasPrice),
    minGasLimit,
    proofProgress(request.operationId)
  )
  const populated = await active.sdk.populateProvedCrossContractCalls(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    active.shared.NetworkName.Ethereum,
    active.walletId,
    unshieldAmounts,
    [],
    shieldRecipients,
    [],
    calls,
    broadcasterFeeRecipient,
    false,
    BigInt(estimate.overallBatchMinGasPrice),
    privateGasDetails(
      BigInt(estimate.gasPrice),
      BigInt(estimate.gasEstimate)
    )
  )
  const expectedShieldNpk = outputMode === 'public-native'
    ? undefined
    : await validatePrivateSwapShieldRecipient(
        active,
        serializeTransaction(populated.transaction)
      )
  const prepared = preparedPrivateTransaction(active, {
    operationId: request.operationId,
    operationKind: outputMode === 'public-native'
      ? 'usdt-to-native-eth'
      : direction === 'weth-to-usdt'
        ? 'private-weth-to-usdt'
        : 'private-usdt-to-weth',
    useRelayAdapt: true,
    populated,
    gasPrice: estimate.overallBatchMinGasPrice,
    broadcaster: estimate.broadcaster,
    expectedShieldNpk
  })
  await validatePreparedPrivateTransaction(active, prepared)
  return prepared
}

function privateTransferRecipient(
  active: WorkerContext,
  recipientRailgunAddress: string,
  asset: '0zk-usdt' | '0zk-weth',
  amountAtomic: string
): {
  readonly tokenAddress: string
  readonly amount: bigint
  readonly recipientAddress: string
} {
  if (
    !active.sdk.validateRailgunAddress(recipientRailgunAddress) ||
    recipientRailgunAddress.toLowerCase() === active.railgunAddress.toLowerCase()
  ) {
    throw new Error('Private transfer recipient is invalid or belongs to Anonymous')
  }
  return {
    tokenAddress: asset === '0zk-weth'
      ? RAILGUN_ETHEREUM_WETH_ADDRESS
      : RAILGUN_ETHEREUM_USDT_ADDRESS,
    amount: positiveAtomic(amountAtomic, 'Private transfer amount'),
    recipientAddress: recipientRailgunAddress
  }
}

async function selectedNullifiersForTransfer(
  active: WorkerContext,
  input: {
    readonly recipient: {
      readonly tokenAddress: string
      readonly amount: bigint
      readonly recipientAddress: string
    }
    readonly broadcasterFee: bigint
    readonly broadcasterFeeTokenAddress: RailgunBroadcasterFeeTokenAddress
    readonly overallBatchMinGasPrice: bigint
  }
): Promise<readonly string[]> {
  const transactions = await active.txGenerator.generateDummyProofTransactions(
    active.shared.ProofType.Transfer,
    active.shared.NetworkName.Ethereum,
    active.walletId,
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    active.keys.databaseEncryptionKey,
    false,
    undefined,
    [input.recipient],
    [],
    {
      tokenAddress: input.broadcasterFeeTokenAddress,
      amount: input.broadcasterFee
    },
    false,
    input.overallBatchMinGasPrice
  )
  const selected = transactions.flatMap((transaction) =>
    transaction.nullifiers.map(normalizedRailgunNullifier)
  )
  if (selected.length === 0 || new Set(selected).size !== selected.length) {
    throw new Error('Official RAILGUN private transfer note selection is ambiguous')
  }
  return selected
}

async function estimatePrivateTransfer(
  request: RailgunPrivateTransferEstimateRequest
): Promise<RailgunPrivateTransferEstimate> {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  const asset = request.asset ?? '0zk-usdt'
  const recipient = privateTransferRecipient(
    active,
    request.recipientRailgunAddress,
    asset,
    request.amountAtomic ?? request.amountUsdtAtomic ?? ''
  )
  const gasPrice = positiveGasPrice(request.gasPrice)
  const estimateForBroadcaster = async (
    candidate: RailgunBroadcasterQuote
  ): Promise<{
    readonly gasEstimate: bigint
    readonly broadcasterFee: { readonly tokenAddress: string; readonly amount: bigint }
  }> => {
    const estimated = await active.sdk.gasEstimateForUnprovenTransfer(
      active.shared.TXIDVersion.V2_PoseidonMerkle,
      active.shared.NetworkName.Ethereum,
      active.walletId,
      active.keys.databaseEncryptionKey,
      undefined,
      [recipient],
      [],
      privateGasDetails(gasPrice, 0n),
      feeTokenDetails(candidate),
      false
    )
    if (estimated.gasEstimate <= 0n) {
      throw new Error('RAILGUN returned an invalid private transfer gas estimate')
    }
    const broadcasterFee = active.sdk.calculateBroadcasterFeeERC20Amount(
      feeTokenDetails(candidate),
      privateGasDetails(gasPrice, estimated.gasEstimate)
    )
    return { gasEstimate: estimated.gasEstimate, broadcasterFee }
  }

  const resolved = await resolveBroadcasterAndEstimate(active, {
    isUnshield: false,
    allowsWethFeeFallback: asset === '0zk-weth',
    estimate: estimateForBroadcaster
  })
  const broadcaster = resolved.broadcaster
  const estimatedResult = resolved.estimated
  const { gasEstimate, broadcasterFee } = estimatedResult
  if (
    broadcasterFee.tokenAddress.toLowerCase() !==
      broadcaster.tokenAddress.toLowerCase() ||
    broadcasterFee.amount <= 0n
  ) {
    throw new Error('RAILGUN returned an invalid private transfer broadcaster fee')
  }
  const selectedNullifiers = await selectedNullifiersForTransfer(active, {
    recipient,
    broadcasterFee: broadcasterFee.amount,
    broadcasterFeeTokenAddress: broadcaster.tokenAddress,
    overallBatchMinGasPrice: gasPrice
  })
  return {
    operationId: request.operationId,
    recipientRailgunAddress: recipient.recipientAddress,
    asset,
    tokenAddress: recipient.tokenAddress as
      | typeof RAILGUN_ETHEREUM_USDT_ADDRESS
      | typeof RAILGUN_ETHEREUM_WETH_ADDRESS,
    amountAtomic: recipient.amount.toString(),
    amountUsdtAtomic: recipient.amount.toString(),
    gasEstimate: gasEstimate.toString(),
    gasPrice: gasPrice.toString(),
    broadcasterFeeUsdtAtomic: broadcasterFee.amount.toString(),
    overallBatchMinGasPrice: gasPrice.toString(),
    broadcaster,
    selectedNullifiers
  }
}

function assertPrivateTransferEstimate(
  active: WorkerContext,
  request: RailgunPreparePrivateTransferRequest
): {
  readonly estimate: RailgunPrivateTransferEstimate
  readonly recipient: {
    readonly tokenAddress: string
    readonly amount: bigint
    readonly recipientAddress: string
  }
} {
  const asset = request.asset ?? request.estimate.asset ?? '0zk-usdt'
  const recipient = privateTransferRecipient(
    active,
    request.recipientRailgunAddress,
    asset,
    request.amountAtomic ?? request.amountUsdtAtomic ?? ''
  )
  const estimate = request.estimate
  if (
    estimate.operationId !== request.operationId ||
    estimate.recipientRailgunAddress !== recipient.recipientAddress ||
    (estimate.asset ?? '0zk-usdt') !== asset ||
    (estimate.tokenAddress ?? RAILGUN_ETHEREUM_USDT_ADDRESS).toLowerCase() !==
      recipient.tokenAddress.toLowerCase() ||
    (estimate.amountAtomic ?? estimate.amountUsdtAtomic) !==
      recipient.amount.toString() ||
    estimate.gasPrice !== positiveGasPrice(request.gasPrice).toString() ||
    estimate.overallBatchMinGasPrice !== estimate.gasPrice ||
    !Array.isArray(estimate.selectedNullifiers) ||
    estimate.selectedNullifiers.length === 0 ||
    estimate.selectedNullifiers.some(
      (nullifier) => !/^0x[a-fA-F0-9]{64}$/u.test(nullifier)
    )
  ) {
    throw new Error('Private transfer proof request differs from its review')
  }
  assertFreshBroadcaster(
    estimate.broadcaster,
    false,
    asset === '0zk-weth'
      ? supportedBroadcasterFeeTokenAddress(estimate.broadcaster.tokenAddress)
      : RAILGUN_ETHEREUM_USDT_ADDRESS
  )
  const fee = active.sdk.calculateBroadcasterFeeERC20Amount(
    feeTokenDetails(estimate.broadcaster),
    privateGasDetails(
      BigInt(estimate.gasPrice),
      positiveAtomic(estimate.gasEstimate, 'Private transfer gas estimate')
    )
  )
  if (
    fee.tokenAddress.toLowerCase() !==
      estimate.broadcaster.tokenAddress.toLowerCase() ||
    fee.amount.toString() !== estimate.broadcasterFeeUsdtAtomic
  ) {
    throw new Error('Private transfer broadcaster fee differs from review')
  }
  return { estimate, recipient }
}

async function preparePrivateTransfer(
  request: RailgunPreparePrivateTransferRequest
): Promise<RailgunPreparedPrivateTransaction> {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  const { estimate, recipient } = assertPrivateTransferEstimate(active, request)
  const selected = await selectedNullifiersForTransfer(active, {
    recipient,
    broadcasterFee: BigInt(estimate.broadcasterFeeUsdtAtomic),
    broadcasterFeeTokenAddress: estimate.broadcaster.tokenAddress,
    overallBatchMinGasPrice: BigInt(estimate.overallBatchMinGasPrice)
  })
  if (
    selected.length !== estimate.selectedNullifiers.length ||
    selected.some(
      (nullifier, index) =>
        nullifier !== estimate.selectedNullifiers[index]?.toLowerCase()
    )
  ) {
    throw new Error('RAILGUN selected notes changed after private transfer review')
  }
  const broadcasterFeeRecipient = {
    tokenAddress: estimate.broadcaster.tokenAddress,
    amount: BigInt(estimate.broadcasterFeeUsdtAtomic),
    recipientAddress: estimate.broadcaster.railgunAddress
  }
  await active.sdk.generateTransferProof(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    active.shared.NetworkName.Ethereum,
    active.walletId,
    active.keys.databaseEncryptionKey,
    false,
    undefined,
    [recipient],
    [],
    broadcasterFeeRecipient,
    false,
    BigInt(estimate.overallBatchMinGasPrice),
    proofProgress(request.operationId)
  )
  const populated = await active.sdk.populateProvedTransfer(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    active.shared.NetworkName.Ethereum,
    active.walletId,
    false,
    undefined,
    [recipient],
    [],
    broadcasterFeeRecipient,
    false,
    BigInt(estimate.overallBatchMinGasPrice),
    privateGasDetails(
      BigInt(estimate.gasPrice),
      BigInt(estimate.gasEstimate)
    )
  )
  const prepared = preparedPrivateTransaction(active, {
    operationId: request.operationId,
    operationKind:
      (estimate.asset ?? '0zk-usdt') === '0zk-weth'
        ? 'private-weth-transfer'
        : 'private-usdt-transfer',
    useRelayAdapt: false,
    populated,
    gasPrice: estimate.overallBatchMinGasPrice,
    broadcaster: estimate.broadcaster
  })
  if (
    prepared.nullifiers.length !== selected.length ||
    prepared.nullifiers.some(
      (nullifier, index) =>
        nullifier.toLowerCase() !== selected[index]
    )
  ) {
    throw new Error('Private transfer proof selected unreviewed notes')
  }
  await validatePreparedPrivateTransaction(active, prepared)
  return prepared
}

function grossAmountForNetOutput(
  active: WorkerContext,
  target: bigint
): { readonly gross: bigint; readonly net: bigint; readonly fee: bigint } {
  const network = active.shared.NetworkName.Ethereum
  let gross = active.cookbook.getAmountToUnshieldForTarget(network, target)
  for (let index = 0; index < 8; index += 1) {
    const net = active.cookbook.getUnshieldedAmountAfterFee(network, gross)
    if (net >= target) {
      return { gross, net, fee: gross - net }
    }
    gross += 1n
  }
  throw new Error('Official RAILGUN net-output gross-up did not converge')
}

function unshieldAmountsForGross(
  active: WorkerContext,
  request: RailgunUnshieldAmountsRequest
): RailgunUnshieldAmounts {
  const gross = positiveAtomic(
    request.grossPrivateDebitAtomic,
    'Unshield total spend'
  )
  const network = active.shared.NetworkName.Ethereum
  const fee = active.cookbook.getUnshieldFee(network, gross)
  const net = active.cookbook.getUnshieldedAmountAfterFee(network, gross)
  if (fee <= 0n || net <= 0n || fee + net !== gross) {
    throw new Error('Official RAILGUN unshield fee calculation is inconsistent')
  }
  return {
    grossPrivateDebitAtomic: gross.toString(),
    protocolFeeAtomic: fee.toString(),
    netPublicOutputAtomic: net.toString()
  }
}

async function estimateUnshieldCost(
  request: RailgunUnshieldCostEstimateRequest
): Promise<RailgunUnshieldCostEstimate> {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  assertEthAddress(active, request.recipientAddress, 'Unshield recipient')
  const amounts = unshieldAmountsForGross(active, {
    grossPrivateDebitAtomic: request.grossPrivateDebitAtomic
  })
  const gross = positiveAtomic(
    amounts.grossPrivateDebitAtomic,
    'Unshield total spend'
  )
  const gasPrice = positiveGasPrice(request.gasPrice)
  const useRelayAdapt = request.kind === 'weth-to-native-eth'
  const tokenAddress = useRelayAdapt
    ? RAILGUN_ETHEREUM_WETH_ADDRESS
    : RAILGUN_ETHEREUM_USDT_ADDRESS
  const fallbackFeeTokenAddress = useRelayAdapt
    ? RAILGUN_ETHEREUM_USDT_ADDRESS
    : RAILGUN_ETHEREUM_WETH_ADDRESS
  let broadcaster = request.reviewedBroadcaster
  if (broadcaster) {
    assertFreshBroadcaster(
      broadcaster,
      useRelayAdapt,
      supportedBroadcasterFeeTokenAddress(broadcaster.tokenAddress)
    )
  } else {
    broadcaster = await currentBroadcaster(
      active,
      useRelayAdapt,
      tokenAddress,
      fallbackFeeTokenAddress
    )
  }
  const originalGasDetails = privateGasDetails(gasPrice, 0n)
  const estimated = useRelayAdapt
    ? await active.sdk.gasEstimateForUnprovenUnshieldBaseToken(
        active.shared.TXIDVersion.V2_PoseidonMerkle,
        active.shared.NetworkName.Ethereum,
        request.recipientAddress,
        active.walletId,
        active.keys.databaseEncryptionKey,
        { tokenAddress, amount: gross },
        originalGasDetails,
        feeTokenDetails(broadcaster),
        false
      )
    : await active.sdk.gasEstimateForUnprovenUnshield(
        active.shared.TXIDVersion.V2_PoseidonMerkle,
        active.shared.NetworkName.Ethereum,
        active.walletId,
        active.keys.databaseEncryptionKey,
        [{
          tokenAddress,
          amount: gross,
          recipientAddress: request.recipientAddress
        }],
        [],
        originalGasDetails,
        feeTokenDetails(broadcaster),
        false
      )
  if (estimated.gasEstimate <= 0n) {
    throw new Error('RAILGUN returned an invalid unshield gas estimate')
  }
  const broadcasterFee = active.sdk.calculateBroadcasterFeeERC20Amount(
    feeTokenDetails(broadcaster),
    privateGasDetails(gasPrice, estimated.gasEstimate)
  )
  if (broadcasterFee.amount <= 0n) {
    throw new Error('RAILGUN returned an invalid unshield broadcaster fee')
  }
  if (
    broadcasterFee.tokenAddress.toLowerCase() !==
      broadcaster.tokenAddress.toLowerCase()
  ) {
    throw new Error('RAILGUN returned an unexpected unshield fee token')
  }
  return {
    operationId: request.operationId,
    kind: request.kind,
    tokenAddress,
    recipientAddress: request.recipientAddress,
    ...amounts,
    gasEstimate: estimated.gasEstimate.toString(),
    gasPrice: gasPrice.toString(),
    broadcasterFeeUsdtAtomic: broadcasterFee.amount.toString(),
    overallBatchMinGasPrice: gasPrice.toString(),
    broadcaster
  }
}

function assertReviewedUnshieldCost(
  active: WorkerContext,
  request: RailgunUnshieldEstimateRequest,
  amounts: { readonly gross: bigint; readonly net: bigint; readonly fee: bigint },
  tokenAddress: string,
  useRelayAdapt: boolean,
  gasPrice: bigint
): RailgunUnshieldCostEstimate {
  const cost = request.reviewedCost
  if (!cost) throw new Error('Reviewed unshield cost is missing')
  if (
    cost.operationId !== request.operationId ||
    cost.kind !== request.kind ||
    cost.tokenAddress.toLowerCase() !== tokenAddress.toLowerCase() ||
    cost.recipientAddress.toLowerCase() !== request.recipientAddress.toLowerCase() ||
    cost.grossPrivateDebitAtomic !== amounts.gross.toString() ||
    cost.protocolFeeAtomic !== amounts.fee.toString() ||
    cost.netPublicOutputAtomic !== amounts.net.toString() ||
    cost.gasPrice !== gasPrice.toString() ||
    cost.overallBatchMinGasPrice !== cost.gasPrice
  ) {
    throw new Error('Reviewed unshield cost differs from the requested output')
  }
  assertFreshBroadcaster(
    cost.broadcaster,
    useRelayAdapt,
    supportedBroadcasterFeeTokenAddress(cost.broadcaster.tokenAddress)
  )
  const calculatedFee = active.sdk.calculateBroadcasterFeeERC20Amount(
    feeTokenDetails(cost.broadcaster),
    privateGasDetails(
      gasPrice,
      positiveAtomic(cost.gasEstimate, 'Unshield gas estimate')
    )
  )
  if (
    calculatedFee.tokenAddress.toLowerCase() !==
      cost.broadcaster.tokenAddress.toLowerCase() ||
    calculatedFee.amount.toString() !== cost.broadcasterFeeUsdtAtomic
  ) {
    throw new Error('Reviewed unshield broadcaster fee changed')
  }
  return cost
}

async function estimateUnshield(
  request: RailgunUnshieldEstimateRequest
): Promise<RailgunUnshieldEstimate> {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  assertEthAddress(active, request.recipientAddress, 'Unshield recipient')
  const target = positiveAtomic(
    request.targetNetOutputAtomic,
    'Unshield net output'
  )
  const gasPrice = positiveGasPrice(request.gasPrice)
  const amounts = grossAmountForNetOutput(active, target)
  const useRelayAdapt = request.kind === 'weth-to-native-eth'
  const tokenAddress = useRelayAdapt
    ? RAILGUN_ETHEREUM_WETH_ADDRESS
    : RAILGUN_ETHEREUM_USDT_ADDRESS
  const cost = request.reviewedCost
    ? assertReviewedUnshieldCost(
        active,
        request,
        amounts,
        tokenAddress,
        useRelayAdapt,
        gasPrice
      )
    : await estimateUnshieldCost({
        operationId: request.operationId,
        kind: request.kind,
        grossPrivateDebitAtomic: amounts.gross.toString(),
        recipientAddress: request.recipientAddress,
        gasPrice: gasPrice.toString()
      })
  const selectedNotes = await selectedNotesForUnshield(active, {
    kind: request.kind,
    tokenAddress,
    grossAmount: amounts.gross,
    recipientAddress: request.recipientAddress,
    broadcasterFee: BigInt(cost.broadcasterFeeUsdtAtomic),
    broadcasterFeeTokenAddress: cost.broadcaster.tokenAddress,
    overallBatchMinGasPrice: gasPrice
  })
  return {
    ...cost,
    targetNetOutputAtomic: target.toString(),
    selectedNotes
  }
}

function assertUnshieldEstimate(
  active: WorkerContext,
  request: RailgunPrepareUnshieldRequest
): RailgunUnshieldEstimate {
  const estimate = request.estimate
  const target = positiveAtomic(request.targetNetOutputAtomic, 'Unshield net output')
  const amounts = grossAmountForNetOutput(active, target)
  const useRelayAdapt = request.kind === 'weth-to-native-eth'
  const tokenAddress = useRelayAdapt
    ? RAILGUN_ETHEREUM_WETH_ADDRESS
    : RAILGUN_ETHEREUM_USDT_ADDRESS
  if (
    estimate.operationId !== request.operationId ||
    estimate.kind !== request.kind ||
    estimate.tokenAddress.toLowerCase() !== tokenAddress.toLowerCase() ||
    estimate.recipientAddress.toLowerCase() !== request.recipientAddress.toLowerCase() ||
    estimate.targetNetOutputAtomic !== target.toString() ||
    estimate.grossPrivateDebitAtomic !== amounts.gross.toString() ||
    estimate.protocolFeeAtomic !== amounts.fee.toString() ||
    estimate.netPublicOutputAtomic !== amounts.net.toString() ||
    estimate.gasPrice !== positiveGasPrice(request.gasPrice).toString() ||
    estimate.overallBatchMinGasPrice !== estimate.gasPrice ||
    !Array.isArray(estimate.selectedNotes) ||
    estimate.selectedNotes.length === 0 ||
    estimate.selectedNotes.some(
      (note) =>
        !/^0x[a-fA-F0-9]{64}$/u.test(note.nullifier) ||
        !Number.isSafeInteger(note.eligibilityBlock) ||
        note.eligibilityBlock < 0
    )
  ) {
    throw new Error('Unshield proof request differs from its reviewed estimate')
  }
  assertFreshBroadcaster(
    estimate.broadcaster,
    useRelayAdapt,
    supportedBroadcasterFeeTokenAddress(estimate.broadcaster.tokenAddress)
  )
  const fee = active.sdk.calculateBroadcasterFeeERC20Amount(
    feeTokenDetails(estimate.broadcaster),
    privateGasDetails(
      BigInt(estimate.gasPrice),
      positiveAtomic(estimate.gasEstimate, 'Unshield gas estimate')
    )
  )
  if (fee.amount.toString() !== estimate.broadcasterFeeUsdtAtomic) {
    throw new Error('Unshield broadcaster fee differs from review')
  }
  return estimate
}

async function prepareUnshield(
  request: RailgunPrepareUnshieldRequest
): Promise<RailgunPreparedPrivateTransaction> {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  assertEthAddress(active, request.recipientAddress, 'Unshield recipient')
  const estimate = assertUnshieldEstimate(active, request)
  const useRelayAdapt = request.kind === 'weth-to-native-eth'
  const amount = {
    tokenAddress: estimate.tokenAddress,
    amount: BigInt(estimate.grossPrivateDebitAtomic)
  }
  const selectedNotes = await selectedNotesForUnshield(active, {
    kind: estimate.kind,
    tokenAddress: estimate.tokenAddress,
    grossAmount: BigInt(estimate.grossPrivateDebitAtomic),
    recipientAddress: estimate.recipientAddress,
    broadcasterFee: BigInt(estimate.broadcasterFeeUsdtAtomic),
    broadcasterFeeTokenAddress: estimate.broadcaster.tokenAddress,
    overallBatchMinGasPrice: BigInt(estimate.overallBatchMinGasPrice)
  })
  if (
    selectedNotes.length !== estimate.selectedNotes.length ||
    selectedNotes.some(
      (note, index) =>
        note.nullifier !== estimate.selectedNotes[index]?.nullifier ||
        note.eligibilityBlock !==
          estimate.selectedNotes[index]?.eligibilityBlock
    )
  ) {
    throw new Error('RAILGUN selected notes changed after withdrawal review')
  }
  const broadcasterFeeRecipient = {
    tokenAddress: estimate.broadcaster.tokenAddress,
    amount: BigInt(estimate.broadcasterFeeUsdtAtomic),
    recipientAddress: estimate.broadcaster.railgunAddress
  }
  if (useRelayAdapt) {
    await active.sdk.generateUnshieldBaseTokenProof(
      active.shared.TXIDVersion.V2_PoseidonMerkle,
      active.shared.NetworkName.Ethereum,
      request.recipientAddress,
      active.walletId,
      active.keys.databaseEncryptionKey,
      amount,
      broadcasterFeeRecipient,
      false,
      BigInt(estimate.overallBatchMinGasPrice),
      proofProgress(request.operationId)
    )
  } else {
    await active.sdk.generateUnshieldProof(
      active.shared.TXIDVersion.V2_PoseidonMerkle,
      active.shared.NetworkName.Ethereum,
      active.walletId,
      active.keys.databaseEncryptionKey,
      [{ ...amount, recipientAddress: request.recipientAddress }],
      [],
      broadcasterFeeRecipient,
      false,
      BigInt(estimate.overallBatchMinGasPrice),
      proofProgress(request.operationId)
    )
  }
  const gasDetails = privateGasDetails(
    BigInt(estimate.gasPrice),
    BigInt(estimate.gasEstimate)
  )
  const populated = useRelayAdapt
    ? await active.sdk.populateProvedUnshieldBaseToken(
        active.shared.TXIDVersion.V2_PoseidonMerkle,
        active.shared.NetworkName.Ethereum,
        request.recipientAddress,
        active.walletId,
        amount,
        broadcasterFeeRecipient,
        false,
        BigInt(estimate.overallBatchMinGasPrice),
        gasDetails
      )
    : await active.sdk.populateProvedUnshield(
        active.shared.TXIDVersion.V2_PoseidonMerkle,
        active.shared.NetworkName.Ethereum,
        active.walletId,
        [{ ...amount, recipientAddress: request.recipientAddress }],
        [],
        broadcasterFeeRecipient,
        false,
        BigInt(estimate.overallBatchMinGasPrice),
        gasDetails
      )
  const prepared = preparedPrivateTransaction(active, {
    operationId: request.operationId,
    operationKind: request.kind,
    useRelayAdapt,
    populated,
    gasPrice: estimate.overallBatchMinGasPrice,
    broadcaster: estimate.broadcaster
  })
  await validatePreparedPrivateTransaction(active, prepared)
  return prepared
}

async function broadcastPrivateTransaction(
  request: RailgunBroadcastPrivateTransactionRequest
): Promise<RailgunBroadcastPrivateTransactionResult> {
  const active = activePrivateContext()
  const reviewedPrepared = request.prepared
  const prepared = {
    ...reviewedPrepared,
    broadcaster: refreshedBroadcasterForSend(
      active,
      reviewedPrepared.broadcaster
    )
  }
  assertOperationId(prepared.operationId)
  const allowsAlternateFeeToken =
    prepared.operationKind === 'usdt' ||
    prepared.operationKind === 'weth-to-native-eth' ||
    prepared.operationKind === 'private-weth-to-usdt' ||
    prepared.operationKind === 'private-weth-transfer'
  assertFreshBroadcaster(
    prepared.broadcaster,
    prepared.useRelayAdapt,
    allowsAlternateFeeToken
      ? supportedBroadcasterFeeTokenAddress(prepared.broadcaster.tokenAddress)
      : RAILGUN_ETHEREUM_USDT_ADDRESS,
    RAILGUN_BROADCASTER_SEND_MINIMUM_TTL_MS
  )
  await validatePreparedPrivateTransaction(active, prepared)
  const broadcasterTransaction = await active.BroadcasterTransaction.create(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    prepared.transaction.to,
    prepared.transaction.data,
    prepared.broadcaster.railgunAddress,
    prepared.broadcaster.feesId,
    active.chain,
    prepared.nullifiers,
    BigInt(prepared.overallBatchMinGasPrice),
    prepared.useRelayAdapt,
    prepared.preTransactionPois
  )
  let transactionHash: string
  try {
    transactionHash = await broadcasterTransaction.send()
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined
    if (cause instanceof Error || typeof cause === 'string') {
      throw new Error(
        `RAILGUN broadcaster rejected the private transaction: ${safeError(cause)}`
      )
    }
    throw error
  }
  if (!/^0x[a-fA-F0-9]{64}$/u.test(transactionHash)) {
    throw new Error('RAILGUN broadcaster returned an invalid transaction hash')
  }
  return {
    operationId: prepared.operationId,
    transactionHash,
    submittedAt: new Date().toISOString()
  }
}

function validateRelayAdaptReceipt(
  request: RailgunRelayAdaptReceiptRequest
): RailgunRelayAdaptReceiptResult {
  const active = activePrivateContext()
  assertOperationId(request.operationId)
  if (!Array.isArray(request.logs) || request.logs.length > 10_000) {
    throw new Error('Relay Adapt receipt logs are invalid')
  }
  const logs = request.logs.map((log) => {
    assertEthAddress(active, log.address, 'Relay Adapt receipt log address')
    if (
      !Array.isArray(log.topics) ||
      log.topics.some((topic: string) => !/^0x[a-fA-F0-9]{64}$/u.test(topic)) ||
      !/^0x(?:[a-fA-F0-9]{2})*$/u.test(log.data)
    ) {
      throw new Error('Relay Adapt receipt log is invalid')
    }
    return { address: log.address, topics: [...log.topics], data: log.data }
  })
  const error = active.sdk.getRelayAdaptTransactionError(
    active.shared.TXIDVersion.V2_PoseidonMerkle,
    logs
  )
  return {
    operationId: request.operationId,
    succeeded: !error,
    ...(error ? { error: safeError(error) } : {})
  }
}

async function stop(): Promise<void> {
  scanRecovery.stop()
  const active = context
  context = undefined
  networkBridge.rejectAll('Anonymous RAILGUN stopped')
  if (!active) {
    status = emptyAnonymousRailgunStatus()
    emitStatus(status)
    return
  }
  try {
    await active.broadcasterLifecycle.deactivate().catch(() => undefined)
    active.wakuStarted = false
    if (active.providerLoaded) {
      await active.sdk
        .unloadProvider(active.shared.NetworkName.Ethereum)
        .catch(() => undefined)
    }
    try {
      active.sdk.unloadWalletByID(active.walletId)
    } catch {
      // Continue shutdown so the engine, Waku agent, and derived keys are always released.
    }
    if (active.engineStarted) {
      await active.sdk.stopRailgunEngine().catch(() => undefined)
    }
  } finally {
    try {
      active.wakuAgent.destroy()
    } finally {
      active.keys.wipe()
    }
  }
  status = emptyAnonymousRailgunStatus()
  emitStatus(status)
}

async function executeCommand(command: RailgunWorkerCommand): Promise<unknown> {
  if (command.type !== 'command') return undefined
  switch (command.method) {
    case 'initialize':
      await initialize(command.payload)
      return status
    case 'get-status':
      return status
    case 'get-shield-signature-message': {
      const active = context
      if (!active) throw new Error('Anonymous RAILGUN is not initialized')
      return active.sdk.getShieldPrivateKeySignatureMessage()
    }
    case 'get-history':
      return privateHistory()
    case 'refresh-balances':
      return refreshBalances()
    case 'prepare-shield':
      return prepareShield(command.payload)
    case 'get-private-swap-amounts':
      return privateSwapAmounts(activePrivateContext(), command.payload)
    case 'estimate-private-swap':
      return estimatePrivateSwap(command.payload)
    case 'prepare-private-swap':
      return preparePrivateSwap(command.payload)
    case 'estimate-private-transfer':
      return estimatePrivateTransfer(command.payload)
    case 'prepare-private-transfer':
      return preparePrivateTransfer(command.payload)
    case 'estimate-unshield':
      return estimateUnshield(command.payload)
    case 'get-unshield-amounts':
      return unshieldAmountsForGross(activePrivateContext(), command.payload)
    case 'estimate-unshield-cost':
      return estimateUnshieldCost(command.payload)
    case 'prepare-unshield':
      return prepareUnshield(command.payload)
    case 'broadcast-private-transaction':
      return broadcastPrivateTransaction(command.payload)
    case 'validate-relay-adapt-receipt':
      return validateRelayAdaptReceipt(command.payload)
    case 'stop':
      await stop()
      return status
  }
}

parentPort.on('message', (command: RailgunWorkerCommand) => {
  if (command.type !== 'command') return
  commandQueue = commandQueue.then(async () => {
    try {
      const result = await executeCommand(command)
      parentPort!.postMessage({
        type: 'response',
        id: command.id,
        result
      } satisfies RailgunWorkerEvent)
    } catch (error) {
      parentPort!.postMessage({
        type: 'response',
        id: command.id,
        error: safeError(error)
      } satisfies RailgunWorkerEvent)
    }
  })
})
