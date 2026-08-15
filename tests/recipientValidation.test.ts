import { networks, payments } from 'bitcoinjs-lib'
import { describe, expect, it } from 'vitest'

import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import { addressFromPublicKey } from '../src/main/chains/utxo/address'
import { TransactionService } from '../src/main/wallet/transactions'
import {
  getUtxoProductNetwork,
  UTXO_PRODUCT_NETWORKS
} from '../src/main/wallet/utxoProductNetworks'
import type { CustomAssetDefinition } from '../src/shared/assets'
import type { UtxoProductNetworkId } from '../src/shared/wallet'

const EVM_ADDRESS = '0x0000000000000000000000000000000000000001'
const COMPRESSED_GENERATOR = Buffer.from(
  '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  'hex'
)

function customErc20(): CustomAssetDefinition {
  return {
    id: 'custom-bbbbbbbbbbbbbbbbbbbbbbbb',
    protocol: 'evm-erc20',
    networkId: 'ethereum',
    networkName: 'Ethereum',
    environment: 'mainnet',
    adapterAssetId: `evm:erc20:${EVM_ADDRESS}`,
    name: 'Example',
    symbol: 'EX',
    decimals: 18,
    accent: '#006efe',
    createdAt: '2026-08-02T00:00:00.000Z',
    metadata: { contractAddress: EVM_ADDRESS }
  }
}

describe('recipient validation preflight', () => {
  it('accepts a different Bitcoin output format on the same network and rejects a testnet address', async () => {
    const service = new TransactionService(BLOCKED_NETWORK_TRANSPORT)
    const nativeMainnet = payments.p2wpkh({
      hash: Buffer.alloc(20, 1),
      network: networks.bitcoin
    }).address as string
    const nativeTestnet = payments.p2wpkh({
      hash: Buffer.alloc(20, 1),
      network: networks.testnet
    }).address as string

    await expect(
      service.validateRecipient('bitcoin-nested-segwit', nativeMainnet)
    ).resolves.toMatchObject({ valid: true, normalizedAddress: nativeMainnet })
    await expect(
      service.validateRecipient('bitcoin-nested-segwit', nativeTestnet)
    ).resolves.toMatchObject({ valid: false })
    service.dispose()
  })

  it('rejects malformed EVM and Solana recipients before preview construction', async () => {
    const service = new TransactionService(BLOCKED_NETWORK_TRANSPORT)

    await expect(
      service.validateRecipient('ethereum', EVM_ADDRESS)
    ).resolves.toMatchObject({ valid: true, normalizedAddress: EVM_ADDRESS })
    await expect(
      service.validateRecipient('ethereum', `${EVM_ADDRESS}00`)
    ).resolves.toMatchObject({ valid: false })
    await expect(
      service.validateRecipient(
        'ethereum',
        '0x0000000000000000000000000000000000000000'
      )
    ).resolves.toMatchObject({ valid: false })
    await expect(
      service.validateRecipient('solana', '11111111111111111111111111111111')
    ).resolves.toMatchObject({ valid: true })
    await expect(
      service.validateRecipient('solana', 'not-a-solana-address')
    ).resolves.toMatchObject({ valid: false })
    service.dispose()
  })

  it.each(Object.keys(UTXO_PRODUCT_NETWORKS) as UtxoProductNetworkId[])(
    'accepts a canonical %s recipient and rejects a deterministic non-mainnet address',
    async (networkId) => {
      const service = new TransactionService(BLOCKED_NETWORK_TRANSPORT)
      const config = getUtxoProductNetwork(networkId)
      const network = config.definition.networks[networkId]
      const recipient = addressFromPublicKey(
        config.definition,
        network,
        COMPRESSED_GENERATOR,
        config.addressType
      )
      const wrongNetworkRecipient =
        config.addressType === 'native-segwit'
          ? payments.p2wpkh({
              pubkey: COMPRESSED_GENERATOR,
              network: networks.testnet
            }).address
          : payments.p2pkh({
              pubkey: COMPRESSED_GENERATOR,
              network: networks.testnet
            }).address
      if (!wrongNetworkRecipient) {
        throw new Error(`Unable to construct wrong-network vector for ${networkId}`)
      }

      await expect(
        service.validateRecipient(networkId, recipient)
      ).resolves.toMatchObject({
        valid: true,
        networkId
      })
      await expect(
        service.validateRecipient(networkId, wrongNetworkRecipient)
      ).resolves.toMatchObject({ valid: false, networkId })
      service.dispose()
    }
  )

  it('uses the configured token adapter for custom-asset recipients', async () => {
    const service = new TransactionService(BLOCKED_NETWORK_TRANSPORT)

    await expect(
      service.validateCustomAssetRecipient(customErc20(), undefined, EVM_ADDRESS)
    ).resolves.toMatchObject({
      valid: true,
      networkId: 'ethereum',
      normalizedAddress: EVM_ADDRESS
    })
    await expect(
      service.validateCustomAssetRecipient(
        customErc20(),
        undefined,
        '0x1234'
      )
    ).resolves.toMatchObject({ valid: false })
    service.dispose()
  })
})
