import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

import type { WalletCore } from '@trustwallet/wallet-core'

import { ChainAdapterError } from './errors'
import {
  WALLET_CORE_OPERATIONS,
  WALLET_CORE_REFERENCE,
  type WalletCoreHandshake,
  type WalletCoreHost,
  type WalletCoreHostRequest,
  type WalletCoreHostResponse,
  type WalletCoreHostResult
} from './walletCore'

type WalletCoreModule = typeof import('@trustwallet/wallet-core')
type WalletCoreCoin = Parameters<WalletCore['AnySigner']['sign']>[1]
type WalletCorePublicKeyType = Parameters<
  WalletCore['TransactionCompiler']['compileWithSignaturesAndPubKeyType']
>[4]

interface EnumValue {
  readonly value: number
}

const moduleLocation =
  typeof __filename === 'string' ? __filename : import.meta.url
const requireFromMain = createRequire(moduleLocation)

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isEnumValue(value: unknown): value is EnumValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    'value' in value &&
    typeof value.value === 'number' &&
    Number.isSafeInteger(value.value)
  )
}

function enumValueByNumber<TValue extends EnumValue>(
  values: object,
  expected: number,
  label: string
): TValue {
  for (const value of Object.values(values)) {
    if (isEnumValue(value) && value.value === expected) {
      return value as TValue
    }
  }
  throw new ChainAdapterError(
    'unsupported',
    `The pinned Wallet Core build does not support ${label} ${expected}`
  )
}

function walletCorePackageRoot(): string {
  const entry = requireFromMain.resolve('@trustwallet/wallet-core')
  return resolve(dirname(entry), '..')
}

/**
 * Verifies the exact executable package assets before importing any Wallet
 * Core JavaScript. package-lock integrity protects installation; this check
 * additionally binds the running host to the audited JS/WASM bytes. The
 * manifest is checked semantically because electron-builder intentionally
 * prunes dependency manifests while preserving their runtime entry fields.
 */
export async function verifyPinnedWalletCorePackage(): Promise<void> {
  const packageRoot = walletCorePackageRoot()
  const entries = Object.entries(WALLET_CORE_REFERENCE.assetSha256)
  for (const [relativePath, expected] of entries) {
    let bytes: Buffer
    try {
      bytes = await readFile(resolve(packageRoot, relativePath))
    } catch (error) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The pinned Wallet Core runtime is incomplete',
        { cause: error }
      )
    }
    if (sha256(bytes) !== expected) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The installed Wallet Core runtime does not match the audited package'
      )
    }
  }

  const manifestBytes = await readFile(resolve(packageRoot, 'package.json'))
  let manifest: unknown
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch (error) {
    throw new ChainAdapterError(
      'signer_unavailable',
      'The Wallet Core package manifest is malformed',
      { cause: error }
    )
  }
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('name' in manifest) ||
    manifest.name !== '@trustwallet/wallet-core' ||
    !('version' in manifest) ||
    manifest.version !== WALLET_CORE_REFERENCE.version
  ) {
    throw new ChainAdapterError(
      'signer_unavailable',
      'The Wallet Core package identity does not match the pinned revision'
    )
  }
}

async function loadPinnedWalletCore(): Promise<WalletCore> {
  await verifyPinnedWalletCorePackage()
  const walletCoreModule = requireFromMain(
    '@trustwallet/wallet-core'
  ) as WalletCoreModule
  return walletCoreModule.initWasm()
}

function successfulResponse(
  request: WalletCoreHostRequest,
  result: WalletCoreHostResult
): WalletCoreHostResponse {
  return {
    protocolVersion: 1,
    requestId: request.requestId,
    operation: request.operation,
    ok: true,
    result
  }
}

function failedResponse(
  request: WalletCoreHostRequest,
  error: unknown
): WalletCoreHostResponse {
  const code =
    error instanceof ChainAdapterError
      ? error.code
      : error instanceof Error
        ? error.name
        : 'wallet_core_failure'
  return {
    protocolVersion: 1,
    requestId: request.requestId,
    operation: request.operation,
    ok: false,
    error: {
      code: String(code).slice(0, 64),
      message: 'The local Wallet Core operation failed'
    }
  }
}

/**
 * Official Wallet Core 4.7.1 WASM host. It lives only in Electron's main
 * process, receives no transport, and returns copied bytes before deleting
 * every disposable WASM object created for a request.
 */
export class WasmWalletCoreHost implements WalletCoreHost {
  readonly mode = 'wasm' as const
  #core: Promise<WalletCore> | undefined
  #closed = false

  async handshake(): Promise<WalletCoreHandshake> {
    await this.#requireCore()
    return {
      protocolVersion: 1,
      walletCoreVersion: WALLET_CORE_REFERENCE.version,
      walletCoreCommit: WALLET_CORE_REFERENCE.commit,
      hostMode: this.mode,
      networkAccess: false,
      supportedOperations: WALLET_CORE_OPERATIONS
    }
  }

  async invoke(request: WalletCoreHostRequest): Promise<WalletCoreHostResponse> {
    try {
      const core = await this.#requireCore()
      switch (request.operation) {
        case 'derive-public-account':
          return successfulResponse(request, this.#derive(core, request))
        case 'validate-address':
          return successfulResponse(request, {
            valid: core.AnyAddress.isValid(
              request.address,
              this.#coin(core, request.coinType)
            )
          })
        case 'sign':
          return successfulResponse(request, {
            payload: Uint8Array.from(
              core.AnySigner.sign(
                request.signingInput,
                this.#coin(core, request.coinType)
              )
            )
          })
        case 'sign-digest-with-derived-key':
          return successfulResponse(request, this.#signDigest(core, request))
        case 'plan':
          return successfulResponse(request, {
            payload: Uint8Array.from(
              core.AnySigner.plan(
                request.signingInput,
                this.#coin(core, request.coinType)
              )
            )
          })
        case 'preimage-hashes':
          return successfulResponse(request, {
            payload: Uint8Array.from(
              core.TransactionCompiler.preImageHashes(
                this.#coin(core, request.coinType),
                request.signingInput
              )
            )
          })
        case 'compile-with-signatures':
          return successfulResponse(request, {
            payload: this.#compile(core, request)
          })
      }
    } catch (error) {
      return failedResponse(request, error)
    }
  }

  close(): void {
    this.#closed = true
    // Emscripten does not expose module unloading. All request-scoped native
    // objects are deleted explicitly; dropping this reference prevents reuse.
    this.#core = undefined
  }

  #coin(core: WalletCore, value: number): WalletCoreCoin {
    return enumValueByNumber<WalletCoreCoin>(
      core.CoinType,
      value,
      'coin type'
    )
  }

  #derive(
    core: WalletCore,
    request: Extract<
      WalletCoreHostRequest,
      { operation: 'derive-public-account' }
    >
  ): WalletCoreHostResult {
    const coin = this.#coin(core, request.coinType)
    let wallet: ReturnType<WalletCore['HDWallet']['createWithEntropy']> | undefined
    let privateKey: ReturnType<
      WalletCore['HDWallet']['prototype']['getKey']
    > | undefined
    let publicKey: ReturnType<
      WalletCore['PrivateKey']['prototype']['getPublicKey']
    > | undefined
    let address: ReturnType<
      WalletCore['AnyAddress']['createWithPublicKey']
    > | undefined
    try {
      wallet = core.HDWallet.createWithEntropy(request.entropy, '')
      privateKey = wallet.getKey(coin, request.derivationPath)
      publicKey = privateKey.getPublicKey(coin)
      address = core.AnyAddress.createWithPublicKey(publicKey, coin)
      return {
        address: address.description(),
        publicKey: Uint8Array.from(publicKey.data()),
        publicKeyType: publicKey.keyType().value
      }
    } finally {
      address?.delete()
      publicKey?.delete()
      privateKey?.delete()
      wallet?.delete()
    }
  }

  #signDigest(
    core: WalletCore,
    request: Extract<
      WalletCoreHostRequest,
      { operation: 'sign-digest-with-derived-key' }
    >
  ): WalletCoreHostResult {
    const coin = this.#coin(core, request.coinType)
    let wallet: ReturnType<WalletCore['HDWallet']['createWithEntropy']> | undefined
    let privateKey: ReturnType<
      WalletCore['HDWallet']['prototype']['getKey']
    > | undefined
    let publicKey: ReturnType<
      WalletCore['PrivateKey']['prototype']['getPublicKey']
    > | undefined
    let transientSignature: Uint8Array | undefined
    try {
      wallet = core.HDWallet.createWithEntropy(request.entropy, '')
      privateKey = wallet.getKey(coin, request.derivationPath)
      publicKey = privateKey.getPublicKey(coin)
      transientSignature = privateKey.sign(
        request.digest,
        core.CoinTypeExt.curve(coin)
      )
      return {
        signature: Uint8Array.from(transientSignature),
        publicKey: Uint8Array.from(publicKey.data()),
        publicKeyType: publicKey.keyType().value
      }
    } finally {
      transientSignature?.fill(0)
      publicKey?.delete()
      privateKey?.delete()
      wallet?.delete()
    }
  }

  #compile(
    core: WalletCore,
    request: Extract<
      WalletCoreHostRequest,
      { operation: 'compile-with-signatures' }
    >
  ): Uint8Array {
    const coin = this.#coin(core, request.coinType)
    let signatures: ReturnType<WalletCore['DataVector']['create']> | null = null
    let publicKeys: ReturnType<WalletCore['DataVector']['create']> | null = null
    try {
      signatures = core.DataVector.create()
      publicKeys = core.DataVector.create()
      for (const signature of request.signatures) signatures.add(signature)
      for (const publicKey of request.publicKeys) publicKeys.add(publicKey)
      const payload =
        request.publicKeyType === undefined
          ? core.TransactionCompiler.compileWithSignatures(
              coin,
              request.signingInput,
              signatures,
              publicKeys
            )
          : core.TransactionCompiler.compileWithSignaturesAndPubKeyType(
              coin,
              request.signingInput,
              signatures,
              publicKeys,
              enumValueByNumber<WalletCorePublicKeyType>(
                core.PublicKeyType,
                request.publicKeyType,
                'public-key type'
              )
            )
      return Uint8Array.from(payload)
    } finally {
      publicKeys?.delete()
      signatures?.delete()
    }
  }

  #requireCore(): Promise<WalletCore> {
    if (this.#closed) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The Wallet Core host has been closed'
      )
    }
    if (!this.#core) {
      this.#core = loadPinnedWalletCore().catch((error: unknown) => {
        this.#core = undefined
        throw error
      })
    }
    return this.#core
  }
}

Object.freeze(WasmWalletCoreHost.prototype)
