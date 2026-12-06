# Changelog

## 0.1.85 - 2026-12-06

This Windows release includes all patches since the public 0.1.81 release.

### 0.1.82 — Security hardening, multi-chain reliability, and smaller packages

- Hardened the desktop runtime, navigation and webview containment, Content Security Policy headers, local proxy gateway, update verification, and IPC validation.
- Tightened vault key handling, sensitive-buffer cleanup, transaction-journal durability, and profile state isolation across wallet startup, unlock, and switching.
- Improved reliability across Bitcoin-family UTXO, Zcash, Monero, Solana, XRP, Stellar, Sui, Aptos, TON, TRON, THORChain, and MAYAChain adapters, including RPC failover, fee and amount validation, and sidecar lifecycle handling.
- Added pre-broadcast destination and approval guards for EVM cross-chain swaps and bridges, improved Solana token-account handling, and expanded EVM outbound settlement verification to confirm ERC-20 and native payouts directly and report bounded outbound-fee shortfalls.
- Hardened 0zk private-wallet synchronization, Waku proxy routing, journal serialization, and WalletConnect request handling and cleanup.
- Fixed UI state leaks across profile switches and modal resets, added inline unlock prompts where needed, and cleaned up swap and private-transfer presentation.
- Stripped unused build metadata, source maps, type declarations, and non-Windows native binaries from packaged builds, reducing the Windows installer from 452 MB to 336 MB.

### 0.1.83 — BNB Smart Chain and EVM RPC failover

- Fixed EVM RPC failover so transient connection failures, timeouts, and proxy-level network errors rotate cleanly across backup endpoints while keeping blocked-network errors fail-closed.
- Disabled unsupported JSON-RPC batching on endpoints that reject batched requests and prioritized working official and public BNB Smart Chain endpoints.
- Switched legacy-fee EVM networks such as BNB Smart Chain to direct gas-price queries instead of EIP-1559 fee queries.
- Scoped packaged Content Security Policy response headers strictly to local application files so third-party RPC responses are unaffected.

### 0.1.84 — THORChain and MAYAChain Bitcoin deposit recovery

- Fixed Bitcoin swap memo parsing during submission, recovery, and settlement so payment outputs are no longer misread as `OP_RETURN` memos.
- Updated Bitcoin explorer status checks to verify the full transaction record and transaction ID instead of relying on `/status` responses that can report unknown deposits as pending.
- Expired unbroadcast Bitcoin deposits now transition cleanly to Failed and stop blocking new swaps, while still-valid deposits awaiting relay re-verify the live source vault and quote deadline.

### 0.1.85 — Clipboard access fix

- Restored clipboard read and write permissions for ARX's own application window after the 0.1.82 permission hardening blocked copying addresses and transaction IDs and pasting inside the app, while keeping all other browser permissions denied.

## 0.1.81 - 2026-11-22

This Windows release includes all patches since the public 0.1.72 release.

### 0.1.73 — THORChain Zcash and native swap fees

- Added transparent ZEC as a source and destination on supported THORChain routes, with native payment, vault and memo validation.
- Added a zero-affiliate fallback for THORChain and MAYAChain when the exact reviewed amount qualifies and the normal affiliate quote cannot execute.
- Kept MAYAChain shielded ZEC available through its Sapling send and receipt flow.

### 0.1.74 — MAYAChain shielded Zcash Max

- Max now reserves the actual source fee from an unsigned Zcash proposal and refreshes the quote for the amount available after fees.

### 0.1.75 — Zcash balance and completion alerts

- Corrected a temporary payout credit that could inflate the displayed ZEC balance after the received funds were spent.
- Limited swap alerts to verified completion and deduplicated them across restarts.

### 0.1.76 — THORChain quote verification

- Migrated independent quote verification to THORChain’s official MCP endpoint and updated quote parsing. Reused the official MCP SDK through the configured proxy.

### 0.1.77 — THORChain vault revalidation

- Revalidated the vault and router for the source chain of the reviewed swap. A stale response for a different chain no longer blocks a valid route.
- Applied canonical Bitcoin Cash address comparison to vault checks.

### 0.1.78 — THORChain settlement tracking

- Fixed THORNode lookups for EVM transaction hashes with a `0x` prefix so completed swaps leave the pending state.
- If an independently verified Bitcoin payout is below the reviewed minimum, ARX records the amount actually received and shows the shortfall in history and the completion alert.

### 0.1.79 — Wallet security and reliability

- Serialized encrypted Anonymous funding and private operation journal writes across processes.
- Bound Agent funding approvals and retries to their reviewed profile, channel and fixed funding policy.
- Made swap quotes single-use and canceled outstanding previews when the wallet context changes.
- Resumed background settlement checks after unlock and attributed delayed notifications to the profile that initiated the request.
- Added Anonymous password recovery with both backups, preserving the public wallet and permanent 0zk identity after rotation.
- Updated Bitcoin transaction handling and patched shared HTTP dependencies.

### 0.1.80 — Dependency security

- Updated the Windows runtime to Electron 43.8.12 and patched Bitcoin signing, Solana JSON-RPC, Anchor TOML parsing and schema validation dependencies.
- Updated private-wallet event sync and Waku peer-record validation. Removed legacy Swarm and browser cryptography packages from the private runtime.
- Repaired the updater’s delta generation for GraphQL modules that became empty. Verified that the delta reproduced the full Windows package.

### 0.1.81 — Public release build

- Removed the test-only Web3 4 dependency tree from the private runtime. The wallet retains the pinned utilities used by its circuits.
- Rebuilt the native Zcash sidecar with portable source paths and verified its protocol handshake.
- Updated the public build instructions and the Windows installer. Existing installations can download the full update from the release feed.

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
