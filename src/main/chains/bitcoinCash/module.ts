import type { Network as BitcoinJsNetwork } from 'bitcoinjs-lib'

import { createUtxoChainModule } from '../utxo/adapter'
import type { UtxoChainDefinition } from '../utxo/types'

const BITCOIN_CASH_MAINNET: BitcoinJsNetwork = Object.freeze({
  messagePrefix: '\x18Bitcoin Signed Message:\n',
  bech32: 'bc',
  bip32: { public: 0x0488b21e, private: 0x0488ade4 },
  pubKeyHash: 0x00,
  scriptHash: 0x05,
  wif: 0x80
})

export const BITCOIN_CASH_DEFINITION = Object.freeze({
  chainId: 'bitcoin-cash',
  displayName: 'Bitcoin Cash',
  symbol: 'BCH',
  assetId: 'bch',
  coinType: 145,
  decimals: 8,
  networks: Object.freeze({
    'bitcoin-cash-mainnet': Object.freeze({
      id: 'bitcoin-cash-mainnet',
      broadcastEnabled: true,
      bitcoinJs: BITCOIN_CASH_MAINNET,
      cashAddressPrefix: 'bitcoincash',
      genesisHash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
      checkpoints: Object.freeze([
        Object.freeze({
          height: 478_559,
          hash: '000000000000000000651ef99cb9fcbe0dadde1d424bd9f15ff20136191a5eec'
        })
      ]),
      supportedAddressTypes: Object.freeze(['legacy'] as const),
      defaultAddressType: 'legacy' as const
    })
  }),
  transactionVersion: 1,
  sighashMode: 'forkid',
  // SIGHASH_ALL | SIGHASH_FORKID provides BCH replay protection.
  sighashType: 0x41,
  supportsRbf: false,
  cashTokens: true,
  maxInputs: 600,
  defaultFeeRateAtomicPerVbyte: 1n,
  minimumFeeRateAtomicPerVbyte: 1n,
  maximumFeeRateAtomicPerVbyte: 10_000n,
  minimumDustAtomic: 0n,
  dustRelayFeeAtomicPerKvb: 1_000n,
  dustFeeMultiplier: 3n,
  inputWeights: Object.freeze({
    legacy: Object.freeze({ baseBytes: 149, witnessBytes: 1 }),
    'nested-segwit': Object.freeze({ baseBytes: 64, witnessBytes: 109 }),
    'native-segwit': Object.freeze({ baseBytes: 41, witnessBytes: 109 })
  }),
  derivationPath(networkId, _addressType, accountIndex, change, addressIndex) {
    void networkId
    return `m/44'/145'/${accountIndex}'/${change}/${addressIndex}`
  },
  relayRejection(errorMessage) {
    if (/missing inputs|inputs? (?:already )?spent|bad-txns-inputs/iu.test(errorMessage)) {
      return {
        code: 'stale_state',
        message: 'Bitcoin Cash inputs are stale or already spent; refresh and preview again'
      }
    }
    return {
      code: 'broadcast_rejected',
      message: /token|dust|fee|relay|min(?:imum)? fee|mempool min|insufficient/iu.test(
        errorMessage
      )
        ? 'Bitcoin Cash policy rejected the token, fee, or dust layout; refresh and preview again'
        : 'Bitcoin Cash node rejected the prepared transaction'
    }
  }
} satisfies UtxoChainDefinition)

export const chainModule = createUtxoChainModule(BITCOIN_CASH_DEFINITION)
