import type { Network as BitcoinJsNetwork } from 'bitcoinjs-lib'

import { createUtxoChainModule } from '../utxo/adapter'
import type { UtxoChainDefinition } from '../utxo/types'

const LITECOIN_MAINNET: BitcoinJsNetwork = Object.freeze({
  messagePrefix: '\x19Litecoin Signed Message:\n',
  bech32: 'ltc',
  bip32: { public: 0x0488b21e, private: 0x0488ade4 },
  pubKeyHash: 0x30,
  scriptHash: 0x32,
  wif: 0xb0
})

export const LITECOIN_DEFINITION = Object.freeze({
  chainId: 'litecoin',
  displayName: 'Litecoin',
  symbol: 'LTC',
  assetId: 'ltc',
  coinType: 2,
  decimals: 8,
  networks: Object.freeze({
    'litecoin-mainnet': Object.freeze({
      id: 'litecoin-mainnet',
      broadcastEnabled: true,
      bitcoinJs: LITECOIN_MAINNET,
      alternateScriptHashVersions: Object.freeze([0x05]),
      genesisHash: '12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2',
      supportedAddressTypes: Object.freeze([
        'legacy',
        'nested-segwit',
        'native-segwit'
      ] as const),
      defaultAddressType: 'native-segwit' as const
    })
  }),
  transactionVersion: 1,
  sighashMode: 'legacy',
  sighashType: 0x01,
  supportsRbf: true,
  cashTokens: false,
  maxInputs: 600,
  defaultFeeRateAtomicPerVbyte: 10n,
  minimumFeeRateAtomicPerVbyte: 1n,
  maximumFeeRateAtomicPerVbyte: 10_000n,
  minimumDustAtomic: 0n,
  dustRelayFeeAtomicPerKvb: 30_000n,
  inputWeights: Object.freeze({
    legacy: Object.freeze({ baseBytes: 149, witnessBytes: 1 }),
    'nested-segwit': Object.freeze({ baseBytes: 64, witnessBytes: 109 }),
    'native-segwit': Object.freeze({ baseBytes: 41, witnessBytes: 109 })
  }),
  derivationPath(networkId, addressType, accountIndex, change, addressIndex) {
    const purpose =
      addressType === 'legacy' ? 44 : addressType === 'nested-segwit' ? 49 : 84
    void networkId
    return `m/${purpose}'/2'/${accountIndex}'/${change}/${addressIndex}`
  },
  relayRejection(errorMessage) {
    if (/missing inputs|inputs? (?:already )?spent|bad-txns-inputs/iu.test(errorMessage)) {
      return {
        code: 'stale_state',
        message: 'Litecoin inputs are stale or already spent; refresh and preview again'
      }
    }
    return {
      code: 'broadcast_rejected',
      message: /dust|fee|relay|min(?:imum)? fee|mempool min|insufficient/iu.test(
        errorMessage
      )
        ? 'Litecoin relay policy rejected the fee or dust layout; refresh and preview again'
        : 'Litecoin node rejected the prepared transaction'
    }
  }
} satisfies UtxoChainDefinition)

export const chainModule = createUtxoChainModule(LITECOIN_DEFINITION)
