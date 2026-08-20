import type {
  WalletAssetId,
  WalletNetworkId
} from '../../shared/wallet'

export interface WalletConnectBuiltInChain {
  readonly namespace: string
  readonly caipChainId: string
  readonly networkId: WalletNetworkId
  readonly networkName: string
  readonly assetId: WalletAssetId
  readonly methods: readonly string[]
  readonly events: readonly string[]
}

const ACCOUNT_EVENTS = Object.freeze(['accountsChanged', 'chainChanged'])
const NO_EVENTS = Object.freeze([] as string[])

const SOLANA_METHODS = Object.freeze([
  'solana_requestAccounts',
  'solana_getAccounts',
  'solana_signMessage',
  'solana_signTransaction',
  'solana_signAndSendTransaction'
])

const BIP122_METHODS = Object.freeze([
  'getAccountAddresses',
  'sendTransfer'
])

function chain(
  definition: WalletConnectBuiltInChain
): WalletConnectBuiltInChain {
  return Object.freeze({
    ...definition,
    methods: Object.freeze([...definition.methods]),
    events: Object.freeze([...definition.events])
  })
}

/**
 * CAIP accounts exposed by the public side of an ARX profile. Empty method
 * arrays are intentional: CAIP-25 can bind an account even where the chain has
 * no interoperable WalletConnect request-method contract. ARX never advertises
 * an opaque signing method just to make a namespace appear supported.
 */
export const WALLETCONNECT_BUILT_IN_CHAINS = Object.freeze([
  chain({
    namespace: 'solana',
    caipChainId: 'solana:5eykt4UsFv8NJdTREpY1vzqKqZKvdp',
    networkId: 'solana',
    networkName: 'Solana',
    assetId: 'sol',
    methods: SOLANA_METHODS,
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'bip122',
    caipChainId: 'bip122:000000000019d6689c085ae165831e93',
    networkId: 'bitcoin-taproot',
    networkName: 'Bitcoin',
    assetId: 'btc',
    methods: BIP122_METHODS,
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'ton',
    caipChainId: 'ton:-239',
    networkId: 'ton-mainnet',
    networkName: 'TON',
    assetId: 'ton',
    methods: [],
    events: NO_EVENTS
  }),
  chain({
    namespace: 'tron',
    caipChainId: 'tron:0x2b6653dc',
    networkId: 'tron-mainnet',
    networkName: 'TRON',
    assetId: 'trx',
    methods: [],
    events: NO_EVENTS
  }),
  chain({
    namespace: 'sui',
    caipChainId: 'sui:mainnet',
    networkId: 'sui-mainnet',
    networkName: 'Sui',
    assetId: 'sui',
    methods: [],
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'aptos',
    caipChainId: 'aptos:1',
    networkId: 'aptos-mainnet',
    networkName: 'Aptos',
    assetId: 'apt',
    methods: [],
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'stellar',
    caipChainId: 'stellar:pubnet',
    networkId: 'stellar-mainnet',
    networkName: 'Stellar',
    assetId: 'xlm',
    methods: [],
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'xrpl',
    caipChainId: 'xrpl:0',
    networkId: 'xrp-mainnet',
    networkName: 'XRP Ledger',
    assetId: 'xrp',
    methods: [],
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'cosmos',
    caipChainId: 'cosmos:thorchain-1',
    networkId: 'thorchain-mainnet',
    networkName: 'THORChain',
    assetId: 'rune',
    methods: [],
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'cosmos',
    caipChainId: 'cosmos:mayachain-mainnet-v1',
    networkId: 'mayachain-mainnet',
    networkName: 'MAYAChain',
    assetId: 'cacao',
    methods: [],
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'bip122',
    caipChainId: 'bip122:1a91e3dace36e2be3bf030a65679fe82',
    networkId: 'dogecoin-mainnet',
    networkName: 'Dogecoin',
    assetId: 'doge',
    methods: BIP122_METHODS,
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'bip122',
    caipChainId: 'bip122:12a765e31ffd4059bada1e25190f6e98',
    networkId: 'litecoin-mainnet',
    networkName: 'Litecoin',
    assetId: 'ltc',
    methods: BIP122_METHODS,
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'bip122',
    caipChainId: 'bip122:000000000000000000651ef99cb9fcbe',
    networkId: 'bitcoin-cash-mainnet',
    networkName: 'Bitcoin Cash',
    assetId: 'bch',
    methods: BIP122_METHODS,
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'monero',
    caipChainId: 'monero:418015bb9ae982a1975da7d79277c270',
    networkId: 'monero-mainnet',
    networkName: 'Monero',
    assetId: 'xmr',
    methods: [],
    events: ACCOUNT_EVENTS
  }),
  chain({
    namespace: 'bip122',
    caipChainId: 'bip122:00040fe8ec8471911baa1db1266ea15d',
    networkId: 'zcash-mainnet',
    networkName: 'Zcash',
    assetId: 'zec',
    methods: [],
    events: ACCOUNT_EVENTS
  })
] as const)

export function getWalletConnectBuiltInChain(
  caipChainId: string
): WalletConnectBuiltInChain | undefined {
  return WALLETCONNECT_BUILT_IN_CHAINS.find(
    (definition) => definition.caipChainId === caipChainId
  )
}

export function walletConnectChainsForNamespace(
  namespace: string
): readonly WalletConnectBuiltInChain[] {
  return WALLETCONNECT_BUILT_IN_CHAINS.filter(
    (definition) => definition.namespace === namespace
  )
}
