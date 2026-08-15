# Contributing

ARX is source-available and security-sensitive. Open a normal issue for a
non-sensitive bug or proposal before investing in a large change. Report
vulnerabilities only through the private process in [SECURITY.md](./SECURITY.md).

Contributions must:

- use public, never-funded test vectors and never include wallet material,
  credentials, private endpoints, or a maintainer's funded-wallet evidence;
- keep signing and secrets out of the renderer;
- preserve proxy and transaction-review boundaries;
- include deterministic tests and the applicable third-party provenance;
- avoid automated mainnet broadcasts.

By submitting a contribution, You represent that You have the right to submit
it and agree that the contribution is licensed under the same license as the
ARX-authored file it modifies. A contribution cannot silently relicense
third-party material.

## Upstream reuse decisions

Encrypted wallet journals use the pinned `write-file-atomic` 6.0.0 package
(ISC, actively maintained upstream) for temporary-file creation, flushing, and
atomic replacement. ARX wraps that package only with bounded retries for
transient `rename` contention observed on Windows; replacing its complete
atomic-write implementation would add unnecessary security-sensitive code.

The official `@wormhole-labs/cctp-executor-route` 2.0.1 release still declares
Wormhole SDK 5 peer ranges while ARX uses the separately pinned and tested
Wormhole SDK 6.1.4 modules. The repository therefore records
`legacy-peer-deps=true` for reproducible npm installs rather than silently
changing either runtime. Any upgrade must repeat the route conformance tests
before removing that compatibility setting.

Installed Windows updates reuse the pinned Velopack 1.2.0 runtime (MIT). Its
Node.js binding accepts a generic web source but does not expose Velopack's
provider-specific `GithubSource`, so ARX points that source at the official
GitHub Release asset directory. Packaged builds enable updates only when their
embedded feed exactly matches the repository URL recorded in `package.json`;
Velopack then checks downloaded packages against the SHA-256 release manifest.
Forks must change that URL to their own release repository.
