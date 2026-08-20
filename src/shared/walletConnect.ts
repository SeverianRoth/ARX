import type {
  OperationalWalletProfileKind,
  WalletTransactionPreview
} from './wallet'

export type WalletConnectRuntimeState =
  | 'ready'
  | 'blocked'
  | 'initializing'
  | 'error'

export interface WalletConnectPeer {
  name: string
  description: string
  url: string
  origin: string
  originVerified: boolean
  validation: 'UNKNOWN' | 'VALID' | 'INVALID'
  isScam: boolean
}

export interface WalletConnectAccount {
  chainId: string
  networkId: string
  networkName: string
  address: string
}

export interface WalletConnectProfileBinding {
  profile: OperationalWalletProfileKind
  profileLabel: 'Main' | 'Agent' | 'Anonymous'
  /** Chain-local account for the row/request being displayed. */
  account: string
  /** Exact public accounts approved for this proposal/session. */
  accounts?: WalletConnectAccount[]
}

export interface WalletConnectProposal extends WalletConnectProfileBinding {
  id: number
  peer: WalletConnectPeer
  chains: string[]
  methods: string[]
  events: string[]
  expiresAt: string
  supported: boolean
  unsupportedReason?: string
}

export interface WalletConnectSession extends WalletConnectProfileBinding {
  topic: string
  peer: WalletConnectPeer
  chains: string[]
  methods: string[]
  expiresAt: string
}

interface WalletConnectRequestBase extends WalletConnectProfileBinding {
  id: number
  topic: string
  peer: WalletConnectPeer
  chainId: string
  networkId: string
  networkName: string
  method: string
  receivedAt: string
  expiresAt: string
  approvalEnabled: boolean
  approvalBlockedReason?: string
}

export interface WalletConnectTransactionRequest
  extends WalletConnectRequestBase {
  kind: 'transaction'
  preview?: WalletTransactionPreview
  call: {
    to: string
    value: string
    dataBytes: number
    dataHash: string
    selector?: string
    decodedAction: string
    decodedDetails: string[]
  }
}

export interface WalletConnectPersonalSignRequest
  extends WalletConnectRequestBase {
  kind: 'personal-sign'
  message: {
    encoding: 'text' | 'hex'
    display: string
    bytes: number
    payloadHash: string
  }
}

export interface WalletConnectTypedDataRequest
  extends WalletConnectRequestBase {
  kind: 'typed-data'
  typedData: {
    primaryType: string
    domain: string
    types: string
    message: string
    payloadHash: string
  }
}

export interface WalletConnectSwitchChainRequest
  extends WalletConnectRequestBase {
  kind: 'switch-chain'
  target: {
    chainId: string
    networkId: string
    networkName: string
  }
}

export interface WalletConnectChainTransactionRequest
  extends WalletConnectRequestBase {
  kind: 'chain-transaction'
  preview?: WalletTransactionPreview
  transaction: {
    summary: string
    details: string[]
    payloadHash: string
  }
}

export interface WalletConnectChainMessageRequest
  extends WalletConnectRequestBase {
  kind: 'chain-message'
  message: {
    encoding: 'text' | 'hex' | 'base58' | 'base64'
    display: string
    bytes: number
    payloadHash: string
  }
}

export type WalletConnectPendingRequest =
  | WalletConnectTransactionRequest
  | WalletConnectPersonalSignRequest
  | WalletConnectTypedDataRequest
  | WalletConnectSwitchChainRequest
  | WalletConnectChainTransactionRequest
  | WalletConnectChainMessageRequest

export interface WalletConnectState {
  runtime: WalletConnectRuntimeState
  projectConfigured: true
  proxyRequired: true
  activeProfile: OperationalWalletProfileKind
  activeProfileLabel: 'Main' | 'Agent' | 'Anonymous'
  activeAccount?: string
  relayConnected: boolean
  error?: string
  proposals: WalletConnectProposal[]
  requests: WalletConnectPendingRequest[]
  sessions: WalletConnectSession[]
}

export interface ARXWalletConnectApi {
  getState: () => Promise<WalletConnectState>
  pair: (uri: string) => Promise<WalletConnectState>
  approveProposal: (id: number) => Promise<WalletConnectState>
  rejectProposal: (id: number) => Promise<WalletConnectState>
  approveRequest: (
    id: number,
    expectedPreviewId?: string
  ) => Promise<WalletConnectState>
  rejectRequest: (id: number) => Promise<WalletConnectState>
  disconnectSession: (topic: string) => Promise<WalletConnectState>
}
