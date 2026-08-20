# Changelog

## 0.1.72 - 2026-08-20

Changes since the previous public version, 0.1.61:

### Custom EVM networks and assets

- Changed `Add custom EVM chain` into a native-network flow: after RPC and
  chain-ID verification, the network's native coin is added without requiring
  an ERC-20 contract address.
- Added profile-scoped native balances, sends, transaction recovery, explorer
  links, and later token enrollment for saved custom EVM networks.
- Added saved custom EVM networks to WalletConnect while keeping dApp-supplied
  networks and RPC endpoints rejected.
- Replaced square ticker initials in Add Coin with native asset icons. Saved
  custom networks use their reviewed upstream logo where available, including
  Gnosis xDAI, and retain the circular symbol fallback otherwise.

### WalletConnect

- Added profile-bound public accounts for every built-in non-EVM network.
- Added exact Solana message, transaction-signing, and sign-and-send handling,
  plus Bitcoin-family account and transfer methods. Unsupported chain methods
  are rejected during proposal review instead of being falsely advertised.
- Removed the extra native Windows confirmation box from WalletConnect. The
  styled ARX review remains the single confirmation surface.

### Wallet and privacy fixes

- Removed native Windows confirmation boxes layered over ARX for seed, private
  key, and xPub export, wallet replacement, and Anonymous public-wallet
  rotation. Existing ARX password, review, and checkbox gates remain.
- Repaired encrypted Anonymous funding-plan persistence so an unrelated legacy
  record cannot block a new valid small shielding operation.
- Repaired fresh-profile 0zk synchronization: long QuickSync imports now show
  a truthful downloading phase, later verification progress cannot regress,
  and the exact pinned RAILGUN runtime tolerates proxy-latency spikes without
  weakening the official scan-completion gate.
- Rejected uneconomic sub-1:1 USDT broadcasters before Shield-out review and
  safely refreshed an expired fee-cache identifier only for the same
  broadcaster at an equal or lower reviewed rate. The public output,
  recipient, private debit, proof, and transaction remain fixed.
- Accepted duplicate EVM broadcast responses only after independently finding
  the exact locally signed transaction hash, avoiding false failures without
  weakening transaction identity checks.
- Reconciled settled swap history and refreshed affected Wallet balances at
  bounded lifecycle points, fixing swaps that completed on-chain while the UI
  remained pending or stale.
- Corrected direct EVM expected-cost presentation to use current EIP-1559 base
  fee plus priority fee and raw estimated gas. Buffered signing limits and
  execution-time balance checks remain unchanged.

### Packaging and release safety

- Preserved adjacent isolated-portable profile data before setup or portable
  rebuild cleanup and made the generic cleaner refuse unsafe deletion.
- Preserved the GitHub Releases update stream and installed Windows identity.
- Updated deterministic coverage, packaged-runtime verification, and the
  publication hygiene gate for version 0.1.72.

## 0.1.61 - 2026-08-17

Changes since the previous public version, 0.1.40:

### 0zk and private-wallet fixes

- Simplified the 0zk action row to `Shield in`, `Shield out`, and
  `Private send`; removed the separate private-swap action and obsolete back
  control.
- Added fixed-recipient Shield out: 0zk USDT can deliver either public USDT or
  native ETH, while 0zk ETH delivers native ETH. The destination is always the
  active profile's public Ethereum address.
- Made the entered Shield-out amount a hard total-spend limit. Broadcaster and
  protocol costs are reserved inside that amount before review, so near-maximum
  withdrawals no longer fail only because the fee was calculated afterward.
- Stabilized broadcaster selection and fee calculation across review passes,
  including WETH-first and USDT fallback fee payment where supported.
- Repaired Waku startup and reconnect handling, expanded broadcaster peer
  coverage, and added bounded recovery when no broadcaster is ready yet.
- Repaired RAILGUN scan recovery, indexed-head handling, embedded RPC errors,
  Ethereum RPC failover, withdrawal activity reads, and private-operation
  settlement tracking. This addresses repeated 50% `Sync incomplete` loops,
  false broadcaster-unavailable errors, and operations remaining pending after
  completion.
- Added validated broadcaster gas-price headroom and clearer fail-closed errors
  when no economically valid broadcaster can accept the transaction.

### Swap and bridge fixes

- Repaired Mayan Ethereum source transactions that could remain pending until
  expiry even though a preceding transaction had already confirmed.
- Separated the provider's bridge deadline from the Ethereum transaction's
  validity window, added recovery for expired unbroadcast source transactions,
  and terminalized them instead of leaving the wallet pending forever.
- Added bounded Ethereum priority-fee allocation for Mayan routes while keeping
  the reviewed maximum fee unchanged. This improves inclusion for routes such
  as Ethereum ETH to Base ETH without silently increasing the user's fee cap.

### Release and compatibility

- Preserved the GitHub Releases updater feed and the Windows taskbar identity
  used by installed public builds.
- Updated the public source snapshot, deterministic tests, packaged-runtime
  checks, and publication hygiene checks to match version 0.1.61.

ARX remains public-beta software and has not received an independent production
security audit. Windows binaries are currently unsigned.
