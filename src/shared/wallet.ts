import type {
  AddCustomEvmNetworkRequest,
  AddCustomAssetRequest,
  CustomAssetId,
  CustomEvmNetworkId,
  RemoveCustomAssetRequest,
  RemoveCustomEvmNetworkRequest,
  SetAssetVisibilityRequest,
  WalletAssetKey,
  WalletNetworkKey,
  WalletAssetCatalog
} from './assets'

export const BTC_ADDRESS_TYPES = [
  'taproot',
  'nativeSegwit',
  'nestedSegwit',
  'legacy'
] as const

export type BtcAddressType = (typeof BTC_ADDRESS_TYPES)[number]

export const BTC_ADDRESS_TYPE_LABELS: Record<BtcAddressType, string> = {
  taproot: 'Taproot',
  nativeSegwit: 'Native SegWit',
  nestedSegwit: 'Nested SegWit',
  legacy: 'Legacy'
}

export const BTC_ADDRESS_TYPE_NETWORK_IDS: Record<BtcAddressType, WalletNetworkId> = {
  taproot: 'bitcoin-taproot',
  nativeSegwit: 'bitcoin-native-segwit',
  nestedSegwit: 'bitcoin-nested-segwit',
  legacy: 'bitcoin-legacy'
}

export const SOLANA_NETWORK_IDS = ['solana'] as const

export type SolanaWalletNetworkId = (typeof SOLANA_NETWORK_IDS)[number]

export const EVM_WALLET_NETWORK_IDS = [
  'ethereum',
  'bsc',
  'base',
  'arbitrum',
  'polygon',
  'avalanche',
  'optimism',
  'hyperevm',
  'plasma',
  'monad'
] as const

export type EvmWalletNetworkId = (typeof EVM_WALLET_NETWORK_IDS)[number]

export const WALLET_ASSET_IDS = [
  'btc',
  'eth',
  'usdt',
  'usdc',
  'dai',
  'sol',
  'bnb',
  'pol',
  'avax',
  'hype',
  'xpl',
  'mon',
  'trx',
  'ton',
  'xrp',
  'sui',
  'xlm',
  'apt',
  'rune',
  'cacao',
  'doge',
  'ltc',
  'bch',
  'xmr',
  'zec',
  'zec-unshielded'
] as const

export type WalletAssetId = (typeof WALLET_ASSET_IDS)[number]

export const EVM_NATIVE_ASSET_BY_NETWORK = {
  ethereum: 'eth',
  bsc: 'bnb',
  base: 'eth',
  arbitrum: 'eth',
  polygon: 'pol',
  avalanche: 'avax',
  optimism: 'eth',
  hyperevm: 'hype',
  plasma: 'xpl',
  monad: 'mon'
} as const satisfies Record<EvmWalletNetworkId, WalletAssetId>

export const TRON_WALLET_NETWORK_IDS = ['tron-mainnet'] as const

export type TronWalletNetworkId = (typeof TRON_WALLET_NETWORK_IDS)[number]

export const WALLET_CORE_PRODUCT_NETWORK_IDS = [
  'ton-mainnet',
  'xrp-mainnet',
  'sui-mainnet',
  'stellar-mainnet',
  'aptos-mainnet',
  'thorchain-mainnet',
  'mayachain-mainnet'
] as const

export type WalletCoreProductNetworkId =
  (typeof WALLET_CORE_PRODUCT_NETWORK_IDS)[number]

export const UTXO_PRODUCT_NETWORK_TARGETS = [
  { assetId: 'doge', networkId: 'dogecoin-mainnet' },
  { assetId: 'ltc', networkId: 'litecoin-mainnet' },
  { assetId: 'bch', networkId: 'bitcoin-cash-mainnet' }
] as const satisfies readonly {
  assetId: Extract<WalletAssetId, 'doge' | 'ltc' | 'bch'>
  networkId: string
}[]

export type UtxoProductNetworkId =
  (typeof UTXO_PRODUCT_NETWORK_TARGETS)[number]['networkId']

export const UTXO_PRODUCT_NETWORK_IDS: readonly UtxoProductNetworkId[] =
  Object.freeze(
    UTXO_PRODUCT_NETWORK_TARGETS.map((target) => target.networkId)
  )

export const PRIVACY_WALLET_NETWORK_IDS = [
  'monero-mainnet',
  'zcash-mainnet'
] as const

export type PrivacyWalletNetworkId =
  (typeof PRIVACY_WALLET_NETWORK_IDS)[number]

export const WALLET_NETWORK_IDS = [
  'bitcoin-taproot',
  'bitcoin-native-segwit',
  'bitcoin-nested-segwit',
  'bitcoin-legacy',
  ...EVM_WALLET_NETWORK_IDS,
  ...SOLANA_NETWORK_IDS,
  ...TRON_WALLET_NETWORK_IDS,
  ...WALLET_CORE_PRODUCT_NETWORK_IDS,
  ...UTXO_PRODUCT_NETWORK_IDS,
  ...PRIVACY_WALLET_NETWORK_IDS
] as const

export type WalletNetworkId = (typeof WALLET_NETWORK_IDS)[number]

export function isTronWalletNetworkId(
  networkId: WalletNetworkId
): networkId is TronWalletNetworkId {
  return networkId === 'tron-mainnet'
}

export function isSolanaWalletNetworkId(
  networkId: WalletNetworkId
): networkId is SolanaWalletNetworkId {
  return (SOLANA_NETWORK_IDS as readonly string[]).includes(networkId)
}

export function isEvmWalletNetworkId(
  networkId: string
): networkId is EvmWalletNetworkId {
  return (EVM_WALLET_NETWORK_IDS as readonly string[]).includes(networkId)
}

export function isWalletCoreProductNetworkId(
  networkId: WalletNetworkId
): networkId is WalletCoreProductNetworkId {
  return (WALLET_CORE_PRODUCT_NETWORK_IDS as readonly string[]).includes(
    networkId
  )
}

export function isUtxoProductNetworkId(
  networkId: WalletNetworkId
): networkId is UtxoProductNetworkId {
  return (UTXO_PRODUCT_NETWORK_IDS as readonly string[]).includes(networkId)
}

export function isPrivacyWalletNetworkId(
  networkId: WalletNetworkId
): networkId is PrivacyWalletNetworkId {
  return (PRIVACY_WALLET_NETWORK_IDS as readonly string[]).includes(networkId)
}

export type WalletChainFamily = 'bitcoin' | 'evm' | 'solana'

export const WALLET_PASSWORD_MINIMUM_CHARACTERS = 8
export const WALLET_PASSWORD_MAXIMUM_CHARACTERS = 256

export interface BtcPublicAccount {
  addressType: BtcAddressType
  accountPath: string
  xpub: string
  receiveIndex: number
}

export interface WalletPublicProfile {
  version: 1
  id: string
  accountIndex: number
  createdAt: string
  /** Authenticated scan birthday for wallets generated by ARX; absent on imports. */
  moneroBirthday?: string
  evmAddress: string
  solanaAddress: string
  bitcoin: Record<BtcAddressType, BtcPublicAccount>
}

export interface WalletRuntimeStatus {
  hasProfile: boolean
  unlocked: boolean
  storageMode: 'none' | 'legacy' | 'device' | 'password'
  passwordEnabled: boolean
  requiresRecoveryMigration: boolean
  automaticUnlockError?: string
  profile?: WalletPublicProfile
}

export const WALLET_PROFILE_KINDS = [
  'main',
  'agent',
  'anonymous'
] as const

export type WalletProfileKind = (typeof WALLET_PROFILE_KINDS)[number]
export type OperationalWalletProfileKind = Extract<
  WalletProfileKind,
  'main' | 'agent' | 'anonymous'
>
export type SecondaryWalletProfileKind = Extract<
  WalletProfileKind,
  'agent' | 'anonymous'
>
export type LinkedWalletProfileKind = Extract<
  WalletProfileKind,
  'main' | 'agent'
>
export type AnonymousSeedKind = 'public' | '0zk'

export const WALLET_EXPERIENCE_MODES = ['simple', 'privacy'] as const

export type WalletExperienceMode = (typeof WALLET_EXPERIENCE_MODES)[number]

export interface WalletProfileSummary {
  kind: WalletProfileKind
  label: 'Main' | 'Agent' | 'Anonymous'
  available: boolean
  visible: boolean
  status?: WalletRuntimeStatus
  unavailableReason?: string
}

export interface WalletProfileState {
  experienceMode: WalletExperienceMode | null
  privacyUpgradePending: boolean
  activeProfile: OperationalWalletProfileKind
  activeStatus: WalletRuntimeStatus
  profiles: Record<WalletProfileKind, WalletProfileSummary>
}

export interface LinkedWalletReceiveAddress extends WalletReceiveAddress {
  profile: LinkedWalletProfileKind
  label: 'Main' | 'Agent'
}

export interface RestoreWalletResult {
  status: WalletRuntimeStatus
}

export type WalletUnlockRequest =
  | {
      method: 'device'
    }
  | {
      method: 'password'
      password: string
    }
  | {
      method: 'recovery'
      recoveryPhrase: string
    }

export type WalletPasswordAuthorization =
  | {
      method: 'password'
      password: string
    }
  | {
      method: 'recovery'
      recoveryPhrase: string
      privacyRecoveryPhrase?: string
    }

export interface ChangeWalletPasswordRequest {
  authorization: WalletPasswordAuthorization
  newPassword: string
}

export interface DisableWalletPasswordRequest {
  authorization: WalletPasswordAuthorization
}

export interface WalletReceiveAddress {
  assetId: WalletAssetKey
  networkId: WalletNetworkKey
  address: string
  addressType?: BtcAddressType
}

export type WalletTransactionDirection = 'received' | 'sent' | 'self'
export type WalletTransactionStatus =
  | 'confirmed'
  | 'pending'
  | 'failed'
  | 'replaced'

export interface WalletActivityItem {
  id: string
  txid: string
  direction: WalletTransactionDirection
  amount: string
  counterparty: string
  timestamp?: string
  status: WalletTransactionStatus
  replaceable?: boolean
}

export interface WalletNetworkSnapshot {
  assetId: WalletAssetKey
  networkId: WalletNetworkKey
  balance: string
  /** Optional proxy-resolved display valuation for a network-scoped custom asset. */
  priceUsd?: number
  dayChangePercent?: number
  feeBalance?: {
    symbol: string
    balance: string
  }
  activity: WalletActivityItem[]
  activityComplete: boolean
  updatedAt: string
  error?: string
}

export interface WalletAssetMarket {
  assetId: WalletAssetId
  priceUsd: number
  dayChangePercent?: number
}

export interface WalletPortfolioSnapshot {
  updatedAt: string
  networks: WalletNetworkSnapshot[]
  market: WalletAssetMarket[]
}

export interface WalletRefreshRequest {
  assetIds?: WalletAssetId[]
  networkIds?: WalletNetworkId[]
  includeMarket?: boolean
  marketAssetIds?: WalletAssetId[]
  includeHistory?: boolean
}

export interface WalletSendDraft {
  assetId: WalletAssetId
  networkId: WalletNetworkId
  to: string
  amount: string
  /** Resolve the spendable amount from live chain state after reserving fees. */
  sendMax?: boolean
  /** Optional protocol memo required by threshold-vault deposits such as Maya ZEC. */
  memo?: string
  /** Shielded memo-note recipient for protocol-specific Zcash deposits. */
  memoRecipient?: string
}

export interface CustomAssetRefreshRequest {
  assetId: CustomAssetId
}

export interface CustomAssetSendDraft {
  assetId: CustomAssetId
  to: string
  amount: string
  /** Resolve the full live token balance inside the owning chain adapter. */
  sendMax?: boolean
}

export interface WalletRecipientValidationRequest {
  assetId: WalletAssetKey
  networkId: WalletNetworkKey
  address: string
}

export interface WalletRecipientValidationResult {
  valid: boolean
  networkId: WalletNetworkKey
  normalizedAddress?: string
  reason?: string
}

export interface WalletSweepDraft {
  assetId: WalletAssetId
  networkId: WalletNetworkId
  sourceSecret: string
}

export interface WalletTransactionPreview {
  id: string
  operation: 'send' | 'sweep'
  assetId: WalletAssetKey
  networkId: WalletNetworkKey
  from: string
  to: string
  amount: string
  feeAmount: string
  feeSymbol: string
  expiresAt: string
  warnings: string[]
  memo?: string
}

export type ZcashPoolTransferDirection = 'shield' | 'unshield'

export interface WalletBroadcastResult {
  txid: string
}

export type EvmPendingTransactionAction = 'speed-up' | 'cancel'

export interface EvmPendingTransactionActionRequest {
  networkId: EvmWalletNetworkId
  txid: string
  action: EvmPendingTransactionAction
}

export type EvmOutgoingTransactionStatus =
  | 'signed'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'reorged'
  | 'replaced'

export interface EvmOutgoingTransaction {
  version: 1
  profileId: string
  networkId: EvmWalletNetworkId | CustomEvmNetworkId
  txHash: string
  rawTransaction: string
  operation: 'send' | 'sweep' | EvmPendingTransactionAction
  assetId: WalletAssetId | CustomAssetId
  from: string
  to: string
  amountAtomic: string
  feeAmountAtomic: string
  nonce: number
  status: EvmOutgoingTransactionStatus
  createdAt: string
  updatedAt: string
  acceptedAt?: string
  blockNumber?: number
  blockHash?: string
  reorgedFrom?: 'confirmed' | 'failed'
  replacesTxHash?: string
  replacedByTxHash?: string
  customNetwork?: {
    networkId: CustomEvmNetworkId
    name: string
    chainId: number
    rpcUrl: string
    nativeSymbol: string
  }
  customToken?: {
    address: string
    symbol: string
    decimals: number
  }
}

export type TronOutgoingTransactionStatus =
  | 'signed'
  | 'submitted'
  | 'confirmed'
  | 'failed'

export interface TronOutgoingTransaction {
  version: 1
  profileId: string
  networkId: TronWalletNetworkId
  txid: string
  signedTransaction: string
  operation: 'send' | 'sweep'
  assetId: Extract<WalletAssetId, 'trx' | 'usdt'>
  from: string
  to: string
  amountAtomic: string
  feeAmountAtomic: string
  status: TronOutgoingTransactionStatus
  createdAt: string
  updatedAt: string
  expiresAt: string
  acceptedAt?: string
  blockNumber?: number
  blockTimestamp?: string
}

export type XrpOutgoingTransactionStatus =
  | 'signed'
  | 'submitted'
  | 'confirmed'
  | 'failed'

export interface XrpOutgoingTransaction {
  version: 1
  profileId: string
  networkId: 'xrp-mainnet'
  txid: string
  signedTransaction: string
  operation: 'send' | 'sweep'
  assetId: 'xrp'
  from: string
  to: string
  amountAtomic: string
  feeAmountAtomic: string
  status: XrpOutgoingTransactionStatus
  createdAt: string
  updatedAt: string
  firstLedgerSequence: number
  lastLedgerSequence: number
  acceptedAt?: string
  ledgerIndex?: number
  resultCode?: string
}

export interface WalletExportedSecret {
  assetId: WalletAssetId
  networkId: WalletNetworkId
  format: 'hex-private-key' | 'wif' | 'base58-secret-key'
  value: string
}

export interface SwapCapabilities {
  localSettingsConnected: true
  quoteRoutingConnected: boolean
  supportedNetworkIds: WalletNetworkId[]
  supportedProviderIds: SwapProviderId[]
  providersByNetwork?: Partial<
    Record<WalletNetworkId, SwapProviderId[]>
  >
  /** Cross-chain providers are keyed as `${fromAssetOptionId}->${toAssetOptionId}`. */
  crossChainProvidersByPair?: Record<string, SwapProviderId[]>
  /**
   * Providers with live asset discovery are keyed as
   * `${sourceNetworkId}->${destinationNetworkId}`. The protocol adapter still
   * validates the exact asset/contract against independently observed pools.
   */
  crossChainProvidersByNetworkPair?: Record<string, SwapProviderId[]>
  reason?: string
}

export const SWAP_ASSET_OPTION_IDS = [
  'btc-bitcoin',
  'eth-ethereum',
  'eth-optimism',
  'eth-base',
  'eth-arbitrum',
  'pol-polygon',
  'avax-avalanche',
  'hype-hyperevm',
  'xpl-plasma',
  'mon-monad',
  'usdt-ethereum',
  'usdt-tron',
  'usdt-solana',
  'usdt-arbitrum',
  'usdt-polygon',
  'usdt-base',
  'usdt-optimism',
  'usdt-bsc',
  'usdt-avalanche',
  'usdt-plasma',
  'usdc-ethereum',
  'usdc-base',
  'usdc-solana',
  'usdc-arbitrum',
  'usdc-polygon',
  'usdc-bsc',
  'usdc-avalanche',
  'usdc-optimism',
  'usdc-hyperevm',
  'usdc-monad',
  'dai-ethereum',
  'dai-base',
  'dai-polygon',
  'dai-bsc',
  'sol-solana',
  'bnb-bsc',
  'trx-tron',
  'ton-ton',
  'xrp-xrp',
  'sui-sui',
  'xlm-stellar',
  'apt-aptos',
  'rune-thorchain',
  'cacao-mayachain',
  'doge-dogecoin',
  'ltc-litecoin',
  'bch-bitcoin-cash',
  'xmr-monero',
  'zec-zcash',
  'zec-unshielded-zcash'
] as const

export const CROSS_CHAIN_SWAP_PROVIDER_IDS = [
  'mayan-swift',
  'mayan-mctp',
  'mayan-wormhole',
  'circle-cctp',
  'wormhole-wtt',
  'wormhole-eth-bridge',
  'wormhole-usdt-bridge',
  'wormhole-ntt',
  'stargate',
  'layerzero-oft',
  'axelar-gmp',
  'axelar-its',
  'chainlink-ccip',
  'thorchain',
  'mayachain'
] as const

export const CROSS_CHAIN_SWAP_PROTOCOL_IDS = [
  'mayan-swift-v2',
  'mayan-mctp',
  'mayan-fast-mctp',
  'mayan-wormhole',
  'circle-cctp-v2-standard',
  'circle-cctp-v2-fast',
  'wormhole-wtt-executor',
  'wormhole-eth-bridge',
  'wormhole-usdt-bridge',
  'wormhole-ntt-executor',
  'stargate-v2-taxi',
  'layerzero-oft',
  'axelar-gmp',
  'axelar-its',
  'chainlink-ccip',
  'thorchain-swap',
  'mayachain-swap'
] as const

export const SWAP_PROVIDER_IDS = [
  'uniswap',
  'pancakeswap',
  'raydium',
  'orca',
  ...CROSS_CHAIN_SWAP_PROVIDER_IDS,
  // Persisted compatibility identity for the original Mayan Swift vertical
  // slice. New quotes use `mayan-swift`; this identifier is never advertised
  // as a separate selectable provider.
  'wormhole',
  'liquidmesh',
  'oneinch',
  'zerox',
  'okx',
  'lifi'
] as const

/** Removed provider identities retained only for decoding existing local data. */
export const RETIRED_SWAP_PROVIDER_IDS = [
  'curve',
  'aerodrome',
  'chainflip'
] as const

export const PERSISTED_SWAP_PROVIDER_IDS = [
  ...SWAP_PROVIDER_IDS,
  ...RETIRED_SWAP_PROVIDER_IDS
] as const

export const PERSISTED_CROSS_CHAIN_SWAP_PROVIDER_IDS = [
  ...CROSS_CHAIN_SWAP_PROVIDER_IDS,
  'chainflip'
] as const

export const PERSISTED_CROSS_CHAIN_SWAP_PROTOCOL_IDS = [
  ...CROSS_CHAIN_SWAP_PROTOCOL_IDS,
  'chainflip-swap'
] as const

export type BuiltInSwapAssetOptionId = (typeof SWAP_ASSET_OPTION_IDS)[number]
export type SwapAssetOptionId = BuiltInSwapAssetOptionId | `custom-${string}`

export function isSwapAssetOptionId(value: unknown): value is SwapAssetOptionId {
  return (
    typeof value === 'string' &&
    ((SWAP_ASSET_OPTION_IDS as readonly string[]).includes(value) ||
      /^custom-[a-f0-9]{24}$/u.test(value))
  )
}
export type SwapProviderId = (typeof SWAP_PROVIDER_IDS)[number]
export type PersistedSwapProviderId =
  (typeof PERSISTED_SWAP_PROVIDER_IDS)[number]
export type CrossChainSwapProviderId =
  (typeof CROSS_CHAIN_SWAP_PROVIDER_IDS)[number]
export type CrossChainSwapProtocolId =
  (typeof CROSS_CHAIN_SWAP_PROTOCOL_IDS)[number]
export type PersistedCrossChainSwapProviderId =
  (typeof PERSISTED_CROSS_CHAIN_SWAP_PROVIDER_IDS)[number]
export type PersistedCrossChainSwapProtocolId =
  (typeof PERSISTED_CROSS_CHAIN_SWAP_PROTOCOL_IDS)[number]
export type SwapProviderSort = 'recommended' | 'gas' | 'duration' | 'received'

/**
 * Routes above this estimate remain executable, but require explicit user
 * confirmation and lose automatic recommendation priority to every shorter
 * valid route.
 */
export const LONG_SWAP_ROUTE_WARNING_SECONDS = 60 * 60

export const ACTIVE_CROSS_CHAIN_SWAP_PROVIDER_IDS = [
  'mayan-swift',
  'mayan-mctp',
  'stargate',
  'thorchain',
  'mayachain'
] as const satisfies readonly CrossChainSwapProviderId[]

/**
 * Every locally connected, user-selectable provider starts enabled. Legacy UI
 * identities and credentialed/deferred aggregators remain valid for persisted
 * compatibility, but are deliberately excluded from new-profile defaults.
 */
export const DEFAULT_ENABLED_SWAP_PROVIDER_IDS = [
  'uniswap',
  'pancakeswap',
  'raydium',
  'orca',
  ...ACTIVE_CROSS_CHAIN_SWAP_PROVIDER_IDS
] as const satisfies readonly SwapProviderId[]

export interface SwapSlippageSetting {
  mode: 'auto' | 'custom'
  basisPoints: number
}

export interface SwapLocalSettings {
  version: 9
  fromAssetOptionId: SwapAssetOptionId
  toAssetOptionId: SwapAssetOptionId
  selectedProviderId: SwapProviderId
  enabledProviderIds: SwapProviderId[]
  providerSort: SwapProviderSort
  slippage: SwapSlippageSetting
  providersExpanded: boolean
  quoteDetailsExpanded: boolean
}

export interface SwapQuoteRequest {
  fromAssetOptionId: SwapAssetOptionId
  toAssetOptionId: SwapAssetOptionId
  amount: string
  slippage: SwapSlippageSetting
  providerId?: SwapProviderId
  /**
   * Optional read-only filter for a previously reviewed direct-EVM route.
   * It can only narrow candidate selection; execution still independently
   * validates the returned route, calldata, output, freshness, gas, and fees.
   */
  routeCommitment?: string
}

export interface SwapRouteHop {
  poolAddress: string
  tokenInSymbol: string
  tokenOutSymbol: string
  feeBasisPoints: number
}

export interface SwapGasEstimate {
  approvalRequired: boolean
  resetRequired: boolean
  currentAllowance: string
  resetGasLimit?: string
  resetFeeNative?: string
  approvalGasLimit?: string
  approvalFeeNative?: string
  swapGasLimit?: string
  swapFeeNative?: string
  networkFeeNative?: string
  /** Parent-chain data-availability component for rollup transactions. */
  parentChainFeeNative?: string
  /** OP Stack operator-fee component, when active on the selected network. */
  operatorFeeNative?: string
  /** Protocol-side native currency forwarded in addition to network gas. */
  protocolFeeNative?: string
  routeAccountRentNative?: string
  totalGasLimit?: string
  totalFeeNative?: string
  /** False when a rollup's parent-chain data component is not in totalFeeNative. */
  feeEstimateComplete?: boolean
  feeWarning?: string
  nativeSymbol:
    | 'BTC'
    | 'ETH'
    | 'BNB'
    | 'SOL'
    | 'POL'
    | 'AVAX'
    | 'HYPE'
    | 'XPL'
    | 'MON'
    | 'BCH'
    | 'DOGE'
    | 'LTC'
    | 'TRX'
    | 'XRP'
    | 'ZEC'
    | 'SUI'
    | 'RUNE'
    | 'CACAO'
}

export interface SwapQuote {
  id: string
  providerId: SwapProviderId
  networkId: WalletNetworkId
  destinationNetworkId?: WalletNetworkId
  executionKind?: 'same-chain' | 'cross-chain'
  crossChainRoute?: {
    protocol: CrossChainSwapProtocolId
    label: string
    destinationAssetForm:
      | 'native'
      | 'issuer-native'
      | 'wormhole-wrapped'
      | 'protocol-wrapped'
    automaticCompletion: true
    trustModel:
      | 'solver-and-guardian'
      | 'issuer-attested'
      | 'guardian-attested'
      | 'dvn-attested'
      | 'validator-attested'
      | 'don-attested'
      | 'threshold-vault'
  }
  chainId: number
  fromAssetOptionId: SwapAssetOptionId
  toAssetOptionId: SwapAssetOptionId
  amountIn: string
  /** Wallet-admitted input after reserving the source network fee. */
  maximumAmountIn?: string
  amountOut: string
  amountOutMinimum: string
  rate: string
  route: SwapRouteHop[]
  effectiveSlippageBasisPoints: number
  autoSuggestedSlippageBasisPoints: number
  /**
   * Protocol costs already deducted from amountOut. These are distinct from
   * an ARX/integrator commission and must not be presented as an extra charge.
   */
  includedProtocolFees?: Array<{
    label: string
    amount: string
    assetSymbol: string
    networkName?: string
  }>
  /** ARX's integrator fee, separate from provider, pool, and network fees. */
  arxFee?: {
    basisPoints: number
    /**
     * Exact display amount when ARX can derive it from the locally built
     * transaction. Provider-settled referral fees may expose only the rate and
     * settlement asset until the route completes.
     */
    amount?: string
    assetSymbol: string
    chargedOn: 'input' | 'output'
    settlementLabel?: string
    treasuryAddress: string
  }
  providerFeeBasisPoints: number
  priceImpactBasisPoints?: number
  /** Provider-originated warning that does not prevent execution. */
  routeWarning?: string
  protocolVersion?: 'v2' | 'v3' | 'v4'
  preparedCommitment?: string
  executionProtection?: {
    mode:
      | 'mev-blocker-fullprivacy'
      | 'blockrazor-fullprivacy'
      | 'public-mempool'
    label: string
    failClosed: boolean
  }
  freshnessProtection?: {
    mode: 'onchain-deadline' | 'minimum-output-and-cancellation'
    label: string
    onchainDeadline: boolean
  }
  gas: SwapGasEstimate
  estimatedDurationSeconds: {
    minimum: number
    maximum: number
  }
  blockNumber: number
  expiresAt: string
}

export function isLongSwapRouteDuration(
  duration: Pick<SwapQuote['estimatedDurationSeconds'], 'maximum'>
): boolean {
  return duration.maximum > LONG_SWAP_ROUTE_WARNING_SECONDS
}

export interface SwapTransactionResult {
  txHash: string
  status: 'submitted' | 'confirmed'
  explorerUrl: string
  blockNumber?: number
  destinationTxHash?: string
  destinationExplorerUrl?: string
  resetTxHash?: string
  approvalTxHash?: string
}

export interface SwapHistoryItem {
  id: string
  providerId: PersistedSwapProviderId
  networkId: WalletNetworkId
  destinationNetworkId?: WalletNetworkId
  fromAssetOptionId: SwapAssetOptionId
  toAssetOptionId: SwapAssetOptionId
  amountIn: string
  amountOut?: string
  txHash: string
  status: 'pending' | 'confirmed' | 'refunded' | 'failed'
  timestamp: string
  explorerUrl: string
  destinationTxHash?: string
  destinationExplorerUrl?: string
  statusMessage?: string
}

export type CrossChainOperationStatus =
  | 'source-signed'
  | 'source-submitted'
  | 'source-confirmed'
  | 'settling'
  | 'completed'
  | 'refund-pending'
  | 'refunded'
  | 'failed'

export interface LegacyMayanSwiftCrossChainSwapOperation {
  version: 1
  id: string
  profileId: string
  providerId: 'wormhole'
  protocol: 'mayan-swift-v2'
  status: CrossChainOperationStatus
  sourceNetworkId: 'solana'
  destinationNetworkId: 'bsc'
  sourceAddress: string
  destinationAddress: string
  fromAssetOptionId: 'usdt-solana'
  toAssetOptionId: 'usdt-bsc'
  amountIn: string
  amountInAtomic: string
  amountOutQuoted: string
  amountOutMinimum: string
  amountOutMinimumAtomic: string
  refundMinimumAtomic: string
  amountOutActual?: string
  quoteId: string
  orderHash: string
  quoteDeadline: string
  preparedCommitment: string
  sourceBlockhash: string
  sourceLastValidBlockHeight: number
  sourceTxHash: string
  sourceRawTransaction: string
  sourceSlot?: number
  destinationTxHash?: string
  destinationExplorerUrl?: string
  statusMessage?: string
  createdAt: string
  updatedAt: string
  completedAt?: string
}

export type CrossChainRecoveryKind =
  | 'mayan-explorer'
  | 'wormhole-executor'
  | 'wormhole-vaa'
  | 'circle-attestation'
  | 'stargate-message'
  | 'axelar-message'
  | 'ccip-message'
  | 'thorchain-inbound'
  | 'mayachain-inbound'

/** Removed recovery identity retained only for old persisted operations. */
export type PersistedCrossChainRecoveryKind =
  | CrossChainRecoveryKind
  | 'chainflip-deposit'

export interface CrossChainAuthorizationTransaction {
  kind: 'reset' | 'approval'
  tokenAddress: string
  spender: string
  amountAtomic: string
  txHash: string
  rawTransaction: string
  nonce: number
  status: 'signed' | 'submitted' | 'confirmed' | 'failed'
  blockNumber?: number
}

/**
 * Pre-signed recovery transactions for an EVM source whose exact approval
 * confirmed but whose protocol call cannot safely be broadcast. The nonce
 * cancel fills the protocol call's nonce; the following revoke returns the
 * allowance to zero. Neither transaction is submitted on a successful route.
 */
export interface CrossChainApprovalCleanupTransaction {
  kind: 'nonce-cancel' | 'approval-revoke'
  tokenAddress?: string
  spender?: string
  txHash: string
  rawTransaction: string
  nonce: number
  status: 'signed' | 'submitted' | 'confirmed' | 'failed'
  blockNumber?: number
}

export interface ZcashDestinationShielding {
  kind: 'zcash-ironwood-shield'
  transparentAddress: string
  status: 'waiting' | 'signed' | 'submitted' | 'confirmed'
  transactionId?: string
  amountAtomic?: string
  feeAtomic?: string
  updatedAt: string
}

export interface UnifiedCrossChainSwapOperation {
  version: 2
  id: string
  profileId: string
  providerId: CrossChainSwapProviderId
  protocol: CrossChainSwapProtocolId
  status: CrossChainOperationStatus
  sourceNetworkId: WalletNetworkId
  destinationNetworkId: WalletNetworkId
  sourceAddress: string
  destinationAddress: string
  refundAddress: string
  fromAssetOptionId: SwapAssetOptionId
  toAssetOptionId: SwapAssetOptionId
  amountIn: string
  amountInAtomic: string
  amountOutQuoted: string
  amountOutMinimum: string
  amountOutMinimumAtomic: string
  /** Protocol-bound minimum before destination-side processing such as auto-shielding. */
  protocolAmountOutMinimumAtomic?: string
  /** Source-local minimum for protocols whose source and destination decimals differ. */
  sourceAmountOutMinimumAtomic?: string
  amountOutActual?: string
  providerQuoteId: string
  quoteDeadline: string
  preparedCommitment: string
  /**
   * Exact ERC-20 authorization bytes signed and checkpointed before ARX sends
   * any transaction in the operation. Empty for native and non-EVM sources.
   */
  authorizationTransactions: CrossChainAuthorizationTransaction[]
  approvalCleanupTransactions?: CrossChainApprovalCleanupTransaction[]
  sourceTransaction: {
    format:
      | 'evm-raw-hex'
      | 'solana-base64'
      | 'utxo-hex'
      | 'cosmos-base64'
      | 'chain-native-reference'
    txHash: string
    rawTransaction: string
    nonce?: number
    blockhash?: string
    lastValidBlockHeight?: number
    expiresAt?: string
  }
  recovery: {
    kind: CrossChainRecoveryKind
    primaryId: string
    secondaryId?: string
  }
  zcashDestinationShielding?: ZcashDestinationShielding
  sourceBlockNumber?: number
  destinationTxHash?: string
  destinationExplorerUrl?: string
  refundTxHash?: string
  statusMessage?: string
  createdAt: string
  updatedAt: string
  completedAt?: string
}

export type CrossChainSwapOperation =
  | LegacyMayanSwiftCrossChainSwapOperation
  | UnifiedCrossChainSwapOperation
  | (Omit<
      UnifiedCrossChainSwapOperation,
      'providerId' | 'protocol' | 'recovery'
    > & {
      /** Decode-only compatibility for operations created before removal. */
      providerId: 'chainflip'
      protocol: 'chainflip-swap'
      recovery: Omit<UnifiedCrossChainSwapOperation['recovery'], 'kind'> & {
        kind: 'chainflip-deposit'
      }
      /** Opaque pre-removal data. No runtime code reads or executes it. */
      chainflipEvmFallback?: unknown
    })

export type SwapExecutionTransactionKind =
  | 'reset'
  | 'approval'
  | 'swap'
  | 'cancel'
  | 'revoke'

export interface SwapExecutionTransactionCheckpoint {
  txHash: string
  rawTransaction: string
  status: 'signed' | 'confirmed' | 'failed'
  blockNumber?: number
}

export interface EthereumSwapExecutionCheckpoint {
  version: 2
  id: string
  /** Curve/Aerodrome are decode-only values from pre-removal checkpoints. */
  providerId: 'uniswap' | 'curve' | 'pancakeswap' | 'aerodrome'
  networkId: EvmWalletNetworkId
  owner: string
  fromAssetOptionId: SwapAssetOptionId
  toAssetOptionId: SwapAssetOptionId
  amountIn: string
  amountOutQuoted: string
  amountOutMinimum: string
  createdAt: string
  updatedAt: string
  prepared: {
    commitment: string
    deploymentId: string
    inputToken: string
    outputToken: string
    approvalSpender?: string
    transactionTo: string
    transactionData: string
    transactionValue: string
    quoteBlock: number
    codeAttestation?: {
      blockNumber: number
      commitment: string
    }
    deadline: number
    expiresAt: string
    mevEndpointMode: 'fullprivacy' | 'public-mempool'
  }
  transactions: Partial<
    Record<
      SwapExecutionTransactionKind,
      SwapExecutionTransactionCheckpoint
    >
  >
}

export interface SolanaSwapExecutionCheckpoint {
  version: 3
  id: string
  providerId: 'raydium' | 'orca'
  networkId: 'solana'
  owner: string
  fromAssetOptionId: SwapAssetOptionId
  toAssetOptionId: SwapAssetOptionId
  amountIn: string
  amountOutQuoted: string
  amountOutMinimum: string
  createdAt: string
  updatedAt: string
  prepared: {
    commitment: string
    deploymentId: string
    inputMint: string
    outputMint: string
    poolAddresses: string[]
    programIds: string[]
    aToB?: boolean
    aToBByHop?: boolean[]
    intermediateMint?: string
    tickArrayAddressesByHop?: string[][]
    oracleAddresses?: string[]
    poolVaultAddresses?: string[]
    sqrtPriceLimits?: string[]
    associatedTokenAccountMints: string[]
    /** Net amount committed to the venue after the input-side ARX fee. */
    swapAmountIn?: string
    arxFeeAmount?: string
    arxFeeBasisPoints?: number
    arxFeeTreasuryAddress?: string
    arxFeeTreasuryRentTopUpLamports?: string
    arxFeeTreasuryTokenAccount?: string
    arxFeeCreatesTreasuryTokenAccount?: boolean
    temporaryWrappedSol: boolean
    quoteSlot: number
    computeUnitEstimate: number
    blockhash: string
    lastValidBlockHeight: number
    expiresAt: string
  }
  transactions: Partial<
    Record<
      'swap',
      SwapExecutionTransactionCheckpoint
    >
  >
}

export type SwapExecutionCheckpoint =
  | EthereumSwapExecutionCheckpoint
  | SolanaSwapExecutionCheckpoint

export interface ARXPublicState {
  version: 1
  walletProfile?: WalletPublicProfile
  assetCatalog: WalletAssetCatalog
  evmTransactions: EvmOutgoingTransaction[]
  tronTransactions: TronOutgoingTransaction[]
  xrpTransactions: XrpOutgoingTransaction[]
  swapSettings: SwapLocalSettings
  swapHistory: SwapHistoryItem[]
  swapExecutions: SwapExecutionCheckpoint[]
  crossChainOperations: CrossChainSwapOperation[]
}

export interface ARXWalletApi {
  getProfileState: () => Promise<WalletProfileState>
  configureExperience: (
    mode: WalletExperienceMode
  ) => Promise<WalletProfileState>
  switchProfile: (
    profile: OperationalWalletProfileKind
  ) => Promise<WalletProfileState>
  createAgentWallet: () => Promise<WalletProfileState>
  createAnonymousWallet: () => Promise<WalletProfileState>
  completePrivacyUpgrade: () => Promise<WalletProfileState>
  setProfileVisibility: (
    profile: SecondaryWalletProfileKind,
    visible: boolean
  ) => Promise<WalletProfileState>
  getLinkedProfileReceiveAddress: (request: {
    profile: LinkedWalletProfileKind
    assetId: WalletAssetKey
    networkId: WalletNetworkKey
  }) => Promise<LinkedWalletReceiveAddress>
  getStatus: () => Promise<WalletRuntimeStatus>
  createWallet: () => Promise<RestoreWalletResult>
  restoreWallet: (mnemonic: string) => Promise<RestoreWalletResult>
  replaceWallet: (
    mnemonic: string,
    password?: string
  ) => Promise<RestoreWalletResult>
  unlockWallet: (request: WalletUnlockRequest) => Promise<RestoreWalletResult>
  lockWallet: () => Promise<WalletRuntimeStatus>
  backupSeed: (password?: string) => Promise<{ mnemonic: string }>
  backupAnonymousSeed: (
    kind: AnonymousSeedKind,
    password?: string
  ) => Promise<{ mnemonic: string }>
  createNewAnonymousPublicWallet: (
    password?: string
  ) => Promise<RestoreWalletResult>
  setUpPassword: (password: string) => Promise<WalletRuntimeStatus>
  changePassword: (
    request: ChangeWalletPasswordRequest
  ) => Promise<WalletRuntimeStatus>
  disablePassword: (
    request: DisableWalletPasswordRequest
  ) => Promise<WalletRuntimeStatus>
  getReceiveAddress: (request: {
    assetId: WalletAssetId
    networkId: WalletNetworkId
  }) => Promise<WalletReceiveAddress>
  refreshPortfolio: (
    request?: WalletRefreshRequest
  ) => Promise<WalletPortfolioSnapshot>
  getCachedPortfolio: () => Promise<WalletPortfolioSnapshot | null>
  refreshCustomAsset: (
    request: CustomAssetRefreshRequest
  ) => Promise<WalletNetworkSnapshot>
  validateRecipient: (
    request: WalletRecipientValidationRequest
  ) => Promise<WalletRecipientValidationResult>
  previewSend: (draft: WalletSendDraft) => Promise<WalletTransactionPreview>
  previewZcashPoolTransfer: (request: {
    direction: ZcashPoolTransferDirection
  }) => Promise<WalletTransactionPreview>
  previewCustomAssetSend: (
    draft: CustomAssetSendDraft
  ) => Promise<WalletTransactionPreview>
  previewSweep: (draft: WalletSweepDraft) => Promise<WalletTransactionPreview>
  confirmTransaction: (previewId: string) => Promise<WalletBroadcastResult>
  cancelTransaction: (previewId: string) => Promise<void>
  previewEvmPendingTransactionAction: (
    request: EvmPendingTransactionActionRequest
  ) => Promise<WalletTransactionPreview>
  openTransactionExplorer: (request: {
    networkId: WalletNetworkId
    txid: string
  }) => Promise<void>
  exportPrivateKey: (request: {
    assetId: WalletAssetId
    networkId: WalletNetworkId
    password?: string
  }) => Promise<WalletExportedSecret>
  exportBitcoinXpub: (addressType: BtcAddressType) => Promise<string>
  saveTransactionExport: (request: {
    suggestedName: string
    csv: string
  }) => Promise<boolean>
  getAssetCatalog: () => Promise<WalletAssetCatalog>
  addCustomEvmNetwork: (
    request: AddCustomEvmNetworkRequest
  ) => Promise<WalletAssetCatalog>
  removeCustomEvmNetwork: (
    request: RemoveCustomEvmNetworkRequest
  ) => Promise<WalletAssetCatalog>
  addCustomAsset: (
    request: AddCustomAssetRequest
  ) => Promise<WalletAssetCatalog>
  removeCustomAsset: (
    request: RemoveCustomAssetRequest
  ) => Promise<WalletAssetCatalog>
  setAssetVisibility: (
    request: SetAssetVisibilityRequest
  ) => Promise<WalletAssetCatalog>
  getSwapSettings: () => Promise<SwapLocalSettings>
  updateSwapSettings: (patch: Partial<SwapLocalSettings>) => Promise<SwapLocalSettings>
  getSwapCapabilities: () => Promise<SwapCapabilities>
  getSwapQuote: (request: SwapQuoteRequest) => Promise<SwapQuote>
  executeSwap: (quoteId: string) => Promise<SwapTransactionResult>
  getSwapHistory: () => Promise<SwapHistoryItem[]>
}
