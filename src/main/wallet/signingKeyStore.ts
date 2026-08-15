import { createHash, randomUUID } from 'node:crypto'

import { ECPairFactory, type ECPairInterface } from 'ecpair'
import { networks } from 'bitcoinjs-lib'
import { Wallet } from 'ethers'
import * as ecc from 'tiny-secp256k1'
import { blake2b } from '@noble/hashes/blake2.js'
import { messageWithIntent } from '@mysten/sui/cryptography'
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { TransactionBuilder } from '@stellar/stellar-sdk/base'

import type {
  ChainAccountDerivationRequest,
  ChainAccountDerivationResult,
  SigningKeyReference
} from '../chains/foundation/adapter'
import { ChainAdapterError } from '../chains/foundation/errors'
import {
  SensitiveBytes,
  type WalletCoreBridge
} from '../chains/foundation/walletCore'
import {
  PrivacyWalletBridge,
  type PrivacyChainId,
  type PrivacyWalletScanPolicy,
  type PrivacyWalletSession
} from '../chains/foundation/privacyWallet'
import type {
  PreparedTransaction,
  SignedTransaction
} from '../chains/foundation/preparedTransaction'
import { addressFromPublicKey } from '../chains/utxo/address'
import {
  decodeUtxoSigningRequest,
  signUtxoTransaction,
  transactionIdFromBytes
} from '../chains/utxo/transaction'
import { tronAddressFromPublicKey } from '../chains/tron/address'
import { asObject, verifySignedTronTransaction } from '../chains/tron/codec'
import { parseTronJson } from '../chains/tron/json'
import { TRON_CHAIN_ID, TRON_COIN_TYPE } from '../chains/tron/types'
import {
  decodeWalletCorePreSigningOutput,
  decodeWalletCoreTronSigningOutput,
  encodeWalletCoreTronUnsignedInput,
  TRON_PREPARED_FORMAT,
  TRON_SIGNED_FORMAT
} from '../chains/tron/walletCoreCodec'
import {
  TON_CHAIN_ID,
  TON_COIN_TYPE,
  TON_SIGNED_FORMAT,
  TON_SIGNING_FORMAT
} from '../chains/ton/constants'
import {
  compileTonSignedTransaction,
  verifyTonSignedTransaction
} from '../chains/ton/signing'
import type { TonPreparedData } from '../chains/ton/types'
import {
  compileXrpSignature,
  verifyXrpSignedBlob,
  xrpTransactionId
} from '../chains/xrp/codec'
import {
  XRP_CHAIN_ID,
  XRP_COIN_TYPE,
  type XrpPreparedData
} from '../chains/xrp/types'
import {
  SUI_CHAIN_ID,
  SUI_COIN_TYPE_NUMBER,
  SUI_ED25519_FLAG,
  SUI_SERIALIZED_SIGNATURE_FORMAT,
  SUI_TRANSACTION_DATA_FORMAT
} from '../chains/sui/constants'
import {
  calculateSuiTransactionDigest,
  verifySuiSerializedSignature
} from '../chains/sui/transaction'
import type { SuiPreparedData } from '../chains/sui/types'
import {
  encodeStellarPublicKey,
  verifyStellarSignedEnvelope
} from '../chains/stellar/codec'
import {
  getStellarNetwork,
  STELLAR_CHAIN_ID,
  STELLAR_COIN_TYPE
} from '../chains/stellar/network'
import type { StellarPreparedData } from '../chains/stellar/types'
import {
  aptosHexToBytes,
  assembleAptosSignedTransaction,
  computeAptosTransactionHash,
  verifyAptosSignedTransaction
} from '../chains/aptos/codec'
import {
  APTOS_CHAIN_ID,
  APTOS_COIN_TYPE_NUMBER,
  APTOS_SIGNED_FORMAT,
  APTOS_SIGNING_FORMAT
} from '../chains/aptos/constants'
import type { AptosPreparedData } from '../chains/aptos/types'
import {
  MAYACHAIN_CHAIN_ID,
  MAYACHAIN_NATIVE_NETWORK,
  THORCHAIN_CHAIN_ID,
  THORCHAIN_COIN_TYPE,
  THORCHAIN_NATIVE_NETWORK
} from '../chains/thorMayaNative/config'
import type { ThorMayaPreparedData } from '../chains/thorMayaNative/types'
import {
  decodeCompilerPreSigningOutput,
  decodeThorMayaCompilerOutput,
  verifyThorMayaUnsignedInput
} from '../chains/thorMayaNative/walletCoreCodec'
import {
  type BtcAddressType,
  type WalletChainFamily
} from '../../shared/wallet'
import {
  getBitcoinAddressForPublicKey,
  signBitcoinPreparedTransaction,
  type BitcoinInputSignerResolver
} from './bitcoinTransactions'
import {
  deriveBtcPrivateNode,
  deriveEvmPrivateKey,
  deriveSecp256k1PrivatePath,
  deriveSolanaKeypair,
  getBtcAddressPath,
  wipeBtcPrivateNode
} from './derivation'
import { signEvmPreparedTransaction } from './evmTransactions'
import {
  decodeSolanaSecret,
  keypairFromSolanaSecret,
  signSolanaPreparedTransaction
} from './solanaTransactions'
import {
  assertUtxoProductDerivationPath,
  getUtxoProductNetwork
} from './utxoProductNetworks'
import type { UtxoProductNetworkId } from '../../shared/wallet'

const ECPair = ECPairFactory(ecc)
const MAX_DERIVATION_INDEX = 0x7fff_ffff
const SECP256K1_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

function derInteger(value: bigint): Buffer {
  if (value <= 0n || value >= SECP256K1_ORDER) {
    throw new ChainAdapterError(
      'signing_failed',
      'Wallet Core returned an invalid secp256k1 signature scalar'
    )
  }
  let hex = value.toString(16)
  if (hex.length % 2 !== 0) hex = `0${hex}`
  let bytes = Buffer.from(hex, 'hex')
  if ((bytes[0] & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes])
  return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
}

function compactSecp256k1ToCanonicalDer(signature: Uint8Array): Buffer {
  if (signature.byteLength !== 64 && signature.byteLength !== 65) {
    throw new ChainAdapterError(
      'signing_failed',
      'Wallet Core returned a malformed secp256k1 signature'
    )
  }
  const compact = Buffer.from(signature.subarray(0, 64))
  const r = BigInt(`0x${compact.subarray(0, 32).toString('hex')}`)
  let s = BigInt(`0x${compact.subarray(32).toString('hex')}`)
  compact.fill(0)
  if (s > SECP256K1_ORDER / 2n) s = SECP256K1_ORDER - s
  const encodedR = derInteger(r)
  const encodedS = derInteger(s)
  const sequence = Buffer.concat([encodedR, encodedS])
  return Buffer.concat([Buffer.from([0x30, sequence.length]), sequence])
}

interface VaultSigningKey {
  source: 'vault'
  family: WalletChainFamily
  seed: Buffer
  accountIndex: number
}

interface WalletCoreVaultSigningKey {
  source: 'wallet-core-vault'
  family: string
  entropy: Buffer
  accountIndex: number
  coinType: number
  derivationPath: string
}

interface UtxoVaultSigningKey {
  source: 'utxo-vault'
  family: 'dogecoin' | 'litecoin' | 'bitcoin-cash'
  seed: Buffer
  accountIndex: number
  networkId: UtxoProductNetworkId
}

interface UtxoImportedSigningKey {
  source: 'utxo-imported'
  family: 'dogecoin' | 'litecoin' | 'bitcoin-cash'
  privateKey: Buffer
  accountIndex: 0
  networkId: UtxoProductNetworkId
}

interface PrivacyVaultSigningKey {
  source: 'privacy-vault'
  family: PrivacyChainId
  networkId: string
  accountIndex: number
  derivationPath: string
  address: string
}

interface BitcoinImportedKey {
  source: 'imported'
  family: 'bitcoin'
  privateKey: Buffer
  compressed: boolean
}

interface EvmImportedKey {
  source: 'imported'
  family: 'evm'
  privateKey: Buffer
}

interface SolanaImportedKey {
  source: 'imported'
  family: 'solana'
  secret: Buffer
}

type StoredSigningKey =
  | VaultSigningKey
  | WalletCoreVaultSigningKey
  | UtxoVaultSigningKey
  | UtxoImportedSigningKey
  | PrivacyVaultSigningKey
  | BitcoinImportedKey
  | EvmImportedKey
  | SolanaImportedKey

function bitcoinOptions(request: ChainAccountDerivationRequest): {
  addressType: BtcAddressType
  change: 0 | 1
  index: number
  coinType: 0
} {
  const addressType = String(request.options?.addressType ?? '') as BtcAddressType
  const change = Number(request.options?.change ?? 0)
  const index = Number(request.options?.index ?? 0)
  const expectedCoinType = 0
  const coinType = Number(request.options?.coinType ?? expectedCoinType)
  if (
    !['taproot', 'nativeSegwit', 'nestedSegwit', 'legacy'].includes(addressType) ||
    (change !== 0 && change !== 1) ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index > MAX_DERIVATION_INDEX ||
    coinType !== expectedCoinType
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'Bitcoin derivation options are invalid'
    )
  }
  return { addressType, change, index, coinType }
}

function assertRequestedDerivationPath(
  request: ChainAccountDerivationRequest,
  key: StoredSigningKey,
  expectedVaultPath: string,
  expectedImportedPath: string
): void {
  const expected =
    key.source === 'vault' ? expectedVaultPath : expectedImportedPath
  if (request.derivationPath !== expected) {
    throw new ChainAdapterError(
      'verification_failed',
      'Requested derivation path does not match the signing-key derivation'
    )
  }
}

export class SessionSigningKeyStore {
  readonly #keys = new Map<string, StoredSigningKey>()
  readonly #walletCore: WalletCoreBridge | undefined
  readonly #privacyWallet: PrivacyWalletBridge | undefined

  constructor(
    walletCore?: WalletCoreBridge,
    privacyWallet?: PrivacyWalletBridge
  ) {
    this.#walletCore = walletCore
    this.#privacyWallet = privacyWallet
  }

  addVault(
    family: WalletChainFamily,
    seed: Buffer,
    accountIndex: number
  ): SigningKeyReference {
    if (
      !Number.isSafeInteger(accountIndex) ||
      accountIndex < 0 ||
      accountIndex > MAX_DERIVATION_INDEX
    ) {
      seed.fill(0)
      throw new ChainAdapterError('invalid_request', 'Wallet account index is invalid')
    }
    const id = `vault:${family}:${randomUUID()}`
    const ownedSeed = Buffer.from(seed)
    seed.fill(0)
    this.#keys.set(id, {
      source: 'vault',
      family,
      seed: ownedSeed,
      accountIndex
    })
    return { id, kind: 'vault-profile' }
  }

  /**
   * Binds one opaque reference to one audited Wallet Core coin/path pair.
   * Adapters receive only the returned reference and cannot select another
   * derivation after the key lease has been created.
   */
  addWalletCoreVault(input: {
    chainId: string
    entropy: Buffer
    accountIndex: number
    coinType: number
    derivationPath: string
  }): SigningKeyReference {
    const { entropy } = input
    if (
      input.chainId.length > 64 ||
      !/^[a-z0-9][a-z0-9-]*$/u.test(input.chainId) ||
      !Number.isSafeInteger(input.accountIndex) ||
      input.accountIndex < 0 ||
      input.accountIndex > MAX_DERIVATION_INDEX ||
      !Number.isSafeInteger(input.coinType) ||
      input.coinType < 0 ||
      input.coinType > 0xffff_ffff ||
      input.derivationPath.length > 256 ||
      !/^m(?:\/[0-9]+'?)+$/u.test(input.derivationPath) ||
      ![16, 20, 24, 28, 32].includes(entropy.byteLength)
    ) {
      entropy.fill(0)
      throw new ChainAdapterError(
        'invalid_request',
        'Wallet Core signing-key binding is invalid'
      )
    }
    const id = `vault:${input.chainId}:${randomUUID()}`
    let ownedEntropy: Buffer
    try {
      ownedEntropy = Buffer.from(entropy)
    } finally {
      entropy.fill(0)
    }
    try {
      this.#keys.set(id, {
        source: 'wallet-core-vault',
        family: input.chainId,
        entropy: ownedEntropy,
        accountIndex: input.accountIndex,
        coinType: input.coinType,
        derivationPath: input.derivationPath
      })
    } catch (error) {
      ownedEntropy.fill(0)
      throw error
    }
    return { id, kind: 'vault-profile' }
  }

  /**
   * Binds a BIP39 seed to one Bitcoin-family chain, network, and account.
   * Every child path is independently checked against that network's audited
   * derivation policy before a public key or signature can be produced.
   */
  addUtxoVault(input: {
    networkId: UtxoProductNetworkId
    seed: Buffer
    accountIndex: number
  }): SigningKeyReference {
    const { seed } = input
    const config = getUtxoProductNetwork(input.networkId)
    if (
      !Number.isSafeInteger(input.accountIndex) ||
      input.accountIndex < 0 ||
      input.accountIndex > MAX_DERIVATION_INDEX ||
      seed.byteLength !== 64
    ) {
      seed.fill(0)
      throw new ChainAdapterError(
        'invalid_request',
        'UTXO signing-key binding is invalid'
      )
    }
    const id = `vault:${config.chainId}:${randomUUID()}`
    let ownedSeed: Buffer
    try {
      ownedSeed = Buffer.from(seed)
    } finally {
      seed.fill(0)
    }
    try {
      this.#keys.set(id, {
        source: 'utxo-vault',
        family: config.chainId,
        seed: ownedSeed,
        accountIndex: input.accountIndex,
        networkId: input.networkId
      })
    } catch (error) {
      ownedSeed.fill(0)
      throw error
    }
    return { id, kind: 'vault-profile' }
  }

  addUtxoImported(
    networkId: UtxoProductNetworkId,
    sourceSecret: string
  ): SigningKeyReference {
    const config = getUtxoProductNetwork(networkId)
    let pair: ECPairInterface
    try {
      pair = ECPair.fromWIF(
        sourceSecret.trim(),
        config.definition.networks[networkId].bitcoinJs
      )
    } catch (cause) {
      throw new ChainAdapterError(
        'invalid_request',
        `Enter a valid compressed ${config.feeSymbol} WIF private key for ${networkId}`,
        { cause }
      )
    }
    if (!pair.privateKey || !pair.compressed) {
      pair.privateKey?.fill(0)
      throw new ChainAdapterError(
        'unsupported',
        `Only compressed ${config.feeSymbol} WIF private keys are supported`
      )
    }
    const privateKey = Buffer.from(pair.privateKey)
    pair.privateKey.fill(0)
    const id = `imported:${config.chainId}:${randomUUID()}`
    this.#keys.set(id, {
      source: 'utxo-imported',
      family: config.chainId,
      privateKey,
      accountIndex: 0,
      networkId
    })
    return { id, kind: 'imported-session' }
  }

  async addPrivacyVault(input: {
    chainId: PrivacyChainId
    networkId: string
    profileId: string
    seed: Buffer
    accountIndex: number
    derivationPath: string
    scanPolicy?: PrivacyWalletScanPolicy
  }): Promise<{ key: SigningKeyReference; session: PrivacyWalletSession }> {
    const { seed } = input
    if (
      !this.#privacyWallet ||
      seed.byteLength !== 64 ||
      !Number.isSafeInteger(input.accountIndex) ||
      input.accountIndex < 0 ||
      input.accountIndex > MAX_DERIVATION_INDEX ||
      !/^m(?:\/[0-9]+'?)+$/u.test(input.derivationPath)
    ) {
      seed.fill(0)
      throw new ChainAdapterError(
        'signer_unavailable',
        'Privacy wallet native signing is unavailable or invalid'
      )
    }
    const id = `vault:${input.chainId}:${randomUUID()}`
    const sensitiveSeed = new SensitiveBytes(seed)
    seed.fill(0)
    try {
      const session = await this.#privacyWallet.openLease({
        leaseId: id,
        chainId: input.chainId,
        networkId: input.networkId,
        profileId: input.profileId,
        accountIndex: input.accountIndex,
        ...(input.scanPolicy
          ? { scanPolicy: structuredClone(input.scanPolicy) }
          : {}),
        seed: sensitiveSeed
      })
      try {
        this.#keys.set(id, {
          source: 'privacy-vault',
          family: input.chainId,
          networkId: input.networkId,
          accountIndex: input.accountIndex,
          derivationPath: input.derivationPath,
          address: session.address
        })
      } catch (error) {
        await this.#privacyWallet.releaseLease(id)
        throw error
      }
      return {
        key: { id, kind: 'vault-profile' },
        session
      }
    } finally {
      sensitiveSeed.dispose()
    }
  }

  addImported(
    family: WalletChainFamily,
    sourceSecret: string
  ): SigningKeyReference {
    const id = `imported:${family}:${randomUUID()}`
    let key: StoredSigningKey
    if (family === 'bitcoin') {
      let pair: ECPairInterface
      try {
        pair = ECPair.fromWIF(sourceSecret.trim(), networks.bitcoin)
      } catch (error) {
        throw new ChainAdapterError(
          'invalid_request',
          'Enter a valid Bitcoin mainnet WIF private key',
          { cause: error }
        )
      }
      if (!pair.privateKey) {
        throw new ChainAdapterError('invalid_request', 'Bitcoin WIF has no private key')
      }
      key = {
        source: 'imported',
        family,
        privateKey: Buffer.from(pair.privateKey),
        compressed: pair.compressed
      }
      pair.privateKey.fill(0)
    } else if (family === 'evm') {
      const normalized = sourceSecret.trim().replace(/^0x/u, '')
      if (!/^[a-fA-F0-9]{64}$/u.test(normalized)) {
        throw new ChainAdapterError(
          'invalid_request',
          'Enter a 32-byte EVM private key'
        )
      }
      const privateKey = Buffer.from(normalized, 'hex')
      try {
        new Wallet(`0x${normalized}`)
      } catch (error) {
        privateKey.fill(0)
        throw new ChainAdapterError(
          'invalid_request',
          'Enter a valid EVM private key',
          { cause: error }
        )
      }
      key = { source: 'imported', family, privateKey }
    } else {
      let secret: Buffer | undefined
      try {
        secret = decodeSolanaSecret(sourceSecret)
        const pair = keypairFromSolanaSecret(secret)
        pair.secretKey.fill(0)
      } catch (error) {
        secret?.fill(0)
        throw new ChainAdapterError(
          'invalid_request',
          error instanceof Error ? error.message : 'Enter a valid Solana secret key',
          { cause: error }
        )
      }
      key = { source: 'imported', family, secret }
    }
    this.#keys.set(id, key)
    return { id, kind: 'imported-session' }
  }

  async derivePublicAccount(
    request: ChainAccountDerivationRequest
  ): Promise<ChainAccountDerivationResult> {
    const key = this.#require(request.key)
    if (key.family !== request.chainId) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'Signing key belongs to a different chain family'
      )
    }
    if (key.source === 'privacy-vault') {
      if (
        request.engine !== 'chain-native' ||
        request.networkId !== key.networkId ||
        request.derivationPath !== key.derivationPath ||
        request.coinType !== (key.family === 'monero' ? 128 : 133)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Privacy-wallet derivation request does not match its native lease'
        )
      }
      return {
        address: key.address,
        derivationPath: key.derivationPath
      }
    }
    if (key.source === 'utxo-vault' || key.source === 'utxo-imported') {
      const config = getUtxoProductNetwork(key.networkId)
      let path
      try {
        path = assertUtxoProductDerivationPath({
          networkId: key.networkId,
          accountIndex: key.accountIndex,
          derivationPath: request.derivationPath
        })
      } catch (cause) {
        throw new ChainAdapterError(
          'verification_failed',
          'UTXO derivation request does not match its opaque key lease',
          { cause }
        )
      }
      if (
        request.engine !== 'chain-native' ||
        request.networkId !== key.networkId ||
        request.coinType !== config.definition.coinType ||
        (request.options?.addressType !== undefined &&
          request.options.addressType !== path.addressType)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'UTXO derivation request does not match its opaque key lease'
        )
      }
      if (key.source === 'utxo-imported') {
        const privateKey = Buffer.from(key.privateKey)
        let pair: ECPairInterface | undefined
        try {
          pair = ECPair.fromPrivateKey(privateKey, {
            compressed: true,
            network: config.definition.networks[key.networkId].bitcoinJs
          })
          return {
            address: addressFromPublicKey(
              config.definition,
              config.definition.networks[key.networkId],
              pair.publicKey,
              path.addressType
            ),
            publicKey: Uint8Array.from(pair.publicKey),
            derivationPath: request.derivationPath
          }
        } finally {
          pair?.privateKey?.fill(0)
          privateKey.fill(0)
        }
      }
      const node = deriveSecp256k1PrivatePath(key.seed, request.derivationPath)
      try {
        const publicKey = Uint8Array.from(node.publicKey)
        return {
          address: addressFromPublicKey(
            config.definition,
            config.definition.networks[key.networkId],
            publicKey,
            path.addressType
          ),
          publicKey,
          derivationPath: request.derivationPath
        }
      } finally {
        wipeBtcPrivateNode(node)
      }
    }
    if (key.source === 'wallet-core-vault') {
      if (
        request.engine !== 'wallet-core' ||
        request.coinType !== key.coinType ||
        request.derivationPath !== key.derivationPath
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Wallet Core request does not match its opaque key binding'
        )
      }
      if (!this.#walletCore) {
        throw new ChainAdapterError(
          'signer_unavailable',
          'The pinned Wallet Core host is unavailable'
        )
      }
      const entropy = new SensitiveBytes(key.entropy)
      try {
        const result = await this.#walletCore.derivePublicAccount({
          coinType: key.coinType,
          derivationPath: key.derivationPath,
          entropy
        })
        return {
          address: result.address,
          publicKey: Uint8Array.from(result.publicKey),
          publicKeyType: result.publicKeyType,
          derivationPath: key.derivationPath
        }
      } finally {
        entropy.dispose()
      }
    }
    if (request.chainId === 'bitcoin') {
      const options = bitcoinOptions(request)
      assertRequestedDerivationPath(
        request,
        key,
        getBtcAddressPath(
          options.addressType,
          key.source === 'vault' ? key.accountIndex : 0,
          options.change,
          options.index,
          options.coinType
        ),
        `imported/bitcoin/${options.addressType}`
      )
      let pair: ECPairInterface
      if (key.source === 'vault') {
        const node = deriveBtcPrivateNode(
          key.seed,
          options.addressType,
          key.accountIndex,
          options.change,
          options.index,
          options.coinType,
          networks.bitcoin
        )
        if (!node.privateKey) {
          throw new ChainAdapterError('signer_unavailable', 'Bitcoin key is unavailable')
        }
        try {
          pair = ECPair.fromPrivateKey(Buffer.from(node.privateKey), {
            network: networks.bitcoin
          })
        } finally {
          wipeBtcPrivateNode(node)
        }
      } else if (key.family === 'bitcoin') {
        if (!key.compressed && options.addressType !== 'legacy') {
          throw new ChainAdapterError(
            'unsupported',
            'Uncompressed Bitcoin keys support Legacy addresses only'
          )
        }
        pair = ECPair.fromPrivateKey(Buffer.from(key.privateKey), {
          compressed: key.compressed,
          network: networks.bitcoin
        })
      } else {
        throw new ChainAdapterError('chain_mismatch', 'Expected a Bitcoin key')
      }
      try {
        return {
          address: getBitcoinAddressForPublicKey(
            pair.publicKey,
            options.addressType,
            networks.bitcoin
          ),
          publicKey: Uint8Array.from(pair.publicKey),
          derivationPath: request.derivationPath
        }
      } finally {
        pair.privateKey?.fill(0)
      }
    }
    if (request.chainId === 'evm') {
      const addressIndex = Number(request.options?.addressIndex ?? 0)
      if (
        !Number.isSafeInteger(addressIndex) ||
        addressIndex < 0 ||
        addressIndex > MAX_DERIVATION_INDEX
      ) {
        throw new ChainAdapterError(
          'invalid_request',
          'EVM address index is invalid'
        )
      }
      assertRequestedDerivationPath(
        request,
        key,
        `m/44'/60'/0'/0/${addressIndex}`,
        'imported/evm'
      )
      let privateKey: Buffer
      if (key.source === 'vault') {
        privateKey = deriveEvmPrivateKey(key.seed, addressIndex)
      } else if (key.family === 'evm') {
        privateKey = Buffer.from(key.privateKey)
      } else {
        throw new ChainAdapterError('chain_mismatch', 'Expected an EVM key')
      }
      try {
        const wallet = new Wallet(`0x${privateKey.toString('hex')}`)
        return {
          address: wallet.address,
          publicKey: Uint8Array.from(Buffer.from(wallet.signingKey.publicKey.slice(2), 'hex')),
          derivationPath: request.derivationPath
        }
      } finally {
        privateKey.fill(0)
      }
    }
    assertRequestedDerivationPath(
      request,
      key,
      `m/44'/501'/${key.source === 'vault' ? key.accountIndex : 0}'/0'`,
      'imported/solana'
    )
    let secret: Buffer
    if (key.source === 'vault') {
      const pair = deriveSolanaKeypair(key.seed, key.accountIndex)
      secret = Buffer.from(pair.secretKey)
      pair.secretKey.fill(0)
    } else if (key.family === 'solana') {
      secret = Buffer.from(key.secret)
    } else {
      throw new ChainAdapterError('chain_mismatch', 'Expected a Solana key')
    }
    const pair = keypairFromSolanaSecret(secret)
    try {
      return {
        address: pair.publicKey.toBase58(),
        publicKey: Uint8Array.from(pair.publicKey.toBytes()),
        derivationPath: request.derivationPath
      }
    } finally {
      pair.secretKey.fill(0)
      secret.fill(0)
    }
  }

  async signPrepared(
    transaction: PreparedTransaction
  ): Promise<SignedTransaction> {
    const key = this.#require(transaction.signing.key)
    if (key.family !== transaction.chainId) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'Prepared transaction uses a key from another chain family'
      )
    }
    if (key.source === 'privacy-vault') {
      if (!this.#privacyWallet) {
        throw new ChainAdapterError(
          'signer_unavailable',
          'The privacy wallet signer is unavailable'
        )
      }
      const transactionId = transaction.chainData.transactionId
      if (
        transaction.networkId !== key.networkId ||
        transaction.signing.engine !== 'external' ||
        typeof transactionId !== 'string' ||
        !/^[a-fA-F0-9]{64}$/u.test(transactionId)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Privacy-wallet prepared transaction does not match its native lease'
        )
      }
      const finalized = await this.#privacyWallet.finalizePrepared(
        transaction.signing.key.id,
        {
          payload: transaction.signing.payload,
          payloadFormat: transaction.signing.format,
          signedFormat: transaction.signing.signedFormat,
          expectedTransactionId: transactionId
        }
      )
      return {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: finalized.format,
        encoded: finalized.encoded,
        transactionId: finalized.transactionId
      }
    }
    if (key.source === 'utxo-vault' || key.source === 'utxo-imported') {
      return await this.#signUtxoPrepared(transaction, key)
    }
    if (key.source === 'wallet-core-vault') {
      return this.#signWalletCorePrepared(transaction, key)
    }
    if (transaction.chainId === 'bitcoin') {
      const bitcoinNetwork = networks.bitcoin
      const coinType = 0
      const resolver: BitcoinInputSignerResolver = (input) => {
        if (key.source === 'vault') {
          const node = deriveBtcPrivateNode(
            key.seed,
            input.addressType,
            key.accountIndex,
            input.change,
            input.index,
            coinType,
            bitcoinNetwork
          )
          if (!node.privateKey) {
            throw new ChainAdapterError(
              'signer_unavailable',
              'Bitcoin private key is unavailable'
            )
          }
          try {
            return ECPair.fromPrivateKey(Buffer.from(node.privateKey), {
              network: bitcoinNetwork
            })
          } finally {
            wipeBtcPrivateNode(node)
          }
        }
        if (key.family !== 'bitcoin') {
          throw new ChainAdapterError('chain_mismatch', 'Expected a Bitcoin key')
        }
        return ECPair.fromPrivateKey(Buffer.from(key.privateKey), {
          compressed: key.compressed,
          network: bitcoinNetwork
        })
      }
      return signBitcoinPreparedTransaction(transaction, resolver)
    }
    if (transaction.chainId === 'evm') {
      let privateKey: Buffer
      if (key.source === 'vault') {
        privateKey = deriveEvmPrivateKey(key.seed)
      } else if (key.family === 'evm') {
        privateKey = Buffer.from(key.privateKey)
      } else {
        throw new ChainAdapterError('chain_mismatch', 'Expected an EVM key')
      }
      try {
        return await signEvmPreparedTransaction(transaction, privateKey)
      } finally {
        privateKey.fill(0)
      }
    }
    let secret: Buffer
    if (key.source === 'vault') {
      const pair = deriveSolanaKeypair(key.seed, key.accountIndex)
      secret = Buffer.from(pair.secretKey)
      pair.secretKey.fill(0)
    } else if (key.family === 'solana') {
      secret = Buffer.from(key.secret)
    } else {
      throw new ChainAdapterError('chain_mismatch', 'Expected a Solana key')
    }
    try {
      return signSolanaPreparedTransaction(transaction, secret)
    } finally {
      secret.fill(0)
    }
  }

  dispose(reference: SigningKeyReference | string): void {
    const id = typeof reference === 'string' ? reference : reference.id
    const key = this.#keys.get(id)
    if (!key) return
    this.#keys.delete(id)
    if (key.source === 'privacy-vault') {
      void this.#privacyWallet?.releaseLease(id)
    } else if (key.source === 'vault') key.seed.fill(0)
    else if (key.source === 'utxo-vault') key.seed.fill(0)
    else if (key.source === 'utxo-imported') key.privateKey.fill(0)
    else if (key.source === 'wallet-core-vault') key.entropy.fill(0)
    else if (key.family === 'solana') key.secret.fill(0)
    else key.privateKey.fill(0)
  }

  disposeAll(): void {
    for (const id of [...this.#keys.keys()]) this.dispose(id)
  }

  async #signWalletCorePrepared(
    transaction: PreparedTransaction,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    if (transaction.chainId !== TRON_CHAIN_ID) {
      return this.#signWalletCoreProductPrepared(transaction, key)
    }
    if (
      key.family !== TRON_CHAIN_ID ||
      key.coinType !== TRON_COIN_TYPE ||
      transaction.signing.engine !== 'wallet-core' ||
      transaction.signing.format !== TRON_PREPARED_FORMAT ||
      transaction.signing.signedFormat !== TRON_SIGNED_FORMAT
    ) {
      throw new ChainAdapterError(
        'unsupported',
        `Wallet Core signing format ${transaction.signing.format} is not connected to the main-process signer`
      )
    }
    if (!this.#walletCore) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The pinned Wallet Core host is unavailable'
      )
    }

    let rawJson: string
    let parsed: unknown
    try {
      rawJson = new TextDecoder('utf-8', { fatal: true }).decode(
        transaction.signing.payload
      )
      parsed = parseTronJson(rawJson)
    } catch (cause) {
      throw new ChainAdapterError(
        'verification_failed',
        'The prepared TRON signing payload is malformed',
        { cause }
      )
    }
    const preparedJson = asObject(parsed, 'Prepared TRON signing JSON')
    const transactionId = transaction.chainData.transactionId
    const rawDataHex = transaction.chainData.rawDataHex
    const refBlockBytes = transaction.chainData.refBlockBytes
    const refBlockHash = transaction.chainData.refBlockHash
    if (
      typeof transactionId !== 'string' ||
      !/^[0-9a-fA-F]{64}$/u.test(transactionId) ||
      typeof rawDataHex !== 'string' ||
      !/^[0-9a-fA-F]+$/u.test(rawDataHex) ||
      rawDataHex.length % 2 !== 0 ||
      typeof refBlockBytes !== 'string' ||
      !/^[0-9a-fA-F]{4}$/u.test(refBlockBytes) ||
      typeof refBlockHash !== 'string' ||
      !/^[0-9a-fA-F]{16}$/u.test(refBlockHash)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'The prepared TRON signer metadata is malformed'
      )
    }

    const unsignedInput = encodeWalletCoreTronUnsignedInput(rawJson)
    let preSigningPayload: Uint8Array | undefined
    let preSigning:
      | ReturnType<typeof decodeWalletCorePreSigningOutput>
      | undefined
    let entropy: SensitiveBytes | undefined
    let derived:
      | Awaited<ReturnType<WalletCoreBridge['signDigestWithDerivedKey']>>
      | undefined
    let compiledPayload: Uint8Array | undefined
    let compiled:
      | ReturnType<typeof decodeWalletCoreTronSigningOutput>
      | undefined
    try {
      preSigningPayload = await this.#walletCore.preImageHashes({
        coinType: key.coinType,
        signingInput: unsignedInput
      })
      preSigning = decodeWalletCorePreSigningOutput(preSigningPayload)
      if (
        Buffer.from(preSigning.dataHash).toString('hex').toLowerCase() !==
        transactionId.toLowerCase()
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Wallet Core produced a digest for a different TRON transaction'
        )
      }

      entropy = new SensitiveBytes(key.entropy)
      derived = await this.#walletCore.signDigestWithDerivedKey({
        coinType: key.coinType,
        derivationPath: key.derivationPath,
        entropy,
        digest: preSigning.dataHash
      })
      if (
        derived.signature.byteLength !== 65 ||
        derived.publicKey.byteLength !== 65 ||
        derived.publicKey[0] !== 0x04 ||
        tronAddressFromPublicKey(derived.publicKey).base58 !==
          transaction.intent.from
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Wallet Core signature does not belong to the prepared TRON sender'
        )
      }

      compiledPayload = await this.#walletCore.compileWithSignatures({
        coinType: key.coinType,
        signingInput: unsignedInput,
        signatures: [derived.signature],
        publicKeys: [derived.publicKey]
      })
      compiled = decodeWalletCoreTronSigningOutput(compiledPayload)
      if (
        Buffer.from(compiled.transactionId).toString('hex').toLowerCase() !==
          transactionId.toLowerCase() ||
        Buffer.from(compiled.signature).toString('hex').toLowerCase() !==
          Buffer.from(derived.signature).toString('hex').toLowerCase() ||
        Buffer.from(compiled.refBlockBytes).toString('hex').toLowerCase() !==
          refBlockBytes.toLowerCase() ||
        Buffer.from(compiled.refBlockHash).toString('hex').toLowerCase() !==
          refBlockHash.toLowerCase()
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Wallet Core compiled different TRON transaction metadata'
        )
      }

      const encoded = new TextEncoder().encode(compiled.json)
      try {
        verifySignedTronTransaction({
          encoded,
          expectedTransactionId: transactionId,
          expectedRawDataHex: rawDataHex,
          expectedRawData: preparedJson.raw_data
        })
        return {
          chainId: transaction.chainId,
          networkId: transaction.networkId,
          preparedCommitment: transaction.commitment,
          signingPayloadHash: transaction.signing.payloadHash,
          format: TRON_SIGNED_FORMAT,
          encoded,
          transactionId
        }
      } catch (error) {
        encoded.fill(0)
        throw error
      }
    } finally {
      unsignedInput.fill(0)
      preSigningPayload?.fill(0)
      preSigning?.dataHash.fill(0)
      preSigning?.data.fill(0)
      entropy?.dispose()
      derived?.signature.fill(0)
      derived?.publicKey.fill(0)
      compiledPayload?.fill(0)
      compiled?.transactionId.fill(0)
      compiled?.signature.fill(0)
      compiled?.refBlockBytes.fill(0)
      compiled?.refBlockHash.fill(0)
    }
  }

  async #signUtxoPrepared(
    transaction: PreparedTransaction,
    key: UtxoVaultSigningKey | UtxoImportedSigningKey
  ): Promise<SignedTransaction> {
    const config = getUtxoProductNetwork(key.networkId)
    if (
      transaction.chainId !== config.chainId ||
      transaction.networkId !== key.networkId ||
      transaction.signing.key.kind !==
        (key.source === 'utxo-vault'
          ? 'vault-profile'
          : 'imported-session') ||
      transaction.signing.engine !== 'chain-native' ||
      transaction.signing.format !== 'arx-utxo-signing-request-v1' ||
      transaction.signing.signedFormat !==
        `raw-${config.chainId}-transaction-v1`
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared UTXO transaction does not match its opaque key lease'
      )
    }
    const request = decodeUtxoSigningRequest(transaction.signing.payload)
    if (
      request.chainId !== config.chainId ||
      request.networkId !== key.networkId
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared UTXO signing manifest does not match its opaque key lease'
      )
    }
    let encoded: Uint8Array | undefined
    try {
      encoded = await signUtxoTransaction(
        transaction.signing.payload,
        (derivationPath) => {
          try {
            assertUtxoProductDerivationPath({
              networkId: key.networkId,
              accountIndex: key.accountIndex,
              derivationPath
            })
          } catch (cause) {
            throw new ChainAdapterError(
              'verification_failed',
              'UTXO signing path is outside the opaque key lease',
              { cause }
            )
          }
          if (key.source === 'utxo-imported') {
            return new SensitiveBytes(key.privateKey)
          }
          const node = deriveSecp256k1PrivatePath(key.seed, derivationPath)
          try {
            if (!node.privateKey) {
              throw new ChainAdapterError(
                'signer_unavailable',
                'UTXO private key is unavailable'
              )
            }
            return new SensitiveBytes(node.privateKey)
          } finally {
            wipeBtcPrivateNode(node)
          }
        }
      )
      const signed: SignedTransaction = {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: transaction.signing.signedFormat,
        encoded,
        transactionId: transactionIdFromBytes(encoded)
      }
      encoded = undefined
      return signed
    } finally {
      encoded?.fill(0)
    }
  }

  async #signWalletCoreProductPrepared(
    transaction: PreparedTransaction,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    if (!this.#walletCore) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The pinned Wallet Core host is unavailable'
      )
    }
    if (
      key.family !== transaction.chainId ||
      transaction.signing.key.kind !== 'vault-profile'
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared transaction does not match its Wallet Core key binding'
      )
    }

    if (
      transaction.chainId === THORCHAIN_CHAIN_ID ||
      transaction.chainId === MAYACHAIN_CHAIN_ID
    ) {
      return this.#signThorMayaPrepared(
        transaction as PreparedTransaction<ThorMayaPreparedData>,
        key
      )
    }

    if (transaction.chainId === TON_CHAIN_ID) {
      return this.#signTonPrepared(
        transaction as PreparedTransaction<TonPreparedData>,
        key
      )
    }
    if (transaction.chainId === XRP_CHAIN_ID) {
      return this.#signXrpPrepared(
        transaction as PreparedTransaction<XrpPreparedData>,
        key
      )
    }
    if (transaction.chainId === SUI_CHAIN_ID) {
      return this.#signSuiPrepared(
        transaction as PreparedTransaction<SuiPreparedData>,
        key
      )
    }
    if (transaction.chainId === STELLAR_CHAIN_ID) {
      return this.#signStellarPrepared(
        transaction as PreparedTransaction<StellarPreparedData>,
        key
      )
    }
    if (transaction.chainId === APTOS_CHAIN_ID) {
      return this.#signAptosPrepared(
        transaction as PreparedTransaction<AptosPreparedData>,
        key
      )
    }
    throw new ChainAdapterError(
      'unsupported',
      `Wallet Core signing format ${transaction.signing.format} is not connected to the main-process signer`
    )
  }

  async #signThorMayaPrepared(
    transaction: PreparedTransaction<ThorMayaPreparedData>,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    const config =
      transaction.chainId === THORCHAIN_CHAIN_ID
        ? THORCHAIN_NATIVE_NETWORK
        : MAYACHAIN_NATIVE_NETWORK
    if (
      key.coinType !== THORCHAIN_COIN_TYPE ||
      key.family !== config.chainId ||
      transaction.networkId !== config.networkId ||
      transaction.signing.key.kind !== 'vault-profile'
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared THORChain/MAYAChain transaction does not match its opaque key lease'
      )
    }
    verifyThorMayaUnsignedInput(transaction, config)
    let preSigningPayload: Uint8Array | undefined
    let digest: Uint8Array | undefined
    let derived:
      | Awaited<ReturnType<WalletCoreBridge['signDigestWithDerivedKey']>>
      | undefined
    let compiledPayload: Uint8Array | undefined
    let compiled:
      | ReturnType<typeof decodeThorMayaCompilerOutput>
      | undefined
    try {
      preSigningPayload = await this.#walletCore!.preImageHashes({
        coinType: key.coinType,
        signingInput: transaction.signing.payload
      })
      const preSigning = decodeCompilerPreSigningOutput(
        preSigningPayload,
        config.displayName
      )
      digest = Uint8Array.from(preSigning.dataHash)
      derived = await this.#signWithWalletCore(key, digest)
      if (
        ![64, 65].includes(derived.signature.byteLength) ||
        derived.publicKey.byteLength !== 33 ||
        Buffer.from(derived.publicKey).toString('hex') !==
          transaction.chainData.publicKeyHex
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          `The Wallet Core ${config.displayName} signature does not belong to the prepared sender`
        )
      }
      compiledPayload = await this.#walletCore!.compileWithSignatures({
        coinType: key.coinType,
        signingInput: transaction.signing.payload,
        signatures: [derived.signature],
        publicKeys: [derived.publicKey],
        ...(derived.publicKeyType === undefined
          ? {}
          : { publicKeyType: derived.publicKeyType })
      })
      compiled = decodeThorMayaCompilerOutput({
        payload: compiledPayload,
        transaction,
        config,
        expectedSignature: derived.signature
      })
      const signed: SignedTransaction = {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: transaction.signing.signedFormat,
        encoded: compiled.encoded,
        transactionId: compiled.transactionId
      }
      compiled = undefined
      return signed
    } finally {
      preSigningPayload?.fill(0)
      digest?.fill(0)
      derived?.signature.fill(0)
      derived?.publicKey.fill(0)
      compiledPayload?.fill(0)
      compiled?.encoded.fill(0)
      compiled?.signature.fill(0)
    }
  }

  async #signTonPrepared(
    transaction: PreparedTransaction<TonPreparedData>,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    if (
      key.coinType !== TON_COIN_TYPE ||
      transaction.signing.engine !== 'chain-native' ||
      transaction.signing.format !== TON_SIGNING_FORMAT ||
      transaction.signing.signedFormat !== TON_SIGNED_FORMAT ||
      transaction.signing.payload.byteLength !== 32
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared TON signing metadata does not match the opaque key lease'
      )
    }
    const derived = await this.#signWithWalletCore(
      key,
      transaction.signing.payload
    )
    try {
      if (
        derived.signature.byteLength !== 64 ||
        derived.publicKey.byteLength !== 32 ||
        Buffer.from(derived.publicKey).toString('hex') !==
          transaction.chainData.publicKeyHex
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Wallet Core TON signature does not belong to the prepared sender'
        )
      }
      const signed = compileTonSignedTransaction(
        transaction,
        derived.signature
      )
      verifyTonSignedTransaction({ prepared: transaction, signed })
      return signed
    } finally {
      derived.signature.fill(0)
      derived.publicKey.fill(0)
    }
  }

  async #signXrpPrepared(
    transaction: PreparedTransaction<XrpPreparedData>,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    if (
      key.coinType !== XRP_COIN_TYPE ||
      transaction.signing.engine !== 'chain-native' ||
      transaction.signing.format !== 'xrpl-signing-preimage-v1' ||
      transaction.signing.signedFormat !== 'xrpl-binary-transaction-v1'
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared XRP signing metadata does not match the opaque key lease'
      )
    }
    const digest = createHash('sha512')
      .update(transaction.signing.payload)
      .digest()
      .subarray(0, 32)
    const derived = await this.#signWithWalletCore(key, digest)
    let der: Buffer | undefined
    let encoded: Uint8Array | undefined
    try {
      if (
        Buffer.from(derived.publicKey).toString('hex').toUpperCase() !==
        transaction.chainData.expectedPublicKey.toUpperCase()
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Wallet Core XRP signature does not belong to the prepared sender'
        )
      }
      der = compactSecp256k1ToCanonicalDer(derived.signature)
      encoded = compileXrpSignature(
        transaction.chainData.transaction,
        der.toString('hex')
      )
      const signed: SignedTransaction = {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: transaction.signing.signedFormat,
        encoded,
        transactionId: xrpTransactionId(encoded)
      }
      verifyXrpSignedBlob(transaction, signed)
      encoded = undefined
      return signed
    } finally {
      digest.fill(0)
      derived.signature.fill(0)
      derived.publicKey.fill(0)
      der?.fill(0)
      encoded?.fill(0)
    }
  }

  async #signSuiPrepared(
    transaction: PreparedTransaction<SuiPreparedData>,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    if (
      key.coinType !== SUI_COIN_TYPE_NUMBER ||
      transaction.signing.engine !== 'wallet-core' ||
      transaction.signing.format !== SUI_TRANSACTION_DATA_FORMAT ||
      transaction.signing.signedFormat !== SUI_SERIALIZED_SIGNATURE_FORMAT
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared Sui signing metadata does not match the opaque key lease'
      )
    }
    const intentMessage = messageWithIntent(
      'TransactionData',
      transaction.signing.payload
    )
    const digest = blake2b(intentMessage, { dkLen: 32 })
    intentMessage.fill(0)
    const derived = await this.#signWithWalletCore(key, digest)
    let encoded: Uint8Array | undefined
    try {
      if (
        derived.signature.byteLength !== 64 ||
        derived.publicKey.byteLength !== 32 ||
        new Ed25519PublicKey(derived.publicKey).toSuiAddress() !==
          transaction.intent.from
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Wallet Core Sui signature does not belong to the prepared sender'
        )
      }
      encoded = new Uint8Array(97)
      encoded[0] = SUI_ED25519_FLAG
      encoded.set(derived.signature, 1)
      encoded.set(derived.publicKey, 65)
      const transactionId = calculateSuiTransactionDigest(
        transaction.signing.payload
      )
      if (transactionId !== transaction.chainData.transactionDigest) {
        throw new ChainAdapterError(
          'verification_failed',
          'The prepared Sui transaction digest changed before signing'
        )
      }
      await verifySuiSerializedSignature(
        transaction.signing.payload,
        encoded,
        transaction.intent.from
      )
      const signed: SignedTransaction = {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: transaction.signing.signedFormat,
        encoded,
        transactionId
      }
      encoded = undefined
      return signed
    } finally {
      digest.fill(0)
      derived.signature.fill(0)
      derived.publicKey.fill(0)
      encoded?.fill(0)
    }
  }

  async #signStellarPrepared(
    transaction: PreparedTransaction<StellarPreparedData>,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    if (
      key.coinType !== STELLAR_COIN_TYPE ||
      transaction.signing.engine !== 'chain-native' ||
      transaction.signing.format !==
        'stellar-transaction-signature-base/v1' ||
      transaction.signing.signedFormat !==
        'stellar-transaction-envelope-xdr/v1' ||
      transaction.chainData.kind === 'fee-bump'
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared Stellar signing metadata does not match the opaque key lease'
      )
    }
    const network = getStellarNetwork(transaction.networkId)
    const stellarTransaction = TransactionBuilder.fromXDR(
      transaction.chainData.unsignedEnvelopeXdr,
      network.networkPassphrase
    )
    const transactionHash = stellarTransaction.hash()
    if (
      stellarTransaction.signatures.length !== 0 ||
      !Buffer.from(stellarTransaction.signatureBase()).equals(
        Buffer.from(transaction.signing.payload)
      ) ||
      transactionHash.toString('hex') !==
        transaction.chainData.transactionHash
    ) {
      transactionHash.fill(0)
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared Stellar XDR does not match its signing payload'
      )
    }
    const derived = await this.#signWithWalletCore(key, transactionHash)
    let encoded: Uint8Array | undefined
    try {
      if (
        derived.signature.byteLength !== 64 ||
        derived.publicKey.byteLength !== 32 ||
        encodeStellarPublicKey(derived.publicKey) !==
          transaction.chainData.sourceBaseAddress
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Wallet Core Stellar signature does not belong to the prepared sender'
        )
      }
      stellarTransaction.addSignature(
        transaction.chainData.sourceBaseAddress,
        Buffer.from(derived.signature).toString('base64')
      )
      encoded = Uint8Array.from(
        Buffer.from(stellarTransaction.toXDR(), 'base64')
      )
      const signed: SignedTransaction = {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: transaction.signing.signedFormat,
        encoded,
        transactionId: transaction.chainData.transactionHash
      }
      verifyStellarSignedEnvelope({
        network,
        encodedEnvelope: encoded,
        expectedSignatureBase: transaction.signing.payload,
        expectedHash: transaction.chainData.transactionHash,
        expectedSigner: transaction.chainData.sourceAddress,
        expectedFeeBump: false
      })
      encoded = undefined
      return signed
    } finally {
      transactionHash.fill(0)
      derived.signature.fill(0)
      derived.publicKey.fill(0)
      encoded?.fill(0)
    }
  }

  async #signAptosPrepared(
    transaction: PreparedTransaction<AptosPreparedData>,
    key: WalletCoreVaultSigningKey
  ): Promise<SignedTransaction> {
    if (
      key.coinType !== APTOS_COIN_TYPE_NUMBER ||
      transaction.signing.engine !== 'chain-native' ||
      transaction.signing.format !== APTOS_SIGNING_FORMAT ||
      transaction.signing.signedFormat !== APTOS_SIGNED_FORMAT
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared Aptos signing metadata does not match the opaque key lease'
      )
    }
    const derived = await this.#signWithWalletCore(
      key,
      transaction.signing.payload
    )
    const rawTransactionBytes = aptosHexToBytes(
      transaction.chainData.rawTransactionHex,
      'Prepared Aptos raw transaction'
    )
    const expectedPublicKey = aptosHexToBytes(
      transaction.chainData.publicKeyHex,
      'Prepared Aptos public key',
      32
    )
    let encoded: Uint8Array | undefined
    try {
      if (
        derived.signature.byteLength !== 64 ||
        derived.publicKey.byteLength !== 32 ||
        !Buffer.from(derived.publicKey).equals(Buffer.from(expectedPublicKey))
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Wallet Core Aptos signature does not belong to the prepared sender'
        )
      }
      encoded = assembleAptosSignedTransaction({
        rawTransactionBytes,
        publicKeyBytes: derived.publicKey,
        signatureBytes: derived.signature
      })
      const transactionId = computeAptosTransactionHash(encoded)
      verifyAptosSignedTransaction({
        signedTransactionBytes: encoded,
        expectedRawTransactionBytes: rawTransactionBytes,
        expectedSigningMessage: transaction.signing.payload,
        expectedPublicKeyBytes: expectedPublicKey,
        expectedSender: transaction.intent.from
      })
      const signed: SignedTransaction = {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: transaction.signing.signedFormat,
        encoded,
        transactionId
      }
      encoded = undefined
      return signed
    } finally {
      derived.signature.fill(0)
      derived.publicKey.fill(0)
      rawTransactionBytes.fill(0)
      expectedPublicKey.fill(0)
      encoded?.fill(0)
    }
  }

  async #signWithWalletCore(
    key: WalletCoreVaultSigningKey,
    digest: Uint8Array
  ) {
    if (!this.#walletCore) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'The pinned Wallet Core host is unavailable'
      )
    }
    const entropy = new SensitiveBytes(key.entropy)
    try {
      return await this.#walletCore.signDigestWithDerivedKey({
        coinType: key.coinType,
        derivationPath: key.derivationPath,
        entropy,
        digest
      })
    } finally {
      entropy.dispose()
    }
  }

  #require(reference: SigningKeyReference): StoredSigningKey {
    const key = this.#keys.get(reference.id)
    if (!key) {
      throw new ChainAdapterError(
        'signer_unavailable',
        'Signing material is missing, expired, or already disposed'
      )
    }
    const expectedKind =
      key.source === 'vault' ||
      key.source === 'wallet-core-vault' ||
      key.source === 'utxo-vault' ||
      key.source === 'privacy-vault'
        ? 'vault-profile'
        : 'imported-session'
    if (reference.kind !== expectedKind) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signing key reference kind does not match its stored material'
      )
    }
    return key
  }
}
