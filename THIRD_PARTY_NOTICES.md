# Third-party notices

This file records permissively licensed third-party executables, runtime SDKs,
copied implementations, and vendored components distributed with ARX.
ARX-authored software is governed by the
[ARX Standard Source License](./LICENSE.md). Complete controlling license texts
remain in their installed packages, beside vendored source, or in the packaged
`licenses` directory.

## GOST local proxy gateway

ARX redistributes the official GOST 3.2.6 Windows AMD64 executable at commit
`340ba32ef0bebc7293908007cc423dd5f33dd88c`. The exact release archive and
executable hashes are pinned in `resources/native/proxy/manifest.json`.

Copyright (c) 2016 ginuerzh

Licensed under the MIT License. The complete controlling license accompanies
packaged ARX resources as `licenses/GOST_MIT.txt`.

## Velopack

ARX redistributes Velopack 1.2.0 runtime components for installed Windows
updates.

Copyright (c) 2021 Caelan Sayler
Copyright (c) 2024 Velopack Ltd.

Licensed under the MIT License. The complete controlling license accompanies
packaged ARX resources as `licenses/VELOPACK_MIT.txt`.

## Solana Program Library

`src/main/wallet/solanaTokenInstructions.ts` reproduces associated-token
address derivation and the instruction layouts for associated-token-account
creation and SPL Token `TransferChecked` from the Solana Program Library.

Copyright (c) Solana Foundation

Licensed under the Apache License, Version 2.0:
<https://www.apache.org/licenses/LICENSE-2.0>.

## @noble/hashes

ARX uses the Argon2id implementation from `@noble/hashes`.

The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Monero wallet RPC

ARX redistributes the official `monero-wallet-rpc.exe` from Monero `v0.18.5.1`
(commit `4f92268d7c16741cfb41e5bbe2aa46cc260a9ea5`). The exact release archive and
executable hashes are pinned in `resources/native/monero/manifest.json`.

Copyright (c) 2014-2022, The Monero Project

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

Parts of the project are originally copyright (c) 2012-2013 The Cryptonote
developers.

Parts of the project are originally copyright (c) 2014 The Boolberry
developers, distributed under the MIT License:

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

ARX also redistributes curl's Mozilla CA Extract dated 2026-08-13 as
`cacert.pem`. It is an unmodified PEM conversion of Mozilla's root certificate
store and is distributed under the Mozilla Public License 2.0:
<https://www.mozilla.org/MPL/2.0/>. Its exact dated source and SHA-256 are
pinned in `resources/native/monero/manifest.json`.

## Chain protocol SDKs

ARX distributes the following protocol libraries under their permissive
licenses:

- `@trustwallet/wallet-core` 4.7.1, copyright Trust Wallet, MIT License.
- `cosmjs-types` 0.9.0, copyright Confio GmbH and contributors, Apache License
  2.0.
- `protobufjs` 8.7.1, copyright Daniel Wirtz, BSD 3-Clause License.
- `@ton/core` 0.63.1, copyright Whales Corp., MIT License.
- `@ton/crypto` 3.3.0, MIT License.
- `ripple-address-codec` 5.0.1, ISC License.
- `ripple-binary-codec` 2.8.0, ISC License.
- `ripple-keypairs` 3.0.0, ISC License.
- `@mysten/sui` 2.23.1, copyright Mysten Labs, Apache License 2.0.
- `@stellar/stellar-sdk` 16.2.0, copyright Stellar Development Foundation,
  Apache License 2.0.
- `@aptos-labs/ts-sdk` 5.1.0, copyright Aptos Labs, Apache License 2.0.
- `got` 11.8.6, MIT License.
- `bitcoinjs-lib` 7.0.1, `ecpair` 2.1.0, `tiny-secp256k1` 2.2.4, and
  `bip32` 4.0.0, MIT License.
- `bip39` 3.1.0, ISC License.
- `@scure/base` 1.2.6, MIT License.

## Direct-swap SDKs and implementations

ARX distributes the following direct-swap SDKs and supporting implementations
under permissive terms:

- `@uniswap/sdk-core` 7.10.1, `@uniswap/v2-sdk` 4.17.0, and
  `@uniswap/v3-sdk` 3.27.0, MIT License.
- ARX's narrow Uniswap V4 compatibility implementation, MIT terms applicable
  to ARX distribution.
- `@raydium-io/raydium-sdk-v2` 0.2.60-alpha, Apache License 2.0 terms
  applicable to ARX distribution.
- `@orca-so/whirlpools-sdk` 0.21.0 and `@orca-so/common-sdk` 0.7.0, Apache
  License 2.0 terms applicable to ARX distribution.
- `@pancakeswap/sdk` 5.9.0, `@pancakeswap/swap-sdk-core` 1.6.0,
  `@pancakeswap/v2-sdk` 1.2.0, `@pancakeswap/swap-sdk-evm` 1.2.0, and
  `@pancakeswap/v3-sdk` 3.10.0, Apache License 2.0 terms applicable to ARX
  distribution.
- `@coral-xyz/anchor` 0.32.1 and the `anchor-legacy` alias for
  `@coral-xyz/anchor` 0.29.0, MIT OR Apache License 2.0.
- `@solana/web3.js` 1.98.4, MIT License.
- `@solana/spl-token` 0.4.14, Apache License 2.0.
- `jsbi` 3.2.5, Apache License 2.0.
- `bn.js` 5.2.5, `viem` 2.55.10, and `ws` 8.21.0, MIT License.

ARX's `bigint-buffer` 1.1.6 compatibility package is derived from the
Apache-2.0 `bigint-buffer` 1.1.5 pure-JavaScript conversion behavior. The
complete license and modification notice are retained in
`vendor/bigint-buffer-safe/`.

## Cross-chain SDKs and implementations

ARX distributes the following cross-chain SDKs and supporting implementations
under permissive licenses:

- `@mayanfinance/swap-sdk` 15.2.0, pinned to upstream commit
  `cd5a34ca1ff2b23340c0c0299dfcb54c5f909ce0`, MIT License.
- Wormhole TypeScript SDK 6.1.4 modules `sdk-base`, `sdk-connect`, `sdk-evm`,
  `sdk-evm-core`, `sdk-evm-tokenbridge`, `sdk-evm-portico`, `sdk-evm-cctp`,
  `sdk-solana`, `sdk-solana-core`, `sdk-solana-tokenbridge`, and
  `sdk-solana-cctp`, Apache License 2.0.
- `@wormhole-labs/cctp-executor-route` 2.0.1, Apache License 2.0.
- Multicall3's minimal ABI and canonical deployment reference, upstream commit
  `b667d67ecfa5361a81e8f110234ce242613b0012`, MIT License.
- `@chainlink/ccip-sdk` 1.10.3, upstream commit
  `9ec86a0484ca3d8f73070e05fa5c8d3166e6ce4a`, MIT License.
- `@xchainjs/xchain-client` 2.0.17,
  `@xchainjs/xchain-thorchain-query` 3.1.3, and
  `@xchainjs/xchain-thornode` 1.2.3, MIT License.
- `@xchainjs/xchain-mayanode` 1.2.4, upstream commit
  `375dca3ca5d7f3a436d556f88386659549852acf`, MIT License.
- Native THORChain and MAYAChain implementations minimally ported from
  `@xchainjs/xchain-thorchain` 3.1.0 and
  `@xchainjs/xchain-mayachain` 4.2.0 at commit
  `64300266ac9cb20ee2f4114df0b0be8cc2d3e8be`, MIT License.
- Trust Wallet Core 4.7.1 compiler behavior pinned to commit
  `12f09abe496937576b44ae043d9f6fbcdd52ac11`, MIT License.
- `cosmjs-types` 0.9.0 Protobuf models, Apache License 2.0.
- Axios 1.19.0 in the main application and Axios 1.16.1 in the isolated
  RAILGUN runtime, with the latter pinned to source commit
  `1337d6b537afb2d3f501074c8ac4ef4308221197`, MIT License.

## Supporting runtime packages

- `tweetnacl` 1.0.3, released into the public domain under the Unlicense.
- `@walletconnect/safe-json` 1.0.2, MIT License.
- `socks-proxy-agent` 10.1.0, MIT License.
- `write-file-atomic` 6.0.0, ISC License. ARX retains it as the atomic writer
  and adds only a bounded retry around transient destination-rename contention.
- `ws` 8.21.3, MIT License.

Apache License 2.0:
<https://www.apache.org/licenses/LICENSE-2.0>.

## Dependency updates for ARX 0.1.81

- Electron 43.8.12, Zod 4.6.7, TOML 5.0.1, Jayson 5.0.0,
  bitcoinjs-lib 7.0.5, tiny-secp256k1 2.2.5 and proper-lockfile 4.1.2 use
  the MIT License. The package locks record the exact release versions.
- The official Model Context Protocol SDK 1.32.2 (MIT) provides the
  client used for independent THORChain quote verification.
- The native transaction builder uses the MIT-licensed option of
  zcash_client_backend 0.24.0-rc.1 from librustzcash. ARX’s patch adds
  transparent transaction memo support through the existing builder.
  The license accompanies the source and Windows package as
  ZCASH_CLIENT_BACKEND_MIT.txt.
