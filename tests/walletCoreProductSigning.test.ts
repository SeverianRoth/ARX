import { Address } from '@ton/core'
import bs58 from 'bs58'
import { deriveAddress } from 'ripple-keypairs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  createPreparedTransaction,
  type PreparedTransaction
} from '../src/main/chains/foundation/preparedTransaction'
import {
  PinnedWalletCoreBridge
} from '../src/main/chains/foundation/walletCore'
import { WasmWalletCoreHost } from '../src/main/chains/foundation/wasmWalletCoreHost'
import {
  TON_NATIVE_ASSET_ID,
  TON_SIGNED_FORMAT,
  TON_SIGNING_FORMAT,
  TON_WALLET_ID_V4R2,
  TON_WALLET_VERSION,
  tonDerivationPath
} from '../src/main/chains/ton/constants'
import {
  buildTonWalletV4R2State,
  createTonInternalTransfer,
  createTonWalletV4R2UnsignedBody,
  tonCellToBase64
} from '../src/main/chains/ton/codec'
import { verifyTonSignedTransaction } from '../src/main/chains/ton/signing'
import type { TonPreparedData } from '../src/main/chains/ton/types'
import {
  encodeXrpSigningPayload,
  verifyXrpSignedBlob
} from '../src/main/chains/xrp/codec'
import {
  XRP_COIN_TYPE,
  XRP_NATIVE_ASSET_ID,
  xrpDerivationPath,
  type XrpPreparedData
} from '../src/main/chains/xrp/types'
import {
  SUI_COIN_TYPE,
  SUI_COIN_TYPE_NUMBER,
  SUI_SERIALIZED_SIGNATURE_FORMAT,
  SUI_TRANSACTION_DATA_FORMAT,
  suiDerivationPath
} from '../src/main/chains/sui/constants'
import {
  buildSuiTransactionData,
  calculateSuiTransactionDigest,
  verifySuiSerializedSignature
} from '../src/main/chains/sui/transaction'
import type {
  SuiGasSummary,
  SuiPreparedData,
  SuiSelectedCoins
} from '../src/main/chains/sui/types'
import {
  buildStellarTransaction,
  createStellarPaymentOperation,
  parseStellarAssetId,
  verifyStellarSignedEnvelope
} from '../src/main/chains/stellar/codec'
import {
  getStellarNetwork,
  STELLAR_COIN_TYPE,
  STELLAR_NATIVE_ASSET_ID,
  stellarDerivationPath
} from '../src/main/chains/stellar/network'
import type { StellarPreparedData } from '../src/main/chains/stellar/types'
import {
  aptosDerivationPath,
  aptosHexToBytes,
  buildAptosRawTransaction,
  buildAptosTransferPayload,
  bytesToAptosHex,
  parseAptosAssetId,
  verifyAptosSignedTransaction
} from '../src/main/chains/aptos/codec'
import {
  APTOS_COIN_TYPE_NUMBER,
  APTOS_NATIVE_ASSET_ID,
  APTOS_SIGNED_FORMAT,
  APTOS_SIGNING_FORMAT
} from '../src/main/chains/aptos/constants'
import type { AptosPreparedData } from '../src/main/chains/aptos/types'
import { thorMayaAddressFromPublicKey } from '../src/main/chains/thorMayaNative/address'
import {
  MAYACHAIN_NATIVE_NETWORK,
  THORCHAIN_COIN_TYPE,
  THORCHAIN_NATIVE_NETWORK,
  thorMayaDerivationPath
} from '../src/main/chains/thorMayaNative/config'
import type { ThorMayaPreparedData } from '../src/main/chains/thorMayaNative/types'
import {
  encodeThorMayaSigningInput,
  THOR_MAYA_PREPARED_FORMAT,
  THOR_MAYA_SIGNED_FORMAT,
  verifySignedThorMayaTransaction
} from '../src/main/chains/thorMayaNative/walletCoreCodec'
import { SessionSigningKeyStore } from '../src/main/wallet/signingKeyStore'

const ENTROPY = Buffer.alloc(16)
const NOW = 1_900_000_000_000

const emptyGas: SuiGasSummary = {
  computationCost: '1',
  storageCost: '0',
  storageRebate: '0',
  nonRefundableStorageFee: '0',
  netFee: '1',
  safeBudget: '1000'
}

describe('opaque Wallet Core product-chain signing', () => {
  let bridge: PinnedWalletCoreBridge

  beforeAll(async () => {
    bridge = new PinnedWalletCoreBridge(new WasmWalletCoreHost())
    await bridge.initialize()
  })

  afterAll(async () => {
    await bridge.dispose()
  })

  async function account(input: {
    store: SessionSigningKeyStore
    key: ReturnType<SessionSigningKeyStore['addWalletCoreVault']>
    chainId: string
    networkId: string
    coinType: number
    derivationPath: string
  }) {
    return input.store.derivePublicAccount({
      chainId: input.chainId,
      networkId: input.networkId,
      engine: 'wallet-core',
      key: input.key,
      coinType: input.coinType,
      derivationPath: input.derivationPath
    })
  }

  function key(
    store: SessionSigningKeyStore,
    chainId: string,
    coinType: number,
    derivationPath: string
  ) {
    return store.addWalletCoreVault({
      chainId,
      entropy: Buffer.from(ENTROPY),
      accountIndex: 0,
      coinType,
      derivationPath
    })
  }

  it.each([
    THORCHAIN_NATIVE_NETWORK,
    MAYACHAIN_NATIVE_NETWORK
  ] as const)(
    'signs, compiles, and independently verifies a $displayName MsgDeposit',
    async (config) => {
      const store = new SessionSigningKeyStore(bridge)
      const path = thorMayaDerivationPath(0)
      const reference = key(store, config.chainId, THORCHAIN_COIN_TYPE, path)
      let signedBytes: Uint8Array | undefined
      try {
        const derived = await account({
          store,
          key: reference,
          chainId: config.chainId,
          networkId: config.networkId,
          coinType: THORCHAIN_COIN_TYPE,
          derivationPath: path
        })
        const signerAddress = thorMayaAddressFromPublicKey(
          derived.publicKey,
          config.addressPrefix
        )
        const destination = '0x000000000000000000000000000000000000dEaD'
        const amountAtomic =
          config.addressPrefix === 'thor' ? '100000000' : '10000000000'
        const memo = `=:ETH.ETH:${destination}/${signerAddress}:1/1/0:test:20`
        const payload = encodeThorMayaSigningInput({
          config,
          transactionKind: 'deposit',
          accountNumber: 0n,
          sequence: 0n,
          gasLimit: BigInt(config.depositGasLimit),
          publicKey: derived.publicKey,
          signerAddress,
          amountAtomic: BigInt(amountAtomic),
          memo
        })
        const prepared = createPreparedTransaction<ThorMayaPreparedData>({
          chainId: config.chainId,
          networkId: config.networkId,
          operation: 'send',
          createdAtMs: NOW,
          expiresAtMs: NOW + 60_000,
          intent: {
            from: signerAddress,
            to: destination,
            assetId: config.nativeAssetId,
            amountAtomic,
            memo,
            fee: {
              assetId: config.nativeAssetId,
              amountAtomic: config.defaultNativeFeeAtomic,
              maximum: false
            },
            warnings: []
          },
          signing: {
            engine: 'wallet-core',
            format: THOR_MAYA_PREPARED_FORMAT,
            signedFormat: THOR_MAYA_SIGNED_FORMAT,
            key: reference,
            payload
          },
          chainData: {
            transactionKind: 'deposit',
            protocolChainId: config.protocolChainId,
            accountNumber: '0',
            sequence: '0',
            gasLimit: config.depositGasLimit,
            nativeFeeAtomic: config.defaultNativeFeeAtomic,
            publicKeyHex: Buffer.from(derived.publicKey).toString('hex'),
            signerAddress,
            logicalRecipient: destination
          }
        })
        payload.fill(0)
        const signed = await store.signPrepared(prepared)
        signedBytes = signed.encoded
        expect(
          verifySignedThorMayaTransaction({
            transaction: prepared,
            config,
            encoded: signed.encoded
          }).transactionId
        ).toBe(signed.transactionId)
      } finally {
        signedBytes?.fill(0)
        store.disposeAll()
      }
    }
  )

  it('signs and independently verifies a TON V4R2 external message', async () => {
    const store = new SessionSigningKeyStore(bridge)
    const path = tonDerivationPath('ton-mainnet', 0)
    const reference = key(store, 'ton', 607, path)
    try {
      const derived = await account({
        store,
        key: reference,
        chainId: 'ton',
        networkId: 'ton-mainnet',
        coinType: 607,
        derivationPath: path
      })
      const wallet = buildTonWalletV4R2State(derived.publicKey)
      const destination = Address.parse(
        'EQDYW_1eScJVxtitoBRksvoV9cCYo4uKGWLVNIHB1JqRR3n0'
      )
      const unsignedBody = createTonWalletV4R2UnsignedBody({
        validUntil: 0xffff_ffff,
        seqno: 0,
        sendMode: 3,
        internalMessage: createTonInternalTransfer({
          destination,
          valueAtomic: 10n,
          bounce: true
        })
      })
      const prepared = createPreparedTransaction<TonPreparedData>({
        chainId: 'ton',
        networkId: 'ton-mainnet',
        operation: 'send',
        createdAtMs: NOW,
        expiresAtMs: NOW + 60_000,
        intent: {
          from: wallet.address.toString({ bounceable: false, testOnly: false }),
          to: destination.toString({ bounceable: true, testOnly: false }),
          assetId: TON_NATIVE_ASSET_ID,
          amountAtomic: '10',
          warnings: []
        },
        signing: {
          engine: 'chain-native',
          format: TON_SIGNING_FORMAT,
          signedFormat: TON_SIGNED_FORMAT,
          key: reference,
          payload: Uint8Array.from(unsignedBody.hash())
        },
        chainData: {
          walletVersion: TON_WALLET_VERSION,
          walletId: TON_WALLET_ID_V4R2,
          publicKeyHex: Buffer.from(derived.publicKey).toString('hex'),
          senderRawAddress: wallet.address.toRawString(),
          recipientRawAddress: destination.toRawString(),
          seqno: 0,
          accountState: 'uninitialized',
          validUntil: 0xffff_ffff,
          bounce: true,
          sendMode: 3,
          messageKind: 'native',
          unsignedBodyBoc: tonCellToBase64(unsignedBody),
          stateInitBoc: wallet.stateInitBoc,
          stateInitCodeBoc: wallet.codeBoc,
          stateInitDataBoc: wallet.dataBoc,
          senderBalanceAtomic: '100',
          requiredTonAtomic: '10',
          attachedTonAtomic: '10',
          estimatedFeeAtomic: '0',
          maximumFeeAtomic: '0',
          storageFeeAtomic: '0',
          forwardFeeAtomic: '0',
          gasFeeAtomic: '0',
          inboundForwardFeeAtomic: '0',
          jettonAssetId: null,
          jettonMasterRawAddress: null,
          jettonWalletRawAddress: null,
          jettonForwardTonAtomic: null,
          jettonBalanceAtomic: null,
          queryId: null
        }
      })
      const signed = await store.signPrepared(prepared)
      expect(verifyTonSignedTransaction({ prepared, signed }).transactionId).toBe(
        signed.transactionId
      )
    } finally {
      store.disposeAll()
    }
  })

  it('signs a canonical low-S XRP Ledger transaction', async () => {
    const store = new SessionSigningKeyStore(bridge)
    const path = xrpDerivationPath('xrp-mainnet', 0)
    const reference = key(store, 'xrp', XRP_COIN_TYPE, path)
    try {
      const derived = await account({
        store,
        key: reference,
        chainId: 'xrp',
        networkId: 'xrp-mainnet',
        coinType: XRP_COIN_TYPE,
        derivationPath: path
      })
      const publicKey = Buffer.from(derived.publicKey).toString('hex').toUpperCase()
      expect(deriveAddress(publicKey)).toBe(derived.address)
      const transaction = {
        TransactionType: 'Payment',
        Account: derived.address,
        Destination: 'rNLpgsBTCwiaZAnHe2ZViAN1GcXZtYW6rg',
        Amount: '1000000',
        Fee: '12',
        Sequence: 1,
        LastLedgerSequence: 100,
        Flags: 0x8000_0000,
        SigningPubKey: publicKey
      }
      const prepared = createPreparedTransaction<XrpPreparedData>({
        chainId: 'xrp',
        networkId: 'xrp-mainnet',
        operation: 'send',
        createdAtMs: NOW,
        expiresAtMs: NOW + 60_000,
        intent: {
          from: derived.address,
          to: transaction.Destination,
          assetId: XRP_NATIVE_ASSET_ID,
          amountAtomic: transaction.Amount,
          warnings: []
        },
        signing: {
          engine: 'chain-native',
          format: 'xrpl-signing-preimage-v1',
          signedFormat: 'xrpl-binary-transaction-v1',
          key: reference,
          payload: encodeXrpSigningPayload(transaction)
        },
        chainData: {
          transaction,
          transactionType: 'Payment',
          sequence: 1,
          firstLedgerSequence: 2,
          lastLedgerSequence: 100,
          feeDrops: '12',
          expectedPublicKey: publicKey
        }
      })
      const signed = await store.signPrepared(prepared)
      expect(verifyXrpSignedBlob(prepared, signed).transactionId).toBe(
        signed.transactionId
      )
    } finally {
      store.disposeAll()
    }
  })

  it('signs Sui TransactionData with the intent-domain digest', async () => {
    const store = new SessionSigningKeyStore(bridge)
    const path = suiDerivationPath(0)
    const reference = key(store, 'sui', SUI_COIN_TYPE_NUMBER, path)
    try {
      const derived = await account({
        store,
        key: reference,
        chainId: 'sui',
        networkId: 'sui-mainnet',
        coinType: SUI_COIN_TYPE_NUMBER,
        derivationPath: path
      })
      const gas: SuiSelectedCoins = {
        total: 10_000_000n,
        coins: [
          {
            objectId: `0x${'11'.repeat(32)}`,
            version: '1',
            digest: bs58.encode(Uint8Array.from({ length: 32 }, () => 9)),
            balance: 10_000_000n,
            coinType: SUI_COIN_TYPE
          }
        ]
      }
      const bytes = await buildSuiTransactionData(
        {
          sender: derived.address,
          recipient: derived.address,
          amount: 1n,
          native: true,
          sendAll: false,
          assetCoins: gas
        },
        gas,
        1_000n,
        1_000_000n
      )
      const digest = calculateSuiTransactionDigest(bytes)
      const prepared = createPreparedTransaction<SuiPreparedData>({
        chainId: 'sui',
        networkId: 'sui-mainnet',
        operation: 'send',
        createdAtMs: NOW,
        expiresAtMs: NOW + 60_000,
        intent: {
          from: derived.address,
          to: derived.address,
          assetId: SUI_COIN_TYPE,
          amountAtomic: '1',
          warnings: []
        },
        signing: {
          engine: 'wallet-core',
          format: SUI_TRANSACTION_DATA_FORMAT,
          signedFormat: SUI_SERIALIZED_SIGNATURE_FORMAT,
          key: reference,
          payload: bytes
        },
        chainData: {
          transactionDigest: digest,
          objectRefs: [],
          gasPrice: '1000',
          gasBudget: '1000000',
          devInspectGas: emptyGas,
          dryRunGas: emptyGas,
          staleRebuilds: 0,
          amountSemantics: 'exact',
          sdkVersion: '2.23.1'
        }
      })
      const signed = await store.signPrepared(prepared)
      await expect(
        verifySuiSerializedSignature(bytes, signed.encoded, derived.address)
      ).resolves.toBe(Buffer.from(signed.encoded).toString('base64'))
      expect(signed.transactionId).toBe(digest)
    } finally {
      store.disposeAll()
    }
  })

  it('signs and decorates a Stellar mainnet envelope', async () => {
    const store = new SessionSigningKeyStore(bridge)
    const path = stellarDerivationPath(0)
    const reference = key(store, 'stellar', STELLAR_COIN_TYPE, path)
    try {
      const derived = await account({
        store,
        key: reference,
        chainId: 'stellar',
        networkId: 'stellar-mainnet',
        coinType: STELLAR_COIN_TYPE,
        derivationPath: path
      })
      const network = getStellarNetwork('stellar-mainnet')
      const built = buildStellarTransaction({
        network,
        sourceAddress: derived.address,
        currentSequence: '0',
        baseFeeAtomic: '100',
        minTime: '1',
        maxTime: '4102444800',
        operations: [
          createStellarPaymentOperation({
            destination: derived.address,
            asset: parseStellarAssetId(STELLAR_NATIVE_ASSET_ID),
            amountAtomic: '1',
            createAccount: false
          })
        ]
      })
      const prepared = createPreparedTransaction<StellarPreparedData>({
        chainId: 'stellar',
        networkId: 'stellar-mainnet',
        operation: 'send',
        createdAtMs: NOW,
        expiresAtMs: NOW + 60_000,
        intent: {
          from: derived.address,
          to: derived.address,
          assetId: STELLAR_NATIVE_ASSET_ID,
          amountAtomic: '1',
          warnings: []
        },
        signing: {
          engine: 'chain-native',
          format: 'stellar-transaction-signature-base/v1',
          signedFormat: 'stellar-transaction-envelope-xdr/v1',
          key: reference,
          payload: built.signatureBase
        },
        chainData: {
          kind: 'payment',
          unsignedEnvelopeXdr: built.unsignedEnvelopeXdr,
          transactionHash: built.transactionHash,
          sourceAddress: derived.address,
          sourceBaseAddress: derived.address,
          destinationAddress: derived.address,
          destinationBaseAddress: derived.address,
          sequence: '1',
          baseFeeAtomic: '100',
          totalFeeAtomic: built.totalFeeAtomic,
          operationCount: built.operationCount,
          minTime: '1',
          maxTime: '4102444800',
          memoType: 'none'
        }
      })
      const signed = await store.signPrepared(prepared)
      expect(
        verifyStellarSignedEnvelope({
          network,
          encodedEnvelope: signed.encoded,
          expectedSignatureBase: built.signatureBase,
          expectedHash: built.transactionHash,
          expectedSigner: derived.address,
          expectedFeeBump: false
        }).transactionHash
      ).toBe(signed.transactionId)
    } finally {
      store.disposeAll()
    }
  })

  it('signs and verifies legacy Ed25519 Aptos BCS', async () => {
    const store = new SessionSigningKeyStore(bridge)
    const path = aptosDerivationPath(0)
    const reference = key(store, 'aptos', APTOS_COIN_TYPE_NUMBER, path)
    try {
      const derived = await account({
        store,
        key: reference,
        chainId: 'aptos',
        networkId: 'aptos-mainnet',
        coinType: APTOS_COIN_TYPE_NUMBER,
        derivationPath: path
      })
      const transfer = buildAptosTransferPayload(
        parseAptosAssetId(APTOS_NATIVE_ASSET_ID),
        derived.address,
        1n
      )
      const built = buildAptosRawTransaction({
        sender: derived.address,
        sequenceNumber: 0n,
        payload: transfer.payload,
        maxGasAmount: 2_000n,
        gasUnitPrice: 100n,
        expirationTimestampSecs: 4_102_444_800n,
        chainId: 2
      })
      const publicKeyHex = bytesToAptosHex(derived.publicKey)
      const prepared = createPreparedTransaction<AptosPreparedData>({
        chainId: 'aptos',
        networkId: 'aptos-mainnet',
        operation: 'send',
        createdAtMs: NOW,
        expiresAtMs: NOW + 60_000,
        intent: {
          from: derived.address,
          to: derived.address,
          assetId: APTOS_NATIVE_ASSET_ID,
          amountAtomic: '1',
          warnings: []
        },
        signing: {
          engine: 'chain-native',
          format: APTOS_SIGNING_FORMAT,
          signedFormat: APTOS_SIGNED_FORMAT,
          key: reference,
          payload: built.signingMessage
        },
        chainData: {
          rawTransactionHex: bytesToAptosHex(built.rawTransactionBytes),
          publicKeyHex,
          sequenceNumber: '0',
          chainId: 2,
          gasUnitPrice: '100',
          maxGasAmount: '2000',
          gasUsed: '0',
          expirationTimestampSecs: '4102444800',
          assetStandard: 'native',
          assetLookupKey: '0x1::aptos_coin::AptosCoin',
          entryFunction: transfer.entryFunction,
          recipientAccountExisted: true,
          simulationVmStatus: 'Executed successfully',
          simulationLedgerVersion: '0'
        }
      })
      const signed = await store.signPrepared(prepared)
      expect(
        verifyAptosSignedTransaction({
          signedTransactionBytes: signed.encoded,
          expectedRawTransactionBytes: built.rawTransactionBytes,
          expectedSigningMessage: built.signingMessage,
          expectedPublicKeyBytes: aptosHexToBytes(publicKeyHex, 'public key', 32),
          expectedSender: derived.address
        }).transactionHash
      ).toBe(signed.transactionId)
    } finally {
      store.disposeAll()
    }
  })
})
