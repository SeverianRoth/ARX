import type {
  UtxoProductNetworkId,
  WalletAssetId
} from '../../shared/wallet'
import { BITCOIN_CASH_DEFINITION } from '../chains/bitcoinCash/module'
import { DOGECOIN_DEFINITION } from '../chains/dogecoin/module'
import { LITECOIN_DEFINITION } from '../chains/litecoin/module'
import type {
  UtxoAddressType,
  UtxoChainDefinition,
  UtxoElectrumEndpoint
} from '../chains/utxo/types'

export interface UtxoProductNetworkConfig {
  readonly networkId: UtxoProductNetworkId
  readonly chainId: 'dogecoin' | 'litecoin' | 'bitcoin-cash'
  readonly walletAssetId: Extract<WalletAssetId, 'doge' | 'ltc' | 'bch'>
  readonly adapterAssetId: 'doge' | 'ltc' | 'bch'
  readonly decimals: 8
  readonly feeSymbol: 'DOGE' | 'LTC' | 'BCH'
  readonly addressType: UtxoAddressType
  readonly definition: UtxoChainDefinition
  readonly endpoint?: UtxoElectrumEndpoint
  readonly fallbackEndpoints: readonly UtxoElectrumEndpoint[]
  readonly esploraUrl?: string
}

function endpoint(host: string, port: number): UtxoElectrumEndpoint {
  return Object.freeze({ host, port })
}

function network(
  config: UtxoProductNetworkConfig
): UtxoProductNetworkConfig {
  if ((config.endpoint === undefined) === (config.esploraUrl === undefined)) {
    throw new Error('UTXO product network must configure exactly one data source')
  }
  if (config.esploraUrl !== undefined && config.fallbackEndpoints.length !== 0) {
    throw new Error('Esplora product networks cannot include Electrum fallbacks')
  }
  return Object.freeze({
    ...config,
    fallbackEndpoints: Object.freeze([...config.fallbackEndpoints])
  })
}

export const UTXO_PRODUCT_NETWORKS: Readonly<
  Record<UtxoProductNetworkId, UtxoProductNetworkConfig>
> = Object.freeze({
  'dogecoin-mainnet': network({
    networkId: 'dogecoin-mainnet',
    chainId: 'dogecoin',
    walletAssetId: 'doge',
    adapterAssetId: 'doge',
    decimals: 8,
    feeSymbol: 'DOGE',
    addressType: 'legacy',
    definition: DOGECOIN_DEFINITION,
    endpoint: endpoint('dogecoin.stackwallet.com', 50022),
    fallbackEndpoints: [
      endpoint('electrum1.cipig.net', 20060),
      endpoint('doge.aftrek.org', 50002)
    ]
  }),
  'litecoin-mainnet': network({
    networkId: 'litecoin-mainnet',
    chainId: 'litecoin',
    walletAssetId: 'ltc',
    adapterAssetId: 'ltc',
    decimals: 8,
    feeSymbol: 'LTC',
    addressType: 'native-segwit',
    definition: LITECOIN_DEFINITION,
    endpoint: endpoint('electrum-ltc.bysh.me', 50002),
    fallbackEndpoints: [
      endpoint('electrum.ltc.xurious.com', 50002),
      endpoint('backup.electrum-ltc.org', 443),
      endpoint('electrum1.cipig.net', 20063)
    ]
  }),
  'bitcoin-cash-mainnet': network({
    networkId: 'bitcoin-cash-mainnet',
    chainId: 'bitcoin-cash',
    walletAssetId: 'bch',
    adapterAssetId: 'bch',
    decimals: 8,
    feeSymbol: 'BCH',
    addressType: 'legacy',
    definition: BITCOIN_CASH_DEFINITION,
    endpoint: endpoint('electrum.imaginary.cash', 50002),
    fallbackEndpoints: [
      endpoint('bch2.electroncash.dk', 50002),
      endpoint('cashnode.bch.ninja', 50002)
    ]
  })
})

export function getUtxoProductNetwork(
  networkId: UtxoProductNetworkId
): UtxoProductNetworkConfig {
  return UTXO_PRODUCT_NETWORKS[networkId]
}

export function utxoProductNetworksForAsset(
  assetId: WalletAssetId
): UtxoProductNetworkId[] {
  return Object.values(UTXO_PRODUCT_NETWORKS)
    .filter((networkConfig) => networkConfig.walletAssetId === assetId)
    .map((networkConfig) => networkConfig.networkId)
}

export function assertUtxoProductDerivationPath(input: {
  networkId: UtxoProductNetworkId
  accountIndex: number
  derivationPath: string
}): { addressType: UtxoAddressType; change: 0 | 1; addressIndex: number } {
  const config = getUtxoProductNetwork(input.networkId)
  const match = /^m\/[0-9]+'\/[0-9]+'\/([0-9]+)'\/([01])\/([0-9]+)$/u.exec(
    input.derivationPath
  )
  const parsedAccount = match ? Number(match[1]) : Number.NaN
  const change = match ? Number(match[2]) : Number.NaN
  const addressIndex = match ? Number(match[3]) : Number.NaN
  if (
    !Number.isSafeInteger(input.accountIndex) ||
    input.accountIndex < 0 ||
    input.accountIndex > 0x7fff_ffff ||
    parsedAccount !== input.accountIndex ||
    (change !== 0 && change !== 1) ||
    !Number.isSafeInteger(addressIndex) ||
    addressIndex < 0 ||
    addressIndex > 0x7fff_ffff
  ) {
    throw new Error('UTXO derivation path is outside the active account lease')
  }
  const matchedAddressType = config.definition.networks[
    input.networkId
  ].supportedAddressTypes.find(
    (addressType) =>
      config.definition.derivationPath(
        input.networkId,
        addressType,
        input.accountIndex,
        change,
        addressIndex
      ) === input.derivationPath
  )
  if (!matchedAddressType) {
    throw new Error('UTXO derivation path is outside the active account lease')
  }
  return {
    addressType: matchedAddressType,
    change,
    addressIndex
  }
}
