import type {
  OperationalWalletProfileKind,
  SwapGasEstimate,
  SwapRouteHop
} from './wallet'

export type AnonymousPrivateAsset = '0zk-usdt' | '0zk-weth'

export type AnonymousShieldOutKind =
  | 'usdt'
  | 'weth-to-native-eth'
  | 'usdt-to-native-eth'

export type AnonymousRailgunPhase =
  | 'stopped'
  | 'starting'
  | 'scanning'
  | 'ready'
  | 'error'

export interface AnonymousRailgunBucketBalances {
  readonly spendable: string
  readonly shieldPending: string
  readonly shieldBlocked: string
  readonly proofSubmitted: string
  readonly missingInternalPoi: string
  readonly missingExternalPoi: string
}

export interface AnonymousRailgunScanState {
  readonly utxoStatus?: string
  readonly utxoProgress: number
  readonly txidStatus?: string
  readonly txidProgress: number
}

export interface AnonymousRailgunPoiState {
  readonly status?: string
  readonly progress: number
  readonly listKey?: string
  readonly operationId?: string
  readonly error?: string
}

export interface AnonymousRailgunBroadcasterState {
  readonly started: boolean
  readonly status?: string
  readonly meshPeers: number
  readonly pubSubPeers: number
}

export interface AnonymousRailgunStatus {
  readonly phase: AnonymousRailgunPhase
  readonly initialized: boolean
  readonly networkReady: boolean
  /** Cached private balances were decrypted, even if the latest scan is incomplete. */
  readonly balancesLoaded: boolean
  readonly walletId?: string
  readonly railgunAddress?: string
  readonly balances: AnonymousRailgunBucketBalances
  readonly wethBalances?: AnonymousRailgunBucketBalances
  readonly scan: AnonymousRailgunScanState
  readonly poi: AnonymousRailgunPoiState
  readonly broadcaster: AnonymousRailgunBroadcasterState
  readonly lastUpdatedAt: string
  readonly error?: string
}

export interface ARXAnonymousPrivacyApi {
  getStatus(): Promise<AnonymousRailgunStatus>
  refresh(): Promise<AnonymousRailgunStatus>
  getPrivateHistory(): Promise<readonly AnonymousRailgunHistoryItem[]>
  getWithdrawalActivity(
    asset?: AnonymousPrivateAsset
  ): Promise<WithdrawalActivityReport | undefined>
  previewPrivateSwap(request: {
    readonly inputAsset?: AnonymousPrivateAsset
    readonly amount?: string
    /** Backward-compatible Agent plugin field. */
    readonly amountUsdt?: string
  }): Promise<AnonymousPrivateOperationPreview>
  previewPrivateTransfer(request: {
    readonly recipientRailgunAddress: string
    readonly asset?: AnonymousPrivateAsset
    readonly amount?: string
    /** Backward-compatible Agent plugin field. */
    readonly amountUsdt?: string
  }): Promise<AnonymousPrivateOperationPreview>
  previewUnshield(request: {
    readonly kind: AnonymousShieldOutKind
    /** Exact public output for direct unshields. */
    readonly netOutput?: string
    /** Total private USDT spend, including broadcaster fee, for USDT -> ETH. */
    readonly amount?: string
  }): Promise<AnonymousPrivateOperationPreview>
  authorizePrivateOperation(
    operationId: string
  ): Promise<AnonymousPrivateOperation>
  listPrivateOperations(): Promise<readonly AnonymousPrivateOperation[]>
}

export type AnonymousRailgunHistoryCategory =
  | 'shield'
  | 'receive'
  | 'send'
  | 'swap'
  | 'unshield'
  | 'unknown'

export interface AnonymousRailgunHistoryAmount {
  readonly asset: AnonymousPrivateAsset
  readonly amountAtomic: string
  readonly counterpartyAddress?: string
  readonly balanceBucket?: string
  readonly hasValidPoi: boolean
}

export interface AnonymousRailgunHistoryItem {
  readonly id: string
  readonly txid: string
  readonly category: AnonymousRailgunHistoryCategory
  readonly timestamp?: string
  readonly blockNumber?: number
  readonly received: readonly AnonymousRailgunHistoryAmount[]
  readonly sent: readonly AnonymousRailgunHistoryAmount[]
  readonly unshielded: readonly AnonymousRailgunHistoryAmount[]
  readonly change: readonly AnonymousRailgunHistoryAmount[]
  readonly broadcasterFeeUsdtAtomic?: string
}

export type AnonymousPrivateOperationKind =
  | 'private-usdt-to-weth'
  | 'private-weth-to-usdt'
  | 'private-usdt-transfer'
  | 'private-weth-transfer'
  | 'usdt'
  | 'weth-to-native-eth'
  | 'usdt-to-native-eth'

export type AnonymousPrivateOperationStage =
  | 'reviewed'
  | 'authorized'
  | 'proof-generating'
  | 'proof-ready'
  | 'broadcasting'
  | 'confirming'
  | 'confirmed'
  | 'failed'

export interface AnonymousPrivateOperationPreview {
  readonly version: 1
  readonly id: string
  readonly kind: AnonymousPrivateOperationKind
  readonly inputAsset: '0zk-usdt' | '0zk-weth'
  readonly outputAsset: '0zk-usdt' | '0zk-weth' | 'usdt' | 'eth'
  readonly inputAmountAtomic: string
  readonly outputAmountAtomic: string
  readonly minimumOutputAtomic: string
  readonly protocolFeeAtomic: string
  readonly protocolFees: readonly {
    readonly asset: 'usdt' | 'weth'
    readonly amountAtomic: string
    readonly label: 'RAILGUN unshield deduction' | 'RAILGUN reshield deduction'
  }[]
  /** Defaults to USDT for encrypted records written before 0.1.46. */
  readonly broadcasterFeeAsset?: 'usdt' | 'weth'
  /**
   * Atomic broadcaster fee in `broadcasterFeeAsset`. The legacy property name
   * is retained for backward-compatible encrypted operation recovery.
   */
  readonly broadcasterFeeUsdtAtomic: string
  readonly gasEstimate: string
  readonly gasPrice: string
  readonly recipientAddress?: string
  readonly privateRecipientAddress?: string
  /** Public wallet whose Wallet view initiated this review. */
  readonly walletContextProfile?: OperationalWalletProfileKind
  /** Local post-eligibility recommendation evidence for an exact USDT note selection. */
  readonly withdrawalActivity?: WithdrawalActivityReport
  readonly routeLabel: string
  readonly routeHops: readonly string[]
  readonly expiresAt: string
  readonly userAuthorizationRequired: true
  readonly automaticFundingStage: false
}

export interface AnonymousPrivateOperation {
  readonly version: 1
  readonly id: string
  readonly kind: AnonymousPrivateOperationKind
  readonly stage: AnonymousPrivateOperationStage
  readonly preview: AnonymousPrivateOperationPreview
  readonly createdAt: string
  readonly updatedAt: string
  readonly proofGeneratedAt?: string
  readonly publicTransactionHash?: string
  readonly submittedAt?: string
  readonly confirmedAt?: string
  readonly blockNumber?: number
  readonly networkFeeWei?: string
  /** Exact public receipt output, or reconciled new spendable private output. */
  readonly settledOutputAtomic?: string
  /** Exact private USDT removed from all RAILGUN buckets at settlement. */
  readonly settledPrivateUsdtDebitAtomic?: string
  /** Exact private WETH removed from all RAILGUN buckets at settlement. */
  readonly settledPrivateWethDebitAtomic?: string
  /** Total USDT value that remained shielded after settlement. */
  readonly settledPrivateUsdtRemainderAtomic?: string
  /** Total WETH value that remained shielded after settlement. */
  readonly settledPrivateWethRemainderAtomic?: string
  /** Official post-chain private history entries that reconciled this send. */
  readonly settledPrivateHistoryTxids?: readonly string[]
  readonly error?: string
  readonly recoverable?: boolean
}

export type WithdrawalActivityDenomination = 100 | 500 | 1000
export type EthWithdrawalActivityDenomination = '0.1' | '0.5' | '1'
export type WithdrawalActivityTone = 'red' | 'yellow' | 'green'
export type WithdrawalActivityLabel =
  | 'Unsafe'
  | 'Weak activity'
  | 'Okay'
  | 'Good / Safe activity'

export interface WithdrawalActivityCard {
  readonly asset: AnonymousPrivateAsset
  readonly denomination:
    | WithdrawalActivityDenomination
    | EthWithdrawalActivityDenomination
  /** Present only for the stablecoin cards retained for compatibility. */
  readonly denominationUsd?: WithdrawalActivityDenomination
  readonly netOutputAtomic: string
  readonly similarityBandAtomic: string
  readonly comparableConfirmedCount: number
  readonly tone: WithdrawalActivityTone
  readonly label: WithdrawalActivityLabel
  readonly matchingTransactionHashes: readonly string[]
}

export interface WithdrawalActivityReport {
  readonly version: 1
  readonly asset: AnonymousPrivateAsset
  readonly eligibilityBlock: number
  readonly scannedFromBlock: number
  readonly scannedToBlock: number
  readonly confirmationDepth: number
  readonly generatedAt: string
  readonly cards: readonly [
    WithdrawalActivityCard,
    WithdrawalActivityCard,
    WithdrawalActivityCard
  ]
}

export type AnonymousFundingSourceProfile = OperationalWalletProfileKind
export type AnonymousFundingSourceAsset = 'eth' | 'usdt'
export type AnonymousFundingTargetAsset = AnonymousPrivateAsset
export type AnonymousFundingStage =
  | 'reviewed'
  | 'authorized'
  | 'public-swap-submitting'
  | 'public-swap-confirming'
  | 'public-swap-confirmed'
  | 'approval-reset-submitting'
  | 'approval-reset-confirming'
  | 'approval-reset-confirmed'
  | 'approval-submitting'
  | 'approval-confirming'
  | 'approval-confirmed'
  | 'shield-submitting'
  | 'shield-confirming'
  | 'shield-confirmed'
  | 'poi-standby'
  | 'poi-generating'
  | 'spendable'
  | 'failed'

export interface AnonymousFundingDecodedAction {
  readonly kind:
    | 'public-swap'
    | 'public-wrap'
    | 'approval-reset'
    | 'approval'
    | 'shield'
  readonly chainId: 1
  readonly contract: string
  readonly functionName: string
  readonly tokenAddress?: string
  readonly amountAtomic?: string
  readonly nativeValueAtomic: string
  readonly calldataHash: string
}

export interface AnonymousFundingOperation {
  readonly version: 1
  readonly id: string
  readonly authorizationScope: 'funded-test' | 'user'
  readonly sourceProfile: AnonymousFundingSourceProfile
  readonly destinationProfile: 'anonymous'
  readonly sourceAsset: AnonymousFundingSourceAsset
  readonly sourceAmount: string
  /** Canonical principal in the terminal asset's atomic units. */
  readonly principalAtomic?: string
  /** Legacy USDT-named alias retained for persisted operation compatibility. */
  readonly principalUsdtAtomic: string
  readonly terminalAsset: AnonymousFundingTargetAsset
  readonly automaticUnshield: false
  readonly stage: AnonymousFundingStage
  readonly createdAt: string
  readonly updatedAt: string
  readonly expectedPrivateUsdtAtomic?: string
  readonly minimumPrivateUsdtAtomic?: string
  readonly baselinePrivateUsdtAtomic?: string
  readonly baselinePrivateWethAtomic?: string
  readonly expectedPrivateAtomic?: string
  readonly minimumPrivateAtomic?: string
  readonly baselinePrivateAtomic?: string
  readonly quoteId?: string
  readonly quoteProvider?: string
  readonly quoteExpiresAt?: string
  readonly maximumPublicSwapNetworkFeeWei?: string
  readonly publicSwapRouteCommitment?: string
  readonly publicSwapHash?: string
  readonly publicSwapRetryCount?: number
  readonly lastPublicSwapRetryError?: string
  readonly nextPublicSwapRetryAt?: string
  readonly approvalResetHash?: string
  readonly approvalHash?: string
  readonly shieldHash?: string
  /** Durable start of the official one-hour shield POI standby window. */
  readonly shieldConfirmedAt?: string
  readonly poiOperationId?: string
  readonly eligibilityBlock?: number
  readonly decodedActions: readonly AnonymousFundingDecodedAction[]
  readonly error?: string
  readonly recoverable?: boolean
}

export interface AnonymousFundingPreview {
  readonly id: string
  readonly sourceProfile: AnonymousFundingSourceProfile
  readonly destinationProfile: 'anonymous'
  readonly sourceAsset: AnonymousFundingSourceAsset
  readonly sourceAmount: string
  readonly targetAsset: AnonymousFundingTargetAsset
  readonly shieldAmountAtomic: string
  readonly expectedPrivateAtomic: string
  readonly minimumPrivateAtomic: string
  readonly protocolDeductionAtomic: string
  /** Gross amount assigned to ARX's fixed private RAILGUN treasury note. */
  readonly arxFeeAtomic: string
  readonly arxFeeBasisPoints: number
  readonly arxFeeTreasuryAddress: string
  readonly shieldUsdtAtomic: string
  readonly expectedPrivateUsdtAtomic: string
  readonly minimumPrivateUsdtAtomic: string
  readonly protocolDeductionUsdtAtomic: string
  /** Public conversion plus approval/reset and shield gas at reviewed caps. */
  readonly maximumPublicNetworkFeeWei: string
  readonly maximumApprovalShieldNetworkFeeWei: string
  readonly approvalRequired: boolean
  readonly resetRequired: boolean
  readonly publicSwap?: {
    readonly quoteId: string
    readonly provider: string
    readonly expectedUsdt: string
    readonly minimumUsdt: string
    readonly protocolVersion: 'v2' | 'v3' | 'v4'
    readonly route: readonly SwapRouteHop[]
    readonly routeCommitment: string
    readonly providerFeeBasisPoints: number
    readonly effectiveSlippageBasisPoints: number
    readonly priceImpactBasisPoints?: number
    readonly blockNumber: number
    readonly networkFeeWei: string
    readonly gas: SwapGasEstimate
    readonly executionProtection: {
      readonly mode: 'mev-blocker-fullprivacy'
      readonly label: string
      readonly failClosed: true
    }
    readonly freshnessProtection: {
      readonly mode: 'onchain-deadline'
      readonly label: string
      readonly onchainDeadline: true
    }
    readonly expiresAt: string
  }
  readonly stages: readonly string[]
  readonly successfulTerminalAsset: AnonymousFundingTargetAsset
  readonly automaticUnshield: false
  readonly expiresAt: string
}

export interface ARXPrivateTransferApi {
  preview(request: {
    readonly sourceAsset: AnonymousFundingSourceAsset
    readonly sourceAmount: string
    readonly targetAsset?: AnonymousFundingTargetAsset
  }): Promise<AnonymousFundingPreview>
  authorize(previewId: string): Promise<AnonymousFundingOperation>
  listOperations(): Promise<readonly AnonymousFundingOperation[]>
}
