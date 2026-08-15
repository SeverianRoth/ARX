import type { Network as BitcoinJsNetwork } from 'bitcoinjs-lib'

import { createUtxoChainModule } from '../utxo/adapter'
import type { UtxoChainDefinition } from '../utxo/types'

const DOGECOIN_MAINNET: BitcoinJsNetwork = Object.freeze({
  messagePrefix: '\x19Dogecoin Signed Message:\n',
  bech32: 'doge',
  bip32: { public: 0x02facafd, private: 0x02fac398 },
  pubKeyHash: 0x1e,
  scriptHash: 0x16,
  wif: 0x9e
})

export const DOGECOIN_DEFINITION = Object.freeze({
  chainId: 'dogecoin',
  displayName: 'Dogecoin',
  symbol: 'DOGE',
  assetId: 'doge',
  coinType: 3,
  decimals: 8,
  networks: Object.freeze({
    'dogecoin-mainnet': Object.freeze({
      id: 'dogecoin-mainnet',
      broadcastEnabled: true,
      bitcoinJs: DOGECOIN_MAINNET,
      genesisHash: '1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691',
      supportedAddressTypes: Object.freeze(['legacy'] as const),
      defaultAddressType: 'legacy' as const
    })
  }),
  transactionVersion: 1,
  sighashMode: 'legacy',
  sighashType: 0x01,
  supportsRbf: false,
  cashTokens: false,
  maxInputs: 600,
  // Dogecoin Core's post-1.14.5 recommended minimum is 0.01 DOGE/kB.
  defaultFeeRateAtomicPerVbyte: 1_000n,
  // The default relay floor is one tenth of the wallet recommendation.
  minimumFeeRateAtomicPerVbyte: 100n,
  maximumFeeRateAtomicPerVbyte: 1_000_000n,
  minimumDustAtomic: 100_000n,
  dustRelayFeeAtomicPerKvb: 100_000n,
  fixedDustPolicy: Object.freeze({
    hardThresholdAtomic: 100_000n,
    softThresholdAtomic: 1_000_000n,
    softOutputFeeAtomic: 1_000_000n
  }),
  inputWeights: Object.freeze({
    legacy: Object.freeze({ baseBytes: 149, witnessBytes: 1 }),
    'nested-segwit': Object.freeze({ baseBytes: 64, witnessBytes: 109 }),
    'native-segwit': Object.freeze({ baseBytes: 41, witnessBytes: 109 })
  }),
  derivationPath(networkId, _addressType, accountIndex, change, addressIndex) {
    void networkId
    return `m/44'/3'/${accountIndex}'/${change}/${addressIndex}`
  },
  relayRejection(errorMessage) {
    if (/missing inputs|inputs? (?:already )?spent|bad-txns-inputs/iu.test(errorMessage)) {
      return {
        code: 'stale_state',
        message: 'Dogecoin inputs are stale or already spent; refresh and preview again'
      }
    }
    if (/dust|fee|relay|min(?:imum)? fee|mempool min|insufficient/iu.test(errorMessage)) {
      return {
        code: 'broadcast_rejected',
        message: 'Dogecoin relay policy rejected the fee or dust layout; refresh current policy and preview again'
      }
    }
    return {
      code: 'broadcast_rejected',
      message: 'Dogecoin node rejected the prepared transaction'
    }
  }
} satisfies UtxoChainDefinition)

export const chainModule = createUtxoChainModule(DOGECOIN_DEFINITION)
