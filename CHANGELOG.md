# Changelog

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
